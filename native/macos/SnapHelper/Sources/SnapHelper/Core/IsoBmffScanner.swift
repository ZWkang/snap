import Foundation

public struct IsoBmffBox: Equatable, Sendable {
  public let type: String
  public let offset: UInt64
  public let size: UInt64
  public let isExtended64: Bool

  public init(type: String, offset: UInt64, size: UInt64, isExtended64: Bool) {
    self.type = type
    self.offset = offset
    self.size = size
    self.isExtended64 = isExtended64
  }
}

public struct IsoBmffScanResult: Equatable, Sendable {
  public let fileSize: UInt64
  public let boxes: [IsoBmffBox]
  public let hasFtyp: Bool
  public let hasMoov: Bool
  public let completeFragmentCount: Int
  public let hasStandaloneMdat: Bool
  public let lastValidEnd: UInt64
  public let truncatedTailBytes: UInt64
  public let recoverable: Bool
  public let reason: String?

  public init(
    fileSize: UInt64,
    boxes: [IsoBmffBox],
    hasFtyp: Bool,
    hasMoov: Bool,
    completeFragmentCount: Int,
    hasStandaloneMdat: Bool,
    lastValidEnd: UInt64,
    truncatedTailBytes: UInt64,
    recoverable: Bool,
    reason: String?
  ) {
    self.fileSize = fileSize
    self.boxes = boxes
    self.hasFtyp = hasFtyp
    self.hasMoov = hasMoov
    self.completeFragmentCount = completeFragmentCount
    self.hasStandaloneMdat = hasStandaloneMdat
    self.lastValidEnd = lastValidEnd
    self.truncatedTailBytes = truncatedTailBytes
    self.recoverable = recoverable
    self.reason = reason
  }
}

/// Real ISO BMFF top-level box linear scanner supporting both 32-bit `size` and 64-bit `largesize`.
/// Verifies `ftyp + moov` and locates `lastValidEnd` at the end of the last complete `(moof + mdat)`
/// fragment pair (or complete standalone MP4) so damaged tails can be truncated cleanly without `-11800`.
public enum IsoBmffError: LocalizedError {
  case sameSourceAndDestination(String)
  case unexpectedEOF(expected: UInt64, actual: UInt64)

  public var errorDescription: String? {
    switch self {
    case let .sameSourceAndDestination(path):
      return "Source and destination paths must differ: \(path)"
    case let .unexpectedEOF(expected, actual):
      return "Unexpected EOF while copying truncated MP4 (expected \(expected) bytes, got \(actual))"
    }
  }
}

public enum IsoBmffScanner {
  public static func scan(fileURL: URL) throws -> IsoBmffScanResult {
    let attrs = try FileManager.default.attributesOfItem(atPath: fileURL.path)
    let fileSize = (attrs[.size] as? NSNumber)?.uint64Value ?? 0
    if fileSize < 8 {
      return IsoBmffScanResult(
        fileSize: fileSize,
        boxes: [],
        hasFtyp: false,
        hasMoov: false,
        completeFragmentCount: 0,
        hasStandaloneMdat: false,
        lastValidEnd: 0,
        truncatedTailBytes: fileSize,
        recoverable: false,
        reason: "file-too-small"
      )
    }

    let handle = try FileHandle(forReadingFrom: fileURL)
    defer { try? handle.close() }

    var offset: UInt64 = 0
    var boxes: [IsoBmffBox] = []
    var hasFtyp = false
    var hasMoov = false
    var pendingMoof = false
    var completeFragmentCount = 0
    var hasStandaloneMdat = false
    var lastValidEnd: UInt64 = 0

    while offset + 8 <= fileSize {
      try handle.seek(toOffset: offset)
      guard let header = try handle.read(upToCount: 8), header.count == 8 else {
        break
      }

      let b0 = UInt32(header[0])
      let b1 = UInt32(header[1])
      let b2 = UInt32(header[2])
      let b3 = UInt32(header[3])
      let size32 = (b0 << 24) | (b1 << 16) | (b2 << 8) | b3

      let t0 = header[4]
      let t1 = header[5]
      let t2 = header[6]
      let t3 = header[7]
      guard isPrintableFourCC(t0, t1, t2, t3) else {
        // Corrupted box header at tail
        break
      }
      let type = String(bytes: [t0, t1, t2, t3], encoding: .ascii) ?? "????"

      let boxSize: UInt64
      let isExtended64: Bool
      if size32 == 0 {
        // Unterminated box (e.g. crashed writer placeholder before back-patching size)
        break
      } else if size32 == 1 {
        guard offset + 16 <= fileSize else { break }
        guard let extBytes = try handle.read(upToCount: 8), extBytes.count == 8 else {
          break
        }
        var large: UInt64 = 0
        for byte in extBytes {
          large = (large << 8) | UInt64(byte)
        }
        guard large >= 16 else { break }
        boxSize = large
        isExtended64 = true
      } else if size32 < 8 {
        break
      } else {
        boxSize = UInt64(size32)
        isExtended64 = false
      }

      // Overflow-safe boundary check
      guard boxSize <= fileSize - offset else {
        // Truncated box at tail
        break
      }

      let boxEnd = offset + boxSize
      boxes.append(IsoBmffBox(type: type, offset: offset, size: boxSize, isExtended64: isExtended64))

      switch type {
      case "ftyp":
        hasFtyp = true
      case "moov":
        hasMoov = true
        if hasFtyp && hasStandaloneMdat && completeFragmentCount == 0 {
          lastValidEnd = max(lastValidEnd, boxEnd)
        }
      case "moof":
        pendingMoof = true
      case "mdat":
        if pendingMoof {
          completeFragmentCount += 1
          pendingMoof = false
          if hasFtyp && hasMoov {
            lastValidEnd = boxEnd
          }
        } else {
          hasStandaloneMdat = true
          if hasFtyp && hasMoov {
            lastValidEnd = max(lastValidEnd, boxEnd)
          }
        }
      case "mfra":
        if hasFtyp && hasMoov && completeFragmentCount > 0 && !pendingMoof {
          lastValidEnd = boxEnd
        }
      default:
        break
      }

      offset = boxEnd
    }

    if !hasFtyp {
      return IsoBmffScanResult(
        fileSize: fileSize,
        boxes: boxes,
        hasFtyp: false,
        hasMoov: hasMoov,
        completeFragmentCount: completeFragmentCount,
        hasStandaloneMdat: hasStandaloneMdat,
        lastValidEnd: 0,
        truncatedTailBytes: fileSize,
        recoverable: false,
        reason: "missing-ftyp"
      )
    }

    if !hasMoov {
      return IsoBmffScanResult(
        fileSize: fileSize,
        boxes: boxes,
        hasFtyp: true,
        hasMoov: false,
        completeFragmentCount: completeFragmentCount,
        hasStandaloneMdat: hasStandaloneMdat,
        lastValidEnd: 0,
        truncatedTailBytes: fileSize,
        recoverable: false,
        reason: "missing-moov"
      )
    }

    if completeFragmentCount == 0 && !hasStandaloneMdat {
      return IsoBmffScanResult(
        fileSize: fileSize,
        boxes: boxes,
        hasFtyp: true,
        hasMoov: true,
        completeFragmentCount: 0,
        hasStandaloneMdat: false,
        lastValidEnd: 0,
        truncatedTailBytes: fileSize,
        recoverable: false,
        reason: "no-complete-fragment"
      )
    }

    let truncatedTailBytes = fileSize >= lastValidEnd ? (fileSize - lastValidEnd) : 0
    return IsoBmffScanResult(
      fileSize: fileSize,
      boxes: boxes,
      hasFtyp: true,
      hasMoov: true,
      completeFragmentCount: completeFragmentCount,
      hasStandaloneMdat: hasStandaloneMdat,
      lastValidEnd: lastValidEnd,
      truncatedTailBytes: truncatedTailBytes,
      recoverable: lastValidEnd > 0,
      reason: nil
    )
  }

  /// Copies the valid `[0, lastValidEnd)` prefix to `destinationURL` using chunked I/O and truncates cleanly.
  public static func writeTruncatedCopy(
    from sourceURL: URL,
    to destinationURL: URL,
    validByteLength: UInt64
  ) throws {
    if sourceURL.standardizedFileURL == destinationURL.standardizedFileURL {
      throw IsoBmffError.sameSourceAndDestination(sourceURL.path)
    }
    let fm = FileManager.default
    if fm.fileExists(atPath: destinationURL.path) {
      try fm.removeItem(at: destinationURL)
    }
    try ExtractFrameCommand.ensureParentDirectory(for: destinationURL)

    fm.createFile(atPath: destinationURL.path, contents: nil)
    let reader = try FileHandle(forReadingFrom: sourceURL)
    let writer = try FileHandle(forWritingTo: destinationURL)
    defer {
      try? reader.close()
      try? writer.close()
    }

    var remaining = validByteLength
    let chunkSize = 1024 * 1024 // 1 MB chunks
    while remaining > 0 {
      let bytesCopied: UInt64 = try autoreleasepool {
        let toRead = Int(min(UInt64(chunkSize), remaining))
        guard let data = try reader.read(upToCount: toRead), !data.isEmpty else {
          return 0
        }
        try writer.write(contentsOf: data)
        return UInt64(data.count)
      }
      if bytesCopied == 0 {
        break
      }
      remaining -= bytesCopied
    }
    if remaining > 0 {
      throw IsoBmffError.unexpectedEOF(expected: validByteLength, actual: validByteLength - remaining)
    }
    try writer.truncate(atOffset: validByteLength)
  }

  private static func isPrintableFourCC(_ b0: UInt8, _ b1: UInt8, _ b2: UInt8, _ b3: UInt8) -> Bool {
    return (0x20...0x7E).contains(b0)
      && (0x20...0x7E).contains(b1)
      && (0x20...0x7E).contains(b2)
      && (0x20...0x7E).contains(b3)
  }
}
