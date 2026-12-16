import AppKit
import AVFoundation
import CoreAudio
import CoreGraphics
import CoreMedia
import CoreVideo
import Darwin
import Foundation
import ScreenCaptureKit
import UniformTypeIdentifiers

public enum RecordCommandError: LocalizedError {
  case displayNotFound(UInt32)
  case windowNotFound(UInt32)
  case permissionDenied(String)
  case writerSetupFailed(String)

  public var errorDescription: String? {
    switch self {
    case let .displayNotFound(id):
      return "Display not found: \(id)"
    case let .windowNotFound(id):
      return "Window not found: \(id)"
    case let .permissionDenied(detail):
      return "Screen recording permission denied: \(detail)"
    case let .writerSetupFailed(detail):
      return "Failed to configure AVAssetWriter: \(detail)"
    }
  }
}

/// Pure, deterministic state machine for recording timeline PTS monotonicity,
/// pre-first-frame pause/resume offset guarding, microphone hardware suspension
/// across `mute -> pause -> resume -> unmute`, and versioned window exclusions.
public struct RecordingTimelineState: Sendable {
  public private(set) var firstFramePTS: CMTime?
  public private(set) var firstFrameHostTime: CFAbsoluteTime?
  public private(set) var pausedDurationOffset: CMTime = .zero
  public private(set) var accumulatedPausedSeconds: Double = 0.0
  public private(set) var pauseStartedHostTime: CFAbsoluteTime?
  public private(set) var hasWrittenVideoFrame: Bool = false
  public private(set) var lastWrittenVideoPTS: CMTime = .zero
  public private(set) var lastVideoFrameHostTime: CFAbsoluteTime = 0

  public private(set) var isPaused: Bool = false
  public private(set) var isMicMuted: Bool = false
  public private(set) var isSysMuted: Bool = false
  public private(set) var isMicHardwareSuspended: Bool = false

  public private(set) var excludeWindowIds: Set<UInt32>
  public private(set) var exclusionsVersion: UInt64 = 0
  public private(set) var appliedExclusionsVersion: UInt64 = 0

  public init(excludeWindowIds: [UInt32] = []) {
    self.excludeWindowIds = Set(excludeWindowIds)
  }

  public func currentElapsedSeconds(nowHost: CFAbsoluteTime) -> Double {
    guard let startHost = firstFrameHostTime else { return 0.0 }
    let reference = pauseStartedHostTime ?? nowHost
    return max(0.0, reference - startHost - accumulatedPausedSeconds)
  }

  /// Anchors first frame at `.zero` and returns a strictly monotonic PTS for every subsequent
  /// frame (even when frame 0 was at `.zero` and frame 1 arrives with `adjustedPTS <= .zero`).
  public mutating func nextVideoPTS(
    rawPTS: CMTime,
    nowHost: CFAbsoluteTime
  ) -> (pts: CMTime, isFirstSessionFrame: Bool)? {
    guard rawPTS.isValid, !rawPTS.isIndefinite else { return nil }

    let isFirstSessionFrame: Bool
    if firstFramePTS == nil {
      firstFramePTS = rawPTS
      firstFrameHostTime = nowHost
      isFirstSessionFrame = true
    } else {
      isFirstSessionFrame = false
    }

    guard let basePTS = firstFramePTS else { return nil }
    let adjustedPTS = CMTimeSubtract(CMTimeSubtract(rawPTS, basePTS), pausedDurationOffset)
    guard adjustedPTS.isValid, CMTimeGetSeconds(adjustedPTS) >= 0 else { return nil }

    let finalPTS: CMTime
    if !hasWrittenVideoFrame {
      finalPTS = CMTimeCompare(adjustedPTS, .zero) < 0 ? .zero : adjustedPTS
    } else {
      let minNextPTS = CMTimeAdd(lastWrittenVideoPTS, CMTime(value: 1, timescale: 600))
      finalPTS = CMTimeCompare(adjustedPTS, minNextPTS) < 0 ? minNextPTS : adjustedPTS
    }
    return (finalPTS, isFirstSessionFrame)
  }

  public mutating func recordVideoFrameWritten(pts: CMTime, nowHost: CFAbsoluteTime) {
    hasWrittenVideoFrame = true
    lastWrittenVideoPTS = pts
    lastVideoFrameHostTime = nowHost
  }

  /// Returns `targetPTS` for trailing static frame padding only when strictly greater than
  /// `lastWrittenVideoPTS` after at least one video frame has been written.
  public func trailingStaticFramePTS(nowHost: CFAbsoluteTime) -> CMTime? {
    guard hasWrittenVideoFrame else { return nil }
    let elapsed = currentElapsedSeconds(nowHost: nowHost)
    let targetPTS = CMTime(seconds: elapsed, preferredTimescale: 600)
    return CMTimeCompare(targetPTS, lastWrittenVideoPTS) > 0 ? targetPTS : nil
  }

  /// Transitions into paused state. Only records `pauseStartedHostTime` once `firstFrameHostTime`
  /// exists so pre-first-frame `pause -> resume` never accumulates a negative PTS offset.
  /// Returns `suspendMicHardware = true` when mic hardware should be suspended.
  public mutating func beginPause(
    nowHost: CFAbsoluteTime,
    hasMicAudioActive: Bool
  ) -> (elapsedMs: Int, suspendMicHardware: Bool) {
    isPaused = true
    if firstFrameHostTime != nil {
      pauseStartedHostTime = nowHost
    } else {
      pauseStartedHostTime = nil
    }
    let elapsedMs = Int((currentElapsedSeconds(nowHost: nowHost) * 1000.0).rounded())
    var shouldSuspend = false
    if hasMicAudioActive && !isMicHardwareSuspended {
      isMicHardwareSuspended = true
      shouldSuspend = true
    }
    return (elapsedMs, shouldSuspend)
  }

  /// Transitions out of paused state. Accumulates pause delta ONLY if the first video frame
  /// had already arrived before pausing. Returns `resumeMicHardware = true` when mic hardware
  /// is currently suspended and the mic is unmuted.
  public mutating func endPause(
    nowHost: CFAbsoluteTime,
    hasMicAudioActive: Bool
  ) -> (elapsedMs: Int, resumeMicHardware: Bool) {
    if firstFrameHostTime != nil, let pauseStart = pauseStartedHostTime {
      let delta = max(0.0, nowHost - pauseStart)
      accumulatedPausedSeconds += delta
      pausedDurationOffset = CMTimeAdd(
        pausedDurationOffset,
        CMTime(seconds: delta, preferredTimescale: 600)
      )
    }
    pauseStartedHostTime = nil
    isPaused = false
    let elapsedMs = Int((currentElapsedSeconds(nowHost: nowHost) * 1000.0).rounded())

    var shouldResume = false
    if hasMicAudioActive && !isMicMuted && isMicHardwareSuspended {
      isMicHardwareSuspended = false
      shouldResume = true
    }
    return (elapsedMs, shouldResume)
  }

  /// Updates mute state; if unmuting during active unpaused recording while mic hardware was
  /// previously suspended by a pause (e.g. `mute -> pause -> resume -> unmute`), signals
  /// `resumeMicHardware = true` so the microphone is re-activated immediately.
  public mutating func setMicMuted(
    _ muted: Bool,
    isRunning: Bool,
    isFinishing: Bool,
    hasMicAudioActive: Bool
  ) -> Bool {
    isMicMuted = muted
    if !muted && isRunning && !isPaused && !isFinishing && hasMicAudioActive && isMicHardwareSuspended {
      isMicHardwareSuspended = false
      return true
    }
    return false
  }

  public mutating func setSysMuted(_ muted: Bool) {
    isSysMuted = muted
  }

  public mutating func updateExclusions(_ windowIds: [UInt32]) -> UInt64 {
    excludeWindowIds = Set(windowIds)
    exclusionsVersion &+= 1
    return exclusionsVersion
  }

  public func snapshotExclusions() -> (ids: Set<UInt32>, version: UInt64) {
    (excludeWindowIds, exclusionsVersion)
  }

  public mutating func markExclusionsApplied(version: UInt64) -> Bool {
    if version > appliedExclusionsVersion {
      appliedExclusionsVersion = version
    }
    return exclusionsVersion > appliedExclusionsVersion
  }
}

/// Streams true fragmented MP4 segments (`ftyp + moov`, then atomic `moof + mdat` pairs)
/// straight to disk as `AVAssetWriter(contentType: .mpeg4Movie)` emits them so a `kill -9`
/// crash at any moment leaves all completed 2s fragments recoverable by `IsoBmffScanner`.
public final class FragmentedMp4FileSink: NSObject, AVAssetWriterDelegate, @unchecked Sendable {
  private let lock = NSLock()
  private var fileHandle: FileHandle?
  private var totalBytesWritten: Int64 = 0
  public let outputURL: URL

  public init(outputURL: URL) throws {
    self.outputURL = outputURL
    try ExtractFrameCommand.ensureParentDirectory(for: outputURL)
    let fm = FileManager.default
    if fm.fileExists(atPath: outputURL.path) {
      try fm.removeItem(at: outputURL)
    }
    guard fm.createFile(atPath: outputURL.path, contents: nil) else {
      throw RecordCommandError.writerSetupFailed("Unable to create output file at \(outputURL.path)")
    }
    self.fileHandle = try FileHandle(forWritingTo: outputURL)
    super.init()
  }

  public var bytesWritten: Int64 {
    lock.withLock { totalBytesWritten }
  }

  public func assetWriter(
    _ writer: AVAssetWriter,
    didOutputSegmentData segmentData: Data,
    segmentType: AVAssetSegmentType,
    segmentReport: AVAssetSegmentReport?
  ) {
    lock.withLock {
      guard let fh = fileHandle else { return }
      do {
        try fh.write(contentsOf: segmentData)
        totalBytesWritten += Int64(segmentData.count)
      } catch {
        ThreadSafeIO.shared.writeStderr("Failed writing fMP4 segment: \(error.localizedDescription)")
      }
    }
  }

  public func close() {
    lock.withLock {
      if let fh = fileHandle {
        try? fh.synchronize()
        try? fh.close()
        fileHandle = nil
      }
    }
  }

  deinit {
    close()
  }
}

/// Serializes async `SCStream.updateConfiguration` and `SCStream.updateContentFilter` calls
/// so rapid `mute -> pause -> resume -> unmute` and `update-exclusions` commands apply in strict order.
private actor StreamControlSerializer {
  func run(_ operation: @Sendable () async -> Void) async {
    await operation()
  }
}

/// Determines whether a global `activeSpaceDidChangeNotification` likely affected the
/// recorded display in multi-display setups (e.g., macOS "Displays have separate Spaces").
public enum SpaceChangeFilter {
  public static func shouldEmitSpaceChanged(
    displayCount: Int,
    previousVisibleWindows: Set<UInt32>?,
    currentVisibleWindows: Set<UInt32>?
  ) -> Bool {
    if displayCount <= 1 {
      return true
    }
    guard let previous = previousVisibleWindows, let current = currentVisibleWindows else {
      return true
    }
    if !previous.isEmpty && previous == current {
      return false
    }
    return true
  }

  public static func visibleWindowIds(
    onDisplayBounds displayBounds: CGRect,
    excludingWindowIds: Set<UInt32>,
    excludePid: Int32
  ) -> Set<UInt32>? {
    guard !displayBounds.isEmpty else { return nil }
    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let rawList = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
      return nil
    }
    var ids = Set<UInt32>()
    for info in rawList {
      let layer = (info[kCGWindowLayer as String] as? NSNumber)?.intValue ?? -1
      if layer != 0 {
        continue
      }
      let ownerPid = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0
      if ownerPid == excludePid {
        continue
      }
      let alpha = (info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
      if alpha <= 0.01 {
        continue
      }
      let wid = (info[kCGWindowNumber as String] as? NSNumber)?.uint32Value ?? 0
      if wid == 0 || excludingWindowIds.contains(wid) {
        continue
      }
      guard let boundsDict = info[kCGWindowBounds as String] as? NSDictionary,
            let rect = CGRect(dictionaryRepresentation: boundsDict),
            rect.width >= 40.0,
            rect.height >= 40.0
      else {
        continue
      }
      if rect.intersects(displayBounds) {
        ids.insert(wid)
      }
    }
    return ids
  }
}

/// Manages a live ScreenCaptureKit + VideoToolbox 8-bit H.264 BT.709 fMP4 recording session
/// controlled via stdin/stdout NDJSON with anti-zombie OrphanGuard, pause/resume PTS alignment,
/// last-frame static padding, 10Hz metering, audio mixing, window exclusion updates, and Space alerts.
public final class RecordingSessionController: NSObject, SCStreamDelegate, SCStreamOutput, AVCaptureAudioDataOutputSampleBufferDelegate, @unchecked Sendable {
  private let config: RecordHelperConfig
  private let stateLock = NSLock()
  private let mediaQueue = DispatchQueue(label: "com.snap.helper.record.media", qos: .userInteractive)
  private let audioQueue = DispatchQueue(label: "com.snap.helper.record.audio", qos: .userInteractive)
  private let timerQueue = DispatchQueue(label: "com.snap.helper.record.timers", qos: .utility)
  private let streamControl = StreamControlSerializer()

  private var stream: SCStream?
  private var streamConfig: SCStreamConfiguration?
  private var targetDisplayId: CGDirectDisplayID?
  private var targetDisplayBounds: CGRect?
  private var captureQuartzBounds: CGRect = .zero
  private var targetDisplayVisibleWindows: Set<UInt32>?
  private var lockedOutputSize = EvenSize(width: 1280, height: 720)
  private var telemetryRecorder: TelemetryRecorder?

  private var writer: AVAssetWriter?
  private var segmentSink: FragmentedMp4FileSink?
  private var videoInput: AVAssetWriterInput?
  private var pixelBufferAdaptor: AVAssetWriterInputPixelBufferAdaptor?
  private var audioInput: AVAssetWriterInput?
  private var writerSessionStarted = false

  private var audioMixer: AudioMixer?
  private var legacyMicSession: AVCaptureSession?
  private var hasSystemAudioActive = false
  private var hasMicAudioActive = false

  // Timeline, pause/resume PTS, mic hardware suspension, and versioned exclusions
  private var isRunning = false
  private var isFinishing = false
  private var timeline: RecordingTimelineState
  private var cachedLastPixelBuffer: CVPixelBuffer?

  // Timers & Observers
  private var meterTimer: DispatchSourceTimer?
  private var heartbeatTimer: DispatchSourceTimer?
  private var audioDrainTimer: DispatchSourceTimer?
  private var windowProbeTimer: DispatchSourceTimer?
  private var spaceObserver: NSObjectProtocol?
  private var deviceDisconnectObserver: NSObjectProtocol?
  private var orphanGuard: OrphanGuard?
  private var completionHandler: (() -> Void)?

  public init(config: RecordHelperConfig) {
    self.config = config
    self.timeline = RecordingTimelineState(excludeWindowIds: config.excludeWindowIds)
    super.init()
  }

  public func start(onComplete: @escaping () -> Void) {
    self.completionHandler = onComplete

    let guardInstance = OrphanGuard { [weak self] reason in
      self?.handleOrphanExit(reason: reason)
    }
    self.orphanGuard = guardInstance
    guardInstance.start()

    startStdinCommandLoop()
    installWorkspaceObservers()

    Task {
      do {
        try await self.configureAndStartCapture()
      } catch let err as RecordCommandError {
        if case let .permissionDenied(detail) = err {
          ThreadSafeIO.shared.emitNDJSON(RecordEventPayload.permissionRevoked(message: detail))
        } else {
          ThreadSafeIO.shared.emitNDJSON(
            RecordEventPayload.error(code: "start-failed", message: err.localizedDescription)
          )
        }
        self.cleanupAndExit(exitCode: 1)
      } catch {
        let nsErr = error as NSError
        if nsErr.code == SCStreamError.userDeclined.rawValue || nsErr.code == -3801 {
          ThreadSafeIO.shared.emitNDJSON(
            RecordEventPayload.permissionRevoked(message: nsErr.localizedDescription)
          )
        } else {
          ThreadSafeIO.shared.emitNDJSON(
            RecordEventPayload.error(code: "start-failed", message: error.localizedDescription)
          )
        }
        self.cleanupAndExit(exitCode: 1)
      }
    }
  }

  // MARK: - Capture Setup

  private func configureAndStartCapture() async throws {
    let content: SCShareableContent
    do {
      content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
    } catch {
      let nsErr = error as NSError
      if nsErr.code == SCStreamError.userDeclined.rawValue || nsErr.code == -3801 {
        throw RecordCommandError.permissionDenied(nsErr.localizedDescription)
      }
      throw error
    }

    // Snapshot exclusions under stateLock to prevent startup data race with stdin loop
    let initialExclusions = stateLock.withLock { timeline.snapshotExclusions() }

    let filter: SCContentFilter
    let scConfig = SCStreamConfiguration()
    let outputSize: EvenSize
    var resolvedDisplayId: CGDirectDisplayID? = nil
    var initialCaptureBounds: CGRect = .zero

    switch config.target {
    case let .region(displayId, localRect, scaleFactor):
      guard let display = findDisplay(id: displayId, in: content.displays) else {
        throw RecordCommandError.displayNotFound(displayId)
      }
      resolvedDisplayId = display.displayID
      let db = CGDisplayBounds(display.displayID)
      initialCaptureBounds = CGRect(
        x: db.origin.x + localRect.x,
        y: db.origin.y + localRect.y,
        width: localRect.width,
        height: localRect.height
      )
      let excluded = content.windows.filter { initialExclusions.ids.contains($0.windowID) }
      filter = SCContentFilter(display: display, excludingWindows: excluded)
      scConfig.sourceRect = CGRect(
        x: localRect.x,
        y: localRect.y,
        width: localRect.width,
        height: localRect.height
      )
      outputSize = EncodingMath.evenPhysicalSize(
        logicalWidth: localRect.width,
        logicalHeight: localRect.height,
        scaleFactor: scaleFactor,
        maxWidth: config.maxWidth,
        maxHeight: config.maxHeight
      )

    case let .fullscreen(displayId, scaleFactor):
      guard let display = findDisplay(id: displayId, in: content.displays) else {
        throw RecordCommandError.displayNotFound(displayId)
      }
      resolvedDisplayId = display.displayID
      initialCaptureBounds = CGDisplayBounds(display.displayID)
      let excluded = content.windows.filter { initialExclusions.ids.contains($0.windowID) }
      filter = SCContentFilter(display: display, excludingWindows: excluded)
      scConfig.sourceRect = CGRect(
        x: 0,
        y: 0,
        width: CGFloat(display.width),
        height: CGFloat(display.height)
      )
      outputSize = EncodingMath.evenPhysicalSize(
        logicalWidth: Double(display.width),
        logicalHeight: Double(display.height),
        scaleFactor: scaleFactor,
        maxWidth: config.maxWidth,
        maxHeight: config.maxHeight
      )

    case let .window(windowId, _, scaleFactor):
      guard let scWindow = content.windows.first(where: { $0.windowID == windowId }) else {
        throw RecordCommandError.windowNotFound(windowId)
      }
      initialCaptureBounds = scWindow.frame
      filter = SCContentFilter(desktopIndependentWindow: scWindow)
      let effectiveScale: Double
      if #available(macOS 14.0, *) {
        let filterScale = Double(filter.pointPixelScale)
        effectiveScale = filterScale > 0 ? filterScale : scaleFactor
      } else {
        effectiveScale = scaleFactor
      }
      outputSize = EncodingMath.evenPhysicalSize(
        logicalWidth: Double(scWindow.frame.width),
        logicalHeight: Double(scWindow.frame.height),
        scaleFactor: effectiveScale,
        maxWidth: config.maxWidth,
        maxHeight: config.maxHeight
      )
      // Lock initial even canvas and aspectFit on window resize so VideoToolbox never crashes
      scConfig.scalesToFit = true
    }

    // Video encoding invariants: sRGB + even dimensions + target fps
    scConfig.width = outputSize.width
    scConfig.height = outputSize.height
    scConfig.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(config.fps))
    scConfig.pixelFormat = kCVPixelFormatType_32BGRA
    scConfig.colorSpaceName = CGColorSpace.sRGB
    scConfig.showsCursor = !(config.hideSystemCursor ?? false)
    scConfig.queueDepth = 5

    // Audio configuration (macOS 15+ native SCK mic; macOS 13-14 AVCaptureSession mic fallback)
    let wantSystemAudio = config.captureSystemAudio
    var wantMicAudio = config.captureMicrophone
    var useNativeSckMic = false

    scConfig.capturesAudio = wantSystemAudio
    scConfig.excludesCurrentProcessAudio = true
    scConfig.sampleRate = Int(AudioMixer.sampleRate)
    scConfig.channelCount = AudioMixer.channelCount

    if wantMicAudio {
      if #available(macOS 15.0, *) {
        scConfig.captureMicrophone = true
        if let micId = config.microphoneDeviceId, !micId.isEmpty {
          scConfig.microphoneCaptureDeviceID = micId
        }
        useNativeSckMic = true
      } else {
        // macOS 13-14 fallback via AVCaptureSession
        if !setupLegacyMicrophoneCapture(deviceId: config.microphoneDeviceId) {
          wantMicAudio = false
          ThreadSafeIO.shared.emitNDJSON(
            RecordEventPayload.audioWarning(
              code: "mic-unavailable",
              message: "Microphone capture unavailable on this macOS version; continuing without microphone."
            )
          )
        }
      }
    }

    // Prepare AVAssetWriter (true segmented fMP4: ftyp + moov upfront + 2s moof/mdat fragments)
    try setupAssetWriter(
      outputSize: outputSize,
      includeAudio: wantSystemAudio || wantMicAudio
    )

    let mixerInstance: AudioMixer?
    if wantSystemAudio || wantMicAudio {
      let mixer = AudioMixer(
        enableSystem: wantSystemAudio,
        enableMic: wantMicAudio,
        onWarning: { code, message in
          ThreadSafeIO.shared.emitNDJSON(
            RecordEventPayload.audioWarning(code: code, message: message)
          )
        }
      )
      // Sync any mute commands that arrived during startup before capture started
      let (initialMicMuted, initialSysMuted) = stateLock.withLock {
        (timeline.isMicMuted, timeline.isSysMuted)
      }
      mixer.setMicMuted(initialMicMuted)
      mixer.setSystemMuted(initialSysMuted)
      mixerInstance = mixer
    } else {
      mixerInstance = nil
    }

    let scStream = SCStream(filter: filter, configuration: scConfig, delegate: self)
    try scStream.addStreamOutput(self, type: .screen, sampleHandlerQueue: mediaQueue)
    if wantSystemAudio {
      try scStream.addStreamOutput(self, type: .audio, sampleHandlerQueue: audioQueue)
    }
    if useNativeSckMic {
      if #available(macOS 15.0, *) {
        try scStream.addStreamOutput(self, type: .microphone, sampleHandlerQueue: audioQueue)
      }
    }

    let resolvedDisplayBounds: CGRect? = resolvedDisplayId.map { CGDisplayBounds($0) }
    let initialVisibleWindows: Set<UInt32>? = resolvedDisplayBounds.flatMap { bounds in
      SpaceChangeFilter.visibleWindowIds(
        onDisplayBounds: bounds,
        excludingWindowIds: initialExclusions.ids,
        excludePid: ProcessInfo.processInfo.processIdentifier
      )
    }

    stateLock.withLock {
      self.targetDisplayId = resolvedDisplayId
      self.targetDisplayBounds = resolvedDisplayBounds
      self.captureQuartzBounds = initialCaptureBounds
      self.targetDisplayVisibleWindows = initialVisibleWindows
      self.lockedOutputSize = outputSize
      self.hasSystemAudioActive = wantSystemAudio
      self.hasMicAudioActive = wantMicAudio
      self.streamConfig = scConfig
      self.audioMixer = mixerInstance
      self.stream = scStream
    }

    try await scStream.startCapture()

    if let legacyMic = legacyMicSession {
      legacyMic.startRunning()
    }

    if let telemetryPath = config.telemetryPath, !telemetryPath.isEmpty {
      let recorder = TelemetryRecorder(
        outputPath: telemetryPath,
        elapsedMsProvider: { [weak self] in
          guard let self else { return nil }
          let now = CFAbsoluteTimeGetCurrent()
          return self.stateLock.withLock {
            guard self.isRunning, !self.timeline.isPaused, !self.isFinishing,
                  self.timeline.firstFrameHostTime != nil
            else {
              return nil
            }
            return Int((self.timeline.currentElapsedSeconds(nowHost: now) * 1000.0).rounded())
          }
        },
        captureRectProvider: { [weak self] in
          guard let self else { return CGRect(x: 0, y: 0, width: 1, height: 1) }
          return self.stateLock.withLock { self.captureQuartzBounds }
        }
      )
      self.telemetryRecorder = recorder
      recorder.start()
    }

    let needsExclusionCatchup: Bool = stateLock.withLock {
      isRunning = true
      return timeline.markExclusionsApplied(version: initialExclusions.version)
    }

    if needsExclusionCatchup {
      await applyLatestExclusionsIfNeeded()
    }

    startTimers()

    ThreadSafeIO.shared.emitNDJSON(
      RecordEventPayload.started(
        sessionId: config.sessionId,
        width: outputSize.width,
        height: outputSize.height,
        fps: config.fps,
        codec: "h264",
        hasSystemAudio: wantSystemAudio,
        hasMicAudio: wantMicAudio
      )
    )
  }

  private func setupAssetWriter(outputSize: EvenSize, includeAudio: Bool) throws {
    let outputURL = URL(fileURLWithPath: config.outputPath)
    let sink = try FragmentedMp4FileSink(outputURL: outputURL)

    // True segmented fragmented MP4: emits `ftyp + moov` upfront followed by atomic 2s `moof + mdat`
    // fragments streamed straight to disk for real crash-resilient recovery.
    let writer = AVAssetWriter(contentType: .mpeg4Movie)
    writer.outputFileTypeProfile = .mpeg4AppleHLS
    writer.preferredOutputSegmentInterval = CMTime(seconds: 2.0, preferredTimescale: 600)
    writer.initialSegmentStartTime = .zero
    writer.delegate = sink

    let bitrate = EncodingMath.adaptiveVideoBitrate(
      width: outputSize.width,
      height: outputSize.height,
      fps: config.fps
    )
    let videoSettings = EncodingMath.videoOutputSettings(
      width: outputSize.width,
      height: outputSize.height,
      fps: config.fps,
      bitrate: bitrate
    )
    let vInput = AVAssetWriterInput(mediaType: .video, outputSettings: videoSettings)
    vInput.expectsMediaDataInRealTime = true

    let adaptorAttrs: [String: Any] = [
      kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
      kCVPixelBufferWidthKey as String: outputSize.width,
      kCVPixelBufferHeightKey as String: outputSize.height,
    ]
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(
      assetWriterInput: vInput,
      sourcePixelBufferAttributes: adaptorAttrs
    )

    guard writer.canAdd(vInput) else {
      throw RecordCommandError.writerSetupFailed("Cannot add video input to AVAssetWriter")
    }
    writer.add(vInput)

    var aInput: AVAssetWriterInput?
    if includeAudio {
      let candidate = AVAssetWriterInput(
        mediaType: .audio,
        outputSettings: EncodingMath.audioOutputSettings(bitrate: EncodingMath.defaultAudioBitrate)
      )
      candidate.expectsMediaDataInRealTime = true
      if writer.canAdd(candidate) {
        writer.add(candidate)
        aInput = candidate
      }
    }

    guard writer.startWriting() else {
      sink.close()
      throw RecordCommandError.writerSetupFailed(
        writer.error?.localizedDescription ?? "AVAssetWriter.startWriting returned false"
      )
    }

    self.segmentSink = sink
    self.writer = writer
    self.videoInput = vInput
    self.pixelBufferAdaptor = adaptor
    self.audioInput = aInput
  }

  private func setupLegacyMicrophoneCapture(deviceId: String?) -> Bool {
    let device: AVCaptureDevice?
    if let deviceId, !deviceId.isEmpty {
      device = AVCaptureDevice(uniqueID: deviceId) ?? AVCaptureDevice.default(for: .audio)
    } else {
      device = AVCaptureDevice.default(for: .audio)
    }
    guard let micDevice = device else { return false }

    do {
      let session = AVCaptureSession()
      let input = try AVCaptureDeviceInput(device: micDevice)
      let output = AVCaptureAudioDataOutput()
      output.setSampleBufferDelegate(self, queue: audioQueue)
      guard session.canAddInput(input), session.canAddOutput(output) else { return false }
      session.addInput(input)
      session.addOutput(output)
      self.legacyMicSession = session
      return true
    } catch {
      return false
    }
  }

  private func findDisplay(id: UInt32, in displays: [SCDisplay]) -> SCDisplay? {
    if let exact = displays.first(where: { $0.displayID == CGDirectDisplayID(id) }) {
      return exact
    }
    if id == 0 {
      return displays.first
    }
    return nil
  }

  // MARK: - SCStreamOutput & AVCaptureAudioDataOutputSampleBufferDelegate

  public func stream(
    _ stream: SCStream,
    didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
    of type: SCStreamOutputType
  ) {
    switch type {
    case .screen:
      handleVideoSampleBuffer(sampleBuffer)
    case .audio:
      audioMixer?.ingest(sampleBuffer: sampleBuffer, source: .system)
    default:
      if #available(macOS 15.0, *), type == .microphone {
        audioMixer?.ingest(sampleBuffer: sampleBuffer, source: .microphone)
      }
    }
  }

  public func captureOutput(
    _ output: AVCaptureOutput,
    didOutput sampleBuffer: CMSampleBuffer,
    from connection: AVCaptureConnection
  ) {
    audioMixer?.ingest(sampleBuffer: sampleBuffer, source: .microphone)
  }

  public func stream(_ stream: SCStream, didStopWithError error: Error) {
    let nsErr = error as NSError
    if nsErr.code == SCStreamError.userDeclined.rawValue || nsErr.code == -3801 {
      ThreadSafeIO.shared.emitNDJSON(
        RecordEventPayload.permissionRevoked(message: nsErr.localizedDescription)
      )
    } else {
      ThreadSafeIO.shared.emitNDJSON(
        RecordEventPayload.error(code: "stream-stopped", message: nsErr.localizedDescription)
      )
    }
    Task {
      await self.finalizeRecording(aborted: false, emitStoppedEvent: true)
    }
  }

  /// Runs exclusively on `mediaQueue`.
  private func handleVideoSampleBuffer(_ sampleBuffer: CMSampleBuffer) {
    guard CMSampleBufferDataIsReady(sampleBuffer) else { return }

    // Filter out ScreenCaptureKit idle/blank status frames
    if let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
       let firstAttachment = attachments.first,
       let rawStatus = firstAttachment[.status] as? Int,
       let frameStatus = SCFrameStatus(rawValue: rawStatus),
       frameStatus != .complete
    {
      return
    }

    guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
    let rawPTS = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
    guard rawPTS.isValid, !rawPTS.isIndefinite else { return }

    let nowHost = CFAbsoluteTimeGetCurrent()

    stateLock.lock()
    guard isRunning, !timeline.isPaused, !isFinishing,
          let writer = self.writer,
          let vInput = self.videoInput,
          let adaptor = self.pixelBufferAdaptor,
          writer.status == .writing
    else {
      stateLock.unlock()
      return
    }

    guard let next = timeline.nextVideoPTS(rawPTS: rawPTS, nowHost: nowHost) else {
      stateLock.unlock()
      return
    }

    if next.isFirstSessionFrame && !writerSessionStarted {
      writer.startSession(atSourceTime: .zero)
      writerSessionStarted = true
    }

    let copied = copyPixelBuffer(pixelBuffer)
    if let copied {
      cachedLastPixelBuffer = copied
    }

    if vInput.isReadyForMoreMediaData {
      if adaptor.append(pixelBuffer, withPresentationTime: next.pts) {
        timeline.recordVideoFrameWritten(pts: next.pts, nowHost: nowHost)
      }
    }
    stateLock.unlock()
  }

  /// Must be called ONLY on `mediaQueue` while holding `stateLock`.
  /// Appends the cached last frame at `stopPTS` before pausing or stopping so static desktop
  /// scenes preserve exact visual duration without premature freeze truncation.
  private func appendTrailingStaticFrameOnMediaQueueLocked(nowHost: CFAbsoluteTime) {
    guard writerSessionStarted,
          let writer = self.writer,
          let vInput = self.videoInput,
          let adaptor = self.pixelBufferAdaptor,
          let cached = self.cachedLastPixelBuffer,
          writer.status == .writing,
          vInput.isReadyForMoreMediaData,
          let targetPTS = timeline.trailingStaticFramePTS(nowHost: nowHost)
    else {
      return
    }
    if adaptor.append(cached, withPresentationTime: targetPTS) {
      timeline.recordVideoFrameWritten(pts: targetPTS, nowHost: nowHost)
    }
  }

  private func copyPixelBuffer(_ source: CVPixelBuffer) -> CVPixelBuffer? {
    let width = CVPixelBufferGetWidth(source)
    let height = CVPixelBufferGetHeight(source)
    let pixelFormat = CVPixelBufferGetPixelFormatType(source)
    var copy: CVPixelBuffer?
    let attrs: [CFString: Any] = [
      kCVPixelBufferCGImageCompatibilityKey: true,
      kCVPixelBufferCGBitmapContextCompatibilityKey: true,
    ]
    let status = CVPixelBufferCreate(
      kCFAllocatorDefault,
      width,
      height,
      pixelFormat,
      attrs as CFDictionary,
      &copy
    )
    guard status == kCVReturnSuccess, let dst = copy else { return nil }

    CVPixelBufferLockBaseAddress(source, .readOnly)
    CVPixelBufferLockBaseAddress(dst, [])
    defer {
      CVPixelBufferUnlockBaseAddress(dst, [])
      CVPixelBufferUnlockBaseAddress(source, .readOnly)
    }

    guard let srcBase = CVPixelBufferGetBaseAddress(source),
          let dstBase = CVPixelBufferGetBaseAddress(dst)
    else {
      return nil
    }
    let srcRowBytes = CVPixelBufferGetBytesPerRow(source)
    let dstRowBytes = CVPixelBufferGetBytesPerRow(dst)
    let copyBytes = min(srcRowBytes, dstRowBytes)
    for row in 0..<height {
      memcpy(dstBase.advanced(by: row * dstRowBytes), srcBase.advanced(by: row * srcRowBytes), copyBytes)
    }
    return dst
  }

  // MARK: - Timers (10Hz Meter, 1fps Static Heartbeat, 50Hz Audio Drain, 1s Window Probe)

  private func startTimers() {
    // 10Hz Meter Timer
    let meter = DispatchSource.makeTimerSource(queue: timerQueue)
    meter.schedule(deadline: .now() + .milliseconds(100), repeating: .milliseconds(100))
    meter.setEventHandler { [weak self] in
      self?.emitMeterTick()
    }
    meter.resume()
    self.meterTimer = meter

    // 1fps Static Screen Heartbeat (confined to mediaQueue)
    let heartbeat = DispatchSource.makeTimerSource(queue: mediaQueue)
    heartbeat.schedule(deadline: .now() + .seconds(1), repeating: .seconds(1))
    heartbeat.setEventHandler { [weak self] in
      self?.emitStaticHeartbeatIfNeeded()
    }
    heartbeat.resume()
    self.heartbeatTimer = heartbeat

    // 20ms Audio Mixer Drain Timer (confined to audioQueue)
    if audioMixer != nil {
      let drain = DispatchSource.makeTimerSource(queue: audioQueue)
      drain.schedule(deadline: .now() + .milliseconds(20), repeating: .milliseconds(20))
      drain.setEventHandler { [weak self] in
        self?.drainAudioToWriter()
      }
      drain.resume()
      self.audioDrainTimer = drain
    }

    // 1s Target Window Liveness Probe (window mode only)
    if case let .window(windowId, _, _) = config.target {
      let probe = DispatchSource.makeTimerSource(queue: timerQueue)
      probe.schedule(deadline: .now() + .seconds(1), repeating: .seconds(1))
      probe.setEventHandler { [weak self] in
        self?.checkWindowLiveness(windowId: windowId)
      }
      probe.resume()
      self.windowProbeTimer = probe
    }
  }

  private func stopTimers() {
    meterTimer?.cancel()
    meterTimer = nil
    heartbeatTimer?.cancel()
    heartbeatTimer = nil
    audioDrainTimer?.cancel()
    audioDrainTimer = nil
    windowProbeTimer?.cancel()
    windowProbeTimer = nil
  }

  private func emitMeterTick() {
    let nowHost = CFAbsoluteTimeGetCurrent()
    let (active, elapsedMs): (Bool, Int) = stateLock.withLock {
      (
        isRunning && !timeline.isPaused && !isFinishing,
        Int((timeline.currentElapsedSeconds(nowHost: nowHost) * 1000.0).rounded())
      )
    }

    guard active else { return }

    let levels: (micRms: Double, sysRms: Double) = audioMixer?.currentLevels() ?? (micRms: 0.0, sysRms: 0.0)
    let bytesWritten: Int64
    if let sink = segmentSink {
      bytesWritten = sink.bytesWritten
    } else {
      var st = stat()
      bytesWritten = stat(config.outputPath, &st) == 0 ? Int64(st.st_size) : 0
    }

    ThreadSafeIO.shared.emitNDJSON(
      RecordEventPayload.meter(
        elapsedMs: elapsedMs,
        micRms: levels.micRms,
        sysRms: levels.sysRms,
        bytesWritten: bytesWritten
      )
    )
  }

  /// Runs exclusively on `mediaQueue`.
  private func emitStaticHeartbeatIfNeeded() {
    let now = CFAbsoluteTimeGetCurrent()
    stateLock.lock()
    defer { stateLock.unlock() }
    guard isRunning, !timeline.isPaused, !isFinishing, writerSessionStarted else { return }
    if now - timeline.lastVideoFrameHostTime >= 0.95 {
      appendTrailingStaticFrameOnMediaQueueLocked(nowHost: now)
    }
  }

  /// Runs exclusively on `audioQueue`.
  private func drainAudioToWriter() {
    let nowHost = CFAbsoluteTimeGetCurrent()
    let snapshot: (active: Bool, elapsed: Double, aInput: AVAssetWriterInput?, writerStatus: AVAssetWriter.Status?, mixer: AudioMixer?) = stateLock.withLock {
      (
        isRunning && !timeline.isPaused && !isFinishing && writerSessionStarted,
        timeline.currentElapsedSeconds(nowHost: nowHost),
        self.audioInput,
        self.writer?.status,
        self.audioMixer
      )
    }

    guard snapshot.active,
          snapshot.writerStatus == .writing,
          let aInput = snapshot.aInput,
          let mixer = snapshot.mixer
    else {
      return
    }

    let samples = mixer.drainMixedSampleBuffers(upToElapsedSeconds: snapshot.elapsed)
    for sample in samples where aInput.isReadyForMoreMediaData {
      _ = aInput.append(sample)
    }
  }

  private func checkWindowLiveness(windowId: UInt32) {
    let active = stateLock.withLock { isRunning && !isFinishing }
    guard active else { return }

    let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(windowId)) as? [[String: Any]]
    let stillExists = (list?.isEmpty == false)
    if let first = list?.first,
       let boundsDict = first[kCGWindowBounds as String] as? NSDictionary,
       let liveBounds = CGRect(dictionaryRepresentation: boundsDict),
       liveBounds.width >= 1,
       liveBounds.height >= 1
    {
      stateLock.withLock {
        self.captureQuartzBounds = liveBounds
      }
    }
    if !stillExists {
      ThreadSafeIO.shared.emitNDJSON(RecordEventPayload.targetClosed(windowId: windowId))
      Task {
        await self.finalizeRecording(aborted: false, emitStoppedEvent: true)
      }
    }
  }

  // MARK: - Workspace & Device Observers

  private func installWorkspaceObservers() {
    spaceObserver = NSWorkspace.shared.notificationCenter.addObserver(
      forName: NSWorkspace.activeSpaceDidChangeNotification,
      object: nil,
      queue: nil
    ) { [weak self] _ in
      guard let self else { return }
      let snapshot: (active: Bool, bounds: CGRect?, previous: Set<UInt32>?, excluded: Set<UInt32>) =
        self.stateLock.withLock {
          (
            self.isRunning && !self.isFinishing,
            self.targetDisplayBounds,
            self.targetDisplayVisibleWindows,
            self.timeline.excludeWindowIds
          )
        }
      guard snapshot.active else { return }

      if let bounds = snapshot.bounds {
        let displayCount = NSScreen.screens.count
        let current = SpaceChangeFilter.visibleWindowIds(
          onDisplayBounds: bounds,
          excludingWindowIds: snapshot.excluded,
          excludePid: ProcessInfo.processInfo.processIdentifier
        )
        self.stateLock.withLock {
          self.targetDisplayVisibleWindows = current
        }
        if !SpaceChangeFilter.shouldEmitSpaceChanged(
          displayCount: displayCount,
          previousVisibleWindows: snapshot.previous,
          currentVisibleWindows: current
        ) {
          return
        }
      }

      ThreadSafeIO.shared.emitNDJSON(RecordEventPayload.spaceChanged())
    }

    deviceDisconnectObserver = NotificationCenter.default.addObserver(
      forName: AVCaptureDevice.wasDisconnectedNotification,
      object: nil,
      queue: nil
    ) { [weak self] notification in
      guard let self else { return }
      let active = self.stateLock.withLock { self.isRunning && !self.isFinishing && self.hasMicAudioActive }
      guard active else { return }
      let deviceName = (notification.object as? AVCaptureDevice)?.localizedName ?? "Audio device"
      self.audioMixer?.resetConverter(for: .microphone)
      ThreadSafeIO.shared.emitNDJSON(
        RecordEventPayload.audioWarning(
          code: "device-disconnected",
          message: "\(deviceName) disconnected; video continues uninterrupted."
        )
      )
    }
  }

  private func removeWorkspaceObservers() {
    if let obs = spaceObserver {
      NSWorkspace.shared.notificationCenter.removeObserver(obs)
      spaceObserver = nil
    }
    if let obs = deviceDisconnectObserver {
      NotificationCenter.default.removeObserver(obs)
      deviceDisconnectObserver = nil
    }
  }

  // MARK: - Stdin NDJSON Command Loop

  private func startStdinCommandLoop() {
    let stdinQueue = DispatchQueue(label: "com.snap.helper.record.stdin", qos: .userInitiated)
    stdinQueue.async { [weak self] in
      let decoder = JSONDecoder()
      var buffer = Data()
      var readChunk = [UInt8](repeating: 0, count: 4096)

      while true {
        let bytesRead = Darwin.read(STDIN_FILENO, &readChunk, readChunk.count)
        if bytesRead <= 0 {
          if bytesRead < 0 && errno == EINTR {
            continue
          }
          // EOF or broken pipe -> parent died
          self?.orphanGuard?.notifyStdinEOF()
          return
        }

        buffer.append(contentsOf: readChunk[0..<bytesRead])

        while let newlineIdx = buffer.firstIndex(of: 0x0A) {
          let lineData = Data(buffer[..<newlineIdx])
          buffer.removeSubrange(...newlineIdx)
          guard !lineData.isEmpty else { continue }
          do {
            let cmd = try decoder.decode(RecordHelperCommand.self, from: lineData)
            self?.handleCommand(cmd)
          } catch {
            ThreadSafeIO.shared.writeStderr("Ignored invalid stdin command: \(error.localizedDescription)")
          }
        }
      }
    }
  }

  private func handleCommand(_ cmd: RecordHelperCommand) {
    switch cmd {
    case .pause:
      handlePause()
    case .resume:
      handleResume()
    case let .setMicMuted(muted):
      handleSetMicMuted(muted)
    case let .setSysAudioMuted(muted):
      stateLock.withLock { timeline.setSysMuted(muted) }
      audioMixer?.setSystemMuted(muted)
    case let .updateExclusions(windowIds):
      let shouldApplyNow: Bool = stateLock.withLock {
        _ = timeline.updateExclusions(windowIds)
        return isRunning && !isFinishing
      }
      if shouldApplyNow {
        Task {
          await self.applyLatestExclusionsIfNeeded()
        }
      }
    case .markHighlight:
      telemetryRecorder?.recordHighlightMark()
    case .stop:
      Task {
        await self.finalizeRecording(aborted: false, emitStoppedEvent: true)
      }
    case .abort:
      Task {
        await self.finalizeRecording(aborted: true, emitStoppedEvent: true)
      }
    }
  }

  private func handleSetMicMuted(_ muted: Bool) {
    let shouldResumeHardware: Bool = stateLock.withLock {
      timeline.setMicMuted(
        muted,
        isRunning: isRunning,
        isFinishing: isFinishing,
        hasMicAudioActive: hasMicAudioActive
      )
    }
    audioMixer?.setMicMuted(muted)
    if shouldResumeHardware {
      enqueueMicrophoneHardwareUpdate(suspend: false)
    }
  }

  private func handlePause() {
    // Run on mediaQueue so trailing static frame append never races with handleVideoSampleBuffer
    let result: (didPause: Bool, elapsedMs: Int, suspendMicHardware: Bool) = mediaQueue.sync {
      let nowHost = CFAbsoluteTimeGetCurrent()
      return stateLock.withLock {
        guard isRunning, !timeline.isPaused, !isFinishing else {
          return (false, 0, false)
        }
        appendTrailingStaticFrameOnMediaQueueLocked(nowHost: nowHost)
        let transition = timeline.beginPause(nowHost: nowHost, hasMicAudioActive: hasMicAudioActive)
        return (true, transition.elapsedMs, transition.suspendMicHardware)
      }
    }

    guard result.didPause else { return }

    audioMixer?.setPaused(true)
    if result.suspendMicHardware {
      enqueueMicrophoneHardwareUpdate(suspend: true)
    }
    ThreadSafeIO.shared.emitNDJSON(RecordEventPayload.paused(elapsedMs: result.elapsedMs))
  }

  private func handleResume() {
    let nowHost = CFAbsoluteTimeGetCurrent()
    let result: (didResume: Bool, elapsedMs: Int, resumeMicHardware: Bool) = stateLock.withLock {
      guard isRunning, timeline.isPaused, !isFinishing else {
        return (false, 0, false)
      }
      let transition = timeline.endPause(nowHost: nowHost, hasMicAudioActive: hasMicAudioActive)
      return (true, transition.elapsedMs, transition.resumeMicHardware)
    }

    guard result.didResume else { return }

    audioMixer?.setPaused(false)
    if result.resumeMicHardware {
      enqueueMicrophoneHardwareUpdate(suspend: false)
    }
    ThreadSafeIO.shared.emitNDJSON(RecordEventPayload.resumed(elapsedMs: result.elapsedMs))
  }

  private func enqueueMicrophoneHardwareUpdate(suspend: Bool) {
    Task {
      await self.streamControl.run { [weak self] in
        guard let self else { return }
        let (scStream, cfg, legacyMic, stillActive): (SCStream?, SCStreamConfiguration?, AVCaptureSession?, Bool) = self.stateLock.withLock {
          (self.stream, self.streamConfig, self.legacyMicSession, self.isRunning && !self.isFinishing)
        }
        guard stillActive else { return }
        if #available(macOS 15.0, *), let scStream, let cfg {
          cfg.captureMicrophone = !suspend
          try? await scStream.updateConfiguration(cfg)
        } else if let legacyMic {
          if suspend {
            legacyMic.stopRunning()
          } else {
            legacyMic.startRunning()
          }
        }
      }
    }
  }

  private func applyLatestExclusionsIfNeeded() async {
    await streamControl.run { [weak self] in
      guard let self else { return }
      while true {
        let snapshot: (displayId: CGDirectDisplayID?, active: Bool, scStream: SCStream?, ids: Set<UInt32>, version: UInt64) = self.stateLock.withLock {
          let ex = self.timeline.snapshotExclusions()
          return (
            self.targetDisplayId,
            self.isRunning && !self.isFinishing,
            self.stream,
            ex.ids,
            ex.version
          )
        }

        guard snapshot.active, let displayId = snapshot.displayId, let scStream = snapshot.scStream else {
          return
        }

        do {
          let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
          guard let display = content.displays.first(where: { $0.displayID == displayId }) else { return }
          let excluded = content.windows.filter { snapshot.ids.contains($0.windowID) }
          let newFilter = SCContentFilter(display: display, excludingWindows: excluded)
          try await scStream.updateContentFilter(newFilter)
        } catch {
          ThreadSafeIO.shared.writeStderr("update-exclusions failed: \(error.localizedDescription)")
          return
        }

        let hasNewer = self.stateLock.withLock {
          self.timeline.markExclusionsApplied(version: snapshot.version)
        }
        if !hasNewer {
          return
        }
      }
    }
  }

  // MARK: - Finalize & Anti-Zombie Emergency Flush

  private func handleOrphanExit(reason: String) {
    ThreadSafeIO.shared.writeStderr("OrphanGuard triggered (\(reason)); flushing fMP4 and exiting within 200ms.")
    // Hard 190ms safety fuse so helper ALWAYS terminates <= 200ms after parent death
    let fuseQueue = DispatchQueue(label: "com.snap.helper.orphan-fuse", qos: .userInteractive)
    fuseQueue.asyncAfter(deadline: .now() + .milliseconds(190)) {
      Darwin._exit(0)
    }
    Task {
      await self.finalizeRecording(aborted: false, emitStoppedEvent: false)
      Darwin._exit(0)
    }
  }

  private func runBarrier(on queue: DispatchQueue, _ work: @escaping @Sendable () -> Void) async {
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      queue.async {
        work()
        continuation.resume()
      }
    }
  }

  private func finalizeRecording(aborted: Bool, emitStoppedEvent: Bool) async {
    let nowHost = CFAbsoluteTimeGetCurrent()
    let snapshot: (
      alreadyFinishing: Bool,
      wasPaused: Bool,
      finalElapsedMs: Int,
      outSize: EvenSize,
      sysActive: Bool,
      micActive: Bool
    ) = stateLock.withLock {
      if isFinishing {
        return (true, false, 0, lockedOutputSize, hasSystemAudioActive, hasMicAudioActive)
      }
      isFinishing = true
      isRunning = false
      return (
        false,
        timeline.isPaused,
        Int((timeline.currentElapsedSeconds(nowHost: nowHost) * 1000.0).rounded()),
        lockedOutputSize,
        hasSystemAudioActive,
        hasMicAudioActive
      )
    }
    if snapshot.alreadyFinishing {
      return
    }
    let finalElapsedMs = snapshot.finalElapsedMs
    let outSize = snapshot.outSize
    let sysActive = snapshot.sysActive
    let micActive = snapshot.micActive

    orphanGuard?.stop()
    stopTimers()
    removeWorkspaceObservers()

    if let legacyMic = legacyMicSession {
      legacyMic.stopRunning()
      legacyMicSession = nil
    }

    if let scStream = stream {
      try? await scStream.stopCapture()
      stateLock.withLock { self.stream = nil }
    }

    // Drain any in-flight video callbacks on mediaQueue, pad trailing frame, and mark videoInput finished
    // strictly on mediaQueue (zero concurrent access with handleVideoSampleBuffer / heartbeatTimer).
    await runBarrier(on: mediaQueue) { [weak self] in
      guard let self else { return }
      self.stateLock.lock()
      defer { self.stateLock.unlock() }
      if !aborted && !snapshot.wasPaused {
        self.appendTrailingStaticFrameOnMediaQueueLocked(nowHost: CFAbsoluteTimeGetCurrent())
      }
      if !aborted && self.writerSessionStarted {
        self.videoInput?.markAsFinished()
      }
    }

    // Drain any in-flight audio callbacks on audioQueue, flush final mixed tail audio, and mark audioInput
    // finished strictly on audioQueue (zero concurrent access with drainAudioToWriter).
    await runBarrier(on: audioQueue) { [weak self] in
      guard let self else { return }
      let audioState: (started: Bool, writerStatus: AVAssetWriter.Status?, aInput: AVAssetWriterInput?, mixer: AudioMixer?) = self.stateLock.withLock {
        (self.writerSessionStarted, self.writer?.status, self.audioInput, self.audioMixer)
      }
      guard !aborted, audioState.started else { return }
      if audioState.writerStatus == .writing, let aInput = audioState.aInput, let mixer = audioState.mixer {
        let tailSamples = mixer.drainMixedSampleBuffers(upToElapsedSeconds: Double(finalElapsedMs) / 1000.0)
        for sample in tailSamples where aInput.isReadyForMoreMediaData {
          _ = aInput.append(sample)
        }
      }
      audioState.aInput?.markAsFinished()
    }

    let (writerRef, sessionStarted) = stateLock.withLock { (self.writer, self.writerSessionStarted) }
    if let writerRef {
      if aborted || !sessionStarted {
        writerRef.cancelWriting()
      } else {
        await writerRef.finishWriting()
      }
    }
    segmentSink?.close()
    segmentSink = nil

    telemetryRecorder?.stop(deleteFile: aborted)
    telemetryRecorder = nil

    if aborted {
      try? FileManager.default.removeItem(atPath: config.outputPath)
      try? FileManager.default.removeItem(atPath: config.posterPath)
      if emitStoppedEvent {
        ThreadSafeIO.shared.emitNDJSON(
          RecordEventPayload.stopped(
            sessionId: config.sessionId,
            outputPath: config.outputPath,
            posterPath: config.posterPath,
            durationMs: 0,
            width: outSize.width,
            height: outSize.height,
            fps: config.fps,
            codec: "h264",
            sizeBytes: 0,
            hasSystemAudio: sysActive,
            hasMicAudio: micActive,
            aborted: true
          )
        )
      }
      cleanupAndExit(exitCode: 0)
      return
    }

    // Generate poster JPEG & measure actual written output metadata
    var actualDurationMs = finalElapsedMs
    var actualSizeBytes: Int64 = 0
    if FileManager.default.fileExists(atPath: config.outputPath) {
      if let attrs = try? FileManager.default.attributesOfItem(atPath: config.outputPath),
         let num = attrs[.size] as? NSNumber
      {
        actualSizeBytes = num.int64Value
      }
      if !config.posterPath.isEmpty {
        try? await ExtractFrameCommand.generatePosterJPEG(
          videoPath: config.outputPath,
          posterPath: config.posterPath
        )
      }
      if let summary = try? await TranscodeCommand.inspectMp4Summary(
        outputURL: URL(fileURLWithPath: config.outputPath),
        posterPath: config.posterPath,
        format: .mp4Original
      ), summary.durationMs > 0 {
        actualDurationMs = summary.durationMs
      }
    }

    let finalTelemetryPath: String? = {
      guard let p = config.telemetryPath, !p.isEmpty, FileManager.default.fileExists(atPath: p) else {
        return nil
      }
      return p
    }()

    if emitStoppedEvent {
      ThreadSafeIO.shared.emitNDJSON(
        RecordEventPayload.stopped(
          sessionId: config.sessionId,
          outputPath: config.outputPath,
          posterPath: config.posterPath,
          telemetryPath: finalTelemetryPath,
          durationMs: actualDurationMs,
          width: outSize.width,
          height: outSize.height,
          fps: config.fps,
          codec: "h264",
          sizeBytes: actualSizeBytes,
          hasSystemAudio: sysActive,
          hasMicAudio: micActive,
          aborted: false
        )
      )
    }

    cleanupAndExit(exitCode: 0)
  }

  private func cleanupAndExit(exitCode: Int32) {
    orphanGuard?.stop()
    stopTimers()
    removeWorkspaceObservers()
    completionHandler?()
    exit(exitCode)
  }
}
