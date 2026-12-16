import AVFoundation
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

public enum TimelinePreviewError: LocalizedError {
  case fileNotFound(String)

  public var errorDescription: String? {
    switch self {
    case let .fileNotFound(path):
      return "Video file not found: \(path)"
    }
  }
}

public enum TimelinePreviewCommand {
  /// Generates evenly-spaced lightweight JPEG filmstrip thumbnails plus normalized
  /// `[0, 1]` audio waveform amplitude peaks in a single native pass.
  public static func generate(
    videoPath: String,
    frameCount: Int = 12,
    peakCount: Int = 80,
    thumbWidth: Int = 180
  ) async throws -> TimelinePreviewResponsePayload {
    let videoURL = URL(fileURLWithPath: videoPath)
    guard FileManager.default.fileExists(atPath: videoURL.path) else {
      throw TimelinePreviewError.fileNotFound(videoPath)
    }

    let safeFrameCount = max(1, min(frameCount, 24))
    let safePeakCount = max(8, min(peakCount, 200))
    let safeThumbWidth = max(64, min(thumbWidth, 360))

    let asset = AVURLAsset(url: videoURL)
    let duration = try await asset.load(.duration)
    let rawDurationSec = CMTimeGetSeconds(duration)
    let durationSec = rawDurationSec.isFinite ? max(0.0, rawDurationSec) : 0.0
    let durationMs = durationSec.isFinite && durationSec * 1000.0 <= Double(Int.max)
      ? Int((durationSec * 1000.0).rounded())
      : 0

    async let filmstripTask = extractFilmstripThumbnails(
      asset: asset,
      durationSec: durationSec,
      frameCount: safeFrameCount,
      thumbWidth: safeThumbWidth
    )
    async let waveformTask = extractAudioWaveformPeaks(
      asset: asset,
      durationSec: durationSec,
      peakCount: safePeakCount
    )

    let (hasVideoTrack, thumbnails) = await filmstripTask
    let (hasAudio, peaks) = await waveformTask
    let ok = !(hasVideoTrack && durationSec > 0 && thumbnails.isEmpty)

    return TimelinePreviewResponsePayload(
      ok: ok,
      durationMs: durationMs,
      hasAudio: hasAudio,
      thumbnails: thumbnails,
      waveformPeaks: peaks
    )
  }

  private static func extractFilmstripThumbnails(
    asset: AVURLAsset,
    durationSec: Double,
    frameCount: Int,
    thumbWidth: Int
  ) async -> (Bool, [TimelineThumbnailPayload]) {
    let videoTracks = (try? await asset.loadTracks(withMediaType: .video)) ?? []
    guard !videoTracks.isEmpty else {
      return (false, [])
    }

    let generator = AVAssetImageGenerator(asset: asset)
    generator.appliesPreferredTrackTransform = true
    generator.maximumSize = CGSize(width: thumbWidth, height: thumbWidth)

    if durationSec <= 0 {
      generator.requestedTimeToleranceBefore = .positiveInfinity
      generator.requestedTimeToleranceAfter = .positiveInfinity
      if let fallback = try? await generator.image(at: .zero) {
        let thumb: TimelineThumbnailPayload? = autoreleasepool {
          guard let jpegData = encodeJPEG(fallback.image, quality: 0.58) else { return nil }
          return TimelineThumbnailPayload(
            timeMs: 0,
            dataUrl: "data:image/jpeg;base64,\(jpegData.base64EncodedString())"
          )
        }
        if let thumb {
          return (true, [thumb])
        }
      }
      return (true, [])
    }

    let actualFrameCount = durationSec < 3.0
      ? min(frameCount, max(1, Int(ceil(durationSec * 4.0))))
      : frameCount
    let toleranceSec = min(1.0, max(0.03, durationSec / Double(actualFrameCount * 2)))
    let tolerance = CMTime(seconds: toleranceSec, preferredTimescale: 600)
    generator.requestedTimeToleranceBefore = tolerance
    generator.requestedTimeToleranceAfter = tolerance

    var results: [TimelineThumbnailPayload] = []
    results.reserveCapacity(actualFrameCount)

    for index in 0..<actualFrameCount {
      let fraction = (Double(index) + 0.5) / Double(actualFrameCount)
      let sampleSec = max(0.0, min(durationSec * 0.995, durationSec * fraction))
      let cmTime = CMTime(seconds: sampleSec, preferredTimescale: 600)
      do {
        let generated = try await generator.image(at: cmTime)
        let thumb: TimelineThumbnailPayload? = autoreleasepool {
          guard let jpegData = encodeJPEG(generated.image, quality: 0.58) else { return nil }
          return TimelineThumbnailPayload(
            timeMs: Int((sampleSec * 1000.0).rounded()),
            dataUrl: "data:image/jpeg;base64,\(jpegData.base64EncodedString())"
          )
        }
        if let thumb {
          results.append(thumb)
        }
      } catch {
        // Retry once at frame 0 with wide tolerance if only a single frame is available near EOF
        if index == 0 {
          generator.requestedTimeToleranceBefore = .positiveInfinity
          generator.requestedTimeToleranceAfter = .positiveInfinity
          defer {
            generator.requestedTimeToleranceBefore = tolerance
            generator.requestedTimeToleranceAfter = tolerance
          }
          if let fallback = try? await generator.image(at: .zero) {
            let thumb: TimelineThumbnailPayload? = autoreleasepool {
              guard let jpegData = encodeJPEG(fallback.image, quality: 0.58) else { return nil }
              return TimelineThumbnailPayload(
                timeMs: 0,
                dataUrl: "data:image/jpeg;base64,\(jpegData.base64EncodedString())"
              )
            }
            if let thumb {
              results.append(thumb)
            }
          }
        }
      }
    }

    return (true, results)
  }

  private static func extractAudioWaveformPeaks(
    asset: AVURLAsset,
    durationSec: Double,
    peakCount: Int
  ) async -> (Bool, [Double]) {
    guard let audioTracks = try? await asset.loadTracks(withMediaType: .audio),
          let track = audioTracks.first
    else {
      return (false, [])
    }

    var effectiveDurationSec = durationSec
    if effectiveDurationSec <= 0, let timeRange = try? await track.load(.timeRange) {
      let trackDuration = CMTimeGetSeconds(timeRange.duration)
      if trackDuration.isFinite && trackDuration > 0 {
        effectiveDurationSec = trackDuration
      }
    }

    guard let reader = try? AVAssetReader(asset: asset) else {
      return (true, Array(repeating: 0.0, count: peakCount))
    }
    defer {
      if reader.status == .reading {
        reader.cancelReading()
      }
    }

    let sampleRate = 8_000.0
    let outputSettings: [String: Any] = [
      AVFormatIDKey: kAudioFormatLinearPCM,
      AVLinearPCMBitDepthKey: 16,
      AVLinearPCMIsFloatKey: false,
      AVLinearPCMIsBigEndianKey: false,
      AVLinearPCMIsNonInterleaved: false,
      AVNumberOfChannelsKey: 1,
      AVSampleRateKey: sampleRate,
    ]
    let output = AVAssetReaderTrackOutput(track: track, outputSettings: outputSettings)
    output.alwaysCopiesSampleData = false
    guard reader.canAdd(output) else {
      return (true, Array(repeating: 0.0, count: peakCount))
    }
    reader.add(output)
    guard reader.startReading() else {
      return (true, Array(repeating: 0.0, count: peakCount))
    }

    // O(peakCount) streaming accumulators: never buffer full PCM waveform in memory.
    var binSumSq = [Double](repeating: 0.0, count: peakCount)
    var binMax = [Double](repeating: 0.0, count: peakCount)
    var binCounts = [Int](repeating: 0, count: peakCount)
    var scratch: [Int16] = []
    var totalSamplesProcessed: Int64 = 0

    let estimatedTotalSamples = effectiveDurationSec > 0
      ? max(Double(peakCount), effectiveDurationSec * sampleRate)
      : 0.0
    let invDurationBins = effectiveDurationSec > 0 ? (Double(peakCount) / effectiveDurationSec) : 0.0
    let invSampleRate = 1.0 / sampleRate
    let invEstimatedTotalBins = estimatedTotalSamples > 0 ? (Double(peakCount) / estimatedTotalSamples) : 0.0

    while reader.status == .reading {
      let hasNext: Bool = autoreleasepool {
        guard let sampleBuffer = output.copyNextSampleBuffer() else {
          return false
        }
        guard let blockBuffer = CMSampleBufferGetDataBuffer(sampleBuffer) else {
          return true
        }
        let totalBytes = CMBlockBufferGetDataLength(blockBuffer)
        let sampleCount = totalBytes / MemoryLayout<Int16>.size
        guard sampleCount > 0 else {
          return true
        }

        let copyBytes = sampleCount * MemoryLayout<Int16>.size
        if scratch.count < sampleCount {
          scratch = [Int16](repeating: 0, count: sampleCount)
        }
        let copyStatus = scratch.withUnsafeMutableBytes { rawBuf -> OSStatus in
          guard let baseAddress = rawBuf.baseAddress else {
            return kCMBlockBufferBadPointerParameterErr
          }
          return CMBlockBufferCopyDataBytes(
            blockBuffer,
            atOffset: 0,
            dataLength: copyBytes,
            destination: baseAddress
          )
        }
        guard copyStatus == kCMBlockBufferNoErr else {
          return true
        }

        let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        let ptsSec = CMTimeGetSeconds(pts)
        let usePts = effectiveDurationSec > 0
          && pts.isValid
          && !pts.isIndefinite
          && ptsSec.isFinite
          && ptsSec >= 0.0

        let basePos = usePts
          ? (ptsSec * invDurationBins)
          : (Double(totalSamplesProcessed) * invEstimatedTotalBins)
        let stepPos = usePts
          ? (invSampleRate * invDurationBins)
          : invEstimatedTotalBins

        for i in 0..<sampleCount {
          let pos = basePos + Double(i) * stepPos
          let rawBin = pos.isFinite ? Int(min(Double(peakCount), max(-1.0, pos))) : 0
          let bin = rawBin < 0 ? 0 : (rawBin >= peakCount ? peakCount - 1 : rawBin)
          let raw = scratch[i]
          let mag = raw == Int16.min ? 32767.0 : Double(abs(Int32(raw)))
          let norm = mag / 32767.0
          binSumSq[bin] += norm * norm
          if norm > binMax[bin] {
            binMax[bin] = norm
          }
          binCounts[bin] += 1
        }
        totalSamplesProcessed += Int64(sampleCount)
        return true
      }
      if !hasNext {
        break
      }
    }

    if totalSamplesProcessed == 0 {
      return (true, Array(repeating: 0.0, count: peakCount))
    }

    // Aggregate into `peakCount` bins using blended RMS + peak for crisp visual readability
    var rawBins = [Double](repeating: 0.0, count: peakCount)
    var globalMax = 0.0

    for bin in 0..<peakCount {
      let count = binCounts[bin]
      guard count > 0 else { continue }
      let rms = sqrt(binSumSq[bin] / Double(count))
      let blended = (rms * 0.65) + (binMax[bin] * 0.35)
      rawBins[bin] = blended
      if blended > globalMax {
        globalMax = blended
      }
    }

    // Normalize softly so quiet speech is visible while true silence (< 0.004) remains zero
    let scale = globalMax > 0.02 ? (1.0 / globalMax) : 1.0
    let normalized = rawBins.map { val -> Double in
      if !val.isFinite || val < 0.004 {
        return 0.0
      }
      let boosted = min(1.0, max(0.0, val * scale))
      return (boosted * 1000.0).rounded() / 1000.0
    }

    return (true, normalized)
  }

  private static func encodeJPEG(_ image: CGImage, quality: Double) -> Data? {
    let mutableData = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(
      mutableData,
      UTType.jpeg.identifier as CFString,
      1,
      nil
    ) else {
      return nil
    }
    let options: [CFString: Any] = [
      kCGImageDestinationLossyCompressionQuality: quality,
    ]
    CGImageDestinationAddImage(dest, image, options as CFDictionary)
    guard CGImageDestinationFinalize(dest) else {
      return nil
    }
    return mutableData as Data
  }
}
