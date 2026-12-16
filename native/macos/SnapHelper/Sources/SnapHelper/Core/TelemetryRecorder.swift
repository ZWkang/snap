import AppKit
import CoreGraphics
import Foundation

public struct TelemetryNormalizedPoint: Equatable, Sendable {
  public let x: Double
  public let y: Double
  public let inside: Bool

  public init(x: Double, y: Double, inside: Bool) {
    self.x = x
    self.y = y
    self.inside = inside
  }
}

public enum TelemetryCoordinateMapper {
  /// Maps a Quartz global point (top-left origin, Y downward) into normalized 0..1 coordinates
  /// inside the target capture bounds (also Quartz global top-left origin).
  public static func normalize(
    quartzPoint: CGPoint,
    in captureRect: CGRect
  ) -> TelemetryNormalizedPoint {
    let w = max(1.0, Double(captureRect.width))
    let h = max(1.0, Double(captureRect.height))
    let nx = (Double(quartzPoint.x) - Double(captureRect.origin.x)) / w
    let ny = (Double(quartzPoint.y) - Double(captureRect.origin.y)) / h
    let inside = nx >= 0.0 && nx <= 1.0 && ny >= 0.0 && ny <= 1.0
    return TelemetryNormalizedPoint(
      x: min(max(nx, 0.0), 1.0),
      y: min(max(ny, 0.0), 1.0),
      inside: inside
    )
  }
}

/// Lightweight 60Hz cursor/click/mark telemetry recorder writing append-only NDJSON (`telemetry.jsonl`).
/// Requires ZERO extra macOS TCC permissions (no Accessibility or Input Monitoring).
public final class TelemetryRecorder: @unchecked Sendable {
  public struct RawPointerSample: Sendable {
    public let quartzLocation: CGPoint
    public let leftButtonDown: Bool
    public let rightButtonDown: Bool
    public let cursorShape: String

    public init(
      quartzLocation: CGPoint,
      leftButtonDown: Bool,
      rightButtonDown: Bool,
      cursorShape: String = "arrow"
    ) {
      self.quartzLocation = quartzLocation
      self.leftButtonDown = leftButtonDown
      self.rightButtonDown = rightButtonDown
      self.cursorShape = cursorShape
    }
  }

  private let outputPath: String
  private let elapsedMsProvider: @Sendable () -> Int?
  private let captureRectProvider: @Sendable () -> CGRect
  private let pointerSampler: @Sendable () -> RawPointerSample?

  private let queue = DispatchQueue(label: "com.snap.helper.telemetry", qos: .utility)
  private let shapeLock = NSLock()
  private var cachedCursorShape: String = "arrow"
  private var timer: DispatchSourceTimer?
  private var flushTimer: DispatchSourceTimer?
  private var shapeTimer: DispatchSourceTimer?

  private var fileHandle: FileHandle?
  private var pendingLines: [String] = []
  private var stopped = false

  private var prevLeftDown = false
  private var prevRightDown = false
  private var lastEmittedX: Double?
  private var lastEmittedY: Double?
  private var lastEmittedShape: String?
  private var lastEmittedInside: Bool?
  private var lastEmittedTMs: Int = -1000

  public init(
    outputPath: String,
    elapsedMsProvider: @escaping @Sendable () -> Int?,
    captureRectProvider: @escaping @Sendable () -> CGRect,
    pointerSampler: (@Sendable () -> RawPointerSample?)? = nil
  ) {
    self.outputPath = outputPath
    self.elapsedMsProvider = elapsedMsProvider
    self.captureRectProvider = captureRectProvider

    if let pointerSampler {
      self.pointerSampler = pointerSampler
    } else {
      // Weak-free static sampler reading thread-safe Quartz mouse state (zero TCC)
      self.pointerSampler = {
        guard let location = CGEvent(source: nil)?.location else { return nil }
        let leftDown = CGEventSource.buttonState(.combinedSessionState, button: .left)
        let rightDown = CGEventSource.buttonState(.combinedSessionState, button: .right)
        return RawPointerSample(
          quartzLocation: location,
          leftButtonDown: leftDown,
          rightButtonDown: rightDown,
          cursorShape: "arrow"
        )
      }
    }
  }

  public func start() {
    queue.async { [weak self] in
      guard let self, !self.stopped else { return }
      do {
        let url = URL(fileURLWithPath: self.outputPath)
        try ExtractFrameCommand.ensureParentDirectory(for: url)
        FileManager.default.createFile(atPath: url.path, contents: Data())
        self.fileHandle = try FileHandle(forWritingTo: url)
      } catch {
        ThreadSafeIO.shared.writeStderr("TelemetryRecorder open failed: \(error.localizedDescription)")
        return
      }

      // 60Hz pointer + button-edge sampling (~16.67ms)
      let sampleTimer = DispatchSource.makeTimerSource(queue: self.queue)
      sampleTimer.schedule(deadline: .now(), repeating: .microseconds(16_667), leeway: .milliseconds(2))
      sampleTimer.setEventHandler { [weak self] in
        self?.sampleTick()
      }
      sampleTimer.resume()
      self.timer = sampleTimer

      // 2s disk flush aligned with fMP4 segment interval for crash recovery
      let diskFlush = DispatchSource.makeTimerSource(queue: self.queue)
      diskFlush.schedule(deadline: .now() + .seconds(2), repeating: .seconds(2))
      diskFlush.setEventHandler { [weak self] in
        self?.flushLocked(synchronize: true)
      }
      diskFlush.resume()
      self.flushTimer = diskFlush

      // Best-effort 10Hz cursor shape probe on main queue (safe fallback to "arrow")
      let shapeProbe = DispatchSource.makeTimerSource(queue: DispatchQueue.main)
      shapeProbe.schedule(deadline: .now() + .milliseconds(100), repeating: .milliseconds(100))
      shapeProbe.setEventHandler { [weak self] in
        self?.refreshCursorShapeOnMain()
      }
      shapeProbe.resume()
      self.shapeTimer = shapeProbe
    }
  }

  /// Synchronously executes one sample tick (exposed for deterministic unit tests).
  public func sampleNow() {
    queue.sync {
      self.sampleTick()
    }
  }

  public func recordHighlightMark() {
    queue.async { [weak self] in
      self?.recordHighlightMarkLocked()
    }
  }

  public func stop(deleteFile: Bool = false) {
    queue.sync {
      guard !self.stopped else { return }
      self.stopped = true
      self.timer?.cancel()
      self.timer = nil
      self.flushTimer?.cancel()
      self.flushTimer = nil
      self.shapeTimer?.cancel()
      self.shapeTimer = nil

      if deleteFile {
        self.pendingLines.removeAll(keepingCapacity: false)
        try? self.fileHandle?.close()
        self.fileHandle = nil
        try? FileManager.default.removeItem(atPath: self.outputPath)
      } else {
        self.flushLocked(synchronize: true)
        try? self.fileHandle?.close()
        self.fileHandle = nil
      }
    }
  }

  private func currentCursorShape() -> String {
    shapeLock.lock()
    defer { shapeLock.unlock() }
    return cachedCursorShape
  }

  private func refreshCursorShapeOnMain() {
    guard let currentImage = NSCursor.currentSystem?.image,
          let currentTiff = currentImage.tiffRepresentation
    else {
      return
    }
    let resolved: String
    if let ibeamTiff = NSCursor.iBeam.image.tiffRepresentation, currentTiff == ibeamTiff {
      resolved = "ibeam"
    } else if let handTiff = NSCursor.pointingHand.image.tiffRepresentation, currentTiff == handTiff {
      resolved = "pointer"
    } else {
      resolved = "arrow"
    }
    shapeLock.lock()
    cachedCursorShape = resolved
    shapeLock.unlock()
  }

  private func sampleTick() {
    guard !stopped else { return }
    guard let elapsedMs = elapsedMsProvider() else {
      // Reset button edge trackers across pause gaps so resuming does not fabricate a click
      prevLeftDown = false
      prevRightDown = false
      return
    }
    guard let raw = pointerSampler() else { return }

    let captureRect = captureRectProvider()
    let norm = TelemetryCoordinateMapper.normalize(quartzPoint: raw.quartzLocation, in: captureRect)
    let shape = raw.cursorShape == "arrow" ? currentCursorShape() : raw.cursorShape

    let moved = lastEmittedX.map { abs($0 - norm.x) > 0.0004 } ?? true
      || lastEmittedY.map { abs($0 - norm.y) > 0.0004 } ?? true
      || lastEmittedShape != shape
      || lastEmittedInside != norm.inside
    let heartbeatDue = elapsedMs - lastEmittedTMs >= 100

    if moved || heartbeatDue {
      let xStr = String(format: "%.5f", norm.x)
      let yStr = String(format: "%.5f", norm.y)
      let inStr = norm.inside ? "true" : "false"
      pendingLines.append("{\"t\":\(elapsedMs),\"k\":\"c\",\"x\":\(xStr),\"y\":\(yStr),\"s\":\"\(shape)\",\"in\":\(inStr)}")
      lastEmittedX = norm.x
      lastEmittedY = norm.y
      lastEmittedShape = shape
      lastEmittedInside = norm.inside
      lastEmittedTMs = elapsedMs
    }

    if raw.leftButtonDown && !prevLeftDown && norm.inside {
      let xStr = String(format: "%.5f", norm.x)
      let yStr = String(format: "%.5f", norm.y)
      pendingLines.append("{\"t\":\(elapsedMs),\"k\":\"click\",\"x\":\(xStr),\"y\":\(yStr),\"b\":\"left\"}")
    }
    if raw.rightButtonDown && !prevRightDown && norm.inside {
      let xStr = String(format: "%.5f", norm.x)
      let yStr = String(format: "%.5f", norm.y)
      pendingLines.append("{\"t\":\(elapsedMs),\"k\":\"click\",\"x\":\(xStr),\"y\":\(yStr),\"b\":\"right\"}")
    }

    prevLeftDown = raw.leftButtonDown
    prevRightDown = raw.rightButtonDown

    if pendingLines.count >= 120 {
      flushLocked(synchronize: false)
    }
  }

  private func recordHighlightMarkLocked() {
    guard !stopped, let elapsedMs = elapsedMsProvider() else { return }
    let captureRect = captureRectProvider()
    let norm: TelemetryNormalizedPoint
    if let raw = pointerSampler() {
      norm = TelemetryCoordinateMapper.normalize(quartzPoint: raw.quartzLocation, in: captureRect)
    } else {
      norm = TelemetryNormalizedPoint(x: 0.5, y: 0.5, inside: true)
    }
    let xStr = String(format: "%.5f", norm.x)
    let yStr = String(format: "%.5f", norm.y)
    pendingLines.append("{\"t\":\(elapsedMs),\"k\":\"mark\",\"x\":\(xStr),\"y\":\(yStr)}")
    flushLocked(synchronize: true)
  }

  private func flushLocked(synchronize: Bool) {
    guard !pendingLines.isEmpty, let fh = fileHandle else { return }
    let payload = pendingLines.joined(separator: "\n") + "\n"
    pendingLines.removeAll(keepingCapacity: true)
    if let data = payload.data(using: .utf8) {
      fh.write(data)
      if synchronize {
        try? fh.synchronize()
      }
    }
  }
}
