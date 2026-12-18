import CoreGraphics
import Foundation
import ScreenCaptureKit

public struct CapturedFramePacket: Sendable {
  public let displayId: UInt32
  public let physicalWidth: UInt32
  public let physicalHeight: UInt32
  public let bmpData: Data

  public init(displayId: UInt32, physicalWidth: UInt32, physicalHeight: UInt32, bmpData: Data) {
    self.displayId = displayId
    self.physicalWidth = physicalWidth
    self.physicalHeight = physicalHeight
    self.bmpData = bmpData
  }
}

public enum CaptureScreenError: LocalizedError {
  case permissionDenied
  case invalidArguments(String)
  case displayNotFound(UInt32)
  case captureFailed(String)
  case encodingFailed

  public var errorDescription: String? {
    switch self {
    case .permissionDenied:
      return "Screen recording permission is not granted"
    case .invalidArguments(let msg):
      return "Invalid arguments: \(msg)"
    case .displayNotFound(let id):
      return "Display \(id) not found"
    case .captureFailed(let msg):
      return "Screen capture failed: \(msg)"
    case .encodingFailed:
      return "Failed to encode captured frame as BMP"
    }
  }
}

public enum CaptureScreenCommand {
  public static let streamMagic = Data("SNAPCAP1".utf8)

  public struct RegionArgs: Equatable, Sendable {
    public let displayId: UInt32
    public let x: Double
    public let y: Double
    public let width: Double
    public let height: Double
  }

  public static func parseDisplayIds(args: [String]) -> [UInt32] {
    var idx = 0
    while idx < args.count {
      if args[idx] == "--display-ids", idx + 1 < args.count {
        let raw = args[idx + 1]
        return raw.split(separator: ",").compactMap { UInt32($0.trimmingCharacters(in: .whitespaces)) }
      }
      idx += 1
    }
    return []
  }

  public static func parseRegionArgs(args: [String]) -> RegionArgs? {
    var displayId: UInt32?
    var x: Double?
    var y: Double?
    var width: Double?
    var height: Double?
    var idx = 0
    while idx < args.count {
      let flag = args[idx]
      guard idx + 1 < args.count else { break }
      let next = args[idx + 1]
      switch flag {
      case "--display-id":
        displayId = UInt32(next)
        idx += 2
      case "--x":
        x = Double(next)
        idx += 2
      case "--y":
        y = Double(next)
        idx += 2
      case "--width":
        width = Double(next)
        idx += 2
      case "--height":
        height = Double(next)
        idx += 2
      default:
        idx += 1
      }
    }
    guard let displayId, let x, let y, let width, let height,
      x.isFinite, y.isFinite, width.isFinite, height.isFinite,
      width >= 1, height >= 1
    else {
      return nil
    }
    return RegionArgs(displayId: displayId, x: x, y: y, width: width, height: height)
  }

  /// Encodes a `CGImage` directly into an uncompressed 32-bit bottom-up BGRA BMP in memory
  /// with zero disk I/O and zero zlib CPU overhead.
  public static func encodeCGImageAsBMP(_ image: CGImage) throws -> Data {
    let width = image.width
    let height = image.height
    guard width > 0, height > 0 else {
      throw CaptureScreenError.encodingFailed
    }
    let headerSize = 54
    let bytesPerRow = width * 4
    let pixelByteCount = bytesPerRow * height
    let totalFileSize = headerSize + pixelByteCount
    guard totalFileSize <= Int(UInt32.max) else {
      throw CaptureScreenError.encodingFailed
    }

    var data = Data(count: totalFileSize)
    let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
    let bitmapInfo =
      CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue

    let drawn: Bool = data.withUnsafeMutableBytes { rawBuf in
      guard let base = rawBuf.baseAddress else { return false }
      let pixelPtr = base.advanced(by: headerSize)
      guard let ctx = CGContext(
        data: pixelPtr,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: bytesPerRow,
        space: colorSpace,
        bitmapInfo: bitmapInfo
      ) else {
        return false
      }
      ctx.setFillColor(red: 0, green: 0, blue: 0, alpha: 1)
      ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
      // Flip user space vertically so memory row 0 holds the bottom visual row (standard bottom-up BMP)
      ctx.translateBy(x: 0, y: CGFloat(height))
      ctx.scaleBy(x: 1, y: -1)
      ctx.interpolationQuality = .none
      ctx.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
      return true
    }

    guard drawn else {
      throw CaptureScreenError.encodingFailed
    }

    // Write 14-byte BITMAPFILEHEADER + 40-byte BITMAPINFOHEADER
    data[0] = 0x42 // 'B'
    data[1] = 0x4D // 'M'
    writeUInt32LE(&data, offset: 2, value: UInt32(totalFileSize))
    writeUInt32LE(&data, offset: 6, value: 0)
    writeUInt32LE(&data, offset: 10, value: UInt32(headerSize))

    writeUInt32LE(&data, offset: 14, value: 40) // biSize
    writeInt32LE(&data, offset: 18, value: Int32(width)) // biWidth
    writeInt32LE(&data, offset: 22, value: Int32(height)) // biHeight (>0 = bottom-up)
    writeUInt16LE(&data, offset: 26, value: 1) // biPlanes
    writeUInt16LE(&data, offset: 28, value: 32) // biBitCount (32-bit BGRA/BGRX)
    writeUInt32LE(&data, offset: 30, value: 0) // biCompression = BI_RGB
    writeUInt32LE(&data, offset: 34, value: UInt32(pixelByteCount)) // biSizeImage
    writeInt32LE(&data, offset: 38, value: 2835) // biXPelsPerMeter (~72 DPI)
    writeInt32LE(&data, offset: 42, value: 2835) // biYPelsPerMeter
    writeUInt32LE(&data, offset: 46, value: 0)
    writeUInt32LE(&data, offset: 50, value: 0)

    return data
  }

  /// Packs one or more captured BMP frames into a framed `SNAPCAP1` binary stream.
  public static func encodeStream(_ frames: [CapturedFramePacket]) -> Data {
    var totalSize = 12
    for frame in frames {
      totalSize += 16 + frame.bmpData.count
    }
    var out = Data()
    out.reserveCapacity(totalSize)
    out.append(streamMagic)
    appendUInt32LE(&out, UInt32(frames.count))
    for frame in frames {
      appendUInt32LE(&out, frame.displayId)
      appendUInt32LE(&out, frame.physicalWidth)
      appendUInt32LE(&out, frame.physicalHeight)
      appendUInt32LE(&out, UInt32(frame.bmpData.count))
      out.append(frame.bmpData)
    }
    return out
  }

  public static func captureDisplays(requestedIds: [UInt32]) async throws -> [CapturedFramePacket] {
    guard CGPreflightScreenCaptureAccess() else {
      throw CaptureScreenError.permissionDenied
    }
    if #available(macOS 14.0, *) {
      return try await captureDisplaysSCK(requestedIds: requestedIds)
    }
    return try captureDisplaysLegacy(requestedIds: requestedIds)
  }

  public static func captureRegion(_ args: RegionArgs) async throws -> CapturedFramePacket {
    guard CGPreflightScreenCaptureAccess() else {
      throw CaptureScreenError.permissionDenied
    }
    if #available(macOS 14.0, *) {
      return try await captureRegionSCK(args)
    }
    return try captureRegionLegacy(args)
  }

  @available(macOS 14.0, *)
  private static func captureDisplaysSCK(requestedIds: [UInt32]) async throws -> [CapturedFramePacket] {
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    let available = content.displays
    let targetDisplays: [SCDisplay]
    if requestedIds.isEmpty {
      targetDisplays = available
    } else {
      let byId = Dictionary(uniqueKeysWithValues: available.map { ($0.displayID, $0) })
      let matched = requestedIds.compactMap { byId[$0] }
      targetDisplays = matched.isEmpty ? available : matched
    }
    guard !targetDisplays.isEmpty else {
      throw CaptureScreenError.captureFailed("No active displays available")
    }

    var resultsById: [UInt32: CapturedFramePacket] = [:]
    try await withThrowingTaskGroup(of: CapturedFramePacket.self) { group in
      for display in targetDisplays {
        group.addTask {
          let filter = SCContentFilter(display: display, excludingWindows: [])
          let config = SCStreamConfiguration()
          let (physW, physH) = displayPhysicalPixels(for: display.displayID, fallbackWidth: display.width, fallbackHeight: display.height)
          config.width = physW
          config.height = physH
          config.showsCursor = false
          config.scalesToFit = false
          config.captureResolution = .best
          let cgImage = try await SCScreenshotManager.captureImage(
            contentFilter: filter,
            configuration: config
          )
          let bmp = try encodeCGImageAsBMP(cgImage)
          return CapturedFramePacket(
            displayId: display.displayID,
            physicalWidth: UInt32(cgImage.width),
            physicalHeight: UInt32(cgImage.height),
            bmpData: bmp
          )
        }
      }
      for try await packet in group {
        resultsById[packet.displayId] = packet
      }
    }

    let orderedIds = targetDisplays.map(\.displayID)
    return orderedIds.compactMap { resultsById[$0] }
  }

  @available(macOS 14.0, *)
  private static func captureRegionSCK(_ args: RegionArgs) async throws -> CapturedFramePacket {
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    guard let display = content.displays.first(where: { $0.displayID == args.displayId }) else {
      throw CaptureScreenError.displayNotFound(args.displayId)
    }
    let filter = SCContentFilter(display: display, excludingWindows: [])
    let config = SCStreamConfiguration()
    let (physW, physH) = displayPhysicalPixels(for: display.displayID, fallbackWidth: display.width, fallbackHeight: display.height)
    let scaleX = display.width > 0 ? Double(physW) / Double(display.width) : 1.0
    let scaleY = display.height > 0 ? Double(physH) / Double(display.height) : 1.0
    config.sourceRect = CGRect(x: args.x, y: args.y, width: args.width, height: args.height)
    config.width = max(1, Int((args.width * scaleX).rounded()))
    config.height = max(1, Int((args.height * scaleY).rounded()))
    config.showsCursor = false
    config.scalesToFit = false
    config.captureResolution = .best

    let cgImage = try await SCScreenshotManager.captureImage(
      contentFilter: filter,
      configuration: config
    )
    let bmp = try encodeCGImageAsBMP(cgImage)
    return CapturedFramePacket(
      displayId: display.displayID,
      physicalWidth: UInt32(cgImage.width),
      physicalHeight: UInt32(cgImage.height),
      bmpData: bmp
    )
  }

  private static func captureDisplaysLegacy(requestedIds: [UInt32]) throws -> [CapturedFramePacket] {
    var displayCount: UInt32 = 0
    guard CGGetActiveDisplayList(0, nil, &displayCount) == .success, displayCount > 0 else {
      throw CaptureScreenError.captureFailed("No active displays")
    }
    var active = [CGDirectDisplayID](repeating: 0, count: Int(displayCount))
    guard CGGetActiveDisplayList(displayCount, &active, &displayCount) == .success else {
      throw CaptureScreenError.captureFailed("Failed to enumerate active displays")
    }
    let allIds = Array(active.prefix(Int(displayCount)))
    let targetIds = requestedIds.isEmpty ? allIds : requestedIds.filter { allIds.contains($0) }
    var packets: [CapturedFramePacket] = []
    for displayId in targetIds {
      guard let image = CGDisplayCreateImage(displayId) else {
        throw CaptureScreenError.captureFailed("CGDisplayCreateImage failed for \(displayId)")
      }
      let bmp = try encodeCGImageAsBMP(image)
      packets.append(
        CapturedFramePacket(
          displayId: displayId,
          physicalWidth: UInt32(image.width),
          physicalHeight: UInt32(image.height),
          bmpData: bmp
        )
      )
    }
    return packets
  }

  private static func captureRegionLegacy(_ args: RegionArgs) throws -> CapturedFramePacket {
    let rect = CGRect(x: args.x, y: args.y, width: args.width, height: args.height)
    guard let image = CGDisplayCreateImage(args.displayId, rect: rect) else {
      throw CaptureScreenError.captureFailed("CGDisplayCreateImage(rect:) failed for \(args.displayId)")
    }
    let bmp = try encodeCGImageAsBMP(image)
    return CapturedFramePacket(
      displayId: args.displayId,
      physicalWidth: UInt32(image.width),
      physicalHeight: UInt32(image.height),
      bmpData: bmp
    )
  }

  private static func displayPhysicalPixels(
    for displayId: CGDirectDisplayID,
    fallbackWidth: Int,
    fallbackHeight: Int
  ) -> (Int, Int) {
    if let mode = CGDisplayCopyDisplayMode(displayId), mode.pixelWidth > 0, mode.pixelHeight > 0 {
      return (mode.pixelWidth, mode.pixelHeight)
    }
    return (max(1, fallbackWidth), max(1, fallbackHeight))
  }

  private static func writeUInt16LE(_ data: inout Data, offset: Int, value: UInt16) {
    var le = value.littleEndian
    withUnsafeBytes(of: &le) { bytes in
      data.replaceSubrange(offset..<(offset + 2), with: bytes)
    }
  }

  private static func writeUInt32LE(_ data: inout Data, offset: Int, value: UInt32) {
    var le = value.littleEndian
    withUnsafeBytes(of: &le) { bytes in
      data.replaceSubrange(offset..<(offset + 4), with: bytes)
    }
  }

  private static func writeInt32LE(_ data: inout Data, offset: Int, value: Int32) {
    var le = value.littleEndian
    withUnsafeBytes(of: &le) { bytes in
      data.replaceSubrange(offset..<(offset + 4), with: bytes)
    }
  }

  private static func appendUInt32LE(_ data: inout Data, _ value: UInt32) {
    var le = value.littleEndian
    withUnsafeBytes(of: &le) { bytes in
      data.append(contentsOf: bytes)
    }
  }
}
