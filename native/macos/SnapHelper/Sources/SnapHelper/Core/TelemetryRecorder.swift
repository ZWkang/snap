import AppKit
import Carbon.HIToolbox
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
    public let leftClickCount: UInt32?
    public let rightClickCount: UInt32?

    public init(
      quartzLocation: CGPoint,
      leftButtonDown: Bool,
      rightButtonDown: Bool,
      cursorShape: String = "arrow",
      leftClickCount: UInt32? = nil,
      rightClickCount: UInt32? = nil
    ) {
      self.quartzLocation = quartzLocation
      self.leftButtonDown = leftButtonDown
      self.rightButtonDown = rightButtonDown
      self.cursorShape = cursorShape
      self.leftClickCount = leftClickCount
      self.rightClickCount = rightClickCount
    }
  }

  private let outputPath: String
  private let elapsedMsProvider: @Sendable () -> Int?
  private let captureRectProvider: @Sendable () -> CGRect
  private let pointerSampler: @Sendable () -> RawPointerSample?
  private let captureKeystrokes: Bool
  private let onKeystroke: (@Sendable (Int, String, Bool) -> Void)?
  private let onClick: (@Sendable (Int, Double, Double, String) -> Void)?

  private let queue = DispatchQueue(label: "com.snap.helper.telemetry", qos: .utility)
  private let stateLock = NSLock()
  private let shapeLock = NSLock()
  private var cachedCursorShape: String = "arrow"
  private var timer: DispatchSourceTimer?
  private var flushTimer: DispatchSourceTimer?
  private var shapeTimer: DispatchSourceTimer?
  private var keystrokeTap: CFMachPort?
  private var keystrokeRunLoopSource: CFRunLoopSource?
  private var keystrokeRunLoop: CFRunLoop?
  private let keystrokeGroup = DispatchGroup()

  private var fileHandle: FileHandle?
  private var pendingLines: [String] = []
  private var stopped = false

  private var prevLeftDown = false
  private var prevRightDown = false
  private var prevLeftClickCount: UInt32?
  private var prevRightClickCount: UInt32?
  private var lastEmittedX: Double?
  private var lastEmittedY: Double?
  private var lastEmittedShape: String?
  private var lastEmittedInside: Bool?
  private var lastEmittedTMs: Int = -1000

  public init(
    outputPath: String,
    elapsedMsProvider: @escaping @Sendable () -> Int?,
    captureRectProvider: @escaping @Sendable () -> CGRect,
    pointerSampler: (@Sendable () -> RawPointerSample?)? = nil,
    captureKeystrokes: Bool = false,
    onKeystroke: (@Sendable (Int, String, Bool) -> Void)? = nil,
    onClick: (@Sendable (Int, Double, Double, String) -> Void)? = nil
  ) {
    self.outputPath = outputPath
    self.elapsedMsProvider = elapsedMsProvider
    self.captureRectProvider = captureRectProvider
    self.captureKeystrokes = captureKeystrokes
    self.onKeystroke = onKeystroke
    self.onClick = onClick

    if let pointerSampler {
      self.pointerSampler = pointerSampler
    } else {
      // Weak-free static sampler reading thread-safe Quartz mouse state + event counters (zero TCC)
      self.pointerSampler = {
        guard let location = CGEvent(source: nil)?.location else { return nil }
        let leftDown = CGEventSource.buttonState(.combinedSessionState, button: .left)
        let rightDown = CGEventSource.buttonState(.combinedSessionState, button: .right)
        let leftCount = CGEventSource.counterForEventType(.combinedSessionState, eventType: .leftMouseDown)
        let rightCount = CGEventSource.counterForEventType(.combinedSessionState, eventType: .rightMouseDown)
        return RawPointerSample(
          quartzLocation: location,
          leftButtonDown: leftDown,
          rightButtonDown: rightDown,
          cursorShape: "arrow",
          leftClickCount: leftCount,
          rightClickCount: rightCount
        )
      }
    }
  }

  private func isStoppedLocked() -> Bool {
    stateLock.withLock { stopped }
  }

  private func activeKeystrokeTapIfRunning() -> CFMachPort? {
    stateLock.withLock { stopped ? nil : keystrokeTap }
  }

  public func start() {
    queue.async { [weak self] in
      guard let self, !self.isStoppedLocked() else { return }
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

      if self.captureKeystrokes && !self.isStoppedLocked() && CGPreflightListenEventAccess() {
        self.startKeystrokeTapLocked()
      }
    }
  }

  /// Synchronously executes one sample tick (exposed for deterministic unit tests).
  public func sampleNow() {
    queue.sync {
      self.sampleTick()
    }
  }

  public func recordHighlightMark() {
    guard !isStoppedLocked() else { return }
    queue.async { [weak self] in
      self?.recordHighlightMarkLocked()
    }
  }

  public func stop(deleteFile: Bool = false) {
    let transition: (shouldProceed: Bool, tap: CFMachPort?, runLoop: CFRunLoop?) = stateLock.withLock {
      if stopped {
        return (false, nil, nil)
      }
      stopped = true
      return (true, keystrokeTap, keystrokeRunLoop)
    }
    guard transition.shouldProceed else { return }

    queue.sync {
      self.timer?.cancel()
      self.timer = nil
      self.flushTimer?.cancel()
      self.flushTimer = nil
      self.shapeTimer?.cancel()
      self.shapeTimer = nil
    }

    let active = stateLock.withLock {
      (tap: transition.tap ?? self.keystrokeTap, runLoop: transition.runLoop ?? self.keystrokeRunLoop)
    }
    if let tap = active.tap {
      CGEvent.tapEnable(tap: tap, enable: false)
    }
    if let rl = active.runLoop {
      // Schedule stop on the runloop itself so a stop racing ahead of CFRunLoopRun() still wakes and exits.
      CFRunLoopPerformBlock(rl, CFRunLoopMode.commonModes.rawValue) {
        CFRunLoopStop(rl)
      }
      CFRunLoopStop(rl)
      CFRunLoopWakeUp(rl)
    }
    // Wait briefly for the listen-only keystroke tap thread to exit cleanly before closing fileHandle
    _ = keystrokeGroup.wait(timeout: .now() + .milliseconds(500))

    queue.sync {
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
    guard !isStoppedLocked() else { return }
    guard let elapsedMs = elapsedMsProvider() else {
      // Reset button edge & click-counter trackers across pause gaps so resuming does not fabricate a click
      prevLeftDown = false
      prevRightDown = false
      prevLeftClickCount = nil
      prevRightClickCount = nil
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

    let leftCounterIncreased: Bool = {
      guard let count = raw.leftClickCount, let prev = prevLeftClickCount else { return false }
      let delta = count &- prev
      return delta > 0 && delta < 0x8000_0000
    }()
    let rightCounterIncreased: Bool = {
      guard let count = raw.rightClickCount, let prev = prevRightClickCount else { return false }
      let delta = count &- prev
      return delta > 0 && delta < 0x8000_0000
    }()

    // Combine button rising edge with event counter delta so sub-16ms trackpad taps are never dropped
    let leftClicked = (raw.leftButtonDown && !prevLeftDown) || leftCounterIncreased
    let rightClicked = (raw.rightButtonDown && !prevRightDown) || rightCounterIncreased

    if leftClicked && norm.inside {
      let xStr = String(format: "%.5f", norm.x)
      let yStr = String(format: "%.5f", norm.y)
      pendingLines.append("{\"t\":\(elapsedMs),\"k\":\"click\",\"x\":\(xStr),\"y\":\(yStr),\"b\":\"left\"}")
      onClick?(elapsedMs, norm.x, norm.y, "left")
    }
    if rightClicked && norm.inside {
      let xStr = String(format: "%.5f", norm.x)
      let yStr = String(format: "%.5f", norm.y)
      pendingLines.append("{\"t\":\(elapsedMs),\"k\":\"click\",\"x\":\(xStr),\"y\":\(yStr),\"b\":\"right\"}")
      onClick?(elapsedMs, norm.x, norm.y, "right")
    }

    prevLeftDown = raw.leftButtonDown
    prevRightDown = raw.rightButtonDown
    if let count = raw.leftClickCount {
      prevLeftClickCount = count
    }
    if let count = raw.rightClickCount {
      prevRightClickCount = count
    }

    if pendingLines.count >= 120 {
      flushLocked(synchronize: false)
    }
  }

  private func recordHighlightMarkLocked() {
    guard fileHandle != nil, let elapsedMs = elapsedMsProvider() else { return }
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

  private func startKeystrokeTapLocked() {
    guard !isStoppedLocked() else { return }
    let eventMask = CGEventMask(1 << CGEventType.keyDown.rawValue)
    let retainedSelf = Unmanaged.passRetained(self)
    let userInfo = retainedSelf.toOpaque()
    guard let tap = CGEvent.tapCreate(
      tap: .cgSessionEventTap,
      place: .headInsertEventTap,
      options: .listenOnly,
      eventsOfInterest: eventMask,
      callback: { _, type, event, refcon in
        guard let refcon else { return Unmanaged.passUnretained(event) }
        let recorder = Unmanaged<TelemetryRecorder>.fromOpaque(refcon).takeUnretainedValue()
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
          if let activeTap = recorder.activeKeystrokeTapIfRunning() {
            CGEvent.tapEnable(tap: activeTap, enable: true)
          }
          return Unmanaged.passUnretained(event)
        }
        if type == .keyDown {
          recorder.handleKeyDownEvent(event)
        }
        return Unmanaged.passUnretained(event)
      },
      userInfo: userInfo
    ) else {
      retainedSelf.release()
      return
    }
    guard let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0) else {
      CFMachPortInvalidate(tap)
      retainedSelf.release()
      return
    }

    let registered: Bool = stateLock.withLock {
      if stopped {
        return false
      }
      self.keystrokeTap = tap
      self.keystrokeRunLoopSource = source
      return true
    }
    guard registered else {
      CGEvent.tapEnable(tap: tap, enable: false)
      CFMachPortInvalidate(tap)
      retainedSelf.release()
      return
    }

    let group = self.keystrokeGroup
    group.enter()

    let thread = Thread {
      let recorder = retainedSelf.takeUnretainedValue()
      let rl = CFRunLoopGetCurrent()
      var addedSource = false
      defer {
        CGEvent.tapEnable(tap: tap, enable: false)
        if addedSource, let rl {
          CFRunLoopRemoveSource(rl, source, .commonModes)
        }
        CFMachPortInvalidate(tap)
        recorder.stateLock.withLock {
          recorder.keystrokeTap = nil
          recorder.keystrokeRunLoopSource = nil
          recorder.keystrokeRunLoop = nil
        }
        retainedSelf.release()
        group.leave()
      }

      guard let rl else { return }
      let canEnterRunLoop: Bool = recorder.stateLock.withLock {
        if recorder.stopped {
          return false
        }
        recorder.keystrokeRunLoop = rl
        return true
      }
      guard canEnterRunLoop else { return }

      CFRunLoopAddSource(rl, source, .commonModes)
      addedSource = true

      guard !recorder.isStoppedLocked() else { return }
      CGEvent.tapEnable(tap: tap, enable: true)
      guard !recorder.isStoppedLocked() else { return }

      CFRunLoopRun()
    }
    thread.name = "com.snap.helper.keystrokes"
    thread.qualityOfService = .userInteractive
    thread.start()
  }

  private func handleKeyDownEvent(_ event: CGEvent) {
    guard !isStoppedLocked() else { return }
    // Strictly skip password fields and secure text entry sessions
    if IsSecureEventInputEnabled() { return }
    let keyCode = Int(event.getIntegerValueField(.keyboardEventKeycode))
    let flags = event.flags
    guard let formatted = Self.formatKeyEvent(keyCode: keyCode, flags: flags, event: event) else {
      return
    }
    recordFormattedKeystroke(label: formatted.label, isShortcut: formatted.isShortcut)
  }

  internal func recordFormattedKeystroke(label: String, isShortcut: Bool) {
    guard !isStoppedLocked(), let tMs = elapsedMsProvider() else { return }
    let escapedLabel = label
      .replacingOccurrences(of: "\\", with: "\\\\")
      .replacingOccurrences(of: "\"", with: "\\\"")
    let shortcutStr = isShortcut ? "true" : "false"
    queue.async { [weak self] in
      guard let self, self.fileHandle != nil else { return }
      self.pendingLines.append("{\"t\":\(tMs),\"k\":\"key\",\"label\":\"\(escapedLabel)\",\"s\":\(shortcutStr)}")
      if self.pendingLines.count >= 120 {
        self.flushLocked(synchronize: false)
      }
    }
    onKeystroke?(tMs, label, isShortcut)
  }

  private static func formatKeyEvent(
    keyCode: Int,
    flags: CGEventFlags,
    event: CGEvent
  ) -> (label: String, isShortcut: Bool)? {
    let hasCtrl = flags.contains(.maskControl)
    let hasAlt = flags.contains(.maskAlternate)
    let hasShift = flags.contains(.maskShift)
    let hasCmd = flags.contains(.maskCommand)
    let hasPrimaryModifier = hasCtrl || hasAlt || hasCmd

    let specialKey: String?
    switch keyCode {
    case 36, 76: specialKey = "↵"
    case 48: specialKey = "⇥"
    case 49: specialKey = "Space"
    case 51: specialKey = "⌫"
    case 53: specialKey = "Esc"
    case 117: specialKey = "⌦"
    case 123: specialKey = "←"
    case 124: specialKey = "→"
    case 125: specialKey = "↓"
    case 126: specialKey = "↑"
    case 122: specialKey = "F1"
    case 120: specialKey = "F2"
    case 99: specialKey = "F3"
    case 118: specialKey = "F4"
    case 96: specialKey = "F5"
    case 97: specialKey = "F6"
    case 98: specialKey = "F7"
    case 100: specialKey = "F8"
    case 101: specialKey = "F9"
    case 109: specialKey = "F10"
    case 103: specialKey = "F11"
    case 111: specialKey = "F12"
    default: specialKey = nil
    }

    var keyLabel = specialKey
    if keyLabel == nil {
      // Map common ANSI keycodes cleanly when modifiers alter unicode string
      let ansiMap: [Int: String] = [
        0: "A", 1: "S", 2: "D", 3: "F", 4: "H", 5: "G", 6: "Z", 7: "X", 8: "C", 9: "V",
        11: "B", 12: "Q", 13: "W", 14: "E", 15: "R", 16: "Y", 17: "T", 18: "1", 19: "2",
        20: "3", 21: "4", 22: "6", 23: "5", 24: "=", 25: "9", 26: "7", 27: "-", 28: "8",
        29: "0", 30: "]", 31: "O", 32: "U", 33: "[", 34: "I", 35: "P", 37: "L", 38: "J",
        39: "'", 40: "K", 41: ";", 42: "\\", 43: ",", 44: "/", 45: "N", 46: "M", 47: ".",
        50: "`",
      ]
      if hasPrimaryModifier, let mapped = ansiMap[keyCode] {
        keyLabel = mapped
      } else {
        var uniLength = 0
        var chars = [UniChar](repeating: 0, count: 4)
        event.keyboardGetUnicodeString(maxStringLength: 4, actualStringLength: &uniLength, unicodeString: &chars)
        if uniLength > 0 {
          let str = String(utf16CodeUnits: chars, count: uniLength)
            .trimmingCharacters(in: .controlCharacters)
          if !str.isEmpty {
            keyLabel = str.uppercased()
          }
        }
        if keyLabel == nil {
          keyLabel = ansiMap[keyCode]
        }
      }
    }

    guard let baseKey = keyLabel, !baseKey.isEmpty else { return nil }
    var prefix = ""
    if hasCtrl { prefix += "⌃" }
    if hasAlt { prefix += "⌥" }
    if hasShift && (hasPrimaryModifier || specialKey != nil) { prefix += "⇧" }
    if hasCmd { prefix += "⌘" }

    let isShortcut = hasPrimaryModifier || specialKey != nil
    let label = prefix.isEmpty ? baseKey : "\(prefix)\(baseKey)"
    return (label: String(label.prefix(24)), isShortcut: isShortcut)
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
