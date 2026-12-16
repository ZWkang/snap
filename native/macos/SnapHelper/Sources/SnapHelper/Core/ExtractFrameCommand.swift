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

    return ExtractFrameResponsePayload(
      ok: true,
      outputPath: outputURL.path,
      width: cgImage.width,
      height: cgImage.height,
      actualTimeMs: actualTimeMs
    )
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
