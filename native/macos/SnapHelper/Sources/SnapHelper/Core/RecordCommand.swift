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

/// Manages a live ScreenCaptureKit + VideoToolbox 8-bit H.264 BT.709 fMP4 recording session
/// controlled via stdin/stdout NDJSON with anti-zombie OrphanGuard, pause/resume PTS alignment,
/// last-frame static padding, 10Hz metering, audio mixing, window exclusion updates, and Space alerts.
public final class RecordingSessionController: NSObject, SCStreamDelegate, SCStreamOutput, AVCaptureAudioDataOutputSampleBufferDelegate, @unchecked Sendable {
  private let config: RecordHelperConfig
  private let stateLock = NSLock()
  private let mediaQueue = DispatchQueue(label: "com.snap.helper.record.media", qos: .userInteractive)
  private let audioQueue = DispatchQueue(label: "com.snap.helper.record.audio", qos: .userInteractive)
  private let timerQueue = DispatchQueue(label: "com.snap.helper.record.timers", qos: .utility)

  private var stream: SCStream?
  private var streamConfig: SCStreamConfiguration?
  private var targetDisplayId: CGDirectDisplayID?
  private var lockedOutputSize = EvenSize(width: 1280, height: 720)
  private var currentExcludeWindowIds: Set<UInt32>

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
  private var isMicMuted = false
  private var isSysMuted = false

  // Timeline & Pause PTS tracking
  private var isRunning = false
  private var isPaused = false
  private var isFinishing = false
  private var firstFramePTS: CMTime?
  private var pausedDurationOffset: CMTime = .zero
  private var pauseStartedHostTime: CFAbsoluteTime?
  private var firstFrameHostTime: CFAbsoluteTime?
  private var accumulatedPausedSeconds: Double = 0.0
  private var lastWrittenVideoPTS: CMTime = .zero
  private var lastVideoFrameHostTime: CFAbsoluteTime = 0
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
    self.currentExcludeWindowIds = Set(config.excludeWindowIds)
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

    let filter: SCContentFilter
    let scConfig = SCStreamConfiguration()
    let outputSize: EvenSize

    switch config.target {
    case let .region(displayId, localRect, scaleFactor):
      guard let display = findDisplay(id: displayId, in: content.displays) else {
        throw RecordCommandError.displayNotFound(displayId)
      }
      targetDisplayId = display.displayID
      let excluded = content.windows.filter { currentExcludeWindowIds.contains($0.windowID) }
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
      targetDisplayId = display.displayID
      let excluded = content.windows.filter { currentExcludeWindowIds.contains($0.windowID) }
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
      filter = SCContentFilter(desktopIndependentWindow: scWindow)
      outputSize = EncodingMath.evenPhysicalSize(
        logicalWidth: Double(scWindow.frame.width),
        logicalHeight: Double(scWindow.frame.height),
        scaleFactor: scaleFactor,
        maxWidth: config.maxWidth,
        maxHeight: config.maxHeight
      )
      // Lock initial even canvas and aspectFit on window resize so VideoToolbox never crashes
      scConfig.scalesToFit = true
    }

    lockedOutputSize = outputSize

    // Video encoding invariants: sRGB + even dimensions + target fps
    scConfig.width = outputSize.width
    scConfig.height = outputSize.height
    scConfig.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(config.fps))
    scConfig.pixelFormat = kCVPixelFormatType_32BGRA
    scConfig.colorSpaceName = CGColorSpace.sRGB
    scConfig.showsCursor = true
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

    self.hasSystemAudioActive = wantSystemAudio
    self.hasMicAudioActive = wantMicAudio
    self.streamConfig = scConfig

    // Prepare AVAssetWriter (.mp4 + 2s fMP4 fragments + 8-bit H.264 High BT.709 + 1s GOP + AAC-LC)
    try setupAssetWriter(
      outputSize: outputSize,
      includeAudio: wantSystemAudio || wantMicAudio
    )

    if wantSystemAudio || wantMicAudio {
      self.audioMixer = AudioMixer(
        enableSystem: wantSystemAudio,
        enableMic: wantMicAudio,
        onWarning: { code, message in
          ThreadSafeIO.shared.emitNDJSON(
            RecordEventPayload.audioWarning(code: code, message: message)
          )
        }
      )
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

    self.stream = scStream
    try await scStream.startCapture()

    if let legacyMic = legacyMicSession {
      legacyMic.startRunning()
    }

    stateLock.withLock {
      isRunning = true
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
    guard isRunning, !isPaused, !isFinishing,
          let writer = self.writer,
          let vInput = self.videoInput,
          let adaptor = self.pixelBufferAdaptor,
          writer.status == .writing
    else {
      stateLock.unlock()
      return
    }

    if firstFramePTS == nil {
      firstFramePTS = rawPTS
      firstFrameHostTime = nowHost
      writer.startSession(atSourceTime: .zero)
      writerSessionStarted = true
    }

    guard let basePTS = firstFramePTS else {
      stateLock.unlock()
      return
    }

    let adjustedPTS = CMTimeSubtract(CMTimeSubtract(rawPTS, basePTS), pausedDurationOffset)
    guard adjustedPTS.isValid, CMTimeGetSeconds(adjustedPTS) >= 0 else {
      stateLock.unlock()
      return
    }

    // Guarantee strictly monotonic PTS
    let minNextPTS = writerSessionStarted && lastWrittenVideoPTS > .zero
      ? CMTimeAdd(lastWrittenVideoPTS, CMTime(value: 1, timescale: 600))
      : .zero
    let finalPTS = adjustedPTS < minNextPTS ? minNextPTS : adjustedPTS

    let copied = copyPixelBuffer(pixelBuffer)
    if let copied {
      cachedLastPixelBuffer = copied
    }

    let canAppend = vInput.isReadyForMoreMediaData
    if canAppend {
      if adaptor.append(pixelBuffer, withPresentationTime: finalPTS) {
        lastWrittenVideoPTS = finalPTS
        lastVideoFrameHostTime = nowHost
      }
    }
    stateLock.unlock()
  }

  /// Appends the cached last frame at `stopPTS` before pausing or stopping so static desktop
  /// scenes preserve exact visual duration without premature freeze truncation.
  private func appendTrailingStaticFrameLocked() {
    guard writerSessionStarted,
          let writer = self.writer,
          let vInput = self.videoInput,
          let adaptor = self.pixelBufferAdaptor,
          let cached = self.cachedLastPixelBuffer,
          writer.status == .writing,
          vInput.isReadyForMoreMediaData
    else {
      return
    }
    let elapsed = currentElapsedSecondsLocked()
    let targetPTS = CMTime(seconds: elapsed, preferredTimescale: 600)
    if CMTimeCompare(targetPTS, lastWrittenVideoPTS) > 0 {
      if adaptor.append(cached, withPresentationTime: targetPTS) {
        lastWrittenVideoPTS = targetPTS
        lastVideoFrameHostTime = CFAbsoluteTimeGetCurrent()
      }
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

    // 1fps Static Screen Heartbeat
    let heartbeat = DispatchSource.makeTimerSource(queue: mediaQueue)
    heartbeat.schedule(deadline: .now() + .seconds(1), repeating: .seconds(1))
    heartbeat.setEventHandler { [weak self] in
      self?.emitStaticHeartbeatIfNeeded()
    }
    heartbeat.resume()
    self.heartbeatTimer = heartbeat

    // 20ms Audio Mixer Drain Timer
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
    stateLock.lock()
    let active = isRunning && !isPaused && !isFinishing
    let elapsedMs = Int((currentElapsedSecondsLocked() * 1000.0).rounded())
    stateLock.unlock()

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

  private func emitStaticHeartbeatIfNeeded() {
    stateLock.lock()
    defer { stateLock.unlock() }
    guard isRunning, !isPaused, !isFinishing, writerSessionStarted else { return }
    let now = CFAbsoluteTimeGetCurrent()
    if now - lastVideoFrameHostTime >= 0.95 {
      appendTrailingStaticFrameLocked()
    }
  }

  private func drainAudioToWriter() {
    stateLock.lock()
    let active = isRunning && !isPaused && !isFinishing && writerSessionStarted
    let elapsed = currentElapsedSecondsLocked()
    let aInput = self.audioInput
    let writerStatus = self.writer?.status
    stateLock.unlock()

    guard active, writerStatus == .writing, let aInput, let mixer = audioMixer else { return }

    let samples = mixer.drainMixedSampleBuffers(upToElapsedSeconds: elapsed)
    for sample in samples {
      if aInput.isReadyForMoreMediaData {
        _ = aInput.append(sample)
      }
    }
  }

  private func checkWindowLiveness(windowId: UInt32) {
    stateLock.lock()
    let active = isRunning && !isFinishing
    stateLock.unlock()
    guard active else { return }

    let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(windowId)) as? [[String: Any]]
    let stillExists = (list?.isEmpty == false)
    if !stillExists {
      ThreadSafeIO.shared.emitNDJSON(RecordEventPayload.targetClosed(windowId: windowId))
      Task {
        await self.finalizeRecording(aborted: false, emitStoppedEvent: true)
      }
    }
  }

  private func currentElapsedSecondsLocked() -> Double {
    guard let startHost = firstFrameHostTime else { return 0.0 }
    let reference = pauseStartedHostTime ?? CFAbsoluteTimeGetCurrent()
    return max(0.0, reference - startHost - accumulatedPausedSeconds)
  }

  // MARK: - Workspace & Device Observers

  private func installWorkspaceObservers() {
    spaceObserver = NSWorkspace.shared.notificationCenter.addObserver(
      forName: NSWorkspace.activeSpaceDidChangeNotification,
      object: nil,
      queue: nil
    ) { [weak self] _ in
      guard let self else { return }
      self.stateLock.lock()
      let active = self.isRunning && !self.isFinishing
      self.stateLock.unlock()
      if active {
        ThreadSafeIO.shared.emitNDJSON(RecordEventPayload.spaceChanged())
      }
    }

    deviceDisconnectObserver = NotificationCenter.default.addObserver(
      forName: AVCaptureDevice.wasDisconnectedNotification,
      object: nil,
      queue: nil
    ) { [weak self] notification in
      guard let self else { return }
      self.stateLock.lock()
      let active = self.isRunning && !self.isFinishing && self.hasMicAudioActive
      self.stateLock.unlock()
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
      stateLock.lock()
      isMicMuted = muted
      stateLock.unlock()
      audioMixer?.setMicMuted(muted)
    case let .setSysAudioMuted(muted):
      stateLock.lock()
      isSysMuted = muted
      stateLock.unlock()
      audioMixer?.setSystemMuted(muted)
    case let .updateExclusions(windowIds):
      Task {
        await self.handleUpdateExclusions(windowIds)
      }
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

  private func handlePause() {
    var elapsedMs = 0
    var shouldSuspendMic = false

    stateLock.lock()
    guard isRunning, !isPaused, !isFinishing else {
      stateLock.unlock()
      return
    }
    // Pad trailing static frame right up to pause boundary
    appendTrailingStaticFrameLocked()
    isPaused = true
    pauseStartedHostTime = CFAbsoluteTimeGetCurrent()
    elapsedMs = Int((currentElapsedSecondsLocked() * 1000.0).rounded())
    shouldSuspendMic = hasMicAudioActive
    stateLock.unlock()

    audioMixer?.setPaused(true)
    if shouldSuspendMic {
      suspendMicrophoneHardware(suspend: true)
    }
    ThreadSafeIO.shared.emitNDJSON(RecordEventPayload.paused(elapsedMs: elapsedMs))
  }

  private func handleResume() {
    var elapsedMs = 0
    var shouldResumeMic = false

    stateLock.lock()
    guard isRunning, isPaused, !isFinishing else {
      stateLock.unlock()
      return
    }
    if let pauseStart = pauseStartedHostTime {
      let delta = max(0.0, CFAbsoluteTimeGetCurrent() - pauseStart)
      accumulatedPausedSeconds += delta
      pausedDurationOffset = CMTimeAdd(
        pausedDurationOffset,
        CMTime(seconds: delta, preferredTimescale: 600)
      )
      pauseStartedHostTime = nil
    }
    isPaused = false
    elapsedMs = Int((currentElapsedSecondsLocked() * 1000.0).rounded())
    shouldResumeMic = hasMicAudioActive && !isMicMuted
    stateLock.unlock()

    audioMixer?.setPaused(false)
    if shouldResumeMic {
      suspendMicrophoneHardware(suspend: false)
    }
    ThreadSafeIO.shared.emitNDJSON(RecordEventPayload.resumed(elapsedMs: elapsedMs))
  }

  private func suspendMicrophoneHardware(suspend: Bool) {
    if #available(macOS 15.0, *), let scStream = self.stream, let cfg = self.streamConfig {
      cfg.captureMicrophone = !suspend
      Task {
        try? await scStream.updateConfiguration(cfg)
      }
    } else if let legacyMic = self.legacyMicSession {
      if suspend {
        legacyMic.stopRunning()
      } else {
        legacyMic.startRunning()
      }
    }
  }

  private func handleUpdateExclusions(_ windowIds: [UInt32]) async {
    let (displayId, active, excludeSet): (CGDirectDisplayID?, Bool, Set<UInt32>) = stateLock.withLock {
      currentExcludeWindowIds = Set(windowIds)
      return (targetDisplayId, isRunning && !isFinishing, currentExcludeWindowIds)
    }

    guard active, let displayId, let scStream = self.stream else { return }

    do {
      let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
      guard let display = content.displays.first(where: { $0.displayID == displayId }) else { return }
      let excluded = content.windows.filter { excludeSet.contains($0.windowID) }
      let newFilter = SCContentFilter(display: display, excludingWindows: excluded)
      try await scStream.updateContentFilter(newFilter)
    } catch {
      ThreadSafeIO.shared.writeStderr("update-exclusions failed: \(error.localizedDescription)")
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

  private func finalizeRecording(aborted: Bool, emitStoppedEvent: Bool) async {
    let snapshot: (alreadyFinishing: Bool, finalElapsedMs: Int, outSize: EvenSize, sysActive: Bool, micActive: Bool) = stateLock.withLock {
      if isFinishing {
        return (true, 0, lockedOutputSize, hasSystemAudioActive, hasMicAudioActive)
      }
      isFinishing = true
      isRunning = false
      if !aborted && !isPaused {
        appendTrailingStaticFrameLocked()
      }
      return (
        false,
        Int((currentElapsedSecondsLocked() * 1000.0).rounded()),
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
      self.stream = nil
    }

    // Drain any final buffered audio up to finalElapsedMs
    if !aborted, let aInput = audioInput, let mixer = audioMixer, writerSessionStarted, writer?.status == .writing {
      let tailSamples = mixer.drainMixedSampleBuffers(upToElapsedSeconds: Double(finalElapsedMs) / 1000.0)
      for sample in tailSamples where aInput.isReadyForMoreMediaData {
        _ = aInput.append(sample)
      }
    }

    if let writer = self.writer {
      if aborted || !writerSessionStarted {
        writer.cancelWriting()
      } else {
        videoInput?.markAsFinished()
        audioInput?.markAsFinished()
        await writer.finishWriting()
      }
    }
    segmentSink?.close()
    segmentSink = nil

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

    if emitStoppedEvent {
      ThreadSafeIO.shared.emitNDJSON(
        RecordEventPayload.stopped(
          sessionId: config.sessionId,
          outputPath: config.outputPath,
          posterPath: config.posterPath,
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
