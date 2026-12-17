import AVFoundation
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

public enum ExtractFrameError: LocalizedError {
  case fileNotFound(String)
  case imageGenerationFailed(String)
  case encodeFailed(String)

  public var errorDescription: String? {
    switch self {
    case let .fileNotFound(path):
      return "Video file not found: \(path)"
    case let .imageGenerationFailed(detail):
      return "Failed to extract video frame: \(detail)"
    case let .encodeFailed(detail):
      return "Failed to encode image: \(detail)"
    }
  }
}

public enum ExtractFrameCommand {
  /// Extracts a frame at exact `timeMs` with zero tolerance and writes PNG to `outputPngPath`.
  public static func extractFrame(
    videoPath: String,
    timeMs: Double,
    outputPngPath: String
  ) async throws -> ExtractFrameResponsePayload {
    let videoURL = URL(fileURLWithPath: videoPath)
    guard FileManager.default.fileExists(atPath: videoURL.path) else {
      throw ExtractFrameError.fileNotFound(videoPath)
    }

    let asset = AVURLAsset(url: videoURL)
    let duration = try await asset.load(.duration)
    let durationSec = max(0.0, CMTimeGetSeconds(duration).isFinite ? CMTimeGetSeconds(duration) : 0.0)
    let requestedSec = max(0.0, min(durationSec, (timeMs.isFinite ? timeMs : 0.0) / 1000.0))

    let generator = AVAssetImageGenerator(asset: asset)
    generator.appliesPreferredTrackTransform = true
    generator.requestedTimeToleranceBefore = .zero
    generator.requestedTimeToleranceAfter = .zero

    let cgImage: CGImage
    let actualTime: CMTime
    do {
      let targetTime = CMTime(seconds: requestedSec, preferredTimescale: 600)
      let result = try await generator.image(at: targetTime)
      cgImage = result.image
      actualTime = result.actualTime
    } catch {
      // Fallback when requestedSec is right on EOF boundary: step back by 1 frame (~33ms)
      let fallbackSec = max(0.0, min(requestedSec, max(0.0, durationSec - 0.034)))
      do {
        let fallbackTime = CMTime(seconds: fallbackSec, preferredTimescale: 600)
        let result = try await generator.image(at: fallbackTime)
        cgImage = result.image
        actualTime = result.actualTime
      } catch let fallbackError {
        throw ExtractFrameError.imageGenerationFailed(fallbackError.localizedDescription)
      }
    }

    let outputURL = URL(fileURLWithPath: outputPngPath)
    try ensureParentDirectory(for: outputURL)
    try writeImage(cgImage, to: outputURL, utType: UTType.png, quality: nil)

    let actualSec = CMTimeGetSeconds(actualTime)
    let actualTimeMs: Int? = actualSec.isFinite && actualSec >= 0 ? Int(round(actualSec * 1000.0)) : nil
    let actualFrameDurationMs = await resolveFrameDurationMs(
      asset: asset,
      actualSec: actualSec,
      durationSec: durationSec
    )

    return ExtractFrameResponsePayload(
      ok: true,
      outputPath: outputURL.path,
      width: cgImage.width,
      height: cgImage.height,
      actualTimeMs: actualTimeMs,
      actualFrameDurationMs: actualFrameDurationMs
    )
  }

  /// Resolves the presentation duration (in milliseconds) of the frame displayed at `actualSec`
  /// by inspecting compressed sample timestamps via `AVAssetReaderTrackOutput(outputSettings: nil)`
  /// (demux-only, zero pixel decode). Handles VFR long held frames and EOF frames fail-closed.
  private static func resolveFrameDurationMs(
    asset: AVAsset,
    actualSec: Double,
    durationSec: Double
  ) async -> Int? {
    guard actualSec.isFinite && actualSec >= 0 else { return nil }
    guard let videoTrack = try? await asset.loadTracks(withMediaType: .video).first else {
      return nil
    }
    guard let reader = try? AVAssetReader(asset: asset) else {
      return nil
    }

    let windowStartSec = max(0.0, actualSec - 0.5)
    let windowDurationSec = max(1.0, durationSec - windowStartSec + 1.0)
    reader.timeRange = CMTimeRange(
      start: CMTime(seconds: windowStartSec, preferredTimescale: 600),
      duration: CMTime(seconds: windowDurationSec, preferredTimescale: 600)
    )

    let output = AVAssetReaderTrackOutput(track: videoTrack, outputSettings: nil)
    output.alwaysCopiesSampleData = false
    guard reader.canAdd(output) else { return nil }
    reader.add(output)
    guard reader.startReading() else { return nil }
    defer { reader.cancelReading() }

    struct SampleTiming {
      let ptsSec: Double
      let durSec: Double?
    }

    var samples: [SampleTiming] = []
    var firstAfterSec: Double?

    while let sample = output.copyNextSampleBuffer() {
      let pts = CMSampleBufferGetPresentationTimeStamp(sample)
      let ptsSec = CMTimeGetSeconds(pts)
      guard ptsSec.isFinite else { continue }

      let dur = CMSampleBufferGetDuration(sample)
      let rawDurSec = CMTimeGetSeconds(dur)
      let durSec: Double? = (dur.isNumeric && rawDurSec.isFinite && rawDurSec > 0) ? rawDurSec : nil
      samples.append(SampleTiming(ptsSec: ptsSec, durSec: durSec))

      if ptsSec > actualSec + 0.003 {
        if let existing = firstAfterSec {
          if ptsSec < existing {
            firstAfterSec = ptsSec
          }
        } else {
          firstAfterSec = ptsSec
        }
      }

      // Allow a 0.5s reorder margin for B-frames after observing the first frame after `actualSec`.
      if let foundAfter = firstAfterSec, ptsSec > foundAfter + 0.5 {
        break
      }
    }

    guard !samples.isEmpty else { return nil }
    samples.sort { $0.ptsSec < $1.ptsSec }

    var matchedIndex: Int?
    var bestDistance = Double.greatestFiniteMagnitude
    for (idx, item) in samples.enumerated() {
      let dist = abs(item.ptsSec - actualSec)
      if dist <= 0.003 && dist < bestDistance {
        bestDistance = dist
        matchedIndex = idx
      }
    }
    if matchedIndex == nil {
      matchedIndex = samples.lastIndex(where: { $0.ptsSec <= actualSec + 0.003 })
    }

    let anchorSec = matchedIndex.map { samples[$0].ptsSec } ?? actualSec
    let anchorDurSec = matchedIndex.flatMap { samples[$0].durSec }
    let nextPtsSec = samples.first(where: { $0.ptsSec > anchorSec + 0.0005 })?.ptsSec

    var resolvedDurSec = 0.0
    if let nextSec = nextPtsSec, nextSec > anchorSec {
      resolvedDurSec = max(resolvedDurSec, nextSec - anchorSec)
    } else if durationSec > anchorSec {
      resolvedDurSec = max(resolvedDurSec, durationSec - anchorSec)
    }
    if let sampleDur = anchorDurSec, sampleDur > 0 {
      resolvedDurSec = max(resolvedDurSec, sampleDur)
    }
    guard resolvedDurSec > 0 && resolvedDurSec.isFinite else { return nil }
    return max(1, Int(ceil(resolvedDurSec * 1000.0)))
  }

  /// Generates a representative JPEG poster thumbnail from a video file.
  public static func generatePosterJPEG(
    videoPath: String,
    posterPath: String,
    maxDimension: Int = 1280
  ) async throws {
    let videoURL = URL(fileURLWithPath: videoPath)
    guard FileManager.default.fileExists(atPath: videoURL.path) else {
      throw ExtractFrameError.fileNotFound(videoPath)
    }

    let asset = AVURLAsset(url: videoURL)
    let duration = try await asset.load(.duration)
    let durationSec = max(0.0, CMTimeGetSeconds(duration).isFinite ? CMTimeGetSeconds(duration) : 0.0)
    let sampleSec = min(durationSec * 0.1, 0.5)

    let generator = AVAssetImageGenerator(asset: asset)
    generator.appliesPreferredTrackTransform = true
    generator.requestedTimeToleranceBefore = CMTime(seconds: 0.2, preferredTimescale: 600)
    generator.requestedTimeToleranceAfter = CMTime(seconds: 0.2, preferredTimescale: 600)
    if maxDimension > 0 {
      generator.maximumSize = CGSize(width: maxDimension, height: maxDimension)
    }

    let cgImage: CGImage
    do {
      let result = try await generator.image(at: CMTime(seconds: sampleSec, preferredTimescale: 600))
      cgImage = result.image
    } catch {
      let result = try await generator.image(at: .zero)
      cgImage = result.image
    }

    let posterURL = URL(fileURLWithPath: posterPath)
    try ensureParentDirectory(for: posterURL)
    try writeImage(cgImage, to: posterURL, utType: UTType.jpeg, quality: 0.85)
  }

  /// Writes a JPEG poster directly from a packed RGBA8888 buffer (e.g. first trimmed/cut GIF frame)
  /// so edited exports never leak trimmed-off intro frames from the raw source file.
  public static func writePosterJPEG(
    rgba: [UInt8],
    width: Int,
    height: Int,
    posterPath: String
  ) throws {
    guard width > 0, height > 0, rgba.count >= width * height * 4 else {
      throw ExtractFrameError.encodeFailed("Invalid RGBA buffer for poster JPEG")
    }
    let data = Data(rgba)
    guard let provider = CGDataProvider(data: data as CFData),
          let colorSpace = CGColorSpace(name: CGColorSpace.sRGB),
          let cgImage = CGImage(
            width: width,
            height: height,
            bitsPerComponent: 8,
            bitsPerPixel: 32,
            bytesPerRow: width * 4,
            space: colorSpace,
            bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue),
            provider: provider,
            decode: nil,
            shouldInterpolate: true,
            intent: .defaultIntent
          )
    else {
      throw ExtractFrameError.encodeFailed("Unable to construct CGImage from RGBA buffer")
    }

    let posterURL = URL(fileURLWithPath: posterPath)
    try ensureParentDirectory(for: posterURL)
    try writeImage(cgImage, to: posterURL, utType: UTType.jpeg, quality: 0.85)
  }

  public static func ensureParentDirectory(for url: URL) throws {
    let parent = url.deletingLastPathComponent()
    if !FileManager.default.fileExists(atPath: parent.path) {
      try FileManager.default.createDirectory(at: parent, withIntermediateDirectories: true)
    }
  }

  private static func writeImage(
    _ image: CGImage,
    to url: URL,
    utType: UTType,
    quality: Double?
  ) throws {
    guard let dest = CGImageDestinationCreateWithURL(
      url as CFURL,
      utType.identifier as CFString,
      1,
      nil
    ) else {
      throw ExtractFrameError.encodeFailed("Unable to create image destination at \(url.path)")
    }

    var properties: [CFString: Any] = [:]
    if let quality {
      properties[kCGImageDestinationLossyCompressionQuality] = quality
    }
    CGImageDestinationAddImage(dest, image, properties.isEmpty ? nil : (properties as CFDictionary))
    guard CGImageDestinationFinalize(dest) else {
      throw ExtractFrameError.encodeFailed("Failed to finalize image at \(url.path)")
    }
  }
}
