import Foundation

// MARK: - Shared Geometry & I/O

public struct PointPayload: Codable, Equatable, Sendable {
  public let x: Double
  public let y: Double

  public init(x: Double, y: Double) {
    self.x = x
    self.y = y
  }
}

public struct RectPayload: Codable, Equatable, Sendable {
  public let x: Double
  public let y: Double
  public let width: Double
  public let height: Double

  public init(x: Double, y: Double, width: Double, height: Double) {
    self.x = x
    self.y = y
    self.width = width
    self.height = height
  }
}

public struct TimeRangeMs: Codable, Equatable, Sendable {
  public let id: String?
  public let startMs: Double
  public let endMs: Double

  public init(id: String? = nil, startMs: Double, endMs: Double) {
    self.id = id
    self.startMs = startMs
    self.endMs = endMs
  }
}

public final class ThreadSafeIO: @unchecked Sendable {
  public static let shared = ThreadSafeIO()

  private let stdoutLock = NSLock()
  private let stderrLock = NSLock()
  private let encoder: JSONEncoder

  private init() {
    let enc = JSONEncoder()
    enc.outputFormatting = [.withoutEscapingSlashes]
    self.encoder = enc
  }

  public func writeStderr(_ message: String) {
    stderrLock.lock()
    defer { stderrLock.unlock() }
    if let data = (message + "\n").data(using: .utf8) {
      _ = try? FileHandle.standardError.write(contentsOf: data)
    }
  }

  public func emitJSON<T: Encodable>(_ value: T) throws {
    stdoutLock.lock()
    defer { stdoutLock.unlock() }
    let data = try encoder.encode(value)
    _ = try? FileHandle.standardOutput.write(contentsOf: data)
  }

  public func emitNDJSON<T: Encodable>(_ value: T) {
    stdoutLock.lock()
    defer { stdoutLock.unlock() }
    do {
      var data = try encoder.encode(value)
      data.append(0x0A)
      _ = try? FileHandle.standardOutput.write(contentsOf: data)
    } catch {
      writeStderr("Failed to encode NDJSON: \(error.localizedDescription)")
    }
  }
}

// MARK: - 1. Windows

public struct WindowTargetPayload: Codable, Equatable, Sendable {
  public let windowId: Int
  public let ownerPid: Int
  public let appName: String
  public let title: String
  public let bounds: RectPayload

  public init(
    windowId: Int,
    ownerPid: Int = 0,
    appName: String,
    title: String,
    bounds: RectPayload
  ) {
    self.windowId = windowId
    self.ownerPid = ownerPid
    self.appName = appName
    self.title = title
    self.bounds = bounds
  }
}

public struct AxElementCandidatePayload: Codable, Equatable, Sendable {
  public let role: String
  public let title: String
  public let bounds: RectPayload

  public init(role: String, title: String, bounds: RectPayload) {
    self.role = role
    self.title = title
    self.bounds = bounds
  }
}

public struct AxElementHitTestResponsePayload: Codable, Equatable, Sendable {
  public let trusted: Bool
  public let elements: [AxElementCandidatePayload]

  public init(trusted: Bool, elements: [AxElementCandidatePayload]) {
    self.trusted = trusted
    self.elements = elements
  }
}

// MARK: - 2. OCR

public struct OcrLinePayload: Codable, Equatable, Sendable {
  public let text: String
  public let box: RectPayload
  public let confidence: Double

  public init(text: String, box: RectPayload, confidence: Double) {
    self.text = text
    self.box = box
    self.confidence = confidence
  }
}

public struct QrCodePayload: Codable, Equatable, Sendable {
  public let payload: String
  public let symbology: String
  public let box: RectPayload

  public init(payload: String, symbology: String, box: RectPayload) {
    self.payload = payload
    self.symbology = symbology
    self.box = box
  }
}

public struct OcrResponsePayload: Codable, Equatable, Sendable {
  public let lines: [OcrLinePayload]
  public let qrCodes: [QrCodePayload]?

  public init(lines: [OcrLinePayload], qrCodes: [QrCodePayload]? = nil) {
    self.lines = lines
    self.qrCodes = qrCodes
  }
}

// MARK: - 3. Devices

public struct AudioDevicePayload: Codable, Equatable, Sendable {
  public let id: String
  public let name: String
  public let isDefault: Bool
  public let isBuiltIn: Bool

  public init(id: String, name: String, isDefault: Bool, isBuiltIn: Bool) {
    self.id = id
    self.name = name
    self.isDefault = isDefault
    self.isBuiltIn = isBuiltIn
  }
}

public struct AudioDevicesResponsePayload: Codable, Equatable, Sendable {
  public let inputs: [AudioDevicePayload]
  public let outputs: [AudioDevicePayload]
  public let echoRisk: Bool

  public init(inputs: [AudioDevicePayload], outputs: [AudioDevicePayload], echoRisk: Bool) {
    self.inputs = inputs
    self.outputs = outputs
    self.echoRisk = echoRisk
  }
}

// MARK: - 4. Permissions

public struct PermissionsResponsePayload: Codable, Equatable, Sendable {
  public let screen: String
  public let microphone: String
  public let inputMonitoring: String?
  public let accessibility: String?
  public let macOsVersion: String
  public let supportsSystemAudio: Bool
  public let supportsNativeMicrophone: Bool

  public init(
    screen: String,
    microphone: String,
    inputMonitoring: String? = nil,
    accessibility: String? = nil,
    macOsVersion: String,
    supportsSystemAudio: Bool,
    supportsNativeMicrophone: Bool
  ) {
    self.screen = screen
    self.microphone = microphone
    self.inputMonitoring = inputMonitoring
    self.accessibility = accessibility
    self.macOsVersion = macOsVersion
    self.supportsSystemAudio = supportsSystemAudio
    self.supportsNativeMicrophone = supportsNativeMicrophone
  }
}

// MARK: - 5. Clipboard File

public struct ClipboardFileResponsePayload: Codable, Equatable, Sendable {
  public let ok: Bool

  public init(ok: Bool) {
    self.ok = ok
  }
}

// MARK: - 6. Record Config, Stdin Commands, Stdout Events

public enum RecordTargetConfig: Codable, Equatable, Sendable {
  case region(displayId: UInt32, localRect: RectPayload, scaleFactor: Double)
  case fullscreen(displayId: UInt32, scaleFactor: Double)
  case window(windowId: UInt32, displayId: UInt32?, scaleFactor: Double)

  private enum CodingKeys: String, CodingKey {
    case kind
    case displayId
    case localRect
    case scaleFactor
    case windowId
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    let kind = try container.decode(String.self, forKey: .kind)
    switch kind {
    case "region":
      let displayId = try container.decode(UInt32.self, forKey: .displayId)
      let localRect = try container.decode(RectPayload.self, forKey: .localRect)
      let scaleFactor = try container.decodeIfPresent(Double.self, forKey: .scaleFactor) ?? 2.0
      self = .region(displayId: displayId, localRect: localRect, scaleFactor: scaleFactor)
    case "fullscreen":
      let displayId = try container.decode(UInt32.self, forKey: .displayId)
      let scaleFactor = try container.decodeIfPresent(Double.self, forKey: .scaleFactor) ?? 2.0
      self = .fullscreen(displayId: displayId, scaleFactor: scaleFactor)
    case "window":
      let windowId = try container.decode(UInt32.self, forKey: .windowId)
      let displayId = try container.decodeIfPresent(UInt32.self, forKey: .displayId)
      let scaleFactor = try container.decodeIfPresent(Double.self, forKey: .scaleFactor) ?? 2.0
      self = .window(windowId: windowId, displayId: displayId, scaleFactor: scaleFactor)
    default:
      throw DecodingError.dataCorruptedError(
        forKey: .kind,
        in: container,
        debugDescription: "Unknown record target kind: \(kind)"
      )
    }
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    switch self {
    case let .region(displayId, localRect, scaleFactor):
      try container.encode("region", forKey: .kind)
      try container.encode(displayId, forKey: .displayId)
      try container.encode(localRect, forKey: .localRect)
      try container.encode(scaleFactor, forKey: .scaleFactor)
    case let .fullscreen(displayId, scaleFactor):
      try container.encode("fullscreen", forKey: .kind)
      try container.encode(displayId, forKey: .displayId)
      try container.encode(scaleFactor, forKey: .scaleFactor)
    case let .window(windowId, displayId, scaleFactor):
      try container.encode("window", forKey: .kind)
      try container.encode(windowId, forKey: .windowId)
      try container.encodeIfPresent(displayId, forKey: .displayId)
      try container.encode(scaleFactor, forKey: .scaleFactor)
    }
  }
}

public struct RecordHelperConfig: Codable, Equatable, Sendable {
  public let sessionId: String
  public let outputPath: String
  public let posterPath: String
  public let target: RecordTargetConfig
  public let excludeWindowIds: [UInt32]
  public let fps: Int
  public let captureSystemAudio: Bool
  public let captureMicrophone: Bool
  public let microphoneDeviceId: String?
  public let maxWidth: Int
  public let maxHeight: Int
  public let telemetryPath: String?
  public let hideSystemCursor: Bool?
  public let captureKeystrokes: Bool?

  private enum CodingKeys: String, CodingKey {
    case sessionId
    case outputPath
    case posterPath
    case target
    case excludeWindowIds
    case fps
    case captureSystemAudio
    case captureMicrophone
    case microphoneDeviceId
    case maxWidth
    case maxHeight
    case telemetryPath
    case hideSystemCursor
    case captureKeystrokes
  }

  public init(
    sessionId: String,
    outputPath: String,
    posterPath: String,
    target: RecordTargetConfig,
    excludeWindowIds: [UInt32] = [],
    fps: Int = 30,
    captureSystemAudio: Bool = false,
    captureMicrophone: Bool = false,
    microphoneDeviceId: String? = nil,
    maxWidth: Int = 3840,
    maxHeight: Int = 2160,
    telemetryPath: String? = nil,
    hideSystemCursor: Bool? = nil,
    captureKeystrokes: Bool? = nil
  ) {
    self.sessionId = sessionId
    self.outputPath = outputPath
    self.posterPath = posterPath
    self.target = target
    self.excludeWindowIds = excludeWindowIds
    self.fps = fps == 60 ? 60 : 30
    self.captureSystemAudio = captureSystemAudio
    self.captureMicrophone = captureMicrophone
    self.microphoneDeviceId = microphoneDeviceId
    self.maxWidth = maxWidth
    self.maxHeight = maxHeight
    self.telemetryPath = telemetryPath
    self.hideSystemCursor = hideSystemCursor
    self.captureKeystrokes = captureKeystrokes
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    self.sessionId = try c.decode(String.self, forKey: .sessionId)
    self.outputPath = try c.decode(String.self, forKey: .outputPath)
    self.posterPath = try c.decode(String.self, forKey: .posterPath)
    self.target = try c.decode(RecordTargetConfig.self, forKey: .target)
    self.excludeWindowIds = try c.decodeIfPresent([UInt32].self, forKey: .excludeWindowIds) ?? []
    let rawFps = try c.decodeIfPresent(Int.self, forKey: .fps) ?? 30
    self.fps = rawFps >= 45 ? 60 : 30
    self.captureSystemAudio = try c.decodeIfPresent(Bool.self, forKey: .captureSystemAudio) ?? false
    self.captureMicrophone = try c.decodeIfPresent(Bool.self, forKey: .captureMicrophone) ?? false
    self.microphoneDeviceId = try c.decodeIfPresent(String.self, forKey: .microphoneDeviceId)
    self.maxWidth = try c.decodeIfPresent(Int.self, forKey: .maxWidth) ?? 3840
    self.maxHeight = try c.decodeIfPresent(Int.self, forKey: .maxHeight) ?? 2160
    self.telemetryPath = try c.decodeIfPresent(String.self, forKey: .telemetryPath)
    self.hideSystemCursor = try c.decodeIfPresent(Bool.self, forKey: .hideSystemCursor)
    self.captureKeystrokes = try c.decodeIfPresent(Bool.self, forKey: .captureKeystrokes)
  }
}

public enum RecordHelperCommand: Decodable, Equatable, Sendable {
  case pause
  case resume
  case setMicMuted(Bool)
  case setSysAudioMuted(Bool)
  case updateExclusions([UInt32])
  case markHighlight
  case stop
  case abort

  private enum CodingKeys: String, CodingKey {
    case type
    case cmd
    case muted
    case windowIds
    case excludeWindowIds
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let kind: String
    if let t = try c.decodeIfPresent(String.self, forKey: .type) {
      kind = t
    } else if let cmd = try c.decodeIfPresent(String.self, forKey: .cmd) {
      kind = cmd
    } else {
      throw DecodingError.keyNotFound(
        CodingKeys.type,
        DecodingError.Context(codingPath: decoder.codingPath, debugDescription: "Missing command type")
      )
    }

    switch kind {
    case "pause":
      self = .pause
    case "resume":
      self = .resume
    case "set-mic-muted":
      let muted = try c.decode(Bool.self, forKey: .muted)
      self = .setMicMuted(muted)
    case "set-sys-audio-muted":
      let muted = try c.decode(Bool.self, forKey: .muted)
      self = .setSysAudioMuted(muted)
    case "update-exclusions":
      if let ids = try c.decodeIfPresent([UInt32].self, forKey: .windowIds) {
        self = .updateExclusions(ids)
      } else if let ids = try c.decodeIfPresent([UInt32].self, forKey: .excludeWindowIds) {
        self = .updateExclusions(ids)
      } else {
        self = .updateExclusions([])
      }
    case "mark-highlight":
      self = .markHighlight
    case "stop":
      self = .stop
    case "abort":
      self = .abort
    default:
      throw DecodingError.dataCorruptedError(
        forKey: .type,
        in: c,
        debugDescription: "Unknown record command: \(kind)"
      )
    }
  }
}

public struct RecordEventPayload: Encodable, Sendable {
  public let type: String
  public let sessionId: String?
  public let outputPath: String?
  public let posterPath: String?
  public let telemetryPath: String?
  public let width: Int?
  public let height: Int?
  public let fps: Int?
  public let codec: String?
  public let hasSystemAudio: Bool?
  public let hasMicAudio: Bool?
  public let elapsedMs: Int?
  public let durationMs: Int?
  public let micRms: Double?
  public let sysRms: Double?
  public let bytesWritten: Int64?
  public let sizeBytes: Int64?
  public let windowId: UInt32?
  public let code: String?
  public let message: String?
  public let aborted: Bool?
  public let label: String?
  public let isShortcut: Bool?
  public let x: Double?
  public let y: Double?
  public let button: String?

  private init(
    type: String,
    sessionId: String? = nil,
    outputPath: String? = nil,
    posterPath: String? = nil,
    telemetryPath: String? = nil,
    width: Int? = nil,
    height: Int? = nil,
    fps: Int? = nil,
    codec: String? = nil,
    hasSystemAudio: Bool? = nil,
    hasMicAudio: Bool? = nil,
    elapsedMs: Int? = nil,
    durationMs: Int? = nil,
    micRms: Double? = nil,
    sysRms: Double? = nil,
    bytesWritten: Int64? = nil,
    sizeBytes: Int64? = nil,
    windowId: UInt32? = nil,
    code: String? = nil,
    message: String? = nil,
    aborted: Bool? = nil,
    label: String? = nil,
    isShortcut: Bool? = nil,
    x: Double? = nil,
    y: Double? = nil,
    button: String? = nil
  ) {
    self.type = type
    self.sessionId = sessionId
    self.outputPath = outputPath
    self.posterPath = posterPath
    self.telemetryPath = telemetryPath
    self.width = width
    self.height = height
    self.fps = fps
    self.codec = codec
    self.hasSystemAudio = hasSystemAudio
    self.hasMicAudio = hasMicAudio
    self.elapsedMs = elapsedMs
    self.durationMs = durationMs
    self.micRms = micRms
    self.sysRms = sysRms
    self.bytesWritten = bytesWritten
    self.sizeBytes = sizeBytes
    self.windowId = windowId
    self.code = code
    self.message = message
    self.aborted = aborted
    self.label = label
    self.isShortcut = isShortcut
    self.x = x
    self.y = y
    self.button = button
  }

  public static func started(
    sessionId: String,
    width: Int,
    height: Int,
    fps: Int,
    codec: String = "h264",
    hasSystemAudio: Bool,
    hasMicAudio: Bool
  ) -> RecordEventPayload {
    RecordEventPayload(
      type: "started",
      sessionId: sessionId,
      width: width,
      height: height,
      fps: fps,
      codec: codec,
      hasSystemAudio: hasSystemAudio,
      hasMicAudio: hasMicAudio
    )
  }

  public static func meter(
    elapsedMs: Int,
    micRms: Double,
    sysRms: Double,
    bytesWritten: Int64
  ) -> RecordEventPayload {
    RecordEventPayload(
      type: "meter",
      elapsedMs: max(0, elapsedMs),
      micRms: clampFinite01(micRms),
      sysRms: clampFinite01(sysRms),
      bytesWritten: max(0, bytesWritten)
    )
  }

  public static func paused(elapsedMs: Int) -> RecordEventPayload {
    RecordEventPayload(type: "paused", elapsedMs: max(0, elapsedMs))
  }

  public static func resumed(elapsedMs: Int) -> RecordEventPayload {
    RecordEventPayload(type: "resumed", elapsedMs: max(0, elapsedMs))
  }

  public static func spaceChanged() -> RecordEventPayload {
    RecordEventPayload(type: "space-changed")
  }

  public static func audioWarning(code: String, message: String) -> RecordEventPayload {
    RecordEventPayload(type: "audio-warning", code: code, message: message)
  }

  public static func targetClosed(windowId: UInt32) -> RecordEventPayload {
    RecordEventPayload(type: "target-closed", windowId: windowId)
  }

  public static func permissionRevoked(message: String) -> RecordEventPayload {
    RecordEventPayload(type: "permission-revoked", message: message)
  }

  public static func stopped(
    sessionId: String,
    outputPath: String,
    posterPath: String,
    telemetryPath: String? = nil,
    durationMs: Int,
    width: Int,
    height: Int,
    fps: Int,
    codec: String = "h264",
    sizeBytes: Int64,
    hasSystemAudio: Bool,
    hasMicAudio: Bool,
    aborted: Bool
  ) -> RecordEventPayload {
    RecordEventPayload(
      type: "stopped",
      sessionId: sessionId,
      outputPath: outputPath,
      posterPath: posterPath,
      telemetryPath: telemetryPath,
      width: width,
      height: height,
      fps: fps,
      codec: codec,
      hasSystemAudio: hasSystemAudio,
      hasMicAudio: hasMicAudio,
      durationMs: max(0, durationMs),
      sizeBytes: max(0, sizeBytes),
      aborted: aborted
    )
  }

  public static func keystroke(elapsedMs: Int, label: String, isShortcut: Bool) -> RecordEventPayload {
    RecordEventPayload(
      type: "keystroke",
      elapsedMs: max(0, elapsedMs),
      label: label,
      isShortcut: isShortcut
    )
  }

  public static func click(elapsedMs: Int, x: Double, y: Double, button: String) -> RecordEventPayload {
    RecordEventPayload(
      type: "click",
      elapsedMs: max(0, elapsedMs),
      x: clampFinite01(x),
      y: clampFinite01(y),
      button: button == "right" ? "right" : "left"
    )
  }

  public static func error(code: String, message: String) -> RecordEventPayload {
    RecordEventPayload(type: "error", code: code, message: message)
  }
}

// MARK: - 7. Recover

public struct RecoverResponsePayload: Codable, Equatable, Sendable {
  public let ok: Bool
  public let recovered: Bool
  public let durationMs: Int?
  public let width: Int?
  public let height: Int?
  public let sizeBytes: Int64?
  public let reason: String?

  public init(
    ok: Bool = true,
    recovered: Bool,
    durationMs: Int? = nil,
    width: Int? = nil,
    height: Int? = nil,
    sizeBytes: Int64? = nil,
    reason: String? = nil
  ) {
    self.ok = ok
    self.recovered = recovered
    self.durationMs = durationMs
    self.width = width
    self.height = height
    self.sizeBytes = sizeBytes
    self.reason = reason
  }
}

// MARK: - 8. Transcode

public enum TranscodeFormat: String, Codable, Equatable, Sendable {
  case faststartRemux = "faststart-remux"
  case mp4Original = "mp4-original"
  case mp4Pr10mb = "mp4-pr-10mb"
  case gifCompact = "gif-compact"
}

public struct TranscodeClipSpec: Codable, Equatable, Sendable {
  public let id: String
  public let sourceStartMs: Double
  public let sourceEndMs: Double
  public let speed: Double
  public let mute: Bool
  public let transitionIn: String?

  public init(
    id: String,
    sourceStartMs: Double,
    sourceEndMs: Double,
    speed: Double = 1.0,
    mute: Bool = false,
    transitionIn: String? = nil
  ) {
    self.id = id
    self.sourceStartMs = sourceStartMs
    self.sourceEndMs = sourceEndMs
    self.speed = speed
    self.mute = mute
    self.transitionIn = transitionIn
  }
}

public struct TranscodeBackdropSpec: Codable, Equatable, Sendable {
  public let preset: String
  public let padding: Double
  public let outerRadius: Double
  public let innerRadius: Double
  public let background: String
  public let shadow: Bool

  public init(
    preset: String = "none",
    padding: Double = 0,
    outerRadius: Double = 0,
    innerRadius: Double = 0,
    background: String = "transparent",
    shadow: Bool = false
  ) {
    self.preset = preset
    self.padding = padding
    self.outerRadius = outerRadius
    self.innerRadius = innerRadius
    self.background = background
    self.shadow = shadow
  }
}

public struct TranscodeCursorSpec: Codable, Equatable, Sendable {
  public let mode: String
  public let scale: Double
  public let smoothing: String
  public let clickRipple: String
  public let autoHideIdleMs: Double

  public init(
    mode: String = "hidden",
    scale: Double = 1.0,
    smoothing: String = "none",
    clickRipple: String = "none",
    autoHideIdleMs: Double = 0
  ) {
    self.mode = mode
    self.scale = scale
    self.smoothing = smoothing
    self.clickRipple = clickRipple
    self.autoHideIdleMs = autoHideIdleMs
  }
}

public struct TranscodeKeystrokeSpec: Codable, Equatable, Sendable {
  public let enabled: Bool
  public let scope: String
  public let position: String

  public init(
    enabled: Bool = false,
    scope: String = "shortcuts-only",
    position: String = "bottom-center"
  ) {
    self.enabled = enabled
    self.scope = scope
    self.position = position
  }
}

public struct TranscodeGlobalEffectsSpec: Codable, Equatable, Sendable {
  public let preset: String
  public let backdrop: TranscodeBackdropSpec
  public let aspectRatio: String
  public let cursor: TranscodeCursorSpec
  public let keystrokes: TranscodeKeystrokeSpec?

  public init(
    preset: String = "raw",
    backdrop: TranscodeBackdropSpec = TranscodeBackdropSpec(),
    aspectRatio: String = "auto",
    cursor: TranscodeCursorSpec = TranscodeCursorSpec(),
    keystrokes: TranscodeKeystrokeSpec? = nil
  ) {
    self.preset = preset
    self.backdrop = backdrop
    self.aspectRatio = aspectRatio
    self.cursor = cursor
    self.keystrokes = keystrokes
  }
}

public struct TranscodeAnnotationPayload: Codable, Equatable, Sendable {
  public let id: String?
  public let type: String
  public let ink: String?
  public let strokeWidth: Double?
  public let halo: Bool?
  public let rect: RectPayload?
  public let radius: Double?
  public let fillOpacity: Double?
  public let start: PointPayload?
  public let end: PointPayload?
  public let curveOffset: Double?
  public let points: [PointPayload]?
  public let highlighter: Bool?
  public let position: PointPayload?
  public let text: String?
  public let fontSize: Double?
  public let fontFamily: String?
  public let withPill: Bool?
  public let stepNumber: Int?
}

public struct TranscodeEffectSpec: Codable, Equatable, Sendable {
  public let id: String
  public let kind: String
  public let clipId: String
  public let sourceStartMs: Double
  public let sourceEndMs: Double
  public let enabled: Bool
  public let origin: String?
  // Zoom
  public let scale: Double?
  public let focusMode: String?
  public let anchor: PointPayload?
  public let enterMs: Double?
  public let exitMs: Double?
  public let easing: String?
  // Redact / Spotlight
  public let rect: RectPayload?
  public let mode: String?
  public let intensity: Double?
  public let dimOpacity: Double?
  public let radius: Double?
  public let fadeMs: Double?
  public let fadeInMs: Double?
  public let fadeOutMs: Double?
  // Callout
  public let annotation: TranscodeAnnotationPayload?

  public init(
    id: String,
    kind: String,
    clipId: String,
    sourceStartMs: Double,
    sourceEndMs: Double,
    enabled: Bool = true,
    origin: String? = "manual",
    scale: Double? = nil,
    focusMode: String? = nil,
    anchor: PointPayload? = nil,
    enterMs: Double? = nil,
    exitMs: Double? = nil,
    easing: String? = nil,
    rect: RectPayload? = nil,
    mode: String? = nil,
    intensity: Double? = nil,
    dimOpacity: Double? = nil,
    radius: Double? = nil,
    fadeMs: Double? = nil,
    fadeInMs: Double? = nil,
    fadeOutMs: Double? = nil,
    annotation: TranscodeAnnotationPayload? = nil
  ) {
    self.id = id
    self.kind = kind
    self.clipId = clipId
    self.sourceStartMs = sourceStartMs
    self.sourceEndMs = sourceEndMs
    self.enabled = enabled
    self.origin = origin
    self.scale = scale
    self.focusMode = focusMode
    self.anchor = anchor
    self.enterMs = enterMs
    self.exitMs = exitMs
    self.easing = easing
    self.rect = rect
    self.mode = mode
    self.intensity = intensity
    self.dimOpacity = dimOpacity
    self.radius = radius
    self.fadeMs = fadeMs
    self.fadeInMs = fadeInMs
    self.fadeOutMs = fadeOutMs
    self.annotation = annotation
  }
}

public struct TranscodeHelperConfig: Codable, Equatable, Sendable {
  public let inputPath: String
  public let outputPath: String
  public let posterPath: String?
  public let format: TranscodeFormat
  public let trim: TimeRangeMs?
  public let cutSegments: [TimeRangeMs]?
  public let muteAudio: Bool?
  public let gifMaxWidth: Int?
  public let gifFps: Int?
  public let prMaxBytes: Int?
  public let clips: [TranscodeClipSpec]?
  public let globalEffects: TranscodeGlobalEffectsSpec?
  public let effects: [TranscodeEffectSpec]?
  public let telemetryPath: String?

  public init(
    inputPath: String,
    outputPath: String,
    posterPath: String? = nil,
    format: TranscodeFormat,
    trim: TimeRangeMs? = nil,
    cutSegments: [TimeRangeMs]? = nil,
    muteAudio: Bool? = nil,
    gifMaxWidth: Int? = nil,
    gifFps: Int? = nil,
    prMaxBytes: Int? = nil,
    clips: [TranscodeClipSpec]? = nil,
    globalEffects: TranscodeGlobalEffectsSpec? = nil,
    effects: [TranscodeEffectSpec]? = nil,
    telemetryPath: String? = nil
  ) {
    self.inputPath = inputPath
    self.outputPath = outputPath
    self.posterPath = posterPath
    self.format = format
    self.trim = trim
    self.cutSegments = cutSegments
    self.muteAudio = muteAudio
    self.gifMaxWidth = gifMaxWidth
    self.gifFps = gifFps
    self.prMaxBytes = prMaxBytes
    self.clips = clips
    self.globalEffects = globalEffects
    self.effects = effects
    self.telemetryPath = telemetryPath
  }
}

public struct TranscodeEventPayload: Encodable, Sendable {
  public let type: String
  public let progress: Double?
  public let stage: String?
  public let outputPath: String?
  public let posterPath: String?
  public let durationMs: Int?
  public let width: Int?
  public let height: Int?
  public let sizeBytes: Int64?
  public let format: String?
  public let code: String?
  public let message: String?

  public static func progress(_ value: Double, stage: String) -> TranscodeEventPayload {
    TranscodeEventPayload(
      type: "progress",
      progress: clampFinite01(value),
      stage: stage,
      outputPath: nil,
      posterPath: nil,
      durationMs: nil,
      width: nil,
      height: nil,
      sizeBytes: nil,
      format: nil,
      code: nil,
      message: nil
    )
  }

  public static func done(
    outputPath: String,
    posterPath: String?,
    durationMs: Int,
    width: Int,
    height: Int,
    sizeBytes: Int64,
    format: TranscodeFormat
  ) -> TranscodeEventPayload {
    TranscodeEventPayload(
      type: "done",
      progress: nil,
      stage: nil,
      outputPath: outputPath,
      posterPath: posterPath,
      durationMs: max(0, durationMs),
      width: width,
      height: height,
      sizeBytes: max(0, sizeBytes),
      format: format.rawValue,
      code: nil,
      message: nil
    )
  }

  public static func error(code: String, message: String) -> TranscodeEventPayload {
    TranscodeEventPayload(
      type: "error",
      progress: nil,
      stage: nil,
      outputPath: nil,
      posterPath: nil,
      durationMs: nil,
      width: nil,
      height: nil,
      sizeBytes: nil,
      format: nil,
      code: code,
      message: message
    )
  }
}

// MARK: - 9. Extract Frame

public struct ExtractFrameResponsePayload: Codable, Equatable, Sendable {
  public let ok: Bool
  public let outputPath: String
  public let width: Int
  public let height: Int
  public let actualTimeMs: Int?
  public let actualFrameDurationMs: Int?

  public init(
    ok: Bool = true,
    outputPath: String,
    width: Int,
    height: Int,
    actualTimeMs: Int? = nil,
    actualFrameDurationMs: Int? = nil
  ) {
    self.ok = ok
    self.outputPath = outputPath
    self.width = width
    self.height = height
    self.actualTimeMs = actualTimeMs
    self.actualFrameDurationMs = actualFrameDurationMs
  }
}

// MARK: - 10. Timeline Preview (Filmstrip + Audio Waveform)

public struct TimelineThumbnailPayload: Codable, Equatable, Sendable {
  public let timeMs: Int
  public let dataUrl: String

  public init(timeMs: Int, dataUrl: String) {
    self.timeMs = timeMs
    self.dataUrl = dataUrl
  }
}

public struct TimelinePreviewResponsePayload: Codable, Equatable, Sendable {
  public let ok: Bool
  public let durationMs: Int
  public let hasAudio: Bool
  public let thumbnails: [TimelineThumbnailPayload]
  public let waveformPeaks: [Double]

  public init(
    ok: Bool = true,
    durationMs: Int,
    hasAudio: Bool,
    thumbnails: [TimelineThumbnailPayload],
    waveformPeaks: [Double]
  ) {
    self.ok = ok
    self.durationMs = durationMs
    self.hasAudio = hasAudio
    self.thumbnails = thumbnails
    self.waveformPeaks = waveformPeaks
  }
}

// MARK: - Numeric Clamping

public func clampFinite01(_ value: Double) -> Double {
  guard value.isFinite else { return 0.0 }
  if value < 0.0 { return 0.0 }
  if value > 1.0 { return 1.0 }
  return value
}
