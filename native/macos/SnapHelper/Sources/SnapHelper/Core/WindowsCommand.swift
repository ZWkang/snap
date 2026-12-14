import CoreGraphics
import Foundation

public enum WindowsCommand {
  public static func listWindows(excludePid: Int32? = nil) -> [WindowTargetPayload] {
    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let rawList = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
      return []
    }

    var results: [WindowTargetPayload] = []
    results.reserveCapacity(rawList.count)

    for info in rawList {
      let layer = (info[kCGWindowLayer as String] as? NSNumber)?.intValue ?? -1
      if layer != 0 {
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

      results.append(
        WindowTargetPayload(
          windowId: windowId,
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
}
