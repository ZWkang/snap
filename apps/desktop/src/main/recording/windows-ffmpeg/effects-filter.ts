import {
  EMPTY_VIDEO_TELEMETRY,
  FRAME_PRESETS,
  buildSmoothedCursorTrack,
  computeVideoStageDimensions,
  evaluateVideoFrame,
  type SmoothedCursorSample,
  type VideoClip,
  type VideoGlobalEffects,
  type VideoProjectDocument,
  type VideoStageLayout,
  type VideoTelemetryData,
} from "@snap/core";
import type { TranscodeHelperConfig } from "../backend";
import type { ProbedMediaInfo } from "./args";

export const FILTER_COMPLEX_SCRIPT_THRESHOLD_CHARS = 4_000;

export interface WindowsExtendedEffectsFlags {
  readonly hasZoom: boolean;
  readonly hasSpotlight: boolean;
  readonly hasCallout: boolean;
  readonly hasCursor: boolean;
  readonly hasKeystrokes: boolean;
  readonly hasOverlay: boolean;
  readonly hasAny: boolean;
}

export interface WindowsEffectsOverlayPlan {
  readonly doc: VideoProjectDocument;
  readonly telemetry: VideoTelemetryData;
  readonly stage: VideoStageLayout;
  readonly fps: number;
  readonly totalOutputSec: number;
  readonly frameCount: number;
  readonly padFrames: number;
}

export interface PiecewiseLinearSegment {
  readonly startFrame: number;
  readonly endFrame: number;
  readonly startVal: number;
  readonly endVal: number;
}

const DEFAULT_GLOBAL_EFFECTS: VideoGlobalEffects = {
  preset: "raw",
  backdrop: FRAME_PRESETS.none,
  aspectRatio: "auto",
  cursor: {
    mode: "hidden",
    scale: 1,
    smoothing: "none",
    clickRipple: "none",
    autoHideIdleMs: 0,
  },
};

/**
 * Builds a normalized `VideoProjectDocument` from a Windows transcode request and probed source
 * so camera zoom and RGBA overlays use `@snap/core`'s exact output-time -> source-time math.
 */
export function buildWindowsEffectsProjectDoc(
  config: TranscodeHelperConfig,
  source: ProbedMediaInfo,
  clips: readonly VideoClip[],
): VideoProjectDocument {
  return {
    version: 2,
    source: {
      durationMs: Math.max(1, Math.round(source.durationMs)),
      width: Math.max(2, Math.round(source.width)),
      height: Math.max(2, Math.round(source.height)),
      fps: source.fps > 0 ? source.fps : 30,
      codec: source.codec || "h264",
      hasSystemAudio: source.hasAudio,
      hasMicAudio: false,
      byteSize: source.sizeBytes,
    },
    clips,
    audio: {
      mute: Boolean(config.muteAudio),
    },
    globalEffects: config.globalEffects ?? DEFAULT_GLOBAL_EFFECTS,
    effects: config.effects ?? [],
    exportPreset: config.format === "faststart-remux" ? "mp4-original" : config.format,
  };
}

/**
 * Detects whether a transcode request requires Video Studio extended effects beyond the
 * fast-path backdrop/aspect-ratio/redaction/trim/speed/fade pipeline.
 */
export function analyzeWindowsExtendedEffects(
  doc: VideoProjectDocument,
  telemetry: VideoTelemetryData = EMPTY_VIDEO_TELEMETRY,
): WindowsExtendedEffectsFlags {
  const activeClips = new Map<string, VideoClip>(doc.clips.map((c) => [c.id, c]));

  let hasZoom = false;
  let hasSpotlight = false;
  let hasCallout = false;

  for (const effect of doc.effects) {
    if (!effect.enabled) continue;
    const owner = activeClips.get(effect.clipId);
    if (!owner) continue;
    const startMs = Math.max(owner.sourceStartMs, effect.sourceStartMs);
    const endMs = Math.min(owner.sourceEndMs, effect.sourceEndMs);
    if (endMs <= startMs) continue;

    if (effect.kind === "zoom" && effect.scale > 1.001) {
      hasZoom = true;
    } else if (effect.kind === "spotlight") {
      hasSpotlight = true;
    } else if (effect.kind === "callout") {
      hasCallout = true;
    }
  }

  const hasCursor =
    doc.globalEffects.cursor.mode !== "hidden" &&
    (telemetry.cursorSamples.length > 0 || telemetry.clicks.length > 0);

  const ksCfg = doc.globalEffects.keystrokes;
  const keystrokeList = telemetry.keystrokes ?? [];
  const hasKeystrokes = Boolean(
    ksCfg?.enabled &&
    keystrokeList.length > 0 &&
    (ksCfg.scope === "all" || keystrokeList.some((k) => k.isShortcut)),
  );

  const hasOverlay = hasSpotlight || hasCallout || hasCursor || hasKeystrokes;
  return {
    hasZoom,
    hasSpotlight,
    hasCallout,
    hasCursor,
    hasKeystrokes,
    hasOverlay,
    hasAny: hasZoom || hasOverlay,
  };
}

function simplifyContinuousRun(
  values: readonly number[],
  startIdx: number,
  endIdx: number,
  tolerance: number,
): readonly number[] {
  if (endIdx <= startIdx) return [startIdx];
  const keep = new Uint8Array(endIdx - startIdx + 1);
  keep[0] = 1;
  keep[endIdx - startIdx] = 1;

  // Iterative Douglas-Peucker so arbitrarily long videos never risk recursion overflow.
  const stack: Array<[number, number]> = [[startIdx, endIdx]];
  while (stack.length > 0) {
    const [a, b] = stack.pop()!;
    if (b - a <= 1) continue;
    const va = values[a]!;
    const vb = values[b]!;
    const span = b - a;
    let maxErr = -1;
    let splitIdx = -1;

    for (let i = a + 1; i < b; i += 1) {
      const interp = va + ((vb - va) * (i - a)) / span;
      const err = Math.abs(values[i]! - interp);
      if (err > maxErr) {
        maxErr = err;
        splitIdx = i;
      }
    }

    if (maxErr > tolerance && splitIdx > a && splitIdx < b) {
      keep[splitIdx - startIdx] = 1;
      stack.push([a, splitIdx], [splitIdx, b]);
    }
  }

  const indices: number[] = [];
  for (let i = 0; i < keep.length; i += 1) {
    if (keep[i] === 1) {
      indices.push(startIdx + i);
    }
  }
  return indices;
}

/**
 * Compresses per-frame scalar samples into piecewise-linear segments while preserving
 * instantaneous jump discontinuities (e.g. across clip cuts) with zero bleed.
 */
export function simplifySeriesToSegments(
  values: readonly number[],
  tolerance: number,
  jumpThreshold: number,
): readonly PiecewiseLinearSegment[] {
  if (values.length === 0) return [];
  if (values.length === 1) {
    return [{ startFrame: 0, endFrame: 0, startVal: values[0]!, endVal: values[0]! }];
  }

  // Split into continuous runs separated by hard cuts
  const runs: Array<[number, number]> = [];
  let runStart = 0;
  for (let i = 1; i < values.length; i += 1) {
    if (Math.abs(values[i]! - values[i - 1]!) > jumpThreshold) {
      runs.push([runStart, i - 1]);
      runStart = i;
    }
  }
  runs.push([runStart, values.length - 1]);

  const rawSegments: PiecewiseLinearSegment[] = [];
  for (const [rStart, rEnd] of runs) {
    if (rStart === rEnd) {
      rawSegments.push({
        startFrame: rStart,
        endFrame: rEnd,
        startVal: values[rStart]!,
        endVal: values[rEnd]!,
      });
      continue;
    }
    const kept = simplifyContinuousRun(values, rStart, rEnd, tolerance);
    for (let k = 0; k < kept.length - 1; k += 1) {
      const f0 = kept[k]!;
      const f1 = kept[k + 1]!;
      rawSegments.push({
        startFrame: f0,
        endFrame: f1,
        startVal: values[f0]!,
        endVal: values[f1]!,
      });
    }
  }

  // Merge adjacent constant segments with matching values to keep FFmpeg expressions tiny
  const merged: PiecewiseLinearSegment[] = [];
  for (const seg of rawSegments) {
    const prev = merged[merged.length - 1];
    const segIsConst = Math.abs(seg.endVal - seg.startVal) <= 1e-4;
    const prevIsConst = prev ? Math.abs(prev.endVal - prev.startVal) <= 1e-4 : false;
    if (prev && segIsConst && prevIsConst && Math.abs(prev.startVal - seg.startVal) <= 1e-4) {
      merged[merged.length - 1] = {
        startFrame: prev.startFrame,
        endFrame: seg.endFrame,
        startVal: prev.startVal,
        endVal: prev.startVal,
      };
    } else {
      merged.push(seg);
    }
  }

  return merged;
}

function formatExprNumber(value: number, decimals = 4): string {
  if (!Number.isFinite(value) || Math.abs(value) < 1e-7) return "0";
  const fixed = value.toFixed(decimals);
  return fixed.includes(".") ? fixed.replace(/\.?0+$/, "") || "0" : fixed;
}

function formatSingleSegmentExpr(seg: PiecewiseLinearSegment): string {
  const span = seg.endFrame - seg.startFrame;
  if (span <= 0 || Math.abs(seg.endVal - seg.startVal) <= 1e-4) {
    return formatExprNumber(seg.startVal, 4);
  }
  const slope = (seg.endVal - seg.startVal) / span;
  const baseStr = formatExprNumber(seg.startVal, 4);
  const slopeStr = formatExprNumber(slope, 6);
  const clampedOn = `min(on,${seg.endFrame})`;
  if (seg.startFrame === 0) {
    return `(${baseStr}+(${slopeStr})*${clampedOn})`;
  }
  return `(${baseStr}+(${slopeStr})*(${clampedOn}-${seg.startFrame}))`;
}

/**
 * Encodes piecewise-linear segments as a balanced binary `if(lt(on,...),...,...)` FFmpeg
 * expression tree (O(log N) depth, safe against av_expr nesting limits even for long videos).
 */
export function buildBalancedPiecewiseExpr(
  segments: readonly PiecewiseLinearSegment[],
  fallback = "0",
): string {
  if (segments.length === 0) return fallback;
  if (segments.length === 1) {
    return formatSingleSegmentExpr(segments[0]!);
  }

  // Collapse uniform constant subtrees immediately
  const firstVal = segments[0]!.startVal;
  const allEqual = segments.every(
    (s) => Math.abs(s.startVal - firstVal) <= 1e-4 && Math.abs(s.endVal - firstVal) <= 1e-4,
  );
  if (allEqual) {
    return formatExprNumber(firstVal, 4);
  }

  const mid = Math.floor(segments.length / 2);
  const left = segments.slice(0, mid);
  const right = segments.slice(mid);
  const splitFrame = right[0]!.startFrame;
  return `if(lt(on,${splitFrame}),${buildBalancedPiecewiseExpr(left, fallback)},${buildBalancedPiecewiseExpr(right, fallback)})`;
}

export interface BuiltZoompanFilter {
  readonly filter: string;
  readonly zExpr: string;
  readonly xExpr: string;
  readonly yExpr: string;
  readonly frameCount: number;
}

/**
 * Evaluates camera zoom across every output frame using `@snap/core`'s exact evaluator
 * and returns a single-pass FFmpeg `zoompan` filter synchronized 1:1 with the CFR stream.
 */
export function buildWindowsZoompanFilter(input: {
  readonly doc: VideoProjectDocument;
  readonly telemetry: VideoTelemetryData;
  readonly fps: number;
  readonly totalOutputSec: number;
  readonly outWidth: number;
  readonly outHeight: number;
}): BuiltZoompanFilter {
  const safeFps = Math.max(1, Math.min(60, Math.round(input.fps)));
  const frameCount = Math.max(1, Math.ceil(input.totalOutputSec * safeFps - 1e-5));
  const srcW = Math.max(2, input.doc.source.width);
  const srcH = Math.max(2, input.doc.source.height);

  const smoothing =
    input.doc.globalEffects.cursor.mode === "native-position"
      ? "none"
      : input.doc.globalEffects.cursor.smoothing;
  const cursorTrack: readonly SmoothedCursorSample[] = buildSmoothedCursorTrack(
    input.telemetry.cursorSamples,
    smoothing,
    input.telemetry.clicks,
  );

  const zSamples: number[] = Array.from({ length: frameCount }, () => 1);
  const xSamples: number[] = Array.from({ length: frameCount }, () => 0);
  const ySamples: number[] = Array.from({ length: frameCount }, () => 0);

  for (let frameIdx = 0; frameIdx < frameCount; frameIdx += 1) {
    const timelineMs = (frameIdx / safeFps) * 1000;
    const evaluated = evaluateVideoFrame(input.doc, input.telemetry, timelineMs, cursorTrack);
    const z = Math.max(1, Math.min(10, evaluated.camera.scale));
    const maxCropX = Math.max(0, srcW - srcW / z);
    const maxCropY = Math.max(0, srcH - srcH / z);
    const cropX = Math.max(0, Math.min(maxCropX, evaluated.camera.cropRect.x * srcW));
    const cropY = Math.max(0, Math.min(maxCropY, evaluated.camera.cropRect.y * srcH));
    zSamples[frameIdx] = z;
    xSamples[frameIdx] = cropX;
    ySamples[frameIdx] = cropY;
  }

  const zSegments = simplifySeriesToSegments(zSamples, 0.004, 0.25);
  const xSegments = simplifySeriesToSegments(xSamples, 1.2, Math.max(24, srcW * 0.08));
  const ySegments = simplifySeriesToSegments(ySamples, 1.2, Math.max(24, srcH * 0.08));

  const zExpr = buildBalancedPiecewiseExpr(zSegments, "1");
  const xExpr = buildBalancedPiecewiseExpr(xSegments, "0");
  const yExpr = buildBalancedPiecewiseExpr(ySegments, "0");

  const filter = `zoompan=z='${zExpr}':x='${xExpr}':y='${yExpr}':d=1:s=${input.outWidth}x${input.outHeight}:fps=${safeFps}`;
  return { filter, zExpr, xExpr, yExpr, frameCount };
}

export function buildWindowsEffectsOverlayPlan(input: {
  readonly doc: VideoProjectDocument;
  readonly telemetry: VideoTelemetryData;
  readonly fps: number;
  readonly totalOutputSec: number;
}): WindowsEffectsOverlayPlan {
  const safeFps = Math.max(1, Math.min(60, Math.round(input.fps)));
  const frameCount = Math.max(1, Math.ceil(input.totalOutputSec * safeFps - 1e-5));
  const stage = computeVideoStageDimensions(input.doc);
  return {
    doc: input.doc,
    telemetry: input.telemetry,
    stage,
    fps: safeFps,
    totalOutputSec: input.totalOutputSec,
    frameCount,
    padFrames: 2,
  };
}
