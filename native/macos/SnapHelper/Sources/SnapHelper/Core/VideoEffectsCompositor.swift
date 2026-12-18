import AVFoundation
import CoreGraphics
import CoreImage
import CoreMedia
import CoreVideo
import Foundation
import Metal

// MARK: - Telemetry Parsing & Smoothed Cursor Track

public struct ParsedTelemetryCursorSample: Equatable, Sendable {
  public let tMs: Double
  public let x: Double
  public let y: Double
  public let shape: String
  public let inside: Bool
}

public struct ParsedTelemetryClick: Equatable, Sendable {
  public let tMs: Double
  public let x: Double
  public let y: Double
  public let button: String
}

public struct ParsedTelemetryMark: Equatable, Sendable {
  public let tMs: Double
  public let x: Double
  public let y: Double
}

public struct ParsedTelemetryKeystroke: Equatable, Sendable {
  public let tMs: Double
  public let label: String
  public let isShortcut: Bool
}

public struct EvaluatedKeystrokePillSpec: Equatable, Sendable {
  public let label: String
  public let isShortcut: Bool
  public let alpha: Double
}

public struct ParsedTelemetry: Equatable, Sendable {
  public let cursorSamples: [ParsedTelemetryCursorSample]
  public let clicks: [ParsedTelemetryClick]
  public let marks: [ParsedTelemetryMark]
  public let keystrokes: [ParsedTelemetryKeystroke]

  public init(
    cursorSamples: [ParsedTelemetryCursorSample],
    clicks: [ParsedTelemetryClick],
    marks: [ParsedTelemetryMark],
    keystrokes: [ParsedTelemetryKeystroke] = []
  ) {
    self.cursorSamples = cursorSamples
    self.clicks = clicks
    self.marks = marks
    self.keystrokes = keystrokes
  }

  public static let empty = ParsedTelemetry(cursorSamples: [], clicks: [], marks: [], keystrokes: [])

  public static func load(fromPath path: String?) -> ParsedTelemetry {
    guard let path, !path.isEmpty, FileManager.default.fileExists(atPath: path),
          let content = try? String(contentsOfFile: path, encoding: .utf8)
    else {
      return .empty
    }
    return parseJsonl(content)
  }

  private static let legacyEpochOffsetThresholdMs: Double = 1_000_000_000.0
  private static let legacyEpochMaxSpanGraceMs: Double = 5_000.0
  private static let legacyEpochDefaultMaxSpanMs: Double = 86_400_000.0

  public static func parseJsonl(_ text: String, maxDurationMs: Double? = nil) -> ParsedTelemetry {
    var cursorSamples: [ParsedTelemetryCursorSample] = []
    var clicks: [ParsedTelemetryClick] = []
    var marks: [ParsedTelemetryMark] = []
    var keystrokes: [ParsedTelemetryKeystroke] = []
    var minRawT = Double.infinity
    var maxRawT = -Double.infinity

    text.enumerateLines { rawLine, _ in
      let line = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !line.isEmpty, let data = line.data(using: .utf8),
            let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
      else {
        return
      }
      guard let rawT = (obj["t"] as? NSNumber)?.doubleValue ?? (obj["tMs"] as? NSNumber)?.doubleValue,
            rawT.isFinite, rawT >= 0
      else {
        return
      }
      let tMs = rawT.rounded()
      let kind = (obj["k"] as? String) ?? (obj["kind"] as? String) ?? ""
      if kind == "key" || kind == "keystroke" {
        if let rawLabel = (obj["label"] as? String) ?? (obj["l"] as? String) {
          let trimmed = rawLabel.trimmingCharacters(in: .whitespacesAndNewlines)
          if !trimmed.isEmpty {
            let isShortcut = (obj["s"] as? Bool) ?? (obj["isShortcut"] as? Bool) ?? false
            minRawT = min(minRawT, tMs)
            maxRawT = max(maxRawT, tMs)
            keystrokes.append(
              ParsedTelemetryKeystroke(
                tMs: tMs,
                label: String(trimmed.prefix(24)),
                isShortcut: isShortcut
              )
            )
          }
        }
        return
      }
      guard let rawX = (obj["x"] as? NSNumber)?.doubleValue,
            let rawY = (obj["y"] as? NSNumber)?.doubleValue,
            rawX.isFinite, rawY.isFinite
      else {
        return
      }
      let x = min(max(rawX, 0.0), 1.0)
      let y = min(max(rawY, 0.0), 1.0)

      switch kind {
      case "c", "cursor":
        let shape = (obj["s"] as? String) ?? (obj["shape"] as? String) ?? "arrow"
        let inside = (obj["in"] as? Bool) ?? (obj["inside"] as? Bool) ?? true
        minRawT = min(minRawT, tMs)
        maxRawT = max(maxRawT, tMs)
        cursorSamples.append(
          ParsedTelemetryCursorSample(tMs: tMs, x: x, y: y, shape: shape, inside: inside)
        )
      case "click":
        let button = ((obj["b"] as? String) ?? (obj["button"] as? String)) == "right" ? "right" : "left"
        minRawT = min(minRawT, tMs)
        maxRawT = max(maxRawT, tMs)
        clicks.append(ParsedTelemetryClick(tMs: tMs, x: x, y: y, button: button))
      case "mark":
        minRawT = min(minRawT, tMs)
        maxRawT = max(maxRawT, tMs)
        marks.append(ParsedTelemetryMark(tMs: tMs, x: x, y: y))
      default:
        break
      }
    }

    // Rebase legacy recordings affected by the pre-fix CFAbsoluteTime vs monotonic-host-clock offset
    let maxAllowedSpan = (maxDurationMs ?? legacyEpochDefaultMaxSpanMs) + legacyEpochMaxSpanGraceMs
    let epochRebaseMs: Double =
      minRawT.isFinite
      && minRawT >= legacyEpochOffsetThresholdMs
      && (maxRawT - minRawT) <= maxAllowedSpan
      ? minRawT
      : 0.0

    let filterT: (Double) -> Double? = { raw in
      let adjusted = raw - epochRebaseMs
      guard adjusted >= 0 else { return nil }
      if let maxDurationMs, adjusted > maxDurationMs { return nil }
      return adjusted
    }

    cursorSamples = cursorSamples.compactMap { s in
      guard let t = filterT(s.tMs) else { return nil }
      return epochRebaseMs > 0
        ? ParsedTelemetryCursorSample(tMs: t, x: s.x, y: s.y, shape: s.shape, inside: s.inside)
        : s
    }.sorted { $0.tMs < $1.tMs }

    clicks = clicks.compactMap { c in
      guard let t = filterT(c.tMs) else { return nil }
      return epochRebaseMs > 0
        ? ParsedTelemetryClick(tMs: t, x: c.x, y: c.y, button: c.button)
        : c
    }.sorted { $0.tMs < $1.tMs }

    marks = marks.compactMap { m in
      guard let t = filterT(m.tMs) else { return nil }
      return epochRebaseMs > 0
        ? ParsedTelemetryMark(tMs: t, x: m.x, y: m.y)
        : m
    }.sorted { $0.tMs < $1.tMs }

    keystrokes = keystrokes.compactMap { k in
      guard let t = filterT(k.tMs) else { return nil }
      return epochRebaseMs > 0
        ? ParsedTelemetryKeystroke(tMs: t, label: k.label, isShortcut: k.isShortcut)
        : k
    }.sorted { $0.tMs < $1.tMs }

    return ParsedTelemetry(
      cursorSamples: cursorSamples,
      clicks: clicks,
      marks: marks,
      keystrokes: keystrokes
    )
  }
}

public struct SmoothedCursorSample: Equatable, Sendable {
  public let tMs: Double
  public let x: Double
  public let y: Double
  public let shape: String
  public let inside: Bool
  public let lastActiveMs: Double
}

public struct ActiveClickRipple: Equatable, Sendable {
  public let x: Double
  public let y: Double
  public let button: String
  public let progress: Double
}

public struct EvaluatedCursorState: Equatable, Sendable {
  public let visible: Bool
  public let x: Double
  public let y: Double
  public let shape: String
  public let alpha: Double
  public let scale: Double
  public let ripples: [ActiveClickRipple]
}

// MARK: - Deterministic Cross-Language Math Evaluator (Parity with @snap/core)

public struct VideoStageLayoutSpec: Equatable, Sendable {
  public let stageWidth: Int
  public let stageHeight: Int
  public let videoFrameRect: CGRect
  public let padding: Double
  public let innerRadius: Double
  public let outerRadius: Double
  public let sourceWidth: Int
  public let sourceHeight: Int
}

public struct EvaluatedCameraSpec: Equatable, Sendable {
  public let scale: Double
  public let centerX: Double
  public let centerY: Double
  public let cropRect: CGRect
  public let activeZoomId: String?
}

public struct EvaluatedClipSegmentSpec: Equatable, Sendable {
  public let clip: TranscodeClipSpec
  public let timelineStartMs: Double
  public let timelineEndMs: Double
  public let timelineDurationMs: Double
}

public struct EvaluatedEffectFrame: Sendable {
  public let timelineMs: Double
  public let clip: TranscodeClipSpec?
  public let sourceTimeMs: Double
  public let clipFadeAlpha: Double
  public let stage: VideoStageLayoutSpec
  public let camera: EvaluatedCameraSpec
  public let redacts: [(block: TranscodeEffectSpec, opacity: Double)]
  public let spotlights: [(block: TranscodeEffectSpec, opacity: Double)]
  public let callouts: [(block: TranscodeEffectSpec, opacity: Double)]
  public let cursor: EvaluatedCursorState
  public let keystrokes: [EvaluatedKeystrokePillSpec]
}

public enum VideoEffectsEvaluator {
  public static let clickRippleDurationMs: Double = 280.0
  public static let cursorIdleFadeMs: Double = 250.0
  public static let clipFadeInDurationMs: Double = 200.0

  private static func clamp(_ v: Double, _ lo: Double, _ hi: Double) -> Double {
    guard v.isFinite else { return lo }
    if hi < lo { return lo }
    return min(max(v, lo), hi)
  }

  private static func toEven(_ v: Double, minValue: Int = 16) -> Int {
    let rounded = max(minValue, Int(v.rounded()))
    return rounded % 2 == 0 ? rounded : rounded + 1
  }

  public static func normalizeSpeed(_ speed: Double) -> Double {
    guard speed.isFinite, speed > 0 else { return 1.0 }
    if abs(speed - 0.5) < 0.05 { return 0.5 }
    if abs(speed - 1.5) < 0.05 { return 1.5 }
    if abs(speed - 2.0) < 0.05 { return 2.0 }
    if abs(speed - 4.0) < 0.05 { return 4.0 }
    return 1.0
  }

  public static func springOmega(for smoothing: String) -> Double {
    switch smoothing {
    case "gentle": return 13.5
    case "snappy": return 22.0
    default: return 0.0
    }
  }

  public static func evaluateZoomEasing(_ t: Double, easing: String) -> Double {
    let x = clamp(t, 0.0, 1.0)
    if easing == "snappy" {
      let inv = 1.0 - x
      return 1.0 - inv * inv * inv
    }
    return x < 0.5 ? 4.0 * x * x * x : 1.0 - pow(-2.0 * x + 2.0, 3.0) / 2.0
  }

  public static func computeStageLayout(
    sourceWidth: Double,
    sourceHeight: Double,
    backdrop: TranscodeBackdropSpec,
    aspectRatio: String
  ) -> VideoStageLayoutSpec {
    let srcW = toEven(sourceWidth > 0 && sourceWidth.isFinite ? sourceWidth : 1280.0)
    let srcH = toEven(sourceHeight > 0 && sourceHeight.isFinite ? sourceHeight : 720.0)

    if backdrop.preset == "none" && aspectRatio == "auto" {
      return VideoStageLayoutSpec(
        stageWidth: srcW,
        stageHeight: srcH,
        videoFrameRect: CGRect(x: 0, y: 0, width: srcW, height: srcH),
        padding: 0,
        innerRadius: 0,
        outerRadius: 0,
        sourceWidth: srcW,
        sourceHeight: srcH
      )
    }

    let unitScale = clamp(Double(min(srcW, srcH)) / 720.0, 0.75, 2.5)
    var padding = backdrop.preset == "none" ? 0.0 : (max(0.0, backdrop.padding) * unitScale).rounded()
    var innerRadius = backdrop.preset == "none" ? 0.0 : (max(0.0, backdrop.innerRadius) * unitScale).rounded()
    var outerRadius = backdrop.preset == "none" ? 0.0 : (max(0.0, backdrop.outerRadius) * unitScale).rounded()

    var stageW = Double(srcW) + padding * 2.0
    var stageH = Double(srcH) + padding * 2.0

    let targetRatio: Double?
    switch aspectRatio {
    case "16:9": targetRatio = 16.0 / 9.0
    case "4:3": targetRatio = 4.0 / 3.0
    case "1:1": targetRatio = 1.0
    default:
      targetRatio = backdrop.preset == "presentation-16-9" ? (16.0 / 9.0) : nil
    }

    if let targetRatio {
      let currentRatio = stageW / max(1.0, stageH)
      if currentRatio < targetRatio {
        stageW = ceil(stageH * targetRatio)
      } else if currentRatio > targetRatio {
        stageH = ceil(stageW / targetRatio)
      }
    }

    var frameW = Double(srcW)
    var frameH = Double(srcH)
    let downscale = min(
      1.0,
      Double(EncodingMath.defaultMaxWidth) / max(1.0, stageW),
      Double(EncodingMath.defaultMaxHeight) / max(1.0, stageH)
    )
    if downscale < 1.0 {
      stageW *= downscale
      stageH *= downscale
      frameW = max(16.0, (frameW * downscale).rounded())
      frameH = max(16.0, (frameH * downscale).rounded())
      padding = (padding * downscale).rounded()
      innerRadius = (innerRadius * downscale).rounded()
      outerRadius = (outerRadius * downscale).rounded()
    }

    let finalW = toEven(stageW)
    let finalH = toEven(stageH)
    let clampedFrameW = min(Double(finalW), max(16.0, frameW.rounded()))
    let clampedFrameH = min(Double(finalH), max(16.0, frameH.rounded()))
    let frameX = ((Double(finalW) - clampedFrameW) / 2.0).rounded()
    let frameY = ((Double(finalH) - clampedFrameH) / 2.0).rounded()

    return VideoStageLayoutSpec(
      stageWidth: finalW,
      stageHeight: finalH,
      videoFrameRect: CGRect(x: frameX, y: frameY, width: clampedFrameW, height: clampedFrameH),
      padding: padding,
      innerRadius: innerRadius,
      outerRadius: outerRadius,
      sourceWidth: srcW,
      sourceHeight: srcH
    )
  }

  public static func scaledStageLayout(
    _ base: VideoStageLayoutSpec,
    to outputSize: EvenSize
  ) -> VideoStageLayoutSpec {
    if outputSize.width == base.stageWidth && outputSize.height == base.stageHeight {
      return base
    }
    let sx = Double(outputSize.width) / max(1.0, Double(base.stageWidth))
    let sy = Double(outputSize.height) / max(1.0, Double(base.stageHeight))
    let sMin = min(sx, sy)
    return VideoStageLayoutSpec(
      stageWidth: outputSize.width,
      stageHeight: outputSize.height,
      videoFrameRect: CGRect(
        x: (Double(base.videoFrameRect.origin.x) * sx).rounded(),
        y: (Double(base.videoFrameRect.origin.y) * sy).rounded(),
        width: max(16.0, (Double(base.videoFrameRect.width) * sx).rounded()),
        height: max(16.0, (Double(base.videoFrameRect.height) * sy).rounded())
      ),
      padding: (base.padding * sMin).rounded(),
      innerRadius: (base.innerRadius * sMin).rounded(),
      outerRadius: (base.outerRadius * sMin).rounded(),
      sourceWidth: base.sourceWidth,
      sourceHeight: base.sourceHeight
    )
  }

  public static func buildTimelineSegments(clips: [TranscodeClipSpec]) -> [EvaluatedClipSegmentSpec] {
    var result: [EvaluatedClipSegmentSpec] = []
    var cursor = 0.0
    for clip in clips {
      let srcDur = max(0.0, clip.sourceEndMs - clip.sourceStartMs)
      guard srcDur >= (1.0 / 60.0) else { continue }
      let speed = normalizeSpeed(clip.speed)
      let tlDur = max(1.0 / 60.0, srcDur / speed)
      result.append(
        EvaluatedClipSegmentSpec(
          clip: clip,
          timelineStartMs: cursor,
          timelineEndMs: cursor + tlDur,
          timelineDurationMs: tlDur
        )
      )
      cursor += tlDur
    }
    return result
  }

  public static func buildSmoothedCursorTrack(
    samples: [ParsedTelemetryCursorSample],
    smoothing: String,
    clicks: [ParsedTelemetryClick]
  ) -> [SmoothedCursorSample] {
    guard let first = samples.first else { return [] }
    let omega = springOmega(for: smoothing)
    var result: [SmoothedCursorSample] = []
    result.reserveCapacity(samples.count)

    var x = first.x
    var y = first.y
    var vx = 0.0
    var vy = 0.0
    var lastRawX = first.x
    var lastRawY = first.y
    var lastActiveMs = first.tMs
    var clickIdx = 0

    for i in 0..<samples.count {
      let sample = samples[i]
      let prev = i > 0 ? samples[i - 1] : sample
      let dtSec = max(0.0, sample.tMs - prev.tMs) / 1000.0

      while clickIdx < clicks.count && clicks[clickIdx].tMs <= sample.tMs {
        lastActiveMs = max(lastActiveMs, clicks[clickIdx].tMs)
        clickIdx += 1
      }

      let rawDist = hypot(sample.x - lastRawX, sample.y - lastRawY)
      if i == 0 || rawDist > 0.002 || sample.inside != prev.inside {
        lastActiveMs = max(lastActiveMs, sample.tMs)
        lastRawX = sample.x
        lastRawY = sample.y
      }

      if i == 0 || omega <= 0 || dtSec <= 0 || dtSec > 0.25 || !prev.inside || !sample.inside {
        x = sample.x
        y = sample.y
        vx = 0.0
        vy = 0.0
      } else {
        let decay = exp(-omega * dtSec)
        let dx = x - sample.x
        let nextX = sample.x + (dx + (vx + omega * dx) * dtSec) * decay
        vx = (vx - (vx + omega * dx) * omega * dtSec) * decay
        x = clamp(nextX, 0.0, 1.0)

        let dy = y - sample.y
        let nextY = sample.y + (dy + (vy + omega * dy) * dtSec) * decay
        vy = (vy - (vy + omega * dy) * omega * dtSec) * decay
        y = clamp(nextY, 0.0, 1.0)
      }

      result.append(
        SmoothedCursorSample(
          tMs: sample.tMs,
          x: x,
          y: y,
          shape: sample.shape,
          inside: sample.inside,
          lastActiveMs: lastActiveMs
        )
      )
    }

    return result
  }

  public static func sampleCursor(
    smoothedTrack: [SmoothedCursorSample],
    clicks: [ParsedTelemetryClick],
    sourceTimeMs: Double,
    cursor: TranscodeCursorSpec
  ) -> EvaluatedCursorState {
    guard cursor.mode != "hidden", !smoothedTrack.isEmpty else {
      return EvaluatedCursorState(
        visible: false, x: 0.5, y: 0.5, shape: "arrow", alpha: 0, scale: 1, ripples: []
      )
    }

    var lo = 0
    var hi = smoothedTrack.count - 1
    while lo < hi {
      let mid = (lo + hi + 1) >> 1
      if smoothedTrack[mid].tMs <= sourceTimeMs {
        lo = mid
      } else {
        hi = mid - 1
      }
    }

    let a = smoothedTrack[lo]
    let b = smoothedTrack[min(lo + 1, smoothedTrack.count - 1)]

    var x = a.x
    var y = a.y
    var inside = a.inside

    if b.tMs > a.tMs && sourceTimeMs >= a.tMs && sourceTimeMs <= b.tMs {
      let dt = b.tMs - a.tMs
      if dt <= 250.0 && a.inside && b.inside {
        let ratio = (sourceTimeMs - a.tMs) / dt
        x = a.x + (b.x - a.x) * ratio
        y = a.y + (b.y - a.y) * ratio
      } else {
        inside = a.inside
      }
    }

    let effectiveScale = cursor.mode == "native-position" ? 1.0 : clamp(cursor.scale, 0.75, 2.5)
    let autoHideIdleMs = cursor.mode == "native-position" ? 0.0 : max(0.0, cursor.autoHideIdleMs)

    var alpha = inside ? 1.0 : 0.0
    if inside && autoHideIdleMs > 0 {
      let idleMs = max(0.0, sourceTimeMs - a.lastActiveMs)
      if idleMs > autoHideIdleMs {
        alpha = 1.0 - clamp((idleMs - autoHideIdleMs) / cursorIdleFadeMs, 0.0, 1.0)
      }
    }

    var ripples: [ActiveClickRipple] = []
    if cursor.mode == "enhanced" && cursor.clickRipple != "none" {
      for click in clicks {
        let elapsed = sourceTimeMs - click.tMs
        if elapsed >= 0 && elapsed <= clickRippleDurationMs {
          ripples.append(
            ActiveClickRipple(
              x: click.x,
              y: click.y,
              button: click.button,
              progress: clamp(elapsed / clickRippleDurationMs, 0.0, 1.0)
            )
          )
        }
      }
    }

    return EvaluatedCursorState(
      visible: (inside && alpha > 0.005) || !ripples.isEmpty,
      x: clamp(x, 0.0, 1.0),
      y: clamp(y, 0.0, 1.0),
      shape: a.shape,
      alpha: alpha,
      scale: effectiveScale,
      ripples: ripples
    )
  }

  public static func sampleFollowCursorTarget(
    smoothedTrack: [SmoothedCursorSample],
    sourceTimeMs: Double
  ) -> CGPoint? {
    guard !smoothedTrack.isEmpty else { return nil }

    var lo = 0
    var hi = smoothedTrack.count - 1
    while lo < hi {
      let mid = (lo + hi + 1) >> 1
      if smoothedTrack[mid].tMs <= sourceTimeMs {
        lo = mid
      } else {
        hi = mid - 1
      }
    }

    let a = smoothedTrack[lo]
    if a.inside {
      let b = smoothedTrack[min(lo + 1, smoothedTrack.count - 1)]
      if b.tMs > a.tMs, sourceTimeMs >= a.tMs, sourceTimeMs <= b.tMs, b.inside {
        let dt = b.tMs - a.tMs
        if dt <= 250.0 {
          let ratio = (sourceTimeMs - a.tMs) / dt
          return CGPoint(
            x: clamp(a.x + (b.x - a.x) * ratio, 0.0, 1.0),
            y: clamp(a.y + (b.y - a.y) * ratio, 0.0, 1.0)
          )
        }
      }
      return CGPoint(x: clamp(a.x, 0.0, 1.0), y: clamp(a.y, 0.0, 1.0))
    }

    // Never chase clamped off-screen coordinates (e.g. cursor leaving to hit the Stop HUD)
    if lo > 0 {
      for idx in stride(from: lo - 1, through: 0, by: -1) {
        let prev = smoothedTrack[idx]
        if prev.inside {
          return CGPoint(x: clamp(prev.x, 0.0, 1.0), y: clamp(prev.y, 0.0, 1.0))
        }
      }
    }
    return nil
  }

  public static func evaluateCameraZoom(
    zoom: TranscodeEffectSpec?,
    sourceTimeMs: Double,
    clipSpeed: Double,
    cursorPoint: CGPoint?
  ) -> EvaluatedCameraSpec {
    guard let zoom, zoom.enabled, let rawScale = zoom.scale, rawScale > 1.001 else {
      return EvaluatedCameraSpec(
        scale: 1.0,
        centerX: 0.5,
        centerY: 0.5,
        cropRect: CGRect(x: 0, y: 0, width: 1, height: 1),
        activeZoomId: nil
      )
    }

    let speed = normalizeSpeed(clipSpeed)
    let realDurMs = max(0.0, (zoom.sourceEndMs - zoom.sourceStartMs) / speed)
    guard realDurMs > 0 else {
      return EvaluatedCameraSpec(
        scale: 1.0,
        centerX: 0.5,
        centerY: 0.5,
        cropRect: CGRect(x: 0, y: 0, width: 1, height: 1),
        activeZoomId: nil
      )
    }

    let realInMs = (sourceTimeMs - zoom.sourceStartMs) / speed
    let realOutMs = (zoom.sourceEndMs - sourceTimeMs) / speed
    let rawEnter = max(0.0, zoom.enterMs ?? 350.0)
    let rawExit = max(0.0, zoom.exitMs ?? 420.0)
    let totalRamp = rawEnter + rawExit
    let rampScale = totalRamp > realDurMs ? realDurMs / totalRamp : 1.0
    let enterMs = rawEnter * rampScale
    let exitMs = rawExit * rampScale
    let easing = zoom.easing ?? "smooth"

    let progress: Double
    if enterMs > 0 && realInMs < enterMs {
      progress = evaluateZoomEasing(realInMs / enterMs, easing: easing)
    } else if exitMs > 0 && realOutMs < exitMs {
      progress = evaluateZoomEasing(realOutMs / exitMs, easing: easing)
    } else {
      progress = 1.0
    }

    let targetScale = clamp(rawScale, 1.1, 3.0)
    let scale = 1.0 + (targetScale - 1.0) * clamp(progress, 0.0, 1.0)

    let rawFocusX: Double
    let rawFocusY: Double
    if zoom.focusMode == "follow-cursor", let cursorPoint {
      rawFocusX = Double(cursorPoint.x)
      rawFocusY = Double(cursorPoint.y)
    } else {
      rawFocusX = zoom.anchor?.x ?? 0.5
      rawFocusY = zoom.anchor?.y ?? 0.5
    }

    let halfW = 0.5 / scale
    let halfH = 0.5 / scale
    let centerX = clamp(rawFocusX, halfW, 1.0 - halfW)
    let centerY = clamp(rawFocusY, halfH, 1.0 - halfH)

    return EvaluatedCameraSpec(
      scale: scale,
      centerX: centerX,
      centerY: centerY,
      cropRect: CGRect(x: centerX - halfW, y: centerY - halfH, width: 1.0 / scale, height: 1.0 / scale),
      activeZoomId: zoom.id
    )
  }

  public static func sourceNormToStage(
    nx: Double,
    ny: Double,
    stage: VideoStageLayoutSpec,
    camera: EvaluatedCameraSpec
  ) -> CGPoint {
    let vr = stage.videoFrameRect
    let cr = camera.cropRect
    let sx = Double(vr.origin.x) + ((nx - Double(cr.origin.x)) / max(1e-6, Double(cr.width))) * Double(vr.width)
    let sy = Double(vr.origin.y) + ((ny - Double(cr.origin.y)) / max(1e-6, Double(cr.height))) * Double(vr.height)
    return CGPoint(x: sx, y: sy)
  }

  private static func evaluateFadeOpacity(
    sourceTimeMs: Double,
    startMs: Double,
    endMs: Double,
    fadeInMs: Double,
    fadeOutMs: Double,
    clipSpeed: Double
  ) -> Double {
    let speed = normalizeSpeed(clipSpeed)
    let realDur = max(0.0, (endMs - startMs) / speed)
    guard realDur > 0 else { return 0 }
    let rawIn = max(0.0, fadeInMs)
    let rawOut = max(0.0, fadeOutMs)
    guard rawIn > 0 || rawOut > 0 else { return 1.0 }
    let totalFade = rawIn + rawOut
    let scale = totalFade > realDur ? realDur / totalFade : 1.0
    let effIn = rawIn * scale
    let effOut = rawOut * scale
    let rIn = (sourceTimeMs - startMs) / speed
    let rOut = (endMs - sourceTimeMs) / speed
    if effIn > 0, rIn < effIn { return clamp(rIn / effIn, 0, 1) }
    if effOut > 0, rOut < effOut { return clamp(rOut / effOut, 0, 1) }
    return 1.0
  }

  public static func evaluateFrame(
    timelineMs: Double,
    segments: [EvaluatedClipSegmentSpec],
    stage: VideoStageLayoutSpec,
    globalEffects: TranscodeGlobalEffectsSpec,
    effects: [TranscodeEffectSpec],
    telemetry: ParsedTelemetry,
    smoothedTrack: [SmoothedCursorSample],
    frameDurationMs: Double = 0.0
  ) -> EvaluatedEffectFrame {
    guard !segments.isEmpty else {
      return EvaluatedEffectFrame(
        timelineMs: max(0, timelineMs),
        clip: nil,
        sourceTimeMs: 0,
        clipFadeAlpha: 1,
        stage: stage,
        camera: EvaluatedCameraSpec(scale: 1, centerX: 0.5, centerY: 0.5, cropRect: CGRect(x: 0, y: 0, width: 1, height: 1), activeZoomId: nil),
        redacts: [],
        spotlights: [],
        callouts: [],
        cursor: EvaluatedCursorState(visible: false, x: 0.5, y: 0.5, shape: "arrow", alpha: 0, scale: 1, ripples: []),
        keystrokes: []
      )
    }

    let totalMs = segments.last!.timelineEndMs
    let clampedMs = clamp(timelineMs, 0.0, totalMs)
    var matchedIndex = segments.count - 1
    for (idx, seg) in segments.enumerated() {
      if clampedMs < seg.timelineEndMs {
        matchedIndex = idx
        break
      }
    }
    let matchedSeg = segments[matchedIndex]

    let clip = matchedSeg.clip
    let speed = normalizeSpeed(clip.speed)
    let matchedRate = matchedSeg.timelineDurationMs > 0
      ? max(0.0, clip.sourceEndMs - clip.sourceStartMs) / matchedSeg.timelineDurationMs
      : speed
    let localMs = clamp(clampedMs - matchedSeg.timelineStartMs, 0, matchedSeg.timelineDurationMs)
    let sourceTimeMs = clamp(clip.sourceStartMs + localMs * matchedRate, clip.sourceStartMs, clip.sourceEndMs)
    let clipFadeAlpha = clip.transitionIn == "fade" ? clamp(localMs / clipFadeInDurationMs, 0.0, 1.0) : 1.0

    let cursor = sampleCursor(
      smoothedTrack: smoothedTrack,
      clicks: telemetry.clicks,
      sourceTimeMs: sourceTimeMs,
      cursor: globalEffects.cursor
    )

    var activeZoom: TranscodeEffectSpec?
    var redacts: [(block: TranscodeEffectSpec, opacity: Double)] = []
    var seenRedactIds = Set<String>()
    var spotlights: [(block: TranscodeEffectSpec, opacity: Double)] = []
    var callouts: [(block: TranscodeEffectSpec, opacity: Double)] = []

    for eff in effects where eff.enabled && eff.clipId == clip.id {
      guard sourceTimeMs >= eff.sourceStartMs && sourceTimeMs <= eff.sourceEndMs else { continue }
      switch eff.kind {
      case "zoom":
        if activeZoom == nil { activeZoom = eff }
      case "redact":
        if seenRedactIds.insert(eff.id).inserted {
          redacts.append((eff, 1.0))
        }
      case "spotlight":
        let fallbackFade = eff.fadeMs ?? 180.0
        let op = evaluateFadeOpacity(
          sourceTimeMs: sourceTimeMs,
          startMs: eff.sourceStartMs,
          endMs: eff.sourceEndMs,
          fadeInMs: eff.fadeInMs ?? fallbackFade,
          fadeOutMs: eff.fadeOutMs ?? fallbackFade,
          clipSpeed: speed
        )
        if op > 0.005 { spotlights.append((eff, op)) }
      case "callout":
        let fallbackFade = eff.fadeMs ?? 180.0
        let op = evaluateFadeOpacity(
          sourceTimeMs: sourceTimeMs,
          startMs: eff.sourceStartMs,
          endMs: eff.sourceEndMs,
          fadeInMs: eff.fadeInMs ?? fallbackFade,
          fadeOutMs: eff.fadeOutMs ?? fallbackFade,
          clipSpeed: speed
        )
        if op > 0.005 { callouts.append((eff, op)) }
      default:
        break
      }
    }

    // An output frame stamped at `clampedMs` stays visible across `[clampedMs, clampedMs + frameDurationMs)`.
    // Include any enabled redaction whose segment intersects this display interval (even across
    // clip boundaries, e.g. a 1ms redacted clip B = [1001, 1002) inside the 1000ms 30fps frame).
    let safeFrameDurMs = frameDurationMs.isFinite && frameDurationMs > 0 ? frameDurationMs : 0.0
    if safeFrameDurMs > 0 {
      let frameStartTl = clampedMs
      let frameEndTl = min(totalMs, clampedMs + safeFrameDurMs)
      if frameEndTl > frameStartTl {
        for seg in segments {
          guard seg.timelineStartMs < frameEndTl && seg.timelineEndMs > frameStartTl else { continue }
          let overlapStartTl = max(seg.timelineStartMs, frameStartTl)
          let overlapEndTl = min(seg.timelineEndMs, frameEndTl)
          guard overlapEndTl > overlapStartTl else { continue }
          let segSpeed = normalizeSpeed(seg.clip.speed)
          let segRate = seg.timelineDurationMs > 0
            ? max(0.0, seg.clip.sourceEndMs - seg.clip.sourceStartMs) / seg.timelineDurationMs
            : segSpeed
          let segSrcStart = clamp(
            seg.clip.sourceStartMs + (overlapStartTl - seg.timelineStartMs) * segRate,
            seg.clip.sourceStartMs,
            seg.clip.sourceEndMs
          )
          let segSrcEnd = clamp(
            seg.clip.sourceStartMs + (overlapEndTl - seg.timelineStartMs) * segRate,
            seg.clip.sourceStartMs,
            seg.clip.sourceEndMs
          )
          guard segSrcEnd > segSrcStart else { continue }
          for eff in effects where eff.enabled && eff.kind == "redact" && eff.clipId == seg.clip.id {
            guard eff.sourceStartMs < segSrcEnd && eff.sourceEndMs > segSrcStart else { continue }
            if seenRedactIds.insert(eff.id).inserted {
              redacts.append((eff, 1.0))
            }
          }
        }
      }
    }

    let followCursorPoint: CGPoint? =
      activeZoom?.focusMode == "follow-cursor"
      ? sampleFollowCursorTarget(smoothedTrack: smoothedTrack, sourceTimeMs: sourceTimeMs)
      : nil

    let camera = evaluateCameraZoom(
      zoom: activeZoom,
      sourceTimeMs: sourceTimeMs,
      clipSpeed: speed,
      cursorPoint: followCursorPoint
    )

    var activeKeystrokes: [EvaluatedKeystrokePillSpec] = []
    if let ksCfg = globalEffects.keystrokes, ksCfg.enabled, !telemetry.keystrokes.isEmpty {
      var keptRunStartMs = clip.sourceStartMs
      var walkIdx = matchedIndex
      while walkIdx > 0 {
        let prevClip = segments[walkIdx - 1].clip
        let currClip = segments[walkIdx].clip
        if prevClip.sourceEndMs == currClip.sourceStartMs {
          keptRunStartMs = prevClip.sourceStartMs
          walkIdx -= 1
        } else {
          break
        }
      }
      let holdMs = 1500.0
      let fadeOutMs = 320.0
      let shortcutsOnly = ksCfg.scope != "all"
      let minSourceT = max(keptRunStartMs, sourceTimeMs - holdMs * speed)
      for item in telemetry.keystrokes.reversed() {
        if item.tMs > sourceTimeMs { continue }
        if item.tMs < minSourceT { break }
        if shortcutsOnly && !item.isShortcut { continue }
        let ageMs = (sourceTimeMs - item.tMs) / speed
        let remMs = holdMs - ageMs
        let alpha: Double
        if ageMs < 90.0 {
          alpha = clamp(ageMs / 90.0, 0.25, 1.0)
        } else if remMs < fadeOutMs {
          alpha = clamp(remMs / fadeOutMs, 0.0, 1.0)
        } else {
          alpha = 1.0
        }
        if alpha <= 0.02 { continue }
        activeKeystrokes.append(
          EvaluatedKeystrokePillSpec(label: item.label, isShortcut: item.isShortcut, alpha: alpha)
        )
        if activeKeystrokes.count >= 3 { break }
      }
      activeKeystrokes.reverse()
    }

    return EvaluatedEffectFrame(
      timelineMs: clampedMs,
      clip: clip,
      sourceTimeMs: sourceTimeMs,
      clipFadeAlpha: clipFadeAlpha,
      stage: stage,
      camera: camera,
      redacts: redacts,
      spotlights: spotlights,
      callouts: callouts,
      cursor: cursor,
      keystrokes: activeKeystrokes
    )
  }
}

// MARK: - Render Plan & AVVideoCompositing Instruction

public final class VideoEffectsRenderPlan: @unchecked Sendable {
  public let sourceTrackID: CMPersistentTrackID
  public let preferredTransform: CGAffineTransform
  public let outputSize: EvenSize
  public let stageLayout: VideoStageLayoutSpec
  public let segments: [EvaluatedClipSegmentSpec]
  public let globalEffects: TranscodeGlobalEffectsSpec
  public let effects: [TranscodeEffectSpec]
  public let telemetry: ParsedTelemetry
  public let smoothedCursorTrack: [SmoothedCursorSample]
  public let frameDurationMs: Double
  public let backdropImage: CIImage
  public let innerFrameMaskImage: CIImage?
  public let ciContext: CIContext
  public let colorSpace: CGColorSpace

  public init(
    sourceTrackID: CMPersistentTrackID,
    naturalSize: CGSize,
    preferredTransform: CGAffineTransform,
    outputSize: EvenSize,
    globalEffects: TranscodeGlobalEffectsSpec,
    clips: [TranscodeClipSpec],
    effects: [TranscodeEffectSpec],
    telemetry: ParsedTelemetry,
    frameDurationMs: Double = 0.0,
    segments: [EvaluatedClipSegmentSpec]? = nil
  ) {
    self.sourceTrackID = sourceTrackID
    self.preferredTransform = preferredTransform
    self.outputSize = outputSize
    self.globalEffects = globalEffects
    self.effects = effects
    self.telemetry = telemetry
    self.frameDurationMs = frameDurationMs.isFinite && frameDurationMs > 0 ? frameDurationMs : 0.0
    self.segments = segments ?? VideoEffectsEvaluator.buildTimelineSegments(clips: clips)

    let transformedRect = CGRect(origin: .zero, size: naturalSize).applying(preferredTransform)
    let srcW = max(16.0, abs(Double(transformedRect.width)))
    let srcH = max(16.0, abs(Double(transformedRect.height)))
    let baseStage = VideoEffectsEvaluator.computeStageLayout(
      sourceWidth: srcW,
      sourceHeight: srcH,
      backdrop: globalEffects.backdrop,
      aspectRatio: globalEffects.aspectRatio
    )
    self.stageLayout = VideoEffectsEvaluator.scaledStageLayout(baseStage, to: outputSize)

    let effectiveSmoothing =
      globalEffects.cursor.mode == "native-position" ? "none" : globalEffects.cursor.smoothing
    self.smoothedCursorTrack = VideoEffectsEvaluator.buildSmoothedCursorTrack(
      samples: telemetry.cursorSamples,
      smoothing: effectiveSmoothing,
      clicks: telemetry.clicks
    )

    let cs = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
    self.colorSpace = cs

    if let device = MTLCreateSystemDefaultDevice() {
      self.ciContext = CIContext(
        mtlDevice: device,
        options: [
          .workingColorSpace: cs,
          .outputColorSpace: cs,
          .cacheIntermediates: false,
        ]
      )
    } else {
      self.ciContext = CIContext(
        options: [
          .workingColorSpace: cs,
          .outputColorSpace: cs,
          .cacheIntermediates: false,
        ]
      )
    }

    self.backdropImage = VideoEffectsRenderPlan.renderStaticBackdrop(
      stage: self.stageLayout,
      backdrop: globalEffects.backdrop,
      colorSpace: cs
    )
    self.innerFrameMaskImage = VideoEffectsRenderPlan.renderInnerMask(
      stage: self.stageLayout,
      colorSpace: cs
    )
  }

  private static func parseHexColor(_ hex: String) -> (r: CGFloat, g: CGFloat, b: CGFloat, a: CGFloat) {
    let trimmed = hex.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if trimmed == "transparent" || trimmed.isEmpty {
      return (0.04, 0.04, 0.04, 1.0)
    }
    let clean = trimmed.hasPrefix("#") ? String(trimmed.dropFirst()) : trimmed
    guard clean.count == 6, let val = UInt32(clean, radix: 16) else {
      return (0.08, 0.08, 0.09, 1.0)
    }
    return (
      CGFloat((val >> 16) & 0xFF) / 255.0,
      CGFloat((val >> 8) & 0xFF) / 255.0,
      CGFloat(val & 0xFF) / 255.0,
      1.0
    )
  }

  private static func renderStaticBackdrop(
    stage: VideoStageLayoutSpec,
    backdrop: TranscodeBackdropSpec,
    colorSpace: CGColorSpace
  ) -> CIImage {
    let w = stage.stageWidth
    let h = stage.stageHeight
    guard let ctx = CGContext(
      data: nil,
      width: w,
      height: h,
      bitsPerComponent: 8,
      bytesPerRow: w * 4,
      space: colorSpace,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
    ) else {
      return CIImage(color: CIColor.black).cropped(to: CGRect(x: 0, y: 0, width: w, height: h))
    }

    // Flip to top-left origin to match stageLayout coordinates
    ctx.translateBy(x: 0, y: CGFloat(h))
    ctx.scaleBy(x: 1, y: -1)

    let bg = parseHexColor(backdrop.background)
    ctx.setFillColor(red: bg.r, green: bg.g, blue: bg.b, alpha: 1.0)
    ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))

    if backdrop.preset != "none" && backdrop.shadow {
      ctx.saveGState()
      let vr = stage.videoFrameRect
      let r = CGFloat(min(stage.innerRadius, Double(min(vr.width, vr.height)) / 2.0))
      let path = CGPath(roundedRect: vr, cornerWidth: r, cornerHeight: r, transform: nil)
      let shadowBlur = max(12.0, CGFloat(stage.padding) * 0.75)
      let shadowOffset = max(4.0, CGFloat(stage.padding) * 0.25)
      ctx.setShadow(
        offset: CGSize(width: 0, height: -shadowOffset),
        blur: shadowBlur,
        color: CGColor(colorSpace: colorSpace, components: [0, 0, 0, 0.42])
      )
      ctx.setFillColor(red: 0.05, green: 0.05, blue: 0.06, alpha: 1.0)
      ctx.addPath(path)
      ctx.fillPath()
      ctx.restoreGState()
    }

    guard let cgImg = ctx.makeImage() else {
      return CIImage(color: CIColor.black).cropped(to: CGRect(x: 0, y: 0, width: w, height: h))
    }
    return CIImage(cgImage: cgImg)
  }

  private static func renderInnerMask(
    stage: VideoStageLayoutSpec,
    colorSpace: CGColorSpace
  ) -> CIImage? {
    guard stage.innerRadius > 0.5 else { return nil }
    let w = stage.stageWidth
    let h = stage.stageHeight
    guard let ctx = CGContext(
      data: nil,
      width: w,
      height: h,
      bitsPerComponent: 8,
      bytesPerRow: w * 4,
      space: colorSpace,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
    ) else {
      return nil
    }
    ctx.translateBy(x: 0, y: CGFloat(h))
    ctx.scaleBy(x: 1, y: -1)
    ctx.clear(CGRect(x: 0, y: 0, width: w, height: h))

    let vr = stage.videoFrameRect
    let r = CGFloat(min(stage.innerRadius, Double(min(vr.width, vr.height)) / 2.0))
    let path = CGPath(roundedRect: vr, cornerWidth: r, cornerHeight: r, transform: nil)
    ctx.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
    ctx.addPath(path)
    ctx.fillPath()

    guard let cgImg = ctx.makeImage() else { return nil }
    return CIImage(cgImage: cgImg)
  }
}

public final class VideoEffectsCompositionInstruction: NSObject, AVVideoCompositionInstructionProtocol, @unchecked Sendable {
  public let timeRange: CMTimeRange
  public let enablePostProcessing: Bool = false
  public let containsTweening: Bool = true
  public let requiredSourceTrackIDs: [NSValue]?
  public let passthroughTrackID: CMPersistentTrackID = kCMPersistentTrackID_Invalid
  public let plan: VideoEffectsRenderPlan

  public init(timeRange: CMTimeRange, plan: VideoEffectsRenderPlan) {
    self.timeRange = timeRange
    self.plan = plan
    self.requiredSourceTrackIDs = [NSNumber(value: plan.sourceTrackID)]
    super.init()
  }
}

// MARK: - AVVideoCompositing Metal/CoreImage + CoreGraphics Compositor

public final class VideoEffectsCompositor: NSObject, AVVideoCompositing, @unchecked Sendable {
  public var sourcePixelBufferAttributes: [String: any Sendable]? {
    [
      kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
    ]
  }

  public var requiredPixelBufferAttributesForRenderContext: [String: any Sendable] {
    [
      kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
    ]
  }

  private let renderQueue = DispatchQueue(label: "com.snap.helper.compositor.render", qos: .userInitiated)
  private var renderContext: AVVideoCompositionRenderContext?

  public func renderContextChanged(_ newRenderContext: AVVideoCompositionRenderContext) {
    renderQueue.sync {
      self.renderContext = newRenderContext
    }
  }

  public func startRequest(_ asyncVideoCompositionRequest: AVAsynchronousVideoCompositionRequest) {
    renderQueue.async { [weak self] in
      guard let self else { return }
      autoreleasepool {
        self.processRequest(asyncVideoCompositionRequest)
      }
    }
  }

  public func cancelAllPendingVideoCompositionRequests() {}

  private func processRequest(_ request: AVAsynchronousVideoCompositionRequest) {
    guard let instruction = request.videoCompositionInstruction as? VideoEffectsCompositionInstruction else {
      request.finish(with: TranscodeError.readerFailed("Unexpected video composition instruction"))
      return
    }
    let plan = instruction.plan
    guard let sourceBuffer = request.sourceFrame(byTrackID: plan.sourceTrackID) else {
      request.finish(with: TranscodeError.readerFailed("Missing source frame for track \(plan.sourceTrackID)"))
      return
    }
    guard let destBuffer = request.renderContext.newPixelBuffer() else {
      request.finish(with: TranscodeError.writerFailed("Unable to allocate output pixel buffer"))
      return
    }

    let timelineMs = max(0.0, CMTimeGetSeconds(request.compositionTime) * 1000.0)
    let evaluated = VideoEffectsEvaluator.evaluateFrame(
      timelineMs: timelineMs,
      segments: plan.segments,
      stage: plan.stageLayout,
      globalEffects: plan.globalEffects,
      effects: plan.effects,
      telemetry: plan.telemetry,
      smoothedTrack: plan.smoothedCursorTrack,
      frameDurationMs: plan.frameDurationMs
    )

    let finalImage = Self.composeCIImage(
      sourceBuffer: sourceBuffer,
      plan: plan,
      evaluated: evaluated
    )

    let bounds = CGRect(x: 0, y: 0, width: plan.outputSize.width, height: plan.outputSize.height)
    plan.ciContext.render(
      finalImage,
      to: destBuffer,
      bounds: bounds,
      colorSpace: plan.colorSpace
    )

    request.finish(withComposedVideoFrame: destBuffer)
  }

  private static func composeCIImage(
    sourceBuffer: CVPixelBuffer,
    plan: VideoEffectsRenderPlan,
    evaluated: EvaluatedEffectFrame
  ) -> CIImage {
    // 1. Upright source CIImage normalized to origin (0, 0)
    var video = CIImage(cvPixelBuffer: sourceBuffer)
    if !plan.preferredTransform.isIdentity {
      // Convert Quartz/AVFoundation top-left preferredTransform to upright extent
      let transformed = video.transformed(by: plan.preferredTransform)
      let shift = CGAffineTransform(
        translationX: -transformed.extent.origin.x,
        y: -transformed.extent.origin.y
      )
      video = transformed.transformed(by: shift)
    }

    let srcW = max(1.0, Double(video.extent.width))
    let srcH = max(1.0, Double(video.extent.height))
    let videoExtent = CGRect(x: 0, y: 0, width: srcW, height: srcH)

    // 2. Layer 3: Privacy Redactions strictly in source video space BEFORE camera zoom
    for redactItem in evaluated.redacts {
      guard let normRect = redactItem.block.rect else { continue }
      let rx = min(max(normRect.x, 0.0), 1.0)
      let ry = min(max(normRect.y, 0.0), 1.0)
      let rw = min(max(normRect.width, 0.005), 1.0 - rx)
      let rh = min(max(normRect.height, 0.005), 1.0 - ry)

      // Top-left normalized -> CoreImage bottom-left pixel rect
      let ciRect = CGRect(
        x: rx * srcW,
        y: (1.0 - ry - rh) * srcH,
        width: rw * srcW,
        height: rh * srcH
      ).intersection(videoExtent)
      guard ciRect.width >= 1.0, ciRect.height >= 1.0 else { continue }

      let mode = redactItem.block.mode ?? "blur"
      let intensity = max(4.0, redactItem.block.intensity ?? 16.0)
      let resScale = max(0.5, srcW / 1280.0)

      let patch: CIImage
      switch mode {
      case "solid":
        patch = CIImage(color: CIColor(red: 0.09, green: 0.09, blue: 0.09, alpha: 1.0))
          .cropped(to: ciRect)
      case "mosaic":
        let scale = max(4.0, intensity * resScale)
        if let filter = CIFilter(name: "CIPixellate") {
          filter.setValue(video.clampedToExtent(), forKey: kCIInputImageKey)
          filter.setValue(scale, forKey: kCIInputScaleKey)
          filter.setValue(CIVector(x: ciRect.midX, y: ciRect.midY), forKey: kCIInputCenterKey)
          patch = (filter.outputImage ?? video).cropped(to: ciRect)
        } else {
          patch = CIImage(color: CIColor(red: 0.09, green: 0.09, blue: 0.09, alpha: 1.0)).cropped(to: ciRect)
        }
      default:
        let radius = max(4.0, intensity * resScale)
        if let filter = CIFilter(name: "CIGaussianBlur") {
          filter.setValue(video.clampedToExtent(), forKey: kCIInputImageKey)
          filter.setValue(radius, forKey: kCIInputRadiusKey)
          patch = (filter.outputImage ?? video).cropped(to: ciRect)
        } else {
          patch = video.cropped(to: ciRect)
        }
      }
      video = patch.composited(over: video)
    }

    // 3. Layer 2: Camera zoom crop + scale into stage videoFrameRect
    let crop = evaluated.camera.cropRect
    let ciCrop = CGRect(
      x: Double(crop.origin.x) * srcW,
      y: (1.0 - Double(crop.origin.y) - Double(crop.height)) * srcH,
      width: max(1.0, Double(crop.width) * srcW),
      height: max(1.0, Double(crop.height) * srcH)
    ).intersection(videoExtent)

    let vr = evaluated.stage.videoFrameRect
    let stageH = Double(evaluated.stage.stageHeight)
    let stageW = Double(evaluated.stage.stageWidth)
    let ciFrameOriginX = Double(vr.origin.x)
    let ciFrameOriginY = stageH - Double(vr.origin.y) - Double(vr.height)

    let scaleX = Double(vr.width) / max(1.0, Double(ciCrop.width))
    let scaleY = Double(vr.height) / max(1.0, Double(ciCrop.height))

    var framedVideo = video
      .cropped(to: ciCrop)
      .transformed(by: CGAffineTransform(translationX: -ciCrop.origin.x, y: -ciCrop.origin.y))
      .transformed(by: CGAffineTransform(scaleX: scaleX, y: scaleY))
      .transformed(by: CGAffineTransform(translationX: ciFrameOriginX, y: ciFrameOriginY))
      .cropped(to: CGRect(x: ciFrameOriginX, y: ciFrameOriginY, width: Double(vr.width), height: Double(vr.height)))

    if evaluated.clipFadeAlpha < 0.999 {
      let alphaVec = CIVector(x: 0, y: 0, z: 0, w: CGFloat(evaluated.clipFadeAlpha))
      if let alphaFilter = CIFilter(name: "CIColorMatrix") {
        alphaFilter.setValue(framedVideo, forKey: kCIInputImageKey)
        alphaFilter.setValue(alphaVec, forKey: "inputAVector")
        if let out = alphaFilter.outputImage {
          framedVideo = out
        }
      }
    }

    // Apply inner rounded-rect mask over Layer 1 Backdrop
    var stageImage: CIImage
    if let mask = plan.innerFrameMaskImage,
       let blend = CIFilter(name: "CIBlendWithAlphaMask")
    {
      blend.setValue(framedVideo, forKey: kCIInputImageKey)
      blend.setValue(plan.backdropImage, forKey: kCIInputBackgroundImageKey)
      blend.setValue(mask, forKey: kCIInputMaskImageKey)
      stageImage = blend.outputImage ?? framedVideo.composited(over: plan.backdropImage)
    } else {
      stageImage = framedVideo.composited(over: plan.backdropImage)
    }

    // 4. Layers 4, 5, 6, 7: Spotlight, Callouts, Vector Cursor, Click Ripples & Keystroke Pills
    let hasVectorOverlays =
      !evaluated.spotlights.isEmpty ||
      !evaluated.callouts.isEmpty ||
      evaluated.cursor.visible ||
      !evaluated.keystrokes.isEmpty

    if hasVectorOverlays,
       let overlayCI = renderVectorOverlay(evaluated: evaluated, plan: plan)
    {
      stageImage = overlayCI.composited(over: stageImage)
    }

    return stageImage.cropped(to: CGRect(x: 0, y: 0, width: stageW, height: stageH))
  }

  // MARK: - CoreGraphics Vector Overlay Renderer (Top-Left Origin Matching Canvas2D)

  private struct InkPaletteEntry {
    let r: CGFloat
    let g: CGFloat
    let b: CGFloat
    let haloR: CGFloat
    let haloG: CGFloat
    let haloB: CGFloat
    let haloA: CGFloat
    let fgR: CGFloat
    let fgG: CGFloat
    let fgB: CGFloat
  }

  private static func inkEntry(_ id: String?) -> InkPaletteEntry {
    switch id ?? "crimson" {
    case "amber":
      return InkPaletteEntry(r: 0.961, g: 0.620, b: 0.043, haloR: 0.067, haloG: 0.067, haloB: 0.075, haloA: 0.62, fgR: 0.09, fgG: 0.09, fgB: 0.09)
    case "emerald":
      return InkPaletteEntry(r: 0.063, g: 0.725, b: 0.506, haloR: 0.067, haloG: 0.067, haloB: 0.075, haloA: 0.62, fgR: 1, fgG: 1, fgB: 1)
    case "cobalt":
      return InkPaletteEntry(r: 0.145, g: 0.388, b: 0.922, haloR: 0.067, haloG: 0.067, haloB: 0.075, haloA: 0.62, fgR: 1, fgG: 1, fgB: 1)
    case "violet":
      return InkPaletteEntry(r: 0.545, g: 0.361, b: 0.965, haloR: 0.067, haloG: 0.067, haloB: 0.075, haloA: 0.62, fgR: 1, fgG: 1, fgB: 1)
    case "obsidian":
      return InkPaletteEntry(r: 0.090, g: 0.090, b: 0.090, haloR: 0.98, haloG: 0.98, haloB: 0.98, haloA: 0.88, fgR: 1, fgG: 1, fgB: 1)
    case "chalk":
      return InkPaletteEntry(r: 0.980, g: 0.980, b: 0.980, haloR: 0.067, haloG: 0.067, haloB: 0.075, haloA: 0.72, fgR: 0.09, fgG: 0.09, fgB: 0.09)
    default: // crimson
      return InkPaletteEntry(r: 0.898, g: 0.282, b: 0.302, haloR: 0.067, haloG: 0.067, haloB: 0.075, haloA: 0.62, fgR: 1, fgG: 1, fgB: 1)
    }
  }

  private static func renderVectorOverlay(
    evaluated: EvaluatedEffectFrame,
    plan: VideoEffectsRenderPlan
  ) -> CIImage? {
    let w = evaluated.stage.stageWidth
    let h = evaluated.stage.stageHeight
    guard let ctx = CGContext(
      data: nil,
      width: w,
      height: h,
      bitsPerComponent: 8,
      bytesPerRow: w * 4,
      space: plan.colorSpace,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
    ) else {
      return nil
    }

    // Flip to top-left origin so all CG drawing matches Canvas2D exactly
    ctx.translateBy(x: 0, y: CGFloat(h))
    ctx.scaleBy(x: 1, y: -1)
    ctx.clear(CGRect(x: 0, y: 0, width: w, height: h))

    // Clip all video-space overlays strictly inside inner rounded video frame
    let vr = evaluated.stage.videoFrameRect
    let innerR = CGFloat(min(evaluated.stage.innerRadius, Double(min(vr.width, vr.height)) / 2.0))
    let framePath = CGPath(roundedRect: vr, cornerWidth: innerR, cornerHeight: innerR, transform: nil)
    ctx.saveGState()
    ctx.addPath(framePath)
    ctx.clip()

    // Layer 4: Spotlights (evenodd cutout)
    if !evaluated.spotlights.isEmpty {
      var maxDim = 0.0
      let combinedPath = CGMutablePath()
      combinedPath.addRect(vr)
      for item in evaluated.spotlights {
        guard let rect = item.block.rect else { continue }
        let dim = min(max(item.block.dimOpacity ?? 0.58, 0.1), 0.92) * item.opacity
        maxDim = max(maxDim, dim)
        let tl = VideoEffectsEvaluator.sourceNormToStage(
          nx: rect.x, ny: rect.y, stage: evaluated.stage, camera: evaluated.camera
        )
        let br = VideoEffectsEvaluator.sourceNormToStage(
          nx: rect.x + rect.width, ny: rect.y + rect.height, stage: evaluated.stage, camera: evaluated.camera
        )
        let hole = CGRect(x: tl.x, y: tl.y, width: max(1, br.x - tl.x), height: max(1, br.y - tl.y))
        let holeR = min(CGFloat(item.block.radius ?? 8.0), min(hole.width, hole.height) / 2.0)
        combinedPath.addRoundedRect(in: hole, cornerWidth: holeR, cornerHeight: holeR)
      }
      if maxDim > 0.005 {
        ctx.saveGState()
        ctx.addPath(combinedPath)
        ctx.setFillColor(red: 0, green: 0, blue: 0, alpha: CGFloat(maxDim))
        ctx.fillPath(using: .evenOdd)
        ctx.restoreGState()
      }
    }

    // Layer 5: Vector Callouts
    let stageScale = Double(vr.width) / max(1.0, Double(evaluated.stage.sourceWidth) * Double(evaluated.camera.cropRect.width))
    for callout in evaluated.callouts {
      guard let ann = callout.block.annotation else { continue }
      ctx.saveGState()
      ctx.setAlpha(CGFloat(callout.opacity))
      drawCalloutAnnotation(ctx: ctx, ann: ann, stage: evaluated.stage, camera: evaluated.camera, stageScale: stageScale)
      ctx.restoreGState()
    }

    // Layer 6: Click Ripples & High-DPI Vector Cursor
    if evaluated.cursor.visible {
      let unit = max(0.75, min(2.4, Double(vr.width) / 1280.0))
      for ripple in evaluated.cursor.ripples {
        let pt = VideoEffectsEvaluator.sourceNormToStage(
          nx: ripple.x, ny: ripple.y, stage: evaluated.stage, camera: evaluated.camera
        )
        let ease = 1.0 - pow(1.0 - ripple.progress, 3.0)
        let alpha = max(0.0, 0.85 * (1.0 - ripple.progress))
        let radius = CGFloat((6.0 + 26.0 * ease) * unit)
        let isRight = ripple.button == "right"

        ctx.saveGState()
        if plan.globalEffects.cursor.clickRipple == "pulse" {
          ctx.setFillColor(
            red: isRight ? 0.96 : 0.98,
            green: isRight ? 0.62 : 0.98,
            blue: isRight ? 0.04 : 1.0,
            alpha: CGFloat(alpha * 0.28)
          )
          ctx.fillEllipse(in: CGRect(x: pt.x - radius, y: pt.y - radius, width: radius * 2, height: radius * 2))
        }
        ctx.setStrokeColor(
          red: isRight ? 0.96 : 1.0,
          green: isRight ? 0.62 : 1.0,
          blue: isRight ? 0.04 : 1.0,
          alpha: CGFloat(alpha)
        )
        ctx.setLineWidth(CGFloat(2.2 * unit))
        ctx.strokeEllipse(in: CGRect(x: pt.x - radius, y: pt.y - radius, width: radius * 2, height: radius * 2))
        ctx.restoreGState()
      }

      if evaluated.cursor.alpha > 0.005 {
        let pt = VideoEffectsEvaluator.sourceNormToStage(
          nx: evaluated.cursor.x, ny: evaluated.cursor.y, stage: evaluated.stage, camera: evaluated.camera
        )
        drawVectorCursor(
          ctx: ctx,
          at: pt,
          shape: evaluated.cursor.shape,
          scale: CGFloat(evaluated.cursor.scale * unit),
          alpha: CGFloat(evaluated.cursor.alpha),
          colorSpace: plan.colorSpace
        )
      }
    }

    // Layer 7: Keystroke Overlay Pills anchored to bottom of stage video frame
    if !evaluated.keystrokes.isEmpty {
      let unit = CGFloat(max(0.75, min(2.0, Double(vr.width) / 1280.0)))
      let fontSize = 14.0 * unit
      let padX = 11.0 * unit
      let pillH = 28.0 * unit
      let gap = 7.0 * unit
      let margin = 18.0 * unit
      let measurements = evaluated.keystrokes.map { item -> (EvaluatedKeystrokePillSpec, CGFloat) in
        let sz = measureText(text: item.label, fontSize: fontSize, bold: true, mono: true)
        return (item, max(pillH, sz.width + padX * 2.0))
      }
      let totalW = measurements.reduce(CGFloat(0)) { $0 + $1.1 } + gap * CGFloat(max(0, measurements.count - 1))
      let pos = plan.globalEffects.keystrokes?.position ?? "bottom-center"
      var curX: CGFloat
      if pos == "bottom-left" {
        curX = vr.minX + margin
      } else if pos == "bottom-right" {
        curX = vr.maxX - margin - totalW
      } else {
        curX = vr.midX - totalW / 2.0
      }
      let pillY = vr.maxY - margin - pillH

      for (item, pillW) in measurements {
        let pillRect = CGRect(x: curX, y: pillY, width: pillW, height: pillH)
        let pillPath = CGPath(roundedRect: pillRect, cornerWidth: 7.5 * unit, cornerHeight: 7.5 * unit, transform: nil)
        ctx.saveGState()
        ctx.setAlpha(CGFloat(item.alpha))
        ctx.addPath(pillPath)
        ctx.setFillColor(red: 0.06, green: 0.06, blue: 0.07, alpha: 0.88)
        ctx.fillPath()
        ctx.addPath(pillPath)
        ctx.setStrokeColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 0.22)
        ctx.setLineWidth(1.0 * unit)
        ctx.strokePath()
        drawCenteredText(
          ctx: ctx,
          text: item.label,
          center: CGPoint(x: pillRect.midX, y: pillRect.midY),
          fontSize: fontSize,
          bold: true,
          mono: true,
          color: CGColor(red: 0.98, green: 0.98, blue: 0.99, alpha: 1.0)
        )
        ctx.restoreGState()
        curX += pillW + gap
      }
    }

    ctx.restoreGState()

    guard let cgImage = ctx.makeImage() else { return nil }
    return CIImage(cgImage: cgImage)
  }

  private static func mapSourcePoint(
    _ p: PointPayload,
    stage: VideoStageLayoutSpec,
    camera: EvaluatedCameraSpec
  ) -> CGPoint {
    VideoEffectsEvaluator.sourceNormToStage(
      nx: p.x / max(1.0, Double(stage.sourceWidth)),
      ny: p.y / max(1.0, Double(stage.sourceHeight)),
      stage: stage,
      camera: camera
    )
  }

  private static func drawCalloutAnnotation(
    ctx: CGContext,
    ann: TranscodeAnnotationPayload,
    stage: VideoStageLayoutSpec,
    camera: EvaluatedCameraSpec,
    stageScale: Double
  ) {
    let ink = inkEntry(ann.ink)
    let lineW = CGFloat(max(1.5, (ann.strokeWidth ?? 3.0) * stageScale))
    let useHalo = ann.halo ?? true
    ctx.setLineCap(.round)
    ctx.setLineJoin(.round)

    switch ann.type {
    case "rect":
      guard let r = ann.rect else { return }
      let tl = mapSourcePoint(PointPayload(x: r.x, y: r.y), stage: stage, camera: camera)
      let br = mapSourcePoint(PointPayload(x: r.x + r.width, y: r.y + r.height), stage: stage, camera: camera)
      let box = CGRect(x: tl.x, y: tl.y, width: max(1, br.x - tl.x), height: max(1, br.y - tl.y))
      let rad = min(CGFloat((ann.radius ?? 6.0) * stageScale), min(box.width, box.height) / 2.0)
      let path = CGPath(roundedRect: box, cornerWidth: rad, cornerHeight: rad, transform: nil)
      if let fillOp = ann.fillOpacity, fillOp > 0.005 {
        ctx.setFillColor(red: ink.r, green: ink.g, blue: ink.b, alpha: CGFloat(fillOp))
        ctx.addPath(path)
        ctx.fillPath()
      }
      if useHalo {
        ctx.setStrokeColor(red: ink.haloR, green: ink.haloG, blue: ink.haloB, alpha: ink.haloA)
        ctx.setLineWidth(lineW + 2.5)
        ctx.addPath(path)
        ctx.strokePath()
      }
      ctx.setStrokeColor(red: ink.r, green: ink.g, blue: ink.b, alpha: 1.0)
      ctx.setLineWidth(lineW)
      ctx.addPath(path)
      ctx.strokePath()

    case "ellipse":
      guard let r = ann.rect else { return }
      let tl = mapSourcePoint(PointPayload(x: r.x, y: r.y), stage: stage, camera: camera)
      let br = mapSourcePoint(PointPayload(x: r.x + r.width, y: r.y + r.height), stage: stage, camera: camera)
      let box = CGRect(x: tl.x, y: tl.y, width: max(1, br.x - tl.x), height: max(1, br.y - tl.y))
      if useHalo {
        ctx.setStrokeColor(red: ink.haloR, green: ink.haloG, blue: ink.haloB, alpha: ink.haloA)
        ctx.setLineWidth(lineW + 2.5)
        ctx.strokeEllipse(in: box)
      }
      ctx.setStrokeColor(red: ink.r, green: ink.g, blue: ink.b, alpha: 1.0)
      ctx.setLineWidth(lineW)
      ctx.strokeEllipse(in: box)

    case "line", "arrow":
      guard let start = ann.start, let end = ann.end else { return }
      let p0 = mapSourcePoint(start, stage: stage, camera: camera)
      let p1 = mapSourcePoint(end, stage: stage, camera: camera)
      let path = CGMutablePath()
      path.move(to: p0)
      path.addLine(to: p1)
      if ann.type == "arrow" {
        let angle = atan2(p1.y - p0.y, p1.x - p0.x)
        let headLen = max(10.0, lineW * 4.0)
        let wing = CGFloat.pi / 6.0
        let left = CGPoint(x: p1.x - headLen * cos(angle - wing), y: p1.y - headLen * sin(angle - wing))
        let right = CGPoint(x: p1.x - headLen * cos(angle + wing), y: p1.y - headLen * sin(angle + wing))
        path.move(to: left)
        path.addLine(to: p1)
        path.addLine(to: right)
      }
      if useHalo {
        ctx.setStrokeColor(red: ink.haloR, green: ink.haloG, blue: ink.haloB, alpha: ink.haloA)
        ctx.setLineWidth(lineW + 2.5)
        ctx.addPath(path)
        ctx.strokePath()
      }
      ctx.setStrokeColor(red: ink.r, green: ink.g, blue: ink.b, alpha: 1.0)
      ctx.setLineWidth(lineW)
      ctx.addPath(path)
      ctx.strokePath()

    case "freehand":
      guard let points = ann.points, points.count >= 2 else { return }
      let path = CGMutablePath()
      let first = mapSourcePoint(points[0], stage: stage, camera: camera)
      path.move(to: first)
      for pt in points.dropFirst() {
        path.addLine(to: mapSourcePoint(pt, stage: stage, camera: camera))
      }
      let isHighlighter = ann.highlighter ?? false
      let strokeW = isHighlighter ? lineW * 3.5 : lineW
      if useHalo && !isHighlighter {
        ctx.setStrokeColor(red: ink.haloR, green: ink.haloG, blue: ink.haloB, alpha: ink.haloA)
        ctx.setLineWidth(strokeW + 2.5)
        ctx.addPath(path)
        ctx.strokePath()
      }
      ctx.setStrokeColor(red: ink.r, green: ink.g, blue: ink.b, alpha: isHighlighter ? 0.36 : 1.0)
      ctx.setLineWidth(strokeW)
      ctx.addPath(path)
      ctx.strokePath()

    case "step":
      guard let pos = ann.position else { return }
      let c = mapSourcePoint(pos, stage: stage, camera: camera)
      let rad = CGFloat(13.0 * stageScale)
      let box = CGRect(x: c.x - rad, y: c.y - rad, width: rad * 2, height: rad * 2)
      if useHalo {
        ctx.setFillColor(red: ink.haloR, green: ink.haloG, blue: ink.haloB, alpha: ink.haloA)
        ctx.fillEllipse(in: box.insetBy(dx: -2, dy: -2))
      }
      ctx.setFillColor(red: ink.r, green: ink.g, blue: ink.b, alpha: 1.0)
      ctx.fillEllipse(in: box)
      let label = "\(ann.stepNumber ?? 1)"
      drawCenteredText(
        ctx: ctx,
        text: label,
        center: c,
        fontSize: max(10.0, CGFloat(13.0 * stageScale)),
        bold: true,
        mono: false,
        color: CGColor(red: ink.fgR, green: ink.fgG, blue: ink.fgB, alpha: 1.0)
      )

    case "text":
      guard let pos = ann.position, let text = ann.text, !text.isEmpty else { return }
      let pt = mapSourcePoint(pos, stage: stage, camera: camera)
      let fontSize = max(11.0, CGFloat((ann.fontSize ?? 16.0) * stageScale))
      let mono = ann.fontFamily == "mono"
      let withPill = ann.withPill ?? true
      let textSize = measureText(text: text, fontSize: fontSize, bold: true, mono: mono)
      let padX = CGFloat(8.0 * stageScale)
      let padY = CGFloat(4.0 * stageScale)

      if withPill {
        let pillRect = CGRect(
          x: pt.x,
          y: pt.y,
          width: textSize.width + padX * 2,
          height: textSize.height + padY * 2
        )
        let pillPath = CGPath(roundedRect: pillRect, cornerWidth: 6, cornerHeight: 6, transform: nil)
        ctx.setFillColor(red: ink.r, green: ink.g, blue: ink.b, alpha: 0.96)
        ctx.addPath(pillPath)
        ctx.fillPath()
        drawCenteredText(
          ctx: ctx,
          text: text,
          center: CGPoint(x: pillRect.midX, y: pillRect.midY),
          fontSize: fontSize,
          bold: true,
          mono: mono,
          color: CGColor(red: ink.fgR, green: ink.fgG, blue: ink.fgB, alpha: 1.0)
        )
      } else {
        drawCenteredText(
          ctx: ctx,
          text: text,
          center: CGPoint(x: pt.x + textSize.width / 2, y: pt.y + textSize.height / 2),
          fontSize: fontSize,
          bold: true,
          mono: mono,
          color: CGColor(red: ink.r, green: ink.g, blue: ink.b, alpha: 1.0)
        )
      }

    default:
      break
    }
  }

  private static func measureText(text: String, fontSize: CGFloat, bold: Bool, mono: Bool) -> CGSize {
    let fontName = mono ? "Menlo-Bold" : (bold ? "HelveticaNeue-Bold" : "HelveticaNeue")
    let font = CTFontCreateWithName(fontName as CFString, fontSize, nil)
    let attr = NSAttributedString(string: text, attributes: [kCTFontAttributeName as NSAttributedString.Key: font])
    let line = CTLineCreateWithAttributedString(attr)
    var ascent: CGFloat = 0
    var descent: CGFloat = 0
    var leading: CGFloat = 0
    let width = CGFloat(CTLineGetTypographicBounds(line, &ascent, &descent, &leading))
    return CGSize(width: max(8, width), height: max(fontSize, ascent + descent))
  }

  private static func drawCenteredText(
    ctx: CGContext,
    text: String,
    center: CGPoint,
    fontSize: CGFloat,
    bold: Bool,
    mono: Bool,
    color: CGColor
  ) {
    let fontName = mono ? "Menlo-Bold" : (bold ? "HelveticaNeue-Bold" : "HelveticaNeue")
    let font = CTFontCreateWithName(fontName as CFString, fontSize, nil)
    let attr = NSAttributedString(
      string: text,
      attributes: [
        kCTFontAttributeName as NSAttributedString.Key: font,
        kCTForegroundColorAttributeName as NSAttributedString.Key: color,
      ]
    )
    let line = CTLineCreateWithAttributedString(attr)
    var ascent: CGFloat = 0
    var descent: CGFloat = 0
    var leading: CGFloat = 0
    let width = CGFloat(CTLineGetTypographicBounds(line, &ascent, &descent, &leading))

    ctx.saveGState()
    // Flip locally back upright for CoreText glyph drawing
    ctx.translateBy(x: center.x - width / 2.0, y: center.y + (ascent - descent) / 2.0)
    ctx.scaleBy(x: 1, y: -1)
    ctx.textMatrix = .identity
    ctx.textPosition = .zero
    CTLineDraw(line, ctx)
    ctx.restoreGState()
  }

  private static func drawVectorCursor(
    ctx: CGContext,
    at point: CGPoint,
    shape: String,
    scale: CGFloat,
    alpha: CGFloat,
    colorSpace: CGColorSpace
  ) {
    ctx.saveGState()
    ctx.setAlpha(alpha)
    ctx.translateBy(x: point.x, y: point.y)
    ctx.scaleBy(x: scale, y: scale)
    ctx.setShadow(
      offset: CGSize(width: 0, height: -1.5),
      blur: 3.0,
      color: CGColor(colorSpace: colorSpace, components: [0, 0, 0, 0.42])
    )

    if shape == "ibeam" {
      let path = CGMutablePath()
      path.move(to: CGPoint(x: -4, y: -9))
      path.addLine(to: CGPoint(x: 4, y: -9))
      path.move(to: CGPoint(x: 0, y: -9))
      path.addLine(to: CGPoint(x: 0, y: 9))
      path.move(to: CGPoint(x: -4, y: 9))
      path.addLine(to: CGPoint(x: 4, y: 9))
      ctx.setLineCap(.round)
      ctx.setStrokeColor(red: 1, green: 1, blue: 1, alpha: 1)
      ctx.setLineWidth(3.4)
      ctx.addPath(path)
      ctx.strokePath()
      ctx.setStrokeColor(red: 0.05, green: 0.05, blue: 0.06, alpha: 1)
      ctx.setLineWidth(1.6)
      ctx.addPath(path)
      ctx.strokePath()
    } else if shape == "pointer" {
      let circle = CGRect(x: -6.5, y: -6.5, width: 13, height: 13)
      ctx.setFillColor(red: 0.06, green: 0.06, blue: 0.08, alpha: 0.92)
      ctx.fillEllipse(in: circle)
      ctx.setStrokeColor(red: 1, green: 1, blue: 1, alpha: 0.98)
      ctx.setLineWidth(1.8)
      ctx.strokeEllipse(in: circle)
    } else {
      let path = CGMutablePath()
      path.move(to: CGPoint(x: 0, y: 0))
      path.addLine(to: CGPoint(x: 0, y: 18.2))
      path.addLine(to: CGPoint(x: 4.4, y: 14.2))
      path.addLine(to: CGPoint(x: 7.7, y: 20.6))
      path.addLine(to: CGPoint(x: 10.3, y: 19.3))
      path.addLine(to: CGPoint(x: 7.1, y: 12.9))
      path.addLine(to: CGPoint(x: 13.0, y: 12.5))
      path.closeSubpath()

      ctx.setLineJoin(.round)
      ctx.setFillColor(red: 0.05, green: 0.05, blue: 0.06, alpha: 1.0)
      ctx.setStrokeColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 1.0)
      ctx.setLineWidth(1.6)
      ctx.addPath(path)
      ctx.drawPath(using: .fillStroke)
    }

    ctx.restoreGState()
  }
}
