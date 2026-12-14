import AVFoundation
import Foundation

public enum RecoverCommand {
  /// Scans `damagedPath` using linear ISO BMFF box parsing, truncates any incomplete tail
  /// after the last valid `(moof + mdat)` boundary, re-encodes via `AVAssetReader + AVAssetWriter`
  /// into a clean Fast-Start MP4 at `outputPath`, and emits a JPEG poster at `posterPath`.
  public static func recover(
    damagedPath: String,
    outputPath: String,
    posterPath: String
  ) async -> RecoverResponsePayload {
    let damagedURL = URL(fileURLWithPath: damagedPath)
    guard FileManager.default.fileExists(atPath: damagedURL.path) else {
      return RecoverResponsePayload(ok: true, recovered: false, reason: "file-not-found")
    }

    let scanResult: IsoBmffScanResult
    do {
      scanResult = try IsoBmffScanner.scan(fileURL: damagedURL)
    } catch {
      return RecoverResponsePayload(
        ok: true,
        recovered: false,
        reason: "scan-failed: \(error.localizedDescription)"
      )
    }

    guard scanResult.recoverable, scanResult.lastValidEnd > 0 else {
      return RecoverResponsePayload(
        ok: true,
        recovered: false,
        reason: scanResult.reason ?? "unrecoverable"
      )
    }

    let tempDir = FileManager.default.temporaryDirectory
    let truncatedURL = tempDir.appendingPathComponent("snap-recover-\(UUID().uuidString).mp4")
    defer {
      try? FileManager.default.removeItem(at: truncatedURL)
    }

    do {
      try IsoBmffScanner.writeTruncatedCopy(
        from: damagedURL,
        to: truncatedURL,
        validByteLength: scanResult.lastValidEnd
      )
    } catch {
      return RecoverResponsePayload(
        ok: true,
        recovered: false,
        reason: "truncate-failed: \(error.localizedDescription)"
      )
    }

    do {
      let result = try await TranscodeCommand.reencodeAssetToFastStartMp4(
        inputURL: truncatedURL,
        outputURL: URL(fileURLWithPath: outputPath),
        posterPath: posterPath,
        trim: nil,
        cutSegments: nil,
        muteAudio: false,
        prMaxBytes: nil,
        onProgress: { _, _ in }
      )
      return RecoverResponsePayload(
        ok: true,
        recovered: true,
        durationMs: result.durationMs,
        width: result.width,
        height: result.height,
        sizeBytes: result.sizeBytes,
        reason: nil
      )
    } catch {
      try? FileManager.default.removeItem(atPath: outputPath)
      return RecoverResponsePayload(
        ok: true,
        recovered: false,
        reason: "reencode-failed: \(error.localizedDescription)"
      )
    }
  }
}
