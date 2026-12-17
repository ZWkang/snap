import ApplicationServices
import CoreGraphics
import Foundation

public enum AxElementCommand {
  public static let maxParentDepth = 6
  public static let messagingTimeoutSeconds: Float = 0.08
  public static let minElementDimensionPx: Double = 12.0
  public static let duplicateEdgeTolerancePx: Double = 3.0

  private static let stopRoles: Set<String> = [
    kAXApplicationRole as String,
    kAXWindowRole as String,
  ]

  public struct ParsedArgs: Equatable, Sendable {
    public let x: Double
    public let y: Double
    public let pid: Int32

    public init(x: Double, y: Double, pid: Int32) {
      self.x = x
      self.y = y
      self.pid = pid
    }
  }

  public static func parseArgs(_ args: [String]) -> ParsedArgs? {
    var x: Double?
    var y: Double?
    var pid: Int32?

    var idx = 0
    while idx < args.count {
      let flag = args[idx]
      if flag == "--x", idx + 1 < args.count {
        x = Double(args[idx + 1])
        idx += 2
      } else if flag == "--y", idx + 1 < args.count {
        y = Double(args[idx + 1])
        idx += 2
      } else if flag == "--pid", idx + 1 < args.count {
        pid = Int32(args[idx + 1])
        idx += 2
      } else {
        idx += 1
      }
    }

    guard let resolvedX = x,
          let resolvedY = y,
          let resolvedPid = pid,
          resolvedX.isFinite,
          resolvedY.isFinite,
          resolvedPid > 0
    else {
      return nil
    }
    return ParsedArgs(x: resolvedX, y: resolvedY, pid: resolvedPid)
  }

  public static func filterAndDeduplicate(
    _ candidates: [AxElementCandidatePayload]
  ) -> [AxElementCandidatePayload] {
    var accepted: [AxElementCandidatePayload] = []
    accepted.reserveCapacity(candidates.count)

    for candidate in candidates {
      if stopRoles.contains(candidate.role) {
        break
      }
      let bounds = candidate.bounds
      guard bounds.x.isFinite,
            bounds.y.isFinite,
            bounds.width.isFinite,
            bounds.height.isFinite,
            bounds.width >= minElementDimensionPx,
            bounds.height >= minElementDimensionPx
      else {
        continue
      }

      let isDuplicate = accepted.contains { existing in
        isNearlyIdenticalRect(existing.bounds, bounds, tolerance: duplicateEdgeTolerancePx)
      }
      if isDuplicate {
        continue
      }

      accepted.append(
        AxElementCandidatePayload(
          role: candidate.role.trimmingCharacters(in: .whitespacesAndNewlines),
          title: candidate.title.trimmingCharacters(in: .whitespacesAndNewlines),
          bounds: bounds
        )
      )
    }

    return accepted
  }

  public static func hitTest(x: Double, y: Double, pid: Int32) -> AxElementHitTestResponsePayload {
    // Non-prompting preflight check: returns in <1ms if Accessibility is denied.
    guard AXIsProcessTrusted() else {
      return AxElementHitTestResponsePayload(trusted: false, elements: [])
    }
    guard x.isFinite, y.isFinite, pid > 0 else {
      return AxElementHitTestResponsePayload(trusted: true, elements: [])
    }

    // Cap IPC timeout globally and per-element so unresponsive apps never stall the overlay.
    AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), messagingTimeoutSeconds)
    let appElement = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(appElement, messagingTimeoutSeconds)

    var hitElement: AXUIElement?
    let status = AXUIElementCopyElementAtPosition(appElement, Float(x), Float(y), &hitElement)
    guard status == .success, let leaf = hitElement else {
      return AxElementHitTestResponsePayload(trusted: true, elements: [])
    }

    var rawCandidates: [AxElementCandidatePayload] = []
    rawCandidates.reserveCapacity(maxParentDepth)

    var current: AXUIElement? = leaf
    for _ in 0..<maxParentDepth {
      guard let element = current else { break }
      AXUIElementSetMessagingTimeout(element, messagingTimeoutSeconds)

      let role = copyStringAttribute(element, attribute: kAXRoleAttribute) ?? ""
      if stopRoles.contains(role) {
        break
      }

      if let rect = copyRect(element) {
        let title = copyTitleOrDescription(element)
        rawCandidates.append(
          AxElementCandidatePayload(
            role: role,
            title: title,
            bounds: RectPayload(
              x: Double(rect.origin.x),
              y: Double(rect.origin.y),
              width: Double(rect.size.width),
              height: Double(rect.size.height)
            )
          )
        )
      }

      guard let parent = copyParent(element), !CFEqual(parent, element) else {
        break
      }
      current = parent
    }

    return AxElementHitTestResponsePayload(
      trusted: true,
      elements: filterAndDeduplicate(rawCandidates)
    )
  }

  private static func isNearlyIdenticalRect(
    _ a: RectPayload,
    _ b: RectPayload,
    tolerance: Double
  ) -> Bool {
    abs(a.x - b.x) <= tolerance
      && abs(a.y - b.y) <= tolerance
      && abs((a.x + a.width) - (b.x + b.width)) <= tolerance
      && abs((a.y + a.height) - (b.y + b.height)) <= tolerance
  }

  private static func copyStringAttribute(_ element: AXUIElement, attribute: String) -> String? {
    var value: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
    guard err == .success, let str = value as? String else {
      return nil
    }
    return str
  }

  private static func copyTitleOrDescription(_ element: AXUIElement) -> String {
    if let title = copyStringAttribute(element, attribute: kAXTitleAttribute)?
      .trimmingCharacters(in: .whitespacesAndNewlines),
       !title.isEmpty
    {
      return title
    }
    if let desc = copyStringAttribute(element, attribute: kAXDescriptionAttribute)?
      .trimmingCharacters(in: .whitespacesAndNewlines),
       !desc.isEmpty
    {
      return desc
    }
    return ""
  }

  private static func copyRect(_ element: AXUIElement) -> CGRect? {
    var posRef: CFTypeRef?
    var sizeRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &posRef) == .success,
          AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &sizeRef) == .success,
          let posVal = posRef,
          let sizeVal = sizeRef,
          CFGetTypeID(posVal) == AXValueGetTypeID(),
          CFGetTypeID(sizeVal) == AXValueGetTypeID()
    else {
      return nil
    }

    let posAx = posVal as! AXValue
    let sizeAx = sizeVal as! AXValue
    var point = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetType(posAx) == .cgPoint,
          AXValueGetType(sizeAx) == .cgSize,
          AXValueGetValue(posAx, .cgPoint, &point),
          AXValueGetValue(sizeAx, .cgSize, &size)
    else {
      return nil
    }
    return CGRect(origin: point, size: size)
  }

  private static func copyParent(_ element: AXUIElement) -> AXUIElement? {
    var parentRef: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(element, kAXParentAttribute as CFString, &parentRef)
    guard err == .success, let value = parentRef, CFGetTypeID(value) == AXUIElementGetTypeID() else {
      return nil
    }
    return (value as! AXUIElement)
  }
}
