import {
  CLIP_FADE_IN_DURATION_MS,
  computeEffectiveDurationMs,
  computeVideoTimelineLayout,
  getInkSpec,
  sourceTimeToTimelineMs,
  type VideoEffectBlock,
  type VideoProjectDocument,
  type VideoTelemetryData,
  type VideoTimelineClipSegment,
} from "@snap/core";
import { Button, Kbd, Separator, Tooltip, TooltipContent, TooltipTrigger, cn } from "@snap/design";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  EyeOffIcon,
  FilmIcon,
  FocusIcon,
  LayersIcon,
  MagnetIcon,
  Maximize2Icon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  ScissorsIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  VolumeXIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import type { VideoTimelinePreview } from "../../../shared/ipc";
import { formatDurationPrecise } from "../lib/format-media";
import { formatKey } from "../lib/platform";
import {
  buildClipWaveformSvgPaths,
  computeDraggedEffectSourceRange,
  computeEffectHandleLayout,
  computePlayheadScrollTarget,
  computeTrackWidthPx,
  computeTrimmedClipSourceRange,
  computeZoomAnchoredScrollLeft,
  getPlayheadVisibility,
} from "./video-timeline-math";

export type VideoTimelineSelection =
  | { readonly kind: "global" }
  | { readonly kind: "clip"; readonly clipId: string }
  | { readonly kind: "effect"; readonly effectId: string };

export interface VideoTimelineV2Props {
  readonly doc: VideoProjectDocument;
  readonly telemetry: VideoTelemetryData;
  readonly timelinePreview: VideoTimelinePreview | null;
  readonly playheadMs: number;
  readonly isPlaying: boolean;
  readonly selection: VideoTimelineSelection;
  readonly snapEnabled: boolean;
  readonly effectsPanelOpen?: boolean;
  readonly onToggleEffectsPanel?: () => void;
  readonly onSelect: (selection: VideoTimelineSelection) => void;
  readonly onSeek: (timelineMs: number) => void;
  readonly onTogglePlay: () => void;
  readonly onSplitAtPlayhead: () => void;
  readonly onAddEffect: (kind: "zoom" | "redact" | "spotlight" | "callout") => void;
  readonly onDeleteSelection: () => void;
  readonly onToggleSnap: () => void;
  readonly onTrimClip: (
    clipId: string,
    startMs: number,
    endMs: number,
    coalesceKey: string,
  ) => void;
  readonly onUpdateEffectRange: (
    effectId: string,
    sourceStartMs: number,
    sourceEndMs: number,
    coalesceKey: string,
  ) => void;
}

interface PositionedEffectBlock {
  readonly effect: VideoEffectBlock;
  readonly clipSeg: VideoTimelineClipSegment;
  readonly timelineStartMs: number;
  readonly timelineEndMs: number;
  readonly lane: number;
}

type DragSession =
  | {
      readonly kind: "scrub";
      readonly pointerId: number;
    }
  | {
      readonly kind: "clip-trim-left" | "clip-trim-right";
      readonly pointerId: number;
      readonly clipId: string;
      readonly origStartMs: number;
      readonly origEndMs: number;
      readonly speed: number;
      readonly startClientX: number;
      readonly startPxPerMs: number;
      readonly coalesceKey: string;
    }
  | {
      readonly kind: "effect-move" | "effect-left" | "effect-right";
      readonly pointerId: number;
      readonly effectId: string;
      readonly clipId: string;
      readonly clipStartMs: number;
      readonly clipEndMs: number;
      readonly clipTimelineStartMs: number;
      readonly speed: number;
      readonly origStartMs: number;
      readonly origEndMs: number;
      readonly startClientX: number;
      readonly startPxPerMs: number;
      readonly coalesceKey: string;
    };

const TRACK_HEADER_WIDTH = 30;
const SNAP_THRESHOLD_PX = 6;
const MIN_EFFECT_SPAN_MS = 200;

interface ClipWaveformProps {
  readonly peaks: readonly number[];
  readonly sourceStartMs: number;
  readonly sourceEndMs: number;
  readonly sourceDurationMs: number;
  readonly muted: boolean;
}

const ClipWaveform = memo(function ClipWaveform({
  peaks,
  sourceStartMs,
  sourceEndMs,
  sourceDurationMs,
  muted,
}: ClipWaveformProps) {
  const gradientId = useId();
  const paths = useMemo(
    () =>
      buildClipWaveformSvgPaths({
        peaks,
        sourceStartMs,
        sourceEndMs,
        sourceDurationMs,
      }),
    [peaks, sourceStartMs, sourceEndMs, sourceDurationMs],
  );

  if (!paths) return null;

  const fillColor = muted ? "#ffffff" : "#4cc38a";
  const topOpacity = muted ? 0.22 : 0.48;
  const bottomOpacity = muted ? 0.05 : 0.1;
  const strokeColor = muted ? "rgba(255, 255, 255, 0.38)" : "rgba(110, 231, 183, 0.85)";

  return (
    <div
      aria-hidden="true"
      className={cn(
        "pointer-events-none absolute inset-x-0 bottom-0 h-[18px] bg-gradient-to-t to-transparent",
        muted ? "from-black/35 via-black/10" : "from-black/55 via-black/20",
      )}
    >
      <svg
        viewBox={`0 0 ${paths.viewBoxWidth} ${paths.viewBoxHeight}`}
        preserveAspectRatio="none"
        className="block h-full w-full"
      >
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={fillColor} stopOpacity={topOpacity} />
            <stop offset="100%" stopColor={fillColor} stopOpacity={bottomOpacity} />
          </linearGradient>
        </defs>
        <path d={paths.areaPath} fill={`url(#${gradientId})`} />
        <path
          d={paths.strokePath}
          fill="none"
          stroke={strokeColor}
          strokeWidth={1}
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
    </div>
  );
});

function pickRulerStepMs(totalMs: number, trackPx: number): number {
  if (totalMs <= 0 || trackPx <= 0) return 1000;
  const targetTicks = Math.max(4, Math.floor(trackPx / 90));
  const rawStep = totalMs / targetTicks;
  const candidates = [250, 500, 1000, 2000, 5000, 10_000, 15_000, 30_000, 60_000];
  for (const step of candidates) {
    if (step >= rawStep) return step;
  }
  return 60_000;
}

function packEffectLanes(items: readonly Omit<PositionedEffectBlock, "lane">[]): {
  readonly packed: readonly PositionedEffectBlock[];
  readonly laneCount: number;
} {
  const sorted = items.toSorted((a, b) =>
    a.timelineStartMs !== b.timelineStartMs
      ? a.timelineStartMs - b.timelineStartMs
      : a.timelineEndMs - b.timelineEndMs,
  );
  const laneEnds: number[] = [];
  const packed: PositionedEffectBlock[] = [];

  for (const item of sorted) {
    let assigned = -1;
    for (let i = 0; i < laneEnds.length; i += 1) {
      if (laneEnds[i]! <= item.timelineStartMs + 1) {
        assigned = i;
        laneEnds[i] = item.timelineEndMs;
        break;
      }
    }
    if (assigned < 0) {
      assigned = laneEnds.length;
      laneEnds.push(item.timelineEndMs);
    }
    packed.push({ ...item, lane: assigned });
  }

  return { packed, laneCount: laneEnds.length };
}

function effectLabel(effect: VideoEffectBlock): string {
  switch (effect.kind) {
    case "zoom":
      return `${effect.scale.toFixed(1)}×${effect.origin === "auto" ? " 聚焦" : ""}`;
    case "redact":
      return effect.mode === "mosaic" ? "马赛克" : effect.mode === "solid" ? "遮挡" : "模糊";
    case "spotlight":
      return "聚光";
    case "callout":
      switch (effect.annotation.type) {
        case "arrow":
          return "箭头";
        case "rect":
          return "方框";
        case "ellipse":
          return "椭圆";
        case "text":
          return effect.annotation.text.slice(0, 8) || "文字";
        case "step":
          return `步骤 ${effect.annotation.stepNumber}`;
        case "line":
          return "线段";
        case "freehand":
          return "标注";
      }
  }
}

export function VideoTimelineV2({
  doc,
  telemetry,
  timelinePreview,
  playheadMs,
  isPlaying,
  selection,
  snapEnabled,
  effectsPanelOpen = false,
  onToggleEffectsPanel,
  onSelect,
  onSeek,
  onTogglePlay,
  onSplitAtPlayhead,
  onAddEffect,
  onDeleteSelection,
  onToggleSnap,
  onTrimClip,
  onUpdateEffectRange,
}: VideoTimelineV2Props) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const trackCanvasRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragSession | null>(null);

  const [zoom, setZoom] = useState(1);
  const [viewportWidth, setViewportWidth] = useState(720);
  const [scrollLeft, setScrollLeft] = useState(0);
  const [snapGuideMs, setSnapGuideMs] = useState<number | null>(null);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const scrollLeftRef = useRef(scrollLeft);
  scrollLeftRef.current = scrollLeft;
  const pendingScrollLeftRef = useRef<number | null>(null);
  const prevPlayheadRef = useRef(playheadMs);

  const clipSegments = useMemo(() => computeVideoTimelineLayout(doc), [doc]);
  const totalDurationMs = useMemo(() => computeEffectiveDurationMs(doc), [doc]);
  const safeDurationMs = Math.max(1, totalDurationMs);

  const hasAudio = Boolean(
    doc.source.hasSystemAudio || doc.source.hasMicAudio || timelinePreview?.hasAudio,
  );
  const canDeleteSelected =
    selection.kind === "effect" || (selection.kind === "clip" && doc.clips.length > 1);

  const isZoomed = zoom > 1.001;
  const trackWidthPx = computeTrackWidthPx(viewportWidth, zoom);
  const pxPerMs = trackWidthPx / safeDurationMs;

  useLayoutEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const update = () => {
      const w = Math.floor(el.clientWidth);
      if (w > 80) setViewportWidth(w);
    };
    update();
    const obs = new ResizeObserver(update);
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  const applyZoom = useCallback(
    (nextRaw: number) => {
      const nextZoom = Math.max(1, Math.min(8, Number(nextRaw.toFixed(2))));
      const prevZoom = zoomRef.current;
      if (Math.abs(nextZoom - prevZoom) < 0.001) return;
      const prevScroll = scrollContainerRef.current?.scrollLeft ?? scrollLeftRef.current;
      const anchored = computeZoomAnchoredScrollLeft({
        prevZoom,
        nextZoom,
        prevScrollLeft: prevScroll,
        viewportWidth,
        playheadMs,
        totalDurationMs,
      });
      zoomRef.current = nextZoom;
      pendingScrollLeftRef.current = anchored;
      setZoom(nextZoom);
    },
    [playheadMs, totalDurationMs, viewportWidth],
  );

  // Apply playhead-anchored scrollLeft synchronously after zoomed track width commits
  useLayoutEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    if (!isZoomed) {
      pendingScrollLeftRef.current = null;
      if (el.scrollLeft !== 0) {
        el.scrollLeft = 0;
      }
      if (scrollLeftRef.current !== 0) {
        scrollLeftRef.current = 0;
        setScrollLeft(0);
      }
      return;
    }

    if (pendingScrollLeftRef.current !== null) {
      const maxScroll = Math.max(0, trackWidthPx - viewportWidth);
      const target = Math.max(0, Math.min(maxScroll, pendingScrollLeftRef.current));
      pendingScrollLeftRef.current = null;
      el.scrollLeft = target;
      scrollLeftRef.current = target;
      setScrollLeft(target);
      return;
    }

    const maxScroll = Math.max(0, trackWidthPx - viewportWidth);
    if (el.scrollLeft > maxScroll) {
      el.scrollLeft = maxScroll;
      scrollLeftRef.current = maxScroll;
      setScrollLeft(maxScroll);
    }
  }, [isZoomed, trackWidthPx, viewportWidth]);

  // Keep playhead visible during playback or external seeks (layer jumps / frame steps) while zoomed
  useEffect(() => {
    const prevPlayhead = prevPlayheadRef.current;
    prevPlayheadRef.current = playheadMs;
    if (!isZoomed || dragRef.current || Math.abs(playheadMs - prevPlayhead) < 0.5) {
      return;
    }
    const el = scrollContainerRef.current;
    if (!el) return;
    const currentPlayheadPx = (playheadMs / safeDurationMs) * trackWidthPx;
    const visibility = getPlayheadVisibility(currentPlayheadPx, el.scrollLeft, viewportWidth);
    if (!isPlaying && visibility === "visible") {
      return;
    }
    const target = computePlayheadScrollTarget({
      playheadPx: currentPlayheadPx,
      scrollLeft: el.scrollLeft,
      viewportWidth,
      trackWidthPx,
      mode: isPlaying ? "follow" : "center",
    });
    if (Math.abs(target - el.scrollLeft) > 1) {
      el.scrollLeft = target;
      scrollLeftRef.current = target;
      setScrollLeft(target);
    }
  }, [isPlaying, isZoomed, playheadMs, safeDurationMs, trackWidthPx, viewportWidth]);

  // Fit full timeline shortcut (Shift+Z)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT")
      ) {
        return;
      }
      if (e.shiftKey && e.key.toLowerCase() === "z" && zoomRef.current > 1.01) {
        e.preventDefault();
        applyZoom(1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [applyZoom]);

  const scrollToPlayhead = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el || !isZoomed) return;
    const currentPlayheadPx = (playheadMs / safeDurationMs) * trackWidthPx;
    const target = computePlayheadScrollTarget({
      playheadPx: currentPlayheadPx,
      scrollLeft: el.scrollLeft,
      viewportWidth,
      trackWidthPx,
      mode: "center",
    });
    el.scrollLeft = target;
    scrollLeftRef.current = target;
    setScrollLeft(target);
  }, [isZoomed, playheadMs, safeDurationMs, trackWidthPx, viewportWidth]);

  const handleTrackWheel = useCallback(
    (e: ReactWheelEvent<HTMLDivElement>) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
      applyZoom(zoomRef.current * factor);
    },
    [applyZoom],
  );

  const msToPx = useCallback(
    (ms: number) => (ms / safeDurationMs) * trackWidthPx,
    [safeDurationMs, trackWidthPx],
  );
  const pxToMs = useCallback(
    (px: number) =>
      Math.max(0, Math.min(totalDurationMs, (px / Math.max(1, trackWidthPx)) * safeDurationMs)),
    [safeDurationMs, totalDurationMs, trackWidthPx],
  );

  // Map telemetry clicks & manual marks onto active timeline milliseconds
  const mappedClicks = useMemo(() => {
    const pts: number[] = [];
    for (const click of telemetry.clicks) {
      const tl = sourceTimeToTimelineMs(doc, click.tMs);
      if (tl !== null) pts.push(tl);
    }
    return pts;
  }, [doc, telemetry.clicks]);

  const mappedMarks = useMemo(() => {
    const pts: number[] = [];
    for (const mark of telemetry.marks) {
      const tl = sourceTimeToTimelineMs(doc, mark.tMs);
      if (tl !== null) pts.push(tl);
    }
    return pts;
  }, [doc, telemetry.marks]);

  // Snap anchors in timeline ms: playhead + clip boundaries + telemetry clicks/marks
  const snapAnchorsMs = useMemo(() => {
    const anchors = new Set<number>([0, totalDurationMs, Math.round(playheadMs)]);
    for (const seg of clipSegments) {
      anchors.add(seg.timelineStartMs);
      anchors.add(seg.timelineEndMs);
    }
    for (const t of mappedClicks) anchors.add(t);
    for (const t of mappedMarks) anchors.add(t);
    return Array.from(anchors);
  }, [clipSegments, mappedClicks, mappedMarks, playheadMs, totalDurationMs]);

  const snapTimelineMs = useCallback(
    (
      candidateMs: number,
      excludeMs?: number,
    ): { readonly ms: number; readonly snapped: number | null } => {
      if (!snapEnabled || pxPerMs <= 0) {
        return { ms: candidateMs, snapped: null };
      }
      const thresholdMs = SNAP_THRESHOLD_PX / pxPerMs;
      let bestMs = candidateMs;
      let bestDist = thresholdMs;
      let snapped: number | null = null;
      for (const anchor of snapAnchorsMs) {
        if (excludeMs !== undefined && Math.abs(anchor - excludeMs) < 1) continue;
        const dist = Math.abs(anchor - candidateMs);
        if (dist <= bestDist) {
          bestDist = dist;
          bestMs = anchor;
          snapped = anchor;
        }
      }
      return { ms: bestMs, snapped };
    },
    [pxPerMs, snapAnchorsMs, snapEnabled],
  );

  // Position effect blocks on timeline
  const { zoomBlocks, overlayBlocks, overlayLaneCount } = useMemo(() => {
    const segByClipId = new Map(clipSegments.map((seg) => [seg.clip.id, seg]));
    const zooms: PositionedEffectBlock[] = [];
    const overlaysRaw: Omit<PositionedEffectBlock, "lane">[] = [];

    for (const eff of doc.effects) {
      const seg = segByClipId.get(eff.clipId);
      if (!seg) continue;
      const tlStart =
        seg.timelineStartMs + (eff.sourceStartMs - seg.clip.sourceStartMs) / seg.clip.speed;
      const tlEnd =
        seg.timelineStartMs + (eff.sourceEndMs - seg.clip.sourceStartMs) / seg.clip.speed;
      if (tlEnd <= tlStart) continue;
      const base = {
        effect: eff,
        clipSeg: seg,
        timelineStartMs: tlStart,
        timelineEndMs: tlEnd,
      };
      if (eff.kind === "zoom") {
        zooms.push({ ...base, lane: 0 });
      } else {
        overlaysRaw.push(base);
      }
    }

    const packedOverlays = packEffectLanes(overlaysRaw);
    return {
      zoomBlocks: zooms,
      overlayBlocks: packedOverlays.packed,
      overlayLaneCount: packedOverlays.laneCount,
    };
  }, [clipSegments, doc.effects]);

  const showZoomLane = zoomBlocks.length > 0;

  const rulerTicks = useMemo(() => {
    const step = pickRulerStepMs(safeDurationMs, trackWidthPx);
    const ticks: number[] = [];
    for (let t = 0; t <= totalDurationMs; t += step) {
      ticks.push(t);
    }
    if (ticks[ticks.length - 1] !== totalDurationMs && totalDurationMs > 0) {
      const prevTick = ticks[ticks.length - 1] ?? 0;
      const gapPx = ((totalDurationMs - prevTick) / safeDurationMs) * trackWidthPx;
      if (ticks.length > 1 && gapPx < 48) {
        ticks[ticks.length - 1] = totalDurationMs;
      } else {
        ticks.push(totalDurationMs);
      }
    }
    return ticks;
  }, [safeDurationMs, totalDurationMs, trackWidthPx]);

  const clientXToTimelineMs = useCallback(
    (clientX: number): number => {
      const el = trackCanvasRef.current;
      if (!el) return 0;
      const rect = el.getBoundingClientRect();
      return pxToMs(clientX - rect.left);
    },
    [pxToMs],
  );

  // Global pointer move / up handler for smooth scrubbing, trimming, and effect dragging
  useEffect(() => {
    const onPointerMove = (e: PointerEvent) => {
      const session = dragRef.current;
      if (!session || e.pointerId !== session.pointerId) return;

      if (session.kind === "scrub") {
        const rawMs = clientXToTimelineMs(e.clientX);
        const { ms, snapped } = snapTimelineMs(rawMs, playheadMs);
        setSnapGuideMs(snapped);
        onSeek(ms);
        return;
      }

      const deltaPx = e.clientX - session.startClientX;

      if (session.kind === "clip-trim-left" || session.kind === "clip-trim-right") {
        const nextRange = computeTrimmedClipSourceRange({
          edge: session.kind === "clip-trim-left" ? "left" : "right",
          origStartMs: session.origStartMs,
          origEndMs: session.origEndMs,
          sourceDurationMs: doc.source.durationMs,
          speed: session.speed,
          deltaPx,
          startPxPerMs: session.startPxPerMs,
        });
        onTrimClip(session.clipId, nextRange.startMs, nextRange.endMs, session.coalesceKey);
        return;
      }

      // Effect block drag / edge trim (unified output-time delta & snap -> exact owning-clip source ms)
      if (
        session.kind !== "effect-move" &&
        session.kind !== "effect-left" &&
        session.kind !== "effect-right"
      ) {
        return;
      }
      const deltaTimelineMs = deltaPx / Math.max(1e-6, session.startPxPerMs);
      const owningSeg = clipSegments.find((s) => s.clip.id === session.clipId);
      const mode =
        session.kind === "effect-move" ? "move" : session.kind === "effect-left" ? "left" : "right";
      const result = computeDraggedEffectSourceRange({
        mode,
        origSourceStartMs: session.origStartMs,
        origSourceEndMs: session.origEndMs,
        clipSourceStartMs: owningSeg?.clip.sourceStartMs ?? session.clipStartMs,
        clipSourceEndMs: owningSeg?.clip.sourceEndMs ?? session.clipEndMs,
        clipTimelineStartMs: owningSeg?.timelineStartMs ?? session.clipTimelineStartMs,
        speed: owningSeg?.clip.speed ?? session.speed,
        deltaTimelineMs,
        minTimelineSpanMs: MIN_EFFECT_SPAN_MS,
        snapTimelineMs: snapEnabled ? (cand) => snapTimelineMs(cand) : undefined,
      });
      setSnapGuideMs(result.snappedTimelineMs);
      onUpdateEffectRange(
        session.effectId,
        result.sourceStartMs,
        result.sourceEndMs,
        session.coalesceKey,
      );
    };

    const onPointerUp = (e: PointerEvent) => {
      if (dragRef.current && dragRef.current.pointerId === e.pointerId) {
        dragRef.current = null;
        setSnapGuideMs(null);
      }
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
    };
  }, [
    clientXToTimelineMs,
    clipSegments,
    doc.source.durationMs,
    onSeek,
    onTrimClip,
    onUpdateEffectRange,
    playheadMs,
    snapEnabled,
    snapTimelineMs,
  ]);

  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.metaKey || e.ctrlKey) {
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.18 : 0.85;
        setZoom((prev) => Math.max(1, Math.min(8, Number((prev * factor).toFixed(2)))));
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const startScrub = (e: ReactPointerEvent) => {
    if (e.button !== 0) return;
    dragRef.current = { kind: "scrub", pointerId: e.pointerId };
    onSeek(clientXToTimelineMs(e.clientX));
  };

  const playheadPx = msToPx(playheadMs);
  const playheadLinePx = Math.max(0.75, Math.min(Math.max(0.75, trackWidthPx - 0.75), playheadPx));
  const playheadHeadPx = Math.max(5, Math.min(Math.max(5, trackWidthPx - 5), playheadPx));
  const playheadVisibility = isZoomed
    ? getPlayheadVisibility(playheadPx, scrollLeft, viewportWidth)
    : "visible";

  return (
    <section
      aria-label="多轨视频时间轴"
      className="flex min-w-0 shrink-0 flex-col overflow-hidden border-t bg-card select-none"
    >
      {/* 32px Precision Timeline Toolbar */}
      <div className="flex h-8 shrink-0 items-center justify-between gap-2 overflow-hidden border-b bg-card px-2.5">
        {/* Left: Transport & Clock */}
        <div className="flex shrink-0 items-center gap-1.5">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="secondary"
                  className="size-6"
                  aria-label={isPlaying ? "暂停" : "播放"}
                  onClick={onTogglePlay}
                >
                  {isPlaying ? (
                    <PauseIcon className="size-3 fill-current" />
                  ) : (
                    <PlayIcon className="size-3 fill-current" />
                  )}
                </Button>
              }
            />
            <TooltipContent>{isPlaying ? "暂停 (Space)" : "播放 (Space)"}</TooltipContent>
          </Tooltip>

          <span className="font-mono text-[11px] font-medium text-foreground tabular-nums">
            {formatDurationPrecise(playheadMs)}
            <span className="mx-1 text-muted-foreground">/</span>
            <span className="text-muted-foreground">{formatDurationPrecise(totalDurationMs)}</span>
          </span>

          {playheadVisibility !== "visible" ? (
            <button
              type="button"
              onClick={scrollToPlayhead}
              title="将时间轴滚动到当前播放头位置"
              className="inline-flex h-5 shrink-0 items-center gap-1 rounded-md border border-border bg-secondary/85 px-1.5 text-[10px] font-medium text-foreground transition-colors hover:bg-secondary"
            >
              {playheadVisibility === "left" ? <ArrowLeftIcon className="size-2.5" /> : null}
              <span>定位播放头</span>
              {playheadVisibility === "right" ? <ArrowRightIcon className="size-2.5" /> : null}
            </button>
          ) : null}
        </div>

        {/* Center: Clip Split & Overlay Effect Triggers */}
        <div className="flex items-center gap-1">
          <Button
            size="xs"
            variant="ghost"
            className="h-6 gap-1 px-2 text-[11px]"
            title="在播放头拆分当前视频块 (B)"
            onClick={onSplitAtPlayhead}
          >
            <ScissorsIcon className="size-3" />
            <span>拆分</span>
            <Kbd className="text-[9px]">B</Kbd>
          </Button>

          <Separator orientation="vertical" className="mx-0.5 h-3.5" />

          <Button
            size="xs"
            variant="ghost"
            className="h-6 gap-1 px-1.5 text-[11px]"
            title="在播放头添加镜头缩放段 (Z)"
            onClick={() => onAddEffect("zoom")}
          >
            <ZoomInIcon className="size-3" />
            <span>缩放</span>
          </Button>

          <Button
            size="xs"
            variant="ghost"
            className="h-6 gap-1 px-1.5 text-[11px]"
            title="添加动态隐私遮罩：模糊/马赛克 (R)"
            onClick={() => onAddEffect("redact")}
          >
            <EyeOffIcon className="size-3" />
            <span>遮罩</span>
          </Button>

          <Button
            size="xs"
            variant="ghost"
            className="h-6 gap-1 px-1.5 text-[11px]"
            title="添加聚光聚焦层 (S)"
            onClick={() => onAddEffect("spotlight")}
          >
            <FocusIcon className="size-3" />
            <span>聚光</span>
          </Button>

          <Button
            size="xs"
            variant="ghost"
            className="h-6 gap-1 px-1.5 text-[11px]"
            title="添加矢量标注块 (A)"
            onClick={() => onAddEffect("callout")}
          >
            <PencilIcon className="size-3" />
            <span>标注</span>
          </Button>

          {canDeleteSelected ? (
            <>
              <Separator orientation="vertical" className="mx-0.5 h-3.5" />
              <Button
                size="icon-xs"
                variant="ghost"
                className="size-6 text-muted-foreground hover:text-destructive"
                title="删除当前选中项 (Delete)"
                aria-label="删除选中项"
                onClick={onDeleteSelection}
              >
                <Trash2Icon className="size-3" />
              </Button>
            </>
          ) : null}
        </div>

        {/* Right: Effects Drawer Toggle, Magnetic Snap & Playhead-Anchored Timeline Zoom */}
        <div className="flex shrink-0 items-center gap-1">
          {onToggleEffectsPanel ? (
            <Button
              size="xs"
              variant={effectsPanelOpen ? "secondary" : "ghost"}
              className="h-6 gap-1 px-1.5 text-[11px]"
              title={effectsPanelOpen ? "收起右侧特效面板" : "打开右侧特效面板"}
              aria-label="切换右侧特效面板"
              aria-pressed={effectsPanelOpen}
              onClick={onToggleEffectsPanel}
            >
              <SlidersHorizontalIcon className="size-3" />
              <span className="hidden min-[960px]:inline">特效</span>
              {doc.effects.length > 0 ? (
                <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                  {doc.effects.length}
                </span>
              ) : null}
            </Button>
          ) : null}

          <Button
            size="icon-xs"
            variant={snapEnabled ? "secondary" : "ghost"}
            className="size-6"
            title={snapEnabled ? "磁吸对齐已开启 (N)" : "磁吸对齐已关闭 (N)"}
            aria-label="磁吸对齐"
            aria-pressed={snapEnabled}
            onClick={onToggleSnap}
          >
            <MagnetIcon className="size-3" />
          </Button>

          <Separator orientation="vertical" className="mx-0.5 h-3.5" />

          <Button
            size="icon-xs"
            variant="ghost"
            className="size-5 text-muted-foreground"
            title="缩小时间轴（锚定播放头）"
            aria-label="缩小时间轴"
            onClick={() => applyZoom(zoomRef.current / 1.35)}
          >
            <ZoomOutIcon className="size-3" />
          </Button>
          <input
            type="range"
            min={1}
            max={8}
            step={0.1}
            value={zoom}
            aria-label="时间轴缩放比例"
            onChange={(e) => applyZoom(Number(e.target.value))}
            className="h-1 w-14 cursor-pointer accent-foreground"
          />
          <Button
            size="icon-xs"
            variant="ghost"
            className="size-5 text-muted-foreground"
            title="放大时间轴（锚定播放头）"
            aria-label="放大时间轴"
            onClick={() => applyZoom(zoomRef.current * 1.35)}
          >
            <ZoomInIcon className="size-3" />
          </Button>
          {zoom > 1.02 ? (
            <>
              <span className="hidden font-mono text-[10px] text-muted-foreground tabular-nums min-[920px]:inline">
                {zoom.toFixed(1)}×
              </span>
              <Button
                size="icon-xs"
                variant="ghost"
                className="size-5 text-muted-foreground"
                title={`适配全长 (${formatKey("Shift+Z")})`}
                aria-label="适配全长"
                onClick={() => applyZoom(1)}
              >
                <Maximize2Icon className="size-2.5" />
              </Button>
            </>
          ) : null}
        </div>
      </div>

      {/* Multi-Track Body: Slim 30px Icon Rail + Independently Scrollable Tracks */}
      <div className="flex min-w-0 items-stretch bg-background/60">
        {/* Fixed 30px Icon-Only Left Track Rail */}
        <div
          className="z-20 flex shrink-0 flex-col border-r bg-card text-muted-foreground"
          style={{ width: `${TRACK_HEADER_WIDTH}px` }}
        >
          <div className="h-[20px] border-b" />
          <div
            className={cn(
              "flex h-[52px] items-center justify-center",
              (showZoomLane || overlayLaneCount > 0) && "border-b",
            )}
            title={hasAudio ? "画面与音轨" : "画面轨"}
          >
            <FilmIcon className="size-3" />
          </div>
          {showZoomLane ? (
            <div
              className={cn(
                "flex h-[26px] items-center justify-center",
                overlayLaneCount > 0 && "border-b",
              )}
              title="镜头缩放轨"
            >
              <ZoomInIcon className="size-3" />
            </div>
          ) : null}
          {overlayLaneCount > 0 ? (
            <div
              className="flex items-center justify-center"
              style={{ height: `${overlayLaneCount * 24 + 4}px` }}
              title="叠加特效轨"
            >
              <LayersIcon className="size-3" />
            </div>
          ) : null}
        </div>

        {/* Scrollable Tracks Viewport (strictly overflow-x-hidden at 1x zoom, hidden scrollbar chrome) */}
        <div
          ref={scrollContainerRef}
          onScroll={(e) => {
            const next = e.currentTarget.scrollLeft;
            scrollLeftRef.current = next;
            setScrollLeft(next);
          }}
          onWheel={handleTrackWheel}
          className={cn(
            "relative min-w-0 flex-1 overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
            isZoomed ? "overflow-x-auto" : "overflow-x-hidden",
          )}
        >
          {/* Timeline Tracks Area */}
          <div
            ref={trackCanvasRef}
            className={cn("relative overflow-hidden", isZoomed ? "shrink-0" : "w-full")}
            style={isZoomed ? { width: `${trackWidthPx}px` } : undefined}
          >
            {/* 20px Dynamic Time Ruler + Telemetry Click Micro-Dots */}
            <div
              onPointerDown={startScrub}
              className="relative h-[20px] cursor-pointer overflow-hidden border-b bg-card/60"
            >
              {rulerTicks.map((ms, idx) => {
                const x = msToPx(ms);
                const isFirst = idx === 0;
                const isLast =
                  idx === rulerTicks.length - 1 && ms >= totalDurationMs - 1 && idx > 0;
                return (
                  <div
                    key={ms}
                    className={cn(
                      "pointer-events-none absolute top-0 bottom-0 flex flex-col justify-between",
                      isFirst
                        ? "items-start"
                        : isLast
                          ? "items-end"
                          : "-translate-x-1/2 items-center",
                    )}
                    style={
                      isFirst ? { left: "0px" } : isLast ? { right: "0px" } : { left: `${x}px` }
                    }
                  >
                    <div className="h-1.5 w-px bg-border" />
                    <span
                      className={cn(
                        "font-mono text-[9px] whitespace-nowrap text-muted-foreground tabular-nums",
                        isFirst && "pl-1",
                        isLast && "pr-1",
                      )}
                    >
                      {formatDurationPrecise(ms)}
                    </span>
                  </div>
                );
              })}

              {/* Telemetry click markers (hover tooltip + click to jump) */}
              {mappedClicks.map((t, idx) => (
                <button
                  key={`click-${idx}-${t}`}
                  type="button"
                  title={`鼠标点击 ${formatDurationPrecise(t)} · 点击定位`}
                  aria-label={`定位到鼠标点击 ${formatDurationPrecise(t)}`}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    onSeek(t);
                  }}
                  className="absolute bottom-0.5 size-1.5 -translate-x-1/2 cursor-pointer rounded-full bg-foreground/70 transition-transform hover:scale-125 hover:bg-foreground"
                  style={{
                    left: `${Math.max(4, Math.min(Math.max(4, trackWidthPx - 4), msToPx(t)))}px`,
                  }}
                />
              ))}

              {/* Manual highlight mark gold diamonds */}
              {mappedMarks.map((t, idx) => (
                <button
                  key={`mark-${idx}-${t}`}
                  type="button"
                  title={`重点标记 ${formatDurationPrecise(t)} · 点击定位`}
                  aria-label={`定位到重点标记 ${formatDurationPrecise(t)}`}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    onSeek(t);
                  }}
                  className="absolute bottom-0.5 size-1.5 -translate-x-1/2 rotate-45 cursor-pointer bg-warning transition-transform hover:scale-125"
                  style={{
                    left: `${Math.max(4, Math.min(Math.max(4, trackWidthPx - 4), msToPx(t)))}px`,
                  }}
                />
              ))}
            </div>

            {/* 52px Main Video Clips Track (with integrated bottom audio waveform) */}
            <div
              onPointerDown={(e) => {
                if (e.target === e.currentTarget) {
                  onSelect({ kind: "global" });
                  startScrub(e);
                }
              }}
              className={cn(
                "relative h-[52px] bg-muted/25 py-1",
                (showZoomLane || overlayLaneCount > 0) && "border-b",
              )}
            >
              {clipSegments.map((seg) => {
                const left = Math.min(
                  Math.max(0, msToPx(seg.timelineStartMs)),
                  Math.max(0, trackWidthPx - 8),
                );
                const width = Math.min(
                  Math.max(12, msToPx(seg.timelineDurationMs)),
                  Math.max(8, trackWidthPx - left),
                );
                const isSelected = selection.kind === "clip" && selection.clipId === seg.clip.id;
                const thumbs = (timelinePreview?.thumbnails ?? []).filter(
                  (t) =>
                    t.timeMs >= seg.clip.sourceStartMs - 500 &&
                    t.timeMs <= seg.clip.sourceEndMs + 500,
                );
                const clipMuted = doc.audio.mute || seg.clip.mute;
                const peaks = timelinePreview?.waveformPeaks;
                const srcDur = Math.max(1, doc.source.durationMs);

                return (
                  <div
                    key={seg.clip.id}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      onSelect({ kind: "clip", clipId: seg.clip.id });
                      dragRef.current = { kind: "scrub", pointerId: e.pointerId };
                      onSeek(clientXToTimelineMs(e.clientX));
                    }}
                    className={cn(
                      "group absolute top-1 bottom-1 overflow-hidden rounded-md border bg-card transition-colors",
                      isSelected
                        ? "z-10 border-foreground ring-1 ring-foreground/40"
                        : "border-border hover:border-foreground/50",
                    )}
                    style={{ left: `${left + 0.5}px`, width: `${Math.max(8, width - 1)}px` }}
                  >
                    {/* Filmstrip preview background */}
                    {thumbs.length > 0 ? (
                      <div className="pointer-events-none flex h-full w-full opacity-80">
                        {thumbs.slice(0, 12).map((thumb, idx) => (
                          <img
                            key={`${seg.clip.id}-t-${idx}`}
                            src={thumb.dataUrl}
                            alt=""
                            draggable={false}
                            className="h-full flex-1 object-cover"
                          />
                        ))}
                      </div>
                    ) : (
                      <div className="h-full w-full bg-muted/60" />
                    )}

                    {/* Continuous SVG audio waveform anchored to bottom edge (hidden when silent) */}
                    {hasAudio && peaks && peaks.length > 0 ? (
                      <ClipWaveform
                        peaks={peaks}
                        sourceStartMs={seg.clip.sourceStartMs}
                        sourceEndMs={seg.clip.sourceEndMs}
                        sourceDurationMs={srcDur}
                        muted={clipMuted}
                      />
                    ) : null}

                    {/* Subtle opening visual fade-in ramp ONLY when enabled (matches CLIP_FADE_IN_DURATION_MS) */}
                    {seg.clip.transitionIn === "fade" ? (
                      <div
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-y-0 left-0 bg-gradient-to-r from-black/70 via-black/30 to-transparent"
                        style={{
                          width: `${Math.min(width, Math.max(6, msToPx(CLIP_FADE_IN_DURATION_MS)))}px`,
                        }}
                      />
                    ) : null}

                    {/* Non-default speed / mute indicator ONLY when non-default (AP-05) */}
                    {seg.clip.speed !== 1 || seg.clip.mute ? (
                      <div className="pointer-events-none absolute top-1 right-1.5 flex items-center gap-1 rounded bg-background/85 px-1 py-0.5 font-mono text-[9px] font-medium text-foreground shadow-sm">
                        {seg.clip.speed !== 1 ? <span>{seg.clip.speed}×</span> : null}
                        {seg.clip.mute ? (
                          <VolumeXIcon className="size-2.5 text-muted-foreground" />
                        ) : null}
                      </div>
                    ) : null}

                    {/* Left trim handle (expanded 12px hit area with tactile grip indicator) */}
                    <div
                      title="拖拽修剪视频块起点"
                      onPointerDown={(e) => {
                        e.stopPropagation();
                        onSelect({ kind: "clip", clipId: seg.clip.id });
                        dragRef.current = {
                          kind: "clip-trim-left",
                          pointerId: e.pointerId,
                          clipId: seg.clip.id,
                          origStartMs: seg.clip.sourceStartMs,
                          origEndMs: seg.clip.sourceEndMs,
                          speed: seg.clip.speed,
                          startClientX: e.clientX,
                          startPxPerMs: pxPerMs,
                          coalesceKey: `trim-${seg.clip.id}-l-${Date.now()}`,
                        };
                      }}
                      className="group/handle absolute top-0 bottom-0 left-0 z-10 flex w-3 cursor-ew-resize items-center justify-start bg-transparent pl-[3px] transition-colors hover:bg-foreground/20"
                    >
                      <span
                        className={cn(
                          "h-4 w-[2px] rounded-full bg-foreground/65 transition-opacity",
                          isSelected
                            ? "opacity-75 group-hover/handle:opacity-100"
                            : "opacity-0 group-hover:opacity-60 group-hover/handle:opacity-100",
                        )}
                      />
                    </div>

                    {/* Right trim handle (expanded 12px hit area with tactile grip indicator) */}
                    <div
                      title="拖拽修剪视频块终点"
                      onPointerDown={(e) => {
                        e.stopPropagation();
                        onSelect({ kind: "clip", clipId: seg.clip.id });
                        dragRef.current = {
                          kind: "clip-trim-right",
                          pointerId: e.pointerId,
                          clipId: seg.clip.id,
                          origStartMs: seg.clip.sourceStartMs,
                          origEndMs: seg.clip.sourceEndMs,
                          speed: seg.clip.speed,
                          startClientX: e.clientX,
                          startPxPerMs: pxPerMs,
                          coalesceKey: `trim-${seg.clip.id}-r-${Date.now()}`,
                        };
                      }}
                      className="group/handle absolute top-0 right-0 bottom-0 z-10 flex w-3 cursor-ew-resize items-center justify-end bg-transparent pr-[3px] transition-colors hover:bg-foreground/20"
                    >
                      <span
                        className={cn(
                          "h-4 w-[2px] rounded-full bg-foreground/65 transition-opacity",
                          isSelected
                            ? "opacity-75 group-hover/handle:opacity-100"
                            : "opacity-0 group-hover:opacity-60 group-hover/handle:opacity-100",
                        )}
                      />
                    </div>
                  </div>
                );
              })}
            </div>

            {/* 26px Camera Zoom Track */}
            {showZoomLane ? (
              <div
                onPointerDown={(e) => {
                  if (e.target === e.currentTarget) {
                    onSelect({ kind: "global" });
                    startScrub(e);
                  }
                }}
                className={cn("relative h-[26px] bg-muted/10", overlayLaneCount > 0 && "border-b")}
              >
                {zoomBlocks.map((item) => {
                  const left = Math.min(
                    Math.max(0, msToPx(item.timelineStartMs)),
                    Math.max(0, trackWidthPx - 12),
                  );
                  const width = Math.min(
                    Math.max(18, msToPx(item.timelineEndMs - item.timelineStartMs)),
                    Math.max(12, trackWidthPx - left),
                  );
                  const isSelected =
                    selection.kind === "effect" && selection.effectId === item.effect.id;
                  const handleLayout = computeEffectHandleLayout(width);
                  const blockTitle = `成片 ${formatDurationPrecise(item.timelineStartMs)} – ${formatDurationPrecise(item.timelineEndMs)}`;
                  return (
                    <div
                      key={item.effect.id}
                      title={blockTitle}
                      onPointerDown={(e) => {
                        e.stopPropagation();
                        onSelect({ kind: "effect", effectId: item.effect.id });
                        dragRef.current = {
                          kind: "effect-move",
                          pointerId: e.pointerId,
                          effectId: item.effect.id,
                          clipId: item.clipSeg.clip.id,
                          clipStartMs: item.clipSeg.clip.sourceStartMs,
                          clipEndMs: item.clipSeg.clip.sourceEndMs,
                          clipTimelineStartMs: item.clipSeg.timelineStartMs,
                          speed: item.clipSeg.clip.speed,
                          origStartMs: item.effect.sourceStartMs,
                          origEndMs: item.effect.sourceEndMs,
                          startClientX: e.clientX,
                          startPxPerMs: pxPerMs,
                          coalesceKey: `eff-move-${item.effect.id}-${Date.now()}`,
                        };
                      }}
                      className={cn(
                        "group/block absolute top-[3px] bottom-[3px] flex cursor-grab items-center rounded border px-2 font-mono text-[10px] font-medium transition-colors active:cursor-grabbing",
                        !item.effect.enabled && "opacity-40",
                        isSelected
                          ? "z-20 border-foreground bg-foreground text-background"
                          : "z-10 border-foreground/30 bg-secondary text-foreground hover:border-foreground/60",
                      )}
                      style={{ left: `${left}px`, width: `${width}px` }}
                    >
                      <div className="pointer-events-none flex min-w-0 flex-1 items-center overflow-hidden">
                        <span className="truncate">{effectLabel(item.effect)}</span>
                      </div>
                      <div
                        title="拖拽调整缩放起点"
                        onPointerDown={(e) => {
                          e.stopPropagation();
                          onSelect({ kind: "effect", effectId: item.effect.id });
                          dragRef.current = {
                            kind: "effect-left",
                            pointerId: e.pointerId,
                            effectId: item.effect.id,
                            clipId: item.clipSeg.clip.id,
                            clipStartMs: item.clipSeg.clip.sourceStartMs,
                            clipEndMs: item.clipSeg.clip.sourceEndMs,
                            clipTimelineStartMs: item.clipSeg.timelineStartMs,
                            speed: item.clipSeg.clip.speed,
                            origStartMs: item.effect.sourceStartMs,
                            origEndMs: item.effect.sourceEndMs,
                            startClientX: e.clientX,
                            startPxPerMs: pxPerMs,
                            coalesceKey: `eff-l-${item.effect.id}-${Date.now()}`,
                          };
                        }}
                        className="group/handle absolute top-0 bottom-0 z-10 flex cursor-ew-resize items-center"
                        style={{
                          left: `-${handleLayout.outsidePx}px`,
                          width: `${handleLayout.hitWidthPx}px`,
                          paddingLeft: `${handleLayout.outsidePx + 2}px`,
                        }}
                      >
                        <span
                          className={cn(
                            "h-2.5 w-[2px] rounded-full transition-opacity",
                            isSelected
                              ? "bg-background/75 opacity-80 group-hover/handle:opacity-100"
                              : "bg-foreground/60 opacity-0 group-hover/block:opacity-65 group-hover/handle:opacity-100",
                          )}
                        />
                      </div>
                      <div
                        title="拖拽调整缩放终点"
                        onPointerDown={(e) => {
                          e.stopPropagation();
                          onSelect({ kind: "effect", effectId: item.effect.id });
                          dragRef.current = {
                            kind: "effect-right",
                            pointerId: e.pointerId,
                            effectId: item.effect.id,
                            clipId: item.clipSeg.clip.id,
                            clipStartMs: item.clipSeg.clip.sourceStartMs,
                            clipEndMs: item.clipSeg.clip.sourceEndMs,
                            clipTimelineStartMs: item.clipSeg.timelineStartMs,
                            speed: item.clipSeg.clip.speed,
                            origStartMs: item.effect.sourceStartMs,
                            origEndMs: item.effect.sourceEndMs,
                            startClientX: e.clientX,
                            startPxPerMs: pxPerMs,
                            coalesceKey: `eff-r-${item.effect.id}-${Date.now()}`,
                          };
                        }}
                        className="group/handle absolute top-0 bottom-0 z-10 flex cursor-ew-resize items-center justify-end"
                        style={{
                          right: `-${handleLayout.outsidePx}px`,
                          width: `${handleLayout.hitWidthPx}px`,
                          paddingRight: `${handleLayout.outsidePx + 2}px`,
                        }}
                      >
                        <span
                          className={cn(
                            "h-2.5 w-[2px] rounded-full transition-opacity",
                            isSelected
                              ? "bg-background/75 opacity-80 group-hover/handle:opacity-100"
                              : "bg-foreground/60 opacity-0 group-hover/block:opacity-65 group-hover/handle:opacity-100",
                          )}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : null}

            {/* Auto-Expanding Redact / Spotlight / Callout Lanes */}
            {overlayLaneCount > 0 ? (
              <div
                onPointerDown={(e) => {
                  if (e.target === e.currentTarget) {
                    onSelect({ kind: "global" });
                    startScrub(e);
                  }
                }}
                className="relative bg-muted/15"
                style={{ height: `${overlayLaneCount * 24 + 4}px` }}
              >
                {overlayBlocks.map((item) => {
                  const left = Math.min(
                    Math.max(0, msToPx(item.timelineStartMs)),
                    Math.max(0, trackWidthPx - 12),
                  );
                  const width = Math.min(
                    Math.max(20, msToPx(item.timelineEndMs - item.timelineStartMs)),
                    Math.max(12, trackWidthPx - left),
                  );
                  const top = 2 + item.lane * 24;
                  const isSelected =
                    selection.kind === "effect" && selection.effectId === item.effect.id;
                  const isRedact = item.effect.kind === "redact";
                  const calloutInkHex =
                    item.effect.kind === "callout"
                      ? getInkSpec(item.effect.annotation.ink).hex
                      : null;
                  const handleLayout = computeEffectHandleLayout(width);
                  const blockTitle = `成片 ${formatDurationPrecise(item.timelineStartMs)} – ${formatDurationPrecise(item.timelineEndMs)}`;

                  return (
                    <div
                      key={item.effect.id}
                      title={blockTitle}
                      onPointerDown={(e) => {
                        e.stopPropagation();
                        onSelect({ kind: "effect", effectId: item.effect.id });
                        dragRef.current = {
                          kind: "effect-move",
                          pointerId: e.pointerId,
                          effectId: item.effect.id,
                          clipId: item.clipSeg.clip.id,
                          clipStartMs: item.clipSeg.clip.sourceStartMs,
                          clipEndMs: item.clipSeg.clip.sourceEndMs,
                          clipTimelineStartMs: item.clipSeg.timelineStartMs,
                          speed: item.clipSeg.clip.speed,
                          origStartMs: item.effect.sourceStartMs,
                          origEndMs: item.effect.sourceEndMs,
                          startClientX: e.clientX,
                          startPxPerMs: pxPerMs,
                          coalesceKey: `eff-move-${item.effect.id}-${Date.now()}`,
                        };
                      }}
                      className={cn(
                        "group/block absolute flex h-[20px] cursor-grab items-center rounded border px-2 text-[10px] font-medium transition-colors active:cursor-grabbing",
                        !item.effect.enabled && "opacity-40",
                        isRedact
                          ? isSelected
                            ? "z-20 border-warning bg-warning/25 text-foreground ring-1 ring-warning"
                            : "z-10 border-warning/60 bg-warning/15 text-foreground hover:border-warning"
                          : isSelected
                            ? "z-20 border-foreground bg-secondary text-foreground ring-1 ring-foreground/40"
                            : "z-10 border-border bg-card text-foreground hover:border-foreground/50",
                      )}
                      style={{ left: `${left}px`, top: `${top}px`, width: `${width}px` }}
                    >
                      <div className="pointer-events-none flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
                        {calloutInkHex ? (
                          <span
                            className="size-1.5 shrink-0 rounded-full"
                            style={{ backgroundColor: calloutInkHex }}
                          />
                        ) : null}
                        <span className="truncate">{effectLabel(item.effect)}</span>
                      </div>

                      <div
                        title="拖拽调整效果起点"
                        onPointerDown={(e) => {
                          e.stopPropagation();
                          onSelect({ kind: "effect", effectId: item.effect.id });
                          dragRef.current = {
                            kind: "effect-left",
                            pointerId: e.pointerId,
                            effectId: item.effect.id,
                            clipId: item.clipSeg.clip.id,
                            clipStartMs: item.clipSeg.clip.sourceStartMs,
                            clipEndMs: item.clipSeg.clip.sourceEndMs,
                            clipTimelineStartMs: item.clipSeg.timelineStartMs,
                            speed: item.clipSeg.clip.speed,
                            origStartMs: item.effect.sourceStartMs,
                            origEndMs: item.effect.sourceEndMs,
                            startClientX: e.clientX,
                            startPxPerMs: pxPerMs,
                            coalesceKey: `eff-l-${item.effect.id}-${Date.now()}`,
                          };
                        }}
                        className="group/handle absolute top-0 bottom-0 z-10 flex cursor-ew-resize items-center"
                        style={{
                          left: `-${handleLayout.outsidePx}px`,
                          width: `${handleLayout.hitWidthPx}px`,
                          paddingLeft: `${handleLayout.outsidePx + 2}px`,
                        }}
                      >
                        <span
                          className={cn(
                            "h-2.5 w-[2px] rounded-full transition-opacity",
                            isRedact ? "bg-warning" : "bg-foreground/65",
                            isSelected
                              ? "opacity-75 group-hover/handle:opacity-100"
                              : "opacity-0 group-hover/block:opacity-65 group-hover/handle:opacity-100",
                          )}
                        />
                      </div>
                      <div
                        title="拖拽调整效果终点"
                        onPointerDown={(e) => {
                          e.stopPropagation();
                          onSelect({ kind: "effect", effectId: item.effect.id });
                          dragRef.current = {
                            kind: "effect-right",
                            pointerId: e.pointerId,
                            effectId: item.effect.id,
                            clipId: item.clipSeg.clip.id,
                            clipStartMs: item.clipSeg.clip.sourceStartMs,
                            clipEndMs: item.clipSeg.clip.sourceEndMs,
                            clipTimelineStartMs: item.clipSeg.timelineStartMs,
                            speed: item.clipSeg.clip.speed,
                            origStartMs: item.effect.sourceStartMs,
                            origEndMs: item.effect.sourceEndMs,
                            startClientX: e.clientX,
                            startPxPerMs: pxPerMs,
                            coalesceKey: `eff-r-${item.effect.id}-${Date.now()}`,
                          };
                        }}
                        className="group/handle absolute top-0 bottom-0 z-10 flex cursor-ew-resize items-center justify-end"
                        style={{
                          right: `-${handleLayout.outsidePx}px`,
                          width: `${handleLayout.hitWidthPx}px`,
                          paddingRight: `${handleLayout.outsidePx + 2}px`,
                        }}
                      >
                        <span
                          className={cn(
                            "h-2.5 w-[2px] rounded-full transition-opacity",
                            isRedact ? "bg-warning" : "bg-foreground/65",
                            isSelected
                              ? "opacity-75 group-hover/handle:opacity-100"
                              : "opacity-0 group-hover/block:opacity-65 group-hover/handle:opacity-100",
                          )}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : null}

            {/* 1px Vertical Snap Guide Line */}
            {snapGuideMs !== null ? (
              <div
                className="pointer-events-none absolute top-0 bottom-0 z-20 w-px bg-warning"
                style={{ left: `${msToPx(snapGuideMs)}px` }}
              />
            ) : null}

            {/* Continuous Full-Height Playhead */}
            <div
              className="pointer-events-none absolute top-0 z-30 size-2.5 -translate-x-1/2 rounded-b-sm bg-foreground shadow-sm"
              style={{ left: `${playheadHeadPx}px` }}
            />
            <div
              className="pointer-events-none absolute top-0 bottom-0 z-30 w-[1.5px] -translate-x-1/2 bg-foreground"
              style={{ left: `${playheadLinePx}px` }}
            />
          </div>
        </div>
      </div>
    </section>
  );
}
