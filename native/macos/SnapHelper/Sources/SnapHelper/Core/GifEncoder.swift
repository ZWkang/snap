import Foundation

public struct GifFrameInput: Sendable {
  /// Packed RGBA8888 bytes (`width * height * 4`).
  public let rgba: [UInt8]
  /// Frame display duration in centiseconds (1/100th second, minimum 2).
  public let durationCs: Int

  public init(rgba: [UInt8], durationCs: Int) {
    self.rgba = rgba
    self.durationCs = max(2, durationCs)
  }
}

public struct GifDirtyRect: Equatable, Sendable {
  public let left: Int
  public let top: Int
  public let width: Int
  public let height: Int

  public init(left: Int, top: Int, width: Int, height: Int) {
    self.left = left
    self.top = top
    self.width = width
    self.height = height
  }
}

public struct GifEncodeStats: Equatable, Sendable {
  public let inputFrameCount: Int
  public let emittedFrameCount: Int
  public let mergedStaticFrames: Int
  public let dirtyRects: [GifDirtyRect]
  public let totalDurationCs: Int
  public let byteCount: Int

  public init(
    inputFrameCount: Int,
    emittedFrameCount: Int,
    mergedStaticFrames: Int,
    dirtyRects: [GifDirtyRect],
    totalDurationCs: Int,
    byteCount: Int
  ) {
    self.inputFrameCount = inputFrameCount
    self.emittedFrameCount = emittedFrameCount
    self.mergedStaticFrames = mergedStaticFrames
    self.dirtyRects = dirtyRects
    self.totalDurationCs = totalDurationCs
    self.byteCount = byteCount
  }
}

public struct GifEncodeOutput: Sendable {
  public let data: Data
  public let stats: GifEncodeStats

  public init(data: Data, stats: GifEncodeStats) {
    self.data = data
    self.stats = stats
  }
}

public enum GifEncoderError: LocalizedError {
  case invalidDimensions
  case noFrames
  case invalidFrameByteLength

  public var errorDescription: String? {
    switch self {
    case .invalidDimensions:
      return "GIF dimensions must be positive and <= 65535"
    case .noFrames:
      return "At least one frame is required to encode GIF"
    case .invalidFrameByteLength:
      return "Frame RGBA byte buffer does not match width * height * 4"
    }
  }
}

/// Pure Swift MIT-clean, zero-GPL differential GIF89a encoder:
/// - Static consecutive frame delay merging
/// - Sub-frame minimum dirty rectangle (Delta Rect) with transparency index 255 & disposal=1
/// - 256-color Median-Cut adaptive palette quantization (5-5-5 RGB histogram)
/// - Fast variable-width LSB-first GIF LZW encoder
/// - NETSCAPE2.0 infinite loop application extension
public enum GifEncoder {
  private static let transparentIndex: UInt8 = 255

  public static func encode(
    width: Int,
    height: Int,
    frames: [GifFrameInput],
    diffThreshold: Int = 2
  ) throws -> GifEncodeOutput {
    guard width > 0, height > 0, width <= 65535, height <= 65535 else {
      throw GifEncoderError.invalidDimensions
    }
    guard !frames.isEmpty else {
      throw GifEncoderError.noFrames
    }

    let expectedBytes = width * height * 4
    for frame in frames where frame.rgba.count != expectedBytes {
      throw GifEncoderError.invalidFrameByteLength
    }

    // Step 1: Coalesce identical consecutive input frames before quantization
    var coalesced: [(rgba: [UInt8], durationCs: Int)] = []
    var mergedStatic = 0
    for frame in frames {
      if let lastIndex = coalesced.indices.last,
         areFramesSimilar(coalesced[lastIndex].rgba, frame.rgba, threshold: diffThreshold)
      {
        coalesced[lastIndex].durationCs += frame.durationCs
        mergedStatic += 1
      } else {
        coalesced.append((frame.rgba, frame.durationCs))
      }
    }

    // Step 2: Prepare encoded frame packets (allows post-quantization merge if delta is empty)
    struct EncodedFramePacket {
      let rect: GifDirtyRect
      let palette: [UInt8]? // nil = use Global Color Table
      let indices: [UInt8]
      let usesTransparency: Bool
      var durationCs: Int
    }

    let firstFrame = coalesced[0]
    let globalQuant = MedianCutQuantizer.quantize(
      rgba: firstFrame.rgba,
      width: width,
      height: height,
      rect: GifDirtyRect(left: 0, top: 0, width: width, height: height),
      previousInputRGBA: nil,
      previousCanvas: nil,
      diffThreshold: 0,
      maxColors: 256
    )

    var canvas = [UInt8](repeating: 0, count: width * height * 3)
    var previousInputRGBA = firstFrame.rgba
    var firstIndices = [UInt8](repeating: 0, count: width * height)
    let pixelCount = width * height
    for idx in 0..<pixelCount {
      let rgbaOffset = idx * 4
      let r = firstFrame.rgba[rgbaOffset]
      let g = firstFrame.rgba[rgbaOffset + 1]
      let b = firstFrame.rgba[rgbaOffset + 2]
      let bucket = ((Int(r) >> 3) << 10) | ((Int(g) >> 3) << 5) | (Int(b) >> 3)
      let colorIdx = globalQuant.bucketToIndex[bucket]
      firstIndices[idx] = colorIdx
      let palOff = Int(colorIdx) * 3
      let canOff = idx * 3
      canvas[canOff] = globalQuant.palette[palOff]
      canvas[canOff + 1] = globalQuant.palette[palOff + 1]
      canvas[canOff + 2] = globalQuant.palette[palOff + 2]
    }

    var packets: [EncodedFramePacket] = [
      EncodedFramePacket(
        rect: GifDirtyRect(left: 0, top: 0, width: width, height: height),
        palette: nil,
        indices: firstIndices,
        usesTransparency: false,
        durationCs: firstFrame.durationCs
      ),
    ]

    // Step 3: Differential Sub-frame Delta Rect encoding for subsequent frames
    for frameIdx in 1..<coalesced.count {
      let frame = coalesced[frameIdx]
      guard let dirty = computeDirtyRect(
        rgba: frame.rgba,
        previousInputRGBA: previousInputRGBA,
        previousCanvas: canvas,
        width: width,
        height: height,
        threshold: diffThreshold
      ) else {
        packets[packets.count - 1].durationCs += frame.durationCs
        mergedStatic += 1
        continue
      }

      let localQuant = MedianCutQuantizer.quantize(
        rgba: frame.rgba,
        width: width,
        height: height,
        rect: dirty,
        previousInputRGBA: previousInputRGBA,
        previousCanvas: canvas,
        diffThreshold: diffThreshold,
        maxColors: 255
      )

      var indices = [UInt8](repeating: transparentIndex, count: dirty.width * dirty.height)
      var outPos = 0
      for y in dirty.top..<(dirty.top + dirty.height) {
        let rowBase = y * width
        for x in dirty.left..<(dirty.left + dirty.width) {
          let pIdx = rowBase + x
          let rgbaOff = pIdx * 4
          let canOff = pIdx * 3
          let r = frame.rgba[rgbaOff]
          let g = frame.rgba[rgbaOff + 1]
          let b = frame.rgba[rgbaOff + 2]

          let unchangedFromInput = abs(Int(r) - Int(previousInputRGBA[rgbaOff])) <= diffThreshold
            && abs(Int(g) - Int(previousInputRGBA[rgbaOff + 1])) <= diffThreshold
            && abs(Int(b) - Int(previousInputRGBA[rgbaOff + 2])) <= diffThreshold
          let matchesCanvas = abs(Int(r) - Int(canvas[canOff])) <= diffThreshold
            && abs(Int(g) - Int(canvas[canOff + 1])) <= diffThreshold
            && abs(Int(b) - Int(canvas[canOff + 2])) <= diffThreshold

          if unchangedFromInput || matchesCanvas {
            indices[outPos] = transparentIndex
          } else {
            let bucket = ((Int(r) >> 3) << 10) | ((Int(g) >> 3) << 5) | (Int(b) >> 3)
            let colorIdx = localQuant.bucketToIndex[bucket]
            indices[outPos] = colorIdx
            let palOff = Int(colorIdx) * 3
            canvas[canOff] = localQuant.palette[palOff]
            canvas[canOff + 1] = localQuant.palette[palOff + 1]
            canvas[canOff + 2] = localQuant.palette[palOff + 2]
            previousInputRGBA[rgbaOff] = r
            previousInputRGBA[rgbaOff + 1] = g
            previousInputRGBA[rgbaOff + 2] = b
          }
          outPos += 1
        }
      }

      packets.append(
        EncodedFramePacket(
          rect: dirty,
          palette: localQuant.palette,
          indices: indices,
          usesTransparency: true,
          durationCs: frame.durationCs
        )
      )
    }

    // Step 4: Serialize GIF89a stream
    var out = Data()
    out.reserveCapacity(width * height + packets.count * 4096)

    // Header: "GIF89a"
    out.append(contentsOf: [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])

    // Logical Screen Descriptor
    appendUInt16LE(&out, UInt16(width))
    appendUInt16LE(&out, UInt16(height))
    out.append(0xF7) // Global Color Table = 1, color res = 7 (8-bit), sort = 0, GCT size = 7 (256)
    out.append(0x00) // Background color index
    out.append(0x00) // Pixel aspect ratio

    // Global Color Table (256 * 3 = 768 bytes)
    out.append(contentsOf: globalQuant.palette)

    // NETSCAPE2.0 Application Extension (infinite loop)
    out.append(contentsOf: [
      0x21, 0xFF, 0x0B,
      0x4E, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2E, 0x30,
      0x03, 0x01, 0x00, 0x00, 0x00,
    ])

    let lzw = GifLzwEncoder()
    var totalDurationCs = 0
    var dirtyRects: [GifDirtyRect] = []
    dirtyRects.reserveCapacity(packets.count)

    for packet in packets {
      totalDurationCs += packet.durationCs
      dirtyRects.append(packet.rect)
      let clampedDelay = UInt16(min(65535, max(2, packet.durationCs)))

      // Graphic Control Extension
      // Disposal method 1 (Do Not Dispose: 0x04) keeps prior canvas for delta composition
      let packedGce: UInt8 = packet.usesTransparency ? 0x05 : 0x04
      out.append(contentsOf: [0x21, 0xF9, 0x04, packedGce])
      appendUInt16LE(&out, clampedDelay)
      out.append(packet.usesTransparency ? transparentIndex : 0x00)
      out.append(0x00)

      // Image Descriptor
      out.append(0x2C)
      appendUInt16LE(&out, UInt16(packet.rect.left))
      appendUInt16LE(&out, UInt16(packet.rect.top))
      appendUInt16LE(&out, UInt16(packet.rect.width))
      appendUInt16LE(&out, UInt16(packet.rect.height))
      if let localPalette = packet.palette {
        out.append(0x87) // Local Color Table = 1, size = 7 (256 colors)
        out.append(contentsOf: localPalette)
      } else {
        out.append(0x00)
      }

      // LZW Image Data (minCodeSize = 8)
      out.append(0x08)
      lzw.encode(indices: packet.indices, into: &out)
      out.append(0x00) // Block terminator
    }

    // GIF Trailer
    out.append(0x3B)

    let stats = GifEncodeStats(
      inputFrameCount: frames.count,
      emittedFrameCount: packets.count,
      mergedStaticFrames: mergedStatic,
      dirtyRects: dirtyRects,
      totalDurationCs: totalDurationCs,
      byteCount: out.count
    )
    return GifEncodeOutput(data: out, stats: stats)
  }

  private static func areFramesSimilar(_ a: [UInt8], _ b: [UInt8], threshold: Int) -> Bool {
    guard a.count == b.count else { return false }
    if threshold <= 0 {
      return a == b
    }
    var idx = 0
    let count = a.count
    while idx < count {
      if abs(Int(a[idx]) - Int(b[idx])) > threshold
        || abs(Int(a[idx + 1]) - Int(b[idx + 1])) > threshold
        || abs(Int(a[idx + 2]) - Int(b[idx + 2])) > threshold
      {
        return false
      }
      idx += 4
    }
    return true
  }

  private static func computeDirtyRect(
    rgba: [UInt8],
    previousInputRGBA: [UInt8],
    previousCanvas: [UInt8],
    width: Int,
    height: Int,
    threshold: Int
  ) -> GifDirtyRect? {
    var minX = width
    var minY = height
    var maxX = -1
    var maxY = -1

    for y in 0..<height {
      let rowBase = y * width
      for x in 0..<width {
        let pIdx = rowBase + x
        let rgbaOff = pIdx * 4
        let canOff = pIdx * 3
        let r = Int(rgba[rgbaOff])
        let g = Int(rgba[rgbaOff + 1])
        let b = Int(rgba[rgbaOff + 2])

        let changedFromInput = abs(r - Int(previousInputRGBA[rgbaOff])) > threshold
          || abs(g - Int(previousInputRGBA[rgbaOff + 1])) > threshold
          || abs(b - Int(previousInputRGBA[rgbaOff + 2])) > threshold
        guard changedFromInput else { continue }

        let changedFromCanvas = abs(r - Int(previousCanvas[canOff])) > threshold
          || abs(g - Int(previousCanvas[canOff + 1])) > threshold
          || abs(b - Int(previousCanvas[canOff + 2])) > threshold
        if changedFromCanvas {
          if x < minX { minX = x }
          if x > maxX { maxX = x }
          if y < minY { minY = y }
          if y > maxY { maxY = y }
        }
      }
    }

    guard maxX >= minX, maxY >= minY else {
      return nil
    }
    return GifDirtyRect(
      left: minX,
      top: minY,
      width: maxX - minX + 1,
      height: maxY - minY + 1
    )
  }

  private static func appendUInt16LE(_ data: inout Data, _ value: UInt16) {
    data.append(UInt8(value & 0xFF))
    data.append(UInt8((value >> 8) & 0xFF))
  }
}

// MARK: - 256-Color Median-Cut Quantizer (5-5-5 RGB Histogram)

private struct QuantizationResult {
  let palette: [UInt8] // 256 * 3 bytes
  let bucketToIndex: [UInt8] // 32768 entries
}

private enum MedianCutQuantizer {
  private struct ColorBucket {
    let bucketIndex: Int
    let count: Int
    let r: Int
    let g: Int
    let b: Int
  }

  private struct ColorBox {
    var buckets: ArraySlice<ColorBucket>
    var minR: Int = 255
    var maxR: Int = 0
    var minG: Int = 255
    var maxG: Int = 0
    var minB: Int = 255
    var maxB: Int = 0
    var totalCount: Int = 0

    init(buckets: ArraySlice<ColorBucket>) {
      self.buckets = buckets
      recomputeBounds()
    }

    mutating func recomputeBounds() {
      minR = 255; maxR = 0
      minG = 255; maxG = 0
      minB = 255; maxB = 0
      totalCount = 0
      for item in buckets {
        if item.r < minR { minR = item.r }
        if item.r > maxR { maxR = item.r }
        if item.g < minG { minG = item.g }
        if item.g > maxG { maxG = item.g }
        if item.b < minB { minB = item.b }
        if item.b > maxB { maxB = item.b }
        totalCount += item.count
      }
    }

    var widestRange: Int {
      max(maxR - minR, max(maxG - minG, maxB - minB))
    }

    var widestChannel: Int {
      let rr = maxR - minR
      let gr = maxG - minG
      let br = maxB - minB
      if gr >= rr && gr >= br { return 1 }
      if rr >= br { return 0 }
      return 2
    }

    var priority: Double {
      guard buckets.count > 1 else { return -1.0 }
      return Double(widestRange) * sqrt(Double(max(1, totalCount)))
    }
  }

  static func quantize(
    rgba: [UInt8],
    width: Int,
    height: Int,
    rect: GifDirtyRect,
    previousInputRGBA: [UInt8]?,
    previousCanvas: [UInt8]?,
    diffThreshold: Int,
    maxColors: Int
  ) -> QuantizationResult {
    let bucketCount = 32 * 32 * 32
    var counts = [Int](repeating: 0, count: bucketCount)
    var sumR = [Int](repeating: 0, count: bucketCount)
    var sumG = [Int](repeating: 0, count: bucketCount)
    var sumB = [Int](repeating: 0, count: bucketCount)

    let endY = min(height, rect.top + rect.height)
    let endX = min(width, rect.left + rect.width)

    for y in rect.top..<endY {
      let rowBase = y * width
      for x in rect.left..<endX {
        let pIdx = rowBase + x
        let rgbaOff = pIdx * 4
        let r = Int(rgba[rgbaOff])
        let g = Int(rgba[rgbaOff + 1])
        let b = Int(rgba[rgbaOff + 2])

        if let prevIn = previousInputRGBA {
          if abs(r - Int(prevIn[rgbaOff])) <= diffThreshold
            && abs(g - Int(prevIn[rgbaOff + 1])) <= diffThreshold
            && abs(b - Int(prevIn[rgbaOff + 2])) <= diffThreshold
          {
            continue
          }
        }
        if let prev = previousCanvas {
          let canOff = pIdx * 3
          if abs(r - Int(prev[canOff])) <= diffThreshold
            && abs(g - Int(prev[canOff + 1])) <= diffThreshold
            && abs(b - Int(prev[canOff + 2])) <= diffThreshold
          {
            continue
          }
        }

        let bucket = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3)
        counts[bucket] += 1
        sumR[bucket] += r
        sumG[bucket] += g
        sumB[bucket] += b
      }
    }

    var activeBuckets: [ColorBucket] = []
    activeBuckets.reserveCapacity(1024)
    for bIdx in 0..<bucketCount {
      let c = counts[bIdx]
      if c > 0 {
        activeBuckets.append(
          ColorBucket(
            bucketIndex: bIdx,
            count: c,
            r: sumR[bIdx] / c,
            g: sumG[bIdx] / c,
            b: sumB[bIdx] / c
          )
        )
      }
    }

    var palette = [UInt8](repeating: 0, count: 256 * 3)
    var bucketToIndex = [UInt8](repeating: 0, count: bucketCount)

    if activeBuckets.isEmpty {
      return QuantizationResult(palette: palette, bucketToIndex: bucketToIndex)
    }

    let colorLimit = max(1, min(256, maxColors))
    var paletteCount = 0

    if activeBuckets.count <= colorLimit {
      for (i, item) in activeBuckets.enumerated() {
        palette[i * 3] = UInt8(item.r)
        palette[i * 3 + 1] = UInt8(item.g)
        palette[i * 3 + 2] = UInt8(item.b)
        bucketToIndex[item.bucketIndex] = UInt8(i)
      }
      return QuantizationResult(palette: palette, bucketToIndex: bucketToIndex)
    }

    // Median-Cut splitting
    var boxes: [ColorBox] = [ColorBox(buckets: activeBuckets[...])]
    boxes.reserveCapacity(colorLimit)

    while boxes.count < colorLimit {
      var bestIdx = -1
      var bestPriority = 0.0
      for i in 0..<boxes.count {
        let p = boxes[i].priority
        if p > bestPriority {
          bestPriority = p
          bestIdx = i
        }
      }
      if bestIdx < 0 { break }

      let box = boxes.remove(at: bestIdx)
      let channel = box.widestChannel
      var sorted = Array(box.buckets)
      switch channel {
      case 0:
        sorted.sort { $0.r < $1.r }
      case 1:
        sorted.sort { $0.g < $1.g }
      default:
        sorted.sort { $0.b < $1.b }
      }

      let halfTarget = box.totalCount / 2
      var accum = 0
      var splitAt = 1
      for i in 0..<(sorted.count - 1) {
        accum += sorted[i].count
        splitAt = i + 1
        if accum >= halfTarget {
          break
        }
      }

      boxes.append(ColorBox(buckets: sorted[0..<splitAt]))
      boxes.append(ColorBox(buckets: sorted[splitAt..<sorted.count]))
    }

    paletteCount = boxes.count
    var palR = [Int](repeating: 0, count: paletteCount)
    var palG = [Int](repeating: 0, count: paletteCount)
    var palB = [Int](repeating: 0, count: paletteCount)

    for (i, box) in boxes.enumerated() {
      var rTot = 0
      var gTot = 0
      var bTot = 0
      var cTot = 0
      for item in box.buckets {
        rTot += item.r * item.count
        gTot += item.g * item.count
        bTot += item.b * item.count
        cTot += item.count
      }
      let safeC = max(1, cTot)
      let r = min(255, max(0, rTot / safeC))
      let g = min(255, max(0, gTot / safeC))
      let b = min(255, max(0, bTot / safeC))
      palR[i] = r
      palG[i] = g
      palB[i] = b
      palette[i * 3] = UInt8(r)
      palette[i * 3 + 1] = UInt8(g)
      palette[i * 3 + 2] = UInt8(b)
    }

    // Assign every occupied 5-5-5 bucket to its nearest palette entry (perceptual RGB weights)
    for item in activeBuckets {
      var bestIndex = 0
      var bestDist = Int.max
      for i in 0..<paletteCount {
        let dr = item.r - palR[i]
        let dg = item.g - palG[i]
        let db = item.b - palB[i]
        let dist = 2 * dr * dr + 4 * dg * dg + db * db
        if dist < bestDist {
          bestDist = dist
          bestIndex = i
          if dist == 0 { break }
        }
      }
      bucketToIndex[item.bucketIndex] = UInt8(bestIndex)
    }

    return QuantizationResult(palette: palette, bucketToIndex: bucketToIndex)
  }
}

// MARK: - GIF89a Variable-Width LSB-First LZW Encoder

private final class GifLzwEncoder {
  private static let tableSize = 16384
  private static let tableMask = tableSize - 1
  private static let clearCode: Int = 256
  private static let eoiCode: Int = 257
  private static let maxCode: Int = 4096

  private var keys = [UInt32](repeating: 0, count: tableSize)
  private var values = [UInt16](repeating: 0, count: tableSize)
  private var generations = [UInt32](repeating: 0, count: tableSize)
  private var currentGen: UInt32 = 1

  func encode(indices: [UInt8], into output: inout Data) {
    var bitBuffer: UInt32 = 0
    var bitCount = 0
    var subBlock = [UInt8](repeating: 0, count: 255)
    var subBlockLen = 0

    func flushSubBlock() {
      guard subBlockLen > 0 else { return }
      output.append(UInt8(subBlockLen))
      output.append(contentsOf: subBlock[0..<subBlockLen])
      subBlockLen = 0
    }

    func emitCode(_ code: Int, size: Int) {
      bitBuffer |= UInt32(code) << UInt32(bitCount)
      bitCount += size
      while bitCount >= 8 {
        subBlock[subBlockLen] = UInt8(bitBuffer & 0xFF)
        subBlockLen += 1
        if subBlockLen == 255 {
          flushSubBlock()
        }
        bitBuffer >>= 8
        bitCount -= 8
      }
    }

    func resetTable() {
      currentGen &+= 1
      if currentGen == 0 {
        generations.withUnsafeMutableBufferPointer { buf in
          buf.initialize(repeating: 0)
        }
        currentGen = 1
      }
    }

    resetTable()
    var codeSize = 9
    var nextCode = 258

    emitCode(Self.clearCode, size: codeSize)

    guard !indices.isEmpty else {
      emitCode(Self.eoiCode, size: codeSize)
      if bitCount > 0 {
        subBlock[subBlockLen] = UInt8(bitBuffer & 0xFF)
        subBlockLen += 1
      }
      flushSubBlock()
      return
    }

    var prefix = Int(indices[0])

    for i in 1..<indices.count {
      let symbol = Int(indices[i])
      let key = (UInt32(prefix) << 8) | UInt32(symbol)
      var slot = Int(((key &* 2654435761) >> 18) & UInt32(Self.tableMask))

      var found = false
      while generations[slot] == currentGen {
        if keys[slot] == key {
          prefix = Int(values[slot])
          found = true
          break
        }
        slot = (slot + 1) & Self.tableMask
      }

      if !found {
        emitCode(prefix, size: codeSize)
        if nextCode < Self.maxCode {
          generations[slot] = currentGen
          keys[slot] = key
          values[slot] = UInt16(nextCode)
          nextCode += 1
          // Encoder stays 1 step ahead of decoder: bump codeSize once nextCode exceeds 2^codeSize
          if nextCode > (1 << codeSize) && codeSize < 12 {
            codeSize += 1
          }
        } else {
          emitCode(Self.clearCode, size: codeSize)
          resetTable()
          codeSize = 9
          nextCode = 258
        }
        prefix = symbol
      }
    }

    emitCode(prefix, size: codeSize)
    emitCode(Self.eoiCode, size: codeSize)
    if bitCount > 0 {
      subBlock[subBlockLen] = UInt8(bitBuffer & 0xFF)
      subBlockLen += 1
    }
    flushSubBlock()
  }
}
