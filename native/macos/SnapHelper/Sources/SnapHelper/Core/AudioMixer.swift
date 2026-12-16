import AVFoundation
import CoreMedia
import Foundation

public enum AudioSourceKind: Sendable {
  case system
  case microphone
}

/// Resamples arbitrary system audio & microphone `CMSampleBuffer` streams to unified
/// 48kHz Stereo Float32 interleaved PCM via `AVAudioConverter`, computes 10Hz-ready RMS
/// levels, supports instant hot-mute, mixes with C1 soft-clipping, gap-fills silence on
/// device dropout/reconfiguration, and outputs monotonic `CMSampleBuffer`s to `AVAssetWriter`.
public final class AudioMixer: @unchecked Sendable {
  public static let sampleRate: Double = 48_000.0
  public static let channelCount: Int = 2
  public static let chunkFrames: Int = 960 // 20ms @ 48kHz

  private let lock = NSLock()
  private let canonicalFormat: AVAudioFormat
  private var canonicalFormatDesc: CMAudioFormatDescription?

  private var systemConverter: AVAudioConverter?
  private var systemInputFormat: AVAudioFormat?
  private var micConverter: AVAudioConverter?
  private var micInputFormat: AVAudioFormat?

  private var systemRing: [Float] = []
  private var micRing: [Float] = []
  private let maxRingFloats = 48_000 * 2 // 1.0s cap prevents unbounded latency drift

  private let enableSystem: Bool
  private let enableMic: Bool
  private var systemMuted: Bool = false
  private var micMuted: Bool = false
  private var paused: Bool = false

  private var latestSystemRms: Double = 0.0
  private var latestMicRms: Double = 0.0
  private var lastSystemPacketTime: Double = 0
  private var lastMicPacketTime: Double = 0

  private static func monotonicNow() -> Double {
    CMTimeGetSeconds(CMClockGetTime(CMClockGetHostTimeClock()))
  }

  private var totalEmittedFrames: Int64 = 0
  private let onWarning: @Sendable (String, String) -> Void

  public init(
    enableSystem: Bool,
    enableMic: Bool,
    onWarning: @escaping @Sendable (String, String) -> Void
  ) {
    self.enableSystem = enableSystem
    self.enableMic = enableMic
    self.onWarning = onWarning

    guard let fmt = AVAudioFormat(
      commonFormat: .pcmFormatFloat32,
      sampleRate: Self.sampleRate,
      channels: AVAudioChannelCount(Self.channelCount),
      interleaved: true
    ) else {
      fatalError("Failed to create canonical 48kHz stereo Float32 AVAudioFormat")
    }
    self.canonicalFormat = fmt

    var asbd = fmt.streamDescription.pointee
    var desc: CMAudioFormatDescription?
    CMAudioFormatDescriptionCreate(
      allocator: kCFAllocatorDefault,
      asbd: &asbd,
      layoutSize: 0,
      layout: nil,
      magicCookieSize: 0,
      magicCookie: nil,
      extensions: nil,
      formatDescriptionOut: &desc
    )
    self.canonicalFormatDesc = desc
  }

  public func setMicMuted(_ muted: Bool) {
    lock.lock()
    micMuted = muted
    if muted {
      micRing.removeAll(keepingCapacity: true)
      latestMicRms = 0.0
    }
    lock.unlock()
  }

  public func setSystemMuted(_ muted: Bool) {
    lock.lock()
    systemMuted = muted
    if muted {
      systemRing.removeAll(keepingCapacity: true)
      latestSystemRms = 0.0
    }
    lock.unlock()
  }

  public func setPaused(_ isPaused: Bool) {
    lock.lock()
    paused = isPaused
    if isPaused {
      systemRing.removeAll(keepingCapacity: true)
      micRing.removeAll(keepingCapacity: true)
      latestSystemRms = 0.0
      latestMicRms = 0.0
    }
    lock.unlock()
  }

  public func currentLevels() -> (micRms: Double, sysRms: Double) {
    lock.lock()
    defer { lock.unlock() }
    let now = Self.monotonicNow()
    let mic = (micMuted || paused || now - lastMicPacketTime > 0.25) ? 0.0 : latestMicRms
    let sys = (systemMuted || paused || now - lastSystemPacketTime > 0.25) ? 0.0 : latestSystemRms
    return (mic, sys)
  }

  public func resetConverter(for source: AudioSourceKind) {
    lock.lock()
    switch source {
    case .system:
      systemConverter = nil
      systemInputFormat = nil
      systemRing.removeAll(keepingCapacity: true)
      latestSystemRms = 0.0
    case .microphone:
      micConverter = nil
      micInputFormat = nil
      micRing.removeAll(keepingCapacity: true)
      latestMicRms = 0.0
    }
    lock.unlock()
  }

  /// Ingests an incoming SCK or AVCapture audio `CMSampleBuffer`, resamples via `AVAudioConverter`
  /// to 48kHz Stereo Float32 interleaved PCM, updates RMS, and appends to its ring buffer.
  public func ingest(sampleBuffer: CMSampleBuffer, source: AudioSourceKind) {
    guard CMSampleBufferDataIsReady(sampleBuffer),
          let formatDesc = CMSampleBufferGetFormatDescription(sampleBuffer)
    else {
      return
    }
    let frameCount = CMSampleBufferGetNumSamples(sampleBuffer)
    guard frameCount > 0 else { return }

    lock.lock()
    let isPaused = paused
    let isMuted = (source == .system) ? systemMuted : micMuted
    let isEnabled = (source == .system) ? enableSystem : enableMic
    lock.unlock()

    guard isEnabled, !isPaused else { return }
    if isMuted {
      lock.lock()
      if source == .system { latestSystemRms = 0.0 } else { latestMicRms = 0.0 }
      lock.unlock()
      return
    }

    let sourceFormat = AVAudioFormat(cmAudioFormatDescription: formatDesc)
    guard sourceFormat.sampleRate > 0, sourceFormat.channelCount > 0 else { return }
    guard let inputPCM = AVAudioPCMBuffer(
      pcmFormat: sourceFormat,
      frameCapacity: AVAudioFrameCount(frameCount)
    ) else {
      return
    }
    inputPCM.frameLength = AVAudioFrameCount(frameCount)

    let copyStatus = CMSampleBufferCopyPCMDataIntoAudioBufferList(
      sampleBuffer,
      at: 0,
      frameCount: Int32(frameCount),
      into: inputPCM.mutableAudioBufferList
    )
    guard copyStatus == noErr else { return }

    let converted = convertToCanonical(inputPCM: inputPCM, sourceFormat: sourceFormat, source: source)
    guard !converted.isEmpty else { return }

    let rms = computeRms(converted)
    let now = Self.monotonicNow()

    lock.lock()
    defer { lock.unlock() }
    let stillActive = !paused && !((source == .system) ? systemMuted : micMuted)
    guard stillActive else { return }
    switch source {
    case .system:
      latestSystemRms = rms
      lastSystemPacketTime = now
      systemRing.append(contentsOf: converted)
      if systemRing.count > maxRingFloats {
        systemRing.removeFirst(systemRing.count - maxRingFloats)
      }
    case .microphone:
      latestMicRms = rms
      lastMicPacketTime = now
      micRing.append(contentsOf: converted)
      if micRing.count > maxRingFloats {
        micRing.removeFirst(micRing.count - maxRingFloats)
      }
    }
  }

  /// Drains mixed 20ms chunks up to `targetElapsedSeconds` so audio stays locked to video PTS,
  /// transparently gap-filling silence during momentary Bluetooth/device reconnects.
  public func drainMixedSampleBuffers(upToElapsedSeconds elapsedSeconds: Double) -> [CMSampleBuffer] {
    guard elapsedSeconds.isFinite, elapsedSeconds > 0 else { return [] }
    let targetFrames = Int64((elapsedSeconds * Self.sampleRate).rounded(.down))

    var buffers: [CMSampleBuffer] = []
    lock.lock()
    defer { lock.unlock() }

    guard !paused, let formatDesc = canonicalFormatDesc else { return [] }

    // Cap burst to avoid runaway catch-up if wall clock jumped
    let maxCatchupChunks = 8
    var chunksProduced = 0
    let chunkFloats = Self.chunkFrames * Self.channelCount

    while totalEmittedFrames + Int64(Self.chunkFrames) <= targetFrames && chunksProduced < maxCatchupChunks {
      var mixed = [Float](repeating: 0.0, count: chunkFloats)

      if enableSystem && !systemMuted && !systemRing.isEmpty {
        let take = min(chunkFloats, systemRing.count)
        for i in 0..<take {
          mixed[i] += systemRing[i]
        }
        systemRing.removeFirst(take)
      }

      if enableMic && !micMuted && !micRing.isEmpty {
        let take = min(chunkFloats, micRing.count)
        for i in 0..<take {
          mixed[i] += micRing[i]
        }
        micRing.removeFirst(take)
      }

      for i in 0..<chunkFloats {
        mixed[i] = softClip(mixed[i])
      }

      let pts = CMTime(value: totalEmittedFrames, timescale: CMTimeScale(Self.sampleRate))
      if let sample = makeSampleBuffer(from: mixed, frameCount: Self.chunkFrames, pts: pts, formatDesc: formatDesc) {
        buffers.append(sample)
      }
      totalEmittedFrames += Int64(Self.chunkFrames)
      chunksProduced += 1
    }

    // If audio drifted > 250ms behind video (e.g. writer backpressure), jump frame counter cleanly
    // and discard stale queued ring audio so resumed audio stays aligned with video PTS.
    if targetFrames - totalEmittedFrames > Int64(Self.sampleRate * 0.25) {
      totalEmittedFrames = targetFrames
      systemRing.removeAll(keepingCapacity: true)
      micRing.removeAll(keepingCapacity: true)
    }

    return buffers
  }

  private func convertToCanonical(
    inputPCM: AVAudioPCMBuffer,
    sourceFormat: AVAudioFormat,
    source: AudioSourceKind
  ) -> [Float] {
    let converter: AVAudioConverter?
    var formatChangedNotice: String?

    lock.lock()
    switch source {
    case .system:
      if systemInputFormat != sourceFormat || systemConverter == nil {
        if systemInputFormat != nil {
          formatChangedNotice = "System audio format changed to \(Int(sourceFormat.sampleRate))Hz/\(sourceFormat.channelCount)ch"
        }
        systemInputFormat = sourceFormat
        systemConverter = buildConverter(from: sourceFormat)
      }
      converter = systemConverter
    case .microphone:
      if micInputFormat != sourceFormat || micConverter == nil {
        if micInputFormat != nil {
          formatChangedNotice = "Microphone format changed to \(Int(sourceFormat.sampleRate))Hz/\(sourceFormat.channelCount)ch"
        }
        micInputFormat = sourceFormat
        micConverter = buildConverter(from: sourceFormat)
      }
      converter = micConverter
    }
    lock.unlock()

    if let notice = formatChangedNotice {
      onWarning("audio-format-changed", notice)
    }

    guard let converter else { return [] }

    let ratio = Self.sampleRate / max(1.0, sourceFormat.sampleRate)
    let outCapacity = AVAudioFrameCount(ceil(Double(inputPCM.frameLength) * ratio)) + 32
    guard let outPCM = AVAudioPCMBuffer(pcmFormat: canonicalFormat, frameCapacity: outCapacity) else {
      return []
    }

    var consumed = false
    var convertError: NSError?
    let status = converter.convert(to: outPCM, error: &convertError) { _, outStatus in
      if consumed {
        outStatus.pointee = .noDataNow
        return nil
      }
      consumed = true
      outStatus.pointee = .haveData
      return inputPCM
    }

    guard status != .error, convertError == nil, outPCM.frameLength > 0 else {
      return []
    }

    let totalFloats = Int(outPCM.frameLength) * Self.channelCount
    let bufList = UnsafeMutableAudioBufferListPointer(outPCM.mutableAudioBufferList)
    guard let firstBuf = bufList.first, let mData = firstBuf.mData else {
      return []
    }
    let floatPtr = mData.assumingMemoryBound(to: Float.self)
    return Array(UnsafeBufferPointer(start: floatPtr, count: totalFloats))
  }

  private func buildConverter(from sourceFormat: AVAudioFormat) -> AVAudioConverter? {
    guard let conv = AVAudioConverter(from: sourceFormat, to: canonicalFormat) else {
      return nil
    }
    // Dual-mono mapping so 1ch microphones play evenly in both L & R channels
    if sourceFormat.channelCount == 1 {
      conv.channelMap = [0, 0]
    }
    return conv
  }

  private func computeRms(_ samples: [Float]) -> Double {
    guard !samples.isEmpty else { return 0.0 }
    var sumSq = 0.0
    for s in samples {
      let d = Double(s)
      sumSq += d * d
    }
    let rms = sqrt(sumSq / Double(samples.count))
    return clampFinite01(rms)
  }

  /// C1-continuous soft-clipper: identity in `[-0.85, 0.85]`, smooth tanh knee approaching `+-1.0`.
  private func softClip(_ x: Float) -> Float {
    let ax = abs(x)
    if ax <= 0.85 { return x }
    let excess = Double(ax - 0.85) / 0.15
    let clipped = 0.85 + 0.15 * tanh(excess)
    return x < 0 ? Float(-clipped) : Float(clipped)
  }

  private func makeSampleBuffer(
    from samples: [Float],
    frameCount: Int,
    pts: CMTime,
    formatDesc: CMAudioFormatDescription
  ) -> CMSampleBuffer? {
    let byteCount = samples.count * MemoryLayout<Float>.size
    var blockBuffer: CMBlockBuffer?
    let allocStatus = CMBlockBufferCreateWithMemoryBlock(
      allocator: kCFAllocatorDefault,
      memoryBlock: nil,
      blockLength: byteCount,
      blockAllocator: kCFAllocatorDefault,
      customBlockSource: nil,
      offsetToData: 0,
      dataLength: byteCount,
      flags: 0,
      blockBufferOut: &blockBuffer
    )
    guard allocStatus == kCMBlockBufferNoErr, let blockBuffer else { return nil }

    let replaceStatus = samples.withUnsafeBytes { rawBuf -> OSStatus in
      guard let base = rawBuf.baseAddress else { return -1 }
      return CMBlockBufferReplaceDataBytes(
        with: base,
        blockBuffer: blockBuffer,
        offsetIntoDestination: 0,
        dataLength: byteCount
      )
    }
    guard replaceStatus == kCMBlockBufferNoErr else { return nil }

    var sampleBuffer: CMSampleBuffer?
    let createStatus = CMAudioSampleBufferCreateReadyWithPacketDescriptions(
      allocator: kCFAllocatorDefault,
      dataBuffer: blockBuffer,
      formatDescription: formatDesc,
      sampleCount: frameCount,
      presentationTimeStamp: pts,
      packetDescriptions: nil,
      sampleBufferOut: &sampleBuffer
    )
    guard createStatus == noErr else { return nil }
    return sampleBuffer
  }
}
