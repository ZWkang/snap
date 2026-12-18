import type { Point, Rect } from "./geometry";
import {
  computeVideoStageDimensions,
  normalizeVideoClipSpeed,
  timelineMsToSourceTime,
  type CalloutEffectBlock,
  type RedactEffectBlock,
  type SpotlightEffectBlock,
  type VideoClip,
  type VideoProjectDocument,
  type VideoStageLayout,
  type ZoomEffectBlock,
} from "./video-doc";
import {
  EMPTY_VIDEO_TELEMETRY,
  buildSmoothedCursorTrack,
  evaluateActiveKeystrokes,
  sampleCursorAtSourceMs,
  type EvaluatedCursorState,
  type EvaluatedKeystrokePill,
  type SmoothedCursorSample,
  type VideoTelemetryData,
} from "./video-telemetry";

export const CLIP_FADE_IN_DURATION_MS = 200;

export interface EvaluatedCameraState {
  readonly scale: number;
  /** Clamped normalized 0..1 center in source video space */
  readonly centerX: number;
  readonly centerY: number;
  /** Visible normalized 0..1 crop rect inside source video space (never exceeds 0..1) */
  readonly cropRect: Rect;
  readonly activeZoomId: string | null;
}

export interface EvaluatedRedactLayer {
  readonly block: RedactEffectBlock;
  readonly opacity: number;
}

export interface EvaluatedSpotlightLayer {
  readonly block: SpotlightEffectBlock;
  readonly opacity: number;
}

export interface EvaluatedCalloutLayer {
  readonly block: CalloutEffectBlock;
  readonly opacity: number;
}

export interface EvaluatedVideoFrame {
  readonly timelineMs: number;
  readonly clip: VideoClip | null;
  readonly clipIndex: number;
  readonly sourceTimeMs: number;
  readonly clipFadeAlpha: number;
  readonly stage: VideoStageLayout;
  readonly camera: EvaluatedCameraState;
  readonly redacts: readonly EvaluatedRedactLayer[];
  readonly spotlights: readonly EvaluatedSpotlightLayer[];
  readonly callouts: readonly EvaluatedCalloutLayer[];
  readonly cursor: EvaluatedCursorState;
  readonly keystrokes?: readonly EvaluatedKeystrokePill[];
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

/**
 * Deterministic easing curves shared verbatim with Swift `VideoEffectsEvaluator`.
 */
export function evaluateZoomEasing(t: number, easing: "smooth" | "snappy"): number {
  const x = clamp(t, 0, 1);
  if (easing === "snappy") {
    return 1 - (1 - x) * (1 - x) * (1 - x);
  }
  // Cubic ease-in-out
  return x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2;
}

function evaluateFadeOpacity(
  sourceTimeMs: number,
  sourceStartMs: number,
  sourceEndMs: number,
  fadeInMs: number,
  fadeOutMs: number,
  clipSpeed: number,
): number {
  const speed = normalizeVideoClipSpeed(clipSpeed);
  const realDurationMs = Math.max(0, (sourceEndMs - sourceStartMs) / speed);
  if (realDurationMs <= 0) return 0;
  const rawIn = Math.max(0, fadeInMs);
  const rawOut = Math.max(0, fadeOutMs);
  if (rawIn <= 0 && rawOut <= 0) return 1;

  const totalFade = rawIn + rawOut;
  const scale = totalFade > realDurationMs ? realDurationMs / totalFade : 1;
  const effectiveIn = rawIn * scale;
  const effectiveOut = rawOut * scale;

  const realIn = (sourceTimeMs - sourceStartMs) / speed;
  const realOut = (sourceEndMs - sourceTimeMs) / speed;
  if (effectiveIn > 0 && realIn < effectiveIn) {
    return clamp(realIn / effectiveIn, 0, 1);
  }
  if (effectiveOut > 0 && realOut < effectiveOut) {
    return clamp(realOut / effectiveOut, 0, 1);
  }
  return 1;
}

function sampleFollowCursorTarget(
  smoothedTrack: readonly SmoothedCursorSample[],
  sourceTimeMs: number,
): Point | null {
  if (smoothedTrack.length === 0) return null;

  let lo = 0;
  let hi = smoothedTrack.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (smoothedTrack[mid]!.tMs <= sourceTimeMs) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  const a = smoothedTrack[lo]!;
  if (a.inside) {
    const b = smoothedTrack[Math.min(lo + 1, smoothedTrack.length - 1)]!;
    if (b.tMs > a.tMs && sourceTimeMs >= a.tMs && sourceTimeMs <= b.tMs && b.inside) {
      const dt = b.tMs - a.tMs;
      if (dt <= 250) {
        const ratio = (sourceTimeMs - a.tMs) / dt;
        return {
          x: clamp(a.x + (b.x - a.x) * ratio, 0, 1),
          y: clamp(a.y + (b.y - a.y) * ratio, 0, 1),
        };
      }
    }
    return { x: clamp(a.x, 0, 1), y: clamp(a.y, 0, 1) };
  }

  // Never chase clamped off-screen coordinates (e.g. cursor leaving to hit the Stop HUD)
  for (let i = lo - 1; i >= 0; i -= 1) {
    const prev = smoothedTrack[i]!;
    if (prev.inside) {
      return { x: clamp(prev.x, 0, 1), y: clamp(prev.y, 0, 1) };
    }
  }
  return null;
}

export function evaluateCameraZoom(
  zoom: ZoomEffectBlock | null,
  sourceTimeMs: number,
  clipSpeed: number,
  cursorPos: Point | null,
): EvaluatedCameraState {
  if (!zoom || !zoom.enabled || zoom.scale <= 1.001) {
    return {
      scale: 1,
      centerX: 0.5,
      centerY: 0.5,
      cropRect: { x: 0, y: 0, width: 1, height: 1 },
      activeZoomId: null,
    };
  }

  const speed = normalizeVideoClipSpeed(clipSpeed);
  const realDurationMs = Math.max(0, (zoom.sourceEndMs - zoom.sourceStartMs) / speed);
  if (realDurationMs <= 0) {
    return {
      scale: 1,
      centerX: 0.5,
      centerY: 0.5,
      cropRect: { x: 0, y: 0, width: 1, height: 1 },
      activeZoomId: null,
    };
  }

  const realInMs = (sourceTimeMs - zoom.sourceStartMs) / speed;
  const realOutMs = (zoom.sourceEndMs - sourceTimeMs) / speed;
  const rawEnter = Math.max(0, zoom.enterMs);
  const rawExit = Math.max(0, zoom.exitMs);
  const totalRamp = rawEnter + rawExit;
  const rampScale = totalRamp > realDurationMs ? realDurationMs / totalRamp : 1;
  const enterMs = rawEnter * rampScale;
  const exitMs = rawExit * rampScale;

  let progress = 1;
  if (enterMs > 0 && realInMs < enterMs) {
    progress = evaluateZoomEasing(realInMs / enterMs, zoom.easing);
  } else if (exitMs > 0 && realOutMs < exitMs) {
    progress = evaluateZoomEasing(realOutMs / exitMs, zoom.easing);
  }

  const targetScale = clamp(zoom.scale, 1.1, 3.0);
  const scale = 1 + (targetScale - 1) * clamp(progress, 0, 1);

  const rawFocusX = zoom.focusMode === "follow-cursor" && cursorPos ? cursorPos.x : zoom.anchor.x;
  const rawFocusY = zoom.focusMode === "follow-cursor" && cursorPos ? cursorPos.y : zoom.anchor.y;

  const halfW = 0.5 / scale;
  const halfH = 0.5 / scale;
  const centerX = clamp(rawFocusX, halfW, 1 - halfW);
  const centerY = clamp(rawFocusY, halfH, 1 - halfH);

  return {
    scale,
    centerX,
    centerY,
    cropRect: {
      x: centerX - halfW,
      y: centerY - halfH,
      width: 1 / scale,
      height: 1 / scale,
    },
    activeZoomId: zoom.id,
  };
}

/**
 * Maps a normalized source-video point (0..1, 0..1) through the active camera crop into
 * stage pixel coordinates inside `stage.videoFrameRect`.
 */
export function sourceNormToStage(
  nx: number,
  ny: number,
  stage: VideoStageLayout,
  camera: EvaluatedCameraState,
): Point {
  const { videoFrameRect } = stage;
  const { cropRect } = camera;
  return {
    x:
      videoFrameRect.x +
      ((nx - cropRect.x) / Math.max(1e-6, cropRect.width)) * videoFrameRect.width,
    y:
      videoFrameRect.y +
      ((ny - cropRect.y) / Math.max(1e-6, cropRect.height)) * videoFrameRect.height,
  };
}

/**
 * Inverse mapping from stage pixel coordinates back into normalized source-video coordinates (0..1).
 */
export function stageToSourceNorm(
  stageX: number,
  stageY: number,
  stage: VideoStageLayout,
  camera: EvaluatedCameraState,
): Point {
  const { videoFrameRect } = stage;
  const { cropRect } = camera;
  const fx = (stageX - videoFrameRect.x) / Math.max(1, videoFrameRect.width);
  const fy = (stageY - videoFrameRect.y) / Math.max(1, videoFrameRect.height);
  return {
    x: clamp(cropRect.x + fx * cropRect.width, 0, 1),
    y: clamp(cropRect.y + fy * cropRect.height, 0, 1),
  };
}

export function sourcePixelToStage(
  px: number,
  py: number,
  stage: VideoStageLayout,
  camera: EvaluatedCameraState,
): Point {
  return sourceNormToStage(
    px / Math.max(1, stage.sourceWidth),
    py / Math.max(1, stage.sourceHeight),
    stage,
    camera,
  );
}

export function stageToSourcePixel(
  stageX: number,
  stageY: number,
  stage: VideoStageLayout,
  camera: EvaluatedCameraState,
): Point {
  const norm = stageToSourceNorm(stageX, stageY, stage, camera);
  return {
    x: norm.x * stage.sourceWidth,
    y: norm.y * stage.sourceHeight,
  };
}

/**
 * Pure deterministic frame evaluation shared in math between 60fps Renderer Canvas preview
 * and Swift Metal/CoreImage `VideoEffectsCompositor`.
 */
export function evaluateVideoFrame(
  doc: VideoProjectDocument,
  telemetry: VideoTelemetryData = EMPTY_VIDEO_TELEMETRY,
  timelineMs: number,
  precomputedCursorTrack?: readonly SmoothedCursorSample[],
): EvaluatedVideoFrame {
  const stage = computeVideoStageDimensions(doc);
  const mapping = timelineMsToSourceTime(doc, timelineMs);

  if (!mapping) {
    return {
      timelineMs: Math.max(0, timelineMs),
      clip: null,
      clipIndex: -1,
      sourceTimeMs: 0,
      clipFadeAlpha: 1,
      stage,
      camera: {
        scale: 1,
        centerX: 0.5,
        centerY: 0.5,
        cropRect: { x: 0, y: 0, width: 1, height: 1 },
        activeZoomId: null,
      },
      redacts: [],
      spotlights: [],
      callouts: [],
      cursor: {
        visible: false,
        x: 0.5,
        y: 0.5,
        shape: "arrow",
        alpha: 0,
        scale: 1,
        ripples: [],
      },
    };
  }

  const { clip, clipIndex, sourceTimeMs, localTimelineMs } = mapping;
  const clipFadeAlpha =
    clip.transitionIn === "fade" ? clamp(localTimelineMs / CLIP_FADE_IN_DURATION_MS, 0, 1) : 1;

  const smoothing =
    doc.globalEffects.cursor.mode === "native-position"
      ? "none"
      : doc.globalEffects.cursor.smoothing;
  const cursorTrack =
    precomputedCursorTrack ??
    buildSmoothedCursorTrack(telemetry.cursorSamples, smoothing, telemetry.clicks);

  const cursor = sampleCursorAtSourceMs(
    cursorTrack,
    telemetry.clicks,
    sourceTimeMs,
    doc.globalEffects.cursor,
  );

  let activeZoom: ZoomEffectBlock | null = null;
  const redacts: EvaluatedRedactLayer[] = [];
  const spotlights: EvaluatedSpotlightLayer[] = [];
  const callouts: EvaluatedCalloutLayer[] = [];

  for (const effect of doc.effects) {
    if (!effect.enabled || effect.clipId !== clip.id) continue;
    if (sourceTimeMs < effect.sourceStartMs || sourceTimeMs > effect.sourceEndMs) continue;

    switch (effect.kind) {
      case "zoom":
        if (!activeZoom) {
          activeZoom = effect;
        }
        break;
      case "redact":
        redacts.push({ block: effect, opacity: 1 });
        break;
      case "spotlight": {
        const opacity = evaluateFadeOpacity(
          sourceTimeMs,
          effect.sourceStartMs,
          effect.sourceEndMs,
          effect.fadeInMs ?? effect.fadeMs,
          effect.fadeOutMs ?? effect.fadeMs,
          clip.speed,
        );
        if (opacity > 0.005) {
          spotlights.push({ block: effect, opacity });
        }
        break;
      }
      case "callout": {
        const opacity = evaluateFadeOpacity(
          sourceTimeMs,
          effect.sourceStartMs,
          effect.sourceEndMs,
          effect.fadeInMs ?? effect.fadeMs,
          effect.fadeOutMs ?? effect.fadeMs,
          clip.speed,
        );
        if (opacity > 0.005) {
          callouts.push({ block: effect, opacity });
        }
        break;
      }
    }
  }

  // For follow-cursor zoom, follow only inside-frame cursor positions (never chase off-screen edges)
  const followCursorPos: Point | null =
    activeZoom?.focusMode === "follow-cursor"
      ? sampleFollowCursorTarget(cursorTrack, sourceTimeMs)
      : null;

  const camera = evaluateCameraZoom(activeZoom, sourceTimeMs, clip.speed, followCursorPos);
  const keystrokeCfg = doc.globalEffects.keystrokes;
  let keptRunStartMs = clip.sourceStartMs;
  for (let i = clipIndex - 1; i >= 0; i -= 1) {
    const prevClip = doc.clips[i]!;
    if (prevClip.sourceEndMs <= prevClip.sourceStartMs) continue;
    if (prevClip.sourceEndMs === keptRunStartMs) {
      keptRunStartMs = prevClip.sourceStartMs;
    } else {
      break;
    }
  }
  const keystrokes = keystrokeCfg?.enabled
    ? evaluateActiveKeystrokes(telemetry.keystrokes, sourceTimeMs, {
        scope: keystrokeCfg.scope,
        minSourceMs: keptRunStartMs,
        clipSpeed: normalizeVideoClipSpeed(clip.speed),
      })
    : [];

  return {
    timelineMs: Math.max(0, timelineMs),
    clip,
    clipIndex,
    sourceTimeMs,
    clipFadeAlpha,
    stage,
    camera,
    redacts,
    spotlights,
    callouts,
    cursor,
    ...(keystrokes.length > 0 ? { keystrokes } : {}),
  };
}
