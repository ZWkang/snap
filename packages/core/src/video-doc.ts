import {
  DEFAULT_RECORDING_EFFECTS,
  RECORDING_LIMITS,
  type RecordingDefaultEffectsConfig,
  type RecordingDefaultEffectsPreset,
} from "./recording-session";
import {
  FRAME_PRESETS,
  type AnnotationNode,
  type BackdropSpec,
  type FramePresetId,
  type ImageOverlayAnnotationNode,
  type LoupeAnnotationNode,
  type RedactAnnotationNode,
  type SpotlightAnnotationNode,
} from "./scene";
import type { Rect } from "./geometry";
import {
  EMPTY_VIDEO_TELEMETRY,
  generateAutoZoomBlocks,
  type VideoTelemetryData,
} from "./video-telemetry";

export interface VideoTrimRange {
  readonly startMs: number;
  readonly endMs: number;
}

export type VideoExportPreset = "mp4-original" | "mp4-pr-10mb" | "gif-compact";

export interface VideoProjectSource {
  readonly durationMs: number;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly codec: string;
  readonly hasSystemAudio: boolean;
  readonly hasMicAudio: boolean;
  readonly byteSize?: number;
  readonly appName?: string;
  readonly windowTitle?: string;
  /** True when ScreenCaptureKit recorded raw.mp4 with showsCursor = false */
  readonly cursorHiddenInRaw?: boolean;
}

export interface VideoProjectAudio {
  readonly mute: boolean;
}

export const VIDEO_CLIP_SPEEDS = [0.5, 1, 1.5, 2, 4] as const;
export type VideoClipSpeed = (typeof VIDEO_CLIP_SPEEDS)[number];

export interface VideoClip {
  readonly id: string;
  /** Inclusive source media range in milliseconds */
  readonly sourceStartMs: number;
  readonly sourceEndMs: number;
  /** Playback rate for this video block (0.5x ~ 4x) */
  readonly speed: VideoClipSpeed;
  /** Per-clip mute override */
  readonly mute: boolean;
  /** Optional subtle fade-in transition at clip start */
  readonly transitionIn?: "none" | "fade";
}

export type VideoAspectRatio = "auto" | "16:9" | "4:3" | "1:1";
export type VideoCursorMode = "enhanced" | "native-position" | "hidden";
export type VideoCursorSmoothing = "none" | "gentle" | "snappy";
export type VideoClickRippleStyle = "none" | "ring" | "pulse";

export interface VideoCursorEffects {
  readonly mode: VideoCursorMode;
  readonly scale: number; // 1.0 ~ 2.0
  readonly smoothing: VideoCursorSmoothing;
  readonly clickRipple: VideoClickRippleStyle;
  readonly autoHideIdleMs: number; // 0 = disabled, default 2500
}

/** Phase 2 reserved slot; omitted in MVP so zero Input Monitoring TCC is required */
export interface VideoKeystrokeEffects {
  readonly enabled: boolean;
  readonly scope: "shortcuts-only" | "all";
  readonly position: "bottom-center" | "bottom-left" | "bottom-right";
}

export interface VideoGlobalEffects {
  readonly preset: RecordingDefaultEffectsPreset;
  readonly backdrop: BackdropSpec;
  readonly aspectRatio: VideoAspectRatio;
  readonly cursor: VideoCursorEffects;
  readonly keystrokes?: VideoKeystrokeEffects;
}

export interface BaseEffectBlock {
  readonly id: string;
  readonly clipId: string;
  /** Anchored to source media timeline inside clipId; clamped to clip bounds */
  readonly sourceStartMs: number;
  readonly sourceEndMs: number;
  readonly enabled: boolean;
  readonly origin: "auto" | "manual";
}

export interface ZoomEffectBlock extends BaseEffectBlock {
  readonly kind: "zoom";
  readonly scale: number; // 1.2 ~ 3.0
  readonly focusMode: "follow-cursor" | "fixed-point";
  /** Normalized 0..1 target center in source video space */
  readonly anchor: { readonly x: number; readonly y: number };
  readonly enterMs: number;
  readonly exitMs: number;
  readonly easing: "smooth" | "snappy";
}

export interface RedactEffectBlock extends BaseEffectBlock {
  readonly kind: "redact";
  /** Normalized 0..1 rect in source video space */
  readonly rect: Rect;
  readonly mode: "blur" | "mosaic" | "solid";
  readonly intensity: number; // blur px or mosaic block size
}

export interface SpotlightEffectBlock extends BaseEffectBlock {
  readonly kind: "spotlight";
  /** Normalized 0..1 rect in source video space */
  readonly rect: Rect;
  readonly dimOpacity: number;
  readonly radius: number;
  readonly fadeMs: number;
  /** Optional per-edge fade override (defaults to `fadeMs`; set to 0 at split seams) */
  readonly fadeInMs?: number;
  readonly fadeOutMs?: number;
}

export type CalloutAnnotationNode = Exclude<
  AnnotationNode,
  RedactAnnotationNode | SpotlightAnnotationNode | LoupeAnnotationNode | ImageOverlayAnnotationNode
>;

export interface CalloutEffectBlock extends BaseEffectBlock {
  readonly kind: "callout";
  /** Vector annotation in source video pixel space (0..source.width, 0..source.height) */
  readonly annotation: CalloutAnnotationNode;
  readonly fadeMs: number;
  /** Optional per-edge fade override (defaults to `fadeMs`; set to 0 at split seams) */
  readonly fadeInMs?: number;
  readonly fadeOutMs?: number;
}

export type VideoEffectBlock =
  | ZoomEffectBlock
  | RedactEffectBlock
  | SpotlightEffectBlock
  | CalloutEffectBlock;

export interface VideoProjectDocumentV1 {
  readonly version: 1;
  readonly source: VideoProjectSource;
  readonly trim: VideoTrimRange;
  readonly cutSegments: readonly VideoTrimRange[];
  readonly audio: VideoProjectAudio;
  readonly exportPreset: VideoExportPreset;
}

export interface VideoProjectDocumentV2 {
  readonly version: 2;
  readonly source: VideoProjectSource;
  readonly clips: readonly VideoClip[];
  readonly audio: VideoProjectAudio;
  readonly globalEffects: VideoGlobalEffects;
  readonly effects: readonly VideoEffectBlock[];
  readonly telemetryRef?: string;
  readonly exportPreset: VideoExportPreset;
}

export type VideoProjectDocument = VideoProjectDocumentV2;

export interface CreateVideoProjectOptions {
  readonly exportPreset?: VideoExportPreset;
  readonly mute?: boolean;
  readonly preset?: RecordingDefaultEffectsPreset;
  readonly backdropPreset?: FramePresetId;
  readonly telemetryRef?: string;
  readonly cursorMode?: VideoCursorMode;
}

export interface VideoTimelineClipSegment {
  readonly clip: VideoClip;
  readonly index: number;
  readonly timelineStartMs: number;
  readonly timelineEndMs: number;
  readonly timelineDurationMs: number;
  readonly sourceDurationMs: number;
}

export interface VideoTimelineMapping {
  readonly clip: VideoClip;
  readonly clipIndex: number;
  readonly sourceTimeMs: number;
  readonly localTimelineMs: number;
}

export interface VideoStageLayout {
  readonly stageWidth: number;
  readonly stageHeight: number;
  readonly videoFrameRect: Rect;
  readonly padding: number;
  readonly innerRadius: number;
  readonly outerRadius: number;
  readonly sourceWidth: number;
  readonly sourceHeight: number;
}

const MIN_CLIP_DURATION_MS = 100;
const MIN_ZOOM_SPLIT_MS = 200;
const SWIFT_PR_TARGET_BUDGET_BYTES = 9_200_000;
const SWIFT_PR_MIN_VIDEO_BPS = 140_000;

function positiveFinite(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

function toEvenDimension(value: number, min = RECORDING_LIMITS.minDimensionPx): number {
  const rounded = Math.max(min, Math.round(value));
  return rounded % 2 === 0 ? rounded : rounded + 1;
}

function normalizeDurationMs(durationMs: number): number {
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return 0;
  }
  return Math.round(durationMs);
}

function normalizeVideoKeystrokeEffects(raw: unknown): VideoKeystrokeEffects | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const candidate = raw as {
    readonly enabled?: unknown;
    readonly scope?: unknown;
    readonly position?: unknown;
  };
  const scope: VideoKeystrokeEffects["scope"] =
    candidate.scope === "all" ? "all" : "shortcuts-only";
  const position: VideoKeystrokeEffects["position"] =
    candidate.position === "bottom-left" || candidate.position === "bottom-right"
      ? candidate.position
      : "bottom-center";
  return {
    enabled: Boolean(candidate.enabled),
    scope,
    position,
  };
}

export function normalizeVideoClipSpeed(value: unknown): VideoClipSpeed {
  if (value === 0.5 || value === 1 || value === 1.5 || value === 2 || value === 4) {
    return value;
  }
  return 1;
}

function normalizeCutSegment(segment: VideoTrimRange, durationMs: number): VideoTrimRange | null {
  if (durationMs <= 0) {
    return null;
  }
  const a = clampNumber(Math.round(segment.startMs), 0, durationMs);
  const b = clampNumber(Math.round(segment.endMs), 0, durationMs);
  const startMs = Math.min(a, b);
  const endMs = Math.max(a, b);
  if (endMs <= startMs) {
    return null;
  }
  return { startMs, endMs };
}

export function computeV1KeptSegments(doc: VideoProjectDocumentV1): readonly VideoTrimRange[] {
  const rawDurationMs =
    typeof doc.source.durationMs === "number" && Number.isFinite(doc.source.durationMs)
      ? Math.max(0, doc.source.durationMs)
      : 0;
  const durationMs = normalizeDurationMs(rawDurationMs);
  if (durationMs <= 0 || rawDurationMs < 1) {
    return [];
  }

  const rawTrimStart = clampNumber(doc.trim.startMs, 0, rawDurationMs);
  const rawTrimEnd = clampNumber(doc.trim.endMs, rawTrimStart, rawDurationMs);
  if (rawTrimEnd - rawTrimStart < 1) {
    return [];
  }

  const rawCuts: Array<{ readonly startMs: number; readonly endMs: number }> = [];
  for (const segment of doc.cutSegments) {
    if (
      !segment ||
      typeof segment.startMs !== "number" ||
      !Number.isFinite(segment.startMs) ||
      typeof segment.endMs !== "number" ||
      !Number.isFinite(segment.endMs)
    ) {
      continue;
    }
    const s = clampNumber(segment.startMs, rawTrimStart, rawTrimEnd);
    const e = clampNumber(segment.endMs, rawTrimStart, rawTrimEnd);
    if (e > s) {
      rawCuts.push({ startMs: s, endMs: e });
    }
  }
  rawCuts.sort((a, b) => (a.startMs !== b.startMs ? a.startMs - b.startMs : a.endMs - b.endMs));
  const mergedCuts: Array<{ startMs: number; endMs: number }> = [];
  for (const cut of rawCuts) {
    const prev = mergedCuts[mergedCuts.length - 1];
    if (prev && cut.startMs <= prev.endMs) {
      prev.endMs = Math.max(prev.endMs, cut.endMs);
    } else {
      mergedCuts.push({ startMs: cut.startMs, endMs: cut.endMs });
    }
  }

  const kept: VideoTrimRange[] = [];
  const pushKeptRange = (rawStart: number, rawEnd: number): void => {
    if (rawEnd - rawStart < 1) return;
    const startMs = clampNumber(Math.round(rawStart), 0, durationMs);
    const endMs = clampNumber(Math.round(rawEnd), startMs, durationMs);
    if (endMs - startMs >= 1) {
      kept.push({ startMs, endMs });
    }
  };

  let cursor = rawTrimStart;
  for (const cut of mergedCuts) {
    if (cut.endMs <= rawTrimStart || cut.startMs >= rawTrimEnd) {
      continue;
    }
    const cutStart = Math.max(cut.startMs, rawTrimStart);
    const cutEnd = Math.min(cut.endMs, rawTrimEnd);
    if (cutStart > cursor) {
      pushKeptRange(cursor, cutStart);
    }
    if (cutEnd > cursor) {
      cursor = cutEnd;
    }
  }

  if (cursor < rawTrimEnd) {
    pushKeptRange(cursor, rawTrimEnd);
  }

  return kept;
}

export interface VideoGlobalEffectsPresetOptions {
  readonly backdropPreset?: FramePresetId;
  readonly hasTelemetry?: boolean;
  readonly cursorEnhanced?: boolean;
  readonly clickRipple?: boolean;
  readonly cursorMode?: VideoCursorMode;
}

export function createVideoGlobalEffectsForPreset(
  preset: RecordingDefaultEffectsPreset,
  options?: VideoGlobalEffectsPresetOptions,
): VideoGlobalEffects {
  const hasTelemetry = Boolean(options?.hasTelemetry);

  if (preset === "raw") {
    const mode: VideoCursorMode =
      options?.cursorMode ?? (hasTelemetry ? "native-position" : "hidden");
    return {
      preset: "raw",
      backdrop: FRAME_PRESETS.none,
      aspectRatio: "auto",
      cursor: {
        mode,
        scale: 1,
        smoothing: "none",
        clickRipple: "none",
        autoHideIdleMs: 0,
      },
    };
  }

  const backdropPreset = options?.backdropPreset ?? "pr-compact";
  const backdrop = FRAME_PRESETS[backdropPreset] ?? FRAME_PRESETS["pr-compact"];
  const cursorEnhanced = options?.cursorEnhanced !== false;
  const clickRipple = options?.clickRipple !== false;

  if (!cursorEnhanced) {
    return {
      preset,
      backdrop,
      aspectRatio: "auto",
      cursor: {
        mode: options?.cursorMode ?? (hasTelemetry ? "native-position" : "hidden"),
        scale: 1,
        smoothing: "none",
        clickRipple: "none",
        autoHideIdleMs: 0,
      },
    };
  }

  return {
    preset,
    backdrop,
    aspectRatio: "auto",
    cursor: {
      mode: options?.cursorMode ?? (hasTelemetry ? "enhanced" : "hidden"),
      scale: preset === "demo-pro" ? 1.25 : 1.15,
      smoothing: "gentle",
      clickRipple: clickRipple ? "ring" : "none",
      autoHideIdleMs: 2500,
    },
  };
}

function generateNextClipId(clips: readonly VideoClip[]): string {
  const existing = new Set(clips.map((c) => c.id));
  let idx = clips.length + 1;
  while (existing.has(`clip-${idx}`)) {
    idx += 1;
  }
  return `clip-${idx}`;
}

function generateNextEffectId(effects: readonly VideoEffectBlock[], prefix: string): string {
  const existing = new Set(effects.map((e) => e.id));
  let idx = 1;
  while (existing.has(`${prefix}-${idx}`)) {
    idx += 1;
  }
  return `${prefix}-${idx}`;
}

function clampEffectToClip(effect: VideoEffectBlock, clip: VideoClip): VideoEffectBlock | null {
  const startMs = clampNumber(
    Math.round(effect.sourceStartMs),
    clip.sourceStartMs,
    clip.sourceEndMs,
  );
  const endMs = clampNumber(Math.round(effect.sourceEndMs), startMs, clip.sourceEndMs);
  const minSpan = effect.kind === "redact" ? 1 : 50;
  if (endMs - startMs < minSpan) {
    return null;
  }
  if (startMs === effect.sourceStartMs && endMs === effect.sourceEndMs) {
    return effect;
  }
  return {
    ...effect,
    sourceStartMs: startMs,
    sourceEndMs: endMs,
  };
}

function clampNormalizedRect(rect: Rect): Rect {
  const x = clampNumber(rect.x, 0, 1);
  const y = clampNumber(rect.y, 0, 1);
  const right = clampNumber(rect.x + rect.width, x, 1);
  const bottom = clampNumber(rect.y + rect.height, y, 1);
  return {
    x,
    y,
    width: Math.max(0.01, right - x),
    height: Math.max(0.01, bottom - y),
  };
}

function sanitizeEffectBlock(effect: VideoEffectBlock): VideoEffectBlock {
  if (effect.kind === "zoom") {
    return {
      ...effect,
      scale: clampNumber(effect.scale, 1.1, 3.0),
      anchor: {
        x: clampNumber(effect.anchor.x, 0, 1),
        y: clampNumber(effect.anchor.y, 0, 1),
      },
      enterMs: clampNumber(Math.round(effect.enterMs), 0, 2000),
      exitMs: clampNumber(Math.round(effect.exitMs), 0, 2000),
    };
  }
  if (effect.kind === "redact") {
    return {
      ...effect,
      rect: clampNormalizedRect(effect.rect),
      intensity: clampNumber(Math.round(effect.intensity), 4, 48),
    };
  }
  if (effect.kind === "spotlight") {
    return {
      ...effect,
      rect: clampNormalizedRect(effect.rect),
      dimOpacity: clampNumber(effect.dimOpacity, 0.1, 0.92),
      radius: clampNumber(Math.round(effect.radius), 0, 64),
      fadeMs: clampNumber(Math.round(effect.fadeMs), 0, 1500),
      ...(effect.fadeInMs !== undefined
        ? { fadeInMs: clampNumber(Math.round(effect.fadeInMs), 0, 1500) }
        : {}),
      ...(effect.fadeOutMs !== undefined
        ? { fadeOutMs: clampNumber(Math.round(effect.fadeOutMs), 0, 1500) }
        : {}),
    };
  }
  return {
    ...effect,
    fadeMs: clampNumber(Math.round(effect.fadeMs), 0, 1500),
    ...(effect.fadeInMs !== undefined
      ? { fadeInMs: clampNumber(Math.round(effect.fadeInMs), 0, 1500) }
      : {}),
    ...(effect.fadeOutMs !== undefined
      ? { fadeOutMs: clampNumber(Math.round(effect.fadeOutMs), 0, 1500) }
      : {}),
  };
}

/**
 * Suppresses unintended fade-out/fade-in dips and zoom-out/zoom-in bounces across
 * internal split seams while preserving outer start/end transitions.
 */
function withSplitSeamTransition(
  effect: VideoEffectBlock,
  side: "left" | "right",
): VideoEffectBlock {
  if (effect.kind === "zoom") {
    return side === "left" ? { ...effect, exitMs: 0 } : { ...effect, enterMs: 0 };
  }
  if (effect.kind === "spotlight" || effect.kind === "callout") {
    const startFade = effect.fadeInMs ?? effect.fadeMs;
    const endFade = effect.fadeOutMs ?? effect.fadeMs;
    return side === "left"
      ? { ...effect, fadeInMs: startFade, fadeOutMs: 0 }
      : { ...effect, fadeInMs: 0, fadeOutMs: endFade };
  }
  return effect;
}

/**
 * Enforces non-overlapping zoom blocks on the same clip so camera scale/pan never jumps.
 */
function resolveZoomOverlap(
  effects: readonly VideoEffectBlock[],
  incoming: ZoomEffectBlock,
): readonly VideoEffectBlock[] {
  const result: VideoEffectBlock[] = [];

  for (const existing of effects) {
    if (
      existing.id === incoming.id ||
      existing.kind !== "zoom" ||
      existing.clipId !== incoming.clipId
    ) {
      if (existing.id !== incoming.id) {
        result.push(existing);
      }
      continue;
    }

    // Disjoint
    if (
      existing.sourceEndMs <= incoming.sourceStartMs ||
      existing.sourceStartMs >= incoming.sourceEndMs
    ) {
      result.push(existing);
      continue;
    }

    // Fully covered
    if (
      existing.sourceStartMs >= incoming.sourceStartMs &&
      existing.sourceEndMs <= incoming.sourceEndMs
    ) {
      continue;
    }

    // Existing spans incoming -> split into left and right remnants
    if (
      existing.sourceStartMs < incoming.sourceStartMs &&
      existing.sourceEndMs > incoming.sourceEndMs
    ) {
      if (incoming.sourceStartMs - existing.sourceStartMs >= MIN_ZOOM_SPLIT_MS) {
        result.push({
          ...existing,
          sourceEndMs: incoming.sourceStartMs,
        });
      }
      if (existing.sourceEndMs - incoming.sourceEndMs >= MIN_ZOOM_SPLIT_MS) {
        const rightId = generateNextEffectId([...effects, ...result, incoming], `${existing.id}-r`);
        result.push({
          ...existing,
          id: rightId,
          sourceStartMs: incoming.sourceEndMs,
        });
      }
      continue;
    }

    // Overlaps left side of incoming
    if (existing.sourceStartMs < incoming.sourceStartMs) {
      if (incoming.sourceStartMs - existing.sourceStartMs >= MIN_ZOOM_SPLIT_MS) {
        result.push({
          ...existing,
          sourceEndMs: incoming.sourceStartMs,
        });
      }
      continue;
    }

    // Overlaps right side of incoming
    if (existing.sourceEndMs > incoming.sourceEndMs) {
      if (existing.sourceEndMs - incoming.sourceEndMs >= MIN_ZOOM_SPLIT_MS) {
        result.push({
          ...existing,
          sourceStartMs: incoming.sourceEndMs,
        });
      }
    }
  }

  result.push(incoming);
  return result;
}

export function createVideoProjectDocument(
  source: VideoProjectSource,
  options?: CreateVideoProjectOptions,
): VideoProjectDocument {
  const durationMs = normalizeDurationMs(source.durationMs);
  const preset = options?.preset ?? "raw";
  const hasTelemetry = Boolean(options?.telemetryRef);
  const globalEffects = createVideoGlobalEffectsForPreset(preset, {
    backdropPreset: options?.backdropPreset,
    hasTelemetry,
    cursorMode: options?.cursorMode,
  });

  const clips: VideoClip[] =
    durationMs > 0
      ? [
          {
            id: "clip-1",
            sourceStartMs: 0,
            sourceEndMs: durationMs,
            speed: 1,
            mute: false,
            transitionIn: "none",
          },
        ]
      : [];

  return {
    version: 2,
    source: {
      ...source,
      durationMs,
    },
    clips,
    audio: {
      mute: options?.mute ?? false,
    },
    globalEffects,
    effects: [],
    ...(options?.telemetryRef ? { telemetryRef: options.telemetryRef } : {}),
    exportPreset: options?.exportPreset ?? "mp4-original",
  };
}

export interface SynthesizeInitialVideoOptions {
  readonly exportPreset?: VideoExportPreset;
  readonly mute?: boolean;
  readonly telemetryRef?: string;
}

/**
 * Pure post-record synthesizer (< 1ms) turning raw recording metadata + telemetry +
 * user default effects preferences into an immediately previewable v2 project document.
 */
export function synthesizeInitialVideoDocument(
  source: VideoProjectSource,
  telemetry: VideoTelemetryData = EMPTY_VIDEO_TELEMETRY,
  defaultEffects: RecordingDefaultEffectsConfig = DEFAULT_RECORDING_EFFECTS,
  options?: SynthesizeInitialVideoOptions,
): VideoProjectDocument {
  const durationMs = normalizeDurationMs(source.durationMs);
  const hasTelemetry = Boolean(
    options?.telemetryRef ||
    telemetry.cursorSamples.length > 0 ||
    telemetry.clicks.length > 0 ||
    telemetry.marks.length > 0 ||
    (telemetry.keystrokes?.length ?? 0) > 0,
  );
  const telemetryRef = options?.telemetryRef ?? (hasTelemetry ? "telemetry.jsonl" : undefined);

  const preset = defaultEffects.preset;
  const baseGlobalEffects = createVideoGlobalEffectsForPreset(preset, {
    backdropPreset: preset === "raw" ? "none" : defaultEffects.backdropPreset,
    hasTelemetry: hasTelemetry || Boolean(source.cursorHiddenInRaw),
    ...(source.cursorHiddenInRaw === false ? { cursorMode: "hidden" } : {}),
    cursorEnhanced: preset === "raw" ? false : defaultEffects.cursorEnhanced,
    clickRipple: preset === "raw" ? false : defaultEffects.clickRipple,
  });
  const globalEffects: VideoGlobalEffects =
    (telemetry.keystrokes?.length ?? 0) > 0
      ? {
          ...baseGlobalEffects,
          keystrokes: { enabled: true, scope: "shortcuts-only", position: "bottom-center" },
        }
      : baseGlobalEffects;

  const clips: VideoClip[] =
    durationMs > 0
      ? [
          {
            id: "clip-1",
            sourceStartMs: 0,
            sourceEndMs: durationMs,
            speed: 1,
            mute: false,
            transitionIn: "none",
          },
        ]
      : [];

  const shouldAutoZoom =
    clips.length > 0 && preset !== "raw" && defaultEffects.autoZoom && hasTelemetry;
  const effects: readonly VideoEffectBlock[] = shouldAutoZoom
    ? generateAutoZoomBlocks(telemetry, "clip-1", 0, durationMs)
    : [];

  return {
    version: 2,
    source: {
      ...source,
      durationMs,
    },
    clips,
    audio: {
      mute: options?.mute ?? false,
    },
    globalEffects,
    effects,
    ...(telemetryRef ? { telemetryRef } : {}),
    exportPreset: options?.exportPreset ?? "mp4-original",
  };
}

function isValidCoreSourceDuration(source: unknown): number | null {
  if (!source || typeof source !== "object") return null;
  const durationMs = (source as { readonly durationMs?: unknown }).durationMs;
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) {
    return null;
  }
  // Reject sub-millisecond positive durations (< 1ms, e.g. 0.49ms / 0.5ms / 0.999ms) so Core,
  // Storage, Windows FFmpeg, and macOS Swift share the exact same >= 1ms positive-duration contract.
  if (durationMs > 0 && durationMs < 1) {
    return null;
  }
  return durationMs;
}

function isFiniteMsRange(
  range: unknown,
): range is { readonly startMs: number; readonly endMs: number } {
  if (!range || typeof range !== "object") return false;
  const r = range as { readonly startMs?: unknown; readonly endMs?: unknown };
  return (
    typeof r.startMs === "number" &&
    Number.isFinite(r.startMs) &&
    typeof r.endMs === "number" &&
    Number.isFinite(r.endMs)
  );
}

export function isVideoProjectDocumentV1(value: unknown): value is VideoProjectDocumentV1 {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<VideoProjectDocumentV1> & Record<string, unknown>;
  if (
    candidate.clips !== undefined ||
    candidate.effects !== undefined ||
    candidate.globalEffects !== undefined
  ) {
    return false;
  }
  if (candidate.version !== 1) return false;
  const durationMs = isValidCoreSourceDuration(candidate.source);
  if (durationMs === null) return false;
  if (!isFiniteMsRange(candidate.trim)) return false;
  if (!Array.isArray(candidate.cutSegments) || !candidate.cutSegments.every(isFiniteMsRange)) {
    return false;
  }
  if (!candidate.audio || typeof candidate.audio !== "object") return false;
  if (durationMs > 0 && computeV1KeptSegments(candidate as VideoProjectDocumentV1).length === 0) {
    return false;
  }
  return true;
}

export function isVideoProjectDocumentV2(value: unknown): value is VideoProjectDocumentV2 {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<VideoProjectDocumentV2> & Record<string, unknown>;
  if (candidate.trim !== undefined || candidate.cutSegments !== undefined) {
    return false;
  }
  if (candidate.version !== 2) return false;
  const durationMs = isValidCoreSourceDuration(candidate.source);
  if (durationMs === null) return false;
  if (!Array.isArray(candidate.clips)) return false;
  if (!candidate.audio || typeof candidate.audio !== "object") return false;
  if (!candidate.globalEffects || typeof candidate.globalEffects !== "object") return false;
  if (!Array.isArray(candidate.effects)) return false;
  if (durationMs <= 0) {
    if (candidate.clips.length > 0 || candidate.effects.length > 0) {
      return false;
    }
    return true;
  }
  if (candidate.clips.length === 0) {
    return false;
  }
  const roundedDuration = normalizeDurationMs(durationMs);
  for (const clip of candidate.clips) {
    if (!clip || typeof clip !== "object") return false;
    const c = clip as { readonly sourceStartMs?: unknown; readonly sourceEndMs?: unknown };
    if (
      typeof c.sourceStartMs !== "number" ||
      !Number.isFinite(c.sourceStartMs) ||
      typeof c.sourceEndMs !== "number" ||
      !Number.isFinite(c.sourceEndMs) ||
      c.sourceStartMs < 0 ||
      c.sourceEndMs <= c.sourceStartMs
    ) {
      return false;
    }
    const rawStart = clampNumber(c.sourceStartMs, 0, durationMs);
    const rawEnd = clampNumber(c.sourceEndMs, 0, durationMs);
    if (rawEnd - rawStart < 1) {
      return false;
    }
    const a = clampNumber(Math.round(c.sourceStartMs), 0, roundedDuration);
    const b = clampNumber(Math.round(c.sourceEndMs), 0, roundedDuration);
    if (b - a < 1) {
      return false;
    }
  }
  return true;
}

/**
 * Losslessly upgrades legacy v1 (trim + cutSegments) documents to v2 (ordered clips),
 * or normalizes an existing v2 document.
 */
export function migrateVideoDocumentToV2(
  doc: VideoProjectDocumentV1 | VideoProjectDocumentV2,
): VideoProjectDocumentV2 {
  const durationMs = normalizeDurationMs(doc.source.durationMs);
  const exportPreset: VideoExportPreset =
    doc.exportPreset === "mp4-pr-10mb" || doc.exportPreset === "gif-compact"
      ? doc.exportPreset
      : "mp4-original";

  if (doc.version === 1) {
    const kept = computeV1KeptSegments(doc);
    const clips: VideoClip[] = kept.map((seg, index) => ({
      id: `clip-${index + 1}`,
      sourceStartMs: seg.startMs,
      sourceEndMs: seg.endMs,
      speed: 1,
      mute: false,
      transitionIn: "none",
    }));

    return {
      version: 2,
      source: {
        ...doc.source,
        durationMs,
      },
      clips,
      audio: {
        mute: Boolean(doc.audio.mute),
      },
      globalEffects: createVideoGlobalEffectsForPreset("raw", { hasTelemetry: false }),
      effects: [],
      exportPreset,
    };
  }

  // Normalize v2 clips and anchored effects
  const rawDurationMs =
    typeof doc.source.durationMs === "number" && Number.isFinite(doc.source.durationMs)
      ? Math.max(0, doc.source.durationMs)
      : 0;
  const normalizedClips: VideoClip[] = [];
  const seenClipIds = new Set<string>();
  for (let i = 0; i < doc.clips.length; i += 1) {
    const rawClip = doc.clips[i]!;
    const rawA = clampNumber(rawClip.sourceStartMs, 0, rawDurationMs);
    const rawB = clampNumber(rawClip.sourceEndMs, 0, rawDurationMs);
    if (Math.abs(rawB - rawA) < 1) continue;
    const a = clampNumber(Math.round(rawClip.sourceStartMs), 0, durationMs);
    const b = clampNumber(Math.round(rawClip.sourceEndMs), 0, durationMs);
    const startMs = Math.min(a, b);
    const endMs = Math.max(a, b);
    if (endMs <= startMs) continue;
    let id =
      typeof rawClip.id === "string" && rawClip.id.trim().length > 0 ? rawClip.id : `clip-${i + 1}`;
    while (seenClipIds.has(id)) {
      id = `${id}-${i + 1}`;
    }
    seenClipIds.add(id);
    normalizedClips.push({
      id,
      sourceStartMs: startMs,
      sourceEndMs: endMs,
      speed: normalizeVideoClipSpeed(rawClip.speed),
      mute: Boolean(rawClip.mute),
      transitionIn: rawClip.transitionIn === "fade" ? "fade" : "none",
    });
  }

  const clipMap = new Map(normalizedClips.map((c) => [c.id, c]));
  let normalizedEffects: VideoEffectBlock[] = [];
  for (const rawEffect of doc.effects) {
    const targetClip = clipMap.get(rawEffect.clipId);
    if (!targetClip) continue;
    const clamped = clampEffectToClip(sanitizeEffectBlock(rawEffect), targetClip);
    if (!clamped) continue;
    if (clamped.kind === "zoom") {
      normalizedEffects = [...resolveZoomOverlap(normalizedEffects, clamped)];
    } else {
      normalizedEffects.push(clamped);
    }
  }

  const rawPreset = doc.globalEffects.preset;
  const preset: RecordingDefaultEffectsPreset =
    rawPreset === "demo-pro" || rawPreset === "clean-frame" || rawPreset === "raw"
      ? rawPreset
      : "raw";
  const rawBackdropPreset = doc.globalEffects.backdrop?.preset;
  const backdropBase =
    rawBackdropPreset && rawBackdropPreset in FRAME_PRESETS
      ? FRAME_PRESETS[rawBackdropPreset]
      : FRAME_PRESETS.none;
  const backdrop: BackdropSpec = {
    preset: backdropBase.preset,
    padding: clampNumber(
      Math.round(doc.globalEffects.backdrop?.padding ?? backdropBase.padding),
      0,
      160,
    ),
    outerRadius: clampNumber(
      Math.round(doc.globalEffects.backdrop?.outerRadius ?? backdropBase.outerRadius),
      0,
      64,
    ),
    innerRadius: clampNumber(
      Math.round(doc.globalEffects.backdrop?.innerRadius ?? backdropBase.innerRadius),
      0,
      64,
    ),
    background:
      typeof doc.globalEffects.backdrop?.background === "string" &&
      doc.globalEffects.backdrop.background.trim().length > 0
        ? doc.globalEffects.backdrop.background
        : backdropBase.background,
    shadow: Boolean(doc.globalEffects.backdrop?.shadow ?? backdropBase.shadow),
  };

  const aspectRatio: VideoAspectRatio =
    doc.globalEffects.aspectRatio === "16:9" ||
    doc.globalEffects.aspectRatio === "4:3" ||
    doc.globalEffects.aspectRatio === "1:1"
      ? doc.globalEffects.aspectRatio
      : "auto";

  const rawCursor = doc.globalEffects.cursor;
  const cursorMode: VideoCursorMode =
    rawCursor?.mode === "enhanced" ||
    rawCursor?.mode === "native-position" ||
    rawCursor?.mode === "hidden"
      ? rawCursor.mode
      : doc.telemetryRef
        ? "native-position"
        : "hidden";
  const cursorSmoothing: VideoCursorSmoothing =
    rawCursor?.smoothing === "gentle" || rawCursor?.smoothing === "snappy"
      ? rawCursor.smoothing
      : "none";
  const clickRipple: VideoClickRippleStyle =
    rawCursor?.clickRipple === "ring" || rawCursor?.clickRipple === "pulse"
      ? rawCursor.clickRipple
      : "none";

  const keystrokes = normalizeVideoKeystrokeEffects(doc.globalEffects.keystrokes);

  return {
    version: 2,
    source: {
      ...doc.source,
      durationMs,
    },
    clips: normalizedClips,
    audio: {
      mute: Boolean(doc.audio.mute),
    },
    globalEffects: {
      preset,
      backdrop,
      aspectRatio,
      cursor: {
        mode: cursorMode,
        scale: clampNumber(rawCursor?.scale ?? 1, 0.75, 2.5),
        smoothing: cursorSmoothing,
        clickRipple,
        autoHideIdleMs: clampNumber(Math.round(rawCursor?.autoHideIdleMs ?? 0), 0, 30_000),
      },
      ...(keystrokes ? { keystrokes } : {}),
    },
    effects: normalizedEffects,
    ...(doc.telemetryRef ? { telemetryRef: doc.telemetryRef } : {}),
    exportPreset,
  };
}

/**
 * Splits a clip at `splitSourceMs` and cleanly splits any anchored effect block spanning the cut.
 */
export function splitVideoClip(
  doc: VideoProjectDocument,
  clipId: string,
  splitSourceMs: number,
  options?: { readonly nextClipId?: string },
): VideoProjectDocument {
  const clipIndex = doc.clips.findIndex((c) => c.id === clipId);
  if (clipIndex < 0) return doc;
  const clip = doc.clips[clipIndex]!;
  const splitAt = Math.round(splitSourceMs);
  if (
    splitAt - clip.sourceStartMs < MIN_CLIP_DURATION_MS ||
    clip.sourceEndMs - splitAt < MIN_CLIP_DURATION_MS
  ) {
    return doc;
  }

  const rightClipId = options?.nextClipId ?? generateNextClipId(doc.clips);
  const leftClip: VideoClip = {
    ...clip,
    sourceEndMs: splitAt,
  };
  const rightClip: VideoClip = {
    ...clip,
    id: rightClipId,
    sourceStartMs: splitAt,
    transitionIn: "none",
  };

  const nextClips = [
    ...doc.clips.slice(0, clipIndex),
    leftClip,
    rightClip,
    ...doc.clips.slice(clipIndex + 1),
  ];

  const nextEffects: VideoEffectBlock[] = [];
  for (const effect of doc.effects) {
    if (effect.clipId !== clipId) {
      nextEffects.push(effect);
      continue;
    }

    if (effect.sourceEndMs <= splitAt) {
      nextEffects.push(effect);
    } else if (effect.sourceStartMs >= splitAt) {
      nextEffects.push({
        ...effect,
        clipId: rightClipId,
      });
    } else {
      // Spans the split point -> preserve seamlessly on both halves without seam fade/zoom bounce
      const leftPart = clampEffectToClip(
        withSplitSeamTransition({ ...effect, sourceEndMs: splitAt }, "left"),
        leftClip,
      );
      if (leftPart) {
        nextEffects.push(leftPart);
      }
      const rightEffectId = generateNextEffectId(
        [...doc.effects, ...nextEffects],
        `${effect.id}-b`,
      );
      const rightPart = clampEffectToClip(
        withSplitSeamTransition(
          {
            ...effect,
            id: rightEffectId,
            clipId: rightClipId,
            sourceStartMs: splitAt,
          },
          "right",
        ),
        rightClip,
      );
      if (rightPart) {
        nextEffects.push(rightPart);
      }
    }
  }

  return {
    ...doc,
    clips: nextClips,
    effects: nextEffects,
  };
}

/**
 * Ripple-deletes a clip and prunes its anchored effects. Refuses deleting the last remaining clip.
 * Effects anchored to all other clips remain strictly bound to their own source ranges (zero drift).
 */
export function deleteVideoClip(doc: VideoProjectDocument, clipId: string): VideoProjectDocument {
  if (doc.clips.length <= 1) {
    return doc;
  }
  const exists = doc.clips.some((c) => c.id === clipId);
  if (!exists) {
    return doc;
  }
  return {
    ...doc,
    clips: doc.clips.filter((c) => c.id !== clipId),
    effects: doc.effects.filter((e) => e.clipId !== clipId),
  };
}

/**
 * Non-destructively trims a single clip's source boundaries and clamps its anchored effects.
 */
export function trimVideoClip(
  doc: VideoProjectDocument,
  clipId: string,
  range: VideoTrimRange,
): VideoProjectDocument {
  const durationMs = normalizeDurationMs(doc.source.durationMs);
  const clipIndex = doc.clips.findIndex((c) => c.id === clipId);
  if (clipIndex < 0 || durationMs <= 0) return doc;

  const clip = doc.clips[clipIndex]!;
  const a = clampNumber(Math.round(range.startMs), 0, durationMs);
  const b = clampNumber(Math.round(range.endMs), 0, durationMs);
  let startMs = Math.min(a, b);
  let endMs = Math.max(a, b);
  const minSpan = Math.min(MIN_CLIP_DURATION_MS, durationMs);
  if (endMs - startMs < minSpan) {
    endMs = Math.min(durationMs, startMs + minSpan);
    if (endMs - startMs < minSpan) {
      startMs = Math.max(0, endMs - minSpan);
    }
  }

  if (clip.sourceStartMs === startMs && clip.sourceEndMs === endMs) {
    return doc;
  }

  const nextClip: VideoClip = {
    ...clip,
    sourceStartMs: startMs,
    sourceEndMs: endMs,
  };
  const nextClips = [...doc.clips.slice(0, clipIndex), nextClip, ...doc.clips.slice(clipIndex + 1)];

  const nextEffects: VideoEffectBlock[] = [];
  for (const effect of doc.effects) {
    if (effect.clipId !== clipId) {
      nextEffects.push(effect);
      continue;
    }
    const clamped = clampEffectToClip(effect, nextClip);
    if (clamped) {
      nextEffects.push(clamped);
    }
  }

  return {
    ...doc,
    clips: nextClips,
    effects: nextEffects,
  };
}

export function setVideoClipSpeed(
  doc: VideoProjectDocument,
  clipId: string,
  speed: VideoClipSpeed,
): VideoProjectDocument {
  const normalized = normalizeVideoClipSpeed(speed);
  const clipIndex = doc.clips.findIndex((c) => c.id === clipId);
  if (clipIndex < 0) return doc;
  const clip = doc.clips[clipIndex]!;
  if (clip.speed === normalized) return doc;

  return {
    ...doc,
    clips: [
      ...doc.clips.slice(0, clipIndex),
      { ...clip, speed: normalized },
      ...doc.clips.slice(clipIndex + 1),
    ],
  };
}

export function setVideoClipMute(
  doc: VideoProjectDocument,
  clipId: string,
  mute: boolean,
): VideoProjectDocument {
  const clipIndex = doc.clips.findIndex((c) => c.id === clipId);
  if (clipIndex < 0) return doc;
  const clip = doc.clips[clipIndex]!;
  if (clip.mute === mute) return doc;

  return {
    ...doc,
    clips: [...doc.clips.slice(0, clipIndex), { ...clip, mute }, ...doc.clips.slice(clipIndex + 1)],
  };
}

export function setVideoClipTransitionIn(
  doc: VideoProjectDocument,
  clipId: string,
  transitionIn: "none" | "fade",
): VideoProjectDocument {
  const clipIndex = doc.clips.findIndex((c) => c.id === clipId);
  if (clipIndex < 0) return doc;
  const clip = doc.clips[clipIndex]!;
  if ((clip.transitionIn ?? "none") === transitionIn) return doc;

  return {
    ...doc,
    clips: [
      ...doc.clips.slice(0, clipIndex),
      { ...clip, transitionIn },
      ...doc.clips.slice(clipIndex + 1),
    ],
  };
}

export function addVideoEffect(
  doc: VideoProjectDocument,
  effect: VideoEffectBlock,
): VideoProjectDocument {
  const clip = doc.clips.find((c) => c.id === effect.clipId);
  if (!clip) return doc;
  const clamped = clampEffectToClip(sanitizeEffectBlock(effect), clip);
  if (!clamped) return doc;

  if (clamped.kind === "zoom") {
    return {
      ...doc,
      effects: resolveZoomOverlap(doc.effects, clamped),
    };
  }

  return {
    ...doc,
    effects: [...doc.effects.filter((e) => e.id !== clamped.id), clamped],
  };
}

export function updateVideoEffect(
  doc: VideoProjectDocument,
  effectId: string,
  updater: (effect: VideoEffectBlock) => VideoEffectBlock,
): VideoProjectDocument {
  const index = doc.effects.findIndex((e) => e.id === effectId);
  if (index < 0) return doc;
  const current = doc.effects[index]!;
  const updated = updater(current);
  if (updated === current) return doc;

  const clip = doc.clips.find((c) => c.id === updated.clipId);
  if (!clip) return doc;
  const clamped = clampEffectToClip(sanitizeEffectBlock(updated), clip);
  if (!clamped) return doc;

  if (clamped.kind === "zoom") {
    return {
      ...doc,
      effects: resolveZoomOverlap(doc.effects, clamped),
    };
  }

  return {
    ...doc,
    effects: [...doc.effects.slice(0, index), clamped, ...doc.effects.slice(index + 1)],
  };
}

export function removeVideoEffect(
  doc: VideoProjectDocument,
  effectId: string,
): VideoProjectDocument {
  if (!doc.effects.some((e) => e.id === effectId)) {
    return doc;
  }
  return {
    ...doc,
    effects: doc.effects.filter((e) => e.id !== effectId),
  };
}

export function setVideoGlobalEffects(
  doc: VideoProjectDocument,
  patch: Partial<Omit<VideoGlobalEffects, "cursor" | "backdrop">> & {
    readonly backdrop?: BackdropSpec;
    readonly cursor?: Partial<VideoCursorEffects>;
  },
): VideoProjectDocument {
  const nextCursor: VideoCursorEffects = patch.cursor
    ? {
        ...doc.globalEffects.cursor,
        ...patch.cursor,
        scale: clampNumber(patch.cursor.scale ?? doc.globalEffects.cursor.scale, 0.75, 2.5),
        autoHideIdleMs: clampNumber(
          Math.round(patch.cursor.autoHideIdleMs ?? doc.globalEffects.cursor.autoHideIdleMs),
          0,
          30_000,
        ),
      }
    : doc.globalEffects.cursor;

  const normalizedPatchKeystrokes =
    patch.keystrokes !== undefined ? normalizeVideoKeystrokeEffects(patch.keystrokes) : undefined;

  return {
    ...doc,
    globalEffects: {
      ...doc.globalEffects,
      ...(patch.preset ? { preset: patch.preset } : {}),
      ...(patch.backdrop ? { backdrop: patch.backdrop } : {}),
      ...(patch.aspectRatio ? { aspectRatio: patch.aspectRatio } : {}),
      ...(normalizedPatchKeystrokes ? { keystrokes: normalizedPatchKeystrokes } : {}),
      cursor: nextCursor,
    },
  };
}

/**
 * Applies one of the 3 top-level visual presets while preserving manual user-authored
 * privacy redactions, callouts, spotlights, and manual zoom blocks.
 */
export function applyVideoEffectPreset(
  doc: VideoProjectDocument,
  preset: RecordingDefaultEffectsPreset,
  telemetry?: VideoTelemetryData,
): VideoProjectDocument {
  const hasTelemetry = Boolean(
    doc.telemetryRef ||
    doc.source.cursorHiddenInRaw ||
    (telemetry &&
      (telemetry.cursorSamples.length > 0 ||
        telemetry.clicks.length > 0 ||
        telemetry.marks.length > 0 ||
        (telemetry.keystrokes?.length ?? 0) > 0)),
  );
  const baseGlobal = createVideoGlobalEffectsForPreset(preset, {
    hasTelemetry,
    ...(doc.source.cursorHiddenInRaw === false ? { cursorMode: "hidden" } : {}),
  });
  const preservedKeystrokes = normalizeVideoKeystrokeEffects(doc.globalEffects.keystrokes);
  const nextGlobal: VideoGlobalEffects = preservedKeystrokes
    ? { ...baseGlobal, keystrokes: preservedKeystrokes }
    : baseGlobal;

  // Always preserve user-authored manual effects (especially privacy redactions)
  const manualEffects = doc.effects.filter((e) => e.origin !== "auto");

  let nextEffects: VideoEffectBlock[] = [...manualEffects];
  if (preset === "demo-pro" && telemetry) {
    for (const clip of doc.clips) {
      const autoZooms = generateAutoZoomBlocks(
        telemetry,
        clip.id,
        clip.sourceStartMs,
        clip.sourceEndMs,
      );
      for (const zoom of autoZooms) {
        // Keep manual zoom blocks intact; only add auto zooms that don't collide with manual zooms
        const collidesManual = manualEffects.some(
          (m) =>
            m.kind === "zoom" &&
            m.clipId === clip.id &&
            m.sourceStartMs < zoom.sourceEndMs &&
            m.sourceEndMs > zoom.sourceStartMs,
        );
        if (!collidesManual) {
          const uniqueId = generateNextEffectId(nextEffects, `auto-zoom-${clip.id}`);
          nextEffects = [...resolveZoomOverlap(nextEffects, { ...zoom, id: uniqueId })];
        }
      }
    }
  }

  return {
    ...doc,
    globalEffects: nextGlobal,
    effects: nextEffects,
  };
}

export function resetVideoProjectEdits(
  doc: VideoProjectDocument,
  options?: {
    readonly keepPresetEffects?: boolean;
    readonly telemetry?: VideoTelemetryData;
    readonly defaultEffects?: RecordingDefaultEffectsConfig;
  },
): VideoProjectDocument {
  if (options?.keepPresetEffects && options.defaultEffects) {
    return synthesizeInitialVideoDocument(
      doc.source,
      options.telemetry ?? EMPTY_VIDEO_TELEMETRY,
      options.defaultEffects,
      {
        exportPreset: doc.exportPreset,
        mute: false,
        telemetryRef: doc.telemetryRef,
      },
    );
  }
  return createVideoProjectDocument(doc.source, {
    exportPreset: doc.exportPreset,
    mute: false,
    preset: "raw",
    telemetryRef: doc.telemetryRef,
    cursorMode:
      doc.source.cursorHiddenInRaw === false
        ? "hidden"
        : doc.telemetryRef || doc.source.cursorHiddenInRaw
          ? "native-position"
          : "hidden",
  });
}

/**
 * Compatibility helper: trims the outer source boundaries across clips.
 */
export function setVideoTrim(
  doc: VideoProjectDocument,
  trim: VideoTrimRange,
): VideoProjectDocument {
  const durationMs = normalizeDurationMs(doc.source.durationMs);
  if (durationMs <= 0) {
    return { ...doc, clips: [], effects: [] };
  }

  const a = clampNumber(Math.round(trim.startMs), 0, durationMs);
  const b = clampNumber(Math.round(trim.endMs), 0, durationMs);
  let startMs = Math.min(a, b);
  let endMs = Math.max(a, b);
  const minSpan = Math.min(MIN_CLIP_DURATION_MS, durationMs);
  if (endMs - startMs < minSpan) {
    endMs = Math.min(durationMs, startMs + minSpan);
    if (endMs - startMs < minSpan) {
      startMs = Math.max(0, endMs - minSpan);
    }
  }

  if (doc.clips.length === 0) {
    return {
      ...doc,
      clips: [
        {
          id: "clip-1",
          sourceStartMs: startMs,
          sourceEndMs: endMs,
          speed: 1,
          mute: false,
          transitionIn: "none",
        },
      ],
    };
  }

  if (doc.clips.length === 1) {
    return trimVideoClip(doc, doc.clips[0]!.id, { startMs, endMs });
  }

  const nextClips: VideoClip[] = [];
  for (const clip of doc.clips) {
    const cs = Math.max(clip.sourceStartMs, startMs);
    const ce = Math.min(clip.sourceEndMs, endMs);
    if (ce > cs) {
      nextClips.push({ ...clip, sourceStartMs: cs, sourceEndMs: ce });
    }
  }
  if (nextClips.length === 0) {
    nextClips.push({
      id: doc.clips[0]!.id,
      sourceStartMs: startMs,
      sourceEndMs: endMs,
      speed: doc.clips[0]!.speed,
      mute: doc.clips[0]!.mute,
      transitionIn: "none",
    });
  }

  const clipMap = new Map(nextClips.map((c) => [c.id, c]));
  const nextEffects: VideoEffectBlock[] = [];
  for (const effect of doc.effects) {
    const clip = clipMap.get(effect.clipId);
    if (!clip) continue;
    const clamped = clampEffectToClip(effect, clip);
    if (clamped) nextEffects.push(clamped);
  }

  return {
    ...doc,
    clips: nextClips,
    effects: nextEffects,
  };
}

/**
 * Compatibility helper: carves a source-time cut range out of clips, splitting clips as needed.
 */
export function addCutSegment(
  doc: VideoProjectDocument,
  segment: VideoTrimRange,
): VideoProjectDocument {
  const durationMs = normalizeDurationMs(doc.source.durationMs);
  const normalized = normalizeCutSegment(segment, durationMs);
  if (!normalized) return doc;

  const nextClips: VideoClip[] = [];
  const clipRemap = new Map<string, readonly VideoClip[]>();

  for (const clip of doc.clips) {
    if (normalized.endMs <= clip.sourceStartMs || normalized.startMs >= clip.sourceEndMs) {
      nextClips.push(clip);
      clipRemap.set(clip.id, [clip]);
      continue;
    }

    const pieces: VideoClip[] = [];
    if (normalized.startMs > clip.sourceStartMs) {
      pieces.push({
        ...clip,
        sourceEndMs: normalized.startMs,
      });
    }
    if (normalized.endMs < clip.sourceEndMs) {
      const id =
        pieces.length === 0 ? clip.id : generateNextClipId([...doc.clips, ...nextClips, ...pieces]);
      pieces.push({
        ...clip,
        id,
        sourceStartMs: normalized.endMs,
        transitionIn: pieces.length === 0 ? clip.transitionIn : "none",
      });
    }
    for (const p of pieces) {
      nextClips.push(p);
    }
    clipRemap.set(clip.id, pieces);
  }

  const nextEffects: VideoEffectBlock[] = [];
  for (const effect of doc.effects) {
    const mappedClips = clipRemap.get(effect.clipId) ?? [];
    const spansMultiple =
      mappedClips.length > 1 &&
      mappedClips.filter(
        (targetClip) =>
          Math.min(effect.sourceEndMs, targetClip.sourceEndMs) >
          Math.max(effect.sourceStartMs, targetClip.sourceStartMs),
      ).length > 1;
    let emitted = 0;
    for (let i = 0; i < mappedClips.length; i += 1) {
      const targetClip = mappedClips[i]!;
      const id =
        emitted === 0
          ? effect.id
          : generateNextEffectId([...doc.effects, ...nextEffects], `${effect.id}-b`);
      const seamAdjusted = spansMultiple
        ? withSplitSeamTransition(effect, i === 0 ? "left" : "right")
        : effect;
      const clamped = clampEffectToClip({ ...seamAdjusted, id, clipId: targetClip.id }, targetClip);
      if (clamped) {
        nextEffects.push(clamped);
        emitted += 1;
      }
    }
  }

  return {
    ...doc,
    clips: nextClips,
    effects: nextEffects,
  };
}

export function setVideoMuted(doc: VideoProjectDocument, mute: boolean): VideoProjectDocument {
  if (doc.audio.mute === mute) {
    return doc;
  }
  return {
    ...doc,
    audio: { mute },
  };
}

export function setVideoExportPreset(
  doc: VideoProjectDocument,
  exportPreset: VideoExportPreset,
): VideoProjectDocument {
  if (doc.exportPreset === exportPreset) {
    return doc;
  }
  return {
    ...doc,
    exportPreset,
  };
}

export function computeKeptSegments(doc: VideoProjectDocument): readonly VideoTrimRange[] {
  return doc.clips
    .filter((clip) => clip.sourceEndMs > clip.sourceStartMs)
    .map((clip) => ({
      startMs: clip.sourceStartMs,
      endMs: clip.sourceEndMs,
    }));
}

export function computeVideoTimelineLayout(
  doc: VideoProjectDocument,
): readonly VideoTimelineClipSegment[] {
  const layout: VideoTimelineClipSegment[] = [];
  let cursorMs = 0;

  for (let i = 0; i < doc.clips.length; i += 1) {
    const clip = doc.clips[i]!;
    const sourceDurationMs = Math.max(0, clip.sourceEndMs - clip.sourceStartMs);
    if (sourceDurationMs <= 0) continue;
    const speed = normalizeVideoClipSpeed(clip.speed);
    const timelineDurationMs = Math.max(1, Math.round(sourceDurationMs / speed));
    const timelineStartMs = cursorMs;
    const timelineEndMs = cursorMs + timelineDurationMs;
    layout.push({
      clip,
      index: i,
      timelineStartMs,
      timelineEndMs,
      timelineDurationMs,
      sourceDurationMs,
    });
    cursorMs = timelineEndMs;
  }

  return layout;
}

export function computeEffectiveDurationMs(doc: VideoProjectDocument): number {
  const layout = computeVideoTimelineLayout(doc);
  return layout.length > 0 ? layout[layout.length - 1]!.timelineEndMs : 0;
}

export function timelineMsToSourceTime(
  doc: VideoProjectDocument,
  timelineMs: number,
): VideoTimelineMapping | null {
  const layout = computeVideoTimelineLayout(doc);
  if (layout.length === 0) return null;

  const totalMs = layout[layout.length - 1]!.timelineEndMs;
  const clampedMs = clampNumber(timelineMs, 0, totalMs);

  for (const seg of layout) {
    if (clampedMs < seg.timelineEndMs || seg === layout[layout.length - 1]) {
      const localTimelineMs = clampNumber(
        clampedMs - seg.timelineStartMs,
        0,
        seg.timelineDurationMs,
      );
      const speed = normalizeVideoClipSpeed(seg.clip.speed);
      const sourceTimeMs = clampNumber(
        seg.clip.sourceStartMs + localTimelineMs * speed,
        seg.clip.sourceStartMs,
        seg.clip.sourceEndMs,
      );
      return {
        clip: seg.clip,
        clipIndex: seg.index,
        sourceTimeMs,
        localTimelineMs,
      };
    }
  }

  return null;
}

export function sourceTimeToTimelineMs(
  doc: VideoProjectDocument,
  sourceTimeMs: number,
  preferredClipId?: string,
): number | null {
  const layout = computeVideoTimelineLayout(doc);
  if (layout.length === 0) return null;

  if (preferredClipId) {
    const preferred = layout.find((seg) => seg.clip.id === preferredClipId);
    if (
      preferred &&
      sourceTimeMs >= preferred.clip.sourceStartMs &&
      sourceTimeMs <= preferred.clip.sourceEndMs
    ) {
      const speed = normalizeVideoClipSpeed(preferred.clip.speed);
      return (
        preferred.timelineStartMs +
        Math.round((sourceTimeMs - preferred.clip.sourceStartMs) / speed)
      );
    }
  }

  for (const seg of layout) {
    if (sourceTimeMs >= seg.clip.sourceStartMs && sourceTimeMs <= seg.clip.sourceEndMs) {
      const speed = normalizeVideoClipSpeed(seg.clip.speed);
      return seg.timelineStartMs + Math.round((sourceTimeMs - seg.clip.sourceStartMs) / speed);
    }
  }

  return null;
}

export function hasClipEdits(doc: VideoProjectDocument): boolean {
  const durationMs = normalizeDurationMs(doc.source.durationMs);
  const hasAudioTrack = Boolean(doc.source.hasSystemAudio || doc.source.hasMicAudio);
  if (hasAudioTrack && doc.audio.mute) return true;
  if (durationMs <= 0) return doc.clips.length > 0;
  if (doc.clips.length !== 1) return true;
  const only = doc.clips[0]!;
  return (
    only.sourceStartMs > 0 ||
    only.sourceEndMs < durationMs ||
    only.speed !== 1 ||
    (hasAudioTrack && only.mute) ||
    (only.transitionIn ?? "none") !== "none"
  );
}

export function hasVisualEffects(doc: VideoProjectDocument): boolean {
  if (doc.globalEffects.backdrop.preset !== "none") return true;
  if (doc.globalEffects.aspectRatio !== "auto") return true;
  if (doc.globalEffects.cursor.mode !== "hidden") return true;
  if (doc.globalEffects.keystrokes?.enabled) return true;
  if (doc.effects.some((effect) => effect.enabled)) return true;
  return false;
}

export function hasVideoEdits(doc: VideoProjectDocument): boolean {
  return hasClipEdits(doc) || hasVisualEffects(doc);
}

export function needsVideoCompositeExport(doc: VideoProjectDocument): boolean {
  return (
    hasVisualEffects(doc) || doc.clips.some((clip) => (clip.transitionIn ?? "none") !== "none")
  );
}

/**
 * True when raw.mp4 still contains segments the user removed or regions covered by
 * privacy redaction effects, so dragging/copying raw.mp4 directly would leak secrets.
 */
export function hasUnexportedPrivacyProtections(doc: VideoProjectDocument): boolean {
  const durationMs = normalizeDurationMs(doc.source.durationMs);
  const hasRemovedFootage =
    durationMs > 0 &&
    (doc.clips.length !== 1 ||
      doc.clips[0]!.sourceStartMs > 0 ||
      doc.clips[0]!.sourceEndMs < durationMs);
  const hasActiveRedact = doc.effects.some((effect) => effect.enabled && effect.kind === "redact");
  const hasAudioTrack = Boolean(doc.source.hasSystemAudio || doc.source.hasMicAudio);
  const hasMutedAudio = hasAudioTrack && (doc.audio.mute || doc.clips.some((clip) => clip.mute));
  return hasRemovedFootage || hasActiveRedact || hasMutedAudio;
}

/**
 * Computes deterministic stage dimensions & inner video frame rect shared identically
 * between Renderer Canvas preview and Swift Metal/CoreImage export.
 */
export function computeStageLayout(
  sourceWidth: number,
  sourceHeight: number,
  backdrop: BackdropSpec,
  aspectRatio: VideoAspectRatio,
): VideoStageLayout {
  const srcW = toEvenDimension(positiveFinite(sourceWidth, 1280));
  const srcH = toEvenDimension(positiveFinite(sourceHeight, 720));

  if (backdrop.preset === "none" && aspectRatio === "auto") {
    return {
      stageWidth: srcW,
      stageHeight: srcH,
      videoFrameRect: { x: 0, y: 0, width: srcW, height: srcH },
      padding: 0,
      innerRadius: 0,
      outerRadius: 0,
      sourceWidth: srcW,
      sourceHeight: srcH,
    };
  }

  const unitScale = clampNumber(Math.min(srcW, srcH) / 720, 0.75, 2.5);
  let padding =
    backdrop.preset === "none" ? 0 : Math.round(Math.max(0, backdrop.padding) * unitScale);
  let innerRadius =
    backdrop.preset === "none" ? 0 : Math.round(Math.max(0, backdrop.innerRadius) * unitScale);
  let outerRadius =
    backdrop.preset === "none" ? 0 : Math.round(Math.max(0, backdrop.outerRadius) * unitScale);

  let stageW = srcW + padding * 2;
  let stageH = srcH + padding * 2;

  let targetRatio: number | null = null;
  if (aspectRatio === "16:9") {
    targetRatio = 16 / 9;
  } else if (aspectRatio === "4:3") {
    targetRatio = 4 / 3;
  } else if (aspectRatio === "1:1") {
    targetRatio = 1;
  } else if (backdrop.preset === "presentation-16-9") {
    targetRatio = 16 / 9;
  }

  if (targetRatio !== null) {
    const currentRatio = stageW / Math.max(1, stageH);
    if (currentRatio < targetRatio) {
      stageW = Math.ceil(stageH * targetRatio);
    } else if (currentRatio > targetRatio) {
      stageH = Math.ceil(stageW / targetRatio);
    }
  }

  let frameW = srcW;
  let frameH = srcH;

  // Clamp final stage within max 4K video limits while preserving exact aspect ratio
  const downscale = Math.min(
    1,
    RECORDING_LIMITS.maxVideoWidth / Math.max(1, stageW),
    RECORDING_LIMITS.maxVideoHeight / Math.max(1, stageH),
  );
  if (downscale < 1) {
    stageW = stageW * downscale;
    stageH = stageH * downscale;
    frameW = Math.max(RECORDING_LIMITS.minDimensionPx, Math.round(frameW * downscale));
    frameH = Math.max(RECORDING_LIMITS.minDimensionPx, Math.round(frameH * downscale));
    padding = Math.round(padding * downscale);
    innerRadius = Math.round(innerRadius * downscale);
    outerRadius = Math.round(outerRadius * downscale);
  }

  const finalStageW = toEvenDimension(stageW);
  const finalStageH = toEvenDimension(stageH);
  const clampedFrameW = Math.min(
    finalStageW,
    Math.max(RECORDING_LIMITS.minDimensionPx, Math.round(frameW)),
  );
  const clampedFrameH = Math.min(
    finalStageH,
    Math.max(RECORDING_LIMITS.minDimensionPx, Math.round(frameH)),
  );

  return {
    stageWidth: finalStageW,
    stageHeight: finalStageH,
    videoFrameRect: {
      x: Math.round((finalStageW - clampedFrameW) / 2),
      y: Math.round((finalStageH - clampedFrameH) / 2),
      width: clampedFrameW,
      height: clampedFrameH,
    },
    padding,
    innerRadius,
    outerRadius,
    sourceWidth: srcW,
    sourceHeight: srcH,
  };
}

export function computeVideoStageDimensions(doc: VideoProjectDocument): VideoStageLayout {
  return computeStageLayout(
    doc.source.width,
    doc.source.height,
    doc.globalEffects.backdrop,
    doc.globalEffects.aspectRatio,
  );
}

export interface VideoExportEstimate {
  readonly preset: VideoExportPreset;
  readonly effectiveDurationMs: number;
  readonly estimatedBytes: number;
  readonly withinPrLimit: boolean;
  readonly gifTooLong: boolean;
  readonly gifWarnLong: boolean;
  readonly isOriginalDirectCopy: boolean;
}

/**
 * Computes a realistic, deterministic output size estimate in bytes for the
 * active clip speeds, backdrop output dimensions, effects, and audio state.
 */
export function estimateVideoExportBytes(
  doc: VideoProjectDocument,
  preset: VideoExportPreset = doc.exportPreset,
): VideoExportEstimate {
  const sourceDurationMs = normalizeDurationMs(doc.source.durationMs);
  const effectiveDurationMs = computeEffectiveDurationMs(doc);
  const effectiveSec = effectiveDurationMs / 1000;
  const edited = hasVideoEdits(doc);
  const hasSourceAudio = Boolean(doc.source.hasSystemAudio || doc.source.hasMicAudio);
  const hasAnyUnmutedClip = doc.clips.some((clip) => !clip.mute);
  const hasExportAudio = hasSourceAudio && !doc.audio.mute && hasAnyUnmutedClip;

  const srcWidth = Math.max(16, Math.round(positiveFinite(doc.source.width, 1280)));
  const srcHeight = Math.max(16, Math.round(positiveFinite(doc.source.height, 720)));
  const stage = computeVideoStageDimensions(doc);
  const width = stage.stageWidth;
  const height = stage.stageHeight;
  const fps = Math.max(1, Math.round(positiveFinite(doc.source.fps, 30)));
  const sourceBytes =
    typeof doc.source.byteSize === "number" &&
    Number.isFinite(doc.source.byteSize) &&
    doc.source.byteSize > 0
      ? Math.round(doc.source.byteSize)
      : 0;
  const minEditedFloor = Math.min(32 * 1024, sourceBytes || 32 * 1024);

  const stageAreaScale = clampNumber(
    Math.sqrt((width * height) / Math.max(1, srcWidth * srcHeight)),
    0.5,
    2.2,
  );

  // Baseline original-quality estimate
  let originalEstimate = 0;
  if (effectiveDurationMs <= 0) {
    originalEstimate = 0;
  } else if (!edited && sourceBytes > 0) {
    originalEstimate = sourceBytes;
  } else if (sourceBytes > 0 && sourceDurationMs > 0) {
    const ratio = clampNumber(effectiveDurationMs / sourceDurationMs, 0, 2);
    const muteFactor = hasSourceAudio && !hasExportAudio ? 0.94 : 1;
    const visualFactor = hasVisualEffects(doc) ? Math.max(1.05, stageAreaScale) : 1;
    originalEstimate = Math.max(
      minEditedFloor,
      Math.round(sourceBytes * ratio * muteFactor * visualFactor),
    );
  } else {
    // Fallback heuristic (~4.5 Mbps for 1080p30 screen content)
    const pixelScale = Math.sqrt((width * height) / (1920 * 1080));
    const fpsScale = Math.sqrt(fps / 30);
    const videoBps = clampNumber(4_500_000 * pixelScale * fpsScale, 900_000, 16_000_000);
    const audioBps = hasExportAudio ? 128_000 : 0;
    originalEstimate = Math.max(
      minEditedFloor,
      Math.round(((videoBps + audioBps) / 8) * effectiveSec),
    );
  }

  let estimatedBytes = originalEstimate;
  if (preset === "mp4-pr-10mb") {
    if (effectiveDurationMs <= 0) {
      estimatedBytes = 0;
    } else {
      const prAudioBps = !hasExportAudio
        ? 0
        : effectiveSec > 180
          ? 64_000
          : effectiveSec > 60
            ? 96_000
            : 128_000;
      const areaScale = clampNumber(Math.sqrt((width * height) / (1920 * 1080)), 0.45, 1.15);
      const naturalPrBps = 3_600_000 * areaScale + prAudioBps;
      const naturalPrBytes = Math.round((naturalPrBps / 8) * effectiveSec);
      const minPrBytes = Math.round(((SWIFT_PR_MIN_VIDEO_BPS + prAudioBps) / 8) * effectiveSec);
      const budgetedBytes = Math.max(
        minPrBytes,
        Math.min(SWIFT_PR_TARGET_BUDGET_BYTES, naturalPrBytes),
      );
      const cappedBytes =
        originalEstimate > 0 ? Math.min(originalEstimate, budgetedBytes) : budgetedBytes;
      estimatedBytes = Math.max(minEditedFloor, cappedBytes);
    }
  } else if (preset === "gif-compact") {
    if (effectiveDurationMs <= 0) {
      estimatedBytes = 0;
    } else {
      const scale = Math.min(
        1,
        RECORDING_LIMITS.gifMaxWidth / width,
        RECORDING_LIMITS.gifMaxWidth / height,
      );
      const scaledWidth = Math.max(16, Math.round(width * scale));
      const scaledHeight = Math.max(16, Math.round(height * scale));
      const areaRatio = clampNumber((scaledWidth * scaledHeight) / (720 * 405), 0.35, 1.35);
      const bytesPerSec = 170 * 1024 * areaRatio;
      estimatedBytes = Math.max(24 * 1024, Math.round(bytesPerSec * effectiveSec));
    }
  }

  return {
    preset,
    effectiveDurationMs,
    estimatedBytes,
    withinPrLimit: estimatedBytes <= RECORDING_LIMITS.prMaxBytes,
    gifTooLong: effectiveDurationMs > RECORDING_LIMITS.gifHardDurationMs,
    gifWarnLong: effectiveDurationMs > RECORDING_LIMITS.gifWarnDurationMs,
    isOriginalDirectCopy: preset === "mp4-original" && !edited,
  };
}
