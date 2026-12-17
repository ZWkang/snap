import CoreGraphics
import Foundation

public enum WindowsCommand {
  /// System shell / overlay owners that never represent real user content windows for auto-snap.
  /// Includes both canonical English process names and macOS localized display names.
  static let excludedShellOwners: Set<String> = [
    "window server",
    "wallpaper",
    "墙纸",
    "牆紙",
    "dock",
    "程序坞",
    "windowmanager",
    "control center",
    "控制中心",
    "notification center",
    "通知中心",
    "systemuiserver",
    "spotlight",
    "聚焦",
    "loginwindow",
  ]

  static let finderOwnerNames: Set<String> = [
    "finder",
    "访达",
    "訪達",
  ]

  public static func activeDisplayBounds() -> [CGRect] {
    var displayCount: UInt32 = 0
    guard CGGetActiveDisplayList(0, nil, &displayCount) == .success, displayCount > 0 else {
      return []
    }
    var displays = [CGDirectDisplayID](repeating: 0, count: Int(displayCount))
    guard CGGetActiveDisplayList(displayCount, &displays, &displayCount) == .success else {
      return []
    }
    return displays.prefix(Int(displayCount)).map { CGDisplayBounds($0) }
  }

  private static func matchesFullDesktopBounds(_ rect: CGRect, displayBounds: [CGRect]) -> Bool {
    guard !displayBounds.isEmpty else {
      return false
    }
    let tolerance: CGFloat = 2.0
    for display in displayBounds {
      if rect.minX <= display.minX + tolerance &&
        rect.minY <= display.minY + tolerance &&
        rect.maxX >= display.maxX - tolerance &&
        rect.maxY >= display.maxY - tolerance {
        return true
      }
    }
    return false
  }

  public static func filterWindowList(
    rawList: [[String: Any]],
    excludePid: Int32? = nil,
    displayBounds: [CGRect] = activeDisplayBounds()
  ) -> [WindowTargetPayload] {
    var results: [WindowTargetPayload] = []
    results.reserveCapacity(rawList.count)

    for info in rawList {
      let layer = (info[kCGWindowLayer as String] as? NSNumber)?.intValue ?? -1
      if layer != 0 {
        continue
      }
      guard (info[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue == true else {
        continue
      }
      let ownerPid = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0
      if let excluded = excludePid, ownerPid == excluded {
        continue
      }
      let alpha = (info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
      if alpha <= 0.01 {
        continue
      }
      guard let boundsDict = info[kCGWindowBounds as String] as? NSDictionary else {
        continue
      }
      guard let rect = CGRect(dictionaryRepresentation: boundsDict) else {
        continue
      }
      if rect.width < 40.0 || rect.height < 40.0 {
        continue
      }

      let windowId = (info[kCGWindowNumber as String] as? NSNumber)?.intValue ?? 0
      let appName = (info[kCGWindowOwnerName as String] as? String) ?? ""
      let title = (info[kCGWindowName as String] as? String) ?? ""

      let normalizedOwner = appName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      if excludedShellOwners.contains(normalizedOwner) {
        continue
      }
      if finderOwnerNames.contains(normalizedOwner),
         title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
         matchesFullDesktopBounds(rect, displayBounds: displayBounds) {
        continue
      }

      results.append(
        WindowTargetPayload(
          windowId: windowId,
          ownerPid: Int(ownerPid),
          appName: appName,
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

    return results
  }

  public static func listWindows(excludePid: Int32? = nil) -> [WindowTargetPayload] {
    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let rawList = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
      return []
    }
    return filterWindowList(rawList: rawList, excludePid: excludePid, displayBounds: activeDisplayBounds())
  }

  /// Probes a single window by CGWindowID across all Spaces (not restricted to on-screen only),
  /// allowing callers to distinguish closed windows from windows currently living on another Space.
  public static func findWindow(windowId: UInt32) -> WindowTargetPayload? {
    guard windowId > 0 else { return nil }
    guard let rawList = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(windowId)) as? [[String: Any]],
          let info = rawList.first
    else {
      return nil
    }
    let layer = (info[kCGWindowLayer as String] as? NSNumber)?.intValue ?? -1
    if layer != 0 {
      return nil
    }
    guard let boundsDict = info[kCGWindowBounds as String] as? NSDictionary,
          let rect = CGRect(dictionaryRepresentation: boundsDict),
          rect.width >= 16.0,
          rect.height >= 16.0
    else {
      return nil
    }
    let resolvedId = (info[kCGWindowNumber as String] as? NSNumber)?.intValue ?? Int(windowId)
    let ownerPid = (info[kCGWindowOwnerPID as String] as? NSNumber)?.intValue ?? 0
    let appName = (info[kCGWindowOwnerName as String] as? String) ?? ""
    let title = (info[kCGWindowName as String] as? String) ?? ""
    return WindowTargetPayload(
      windowId: resolvedId,
      ownerPid: ownerPid,
      appName: appName,
      title: title,
      bounds: RectPayload(
        x: Double(rect.origin.x),
        y: Double(rect.origin.y),
        width: Double(rect.size.width),
        height: Double(rect.size.height)
      )
    )
  }

  public static func parseExcludePid(args: [String]) -> Int32? {
    var idx = 0
    while idx < args.count {
      if args[idx] == "--exclude-pid", idx + 1 < args.count {
        return Int32(args[idx + 1])
      }
      idx += 1
    }
    return nil
  }

  public static func parseWindowId(args: [String]) -> UInt32? {
    var idx = 0
    while idx < args.count {
      if args[idx] == "--window-id", idx + 1 < args.count {
        return UInt32(args[idx + 1])
      }
      idx += 1
    }
    return nil
  }
}
