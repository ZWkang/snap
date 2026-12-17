import {
  EMPTY_VIDEO_TELEMETRY,
  FRAME_PRESETS,
  addVideoEffect,
  applyVideoEffectPreset,
  buildSmoothedCursorTrack,
  canRedoHistory,
  canUndoHistory,
  computeEffectiveDurationMs,
  computeVideoTimelineLayout,
  createHistoryStack,
  deleteVideoClip,
  estimateVideoExportBytes,
  evaluateVideoFrame,
  hasUnexportedPrivacyProtections,
  isGifAsset,
  pushHistoryState,
  redoHistory,
  removeVideoEffect,
  resetVideoProjectEdits,
  setVideoClipMute,
  setVideoClipSpeed,
  setVideoClipTransitionIn,
  setVideoExportPreset,
  setVideoGlobalEffects,
  setVideoMuted,
  sourceTimeToTimelineMs,
  splitVideoClip,
  stageToSourceNorm,
  stageToSourcePixel,
  timelineMsToSourceTime,
  trimVideoClip,
  undoHistory,
  updateVideoEffect,
  type CalloutAnnotationNode,
  type FramePresetId,
  type HistoryStack,
  type Point,
  type RecordingDefaultEffectsPreset,
  type Rect,
  type VideoAspectRatio,
  type VideoClickRippleStyle,
  type VideoCursorMode,
  type VideoCursorSmoothing,
  type VideoEffectBlock,
  type VideoExportPreset,
  type VideoProjectDocument,
  type VideoTelemetryData,
} from "@snap/core";
import { Button, Tooltip, TooltipContent, TooltipTrigger, cn, toast } from "@snap/design";
import { Redo2Icon, Undo2Icon } from "lucide-react";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import type {
  CaptureItemSummary,
  StudioMediaDragVariant,
  VideoTimelinePreview,
} from "../../../shared/ipc";
import type { StudioHeaderSlots } from "./StudioEditor";
import { formatKey } from "../lib/platform";
import {
  VideoHeaderCenterControls,
  VideoHeaderRightControls,
  VideoInspectorPanel,
} from "./VideoInspectorPanel";
import { VideoTimelineV2, type VideoTimelineSelection } from "./VideoTimelineV2";
import { VideoCanvasStageRenderer } from "./video-canvas-renderer";
import {
  applyCalloutStageDrag,
  buildVideoDocSignature,
  computeVideoExportSyncState,
  hitTestCalloutAnnotation,
  resolveInitialExportedArtifact,
  type CalloutStageDragKind,
  type VideoExportedArtifactSnapshot,
} from "./video-timeline-math";

export interface VideoStudioHandle {
  readonly togglePlay: () => void;
  readonly setTrimStartAtPlayhead: () => void;
  readonly setTrimEndAtPlayhead: () => void;
  readonly toggleCutAnchor: () => void;
  readonly splitClipAtPlayhead?: () => void;
  readonly addEffectAtPlayhead?: (kind: "zoom" | "redact" | "spotlight" | "callout") => void;
  readonly applyEffectPreset?: (preset: RecordingDefaultEffectsPreset) => void;
  readonly toggleMute: () => void;
  readonly extractFrame: (action: "studio" | "pin" | "copy") => Promise<void>;
  readonly exportWithPreset: (
    preset: VideoExportPreset | undefined,
    mode: "save" | "copy",
  ) => Promise<void>;
  readonly copyVideoPath: () => Promise<void>;
  readonly revealInFinder: () => Promise<void>;
  readonly retakeLast: () => Promise<void>;
  readonly openQuickLook: () => Promise<void>;
}

export interface VideoStudioStateMeta {
  readonly isMuted: boolean;
  readonly hasAudio: boolean;
  readonly exportPreset: VideoExportPreset;
  readonly effectiveDurationMs: number;
  readonly gifDisabled: boolean;
  readonly hasCutAnchor: boolean;
}

export interface VideoStudioWorkspaceProps {
  readonly item: CaptureItemSummary;
  readonly initialDocument: VideoProjectDocument;
  readonly initialTelemetry?: VideoTelemetryData;
  readonly initialVerifiedExportPath?: string;
  readonly initialVerifiedExportPreset?: VideoExportPreset;
  readonly initialVerifiedExportStale?: boolean;
  readonly onDocumentSaved?: (item: CaptureItemSummary) => void;
  readonly onOpenExtractedItem?: (item: CaptureItemSummary) => void;
  readonly onOpenCommandPalette: () => void;
  readonly externalCommandRef?: RefObject<VideoStudioHandle | null>;
  readonly onStateMetaChange?: (meta: VideoStudioStateMeta) => void;
  readonly headerSlots?: StudioHeaderSlots;
}

interface ExportJobState {
  readonly jobId: string;
  readonly preset: VideoExportPreset;
  readonly progress: number;
  readonly stage?: string;
}

type ExportedArtifactState = VideoExportedArtifactSnapshot;

type StagePointerDrag =
  | {
      readonly kind: "zoom-anchor";
      readonly pointerId: number;
      readonly effectId: string;
      readonly coalesceKey: string;
    }
  | {
      readonly kind: "rect-move" | "rect-nw" | "rect-ne" | "rect-sw" | "rect-se";
      readonly pointerId: number;
      readonly effectId: string;
      readonly origRect: Rect;
      readonly startNorm: Point;
      readonly coalesceKey: string;
    }
  | {
      readonly kind: CalloutStageDragKind;
      readonly pointerId: number;
      readonly effectId: string;
      readonly origAnnotation: CalloutAnnotationNode;
      readonly startSrcPt: Point;
      readonly coalesceKey: string;
    };

type CalloutKindOption = "arrow" | "rect" | "text" | "step";

const AUTOSAVE_DEBOUNCE_MS = 450;

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || target.isContentEditable;
}

function hasOpenMenuOrDialog(): boolean {
  if (typeof document === "undefined") return false;
  const nodes = document.querySelectorAll(
    '[role="menu"], [role="dialog"], [data-slot="popover-content"]',
  );
  for (const node of nodes) {
    if (node instanceof HTMLElement && !node.hidden && !node.hasAttribute("data-closed")) {
      return true;
    }
  }
  return false;
}

function checkH264Support(): boolean {
  if (typeof document === "undefined") return true;
  const probe = document.createElement("video");
  if (typeof probe.canPlayType !== "function") return false;
  return Boolean(
    probe.canPlayType('video/mp4; codecs="avc1.640028"') ||
    probe.canPlayType('video/mp4; codecs="avc1.4D401E"') ||
    probe.canPlayType("video/mp4"),
  );
}

function createClientJobId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `export-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `export-${Date.now().toString(36)}`;
}

const buildDocSignature = buildVideoDocSignature;

function clamp(v: number, min: number, max: number): number {
  return Math.min(Math.max(v, min), max);
}

export function VideoStudioWorkspace({
  item,
  initialDocument,
  initialTelemetry,
  initialVerifiedExportPath,
  initialVerifiedExportPreset,
  initialVerifiedExportStale,
  onDocumentSaved,
  onOpenExtractedItem,
  externalCommandRef,
  onStateMetaChange,
  headerSlots,
}: VideoStudioWorkspaceProps) {
  const isGif = isGifAsset(item);
  const mediaSrc = item.mediaUrl ?? item.imageUrl;
  const posterSrc = item.posterUrl ?? item.imageUrl;
  const telemetry = initialTelemetry ?? EMPTY_VIDEO_TELEMETRY;

  const [history, setHistory] = useState<HistoryStack<VideoProjectDocument>>(() =>
    createHistoryStack(initialDocument),
  );
  const doc = history.present;
  const docRef = useRef(doc);
  docRef.current = doc;

  const totalDurationMs = useMemo(() => computeEffectiveDurationMs(doc), [doc]);
  const fps = Math.max(1, Math.round(doc.source.fps || item.fps || 30));
  const frameStepMs = Math.max(16, Math.round(1000 / fps));

  const [playheadMs, setPlayheadMs] = useState<number>(0);
  const playheadRef = useRef(playheadMs);
  playheadRef.current = playheadMs;

  const [isPlaying, setIsPlaying] = useState(false);
  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;

  const [selection, setSelection] = useState<VideoTimelineSelection>({ kind: "global" });
  const [effectsPanelOpen, setEffectsPanelOpen] = useState(false);
  const [snapEnabled, setSnapEnabled] = useState(true);
  const [calloutToolKind, setCalloutToolKind] = useState<CalloutKindOption>("arrow");

  const [videoPlayable, setVideoPlayable] = useState<boolean>(() => !isGif && checkH264Support());
  const [videoReadyTick, setVideoReadyTick] = useState(0);
  const [extractingFrame, setExtractingFrame] = useState(false);
  const [retaking, setRetaking] = useState(false);
  const [exportJob, setExportJob] = useState<ExportJobState | null>(null);
  const [copiedFlash, setCopiedFlash] = useState(false);
  const [lastExported, setLastExported] = useState<ExportedArtifactState | null>(() =>
    resolveInitialExportedArtifact(
      initialDocument,
      initialVerifiedExportPath,
      item.byteSize,
      initialVerifiedExportPreset,
      initialVerifiedExportStale,
    ),
  );
  const [timelinePreview, setTimelinePreview] = useState<VideoTimelinePreview | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const posterImgRef = useRef<HTMLImageElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<VideoCanvasStageRenderer | null>(null);
  const stageDragRef = useRef<StagePointerDrag | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const activeExportJobRef = useRef<string | null>(null);
  const savedSignatureRef = useRef<string>(buildDocSignature(initialDocument));

  if (!rendererRef.current) {
    rendererRef.current = new VideoCanvasStageRenderer();
  }

  const hasAudio = Boolean(
    doc.source.hasSystemAudio || doc.source.hasMicAudio || timelinePreview?.hasAudio,
  );
  const { edited, docSignature, activeExportMatchesDoc, needsExportSync } = useMemo(
    () => computeVideoExportSyncState(doc, lastExported),
    [doc, lastExported],
  );

  const prEstimate = useMemo(() => estimateVideoExportBytes(doc, "mp4-pr-10mb"), [doc]);
  const originalEstimate = useMemo(() => estimateVideoExportBytes(doc, "mp4-original"), [doc]);
  const gifEstimate = useMemo(() => estimateVideoExportBytes(doc, "gif-compact"), [doc]);

  // Memoize smoothed cursor track for O(log N) 60fps evaluation
  const smoothedCursorTrack = useMemo(() => {
    const smoothing =
      doc.globalEffects.cursor.mode === "native-position"
        ? "none"
        : doc.globalEffects.cursor.smoothing;
    return buildSmoothedCursorTrack(telemetry.cursorSamples, smoothing, telemetry.clicks);
  }, [doc.globalEffects.cursor.mode, doc.globalEffects.cursor.smoothing, telemetry]);

  const smoothedTrackRef = useRef(smoothedCursorTrack);
  smoothedTrackRef.current = smoothedCursorTrack;

  const selectedEffect = useMemo(
    () =>
      selection.kind === "effect"
        ? (doc.effects.find((e) => e.id === selection.effectId) ?? null)
        : null,
    [doc.effects, selection],
  );
  const selectedEffectRef = useRef(selectedEffect);
  selectedEffectRef.current = selectedEffect;

  // Report live video meta up to App.tsx (CommandPalette / Review header)
  useEffect(() => {
    onStateMetaChange?.({
      isMuted: doc.audio.mute,
      hasAudio,
      exportPreset: doc.exportPreset,
      effectiveDurationMs: totalDurationMs,
      gifDisabled: gifEstimate.gifTooLong,
      hasCutAnchor: false,
    });
  }, [
    doc.audio.mute,
    doc.exportPreset,
    gifEstimate.gifTooLong,
    hasAudio,
    onStateMetaChange,
    totalDurationMs,
  ]);

  // Load filmstrip & audio waveform asynchronously
  useEffect(() => {
    let cancelled = false;
    const desktop = window.desktop;
    if (!desktop?.studio.getVideoTimelinePreview) return;
    void desktop.studio
      .getVideoTimelinePreview(item.id)
      .then((preview) => {
        if (!cancelled && preview.ok) {
          setTimelinePreview(preview);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [item.id]);

  // Preload poster fallback image for instant first frame before <video> decodes
  useEffect(() => {
    if (!posterSrc) return;
    const img = new Image();
    const handleLoad = () => {
      posterImgRef.current = img;
      setVideoReadyTick((t) => t + 1);
    };
    img.addEventListener("load", handleLoad, { once: true });
    img.src = posterSrc;
    return () => {
      img.removeEventListener("load", handleLoad);
    };
  }, [posterSrc]);

  const flushVideoSave = useCallback(
    (snapshot: VideoProjectDocument) => {
      const desktop = window.desktop;
      if (!desktop) return;
      const sig = buildDocSignature(snapshot);
      if (sig === savedSignatureRef.current) return;
      void desktop.studio
        .saveVideoDocument(item.id, snapshot)
        .then((res) => {
          if (res.ok) {
            savedSignatureRef.current = sig;
            if (res.item) onDocumentSaved?.(res.item);
          } else {
            toast.error("视频工程自动保存失败");
          }
        })
        .catch(() => {
          toast.error("视频工程自动保存失败");
        });
    },
    [item.id, onDocumentSaved],
  );

  // Flush dirty video project edits on unmount or window close
  useEffect(() => {
    const flushNow = () => {
      flushVideoSave(docRef.current);
    };
    window.addEventListener("beforeunload", flushNow);
    return () => {
      window.removeEventListener("beforeunload", flushNow);
      flushNow();
    };
  }, [flushVideoSave]);

  // Debounced non-destructive auto-save of VideoProjectDocument v2
  useEffect(() => {
    if (!window.desktop || docSignature === savedSignatureRef.current) return;

    const timer = window.setTimeout(() => {
      flushVideoSave(docRef.current);
    }, AUTOSAVE_DEBOUNCE_MS);

    return () => window.clearTimeout(timer);
  }, [docSignature, flushVideoSave]);

  // Subscribe to native export progress events
  useEffect(() => {
    const desktop = window.desktop;
    if (!desktop) return;
    return desktop.studio.onExportProgress((ev) => {
      if (ev.itemId !== item.id) return;
      if (activeExportJobRef.current && ev.jobId !== activeExportJobRef.current) return;
      if (ev.status === "running") {
        setExportJob({
          jobId: ev.jobId,
          preset: ev.preset,
          progress: ev.progress,
          stage: ev.stage,
        });
      } else {
        setExportJob(null);
      }
    });
  }, [item.id]);

  const commitDoc = useCallback(
    (
      updater: (prev: VideoProjectDocument) => VideoProjectDocument,
      coalesce?: string | { readonly coalesceKey?: string; readonly coalesceWindowMs?: number },
    ) => {
      const coalesceKey = typeof coalesce === "string" ? coalesce : coalesce?.coalesceKey;
      const coalesceWindowMs =
        typeof coalesce === "string" ? undefined : coalesce?.coalesceWindowMs;
      setHistory((prev) => {
        const next = updater(prev.present);
        if (next === prev.present) return prev;
        return pushHistoryState(prev, next, {
          coalesceKey,
          coalesceWindowMs,
          timestamp: Date.now(),
        });
      });
    },
    [],
  );

  // Clamp playhead when clips shrink
  useEffect(() => {
    if (playheadRef.current > totalDurationMs) {
      setPlayheadMs(Math.max(0, totalDurationMs));
    }
  }, [totalDurationMs]);

  // Draw current evaluated frame to the live Canvas stage
  const drawFrameAt = useCallback(
    (timelineMs: number) => {
      const canvas = canvasRef.current;
      const renderer = rendererRef.current;
      if (!canvas || !renderer) return;

      const currentDoc = docRef.current;
      const frame = evaluateVideoFrame(currentDoc, telemetry, timelineMs, smoothedTrackRef.current);

      const videoEl = videoRef.current;
      const source: HTMLVideoElement | HTMLImageElement | null =
        videoEl && videoPlayable && videoEl.readyState >= 2 ? videoEl : posterImgRef.current;

      renderer.render(canvas, {
        source,
        frame,
        globalEffects: currentDoc.globalEffects,
        selectedEffect: selectedEffectRef.current,
      });
    },
    [telemetry, videoPlayable],
  );

  // Seek <video> to match timelineMs whenever scrubbed or paused
  const seekToTimelineMs = useCallback(
    (nextTimelineMs: number) => {
      const clamped = clamp(nextTimelineMs, 0, Math.max(0, totalDurationMs));
      setPlayheadMs(clamped);
      playheadRef.current = clamped;

      const mapping = timelineMsToSourceTime(docRef.current, clamped);
      const videoEl = videoRef.current;
      if (videoEl && videoPlayable && mapping) {
        const targetSec = mapping.sourceTimeMs / 1000;
        if (Math.abs(videoEl.currentTime - targetSec) > 0.012) {
          try {
            videoEl.currentTime = targetSec;
          } catch {
            // Ignore seek while metadata is still loading
          }
        }
        videoEl.playbackRate = mapping.clip.speed;
        videoEl.muted = docRef.current.audio.mute || mapping.clip.mute;
      }

      drawFrameAt(clamped);
    },
    [drawFrameAt, totalDurationMs, videoPlayable],
  );

  // Redraw immediately on doc / selection / video-ready changes
  useEffect(() => {
    drawFrameAt(playheadRef.current);
  }, [doc, selection, videoReadyTick, smoothedCursorTrack, drawFrameAt]);

  // 60fps Playback & Multi-Clip Seam Runner
  useEffect(() => {
    if (!isPlaying) return;
    const videoEl = videoRef.current;
    if (!videoEl || !videoPlayable) {
      setIsPlaying(false);
      return;
    }

    let rafId = 0;
    let cancelled = false;

    const startPlayback = () => {
      const startMs = playheadRef.current >= totalDurationMs - 20 ? 0 : playheadRef.current;
      const mapping = timelineMsToSourceTime(docRef.current, startMs);
      if (!mapping) {
        setIsPlaying(false);
        return;
      }
      playheadRef.current = startMs;
      setPlayheadMs(startMs);
      videoEl.currentTime = mapping.sourceTimeMs / 1000;
      videoEl.playbackRate = mapping.clip.speed;
      videoEl.muted = docRef.current.audio.mute || mapping.clip.mute;
      void videoEl.play().catch(() => {
        if (!cancelled) setIsPlaying(false);
      });
    };

    startPlayback();

    const tick = () => {
      if (cancelled) return;
      const currentDoc = docRef.current;
      const layout = computeVideoTimelineLayout(currentDoc);
      if (layout.length === 0) {
        videoEl.pause();
        setIsPlaying(false);
        return;
      }

      const currentMapping = timelineMsToSourceTime(currentDoc, playheadRef.current);
      const currentSeg =
        (currentMapping ? layout[currentMapping.clipIndex] : layout[0]) ?? layout[0]!;
      const curSrcMs = videoEl.currentTime * 1000;

      const nextSeg = layout[currentSeg.index + 1];
      const isContiguousSeam = Boolean(
        nextSeg && Math.abs(nextSeg.clip.sourceStartMs - currentSeg.clip.sourceEndMs) <= 2,
      );
      const seamThresholdMs = isContiguousSeam
        ? currentSeg.clip.sourceEndMs
        : currentSeg.clip.sourceEndMs - 14;

      // Check if we crossed end of current clip
      if (curSrcMs >= seamThresholdMs) {
        if (nextSeg) {
          const nextLocalSrc = isContiguousSeam
            ? clamp(curSrcMs - nextSeg.clip.sourceStartMs, 0, nextSeg.sourceDurationMs)
            : 0;
          const nextTlMs = nextSeg.timelineStartMs + nextLocalSrc / nextSeg.clip.speed;
          playheadRef.current = nextTlMs;
          setPlayheadMs(nextTlMs);
          if (!isContiguousSeam) {
            videoEl.currentTime = nextSeg.clip.sourceStartMs / 1000;
          }
          videoEl.playbackRate = nextSeg.clip.speed;
          videoEl.muted = currentDoc.audio.mute || nextSeg.clip.mute;
          drawFrameAt(nextTlMs);
          rafId = window.requestAnimationFrame(tick);
          return;
        }
        // Reached end of final clip
        const endMs = layout[layout.length - 1]!.timelineEndMs;
        videoEl.pause();
        playheadRef.current = endMs;
        setPlayheadMs(endMs);
        drawFrameAt(endMs);
        setIsPlaying(false);
        return;
      }

      const localSrc = clamp(
        curSrcMs - currentSeg.clip.sourceStartMs,
        0,
        currentSeg.sourceDurationMs,
      );
      const nextTlMs = currentSeg.timelineStartMs + localSrc / currentSeg.clip.speed;
      playheadRef.current = nextTlMs;
      setPlayheadMs(nextTlMs);
      videoEl.playbackRate = currentSeg.clip.speed;
      videoEl.muted = currentDoc.audio.mute || currentSeg.clip.mute;
      drawFrameAt(nextTlMs);

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(rafId);
      videoEl.pause();
    };
  }, [drawFrameAt, isPlaying, totalDurationMs, videoPlayable]);

  const togglePlay = useCallback(() => {
    if (!videoPlayable) return;
    setIsPlaying((prev) => !prev);
  }, [videoPlayable]);

  const stepFrame = useCallback(
    (direction: -1 | 1) => {
      setIsPlaying(false);
      seekToTimelineMs(playheadRef.current + direction * frameStepMs);
    },
    [frameStepMs, seekToTimelineMs],
  );

  // Split clip at playhead
  const splitAtPlayhead = useCallback(() => {
    const mapping = timelineMsToSourceTime(docRef.current, playheadRef.current);
    if (!mapping) return;
    const beforeLen = docRef.current.clips.length;
    commitDoc((prev) => splitVideoClip(prev, mapping.clip.id, mapping.sourceTimeMs));
    if (docRef.current.clips.length === beforeLen) {
      // Check if playhead is too close to edge
      if (
        mapping.sourceTimeMs - mapping.clip.sourceStartMs < 100 ||
        mapping.clip.sourceEndMs - mapping.sourceTimeMs < 100
      ) {
        toast.info("请先将播放头移动到片段内部再拆分");
      }
    }
  }, [commitDoc]);

  // Add effect block anchored to the clip under playhead
  const addEffectAtPlayhead = useCallback(
    (kind: "zoom" | "redact" | "spotlight" | "callout", explicitCallout?: CalloutKindOption) => {
      const mapping = timelineMsToSourceTime(docRef.current, playheadRef.current);
      if (!mapping) return;
      const { clip, sourceTimeMs } = mapping;
      const defaultSpanSrc = Math.round(2500 * clip.speed);
      let startMs = Math.round(sourceTimeMs);
      let endMs = Math.min(clip.sourceEndMs, startMs + defaultSpanSrc);
      const minSpanSrc = Math.round(400 * clip.speed);
      if (endMs - startMs < minSpanSrc) {
        startMs = Math.max(
          clip.sourceStartMs,
          clip.sourceEndMs - Math.min(defaultSpanSrc, clip.sourceEndMs - clip.sourceStartMs),
        );
        endMs = clip.sourceEndMs;
      }

      const id = `${kind}-${Date.now().toString(36).slice(-5)}`;
      let block: VideoEffectBlock;
      if (kind === "zoom") {
        block = {
          id,
          kind: "zoom",
          clipId: clip.id,
          sourceStartMs: startMs,
          sourceEndMs: endMs,
          enabled: true,
          origin: "manual",
          scale: 1.65,
          focusMode: "fixed-point",
          anchor: { x: 0.5, y: 0.5 },
          enterMs: 320,
          exitMs: 380,
          easing: "smooth",
        };
      } else if (kind === "redact") {
        block = {
          id,
          kind: "redact",
          clipId: clip.id,
          sourceStartMs: startMs,
          sourceEndMs: endMs,
          enabled: true,
          origin: "manual",
          rect: { x: 0.34, y: 0.38, width: 0.32, height: 0.14 },
          mode: "blur",
          intensity: 16,
        };
      } else if (kind === "spotlight") {
        block = {
          id,
          kind: "spotlight",
          clipId: clip.id,
          sourceStartMs: startMs,
          sourceEndMs: endMs,
          enabled: true,
          origin: "manual",
          rect: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
          dimOpacity: 0.58,
          radius: 10,
          fadeMs: 180,
        };
      } else {
        const cKind = explicitCallout ?? calloutToolKind;
        const w = Math.max(16, docRef.current.source.width || 1280);
        const h = Math.max(16, docRef.current.source.height || 720);
        let annotation: CalloutAnnotationNode;
        if (cKind === "rect") {
          annotation = {
            id: `ann-${id}`,
            type: "rect",
            ink: "crimson",
            strokeWidth: 3.5,
            halo: true,
            rect: {
              x: Math.round(w * 0.35),
              y: Math.round(h * 0.35),
              width: Math.round(w * 0.3),
              height: Math.round(h * 0.22),
            },
            radius: 6,
            fillOpacity: 0,
          };
        } else if (cKind === "text") {
          annotation = {
            id: `ann-${id}`,
            type: "text",
            ink: "obsidian",
            strokeWidth: 2,
            halo: true,
            position: { x: Math.round(w * 0.36), y: Math.round(h * 0.22) },
            text: "重点说明",
            fontSize: Math.round(clamp(w / 52, 18, 36)),
            fontFamily: "sans",
            withPill: true,
          };
        } else if (cKind === "step") {
          const existingSteps = docRef.current.effects.filter(
            (e) => e.kind === "callout" && e.annotation.type === "step",
          ).length;
          annotation = {
            id: `ann-${id}`,
            type: "step",
            ink: "crimson",
            strokeWidth: 3,
            halo: true,
            position: { x: Math.round(w * 0.45), y: Math.round(h * 0.45) },
            stepNumber: existingSteps + 1,
          };
        } else {
          annotation = {
            id: `ann-${id}`,
            type: "arrow",
            ink: "crimson",
            strokeWidth: 3.5,
            halo: true,
            start: { x: Math.round(w * 0.32), y: Math.round(h * 0.62) },
            end: { x: Math.round(w * 0.52), y: Math.round(h * 0.46) },
          };
        }

        block = {
          id,
          kind: "callout",
          clipId: clip.id,
          sourceStartMs: startMs,
          sourceEndMs: endMs,
          enabled: true,
          origin: "manual",
          annotation,
          fadeMs: 0,
        };
      }

      commitDoc((prev) => addVideoEffect(prev, block));
      setSelection({ kind: "effect", effectId: id });
    },
    [calloutToolKind, commitDoc],
  );

  const deleteSelection = useCallback(() => {
    if (selection.kind === "effect") {
      commitDoc((prev) => removeVideoEffect(prev, selection.effectId));
      setSelection({ kind: "global" });
    } else if (selection.kind === "clip") {
      if (docRef.current.clips.length <= 1) {
        toast.info("至少保留一个视频片段");
        return;
      }
      commitDoc((prev) => deleteVideoClip(prev, selection.clipId));
      setSelection({ kind: "global" });
    }
  }, [commitDoc, selection]);

  // Export & Copy / Save
  const runExport = useCallback(
    async (presetOverride: VideoExportPreset | undefined, mode: "copy" | "save") => {
      const desktop = window.desktop;
      if (!desktop) return;
      const currentDoc = docRef.current;
      const preset = presetOverride ?? currentDoc.exportPreset;
      const est = estimateVideoExportBytes(currentDoc, preset);
      if (preset === "gif-compact" && est.gifTooLong) {
        toast.error("GIF 上限 30 秒，请先删减片段或倍速后再导出");
        return;
      }

      const jobId = createClientJobId();
      activeExportJobRef.current = jobId;
      setExportJob({ jobId, preset, progress: 0.02, stage: "preparing" });

      try {
        const res = await desktop.studio.exportVideo({
          itemId: item.id,
          preset,
          mode,
          document: currentDoc,
          jobId,
        });

        if (activeExportJobRef.current !== jobId) {
          return;
        }

        if (res.cancelled) {
          toast.info("已取消导出");
          return;
        }
        if (!res.ok) {
          toast.error(res.error ?? "视频导出失败");
          return;
        }

        if (res.item) {
          onDocumentSaved?.(res.item);
        }
        if (res.outputPath) {
          setLastExported({
            outputPath: res.outputPath,
            byteSize: res.byteSize ?? est.estimatedBytes,
            preset,
            docSignature: buildDocSignature({ ...currentDoc, exportPreset: preset }),
          });
        }

        if (mode === "copy") {
          if (res.copiedToClipboard === false) {
            toast.warning(
              res.clipboardError
                ? `文件已导出，但复制失败：${res.clipboardError}`
                : "文件已导出，但写入剪贴板失败",
            );
          } else {
            setCopiedFlash(true);
            if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
            copiedTimerRef.current = window.setTimeout(() => setCopiedFlash(false), 2000);
            toast.success("已合成特效并复制文件到剪贴板");
          }
        } else if (res.outputPath) {
          if (res.warning) {
            toast.warning(res.warning, { duration: 6000 });
          } else {
            toast.success("已导出成片文件");
          }
        }
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "视频导出失败");
      } finally {
        if (activeExportJobRef.current === jobId) {
          activeExportJobRef.current = null;
          setExportJob(null);
        }
      }
    },
    [item.id, onDocumentSaved],
  );

  const cancelExport = useCallback(() => {
    const jobId = activeExportJobRef.current;
    if (jobId) {
      void window.desktop?.studio.cancelExport(jobId);
    }
  }, []);

  const extractFrame = useCallback(
    async (action: "studio" | "pin" | "copy") => {
      const desktop = window.desktop;
      if (!desktop || extractingFrame) return;
      const mapping = timelineMsToSourceTime(docRef.current, playheadRef.current);
      const sourceMs = mapping ? Math.round(mapping.sourceTimeMs) : 0;
      setExtractingFrame(true);
      try {
        const res = await desktop.studio.extractVideoFrame(item.id, sourceMs, {
          action,
          document: docRef.current,
        });
        if (!res.ok) {
          toast.error(res.error ?? "抽帧失败");
          return;
        }
        if (action === "studio" && res.item) {
          onOpenExtractedItem?.(res.item);
        } else if (action === "copy") {
          toast.success("已复制当前帧 PNG");
        } else if (action === "pin") {
          toast.success("已将当前帧置顶贴图");
        }
      } finally {
        setExtractingFrame(false);
      }
    },
    [extractingFrame, item.id, onOpenExtractedItem],
  );

  const copyVideoPath = useCallback(async () => {
    const desktop = window.desktop;
    if (!desktop) return;
    if (!activeExportMatchesDoc && hasUnexportedPrivacyProtections(docRef.current)) {
      toast.warning("存在未导出的隐私遮罩、删减或静音修改，请先合成成片");
      return;
    }
    const variant: StudioMediaDragVariant | undefined = activeExportMatchesDoc
      ? "exported"
      : undefined;
    const res = await desktop.studio.copyPath(item.id, "path", undefined, variant);
    if (res.ok) {
      toast.success("已复制视频路径");
    } else {
      toast.error(
        variant === "exported" || edited ? "成品文件不存在，请先导出成片" : "复制路径失败",
      );
    }
  }, [activeExportMatchesDoc, edited, item.id]);

  const revealInFinder = useCallback(async () => {
    const desktop = window.desktop;
    if (!desktop) return;
    if (!activeExportMatchesDoc && hasUnexportedPrivacyProtections(docRef.current)) {
      toast.warning("存在未导出的隐私遮罩、删减或静音修改，请先合成后再定位成片");
      return;
    }
    const variant: StudioMediaDragVariant | undefined = activeExportMatchesDoc
      ? "exported"
      : undefined;
    const res = await desktop.studio.revealItem(item.id, variant);
    if (!res.ok) {
      toast.error(
        variant === "exported" || edited ? "成品文件不存在，请先导出成片" : "无法定位本地文件",
      );
    }
  }, [activeExportMatchesDoc, edited, item.id]);

  const retakeLast = useCallback(async () => {
    if (retaking) return;
    setRetaking(true);
    try {
      const res = await window.desktop?.recording.retakeLast(item.id);
      if (res && !res.ok && res.error) {
        toast.error(res.error);
      }
    } finally {
      setRetaking(false);
    }
  }, [item.id, retaking]);

  const openQuickLook = useCallback(async () => {
    await window.desktop?.studio.openQuickLook(item.id);
  }, [item.id]);

  // Direct Canvas Stage Pointer Manipulation (Zoom Focus Crosshair + Redact/Spotlight Box Move & Resize)
  const getCanvasStagePoint = useCallback((clientX: number, clientY: number): Point | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: ((clientX - rect.left) / rect.width) * canvas.width,
      y: ((clientY - rect.top) / rect.height) * canvas.height,
    };
  }, []);

  const handleStagePointerDown = useCallback(
    (e: ReactPointerEvent<HTMLCanvasElement>) => {
      if (e.button !== 0) return;
      const stagePt = getCanvasStagePoint(e.clientX, e.clientY);
      if (!stagePt) return;

      const currentDoc = docRef.current;
      const frame = evaluateVideoFrame(
        currentDoc,
        telemetry,
        playheadRef.current,
        smoothedTrackRef.current,
      );
      const norm = stageToSourceNorm(stagePt.x, stagePt.y, frame.stage, frame.camera);
      const srcPt = stageToSourcePixel(stagePt.x, stagePt.y, frame.stage, frame.camera);

      const eff = selectedEffectRef.current;
      if (
        eff &&
        frame.clip &&
        eff.clipId === frame.clip.id &&
        frame.sourceTimeMs >= eff.sourceStartMs &&
        frame.sourceTimeMs <= eff.sourceEndMs
      ) {
        if (eff.kind === "zoom") {
          const coalesceKey = `zoom-anchor-${eff.id}-${Date.now()}`;
          stageDragRef.current = {
            kind: "zoom-anchor",
            pointerId: e.pointerId,
            effectId: eff.id,
            coalesceKey,
          };
          commitDoc(
            (prev) =>
              updateVideoEffect(prev, eff.id, (itemEff) =>
                itemEff.kind === "zoom"
                  ? { ...itemEff, focusMode: "fixed-point", anchor: norm }
                  : itemEff,
              ),
            coalesceKey,
          );
          e.currentTarget.setPointerCapture(e.pointerId);
          return;
        }

        if (eff.kind === "redact" || eff.kind === "spotlight") {
          const r = eff.rect;
          const handleTol = 0.035;
          const nearL = Math.abs(norm.x - r.x) < handleTol;
          const nearR = Math.abs(norm.x - (r.x + r.width)) < handleTol;
          const nearT = Math.abs(norm.y - r.y) < handleTol;
          const nearB = Math.abs(norm.y - (r.y + r.height)) < handleTol;
          const inside =
            norm.x >= r.x && norm.x <= r.x + r.width && norm.y >= r.y && norm.y <= r.y + r.height;

          let dragKind: StagePointerDrag["kind"] | null = null;
          if (nearL && nearT) dragKind = "rect-nw";
          else if (nearR && nearT) dragKind = "rect-ne";
          else if (nearL && nearB) dragKind = "rect-sw";
          else if (nearR && nearB) dragKind = "rect-se";
          else if (inside) dragKind = "rect-move";

          if (dragKind) {
            const coalesceKey = `rect-${eff.id}-${Date.now()}`;
            stageDragRef.current = {
              kind: dragKind,
              pointerId: e.pointerId,
              effectId: eff.id,
              origRect: r,
              startNorm: norm,
              coalesceKey,
            };
            e.currentTarget.setPointerCapture(e.pointerId);
            return;
          }
        }

        if (eff.kind === "callout") {
          const dragKind = hitTestCalloutAnnotation(
            eff.annotation,
            srcPt,
            frame.stage.sourceWidth,
            frame.stage.sourceHeight,
          );
          if (dragKind) {
            const coalesceKey = `callout-${eff.id}-${Date.now()}`;
            stageDragRef.current = {
              kind: dragKind,
              pointerId: e.pointerId,
              effectId: eff.id,
              origAnnotation: eff.annotation,
              startSrcPt: srcPt,
              coalesceKey,
            };
            e.currentTarget.setPointerCapture(e.pointerId);
            return;
          }
        }
      }

      // Clicking directly on any visible callout selects & drags it instead of toggling playback
      for (let i = frame.callouts.length - 1; i >= 0; i -= 1) {
        const candidate = frame.callouts[i]!.block;
        const dragKind = hitTestCalloutAnnotation(
          candidate.annotation,
          srcPt,
          frame.stage.sourceWidth,
          frame.stage.sourceHeight,
        );
        if (dragKind) {
          setSelection({ kind: "effect", effectId: candidate.id });
          setEffectsPanelOpen(true);
          const coalesceKey = `callout-${candidate.id}-${Date.now()}`;
          stageDragRef.current = {
            kind: dragKind,
            pointerId: e.pointerId,
            effectId: candidate.id,
            origAnnotation: candidate.annotation,
            startSrcPt: srcPt,
            coalesceKey,
          };
          e.currentTarget.setPointerCapture(e.pointerId);
          return;
        }
      }

      // Clicking stage when no effect handle hit toggles play/pause
      togglePlay();
    },
    [commitDoc, getCanvasStagePoint, telemetry, togglePlay],
  );

  const handleStagePointerMove = useCallback(
    (e: ReactPointerEvent<HTMLCanvasElement>) => {
      const drag = stageDragRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      const stagePt = getCanvasStagePoint(e.clientX, e.clientY);
      if (!stagePt) return;

      const currentDoc = docRef.current;
      const frame = evaluateVideoFrame(
        currentDoc,
        telemetry,
        playheadRef.current,
        smoothedTrackRef.current,
      );
      const norm = stageToSourceNorm(stagePt.x, stagePt.y, frame.stage, frame.camera);

      if (drag.kind === "zoom-anchor") {
        commitDoc(
          (prev) =>
            updateVideoEffect(prev, drag.effectId, (eff) =>
              eff.kind === "zoom" ? { ...eff, focusMode: "fixed-point", anchor: norm } : eff,
            ),
          drag.coalesceKey,
        );
        return;
      }

      if ("origAnnotation" in drag) {
        const srcPt = stageToSourcePixel(stagePt.x, stagePt.y, frame.stage, frame.camera);
        const deltaSrc = {
          x: srcPt.x - drag.startSrcPt.x,
          y: srcPt.y - drag.startSrcPt.y,
        };
        const nextAnnotation = applyCalloutStageDrag(
          drag.origAnnotation,
          drag.kind,
          deltaSrc,
          frame.stage.sourceWidth,
          frame.stage.sourceHeight,
        );
        commitDoc(
          (prev) =>
            updateVideoEffect(prev, drag.effectId, (eff) =>
              eff.kind === "callout" ? { ...eff, annotation: nextAnnotation } : eff,
            ),
          drag.coalesceKey,
        );
        return;
      }

      const dx = norm.x - drag.startNorm.x;
      const dy = norm.y - drag.startNorm.y;
      const o = drag.origRect;
      let nextRect: Rect = o;
      const minSize = 0.04;

      if (drag.kind === "rect-move") {
        nextRect = {
          x: clamp(o.x + dx, 0, 1 - o.width),
          y: clamp(o.y + dy, 0, 1 - o.height),
          width: o.width,
          height: o.height,
        };
      } else if (drag.kind === "rect-se") {
        nextRect = {
          x: o.x,
          y: o.y,
          width: clamp(o.width + dx, minSize, 1 - o.x),
          height: clamp(o.height + dy, minSize, 1 - o.y),
        };
      } else if (drag.kind === "rect-nw") {
        const right = o.x + o.width;
        const bottom = o.y + o.height;
        const nx = clamp(o.x + dx, 0, right - minSize);
        const ny = clamp(o.y + dy, 0, bottom - minSize);
        nextRect = { x: nx, y: ny, width: right - nx, height: bottom - ny };
      } else if (drag.kind === "rect-ne") {
        const bottom = o.y + o.height;
        const ny = clamp(o.y + dy, 0, bottom - minSize);
        nextRect = {
          x: o.x,
          y: ny,
          width: clamp(o.width + dx, minSize, 1 - o.x),
          height: bottom - ny,
        };
      } else if (drag.kind === "rect-sw") {
        const right = o.x + o.width;
        const nx = clamp(o.x + dx, 0, right - minSize);
        nextRect = {
          x: nx,
          y: o.y,
          width: right - nx,
          height: clamp(o.height + dy, minSize, 1 - o.y),
        };
      }

      commitDoc(
        (prev) =>
          updateVideoEffect(prev, drag.effectId, (eff) =>
            eff.kind === "redact" || eff.kind === "spotlight" ? { ...eff, rect: nextRect } : eff,
          ),
        drag.coalesceKey,
      );
    },
    [commitDoc, getCanvasStagePoint, telemetry],
  );

  const handleStagePointerUp = useCallback((e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (stageDragRef.current && stageDragRef.current.pointerId === e.pointerId) {
      stageDragRef.current = null;
    }
  }, []);

  // Imperative handle for App.tsx & CommandPalette
  useImperativeHandle(
    externalCommandRef,
    () => ({
      togglePlay,
      setTrimStartAtPlayhead: () => {
        const mapping = timelineMsToSourceTime(docRef.current, playheadRef.current);
        if (!mapping) return;
        commitDoc((prev) =>
          trimVideoClip(prev, mapping.clip.id, {
            startMs: mapping.sourceTimeMs,
            endMs: mapping.clip.sourceEndMs,
          }),
        );
      },
      setTrimEndAtPlayhead: () => {
        const mapping = timelineMsToSourceTime(docRef.current, playheadRef.current);
        if (!mapping) return;
        commitDoc((prev) =>
          trimVideoClip(prev, mapping.clip.id, {
            startMs: mapping.clip.sourceStartMs,
            endMs: mapping.sourceTimeMs,
          }),
        );
      },
      toggleCutAnchor: splitAtPlayhead,
      splitClipAtPlayhead: splitAtPlayhead,
      addEffectAtPlayhead,
      applyEffectPreset: (preset) => {
        commitDoc((prev) => applyVideoEffectPreset(prev, preset, telemetry));
      },
      toggleMute: () => {
        commitDoc((prev) => setVideoMuted(prev, !prev.audio.mute));
      },
      extractFrame,
      exportWithPreset: runExport,
      copyVideoPath,
      revealInFinder,
      retakeLast,
      openQuickLook,
    }),
    [
      addEffectAtPlayhead,
      commitDoc,
      copyVideoPath,
      extractFrame,
      openQuickLook,
      retakeLast,
      revealInFinder,
      runExport,
      splitAtPlayhead,
      telemetry,
      togglePlay,
    ],
  );

  // Studio keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isEditableElement(e.target) || hasOpenMenuOrDialog()) return;
      const meta = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();

      if (meta && key === "z") {
        e.preventDefault();
        setHistory((prev) => (e.shiftKey ? redoHistory(prev) : undoHistory(prev)));
        return;
      }
      if (meta && key === "c") {
        e.preventDefault();
        void runExport(undefined, "copy");
        return;
      }
      if (meta && key === "s") {
        e.preventDefault();
        void runExport(undefined, "save");
        return;
      }
      if (meta || e.altKey) return;

      if (e.code === "Space") {
        e.preventDefault();
        togglePlay();
      } else if (key === "b") {
        e.preventDefault();
        splitAtPlayhead();
      } else if (key === "z" && !e.shiftKey) {
        e.preventDefault();
        addEffectAtPlayhead("zoom");
      } else if (key === "r") {
        e.preventDefault();
        addEffectAtPlayhead("redact");
      } else if (key === "s") {
        e.preventDefault();
        addEffectAtPlayhead("spotlight");
      } else if (key === "a") {
        e.preventDefault();
        addEffectAtPlayhead("callout");
      } else if (key === "n") {
        e.preventDefault();
        setSnapEnabled((prev) => !prev);
      } else if (key === "m") {
        e.preventDefault();
        commitDoc((prev) => setVideoMuted(prev, !prev.audio.mute));
      } else if (key === "f") {
        e.preventDefault();
        void extractFrame("studio");
      } else if (e.key === ",") {
        e.preventDefault();
        stepFrame(-1);
      } else if (e.key === ".") {
        e.preventDefault();
        stepFrame(1);
      } else if (e.key === "Backspace" || e.key === "Delete") {
        if (selection.kind !== "global") {
          e.preventDefault();
          deleteSelection();
        }
      } else if (e.key === "Escape" && (selection.kind !== "global" || effectsPanelOpen)) {
        e.preventDefault();
        setSelection({ kind: "global" });
        setEffectsPanelOpen(false);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    addEffectAtPlayhead,
    commitDoc,
    deleteSelection,
    effectsPanelOpen,
    extractFrame,
    runExport,
    selection.kind,
    splitAtPlayhead,
    stepFrame,
    togglePlay,
  ]);

  const handleDragDeliveryStart = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      if (needsExportSync) {
        void runExport(undefined, "copy");
        return;
      }
      const variant: StudioMediaDragVariant | undefined = activeExportMatchesDoc
        ? "exported"
        : undefined;
      window.desktop?.studio.startDrag(item.id, variant);
    },
    [activeExportMatchesDoc, item.id, needsExportSync, runExport],
  );

  // Option A: Unified 44px top header portals (isomorphic with Image Studio)
  const undoControls = (
    <div className="flex items-center gap-0.5">
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost"
              className="size-7"
              disabled={!canUndoHistory(history)}
              aria-label="撤销"
              onClick={() => setHistory((prev) => undoHistory(prev))}
            >
              <Undo2Icon className="size-3.5" />
            </Button>
          }
        />
        <TooltipContent>撤销 ({formatKey("CommandOrControl+Z")})</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost"
              className="size-7"
              disabled={!canRedoHistory(history)}
              aria-label="重做"
              onClick={() => setHistory((prev) => redoHistory(prev))}
            >
              <Redo2Icon className="size-3.5" />
            </Button>
          }
        />
        <TooltipContent>重做 ({formatKey("Shift+CommandOrControl+Z")})</TooltipContent>
      </Tooltip>
    </div>
  );

  const centerControls = (
    <VideoHeaderCenterControls
      doc={doc}
      telemetry={telemetry}
      isGif={isGif}
      hasAudio={hasAudio}
      onApplyPreset={(preset) => {
        commitDoc((prev) => applyVideoEffectPreset(prev, preset, telemetry));
      }}
      onChangeBackdrop={(preset: FramePresetId) => {
        commitDoc((prev) =>
          setVideoGlobalEffects(prev, {
            backdrop: FRAME_PRESETS[preset],
          }),
        );
      }}
      onChangeAspectRatio={(aspectRatio: VideoAspectRatio) => {
        commitDoc((prev) => setVideoGlobalEffects(prev, { aspectRatio }));
      }}
      onUpdateCursor={(
        patch: Partial<{
          readonly mode: VideoCursorMode;
          readonly scale: number;
          readonly smoothing: VideoCursorSmoothing;
          readonly clickRipple: VideoClickRippleStyle;
          readonly autoHideIdleMs: number;
        }>,
      ) => {
        commitDoc((prev) => setVideoGlobalEffects(prev, { cursor: patch }));
      }}
      onUpdateKeystrokes={(patch) => {
        commitDoc((prev) => {
          const current = prev.globalEffects.keystrokes ?? {
            enabled: false,
            scope: "shortcuts-only" as const,
            position: "bottom-center" as const,
          };
          return setVideoGlobalEffects(prev, {
            keystrokes: {
              ...current,
              ...patch,
            },
          });
        });
      }}
      onRegenerateAutoZoom={() => {
        commitDoc((prev) => applyVideoEffectPreset(prev, "demo-pro", telemetry));
        toast.success("已按录制点击轨迹重算缩放镜头");
      }}
      onToggleGlobalMute={() => {
        commitDoc((prev) => setVideoMuted(prev, !prev.audio.mute));
      }}
      extractingFrame={extractingFrame}
      onExtractFrameAction={(action) => void extractFrame(action)}
    />
  );

  const rightControls = (
    <VideoHeaderRightControls
      item={item}
      doc={doc}
      prEstimate={prEstimate}
      originalEstimate={originalEstimate}
      gifEstimate={gifEstimate}
      needsExportSync={needsExportSync}
      exportJob={exportJob}
      copiedFlash={copiedFlash}
      extractingFrame={extractingFrame}
      retaking={retaking}
      onChangeExportPreset={(preset) => {
        commitDoc((prev) => setVideoExportPreset(prev, preset));
      }}
      onExport={(mode) => void runExport(undefined, mode)}
      onCancelExport={cancelExport}
      onDragDeliveryStart={handleDragDeliveryStart}
      onExtractFrame={() => void extractFrame("studio")}
      onRevealInFinder={() => void revealInFinder()}
      onRetake={() => void retakeLast()}
      onResetAll={() => {
        commitDoc((prev) => resetVideoProjectEdits(prev));
        setSelection({ kind: "global" });
        setPlayheadMs(0);
        toast.info("已重置为纯净原画");
      }}
    />
  );

  const undoPortal = headerSlots?.undoSlot
    ? createPortal(undoControls, headerSlots.undoSlot)
    : null;
  const centerPortal = headerSlots?.centerSlot
    ? createPortal(centerControls, headerSlots.centerSlot)
    : null;
  const rightPortal = headerSlots?.rightSlot
    ? createPortal(rightControls, headerSlots.rightSlot)
    : null;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {undoPortal}
      {centerPortal}
      {rightPortal}

      {/* Fallback single inline bar if VideoStudioWorkspace is mounted without App.tsx headerSlots */}
      {!headerSlots ? (
        <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b bg-card px-2.5">
          <div className="flex shrink-0 items-center gap-1">{undoControls}</div>
          <div className="flex min-w-0 flex-1 items-center justify-center overflow-hidden">
            {centerControls}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">{rightControls}</div>
        </div>
      ) : null}

      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        {/* Hidden native hardware video decoder driving the live 60fps Canvas stage */}
        {!isGif ? (
          <video
            ref={videoRef}
            src={mediaSrc}
            playsInline
            preload="auto"
            className="hidden"
            onLoadedData={() => {
              setVideoPlayable(true);
              setVideoReadyTick((t) => t + 1);
              const mapping = timelineMsToSourceTime(docRef.current, playheadRef.current);
              if (videoRef.current && mapping) {
                videoRef.current.currentTime = mapping.sourceTimeMs / 1000;
              }
            }}
            onSeeked={() => setVideoReadyTick((t) => t + 1)}
            onError={() => setVideoPlayable(false)}
          />
        ) : null}

        {/* Unobstructed Canvas Stage + Clean Content-Only Multi-Track Timeline */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {/* Stage Canvas Container */}
          <main
            className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4"
            style={{
              backgroundImage: "radial-gradient(var(--dot-grid) 1px, transparent 1px)",
              backgroundSize: "16px 16px",
            }}
            onClick={(e) => {
              if (e.target === e.currentTarget) {
                setSelection({ kind: "global" });
              }
            }}
          >
            {isGif ? (
              <img
                src={mediaSrc}
                alt={item.windowTitle ?? "录屏动图"}
                className="max-h-full max-w-full rounded-lg border border-border/60 object-contain shadow-[var(--shadow-overlay)]"
              />
            ) : (
              <canvas
                ref={canvasRef}
                onPointerDown={handleStagePointerDown}
                onPointerMove={handleStagePointerMove}
                onPointerUp={handleStagePointerUp}
                onPointerCancel={handleStagePointerUp}
                className={cn(
                  "max-h-full max-w-full rounded-lg border border-border/50 object-contain shadow-[var(--shadow-overlay)]",
                  selectedEffect?.kind === "zoom"
                    ? "cursor-crosshair"
                    : selectedEffect?.kind === "redact" ||
                        selectedEffect?.kind === "spotlight" ||
                        selectedEffect?.kind === "callout"
                      ? "cursor-move"
                      : "cursor-pointer",
                )}
              />
            )}
          </main>

          {/* Streamlined Multi-Track Timeline */}
          <VideoTimelineV2
            doc={doc}
            telemetry={telemetry}
            timelinePreview={timelinePreview}
            playheadMs={playheadMs}
            isPlaying={isPlaying}
            selection={selection}
            snapEnabled={snapEnabled}
            effectsPanelOpen={
              !isGif &&
              (effectsPanelOpen || selection.kind === "clip" || selection.kind === "effect")
            }
            onToggleEffectsPanel={
              !isGif
                ? () => {
                    const currentlyOpen =
                      effectsPanelOpen || selection.kind === "clip" || selection.kind === "effect";
                    if (currentlyOpen) {
                      setEffectsPanelOpen(false);
                      setSelection({ kind: "global" });
                    } else {
                      setEffectsPanelOpen(true);
                    }
                  }
                : undefined
            }
            onSelect={setSelection}
            onSeek={(ms) => {
              setIsPlaying(false);
              seekToTimelineMs(ms);
            }}
            onTogglePlay={togglePlay}
            onSplitAtPlayhead={splitAtPlayhead}
            onAddEffect={(kind) => addEffectAtPlayhead(kind)}
            onDeleteSelection={deleteSelection}
            onToggleSnap={() => setSnapEnabled((prev) => !prev)}
            onTrimClip={(clipId, startMs, endMs, coalesceKey) => {
              commitDoc((prev) => trimVideoClip(prev, clipId, { startMs, endMs }), coalesceKey);
            }}
            onUpdateEffectRange={(effectId, sourceStartMs, sourceEndMs, coalesceKey) => {
              commitDoc(
                (prev) =>
                  updateVideoEffect(prev, effectId, (eff) => ({
                    ...eff,
                    sourceStartMs,
                    sourceEndMs,
                  })),
                coalesceKey,
              );
            }}
          />
        </div>

        {/* Structured Right Effects Panel (Effects Entry Library + Layer Stack + Selected Parameters) */}
        <VideoInspectorPanel
          doc={doc}
          selection={selection}
          isOpen={!isGif && effectsPanelOpen}
          playheadMs={playheadMs}
          hasAudio={hasAudio}
          calloutToolKind={calloutToolKind}
          onClose={() => {
            setSelection({ kind: "global" });
            setEffectsPanelOpen(false);
          }}
          onAddEffect={(kind) => addEffectAtPlayhead(kind)}
          onSelectEffectLayer={(effect) => {
            setSelection({ kind: "effect", effectId: effect.id });
            const tlStart = sourceTimeToTimelineMs(doc, effect.sourceStartMs, effect.clipId);
            const tlEnd = sourceTimeToTimelineMs(doc, effect.sourceEndMs, effect.clipId);
            if (
              tlStart !== null &&
              tlEnd !== null &&
              (playheadMs < tlStart || playheadMs > tlEnd)
            ) {
              setIsPlaying(false);
              seekToTimelineMs(tlStart);
            }
          }}
          onJumpToEffectStart={(effect) => {
            const tlStart = sourceTimeToTimelineMs(doc, effect.sourceStartMs, effect.clipId);
            if (tlStart !== null) {
              setIsPlaying(false);
              seekToTimelineMs(tlStart);
            }
          }}
          onSplitAtPlayhead={splitAtPlayhead}
          onAddCalloutKind={(kind) => {
            setCalloutToolKind(kind);
            addEffectAtPlayhead("callout", kind);
          }}
          onUpdateClip={(clipId, patch) => {
            commitDoc((prev) => {
              let next = prev;
              if (patch.speed !== undefined) next = setVideoClipSpeed(next, clipId, patch.speed);
              if (patch.mute !== undefined) next = setVideoClipMute(next, clipId, patch.mute);
              if (patch.transitionIn !== undefined) {
                next = setVideoClipTransitionIn(next, clipId, patch.transitionIn);
              }
              return next;
            });
          }}
          onDeleteClip={(clipId) => {
            commitDoc((prev) => deleteVideoClip(prev, clipId));
            setSelection({ kind: "global" });
          }}
          onUpdateEffect={(effectId, updater, historyOptions) => {
            commitDoc((prev) => updateVideoEffect(prev, effectId, updater), historyOptions);
          }}
          onDeleteEffect={(effectId) => {
            commitDoc((prev) => removeVideoEffect(prev, effectId));
            setSelection({ kind: "global" });
          }}
        />
      </div>
    </div>
  );
}
