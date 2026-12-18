import type { VideoCursorEffects, VideoCursorSmoothing, ZoomEffectBlock } from "./video-doc";

export type TelemetryCursorShape = "arrow" | "ibeam" | "pointer";
export type TelemetryMouseButton = "left" | "right";

export interface VideoTelemetryCursorSample {
  readonly tMs: number;
  readonly x: number;
  readonly y: number;
  readonly shape: TelemetryCursorShape;
  readonly inside: boolean;
}

export interface VideoTelemetryClick {
  readonly tMs: number;
  readonly x: number;
  readonly y: number;
  readonly button: TelemetryMouseButton;
}

export interface VideoTelemetryMark {
  readonly tMs: number;
  readonly x: number;
  readonly y: number;
}

export interface VideoTelemetryKeystroke {
  readonly tMs: number;
  readonly label: string;
  readonly isShortcut: boolean;
}

export interface EvaluatedKeystrokePill {
  readonly label: string;
  readonly isShortcut: boolean;
  readonly alpha: number;
  readonly ageMs: number;
}

export const KEYSTROKE_DISPLAY_DURATION_MS = 1500;
export const KEYSTROKE_FADE_OUT_MS = 320;
export const MAX_VISIBLE_KEYSTROKE_PILLS = 3;

export interface VideoTelemetryData {
  readonly version: 1;
  readonly cursorSamples: readonly VideoTelemetryCursorSample[];
  readonly clicks: readonly VideoTelemetryClick[];
  readonly marks: readonly VideoTelemetryMark[];
  readonly keystrokes?: readonly VideoTelemetryKeystroke[];
}

export const EMPTY_VIDEO_TELEMETRY: VideoTelemetryData = {
  version: 1,
  cursorSamples: [],
  clicks: [],
  marks: [],
  keystrokes: [],
};

export const CURSOR_SPRING_OMEGA: Readonly<Record<VideoCursorSmoothing, number>> = {
  none: 0,
  gentle: 13.5,
  snappy: 22.0,
};

export const CLICK_RIPPLE_DURATION_MS = 280;
export const CURSOR_IDLE_FADE_MS = 250;

export const AUTO_ZOOM_DEFAULTS = {
  clusterGapMs: 1050,
  clusterMaxDist: 0.1,
  defaultScale: 1.6,
  markScale: 1.85,
  enterMs: 320,
  exitMs: 360,
  minHoldMs: 1000,
  leadInMs: 220,
  tailOutMs: 750,
  departDist: 0.18,
  departExitLeadMs: 260,
  minPostClickMs: 320,
  minBlockDurationMs: 500,
  minGapMs: 200,
  highFreqWindowMs: 5000,
  highFreqMaxClicks: 8,
} as const;

export interface SmoothedCursorSample {
  readonly tMs: number;
  readonly x: number;
  readonly y: number;
  readonly shape: TelemetryCursorShape;
  readonly inside: boolean;
  readonly lastActiveMs: number;
}

export interface ActiveClickRipple {
  readonly x: number;
  readonly y: number;
  readonly button: TelemetryMouseButton;
  readonly progress: number;
}

export interface EvaluatedCursorState {
  readonly visible: boolean;
  readonly x: number;
  readonly y: number;
  readonly shape: TelemetryCursorShape;
  readonly alpha: number;
  readonly scale: number;
  readonly ripples: readonly ActiveClickRipple[];
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

function normalizeShape(raw: unknown): TelemetryCursorShape {
  if (raw === "ibeam" || raw === "pointer") {
    return raw;
  }
  return "arrow";
}

function normalizeButton(raw: unknown): TelemetryMouseButton {
  return raw === "right" ? "right" : "left";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

const LEGACY_EPOCH_OFFSET_THRESHOLD_MS = 1_000_000_000;
const LEGACY_EPOCH_MAX_SPAN_GRACE_MS = 5_000;
const LEGACY_EPOCH_DEFAULT_MAX_SPAN_MS = 86_400_000;

/**
 * Parses append-only `telemetry.jsonl` emitted by SnapHelper.
 * Malformed or truncated trailing lines (e.g. from crash recovery) are safely ignored.
 * Also recovers legacy recordings whose timestamps were shifted by a constant wall-clock
 * epoch offset (all `t >= 1_000_000_000` ms with a plausible recording span).
 */
export function parseVideoTelemetryJsonl(
  jsonl: string,
  maxDurationMs?: number,
): VideoTelemetryData {
  if (!jsonl || typeof jsonl !== "string") {
    return EMPTY_VIDEO_TELEMETRY;
  }

  const maxMs =
    typeof maxDurationMs === "number" && Number.isFinite(maxDurationMs) && maxDurationMs >= 0
      ? Math.round(maxDurationMs)
      : null;

  const cursorSamples: VideoTelemetryCursorSample[] = [];
  const clicks: VideoTelemetryClick[] = [];
  const marks: VideoTelemetryMark[] = [];
  const keystrokes: VideoTelemetryKeystroke[] = [];

  let minRawT = Number.POSITIVE_INFINITY;
  let maxRawT = Number.NEGATIVE_INFINITY;

  const lines = jsonl.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    const rec = parsed as Record<string, unknown>;
    const rawT = rec.t ?? rec.tMs;
    if (!isFiniteNumber(rawT) || rawT < 0) continue;
    const tMs = Math.round(rawT);

    const kind = rec.k ?? rec.kind;
    if (kind === "key" || kind === "keystroke") {
      const rawLabel = rec.label ?? rec.l;
      if (typeof rawLabel !== "string") continue;
      const label = rawLabel.trim().slice(0, 24);
      if (!label) continue;
      const isShortcut = typeof rec.s === "boolean" ? rec.s : Boolean(rec.isShortcut);
      if (tMs < minRawT) minRawT = tMs;
      if (tMs > maxRawT) maxRawT = tMs;
      keystrokes.push({ tMs, label, isShortcut });
      continue;
    }

    if (!isFiniteNumber(rec.x) || !isFiniteNumber(rec.y)) continue;
    const x = clamp(rec.x, -0.25, 1.25);
    const y = clamp(rec.y, -0.25, 1.25);

    if (kind === "c" || kind === "cursor") {
      const inside = typeof rec.in === "boolean" ? rec.in : rec.inside !== false;
      if (tMs < minRawT) minRawT = tMs;
      if (tMs > maxRawT) maxRawT = tMs;
      cursorSamples.push({
        tMs,
        x: clamp(x, 0, 1),
        y: clamp(y, 0, 1),
        shape: normalizeShape(rec.s ?? rec.shape),
        inside,
      });
    } else if (kind === "click") {
      if (tMs < minRawT) minRawT = tMs;
      if (tMs > maxRawT) maxRawT = tMs;
      clicks.push({
        tMs,
        x: clamp(x, 0, 1),
        y: clamp(y, 0, 1),
        button: normalizeButton(rec.b ?? rec.button),
      });
    } else if (kind === "mark") {
      if (tMs < minRawT) minRawT = tMs;
      if (tMs > maxRawT) maxRawT = tMs;
      marks.push({
        tMs,
        x: clamp(x, 0, 1),
        y: clamp(y, 0, 1),
      });
    }
  }

  // Rebase legacy recordings affected by the pre-fix CFAbsoluteTime vs monotonic-host-clock offset
  const maxAllowedSpan =
    (maxMs ?? LEGACY_EPOCH_DEFAULT_MAX_SPAN_MS) + LEGACY_EPOCH_MAX_SPAN_GRACE_MS;
  const epochRebaseMs =
    Number.isFinite(minRawT) &&
    minRawT >= LEGACY_EPOCH_OFFSET_THRESHOLD_MS &&
    maxRawT - minRawT <= maxAllowedSpan
      ? minRawT
      : 0;

  const finalize = <T extends { readonly tMs: number }>(items: readonly T[]): T[] => {
    const out: T[] = [];
    for (const item of items) {
      const adjustedT = item.tMs - epochRebaseMs;
      if (adjustedT < 0) continue;
      if (maxMs !== null && adjustedT > maxMs) continue;
      out.push(epochRebaseMs > 0 ? { ...item, tMs: adjustedT } : item);
    }
    out.sort((a, b) => a.tMs - b.tMs);
    return out;
  };

  const finalCursorSamples = finalize(cursorSamples);
  const finalClicks = finalize(clicks);
  const finalMarks = finalize(marks);
  const finalKeystrokes = finalize(keystrokes);

  return {
    version: 1,
    cursorSamples: finalCursorSamples,
    clicks: finalClicks,
    marks: finalMarks,
    ...(finalKeystrokes.length > 0 ? { keystrokes: finalKeystrokes } : {}),
  };
}

export function serializeVideoTelemetryJsonl(data: VideoTelemetryData): string {
  type EventRow = { readonly t: number; readonly line: string };
  const rows: EventRow[] = [];

  for (const sample of data.cursorSamples) {
    rows.push({
      t: sample.tMs,
      line: JSON.stringify({
        t: Math.round(sample.tMs),
        k: "c",
        x: Number(sample.x.toFixed(5)),
        y: Number(sample.y.toFixed(5)),
        s: sample.shape,
        in: sample.inside,
      }),
    });
  }

  for (const click of data.clicks) {
    rows.push({
      t: click.tMs,
      line: JSON.stringify({
        t: Math.round(click.tMs),
        k: "click",
        x: Number(click.x.toFixed(5)),
        y: Number(click.y.toFixed(5)),
        b: click.button,
      }),
    });
  }

  for (const mark of data.marks) {
    rows.push({
      t: mark.tMs,
      line: JSON.stringify({
        t: Math.round(mark.tMs),
        k: "mark",
        x: Number(mark.x.toFixed(5)),
        y: Number(mark.y.toFixed(5)),
      }),
    });
  }

  for (const key of data.keystrokes ?? []) {
    rows.push({
      t: key.tMs,
      line: JSON.stringify({
        t: Math.round(key.tMs),
        k: "key",
        label: key.label,
        s: key.isShortcut,
      }),
    });
  }

  rows.sort((a, b) => a.t - b.t);
  return rows.length > 0 ? `${rows.map((r) => r.line).join("\n")}\n` : "";
}

export function truncateVideoTelemetry(
  data: VideoTelemetryData,
  maxDurationMs: number,
): VideoTelemetryData {
  const maxMs = Math.max(0, Math.round(maxDurationMs));
  const keystrokes = (data.keystrokes ?? []).filter((k) => k.tMs >= 0 && k.tMs <= maxMs);
  return {
    version: 1,
    cursorSamples: data.cursorSamples.filter((s) => s.tMs >= 0 && s.tMs <= maxMs),
    clicks: data.clicks.filter((c) => c.tMs >= 0 && c.tMs <= maxMs),
    marks: data.marks.filter((m) => m.tMs >= 0 && m.tMs <= maxMs),
    ...(keystrokes.length > 0 ? { keystrokes } : {}),
  };
}

/**
 * Evaluates visible keystroke pills at `sourceTimeMs` for both live preview and Video Studio playback.
 */
export function evaluateActiveKeystrokes(
  keystrokes: readonly VideoTelemetryKeystroke[] | undefined,
  sourceTimeMs: number,
  options?: {
    readonly scope?: "shortcuts-only" | "all";
    readonly holdMs?: number;
    readonly fadeOutMs?: number;
    readonly maxVisible?: number;
    readonly minSourceMs?: number;
    readonly clipSpeed?: number;
  },
): readonly EvaluatedKeystrokePill[] {
  if (!keystrokes || keystrokes.length === 0 || !Number.isFinite(sourceTimeMs)) {
    return [];
  }
  const scope = options?.scope ?? "shortcuts-only";
  const holdMs = Math.max(200, options?.holdMs ?? KEYSTROKE_DISPLAY_DURATION_MS);
  const fadeOutMs = Math.min(holdMs, Math.max(80, options?.fadeOutMs ?? KEYSTROKE_FADE_OUT_MS));
  const maxVisible = Math.max(1, options?.maxVisible ?? MAX_VISIBLE_KEYSTROKE_PILLS);
  const speed =
    typeof options?.clipSpeed === "number" &&
    Number.isFinite(options.clipSpeed) &&
    options.clipSpeed > 0
      ? options.clipSpeed
      : 1;
  const rawMinT = sourceTimeMs - holdMs * speed;
  const minSourceT =
    typeof options?.minSourceMs === "number" && Number.isFinite(options.minSourceMs)
      ? Math.max(options.minSourceMs, rawMinT)
      : rawMinT;

  const active: EvaluatedKeystrokePill[] = [];
  for (let i = keystrokes.length - 1; i >= 0; i -= 1) {
    const item = keystrokes[i]!;
    if (item.tMs > sourceTimeMs) continue;
    if (item.tMs < minSourceT) break;
    if (scope === "shortcuts-only" && !item.isShortcut) continue;
    const ageMs = (sourceTimeMs - item.tMs) / speed;
    const remainingMs = holdMs - ageMs;
    const alpha =
      ageMs < 90
        ? clamp(ageMs / 90, 0.25, 1)
        : remainingMs < fadeOutMs
          ? clamp(remainingMs / fadeOutMs, 0, 1)
          : 1;
    if (alpha <= 0.02) continue;
    active.push({
      label: item.label,
      isShortcut: item.isShortcut,
      alpha,
      ageMs,
    });
    if (active.length >= maxVisible) break;
  }
  return active.toReversed();
}

function stepCriticallyDampedSpring(
  current: number,
  velocity: number,
  target: number,
  omega: number,
  dt: number,
): { readonly value: number; readonly velocity: number } {
  const delta = current - target;
  const decay = Math.exp(-omega * dt);
  const nextValue = target + (delta + (velocity + omega * delta) * dt) * decay;
  const nextVelocity = (velocity - (velocity + omega * delta) * omega * dt) * decay;
  return { value: nextValue, velocity: nextVelocity };
}

/**
 * Deterministic single-pass critically damped spring smoother for 60Hz cursor samples.
 * Shared verbatim in math with Swift `VideoEffectsEvaluator` so preview and export match <= 1px.
 */
export function buildSmoothedCursorTrack(
  samples: readonly VideoTelemetryCursorSample[],
  smoothing: VideoCursorSmoothing,
  clicks: readonly VideoTelemetryClick[] = [],
): readonly SmoothedCursorSample[] {
  if (samples.length === 0) {
    return [];
  }

  const omega = CURSOR_SPRING_OMEGA[smoothing];
  const result: SmoothedCursorSample[] = [];
  const first = samples[0]!;

  let x = first.x;
  let y = first.y;
  let vx = 0;
  let vy = 0;
  let lastRawX = first.x;
  let lastRawY = first.y;
  let lastActiveMs = first.tMs;
  let clickIdx = 0;

  for (let i = 0; i < samples.length; i += 1) {
    const sample = samples[i]!;
    const prev = i > 0 ? samples[i - 1]! : sample;
    const dtMs = Math.max(0, sample.tMs - prev.tMs);
    const dtSec = dtMs / 1000;

    while (clickIdx < clicks.length && clicks[clickIdx]!.tMs <= sample.tMs) {
      lastActiveMs = Math.max(lastActiveMs, clicks[clickIdx]!.tMs);
      clickIdx += 1;
    }

    const rawDist = Math.hypot(sample.x - lastRawX, sample.y - lastRawY);
    if (i === 0 || rawDist > 0.002 || sample.inside !== prev.inside) {
      lastActiveMs = Math.max(lastActiveMs, sample.tMs);
      lastRawX = sample.x;
      lastRawY = sample.y;
    }

    if (i === 0 || omega <= 0 || dtSec <= 0 || dtSec > 0.25 || !prev.inside || !sample.inside) {
      x = sample.x;
      y = sample.y;
      vx = 0;
      vy = 0;
    } else {
      const nextX = stepCriticallyDampedSpring(x, vx, sample.x, omega, dtSec);
      const nextY = stepCriticallyDampedSpring(y, vy, sample.y, omega, dtSec);
      x = clamp(nextX.value, 0, 1);
      vx = nextX.velocity;
      y = clamp(nextY.value, 0, 1);
      vy = nextY.velocity;
    }

    result.push({
      tMs: sample.tMs,
      x,
      y,
      shape: sample.shape,
      inside: sample.inside,
      lastActiveMs,
    });
  }

  return result;
}

export function sampleCursorAtSourceMs(
  smoothedTrack: readonly SmoothedCursorSample[],
  clicks: readonly VideoTelemetryClick[],
  sourceTimeMs: number,
  cursor: VideoCursorEffects,
): EvaluatedCursorState {
  if (cursor.mode === "hidden" || smoothedTrack.length === 0) {
    return {
      visible: false,
      x: 0.5,
      y: 0.5,
      shape: "arrow",
      alpha: 0,
      scale: 1,
      ripples: [],
    };
  }

  // Binary search for largest index with tMs <= sourceTimeMs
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
  const b = smoothedTrack[Math.min(lo + 1, smoothedTrack.length - 1)]!;

  let x = a.x;
  let y = a.y;
  let inside = a.inside;
  const shape = a.shape;
  const lastActiveMs = a.lastActiveMs;

  if (b.tMs > a.tMs && sourceTimeMs >= a.tMs && sourceTimeMs <= b.tMs) {
    const dt = b.tMs - a.tMs;
    if (dt <= 250 && a.inside && b.inside) {
      const ratio = (sourceTimeMs - a.tMs) / dt;
      x = a.x + (b.x - a.x) * ratio;
      y = a.y + (b.y - a.y) * ratio;
    } else {
      inside = a.inside;
    }
  }

  const effectiveScale = cursor.mode === "native-position" ? 1 : clamp(cursor.scale, 0.75, 2.5);
  const autoHideIdleMs = cursor.mode === "native-position" ? 0 : Math.max(0, cursor.autoHideIdleMs);

  let alpha = inside ? 1 : 0;
  if (inside && autoHideIdleMs > 0) {
    const idleMs = Math.max(0, sourceTimeMs - lastActiveMs);
    if (idleMs > autoHideIdleMs) {
      const fadeProgress = clamp((idleMs - autoHideIdleMs) / CURSOR_IDLE_FADE_MS, 0, 1);
      alpha = 1 - fadeProgress;
    }
  }

  const ripples: ActiveClickRipple[] = [];
  if (cursor.mode === "enhanced" && cursor.clickRipple !== "none") {
    for (const click of clicks) {
      const elapsed = sourceTimeMs - click.tMs;
      if (elapsed >= 0 && elapsed <= CLICK_RIPPLE_DURATION_MS) {
        ripples.push({
          x: click.x,
          y: click.y,
          button: click.button,
          progress: clamp(elapsed / CLICK_RIPPLE_DURATION_MS, 0, 1),
        });
      }
    }
  }

  return {
    visible: (inside && alpha > 0.005) || ripples.length > 0,
    x: clamp(x, 0, 1),
    y: clamp(y, 0, 1),
    shape,
    alpha,
    scale: effectiveScale,
    ripples,
  };
}

interface ZoomTriggerEvent {
  readonly tMs: number;
  readonly x: number;
  readonly y: number;
  readonly isMark: boolean;
}

/**
 * Deterministically clusters telemetry clicks and manual highlight marks into
 * non-overlapping, editable ZoomEffectBlocks anchored to `clipId`.
 */
export function generateAutoZoomBlocks(
  telemetry: VideoTelemetryData,
  clipId: string,
  clipStartMs: number,
  clipEndMs: number,
): readonly ZoomEffectBlock[] {
  const startBound = Math.max(0, Math.round(clipStartMs));
  const endBound = Math.max(startBound, Math.round(clipEndMs));
  if (endBound - startBound < AUTO_ZOOM_DEFAULTS.minBlockDurationMs) {
    return [];
  }

  const inRangeClicks = telemetry.clicks.filter((c) => c.tMs >= startBound && c.tMs <= endBound);
  const inRangeMarks = telemetry.marks.filter((m) => m.tMs >= startBound && m.tMs <= endBound);

  // High-frequency noise suppression: skip rapid click spam (> 8 clicks within 5s)
  const filteredClicks: VideoTelemetryClick[] = [];
  for (let i = 0; i < inRangeClicks.length; i += 1) {
    const click = inRangeClicks[i]!;
    let windowCount = 0;
    const halfWin = AUTO_ZOOM_DEFAULTS.highFreqWindowMs / 2;
    for (let j = 0; j < inRangeClicks.length; j += 1) {
      if (Math.abs(inRangeClicks[j]!.tMs - click.tMs) <= halfWin) {
        windowCount += 1;
      }
    }
    if (windowCount <= AUTO_ZOOM_DEFAULTS.highFreqMaxClicks) {
      filteredClicks.push(click);
    }
  }

  const events: ZoomTriggerEvent[] = [
    ...filteredClicks.map((c) => ({ tMs: c.tMs, x: c.x, y: c.y, isMark: false })),
    ...inRangeMarks.map((m) => ({ tMs: m.tMs, x: m.x, y: m.y, isMark: true })),
  ].toSorted((a, b) => a.tMs - b.tMs);

  if (events.length === 0) {
    return [];
  }

  const cursorSamples = telemetry.cursorSamples;
  const cursorLeftBetween = (tStart: number, tEnd: number): boolean => {
    for (const sample of cursorSamples) {
      if (sample.tMs <= tStart) continue;
      if (sample.tMs >= tEnd) break;
      if (!sample.inside) return true;
    }
    return false;
  };

  // Group into tight per-target clusters (bounded by time gap, step distance, centroid spread, and frame exit)
  const clusters: ZoomTriggerEvent[][] = [];
  for (const ev of events) {
    const current = clusters[clusters.length - 1];
    if (!current) {
      clusters.push([ev]);
      continue;
    }
    const last = current[current.length - 1]!;
    const gap = ev.tMs - last.tMs;
    const stepDist = Math.hypot(ev.x - last.x, ev.y - last.y);
    const centroidX = current.reduce((acc, item) => acc + item.x, 0) / current.length;
    const centroidY = current.reduce((acc, item) => acc + item.y, 0) / current.length;
    const centroidDist = Math.hypot(ev.x - centroidX, ev.y - centroidY);
    if (
      gap <= AUTO_ZOOM_DEFAULTS.clusterGapMs &&
      stepDist <= AUTO_ZOOM_DEFAULTS.clusterMaxDist &&
      centroidDist <= AUTO_ZOOM_DEFAULTS.clusterMaxDist &&
      !cursorLeftBetween(last.tMs, ev.tMs)
    ) {
      current.push(ev);
    } else {
      clusters.push([ev]);
    }
  }

  const blocks: ZoomEffectBlock[] = [];
  for (let idx = 0; idx < clusters.length; idx += 1) {
    const cluster = clusters[idx]!;
    const first = cluster[0]!;
    const last = cluster[cluster.length - 1]!;
    const hasMark = cluster.some((e) => e.isMark);

    const markEvents = cluster.filter((e) => e.isMark);
    const anchorSource = markEvents.length > 0 ? markEvents : cluster;
    const avgX = anchorSource.reduce((acc, item) => acc + item.x, 0) / anchorSource.length;
    const avgY = anchorSource.reduce((acc, item) => acc + item.y, 0) / anchorSource.length;

    let sourceStartMs = clamp(first.tMs - AUTO_ZOOM_DEFAULTS.leadInMs, startBound, endBound);
    let sourceEndMs = clamp(
      Math.max(
        last.tMs + AUTO_ZOOM_DEFAULTS.tailOutMs,
        sourceStartMs + AUTO_ZOOM_DEFAULTS.minHoldMs,
      ),
      sourceStartMs,
      endBound,
    );

    // Trim trailing hold early if the cursor leaves the capture frame or departs far from the clicked target
    const earliestReleaseMs = Math.min(endBound, last.tMs + AUTO_ZOOM_DEFAULTS.minPostClickMs);
    for (const sample of cursorSamples) {
      if (sample.tMs <= last.tMs) continue;
      if (sample.tMs >= sourceEndMs) break;
      if (!sample.inside) {
        sourceEndMs = Math.min(sourceEndMs, Math.max(earliestReleaseMs, sample.tMs));
        break;
      }
      const distFromAnchor = Math.hypot(sample.x - avgX, sample.y - avgY);
      if (distFromAnchor > AUTO_ZOOM_DEFAULTS.departDist) {
        sourceEndMs = Math.min(
          sourceEndMs,
          Math.max(earliestReleaseMs, sample.tMs + AUTO_ZOOM_DEFAULTS.departExitLeadMs),
        );
        break;
      }
    }

    // Ensure non-overlapping invariant with previous block
    const prev = blocks[blocks.length - 1];
    const minAllowedStart = prev
      ? Math.max(startBound, prev.sourceEndMs + AUTO_ZOOM_DEFAULTS.minGapMs)
      : startBound;
    if (sourceStartMs < minAllowedStart) {
      sourceStartMs = minAllowedStart;
      if (sourceEndMs < sourceStartMs + AUTO_ZOOM_DEFAULTS.minBlockDurationMs) {
        sourceEndMs = Math.min(endBound, sourceStartMs + AUTO_ZOOM_DEFAULTS.minHoldMs);
      }
    }

    // Pull start slightly earlier when a late click is clamped against clip end
    if (sourceEndMs - sourceStartMs < AUTO_ZOOM_DEFAULTS.minBlockDurationMs) {
      sourceStartMs = Math.max(
        minAllowedStart,
        sourceEndMs - AUTO_ZOOM_DEFAULTS.minBlockDurationMs,
      );
    }

    if (sourceEndMs - sourceStartMs < AUTO_ZOOM_DEFAULTS.minBlockDurationMs) {
      continue;
    }

    blocks.push({
      id: `auto-zoom-${idx + 1}`,
      kind: "zoom",
      clipId,
      sourceStartMs: Math.round(sourceStartMs),
      sourceEndMs: Math.round(sourceEndMs),
      enabled: true,
      origin: "auto",
      scale: hasMark ? AUTO_ZOOM_DEFAULTS.markScale : AUTO_ZOOM_DEFAULTS.defaultScale,
      focusMode: "fixed-point",
      anchor: {
        x: clamp(Number(avgX.toFixed(4)), 0, 1),
        y: clamp(Number(avgY.toFixed(4)), 0, 1),
      },
      enterMs: AUTO_ZOOM_DEFAULTS.enterMs,
      exitMs: AUTO_ZOOM_DEFAULTS.exitMs,
      easing: "smooth",
    });
  }

  return blocks;
}
