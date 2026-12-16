import AVFoundation
import CoreGraphics
import Foundation

public struct EvenSize: Equatable, Sendable {
  public let width: Int
  public let height: Int

  public init(width: Int, height: Int) {
    self.width = width
    self.height = height
  }
}

public struct PrBitratePlan: Equatable, Sendable {
  public let targetBudgetBytes: Int
  public let videoBitrate: Int
  public let audioBitrate: Int
  public let outputSize: EvenSize

  public init(
    targetBudgetBytes: Int,
    videoBitrate: Int,
    audioBitrate: Int,
    outputSize: EvenSize
  ) {
    self.targetBudgetBytes = targetBudgetBytes
    self.videoBitrate = videoBitrate
    self.audioBitrate = audioBitrate
    self.outputSize = outputSize
  }
}

public enum EncodingMath {
  public static let minEvenDimension = 16
  public static let defaultMaxWidth = 3840
  public static let defaultMaxHeight = 2160
  public static let minVideoBitrate = 2_000_000
  public static let maxVideoBitrate = 14_000_000
  public static let defaultAudioBitrate = 160_000
  public static let defaultPrMaxBytes = 10 * 1024 * 1024
  public static let defaultPrTargetBytes = 9_200_000
  public static let maxGifWidth = 720
  public static let maxGifDurationMs: Double = 30_000.0

  /// Rounds an integer to an even pixel dimension clamped into `[minEvenDimension, maxEven]`.
  public static func alignEven(_ value: Double, maxEven: Int) -> Int {
    let clampedMax = max(minEvenDimension, (maxEven / 2) * 2)
    guard value.isFinite, value > 0 else { return minEvenDimension }
    let rounded = Int((value / 2.0).rounded()) * 2
    return min(clampedMax, max(minEvenDimension, rounded))
  }

  /// Computes even-aligned physical dimensions (`>= 16px`, capped to `maxWidth x maxHeight`
  /// while preserving aspect ratio).
  public static func evenPhysicalSize(
    logicalWidth: Double,
    logicalHeight: Double,
    scaleFactor: Double,
    maxWidth: Int = defaultMaxWidth,
    maxHeight: Int = defaultMaxHeight
  ) -> EvenSize {
    let safeScale = scaleFactor.isFinite && scaleFactor >= 1.0 ? scaleFactor : 1.0
    let safeMaxW = max(minEvenDimension, (maxWidth / 2) * 2)
    let safeMaxH = max(minEvenDimension, (maxHeight / 2) * 2)

    let rawW = max(Double(minEvenDimension), logicalWidth.isFinite ? logicalWidth * safeScale : Double(minEvenDimension))
    let rawH = max(Double(minEvenDimension), logicalHeight.isFinite ? logicalHeight * safeScale : Double(minEvenDimension))

    let scaleDown = min(1.0, min(Double(safeMaxW) / rawW, Double(safeMaxH) / rawH))
    let scaledW = rawW * scaleDown
    let scaledH = rawH * scaleDown

    return EvenSize(
      width: alignEven(scaledW, maxEven: safeMaxW),
      height: alignEven(scaledH, maxEven: safeMaxH)
    )
  }

  /// Area-adaptive H.264 bitrate in `[2 Mbps, 14 Mbps]`.
  public static func adaptiveVideoBitrate(width: Int, height: Int, fps: Int) -> Int {
    let pixels = Double(max(width, minEvenDimension)) * Double(max(height, minEvenDimension))
    let base30Fps = pixels * 2.9 // 1080p@30fps ~= 6.0 Mbps
    let fpsMultiplier = fps >= 50 ? 1.45 : 1.0
    let raw = Int((base30Fps * fpsMultiplier).rounded())
    return min(maxVideoBitrate, max(minVideoBitrate, raw))
  }

  /// Computes target bitrate & optional downscale plan to guarantee `< prMaxBytes` (default target 9.2MB for 10MB PR limit).
  public static func computePrBitratePlan(
    sourceWidth: Int,
    sourceHeight: Int,
    durationSec: Double,
    includeAudio: Bool,
    prMaxBytes: Int = defaultPrMaxBytes
  ) -> PrBitratePlan {
    let safeMaxBytes = max(512_000, prMaxBytes)
    let budgetBytes: Int
    if safeMaxBytes == defaultPrMaxBytes {
      budgetBytes = defaultPrTargetBytes
    } else {
      budgetBytes = max(256_000, Int(floor(Double(safeMaxBytes) * 0.877)))
    }

    let safeDuration = max(0.5, durationSec.isFinite ? durationSec : 1.0)
    let audioBitrate: Int
    if !includeAudio {
      audioBitrate = 0
    } else if safeDuration > 180.0 {
      audioBitrate = 64_000
    } else if safeDuration > 60.0 {
      audioBitrate = 96_000
    } else {
      audioBitrate = 128_000
    }

    let totalBitsPerSec = floor((Double(budgetBytes) * 8.0) / safeDuration)
    let rawVideoBitrate = Int(totalBitsPerSec) - audioBitrate
    let videoBitrate = min(maxVideoBitrate, max(160_000, rawVideoBitrate))

    var targetW = sourceWidth
    var targetH = sourceHeight
    let isPortrait = sourceHeight > sourceWidth
    if videoBitrate < 600_000 && max(targetW, targetH) > 960 {
      let sized = evenPhysicalSize(
        logicalWidth: Double(sourceWidth),
        logicalHeight: Double(sourceHeight),
        scaleFactor: 1.0,
        maxWidth: isPortrait ? 540 : 960,
        maxHeight: isPortrait ? 960 : 540
      )
      targetW = sized.width
      targetH = sized.height
    } else if videoBitrate < 1_800_000 && max(targetW, targetH) > 1280 {
      let sized = evenPhysicalSize(
        logicalWidth: Double(sourceWidth),
        logicalHeight: Double(sourceHeight),
        scaleFactor: 1.0,
        maxWidth: isPortrait ? 720 : 1280,
        maxHeight: isPortrait ? 1280 : 720
      )
      targetW = sized.width
      targetH = sized.height
    } else {
      let sized = evenPhysicalSize(
        logicalWidth: Double(sourceWidth),
        logicalHeight: Double(sourceHeight),
        scaleFactor: 1.0,
        maxWidth: defaultMaxWidth,
        maxHeight: defaultMaxHeight
      )
      targetW = sized.width
      targetH = sized.height
    }

    return PrBitratePlan(
      targetBudgetBytes: budgetBytes,
      videoBitrate: videoBitrate,
      audioBitrate: audioBitrate,
      outputSize: EvenSize(width: targetW, height: targetH)
    )
  }

  /// Computes sorted, non-overlapping kept timeline segments after applying `trim` and subtracting `cutSegments`.
  public static func computeKeptSegments(
    durationMs: Double,
    trim: TimeRangeMs?,
    cutSegments: [TimeRangeMs]?
  ) -> [TimeRangeMs] {
    guard durationMs.isFinite, durationMs > 0 else { return [] }

    let trimStart = max(0.0, min(durationMs, trim?.startMs ?? 0.0))
    let trimEnd = max(trimStart, min(durationMs, trim?.endMs ?? durationMs))
    guard trimEnd - trimStart >= 1.0 else { return [] }

    var normalizedCuts: [(Double, Double)] = []
    for seg in cutSegments ?? [] {
      let s = max(trimStart, min(trimEnd, seg.startMs))
      let e = max(trimStart, min(trimEnd, seg.endMs))
      if e - s >= 1.0 {
        normalizedCuts.append((s, e))
      }
    }
    normalizedCuts.sort { $0.0 < $1.0 }

    var mergedCuts: [(Double, Double)] = []
    for cut in normalizedCuts {
      if let last = mergedCuts.last, cut.0 <= last.1 {
        mergedCuts[mergedCuts.count - 1] = (last.0, max(last.1, cut.1))
      } else {
        mergedCuts.append(cut)
      }
    }

    var kept: [TimeRangeMs] = []
    var cursor = trimStart
    for cut in mergedCuts {
      if cut.0 - cursor >= 1.0 {
        kept.append(TimeRangeMs(startMs: cursor, endMs: cut.0))
      }
      cursor = max(cursor, cut.1)
    }
    if trimEnd - cursor >= 1.0 {
      kept.append(TimeRangeMs(startMs: cursor, endMs: trimEnd))
    }

    return kept
  }

  /// VideoToolbox 8-bit H.264 High Profile + ITU_R_709_2 + MaxKeyFrameIntervalDuration = 1.0s.
  public static func videoOutputSettings(
    width: Int,
    height: Int,
    fps: Int,
    bitrate: Int
  ) -> [String: Any] {
    let clampedFps = max(1, fps)
    return [
      AVVideoCodecKey: AVVideoCodecType.h264,
      AVVideoWidthKey: width,
      AVVideoHeightKey: height,
      AVVideoColorPropertiesKey: [
        AVVideoColorPrimariesKey: AVVideoColorPrimaries_ITU_R_709_2,
        AVVideoTransferFunctionKey: AVVideoTransferFunction_ITU_R_709_2,
        AVVideoYCbCrMatrixKey: AVVideoYCbCrMatrix_ITU_R_709_2,
      ],
      AVVideoCompressionPropertiesKey: [
        AVVideoAverageBitRateKey: bitrate,
        AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
        AVVideoMaxKeyFrameIntervalDurationKey: 1.0,
        AVVideoMaxKeyFrameIntervalKey: clampedFps,
        AVVideoExpectedSourceFrameRateKey: clampedFps,
        AVVideoAllowFrameReorderingKey: false,
      ] as [String: Any],
    ]
  }

  /// AAC-LC 48kHz Stereo audio writer settings.
  public static func audioOutputSettings(bitrate: Int = defaultAudioBitrate) -> [String: Any] {
    return [
      AVFormatIDKey: kAudioFormatMPEG4AAC,
      AVSampleRateKey: 48_000.0,
      AVNumberOfChannelsKey: 2,
      AVEncoderBitRateKey: bitrate,
    ]
  }
}
