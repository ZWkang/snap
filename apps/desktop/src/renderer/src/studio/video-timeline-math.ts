import {
  CLIP_FADE_IN_DURATION_MS,
  computeVideoTimelineLayout,
  hasVideoEdits,
  type CalloutAnnotationNode,
  type Point,
  type Rect,
  type VideoClip,
  type VideoCursorMode,
  type VideoEffectBlock,
  type VideoExportPreset,
  type VideoProjectDocument,
  type VideoTelemetryData,
  type VideoTimelineClipSegment,
} from "@snap/core";

export { CLIP_FADE_IN_DURATION_MS };

export type TimelinePlayheadVisibility = "visible" | "left" | "right";

export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (max < min) return min;
  return Math.max(min, Math.min(max, value));
}

export function computeTrackWidthPx(viewportWidth: number, zoom: number): number {
  const safeViewport = Math.max(1, Math.floor(viewportWidth));
  if (!Number.isFinite(zoom) || zoom <= 1.001) {
    return safeViewport;
  }
  return Math.max(safeViewport, Math.round(safeViewport * zoom));
}

/**
 * Computes the horizontal scrollLeft that keeps the playhead anchored in view
 * across timeline zoom changes instead of resetting to 0s.
 */
export function computeZoomAnchoredScrollLeft(params: {
  readonly prevZoom: number;
  readonly nextZoom: number;
  readonly prevScrollLeft: number;
  readonly viewportWidth: number;
  readonly playheadMs: number;
  readonly totalDurationMs: number;
}): number {
  const { prevZoom, nextZoom, prevScrollLeft, viewportWidth, playheadMs, totalDurationMs } = params;
  if (nextZoom <= 1.001 || viewportWidth <= 0 || totalDurationMs <= 0) {
    return 0;
  }

  const safeViewport = Math.max(1, viewportWidth);
  const prevTrackWidth = computeTrackWidthPx(safeViewport, prevZoom);
  const nextTrackWidth = computeTrackWidthPx(safeViewport, nextZoom);
  const maxScrollLeft = Math.max(0, nextTrackWidth - safeViewport);
  if (maxScrollLeft <= 0) {
    return 0;
  }

  const clampedPlayheadMs = clampNumber(playheadMs, 0, totalDurationMs);
  const ratio = clampedPlayheadMs / totalDurationMs;
  const prevPlayheadPx = ratio * prevTrackWidth;
  const nextPlayheadPx = ratio * nextTrackWidth;
  const safePrevScroll = clampNumber(prevScrollLeft, 0, Math.max(0, prevTrackWidth - safeViewport));
  const wasVisible =
    prevPlayheadPx >= safePrevScroll && prevPlayheadPx <= safePrevScroll + safeViewport;

  if (!wasVisible) {
    return Math.round(clampNumber(nextPlayheadPx - safeViewport * 0.5, 0, maxScrollLeft));
  }

  let anchorOffset = prevPlayheadPx - safePrevScroll;
  if (nextZoom > prevZoom) {
    const edgePad = Math.min(28, Math.floor(safeViewport * 0.25));
    anchorOffset = clampNumber(anchorOffset, edgePad, Math.max(edgePad, safeViewport - edgePad));
  }

  return Math.round(clampNumber(nextPlayheadPx - anchorOffset, 0, maxScrollLeft));
}

export function computePlayheadScrollTarget(params: {
  readonly playheadPx: number;
  readonly scrollLeft: number;
  readonly viewportWidth: number;
  readonly trackWidthPx: number;
  readonly mode: "center" | "follow";
}): number {
  const { playheadPx, scrollLeft, viewportWidth, trackWidthPx, mode } = params;
  const maxScrollLeft = Math.max(0, trackWidthPx - viewportWidth);
  if (maxScrollLeft <= 0 || viewportWidth <= 0) {
    return 0;
  }

  if (mode === "center") {
    return Math.round(clampNumber(playheadPx - viewportWidth * 0.5, 0, maxScrollLeft));
  }

  const margin = Math.min(48, Math.round(viewportWidth * 0.15));
  if (playheadPx < scrollLeft + margin || playheadPx > scrollLeft + viewportWidth - margin) {
    return Math.round(clampNumber(playheadPx - viewportWidth * 0.25, 0, maxScrollLeft));
  }

  return Math.round(clampNumber(scrollLeft, 0, maxScrollLeft));
}

export function getPlayheadVisibility(
  playheadPx: number,
  scrollLeft: number,
  viewportWidth: number,
): TimelinePlayheadVisibility {
  if (viewportWidth <= 0) return "visible";
  if (playheadPx < scrollLeft - 0.5) return "left";
  if (playheadPx > scrollLeft + viewportWidth + 0.5) return "right";
  return "visible";
}

/**
 * Computes generous straddling edge resize handle geometry for timeline effect blocks
 * while keeping at least 8px of central move hit area on very short blocks.
 */
export function computeEffectHandleLayout(blockWidthPx: number): {
  readonly outsidePx: number;
  readonly insidePx: number;
  readonly hitWidthPx: number;
} {
  const outsidePx = 5;
  const safeWidth = Math.max(12, blockWidthPx);
  const insidePx = Math.max(4, Math.min(9, Math.floor((safeWidth - 8) / 2)));
  return {
    outsidePx,
    insidePx,
    hitWidthPx: outsidePx + insidePx,
  };
}

export interface ResolvedClipTimeBasis {
  readonly clip: VideoClip;
  readonly timelineStartMs: number;
  readonly timelineEndMs: number;
  readonly timelineDurationMs: number;
  readonly sourceStartMs: number;
  readonly sourceEndMs: number;
  readonly sourceDurationMs: number;
  readonly speed: number;
  readonly differsFromSource: boolean;
}

export interface ResolvedEffectTimeBasis {
  readonly clip: VideoClip;
  readonly clipTimelineStartMs: number;
  readonly clipTimelineEndMs: number;
  readonly timelineStartMs: number;
  readonly timelineEndMs: number;
  readonly timelineDurationMs: number;
  readonly sourceStartMs: number;
  readonly sourceEndMs: number;
  readonly sourceDurationMs: number;
  readonly speed: number;
  readonly differsFromSource: boolean;
}

function resolveSegmentByClipId(
  doc: VideoProjectDocument,
  clipId: string,
  layout?: readonly VideoTimelineClipSegment[],
): VideoTimelineClipSegment | null {
  const segments = layout ?? computeVideoTimelineLayout(doc);
  return segments.find((seg) => seg.clip.id === clipId) ?? null;
}

/**
 * Resolves both output (成片) and source (源视频) time ranges for a clip.
 */
export function resolveClipTimeBasis(
  doc: VideoProjectDocument,
  clipId: string,
  layout?: readonly VideoTimelineClipSegment[],
): ResolvedClipTimeBasis | null {
  const seg = resolveSegmentByClipId(doc, clipId, layout);
  if (!seg) return null;
  const speed = seg.clip.speed > 0 ? seg.clip.speed : 1;
  const sourceDurationMs = Math.max(0, seg.clip.sourceEndMs - seg.clip.sourceStartMs);
  const differsFromSource =
    Math.abs(seg.timelineStartMs - seg.clip.sourceStartMs) >= 50 ||
    Math.abs(seg.timelineEndMs - seg.clip.sourceEndMs) >= 50;
  return {
    clip: seg.clip,
    timelineStartMs: seg.timelineStartMs,
    timelineEndMs: seg.timelineEndMs,
    timelineDurationMs: seg.timelineDurationMs,
    sourceStartMs: seg.clip.sourceStartMs,
    sourceEndMs: seg.clip.sourceEndMs,
    sourceDurationMs,
    speed,
    differsFromSource,
  };
}

/**
 * Resolves an effect's output (成片) timeline range from its source-anchored coordinates
 * using the exact owning clip (`effect.clipId`) and clip speed.
 */
export function resolveEffectTimeBasis(
  doc: VideoProjectDocument,
  effect: VideoEffectBlock,
  layout?: readonly VideoTimelineClipSegment[],
): ResolvedEffectTimeBasis | null {
  const seg = resolveSegmentByClipId(doc, effect.clipId, layout);
  if (!seg) return null;
  const speed = seg.clip.speed > 0 ? seg.clip.speed : 1;
  const timelineStartMs =
    seg.timelineStartMs + Math.round((effect.sourceStartMs - seg.clip.sourceStartMs) / speed);
  const timelineEndMs =
    seg.timelineStartMs + Math.round((effect.sourceEndMs - seg.clip.sourceStartMs) / speed);
  const timelineDurationMs = Math.max(0, timelineEndMs - timelineStartMs);
  const sourceDurationMs = Math.max(0, effect.sourceEndMs - effect.sourceStartMs);
  const differsFromSource =
    Math.abs(timelineStartMs - effect.sourceStartMs) >= 50 ||
    Math.abs(timelineEndMs - effect.sourceEndMs) >= 50;

  return {
    clip: seg.clip,
    clipTimelineStartMs: seg.timelineStartMs,
    clipTimelineEndMs: seg.timelineEndMs,
    timelineStartMs,
    timelineEndMs,
    timelineDurationMs,
    sourceStartMs: effect.sourceStartMs,
    sourceEndMs: effect.sourceEndMs,
    sourceDurationMs,
    speed,
    differsFromSource,
  };
}

/**
 * Nudges an effect's duration by `deltaTimelineMs` in output (成片) time,
 * converting cleanly to source ms using the owning clip's speed and bounds.
 */
export function computeNudgedEffectSourceEndMs(params: {
  readonly effect: VideoEffectBlock;
  readonly clip: VideoClip;
  readonly deltaTimelineMs: number;
  readonly minTimelineSpanMs?: number;
}): number {
  const { effect, clip, deltaTimelineMs, minTimelineSpanMs = 200 } = params;
  const speed = clip.speed > 0 ? clip.speed : 1;
  const minSourceSpan = Math.max(50, Math.round(minTimelineSpanMs * speed));
  const deltaSourceMs = Math.round(deltaTimelineMs * speed);
  const minEnd = Math.min(clip.sourceEndMs, effect.sourceStartMs + minSourceSpan);
  return Math.round(clampNumber(effect.sourceEndMs + deltaSourceMs, minEnd, clip.sourceEndMs));
}

/**
 * Converts a timeline drag delta (in output ms) and optional snapped timeline anchor
 * into clamped source-space `{ sourceStartMs, sourceEndMs }` for move / left-edge / right-edge drags.
 */
export function computeDraggedEffectSourceRange(params: {
  readonly mode: "move" | "left" | "right";
  readonly origSourceStartMs: number;
  readonly origSourceEndMs: number;
  readonly clipSourceStartMs: number;
  readonly clipSourceEndMs: number;
  readonly clipTimelineStartMs: number;
  readonly speed: number;
  readonly deltaTimelineMs: number;
  readonly minTimelineSpanMs?: number;
  readonly snapTimelineMs?: (candidateTimelineMs: number) => {
    readonly ms: number;
    readonly snapped: number | null;
  };
}): {
  readonly sourceStartMs: number;
  readonly sourceEndMs: number;
  readonly snappedTimelineMs: number | null;
} {
  const {
    mode,
    origSourceStartMs,
    origSourceEndMs,
    clipSourceStartMs,
    clipSourceEndMs,
    clipTimelineStartMs,
    deltaTimelineMs,
    minTimelineSpanMs = 200,
    snapTimelineMs,
  } = params;
  const speed = params.speed > 0 ? params.speed : 1;
  const deltaSrcMs = Math.round(deltaTimelineMs * speed);
  const spanSrc = Math.max(0, origSourceEndMs - origSourceStartMs);
  const minSourceSpan = Math.max(50, Math.round(minTimelineSpanMs * speed));

  const timelineToSource = (tlMs: number) =>
    Math.round(clipSourceStartMs + (tlMs - clipTimelineStartMs) * speed);
  const sourceToTimeline = (srcMs: number) =>
    clipTimelineStartMs + (srcMs - clipSourceStartMs) / speed;

  if (mode === "move") {
    const maxStart = Math.max(clipSourceStartMs, clipSourceEndMs - spanSrc);
    let nextStart = Math.round(
      clampNumber(origSourceStartMs + deltaSrcMs, clipSourceStartMs, maxStart),
    );
    let snappedTimelineMs: number | null = null;
    if (snapTimelineMs) {
      const candTl = sourceToTimeline(nextStart);
      const snapped = snapTimelineMs(candTl);
      snappedTimelineMs = snapped.snapped;
      if (snapped.snapped !== null) {
        nextStart = Math.round(
          clampNumber(timelineToSource(snapped.ms), clipSourceStartMs, maxStart),
        );
      }
    }
    return {
      sourceStartMs: nextStart,
      sourceEndMs: Math.min(clipSourceEndMs, nextStart + spanSrc),
      snappedTimelineMs,
    };
  }

  if (mode === "left") {
    const maxStart = Math.max(clipSourceStartMs, origSourceEndMs - minSourceSpan);
    let nextStart = Math.round(
      clampNumber(origSourceStartMs + deltaSrcMs, clipSourceStartMs, maxStart),
    );
    let snappedTimelineMs: number | null = null;
    if (snapTimelineMs) {
      const snapped = snapTimelineMs(sourceToTimeline(nextStart));
      snappedTimelineMs = snapped.snapped;
      if (snapped.snapped !== null) {
        nextStart = Math.round(
          clampNumber(timelineToSource(snapped.ms), clipSourceStartMs, maxStart),
        );
      }
    }
    return {
      sourceStartMs: nextStart,
      sourceEndMs: origSourceEndMs,
      snappedTimelineMs,
    };
  }

  const minEnd = Math.min(clipSourceEndMs, origSourceStartMs + minSourceSpan);
  let nextEnd = Math.round(clampNumber(origSourceEndMs + deltaSrcMs, minEnd, clipSourceEndMs));
  let snappedTimelineMs: number | null = null;
  if (snapTimelineMs) {
    const snapped = snapTimelineMs(sourceToTimeline(nextEnd));
    snappedTimelineMs = snapped.snapped;
    if (snapped.snapped !== null) {
      nextEnd = Math.round(clampNumber(timelineToSource(snapped.ms), minEnd, clipSourceEndMs));
    }
  }
  return {
    sourceStartMs: origSourceStartMs,
    sourceEndMs: nextEnd,
    snappedTimelineMs,
  };
}

/**
 * Converts a clip-trim drag delta (measured using the stable pointerdown pxPerMs scale)
 * into clamped source-space `{ startMs, endMs }` without 1x-zoom feedback drift.
 */
export function computeTrimmedClipSourceRange(params: {
  readonly edge: "left" | "right";
  readonly origStartMs: number;
  readonly origEndMs: number;
  readonly sourceDurationMs: number;
  readonly speed: number;
  readonly deltaPx: number;
  readonly startPxPerMs: number;
  readonly minClipSourceMs?: number;
}): { readonly startMs: number; readonly endMs: number } {
  const {
    edge,
    origStartMs,
    origEndMs,
    sourceDurationMs,
    deltaPx,
    startPxPerMs,
    minClipSourceMs = 100,
  } = params;
  const speed = params.speed > 0 ? params.speed : 1;
  const deltaTimelineMs = deltaPx / Math.max(1e-6, startPxPerMs);
  const deltaSrcMs = Math.round(deltaTimelineMs * speed);

  if (edge === "left") {
    const nextStart = Math.round(
      clampNumber(origStartMs + deltaSrcMs, 0, Math.max(0, origEndMs - minClipSourceMs)),
    );
    return { startMs: nextStart, endMs: origEndMs };
  }

  const nextEnd = Math.round(
    clampNumber(
      origEndMs + deltaSrcMs,
      Math.min(sourceDurationMs, origStartMs + minClipSourceMs),
      sourceDurationMs,
    ),
  );
  return { startMs: origStartMs, endMs: nextEnd };
}

export interface VideoCursorCapability {
  /** True only when raw.mp4 was recorded with showsCursor = false, so "hidden" truly removes the cursor */
  readonly canHideSystemCursor: boolean;
  /** True when telemetry contains cursor samples that can render enhanced / native-position vector overlays */
  readonly hasCursorTrack: boolean;
  /** True when none of the cursor modes can visibly take effect (baked-in cursor + no cursor telemetry) */
  readonly controlsUnavailable: boolean;
  /** Modes that cannot take effect on this recording */
  readonly disabledModes: ReadonlySet<VideoCursorMode>;
  /** Truthful compact pill label for the studio header */
  readonly pillLabel: string;
  /** Tooltip text for the studio header cursor button */
  readonly pillTitle: string;
  /** Optional inline notice shown inside the cursor popover explaining the exact limitation */
  readonly notice: {
    readonly tone: "warning" | "info";
    readonly title: string;
    readonly detail: string;
  } | null;
}

const STANDARD_CURSOR_PILL_LABELS: Record<VideoCursorMode, string> = {
  enhanced: "光标增强",
  "native-position": "原样光标",
  hidden: "隐藏光标",
};

/**
 * Classifies whether a video recording actually supports hiding or re-rendering the cursor.
 * Recordings captured with macOS system cursor baked into raw.mp4 (`cursorHiddenInRaw !== true`)
 * cannot erase the recorded cursor via the vector overlay "hidden" mode.
 */
export function resolveVideoCursorCapability(
  doc: VideoProjectDocument,
  telemetry: VideoTelemetryData,
): VideoCursorCapability {
  const canHideSystemCursor = doc.source.cursorHiddenInRaw === true;
  const hasCursorTrack = telemetry.cursorSamples.length > 0;
  const mode = doc.globalEffects.cursor.mode;

  if (canHideSystemCursor && hasCursorTrack) {
    return {
      canHideSystemCursor: true,
      hasCursorTrack: true,
      controlsUnavailable: false,
      disabledModes: new Set<VideoCursorMode>(),
      pillLabel: STANDARD_CURSOR_PILL_LABELS[mode],
      pillTitle: "矢量光标与点击反馈",
      notice: null,
    };
  }

  if (!canHideSystemCursor && !hasCursorTrack) {
    return {
      canHideSystemCursor: false,
      hasCursorTrack: false,
      controlsUnavailable: true,
      disabledModes: new Set<VideoCursorMode>(["enhanced", "native-position", "hidden"]),
      pillLabel: "内置光标",
      pillTitle: "此录屏光标已录入画面，无法后期隐藏或重绘",
      notice: {
        tone: "warning",
        title: "无法隐藏或重绘光标",
        detail:
          "该录屏的系统光标已直接录入原始视频画面，且缺少独立光标轨迹；「隐藏 / 原样坐标 / 平滑增强」仅控制矢量叠加层，无法抹除已录入的系统光标。",
      },
    };
  }

  if (!canHideSystemCursor) {
    return {
      canHideSystemCursor: false,
      hasCursorTrack: true,
      controlsUnavailable: false,
      disabledModes: new Set<VideoCursorMode>(),
      pillLabel: mode === "hidden" ? "内置光标" : STANDARD_CURSOR_PILL_LABELS[mode],
      pillTitle: "原始画面已包含系统光标，「隐藏」仅关闭叠加矢量光标",
      notice: {
        tone: "warning",
        title: "原始画面已包含系统光标",
        detail: "「隐藏」仅关闭矢量叠加层，无法抹除原始视频中已录入的系统光标。",
      },
    };
  }

  return {
    canHideSystemCursor: true,
    hasCursorTrack: false,
    controlsUnavailable: false,
    disabledModes: new Set<VideoCursorMode>(["enhanced", "native-position"]),
    pillLabel: mode === "hidden" ? "隐藏光标" : "无轨迹光标",
    pillTitle: "原始视频已隐藏系统光标，但未采集到独立光标轨迹",
    notice: {
      tone: "info",
      title: "无独立光标轨迹",
      detail: "原始视频已隐藏系统光标，但当前缺少光标轨迹，暂无法开启「平滑增强」或「原样坐标」。",
    },
  };
}

export type CalloutStageDragKind =
  | "callout-move"
  | "callout-arrow-start"
  | "callout-arrow-end"
  | "callout-rect-nw"
  | "callout-rect-ne"
  | "callout-rect-sw"
  | "callout-rect-se";

function pointDistanceSq(a: Point, b: Point): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return dx * dx + dy * dy;
}

function pointToSegmentDistance(pt: Point, a: Point, b: Point): number {
  const vx = b.x - a.x;
  const vy = b.y - a.y;
  const lenSq = vx * vx + vy * vy;
  if (lenSq <= 1e-6) return Math.hypot(pt.x - a.x, pt.y - a.y);
  const t = clampNumber(((pt.x - a.x) * vx + (pt.y - a.y) * vy) / lenSq, 0, 1);
  return Math.hypot(pt.x - (a.x + vx * t), pt.y - (a.y + vy * t));
}

/**
 * Estimates a callout annotation's visual bounding box in source-video pixels (DOM-free).
 * Used for hit-testing, inspector position summaries, and centering across all callout shapes.
 */
export function estimateCalloutSourceBounds(ann: CalloutAnnotationNode): Rect {
  switch (ann.type) {
    case "rect":
    case "ellipse":
      return {
        x: ann.rect.x,
        y: ann.rect.y,
        width: Math.max(1, ann.rect.width),
        height: Math.max(1, ann.rect.height),
      };
    case "arrow":
    case "line": {
      const minX = Math.min(ann.start.x, ann.end.x);
      const minY = Math.min(ann.start.y, ann.end.y);
      return {
        x: minX,
        y: minY,
        width: Math.max(1, Math.abs(ann.end.x - ann.start.x)),
        height: Math.max(1, Math.abs(ann.end.y - ann.start.y)),
      };
    }
    case "step": {
      const radius = 15;
      return {
        x: ann.position.x - radius,
        y: ann.position.y - radius,
        width: radius * 2,
        height: radius * 2,
      };
    }
    case "text": {
      const fontSize = Math.max(11, ann.fontSize || 18);
      const text = ann.text || " ";
      let textW = 0;
      for (const ch of text) {
        textW += ch.charCodeAt(0) > 255 ? fontSize : fontSize * 0.62;
      }
      const padX = ann.withPill ? 8 : 0;
      const padY = ann.withPill ? 4 : 0;
      return {
        x: ann.position.x,
        y: ann.position.y,
        width: Math.max(24, Math.ceil(textW) + padX * 2),
        height: Math.max(18, Math.ceil(fontSize * 1.25) + padY * 2),
      };
    }
    case "freehand": {
      if (ann.points.length === 0) {
        return { x: 0, y: 0, width: 1, height: 1 };
      }
      let minX = Number.POSITIVE_INFINITY;
      let minY = Number.POSITIVE_INFINITY;
      let maxX = Number.NEGATIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      for (const pt of ann.points) {
        if (pt.x < minX) minX = pt.x;
        if (pt.y < minY) minY = pt.y;
        if (pt.x > maxX) maxX = pt.x;
        if (pt.y > maxY) maxY = pt.y;
      }
      return {
        x: minX,
        y: minY,
        width: Math.max(1, maxX - minX),
        height: Math.max(1, maxY - minY),
      };
    }
  }
}

/**
 * Hit-tests a callout annotation in source-video pixel space with generous pointer padding
 * so even small text labels and arrow endpoints are easy to grab without accidentally toggling playback.
 */
export function hitTestCalloutAnnotation(
  ann: CalloutAnnotationNode,
  srcPt: Point,
  sourceWidth: number,
  sourceHeight: number,
): CalloutStageDragKind | null {
  const safeW = Math.max(16, sourceWidth);
  const safeH = Math.max(16, sourceHeight);
  const baseUnit = Math.max(safeW, safeH);
  const handleTol = Math.max(16, Math.round(baseUnit * 0.018));
  const bodyPad = Math.max(14, Math.round(baseUnit * 0.014));

  if (ann.type === "arrow" || ann.type === "line") {
    const tolSq = handleTol * handleTol;
    const distEndSq = pointDistanceSq(srcPt, ann.end);
    const distStartSq = pointDistanceSq(srcPt, ann.start);
    if (distEndSq <= tolSq && distEndSq <= distStartSq) {
      return "callout-arrow-end";
    }
    if (distStartSq <= tolSq) {
      return "callout-arrow-start";
    }
    if (pointToSegmentDistance(srcPt, ann.start, ann.end) <= Math.max(12, bodyPad)) {
      return "callout-move";
    }
    return null;
  }

  if (ann.type === "rect" || ann.type === "ellipse") {
    const r = ann.rect;
    const nearL = Math.abs(srcPt.x - r.x) <= handleTol;
    const nearR = Math.abs(srcPt.x - (r.x + r.width)) <= handleTol;
    const nearT = Math.abs(srcPt.y - r.y) <= handleTol;
    const nearB = Math.abs(srcPt.y - (r.y + r.height)) <= handleTol;
    if (nearL && nearT) return "callout-rect-nw";
    if (nearR && nearT) return "callout-rect-ne";
    if (nearL && nearB) return "callout-rect-sw";
    if (nearR && nearB) return "callout-rect-se";

    const inside =
      srcPt.x >= r.x - bodyPad &&
      srcPt.x <= r.x + r.width + bodyPad &&
      srcPt.y >= r.y - bodyPad &&
      srcPt.y <= r.y + r.height + bodyPad;
    return inside ? "callout-move" : null;
  }

  const bounds = estimateCalloutSourceBounds(ann);
  const inside =
    srcPt.x >= bounds.x - bodyPad &&
    srcPt.x <= bounds.x + bounds.width + bodyPad &&
    srcPt.y >= bounds.y - bodyPad &&
    srcPt.y <= bounds.y + bounds.height + bodyPad;
  return inside ? "callout-move" : null;
}

/**
 * Applies a source-pixel drag delta to a callout annotation, clamping inside video bounds.
 */
export function applyCalloutStageDrag(
  orig: CalloutAnnotationNode,
  dragKind: CalloutStageDragKind,
  deltaSrc: Point,
  sourceWidth: number,
  sourceHeight: number,
): CalloutAnnotationNode {
  const maxW = Math.max(16, sourceWidth);
  const maxH = Math.max(16, sourceHeight);

  if (orig.type === "text") {
    const bounds = estimateCalloutSourceBounds(orig);
    const maxX = Math.max(0, maxW - Math.min(bounds.width, maxW));
    const maxY = Math.max(0, maxH - Math.min(bounds.height, maxH));
    return {
      ...orig,
      position: {
        x: Math.round(clampNumber(orig.position.x + deltaSrc.x, 0, maxX)),
        y: Math.round(clampNumber(orig.position.y + deltaSrc.y, 0, maxY)),
      },
    };
  }

  if (orig.type === "step") {
    const margin = 14;
    return {
      ...orig,
      position: {
        x: Math.round(
          clampNumber(orig.position.x + deltaSrc.x, margin, Math.max(margin, maxW - margin)),
        ),
        y: Math.round(
          clampNumber(orig.position.y + deltaSrc.y, margin, Math.max(margin, maxH - margin)),
        ),
      },
    };
  }

  if (orig.type === "arrow" || orig.type === "line") {
    if (dragKind === "callout-arrow-start") {
      return {
        ...orig,
        start: {
          x: Math.round(clampNumber(orig.start.x + deltaSrc.x, 0, maxW)),
          y: Math.round(clampNumber(orig.start.y + deltaSrc.y, 0, maxH)),
        },
      };
    }
    if (dragKind === "callout-arrow-end") {
      return {
        ...orig,
        end: {
          x: Math.round(clampNumber(orig.end.x + deltaSrc.x, 0, maxW)),
          y: Math.round(clampNumber(orig.end.y + deltaSrc.y, 0, maxH)),
        },
      };
    }
    const minX = Math.min(orig.start.x, orig.end.x);
    const maxX = Math.max(orig.start.x, orig.end.x);
    const minY = Math.min(orig.start.y, orig.end.y);
    const maxY = Math.max(orig.start.y, orig.end.y);
    const clampedDx = clampNumber(deltaSrc.x, -minX, maxW - maxX);
    const clampedDy = clampNumber(deltaSrc.y, -minY, maxH - maxY);
    return {
      ...orig,
      start: {
        x: Math.round(orig.start.x + clampedDx),
        y: Math.round(orig.start.y + clampedDy),
      },
      end: {
        x: Math.round(orig.end.x + clampedDx),
        y: Math.round(orig.end.y + clampedDy),
      },
    };
  }

  if (orig.type === "rect" || orig.type === "ellipse") {
    const o = orig.rect;
    const minSize = 16;
    let nextRect: Rect = o;
    if (dragKind === "callout-move") {
      nextRect = {
        x: Math.round(clampNumber(o.x + deltaSrc.x, 0, Math.max(0, maxW - o.width))),
        y: Math.round(clampNumber(o.y + deltaSrc.y, 0, Math.max(0, maxH - o.height))),
        width: o.width,
        height: o.height,
      };
    } else if (dragKind === "callout-rect-se") {
      nextRect = {
        x: o.x,
        y: o.y,
        width: Math.round(
          clampNumber(o.width + deltaSrc.x, minSize, Math.max(minSize, maxW - o.x)),
        ),
        height: Math.round(
          clampNumber(o.height + deltaSrc.y, minSize, Math.max(minSize, maxH - o.y)),
        ),
      };
    } else if (dragKind === "callout-rect-nw") {
      const right = o.x + o.width;
      const bottom = o.y + o.height;
      const nx = Math.round(clampNumber(o.x + deltaSrc.x, 0, Math.max(0, right - minSize)));
      const ny = Math.round(clampNumber(o.y + deltaSrc.y, 0, Math.max(0, bottom - minSize)));
      nextRect = {
        x: nx,
        y: ny,
        width: Math.max(minSize, right - nx),
        height: Math.max(minSize, bottom - ny),
      };
    } else if (dragKind === "callout-rect-ne") {
      const bottom = o.y + o.height;
      const ny = Math.round(clampNumber(o.y + deltaSrc.y, 0, Math.max(0, bottom - minSize)));
      nextRect = {
        x: o.x,
        y: ny,
        width: Math.round(
          clampNumber(o.width + deltaSrc.x, minSize, Math.max(minSize, maxW - o.x)),
        ),
        height: Math.max(minSize, bottom - ny),
      };
    } else if (dragKind === "callout-rect-sw") {
      const right = o.x + o.width;
      const nx = Math.round(clampNumber(o.x + deltaSrc.x, 0, Math.max(0, right - minSize)));
      nextRect = {
        x: nx,
        y: o.y,
        width: Math.max(minSize, right - nx),
        height: Math.round(
          clampNumber(o.height + deltaSrc.y, minSize, Math.max(minSize, maxH - o.y)),
        ),
      };
    }
    return { ...orig, rect: nextRect };
  }

  return orig;
}

/**
 * Centers any callout annotation inside the source video frame.
 */
export function centerCalloutAnnotation(
  ann: CalloutAnnotationNode,
  sourceWidth: number,
  sourceHeight: number,
): CalloutAnnotationNode {
  const maxW = Math.max(16, sourceWidth);
  const maxH = Math.max(16, sourceHeight);
  const bounds = estimateCalloutSourceBounds(ann);
  const targetX = Math.round((maxW - bounds.width) / 2);
  const targetY = Math.round((maxH - bounds.height) / 2);
  const dx = targetX - bounds.x;
  const dy = targetY - bounds.y;
  return applyCalloutStageDrag(ann, "callout-move", { x: dx, y: dy }, maxW, maxH);
}

export interface VideoExportedArtifactSnapshot {
  readonly outputPath: string;
  readonly byteSize: number;
  readonly preset: VideoExportPreset;
  readonly docSignature: string;
}

export function buildVideoDocSignature(doc: VideoProjectDocument): string {
  return JSON.stringify({
    clips: doc.clips,
    audio: doc.audio,
    globalEffects: doc.globalEffects,
    effects: doc.effects,
    exportPreset: doc.exportPreset,
  });
}

export function resolveInitialExportedArtifact(
  initialDocument: VideoProjectDocument,
  verifiedExportPath: string | undefined,
  byteSize: number,
  verifiedExportPreset?: VideoExportPreset,
  verifiedExportStale?: boolean,
): VideoExportedArtifactSnapshot | null {
  if (verifiedExportStale) {
    return {
      outputPath: verifiedExportPath ?? "",
      byteSize,
      preset: verifiedExportPreset ?? initialDocument.exportPreset,
      docSignature: "__stale_export__",
    };
  }
  if (!verifiedExportPath) {
    return null;
  }
  const isGifPath = verifiedExportPath.toLowerCase().endsWith(".gif");
  if (verifiedExportPreset !== undefined) {
    if (
      (isGifPath && verifiedExportPreset !== "gif-compact") ||
      (!isGifPath && verifiedExportPreset === "gif-compact")
    ) {
      return null;
    }
    return {
      outputPath: verifiedExportPath,
      byteSize,
      preset: verifiedExportPreset,
      docSignature: buildVideoDocSignature({
        ...initialDocument,
        exportPreset: verifiedExportPreset,
      }),
    };
  }
  if (!isGifPath) {
    return null;
  }
  return {
    outputPath: verifiedExportPath,
    byteSize,
    preset: "gif-compact",
    docSignature: buildVideoDocSignature({
      ...initialDocument,
      exportPreset: "gif-compact",
    }),
  };
}

export const WAVEFORM_SILENCE_FLOOR = 0.02;

export interface ClipWaveformSvgPaths {
  readonly areaPath: string;
  readonly strokePath: string;
  readonly viewBoxWidth: number;
  readonly viewBoxHeight: number;
}

function roundSvgCoord(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Builds continuous bottom-anchored SVG area & ridge paths for a clip's audio waveform.
 * Returns null when the clip slice has no audible peaks above the noise floor so silent
 * clips keep their filmstrip clean without artificial dot/bar artifacts.
 */
export function buildClipWaveformSvgPaths(params: {
  readonly peaks: readonly number[];
  readonly sourceStartMs: number;
  readonly sourceEndMs: number;
  readonly sourceDurationMs: number;
  readonly viewBoxWidth?: number;
  readonly viewBoxHeight?: number;
}): ClipWaveformSvgPaths | null {
  const {
    peaks,
    sourceStartMs,
    sourceEndMs,
    sourceDurationMs,
    viewBoxWidth = 1000,
    viewBoxHeight = 100,
  } = params;
  if (
    peaks.length === 0 ||
    !Number.isFinite(sourceDurationMs) ||
    sourceDurationMs <= 0 ||
    !Number.isFinite(sourceStartMs) ||
    !Number.isFinite(sourceEndMs) ||
    sourceEndMs <= sourceStartMs
  ) {
    return null;
  }

  const startRatio = clampNumber(sourceStartMs / sourceDurationMs, 0, 1);
  const endRatio = clampNumber(sourceEndMs / sourceDurationMs, startRatio, 1);
  const startIdx = Math.min(peaks.length - 1, Math.floor(startRatio * peaks.length));
  const endIdx = Math.min(peaks.length, Math.max(startIdx + 1, Math.ceil(endRatio * peaks.length)));

  const amplitudes: number[] = [];
  let hasAudible = false;
  for (let i = startIdx; i < endIdx; i += 1) {
    const raw = peaks[i] ?? 0;
    const clamped = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0;
    if (clamped <= WAVEFORM_SILENCE_FLOOR) {
      amplitudes.push(0);
    } else {
      const normalized = (clamped - WAVEFORM_SILENCE_FLOOR) / (1 - WAVEFORM_SILENCE_FLOOR);
      amplitudes.push(Math.pow(normalized, 0.72));
      hasAudible = true;
    }
  }

  if (!hasAudible || amplitudes.length === 0) {
    return null;
  }

  const width = Math.max(10, viewBoxWidth);
  const height = Math.max(10, viewBoxHeight);
  const topPadding = height * 0.12;
  const usableHeight = height - topPadding;

  if (amplitudes.length === 1) {
    const y = roundSvgCoord(height - amplitudes[0]! * usableHeight);
    return {
      areaPath: `M 0 ${height} L 0 ${y} L ${width} ${y} L ${width} ${height} Z`,
      strokePath: `M 0 ${y} L ${width} ${y}`,
      viewBoxWidth: width,
      viewBoxHeight: height,
    };
  }

  const count = amplitudes.length;
  const xAt = (idx: number): number => roundSvgCoord((idx / (count - 1)) * width);
  const yAt = (idx: number): number => roundSvgCoord(height - amplitudes[idx]! * usableHeight);

  const areaSegments: string[] = [];
  const strokeSegments: string[] = [];

  let i = 0;
  while (i < count) {
    if (amplitudes[i]! <= 0) {
      i += 1;
      continue;
    }
    const runStart = i;
    while (i + 1 < count && amplitudes[i + 1]! > 0) {
      i += 1;
    }
    const runEnd = i;
    const hasLeftSilence = runStart > 0;
    const hasRightSilence = runEnd < count - 1;

    const areaParts: string[] = [];
    const strokeParts: string[] = [];

    if (hasLeftSilence) {
      const xLeft = xAt(runStart - 1);
      const xFirst = xAt(runStart);
      const yFirst = yAt(runStart);
      areaParts.push(`M ${xLeft} ${height}`, `L ${xFirst} ${yFirst}`);
      strokeParts.push(`M ${xLeft} ${height}`, `L ${xFirst} ${yFirst}`);
    } else {
      const yFirst = yAt(0);
      areaParts.push(`M 0 ${height}`, `L 0 ${yFirst}`);
      strokeParts.push(`M 0 ${yFirst}`);
    }

    for (let k = runStart + 1; k <= runEnd; k += 1) {
      const pt = `L ${xAt(k)} ${yAt(k)}`;
      areaParts.push(pt);
      strokeParts.push(pt);
    }

    if (hasRightSilence) {
      const xRight = xAt(runEnd + 1);
      areaParts.push(`L ${xRight} ${height}`, "Z");
      strokeParts.push(`L ${xRight} ${height}`);
    } else {
      areaParts.push(`L ${width} ${height}`, "Z");
    }

    areaSegments.push(areaParts.join(" "));
    strokeSegments.push(strokeParts.join(" "));
    i += 1;
  }

  return {
    areaPath: areaSegments.join(" "),
    strokePath: strokeSegments.join(" "),
    viewBoxWidth: width,
    viewBoxHeight: height,
  };
}

export function computeVideoExportSyncState(
  doc: VideoProjectDocument,
  lastExported: VideoExportedArtifactSnapshot | null,
): {
  readonly edited: boolean;
  readonly docSignature: string;
  readonly activeExportMatchesDoc: boolean;
  readonly needsExportSync: boolean;
} {
  const edited = hasVideoEdits(doc);
  const docSignature = buildVideoDocSignature(doc);
  const activeExportMatchesDoc = Boolean(
    lastExported &&
    lastExported.docSignature === docSignature &&
    lastExported.preset === doc.exportPreset,
  );
  const hasConflictingExport = Boolean(lastExported && !activeExportMatchesDoc);
  const needsExportSync = Boolean(
    (edited ||
      doc.exportPreset !== "mp4-original" ||
      doc.source.cursorHiddenInRaw ||
      hasConflictingExport) &&
    !activeExportMatchesDoc,
  );
  return { edited, docSignature, activeExportMatchesDoc, needsExportSync };
}
