import AVFoundation
import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation

public enum TranscodeError: LocalizedError {
  case fileNotFound(String)
  case noVideoTrack
  case emptyTimeline
  case orphanedRedaction
  case exportSessionUnavailable
  case readerFailed(String)
  case writerFailed(String)

  public var errorDescription: String? {
    switch self {
    case let .fileNotFound(path):
      return "Input video not found: \(path)"
    case .noVideoTrack:
      return "Input media has no video track"
    case .emptyTimeline:
      return "Timeline has no remaining duration after trim and cut segments"
    case .orphanedRedaction:
      return "Enabled redaction block does not match any active timeline clip"
    case .exportSessionUnavailable:
      return "AVAssetExportSession could not be created for passthrough fast-start remux"
    case let .readerFailed(detail):
      return "AVAssetReader failed: \(detail)"
    case let .writerFailed(detail):
      return "AVAssetWriter failed: \(detail)"
    }
  }
}

public struct TranscodeOutputSummary: Equatable, Sendable {
  public let outputPath: String
  public let posterPath: String?
  public let durationMs: Int
  public let width: Int
  public let height: Int
  public let sizeBytes: Int64
  public let format: TranscodeFormat
}

public enum TranscodeCommand {
  public static func run(
    config: TranscodeHelperConfig,
    onProgress: @escaping @Sendable (Double, String) -> Void
  ) async throws -> TranscodeOutputSummary {
    let inputURL = URL(fileURLWithPath: config.inputPath)
    guard FileManager.default.fileExists(atPath: inputURL.path) else {
      throw TranscodeError.fileNotFound(config.inputPath)
    }

    let outputURL = URL(fileURLWithPath: config.outputPath)
    try ExtractFrameCommand.ensureParentDirectory(for: outputURL)

    let asset = AVURLAsset(url: inputURL)
    let duration = try await asset.load(.duration)
    let totalDurationMs = max(0.0, CMTimeGetSeconds(duration) * 1000.0)
    let videoTracks = try await asset.loadTracks(withMediaType: .video)
    guard videoTracks.first != nil else {
      throw TranscodeError.noVideoTrack
    }

    let resolvedClips = resolveClips(config: config, totalDurationMs: totalDurationMs)
    guard !resolvedClips.isEmpty else {
      throw TranscodeError.emptyTimeline
    }
    try validateEnabledRedactions(clips: resolvedClips, effects: config.effects)

    let keptTotalMs = resolvedClips.reduce(0.0) { $0 + ($1.sourceEndMs - $1.sourceStartMs) }
    let hasSpeedOrClipMute = resolvedClips.contains {
      abs(VideoEffectsEvaluator.normalizeSpeed($0.speed) - 1.0) > 0.001
        || $0.mute
        || $0.transitionIn == "fade"
    }
    let hasExplicitTrim = (resolvedClips.first?.sourceStartMs ?? 0.0) >= 0.5
      || abs(keptTotalMs - totalDurationMs) > 0.5
    let hasTemporalEdits = resolvedClips.count > 1
      || hasExplicitTrim
      || hasSpeedOrClipMute
    let needsCompositor = requiresVisualCompositor(config: config, clips: resolvedClips)
    let hasEdits = hasTemporalEdits || (config.muteAudio == true) || needsCompositor

    switch config.format {
    case .faststartRemux:
      if !hasEdits {
        return try await faststartRemuxNoEdits(
          asset: asset,
          outputURL: outputURL,
          posterPath: config.posterPath,
          format: .faststartRemux,
          onProgress: onProgress
        )
      }
      return try await reencodeAssetToFastStartMp4(
        inputURL: inputURL,
        outputURL: outputURL,
        posterPath: config.posterPath,
        trim: config.trim,
        cutSegments: config.cutSegments,
        muteAudio: config.muteAudio ?? false,
        prMaxBytes: nil,
        format: .faststartRemux,
        clips: config.clips,
        globalEffects: config.globalEffects,
        effects: config.effects,
        telemetryPath: config.telemetryPath,
        onProgress: onProgress
      )

    case .mp4Original:
      if !hasEdits {
        return try await faststartRemuxNoEdits(
          asset: asset,
          outputURL: outputURL,
          posterPath: config.posterPath,
          format: .mp4Original,
          onProgress: onProgress
        )
      }
      return try await reencodeAssetToFastStartMp4(
        inputURL: inputURL,
        outputURL: outputURL,
        posterPath: config.posterPath,
        trim: config.trim,
        cutSegments: config.cutSegments,
        muteAudio: config.muteAudio ?? false,
        prMaxBytes: nil,
        format: .mp4Original,
        clips: config.clips,
        globalEffects: config.globalEffects,
        effects: config.effects,
        telemetryPath: config.telemetryPath,
        onProgress: onProgress
      )

    case .mp4Pr10mb:
      let maxBytes = config.prMaxBytes ?? EncodingMath.defaultPrMaxBytes
      return try await reencodeAssetToFastStartMp4(
        inputURL: inputURL,
        outputURL: outputURL,
        posterPath: config.posterPath,
        trim: config.trim,
        cutSegments: config.cutSegments,
        muteAudio: config.muteAudio ?? false,
        prMaxBytes: maxBytes,
        format: .mp4Pr10mb,
        clips: config.clips,
        globalEffects: config.globalEffects,
        effects: config.effects,
        telemetryPath: config.telemetryPath,
        onProgress: onProgress
      )

    case .gifCompact:
      return try await exportCompactGif(
        inputURL: inputURL,
        outputURL: outputURL,
        posterPath: config.posterPath,
        clips: resolvedClips,
        globalEffects: config.globalEffects,
        effects: config.effects,
        telemetryPath: config.telemetryPath,
        gifMaxWidth: config.gifMaxWidth ?? EncodingMath.maxGifWidth,
        gifFps: config.gifFps ?? 10,
        onProgress: onProgress
      )
    }
  }

  internal static func resolveClips(
    config: TranscodeHelperConfig,
    totalDurationMs: Double
  ) -> [TranscodeClipSpec] {
    if let explicit = config.clips {
      var result: [TranscodeClipSpec] = []
      for clip in explicit {
        let start = min(max(0.0, clip.sourceStartMs), totalDurationMs)
        let end = min(max(start, clip.sourceEndMs), totalDurationMs)
        guard end - start >= 1.0 else { continue }
        result.append(
          TranscodeClipSpec(
            id: clip.id,
            sourceStartMs: start,
            sourceEndMs: end,
            speed: VideoEffectsEvaluator.normalizeSpeed(clip.speed),
            mute: clip.mute,
            transitionIn: clip.transitionIn
          )
        )
      }
      return result
    }

    let kept = EncodingMath.computeKeptSegments(
      durationMs: totalDurationMs,
      trim: config.trim,
      cutSegments: config.cutSegments
    )
    return kept.enumerated().map { idx, seg in
      TranscodeClipSpec(
        id: seg.id ?? "clip-\(idx + 1)",
        sourceStartMs: seg.startMs,
        sourceEndMs: seg.endMs,
        speed: 1.0,
        mute: false,
        transitionIn: "none"
      )
    }
  }

  internal static func validateEnabledRedactions(
    clips: [TranscodeClipSpec],
    effects: [TranscodeEffectSpec]?
  ) throws {
    guard let effects else { return }
    let activeClipIds = Set(clips.map { $0.id })
    if effects.contains(where: { $0.enabled && $0.kind == "redact" && !activeClipIds.contains($0.clipId) }) {
      throw TranscodeError.orphanedRedaction
    }
  }

  internal static func requiresVisualCompositor(
    config: TranscodeHelperConfig,
    clips: [TranscodeClipSpec]
  ) -> Bool {
    if clips.contains(where: { $0.transitionIn == "fade" }) {
      return true
    }
    if let global = config.globalEffects {
      if global.backdrop.preset != "none" { return true }
      if global.aspectRatio != "auto" { return true }
      if global.cursor.mode != "hidden" { return true }
      if global.keystrokes?.enabled == true { return true }
    }
    if let effects = config.effects, effects.contains(where: { $0.enabled }) {
      return true
    }
    return false
  }

  // MARK: - Fast-Start Remux (strictly zero-edits only)

  private static func faststartRemuxNoEdits(
    asset: AVURLAsset,
    outputURL: URL,
    posterPath: String?,
    format: TranscodeFormat,
    onProgress: @escaping @Sendable (Double, String) -> Void
  ) async throws -> TranscodeOutputSummary {
    onProgress(0.05, "remuxing")
    let stagingURL = makeStagingURL(nextTo: outputURL, ext: "mp4")
    defer { try? FileManager.default.removeItem(at: stagingURL) }

    guard let session = AVAssetExportSession(
      asset: asset,
      presetName: AVAssetExportPresetPassthrough
    ) else {
      throw TranscodeError.exportSessionUnavailable
    }
    session.outputURL = stagingURL
    session.outputFileType = .mp4
    session.shouldOptimizeForNetworkUse = true

    await session.export()
    guard session.status == .completed else {
      let msg = session.error?.localizedDescription ?? "status=\(session.status.rawValue)"
      throw TranscodeError.writerFailed("Fast-start remux failed: \(msg)")
    }

    try atomicReplace(from: stagingURL, to: outputURL)
    onProgress(0.92, "finalizing")

    if let posterPath, !posterPath.isEmpty {
      try await ExtractFrameCommand.generatePosterJPEG(videoPath: outputURL.path, posterPath: posterPath)
    }

    onProgress(1.0, "done")
    return try await inspectMp4Summary(
      outputURL: outputURL,
      posterPath: posterPath,
      format: format
    )
  }

  // MARK: - Frame-Accurate Re-Encode (NEVER Passthrough)

  public static func reencodeAssetToFastStartMp4(
    inputURL: URL,
    outputURL: URL,
    posterPath: String?,
    trim: TimeRangeMs?,
    cutSegments: [TimeRangeMs]?,
    muteAudio: Bool,
    prMaxBytes: Int?,
    format: TranscodeFormat = .mp4Original,
    clips: [TranscodeClipSpec]? = nil,
    globalEffects: TranscodeGlobalEffectsSpec? = nil,
    effects: [TranscodeEffectSpec]? = nil,
    telemetryPath: String? = nil,
    onProgress: @escaping @Sendable (Double, String) -> Void
  ) async throws -> TranscodeOutputSummary {
    onProgress(0.02, "preparing")
    let asset = AVURLAsset(url: inputURL)
    let duration = try await asset.load(.duration)
    let totalDurationMs = max(0.0, CMTimeGetSeconds(duration) * 1000.0)
    let tempConfig = TranscodeHelperConfig(
      inputPath: inputURL.path,
      outputPath: outputURL.path,
      posterPath: posterPath,
      format: format,
      trim: trim,
      cutSegments: cutSegments,
      muteAudio: muteAudio,
      clips: clips,
      globalEffects: globalEffects,
      effects: effects,
      telemetryPath: telemetryPath
    )
    let resolvedClips = resolveClips(config: tempConfig, totalDurationMs: totalDurationMs)
    guard !resolvedClips.isEmpty else {
      throw TranscodeError.emptyTimeline
    }
    try validateEnabledRedactions(clips: resolvedClips, effects: effects)

    let videoTracks = try await asset.loadTracks(withMediaType: .video)
    guard let srcVideo = videoTracks.first else {
      throw TranscodeError.noVideoTrack
    }
    let hasUnmutedClip = resolvedClips.contains { !$0.mute }
    let srcAudioTracks = (muteAudio || !hasUnmutedClip) ? [] : (try await asset.loadTracks(withMediaType: .audio))
    let srcAudio = srcAudioTracks.first

    let naturalSize = try await srcVideo.load(.naturalSize)
    let preferredTransform = try await srcVideo.load(.preferredTransform)
    let nominalFps = try await srcVideo.load(.nominalFrameRate)
    let safeNominalFps = (nominalFps.isFinite && nominalFps > 0) ? Double(nominalFps) : 30.0
    let targetFps = safeNominalFps >= 45.0 ? 60 : max(1, Int(safeNominalFps.rounded()))

    let transformedRect = CGRect(origin: .zero, size: naturalSize).applying(preferredTransform)
    let srcW = max(16.0, abs(transformedRect.width))
    let srcH = max(16.0, abs(transformedRect.height))

    let needsCompositor = requiresVisualCompositor(config: tempConfig, clips: resolvedClips)
    let effectiveGlobal = globalEffects ?? TranscodeGlobalEffectsSpec()
    let stageLayout = needsCompositor
      ? VideoEffectsEvaluator.computeStageLayout(
        sourceWidth: Double(srcW),
        sourceHeight: Double(srcH),
        backdrop: effectiveGlobal.backdrop,
        aspectRatio: effectiveGlobal.aspectRatio
      )
      : nil
    let logicalStageW = stageLayout.map { Double($0.stageWidth) } ?? Double(srcW)
    let logicalStageH = stageLayout.map { Double($0.stageHeight) } ?? Double(srcH)

    let (composition, audioMix, insertedSegments) = try await buildComposition(
      srcVideo: srcVideo,
      srcAudio: srcAudio,
      clips: resolvedClips,
      globalMute: muteAudio
    )
    try validateEnabledRedactions(clips: insertedSegments.map(\.clip), effects: effects)
    let telemetry = needsCompositor ? ParsedTelemetry.load(fromPath: telemetryPath) : .empty
    let compositorPayload: CompositorPayload? = needsCompositor
      ? CompositorPayload(
        globalEffects: effectiveGlobal,
        clips: insertedSegments.map(\.clip),
        segments: insertedSegments,
        effects: effects ?? [],
        telemetry: telemetry
      )
      : nil
    let compDuration = try await composition.load(.duration)
    let compDurationSec = max(0.05, CMTimeGetSeconds(compDuration))
    let compVideoTracks = try await composition.loadTracks(withMediaType: .video)
    let compAudioTracks = try await composition.loadTracks(withMediaType: .audio)
    guard let compVideo = compVideoTracks.first else {
      throw TranscodeError.noVideoTrack
    }
    let hasAudio = !compAudioTracks.isEmpty

    let outSize: EvenSize
    let videoBitrate: Int
    let audioBitrate: Int
    if let prMaxBytes {
      let plan = EncodingMath.computePrBitratePlan(
        sourceWidth: Int(logicalStageW.rounded()),
        sourceHeight: Int(logicalStageH.rounded()),
        durationSec: compDurationSec,
        includeAudio: hasAudio,
        prMaxBytes: prMaxBytes
      )
      outSize = plan.outputSize
      videoBitrate = plan.videoBitrate
      audioBitrate = plan.audioBitrate
    } else {
      outSize = EncodingMath.evenPhysicalSize(
        logicalWidth: logicalStageW,
        logicalHeight: logicalStageH,
        scaleFactor: 1.0,
        maxWidth: EncodingMath.defaultMaxWidth,
        maxHeight: EncodingMath.defaultMaxHeight
      )
      videoBitrate = EncodingMath.adaptiveVideoBitrate(
        width: outSize.width,
        height: outSize.height,
        fps: targetFps
      )
      audioBitrate = hasAudio ? EncodingMath.defaultAudioBitrate : 0
    }

    let stagingURL = makeStagingURL(nextTo: outputURL, ext: "mp4")
    defer { try? FileManager.default.removeItem(at: stagingURL) }

    try await runVideoToolboxPipeline(
      composition: composition,
      compVideo: compVideo,
      compAudioTracks: compAudioTracks,
      audioMix: audioMix,
      naturalSize: naturalSize,
      preferredTransform: preferredTransform,
      outputSize: outSize,
      fps: targetFps,
      videoBitrate: videoBitrate,
      audioBitrate: audioBitrate,
      durationSec: compDurationSec,
      compositorPayload: compositorPayload,
      destinationURL: stagingURL,
      onProgress: { p in onProgress(0.05 + p * 0.85, "encoding") }
    )

    // Safety second pass for PR <10MB guarantee if VBR overshoots maxBytes
    if let prMaxBytes {
      let attrs = try FileManager.default.attributesOfItem(atPath: stagingURL.path)
      let actualBytes = (attrs[.size] as? NSNumber)?.int64Value ?? 0
      if actualBytes >= Int64(prMaxBytes) {
        onProgress(0.90, "rebalancing")
        let plan = EncodingMath.computePrBitratePlan(
          sourceWidth: outSize.width,
          sourceHeight: outSize.height,
          durationSec: compDurationSec,
          includeAudio: hasAudio,
          prMaxBytes: prMaxBytes
        )
        let ratio = Double(plan.targetBudgetBytes) / Double(max(actualBytes, 1))
        let tightenedBitrate = max(140_000, Int(Double(videoBitrate) * ratio * 0.82))
        let tightenedSize = EncodingMath.evenPhysicalSize(
          logicalWidth: Double(outSize.width) * 0.8,
          logicalHeight: Double(outSize.height) * 0.8,
          scaleFactor: 1.0,
          maxWidth: outSize.width,
          maxHeight: outSize.height
        )
        let tightenedAudio = hasAudio ? min(audioBitrate, 96_000) : 0
        try? FileManager.default.removeItem(at: stagingURL)
        try await runVideoToolboxPipeline(
          composition: composition,
          compVideo: compVideo,
          compAudioTracks: compAudioTracks,
          audioMix: audioMix,
          naturalSize: naturalSize,
          preferredTransform: preferredTransform,
          outputSize: tightenedSize,
          fps: min(targetFps, 30),
          videoBitrate: tightenedBitrate,
          audioBitrate: tightenedAudio,
          durationSec: compDurationSec,
          compositorPayload: compositorPayload,
          destinationURL: stagingURL,
          onProgress: { p in onProgress(0.90 + p * 0.05, "rebalancing") }
        )
      }
    }

    try atomicReplace(from: stagingURL, to: outputURL)
    onProgress(0.96, "finalizing")

    if let posterPath, !posterPath.isEmpty {
      try await ExtractFrameCommand.generatePosterJPEG(videoPath: outputURL.path, posterPath: posterPath)
    }

    onProgress(1.0, "done")
    return try await inspectMp4Summary(
      outputURL: outputURL,
      posterPath: posterPath,
      format: format
    )
  }

  // MARK: - Differential GIF89a Export (<=720px, 10/12fps, hard cap 30s)

  public static func capGifClips(_ clips: [TranscodeClipSpec]) -> [TranscodeClipSpec] {
    var cappedClips: [TranscodeClipSpec] = []
    var remainingTimelineMs = EncodingMath.maxGifDurationMs
    for clip in clips {
      if remainingTimelineMs <= 1e-6 { break }
      let speed = VideoEffectsEvaluator.normalizeSpeed(clip.speed)
      let srcSpan = max(0.0, clip.sourceEndMs - clip.sourceStartMs)
      let tlSpan = srcSpan / speed
      if tlSpan <= remainingTimelineMs + 1e-6 {
        cappedClips.append(clip)
        remainingTimelineMs = max(0.0, remainingTimelineMs - tlSpan)
      } else {
        let allowedSrcSpan = remainingTimelineMs * speed
        if allowedSrcSpan >= minCompositionSegmentSec * 1000.0 {
          cappedClips.append(
            TranscodeClipSpec(
              id: clip.id,
              sourceStartMs: clip.sourceStartMs,
              sourceEndMs: clip.sourceStartMs + allowedSrcSpan,
              speed: speed,
              mute: true,
              transitionIn: clip.transitionIn
            )
          )
        }
        remainingTimelineMs = 0
      }
    }
    return cappedClips
  }

  private static func exportCompactGif(
    inputURL: URL,
    outputURL: URL,
    posterPath: String?,
    clips: [TranscodeClipSpec],
    globalEffects: TranscodeGlobalEffectsSpec?,
    effects: [TranscodeEffectSpec]?,
    telemetryPath: String?,
    gifMaxWidth: Int,
    gifFps: Int,
    onProgress: @escaping @Sendable (Double, String) -> Void
  ) async throws -> TranscodeOutputSummary {
    onProgress(0.02, "preparing")
    let asset = AVURLAsset(url: inputURL)
    let videoTracks = try await asset.loadTracks(withMediaType: .video)
    guard let srcVideo = videoTracks.first else {
      throw TranscodeError.noVideoTrack
    }

    try validateEnabledRedactions(clips: clips, effects: effects)

    // Enforce 30s hard timeline duration cap for GIF (accounting for per-clip speed without
    // dropping valid sub-1ms timeline clips such as a 4x 1ms tail clip that still fit within 30s).
    let cappedClips = capGifClips(clips)
    guard !cappedClips.isEmpty else {
      throw TranscodeError.emptyTimeline
    }

    let (composition, _, insertedSegments) = try await buildComposition(
      srcVideo: srcVideo,
      srcAudio: nil,
      clips: cappedClips,
      globalMute: true
    )
    let cappedClipIds = Set(cappedClips.map(\.id))
    let cappedGifEffects = effects?.filter { cappedClipIds.contains($0.clipId) }
    try validateEnabledRedactions(clips: insertedSegments.map(\.clip), effects: cappedGifEffects)
    let compDuration = try await composition.load(.duration)
    let compDurationSec = max(0.05, min(EncodingMath.maxGifDurationMs / 1000.0, CMTimeGetSeconds(compDuration)))
    let compVideoTracks = try await composition.loadTracks(withMediaType: .video)
    guard let compVideo = compVideoTracks.first else {
      throw TranscodeError.noVideoTrack
    }

    let naturalSize = try await srcVideo.load(.naturalSize)
    let preferredTransform = try await srcVideo.load(.preferredTransform)
    let transformedRect = CGRect(origin: .zero, size: naturalSize).applying(preferredTransform)
    let srcW = max(16.0, abs(transformedRect.width))
    let srcH = max(16.0, abs(transformedRect.height))

    let tempConfig = TranscodeHelperConfig(
      inputPath: inputURL.path,
      outputPath: outputURL.path,
      format: .gifCompact,
      clips: cappedClips,
      globalEffects: globalEffects,
      effects: effects,
      telemetryPath: telemetryPath
    )
    let needsCompositor = requiresVisualCompositor(config: tempConfig, clips: cappedClips)
    let effectiveGlobal = globalEffects ?? TranscodeGlobalEffectsSpec()
    let stageLayout = needsCompositor
      ? VideoEffectsEvaluator.computeStageLayout(
        sourceWidth: Double(srcW),
        sourceHeight: Double(srcH),
        backdrop: effectiveGlobal.backdrop,
        aspectRatio: effectiveGlobal.aspectRatio
      )
      : nil
    let logicalStageW = stageLayout.map { Double($0.stageWidth) } ?? Double(srcW)
    let logicalStageH = stageLayout.map { Double($0.stageHeight) } ?? Double(srcH)

    let clampedMaxW = min(EncodingMath.maxGifWidth, max(64, gifMaxWidth))
    let clampedFps = min(15, max(1, gifFps))
    let gifSize = EncodingMath.evenPhysicalSize(
      logicalWidth: logicalStageW,
      logicalHeight: logicalStageH,
      scaleFactor: 1.0,
      maxWidth: clampedMaxW,
      maxHeight: clampedMaxW
    )

    let compositorPayload: CompositorPayload? = needsCompositor
      ? CompositorPayload(
        globalEffects: effectiveGlobal,
        clips: insertedSegments.map(\.clip),
        segments: insertedSegments,
        effects: cappedGifEffects ?? [],
        telemetry: ParsedTelemetry.load(fromPath: telemetryPath)
      )
      : nil

    let videoComposition = makeVideoComposition(
      compVideo: compVideo,
      naturalSize: naturalSize,
      preferredTransform: preferredTransform,
      outputSize: gifSize,
      fps: clampedFps,
      duration: compDuration,
      compositorPayload: compositorPayload
    )

    let reader = try AVAssetReader(asset: composition)
    let videoOutput = AVAssetReaderVideoCompositionOutput(
      videoTracks: [compVideo],
      videoSettings: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
      ]
    )
    videoOutput.videoComposition = videoComposition
    videoOutput.alwaysCopiesSampleData = false
    guard reader.canAdd(videoOutput) else {
      throw TranscodeError.readerFailed("Unable to add video composition output for GIF")
    }
    reader.add(videoOutput)

    guard reader.startReading() else {
      throw TranscodeError.readerFailed(reader.error?.localizedDescription ?? "startReading failed")
    }

    var emittedCs = 0
    var frameIndex = 0
    var frames: [GifFrameInput] = []
    let expectedFrameCount = max(1, Int((compDurationSec * Double(clampedFps)).rounded()))
    var lastReportedProgress = 0.0

    while true {
      let didReadFrame: Bool = autoreleasepool {
        guard let sampleBuffer = videoOutput.copyNextSampleBuffer() else {
          return false
        }
        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else {
          return true
        }
        let rgba = extractRGBA(from: pixelBuffer, expectedWidth: gifSize.width, expectedHeight: gifSize.height)
        frameIndex += 1
        let targetEndCs = Int((Double(frameIndex) * 100.0 / Double(clampedFps)).rounded())
        let delayCs = max(2, targetEndCs - emittedCs)
        emittedCs += delayCs
        frames.append(GifFrameInput(rgba: rgba, durationCs: delayCs))
        return true
      }
      if !didReadFrame {
        break
      }

      let decodeProgress = min(0.55, Double(frames.count) / Double(expectedFrameCount) * 0.55)
      if decodeProgress - lastReportedProgress >= 0.05 {
        lastReportedProgress = decodeProgress
        onProgress(0.05 + decodeProgress, "decoding")
      }
    }

    if reader.status == .failed {
      throw TranscodeError.readerFailed(reader.error?.localizedDescription ?? "GIF frame decode failed")
    }
    guard !frames.isEmpty else {
      throw TranscodeError.emptyTimeline
    }

    onProgress(0.65, "encoding-gif")
    let encoded = try GifEncoder.encode(
      width: gifSize.width,
      height: gifSize.height,
      frames: frames,
      diffThreshold: 3
    )

    let stagingURL = makeStagingURL(nextTo: outputURL, ext: "gif")
    defer { try? FileManager.default.removeItem(at: stagingURL) }
    try encoded.data.write(to: stagingURL, options: .atomic)
    try atomicReplace(from: stagingURL, to: outputURL)

    onProgress(0.95, "finalizing")
    if let posterPath, !posterPath.isEmpty {
      try ExtractFrameCommand.writePosterJPEG(
        rgba: frames[0].rgba,
        width: gifSize.width,
        height: gifSize.height,
        posterPath: posterPath
      )
    }

    onProgress(1.0, "done")
    return TranscodeOutputSummary(
      outputPath: outputURL.path,
      posterPath: posterPath,
      durationMs: encoded.stats.totalDurationCs * 10,
      width: gifSize.width,
      height: gifSize.height,
      sizeBytes: Int64(encoded.data.count),
      format: .gifCompact
    )
  }

  // MARK: - Helpers

  private struct CompositorPayload: Sendable {
    let globalEffects: TranscodeGlobalEffectsSpec
    let clips: [TranscodeClipSpec]
    let segments: [EvaluatedClipSegmentSpec]
    let effects: [TranscodeEffectSpec]
    let telemetry: ParsedTelemetry
  }

  // 60_000 Hz represents both exact 1ms (60 ticks) and exact 24/25/30/60/120fps frame durations.
  private static let compositionTimescale: CMTimeScale = 60_000
  private static let minCompositionSegmentSec: Double = 1.0 / Double(compositionTimescale)

  private static func cmTimeFromMs(_ ms: Double) -> CMTime {
    let clampedMs = ms.isFinite ? max(0.0, ms) : 0.0
    let ticks = Int64((clampedMs * 60.0).rounded())
    return CMTime(value: ticks, timescale: compositionTimescale)
  }

  private static func buildComposition(
    srcVideo: AVAssetTrack,
    srcAudio: AVAssetTrack?,
    clips: [TranscodeClipSpec],
    globalMute: Bool
  ) async throws -> (
    composition: AVMutableComposition,
    audioMix: AVAudioMix?,
    insertedSegments: [EvaluatedClipSegmentSpec]
  ) {
    let composition = AVMutableComposition()
    guard let compVideo = composition.addMutableTrack(
      withMediaType: .video,
      preferredTrackID: kCMPersistentTrackID_Invalid
    ) else {
      throw TranscodeError.noVideoTrack
    }

    let compAudio: AVMutableCompositionTrack?
    let audioTimeRange: CMTimeRange?
    if let srcAudio, !globalMute {
      compAudio = composition.addMutableTrack(
        withMediaType: .audio,
        preferredTrackID: kCMPersistentTrackID_Invalid
      )
      audioTimeRange = try await srcAudio.load(.timeRange)
    } else {
      compAudio = nil
      audioTimeRange = nil
    }

    let audioParams: AVMutableAudioMixInputParameters? = compAudio.map {
      AVMutableAudioMixInputParameters(track: $0)
    }
    var hasAudioRamps = false

    let videoTimeRange = try await srcVideo.load(.timeRange)
    var insertCursor = CMTime.zero
    var insertedSegments: [EvaluatedClipSegmentSpec] = []

    for clip in clips {
      let start = cmTimeFromMs(clip.sourceStartMs)
      let end = cmTimeFromMs(clip.sourceEndMs)
      let requested = CMTimeRangeFromTimeToTime(start: start, end: end)
      let clampedVideo = requested.intersection(videoTimeRange)
      let origSec = CMTimeGetSeconds(clampedVideo.duration)
      guard clampedVideo.duration.isValid, origSec >= minCompositionSegmentSec else {
        continue
      }

      try compVideo.insertTimeRange(clampedVideo, of: srcVideo, at: insertCursor)

      let speed = VideoEffectsEvaluator.normalizeSpeed(clip.speed)
      let clampedStartMs = max(0.0, CMTimeGetSeconds(clampedVideo.start) * 1000.0)
      let clampedEndMs = clampedStartMs + origSec * 1000.0
      let effectiveDuration: CMTime
      if abs(speed - 1.0) > 0.001 {
        let minScaledSec = 1.0 / Double(compositionTimescale)
        let scaled = CMTime(
          seconds: max(minScaledSec, origSec / speed),
          preferredTimescale: compositionTimescale
        )
        compVideo.scaleTimeRange(
          CMTimeRange(start: insertCursor, duration: clampedVideo.duration),
          toDuration: scaled
        )
        effectiveDuration = scaled
      } else {
        effectiveDuration = clampedVideo.duration
      }
      let segTimelineStartMs = max(0.0, CMTimeGetSeconds(insertCursor) * 1000.0)
      let segTimelineDurMs = max(0.0, CMTimeGetSeconds(effectiveDuration) * 1000.0)
      let insertedClip = TranscodeClipSpec(
        id: clip.id,
        sourceStartMs: clampedStartMs,
        sourceEndMs: clampedEndMs,
        speed: speed,
        mute: clip.mute,
        transitionIn: clip.transitionIn
      )
      insertedSegments.append(
        EvaluatedClipSegmentSpec(
          clip: insertedClip,
          timelineStartMs: segTimelineStartMs,
          timelineEndMs: segTimelineStartMs + segTimelineDurMs,
          timelineDurationMs: segTimelineDurMs
        )
      )

      if let srcAudio, let compAudio, let audioRange = audioTimeRange, !clip.mute {
        let clampedAudio = clampedVideo.intersection(audioRange)
        let audioOrigSec = CMTimeGetSeconds(clampedAudio.duration)
        if clampedAudio.duration.isValid, audioOrigSec >= minCompositionSegmentSec {
          let audioOffset = CMTimeSubtract(clampedAudio.start, clampedVideo.start)
          let audioOffsetSec = max(0.0, CMTimeGetSeconds(audioOffset))
          let scaledOffset = abs(speed - 1.0) > 0.001
            ? CMTime(seconds: audioOffsetSec / speed, preferredTimescale: compositionTimescale)
            : audioOffset
          let audioInsertAt = CMTimeAdd(insertCursor, scaledOffset)
          try compAudio.insertTimeRange(clampedAudio, of: srcAudio, at: audioInsertAt)
          let audioDur: CMTime
          if abs(speed - 1.0) > 0.001 {
            let minScaledSec = 1.0 / Double(compositionTimescale)
            let scaledAudio = CMTime(
              seconds: max(minScaledSec, audioOrigSec / speed),
              preferredTimescale: compositionTimescale
            )
            compAudio.scaleTimeRange(
              CMTimeRange(start: audioInsertAt, duration: clampedAudio.duration),
              toDuration: scaledAudio
            )
            audioDur = scaledAudio
          } else {
            audioDur = clampedAudio.duration
          }

          // Smooth 15ms edge fade on >= 2x speed clips to prevent audio seam clicks
          let audioDurSec = CMTimeGetSeconds(audioDur)
          if speed >= 2.0, audioDurSec >= 0.06, let params = audioParams {
            let fade = CMTime(seconds: 0.015, preferredTimescale: compositionTimescale)
            params.setVolumeRamp(fromStartVolume: 0.0, toEndVolume: 1.0, timeRange: CMTimeRange(start: audioInsertAt, duration: fade))
            let fadeOutStart = CMTimeSubtract(CMTimeAdd(audioInsertAt, audioDur), fade)
            params.setVolumeRamp(fromStartVolume: 1.0, toEndVolume: 0.0, timeRange: CMTimeRange(start: fadeOutStart, duration: fade))
            hasAudioRamps = true
          }
        }
      }

      insertCursor = CMTimeAdd(insertCursor, effectiveDuration)
    }

    guard CMTimeGetSeconds(insertCursor) >= minCompositionSegmentSec else {
      throw TranscodeError.emptyTimeline
    }

    var finalAudioMix: AVAudioMix?
    if hasAudioRamps, let params = audioParams {
      let mix = AVMutableAudioMix()
      mix.inputParameters = [params]
      finalAudioMix = mix
    }
    return (composition, finalAudioMix, insertedSegments)
  }

  private static func makeVideoComposition(
    compVideo: AVAssetTrack,
    naturalSize: CGSize,
    preferredTransform: CGAffineTransform,
    outputSize: EvenSize,
    fps: Int,
    duration: CMTime,
    compositorPayload: CompositorPayload?
  ) -> AVMutableVideoComposition {
    if let payload = compositorPayload {
      let safeFps = max(1, fps)
      let plan = VideoEffectsRenderPlan(
        sourceTrackID: compVideo.trackID,
        naturalSize: naturalSize,
        preferredTransform: preferredTransform,
        outputSize: outputSize,
        globalEffects: payload.globalEffects,
        clips: payload.clips,
        effects: payload.effects,
        telemetry: payload.telemetry,
        frameDurationMs: 1000.0 / Double(safeFps),
        segments: payload.segments
      )
      let instruction = VideoEffectsCompositionInstruction(
        timeRange: CMTimeRange(start: .zero, duration: duration),
        plan: plan
      )
      let videoComp = AVMutableVideoComposition()
      videoComp.customVideoCompositorClass = VideoEffectsCompositor.self
      videoComp.renderSize = CGSize(width: outputSize.width, height: outputSize.height)
      videoComp.frameDuration = CMTime(value: 1, timescale: Int32(max(1, fps)))
      videoComp.colorPrimaries = AVVideoColorPrimaries_ITU_R_709_2
      videoComp.colorTransferFunction = AVVideoTransferFunction_ITU_R_709_2
      videoComp.colorYCbCrMatrix = AVVideoYCbCrMatrix_ITU_R_709_2
      videoComp.instructions = [instruction]
      return videoComp
    }

    let transformedRect = CGRect(origin: .zero, size: naturalSize).applying(preferredTransform)
    let srcW = max(1.0, abs(transformedRect.width))
    let srcH = max(1.0, abs(transformedRect.height))
    let translate = CGAffineTransform(
      translationX: -transformedRect.origin.x,
      y: -transformedRect.origin.y
    )
    let scale = CGAffineTransform(
      scaleX: CGFloat(outputSize.width) / srcW,
      y: CGFloat(outputSize.height) / srcH
    )
    let finalTransform = preferredTransform.concatenating(translate).concatenating(scale)

    let layerInstruction = AVMutableVideoCompositionLayerInstruction(assetTrack: compVideo)
    layerInstruction.setTransform(finalTransform, at: .zero)

    let instruction = AVMutableVideoCompositionInstruction()
    instruction.timeRange = CMTimeRange(start: .zero, duration: duration)
    instruction.layerInstructions = [layerInstruction]

    let videoComp = AVMutableVideoComposition()
    videoComp.renderSize = CGSize(width: outputSize.width, height: outputSize.height)
    videoComp.frameDuration = CMTime(value: 1, timescale: Int32(max(1, fps)))
    videoComp.colorPrimaries = AVVideoColorPrimaries_ITU_R_709_2
    videoComp.colorTransferFunction = AVVideoTransferFunction_ITU_R_709_2
    videoComp.colorYCbCrMatrix = AVVideoYCbCrMatrix_ITU_R_709_2
    videoComp.instructions = [instruction]
    return videoComp
  }

  private static func runVideoToolboxPipeline(
    composition: AVMutableComposition,
    compVideo: AVAssetTrack,
    compAudioTracks: [AVAssetTrack],
    audioMix: AVAudioMix?,
    naturalSize: CGSize,
    preferredTransform: CGAffineTransform,
    outputSize: EvenSize,
    fps: Int,
    videoBitrate: Int,
    audioBitrate: Int,
    durationSec: Double,
    compositorPayload: CompositorPayload?,
    destinationURL: URL,
    onProgress: @escaping @Sendable (Double) -> Void
  ) async throws {
    if FileManager.default.fileExists(atPath: destinationURL.path) {
      try FileManager.default.removeItem(at: destinationURL)
    }

    let reader = try AVAssetReader(asset: composition)
    let writer = try AVAssetWriter(outputURL: destinationURL, fileType: .mp4)
    writer.shouldOptimizeForNetworkUse = true

    let compDuration = try await composition.load(.duration)
    let videoComp = makeVideoComposition(
      compVideo: compVideo,
      naturalSize: naturalSize,
      preferredTransform: preferredTransform,
      outputSize: outputSize,
      fps: fps,
      duration: compDuration,
      compositorPayload: compositorPayload
    )

    let videoOutput = AVAssetReaderVideoCompositionOutput(
      videoTracks: [compVideo],
      videoSettings: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
      ]
    )
    videoOutput.videoComposition = videoComp
    videoOutput.alwaysCopiesSampleData = false
    guard reader.canAdd(videoOutput) else {
      throw TranscodeError.readerFailed("Cannot add video output to AVAssetReader")
    }
    reader.add(videoOutput)

    let videoSettings = EncodingMath.videoOutputSettings(
      width: outputSize.width,
      height: outputSize.height,
      fps: fps,
      bitrate: videoBitrate
    )
    let videoInput = AVAssetWriterInput(mediaType: .video, outputSettings: videoSettings)
    videoInput.expectsMediaDataInRealTime = false
    guard writer.canAdd(videoInput) else {
      throw TranscodeError.writerFailed("Cannot add video input to AVAssetWriter")
    }
    writer.add(videoInput)

    var audioOutput: AVAssetReaderAudioMixOutput?
    var audioInput: AVAssetWriterInput?
    if !compAudioTracks.isEmpty && audioBitrate > 0 {
      let pcmSettings: [String: Any] = [
        AVFormatIDKey: kAudioFormatLinearPCM,
        AVSampleRateKey: 48_000.0,
        AVNumberOfChannelsKey: 2,
        AVLinearPCMBitDepthKey: 32,
        AVLinearPCMIsFloatKey: true,
        AVLinearPCMIsBigEndianKey: false,
        AVLinearPCMIsNonInterleaved: false,
      ]
      let ao = AVAssetReaderAudioMixOutput(audioTracks: compAudioTracks, audioSettings: pcmSettings)
      if let audioMix {
        ao.audioMix = audioMix
      }
      ao.alwaysCopiesSampleData = false
      let ai = AVAssetWriterInput(
        mediaType: .audio,
        outputSettings: EncodingMath.audioOutputSettings(bitrate: audioBitrate)
      )
      ai.expectsMediaDataInRealTime = false
      if reader.canAdd(ao) && writer.canAdd(ai) {
        reader.add(ao)
        writer.add(ai)
        audioOutput = ao
        audioInput = ai
      }
    }

    guard writer.startWriting() else {
      throw TranscodeError.writerFailed(writer.error?.localizedDescription ?? "startWriting failed")
    }
    guard reader.startReading() else {
      writer.cancelWriting()
      throw TranscodeError.readerFailed(reader.error?.localizedDescription ?? "startReading failed")
    }
    writer.startSession(atSourceTime: .zero)

    struct UncheckedBox<T>: @unchecked Sendable {
      let value: T
    }

    final class PipelineState: @unchecked Sendable {
      private let lock = NSLock()
      private var videoFinished = false
      private var audioFinished: Bool
      private var failed = false

      init(hasAudio: Bool) {
        self.audioFinished = !hasAudio
      }

      var isFailed: Bool {
        lock.withLock { failed }
      }

      func markFailed() {
        lock.withLock { failed = true }
      }

      func claimFinishVideo() -> Bool {
        lock.withLock {
          if videoFinished { return false }
          videoFinished = true
          return true
        }
      }

      func claimFinishAudio() -> Bool {
        lock.withLock {
          if audioFinished { return false }
          audioFinished = true
          return true
        }
      }
    }

    let videoOutputBox = UncheckedBox(value: videoOutput)
    let videoInputBox = UncheckedBox(value: videoInput)
    let audioInputBox = audioInput.map { UncheckedBox(value: $0) }
    let audioOutputBox = audioOutput.map { UncheckedBox(value: $0) }
    let state = PipelineState(hasAudio: audioOutput != nil && audioInput != nil)
    let group = DispatchGroup()
    let videoQueue = DispatchQueue(label: "com.snap.helper.transcode.video")
    let audioQueue = DispatchQueue(label: "com.snap.helper.transcode.audio")

    let finishVideoOnVideoQueue: @Sendable () -> Void = {
      if state.claimFinishVideo() {
        videoInputBox.value.markAsFinished()
        group.leave()
      }
    }
    let finishAudioOnAudioQueue: @Sendable () -> Void = {
      if state.claimFinishAudio() {
        audioInputBox?.value.markAsFinished()
        group.leave()
      }
    }

    group.enter()
    var lastProgress = 0.0
    videoInput.requestMediaDataWhenReady(on: videoQueue) {
      if state.isFailed {
        finishVideoOnVideoQueue()
        return
      }
      let vInput = videoInputBox.value
      let vOutput = videoOutputBox.value
      while vInput.isReadyForMoreMediaData {
        if state.isFailed {
          finishVideoOnVideoQueue()
          return
        }
        enum StepOutcome {
          case continued
          case finished
          case failed
        }
        let outcome: StepOutcome = autoreleasepool {
          guard let sample = vOutput.copyNextSampleBuffer() else {
            return .finished
          }
          let ptsSec = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sample))
          if !vInput.append(sample) {
            return .failed
          }
          if ptsSec.isFinite && durationSec > 0 {
            let p = clampFinite01(ptsSec / durationSec)
            if p - lastProgress >= 0.03 {
              lastProgress = p
              onProgress(p)
            }
          }
          return .continued
        }
        switch outcome {
        case .continued:
          continue
        case .finished:
          finishVideoOnVideoQueue()
          return
        case .failed:
          state.markFailed()
          finishVideoOnVideoQueue()
          audioQueue.async {
            finishAudioOnAudioQueue()
          }
          return
        }
      }
    }

    if let aoBox = audioOutputBox, let aiBox = audioInputBox {
      group.enter()
      aiBox.value.requestMediaDataWhenReady(on: audioQueue) {
        if state.isFailed {
          finishAudioOnAudioQueue()
          return
        }
        let aIn = aiBox.value
        let aOut = aoBox.value
        while aIn.isReadyForMoreMediaData {
          if state.isFailed {
            finishAudioOnAudioQueue()
            return
          }
          enum StepOutcome {
            case continued
            case finished
            case failed
          }
          let outcome: StepOutcome = autoreleasepool {
            guard let sample = aOut.copyNextSampleBuffer() else {
              return .finished
            }
            return aIn.append(sample) ? .continued : .failed
          }
          switch outcome {
          case .continued:
            continue
          case .finished:
            finishAudioOnAudioQueue()
            return
          case .failed:
            state.markFailed()
            finishAudioOnAudioQueue()
            videoQueue.async {
              finishVideoOnVideoQueue()
            }
            return
          }
        }
      }
    }

    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      group.notify(queue: DispatchQueue.global(qos: .userInitiated)) {
        continuation.resume()
      }
    }

    if state.isFailed && reader.status == .reading {
      reader.cancelReading()
    }

    if reader.status == .failed {
      writer.cancelWriting()
      throw TranscodeError.readerFailed(reader.error?.localizedDescription ?? "Reader failed")
    }
    if state.isFailed {
      writer.cancelWriting()
      throw TranscodeError.writerFailed(writer.error?.localizedDescription ?? "Writer append failed")
    }

    await writer.finishWriting()
    guard writer.status == .completed else {
      throw TranscodeError.writerFailed(writer.error?.localizedDescription ?? "Writer did not complete")
    }
  }

  private static func extractRGBA(
    from pixelBuffer: CVPixelBuffer,
    expectedWidth: Int,
    expectedHeight: Int
  ) -> [UInt8] {
    CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }

    let bufW = CVPixelBufferGetWidth(pixelBuffer)
    let bufH = CVPixelBufferGetHeight(pixelBuffer)
    let bytesPerRow = CVPixelBufferGetBytesPerRow(pixelBuffer)
    let w = min(bufW, expectedWidth)
    let h = min(bufH, expectedHeight)

    var rgba = [UInt8](repeating: 255, count: expectedWidth * expectedHeight * 4)
    guard let basePtr = CVPixelBufferGetBaseAddress(pixelBuffer) else {
      return rgba
    }
    let srcBytes = basePtr.assumingMemoryBound(to: UInt8.self)

    for y in 0..<h {
      let srcRow = y * bytesPerRow
      let dstRow = y * expectedWidth * 4
      for x in 0..<w {
        let s = srcRow + x * 4
        let d = dstRow + x * 4
        rgba[d] = srcBytes[s + 2]     // R
        rgba[d + 1] = srcBytes[s + 1] // G
        rgba[d + 2] = srcBytes[s]     // B
        rgba[d + 3] = 255             // A (opaque screen frame)
      }
    }
    return rgba
  }

  private static func makeStagingURL(nextTo destination: URL, ext: String) -> URL {
    let dir = destination.deletingLastPathComponent()
    return dir.appendingPathComponent(".snap-stage-\(UUID().uuidString).\(ext)")
  }

  private static func atomicReplace(from stagingURL: URL, to destinationURL: URL) throws {
    let fm = FileManager.default
    if fm.fileExists(atPath: destinationURL.path) {
      _ = try fm.replaceItemAt(destinationURL, withItemAt: stagingURL)
    } else {
      try fm.moveItem(at: stagingURL, to: destinationURL)
    }
  }

  public static func inspectMp4Summary(
    outputURL: URL,
    posterPath: String?,
    format: TranscodeFormat
  ) async throws -> TranscodeOutputSummary {
    let asset = AVURLAsset(url: outputURL)
    let duration = try await asset.load(.duration)
    let durationMs = max(0, Int((CMTimeGetSeconds(duration) * 1000.0).rounded()))
    let videoTracks = try await asset.loadTracks(withMediaType: .video)
    var width = 0
    var height = 0
    if let track = videoTracks.first {
      let size = try await track.load(.naturalSize)
      let transform = try await track.load(.preferredTransform)
      let rect = CGRect(origin: .zero, size: size).applying(transform)
      width = Int(abs(rect.width).rounded())
      height = Int(abs(rect.height).rounded())
    }
    let attrs = try FileManager.default.attributesOfItem(atPath: outputURL.path)
    let sizeBytes = (attrs[.size] as? NSNumber)?.int64Value ?? 0
    return TranscodeOutputSummary(
      outputPath: outputURL.path,
      posterPath: posterPath,
      durationMs: durationMs,
      width: width,
      height: height,
      sizeBytes: sizeBytes,
      format: format
    )
  }
}
