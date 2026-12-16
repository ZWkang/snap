import {
  RECORDING_LIMITS,
  addCutSegment,
  canRedoHistory,
  canUndoHistory,
  computeEffectiveDurationMs,
  computeKeptSegments,
  createHistoryStack,
  estimateVideoExportBytes,
  hasVideoEdits,
  isGifAsset,
  pushHistoryState,
  redoHistory,
  removeCutSegment,
  setVideoExportPreset,
  setVideoMuted,
  setVideoTrim,
  undoHistory,
  type HistoryStack,
  type VideoExportPreset,
  type VideoProjectDocument,
} from "@snap/core";
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Kbd,
  Progress,
  Separator,
  Spinner,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  cn,
  toast,
} from "@snap/design";
import {
  AlertTriangleIcon,
  CameraIcon,
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  DownloadIcon,
  EyeIcon,
  FilmIcon,
  FolderOpenIcon,
  GripVerticalIcon,
  ImageIcon,
  Link2Icon,
  PauseIcon,
  PencilIcon,
  PinIcon,
  PlayIcon,
  Redo2Icon,
  RotateCcwIcon,
  ScissorsIcon,
  ShieldCheckIcon,
  SkipBackIcon,
  SkipForwardIcon,
  Undo2Icon,
  Volume2Icon,
  VolumeXIcon,
  XIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import type {
  CaptureItemSummary,
  StudioMediaDragVariant,
  VideoTimelinePreview,
} from "../../../shared/ipc";
import { formatByteSizeCompact, formatDurationPrecise } from "../lib/format-media";

export interface VideoStudioHandle {
  readonly togglePlay: () => void;
  readonly setTrimStartAtPlayhead: () => void;
  readonly setTrimEndAtPlayhead: () => void;
  readonly toggleCutAnchor: () => void;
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
  readonly onDocumentSaved?: (item: CaptureItemSummary) => void;
  readonly onOpenExtractedItem?: (item: CaptureItemSummary) => void;
  readonly onOpenCommandPalette: () => void;
  readonly externalCommandRef?: RefObject<VideoStudioHandle | null>;
  readonly onStateMetaChange?: (meta: VideoStudioStateMeta) => void;
  readonly headerSlots?: {
    readonly undoSlot: HTMLDivElement | null;
    readonly centerSlot: HTMLDivElement | null;
    readonly rightSlot: HTMLDivElement | null;
  };
}

type TimelineDragKind = "playhead" | "trim-start" | "trim-end";

interface ExportJobState {
  readonly jobId: string;
  readonly preset: VideoExportPreset;
  readonly progress: number;
  readonly stage?: string;
}

interface ExportedArtifactState {
  readonly outputPath: string;
  readonly byteSize: number;
  readonly preset: VideoExportPreset;
  readonly docSignature: string;
}

const AUTOSAVE_DEBOUNCE_MS = 500;

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || target.isContentEditable;
}

function isInsideMenuOrDialog(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('[role="menu"], [role="dialog"]'));
}

function hasOpenMenuOrDialog(): boolean {
  if (typeof document === "undefined") return false;
  const nodes = document.querySelectorAll('[role="menu"], [role="dialog"]');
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
  const high = probe.canPlayType('video/mp4; codecs="avc1.640028"');
  const main = probe.canPlayType('video/mp4; codecs="avc1.4D401E"');
  const base = probe.canPlayType("video/mp4");
  return Boolean(high || main || base);
}

function createClientJobId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `export-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `export-${Date.now().toString(36)}`;
}

function buildDocSignature(doc: VideoProjectDocument): string {
  const cuts = doc.cutSegments.map((seg) => `${seg.startMs}-${seg.endMs}`).join(",");
  return `${doc.trim.startMs}:${doc.trim.endMs}|${cuts}|${doc.audio.mute ? 1 : 0}|${doc.exportPreset}`;
}

function formatMediaSlug(item: CaptureItemSummary): string {
  const rawSlug = (item.appName ?? "recording")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 18);
  return rawSlug || "recording";
}

function formatOriginalFileName(item: CaptureItemSummary): string {
  const slug = formatMediaSlug(item);
  return isGifAsset(item) ? `snap-${slug}.gif` : `snap-${slug}.mp4`;
}

function formatDestinationFileName(item: CaptureItemSummary, preset: VideoExportPreset): string {
  const slug = formatMediaSlug(item);
  if (preset === "gif-compact") return `snap-${slug}.gif`;
  if (preset === "mp4-pr-10mb") return `snap-${slug}-pr.mp4`;
  return `snap-${slug}.mp4`;
}

function formatExportCtaLabel(preset: VideoExportPreset): string {
  if (preset === "mp4-pr-10mb") return "导出并复制 PR 压缩文件";
  if (preset === "gif-compact") return "导出并复制动图 GIF";
  return "导出并复制原画 MP4";
}

function buildRulerTicks(durationMs: number): readonly number[] {
  if (durationMs <= 0) return [0];
  const steps = 6;
  const ticks: number[] = [];
  for (let i = 0; i <= steps; i += 1) {
    ticks.push(Math.round((durationMs * i) / steps));
  }
  return ticks;
}

export function VideoStudioWorkspace({
  item,
  initialDocument,
  onDocumentSaved,
  onOpenExtractedItem,
  onOpenCommandPalette,
  externalCommandRef,
  onStateMetaChange,
  headerSlots,
}: VideoStudioWorkspaceProps) {
  const isGif = isGifAsset(item);
  const mediaSrc = item.mediaUrl ?? item.imageUrl;
  const posterSrc = item.posterUrl ?? item.imageUrl;

  const [history, setHistory] = useState<HistoryStack<VideoProjectDocument>>(() =>
    createHistoryStack(initialDocument),
  );
  const doc = history.present;
  const docRef = useRef(doc);
  docRef.current = doc;

  const durationMs = Math.max(0, doc.source.durationMs || item.durationMs || 0);
  const fps = Math.max(1, Math.round(doc.source.fps || item.fps || 30));
  const frameStepMs = Math.max(1, Math.round(1000 / fps));

  const [playheadMs, setPlayheadMs] = useState<number>(() => initialDocument.trim.startMs);
  const playheadRef = useRef(playheadMs);
  playheadRef.current = playheadMs;

  const [isPlaying, setIsPlaying] = useState(false);
  const [cutAnchorMs, setCutAnchorMs] = useState<number | null>(null);
  const [videoPlayable, setVideoPlayable] = useState<boolean>(() => !isGif && checkH264Support());
  const [saving, setSaving] = useState(false);
  const [extractingFrame, setExtractingFrame] = useState(false);
  const [retaking, setRetaking] = useState(false);
  const [exportJob, setExportJob] = useState<ExportJobState | null>(null);
  const [copiedFlash, setCopiedFlash] = useState(false);
  const [lastExported, setLastExported] = useState<ExportedArtifactState | null>(null);
  const [timelinePreview, setTimelinePreview] = useState<VideoTimelinePreview | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [activeDragKind, setActiveDragKind] = useState<TimelineDragKind | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const filmTrackRef = useRef<HTMLDivElement | null>(null);
  const activeDragRef = useRef<{
    readonly kind: TimelineDragKind;
    readonly pointerId: number;
    readonly surface: HTMLElement;
  } | null>(null);
  const [saveTick, setSaveTick] = useState(0);
  const saveTimerRef = useRef<number | null>(null);
  const copyFlashTimerRef = useRef<number | null>(null);
  const lastSavedTickRef = useRef(0);
  const saveSeqRef = useRef(0);
  const historyRef = useRef(history);
  historyRef.current = history;
  const pendingSaveRef = useRef<{
    readonly itemId: string;
    readonly doc: VideoProjectDocument;
    readonly tick: number;
  } | null>(null);
  const activeExportJobIdRef = useRef<string | null>(null);

  const keptSegments = useMemo(() => computeKeptSegments(doc), [doc]);
  const effectiveDurationMs = useMemo(() => computeEffectiveDurationMs(doc), [doc]);
  const edited = useMemo(() => hasVideoEdits(doc), [doc]);
  const docSignature = useMemo(() => buildDocSignature(doc), [doc]);
  const gifTooLong = effectiveDurationMs > RECORDING_LIMITS.gifHardDurationMs;
  const hasAnyAudioTrack = Boolean(
    timelinePreview?.hasAudio ||
    doc.source.hasSystemAudio ||
    doc.source.hasMicAudio ||
    item.hasSystemAudio ||
    item.hasMicAudio,
  );

  const prEstimate = useMemo(() => estimateVideoExportBytes(doc, "mp4-pr-10mb"), [doc]);
  const originalEstimate = useMemo(() => estimateVideoExportBytes(doc, "mp4-original"), [doc]);
  const gifEstimate = useMemo(() => estimateVideoExportBytes(doc, "gif-compact"), [doc]);
  const activeEstimate =
    doc.exportPreset === "mp4-pr-10mb"
      ? prEstimate
      : doc.exportPreset === "gif-compact"
        ? gifEstimate
        : originalEstimate;

  const exportMatchesCurrent = Boolean(lastExported && lastExported.docSignature === docSignature);
  const rulerTicks = useMemo(() => buildRulerTicks(durationMs), [durationMs]);
  const currentFrameNumber = Math.max(0, Math.round((playheadMs / 1000) * fps));

  // Load real filmstrip JPEG thumbnails & audio waveform PCM peaks via SnapHelper
  useEffect(() => {
    const desktop = window.desktop;
    if (!desktop || isGif) {
      setTimelinePreview(null);
      setLoadingPreview(false);
      return;
    }

    let cancelled = false;
    setLoadingPreview(true);
    void desktop.studio
      .getVideoTimelinePreview(item.id)
      .then((res) => {
        if (cancelled) return;
        if (res.ok) {
          setTimelinePreview(res);
        }
      })
      .catch(() => {
        // Non-critical visual enhancement; timeline stays fully functional
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingPreview(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [isGif, item.id]);

  // Notify parent App of video metadata for CommandPalette & floating review header
  useEffect(() => {
    onStateMetaChange?.({
      isMuted: doc.audio.mute,
      hasAudio: hasAnyAudioTrack,
      exportPreset: doc.exportPreset,
      effectiveDurationMs,
      gifDisabled: gifTooLong,
      hasCutAnchor: cutAnchorMs !== null,
    });
  }, [
    cutAnchorMs,
    doc.audio.mute,
    doc.exportPreset,
    effectiveDurationMs,
    gifTooLong,
    hasAnyAudioTrack,
    onStateMetaChange,
  ]);

  // Keep <video> muted attribute in sync with project audio state
  useEffect(() => {
    const video = videoRef.current;
    if (video) {
      video.muted = doc.audio.mute;
    }
  }, [doc.audio.mute]);

  const flushVideoSave = useCallback(
    (payload: {
      readonly itemId: string;
      readonly doc: VideoProjectDocument;
      readonly tick: number;
    }) => {
      const desktop = window.desktop;
      if (!desktop || payload.tick <= lastSavedTickRef.current) return;
      const seq = ++saveSeqRef.current;
      pendingSaveRef.current = null;
      setSaving(true);
      void desktop.studio
        .saveVideoDocument(payload.itemId, payload.doc)
        .then((res) => {
          if (res.ok) {
            lastSavedTickRef.current = Math.max(lastSavedTickRef.current, payload.tick);
            if (res.item) {
              onDocumentSaved?.(res.item);
            }
          } else {
            toast.error("视频工程自动保存失败");
          }
        })
        .catch(() => {
          toast.error("视频工程自动保存失败");
        })
        .finally(() => {
          if (saveSeqRef.current === seq) {
            setSaving(false);
          }
        });
    },
    [onDocumentSaved],
  );

  // Flush dirty video project edits on unmount or window close
  useEffect(() => {
    const flushNow = () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      const pending = pendingSaveRef.current;
      if (pending) {
        flushVideoSave(pending);
      }
    };
    window.addEventListener("beforeunload", flushNow);
    return () => {
      window.removeEventListener("beforeunload", flushNow);
      flushNow();
    };
  }, [flushVideoSave]);

  // Debounced non-destructive auto-save driven strictly by user edit tick (StrictMode-safe, AP-06)
  useEffect(() => {
    if (saveTick <= 0 || saveTick <= lastSavedTickRef.current || !window.desktop) {
      return;
    }

    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
    }

    const payload = { itemId: item.id, doc, tick: saveTick };
    pendingSaveRef.current = payload;

    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      flushVideoSave(payload);
    }, AUTOSAVE_DEBOUNCE_MS);

    return () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, [doc, flushVideoSave, item.id, saveTick]);

  // Subscribe to export progress events from main process
  useEffect(() => {
    const desktop = window.desktop;
    if (!desktop) return;

    const unsub = desktop.studio.onExportProgress((event) => {
      if (event.itemId !== item.id) return;
      if (activeExportJobIdRef.current && event.jobId !== activeExportJobIdRef.current) {
        return;
      }
      if (event.status === "running") {
        activeExportJobIdRef.current = event.jobId;
        setExportJob({
          jobId: event.jobId,
          preset: event.preset,
          progress: Math.min(1, Math.max(0, event.progress)),
          stage: event.stage,
        });
      } else {
        activeExportJobIdRef.current = null;
        setExportJob(null);
      }
    });

    return () => {
      unsub();
      if (copyFlashTimerRef.current !== null) {
        window.clearTimeout(copyFlashTimerRef.current);
        copyFlashTimerRef.current = null;
      }
    };
  }, [item.id]);

  // Cleanup video element on unmount to release hardware decoder promptly
  useEffect(() => {
    const videoEl = videoRef.current;
    return () => {
      if (videoEl) {
        videoEl.pause();
        videoEl.removeAttribute("src");
        videoEl.load();
      }
    };
  }, []);

  const commitDoc = useCallback(
    (updater: (prev: VideoProjectDocument) => VideoProjectDocument, coalesceKey?: string) => {
      const next = updater(historyRef.current.present);
      if (next === historyRef.current.present) return;
      setHistory((prev) =>
        pushHistoryState(prev, updater(prev.present), coalesceKey ? { coalesceKey } : undefined),
      );
      setSaveTick((n) => n + 1);
    },
    [],
  );

  const seekToMs = useCallback(
    (targetMs: number) => {
      const clamped = Math.min(Math.max(Math.round(targetMs), 0), durationMs);
      playheadRef.current = clamped;
      setPlayheadMs(clamped);
      const video = videoRef.current;
      if (video && !isGif && videoPlayable && Number.isFinite(clamped)) {
        try {
          video.currentTime = clamped / 1000;
        } catch {
          // Ignore seek errors before metadata is loaded
        }
      }
    },
    [durationMs, isGif, videoPlayable],
  );

  // Playback rAF loop that respects trim bounds and skips privacy cut segments
  useEffect(() => {
    if (!isPlaying || isGif || !videoPlayable) return;
    const video = videoRef.current;
    if (!video) return;

    let rafId = 0;
    const tick = () => {
      const currentDoc = docRef.current;
      const segments = computeKeptSegments(currentDoc);
      if (segments.length === 0) {
        video.pause();
        setIsPlaying(false);
        return;
      }

      const currentMs = Math.round(video.currentTime * 1000);
      const firstSeg = segments[0];
      const lastSeg = segments[segments.length - 1];
      if (!firstSeg || !lastSeg) {
        video.pause();
        setIsPlaying(false);
        return;
      }

      if (currentMs < firstSeg.startMs) {
        video.currentTime = firstSeg.startMs / 1000;
        playheadRef.current = firstSeg.startMs;
        setPlayheadMs(firstSeg.startMs);
      } else if (currentMs >= lastSeg.endMs) {
        video.pause();
        video.currentTime = lastSeg.endMs / 1000;
        playheadRef.current = lastSeg.endMs;
        setPlayheadMs(lastSeg.endMs);
        setIsPlaying(false);
        return;
      } else {
        const insideCut = currentDoc.cutSegments.find(
          (seg) => currentMs >= seg.startMs && currentMs < seg.endMs - 15,
        );
        if (insideCut) {
          const skipTarget = Math.min(insideCut.endMs, lastSeg.endMs);
          if (skipTarget >= lastSeg.endMs) {
            video.pause();
            video.currentTime = lastSeg.endMs / 1000;
            playheadRef.current = lastSeg.endMs;
            setPlayheadMs(lastSeg.endMs);
            setIsPlaying(false);
            return;
          }
          video.currentTime = skipTarget / 1000;
          playheadRef.current = skipTarget;
          setPlayheadMs(skipTarget);
        } else {
          playheadRef.current = currentMs;
          setPlayheadMs(currentMs);
        }
      }

      if (!video.paused && !video.ended) {
        rafId = window.requestAnimationFrame(tick);
      } else {
        setIsPlaying(false);
      }
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [isGif, isPlaying, videoPlayable]);

  const handleTogglePlay = useCallback(() => {
    if (isGif) {
      setIsPlaying((prev) => !prev);
      return;
    }
    const video = videoRef.current;
    if (!video || !videoPlayable) return;

    if (isPlaying) {
      video.pause();
      setIsPlaying(false);
      return;
    }

    const segments = computeKeptSegments(docRef.current);
    const firstSeg = segments[0];
    const lastSeg = segments[segments.length - 1];
    if (!firstSeg || !lastSeg) {
      toast.error("有效片段为空，请调整裁剪范围");
      return;
    }

    const cur = playheadRef.current;
    if (cur < firstSeg.startMs || cur >= lastSeg.endMs - frameStepMs) {
      seekToMs(firstSeg.startMs);
    } else {
      const insideCut = docRef.current.cutSegments.find(
        (seg) => cur >= seg.startMs && cur < seg.endMs,
      );
      if (insideCut) {
        seekToMs(Math.min(insideCut.endMs, lastSeg.endMs));
      }
    }

    video.muted = docRef.current.audio.mute;
    void video
      .play()
      .then(() => setIsPlaying(true))
      .catch(() => {
        setIsPlaying(false);
        setVideoPlayable(false);
      });
  }, [frameStepMs, isGif, isPlaying, seekToMs, videoPlayable]);

  const handleStepFrame = useCallback(
    (delta: -1 | 1) => {
      if (isPlaying && videoRef.current) {
        videoRef.current.pause();
        setIsPlaying(false);
      }
      seekToMs(playheadRef.current + delta * frameStepMs);
    },
    [frameStepMs, isPlaying, seekToMs],
  );

  const handleUndo = useCallback(() => {
    if (!canUndoHistory(historyRef.current)) return;
    setHistory((prev) => undoHistory(prev));
    setSaveTick((n) => n + 1);
  }, []);

  const handleRedo = useCallback(() => {
    if (!canRedoHistory(historyRef.current)) return;
    setHistory((prev) => redoHistory(prev));
    setSaveTick((n) => n + 1);
  }, []);

  const handleSetTrimStartAtPlayhead = useCallback(() => {
    const pos = playheadRef.current;
    commitDoc((prev) => setVideoTrim(prev, { startMs: pos, endMs: prev.trim.endMs }));
  }, [commitDoc]);

  const handleSetTrimEndAtPlayhead = useCallback(() => {
    const pos = playheadRef.current;
    commitDoc((prev) => setVideoTrim(prev, { startMs: prev.trim.startMs, endMs: pos }));
  }, [commitDoc]);

  const handleToggleCutAnchor = useCallback(() => {
    const currentPos = playheadRef.current;
    if (cutAnchorMs === null) {
      setCutAnchorMs(currentPos);
      toast("已设隐私删减起点，移动播放头后再次点击完成删减");
      return;
    }

    const startMs = Math.min(cutAnchorMs, currentPos);
    const endMs = Math.max(cutAnchorMs, currentPos);
    setCutAnchorMs(null);
    if (endMs - startMs < 100) {
      toast.error("删减区间过短（需 ≥ 0.1s）");
      return;
    }
    commitDoc((prev) => addCutSegment(prev, { startMs, endMs }));
    toast.success(
      `已标记中段隐私删减 ${formatDurationPrecise(startMs)} – ${formatDurationPrecise(endMs)}`,
    );
  }, [commitDoc, cutAnchorMs]);

  const handleRemoveCutSegment = useCallback(
    (index: number) => {
      commitDoc((prev) => removeCutSegment(prev, index));
    },
    [commitDoc],
  );

  const handleResetEdits = useCallback(() => {
    setCutAnchorMs(null);
    commitDoc((prev) => {
      let next = setVideoTrim(prev, { startMs: 0, endMs: prev.source.durationMs });
      for (let i = next.cutSegments.length - 1; i >= 0; i--) {
        next = removeCutSegment(next, i);
      }
      return setVideoMuted(next, false);
    });
    toast("已还原裁剪、删减与音轨设置");
  }, [commitDoc]);

  const handleToggleMute = useCallback(() => {
    if (!hasAnyAudioTrack) return;
    commitDoc((prev) => setVideoMuted(prev, !prev.audio.mute));
  }, [commitDoc, hasAnyAudioTrack]);

  const handleSelectExportPreset = useCallback(
    (preset: VideoExportPreset) => {
      if (preset === "gif-compact" && gifTooLong) {
        toast.error("GIF 导出上限 30s，请先在时间轴裁短至 30s 以内");
        return;
      }
      commitDoc((prev) => setVideoExportPreset(prev, preset));
    },
    [commitDoc, gifTooLong],
  );

  const handleExtractFrame = useCallback(
    async (action: "studio" | "pin" | "copy") => {
      const desktop = window.desktop;
      if (!desktop) {
        toast.error("请在 Electron 桌面端中执行抽帧");
        return;
      }
      if (extractingFrame) return;
      setExtractingFrame(true);
      try {
        const res = await desktop.studio.extractVideoFrame(item.id, playheadRef.current, {
          action,
        });
        if (!res.ok) {
          toast.error(res.error ?? "抽帧失败");
          return;
        }
        if (action === "studio" && res.item) {
          toast.success("已抽帧为静态截图并进入标注工作台");
          onOpenExtractedItem?.(res.item);
        } else if (action === "pin") {
          toast.success("已将当前帧钉为置顶悬浮贴图");
        } else {
          toast.success("已复制当前帧 PNG 至剪贴板");
        }
      } finally {
        setExtractingFrame(false);
      }
    },
    [extractingFrame, item.id, onOpenExtractedItem],
  );

  const handleExportVideo = useCallback(
    async (presetOverride: VideoExportPreset | undefined, mode: "save" | "copy") => {
      const desktop = window.desktop;
      if (!desktop) {
        toast.error("请在 Electron 桌面端中导出视频");
        return;
      }
      if (exportJob) return;

      const currentDoc = docRef.current;
      const preset = presetOverride ?? currentDoc.exportPreset;
      const netMs = computeEffectiveDurationMs(currentDoc);
      if (netMs <= 0) {
        toast.error("有效片段为空，请调整裁剪区间");
        return;
      }
      if (preset === "gif-compact" && netMs > RECORDING_LIMITS.gifHardDurationMs) {
        toast.error("GIF 导出不可超过 30s，请先裁短至 30s 内");
        return;
      }

      const jobId = createClientJobId();
      const targetDoc =
        preset === currentDoc.exportPreset ? currentDoc : setVideoExportPreset(currentDoc, preset);
      const sig = buildDocSignature(targetDoc);

      activeExportJobIdRef.current = jobId;
      setExportJob({ jobId, preset, progress: 0 });

      try {
        const result = await desktop.studio.exportVideo({
          itemId: item.id,
          preset,
          mode,
          document: targetDoc,
          jobId,
        });
        if (result.cancelled) {
          toast("已取消视频导出");
          return;
        }
        if (!result.ok) {
          toast.error(result.error ?? "视频导出失败");
          return;
        }
        if (presetOverride && presetOverride !== currentDoc.exportPreset) {
          commitDoc((prev) => setVideoExportPreset(prev, presetOverride));
        }
        if (result.outputPath) {
          setLastExported({
            outputPath: result.outputPath,
            byteSize: result.byteSize ?? activeEstimate.estimatedBytes,
            preset,
            docSignature: sig,
          });
        }
        if (result.item) {
          onDocumentSaved?.(result.item);
        }
        if (mode === "copy") {
          setCopiedFlash(true);
          if (copyFlashTimerRef.current !== null) {
            window.clearTimeout(copyFlashTimerRef.current);
          }
          copyFlashTimerRef.current = window.setTimeout(() => {
            setCopiedFlash(false);
            copyFlashTimerRef.current = null;
          }, 2200);
          toast.success(
            result.byteSize
              ? `已导出并写入剪贴板（${formatByteSizeCompact(result.byteSize)}）`
              : "已导出并写入剪贴板文件引用",
          );
        } else if (result.outputPath) {
          toast.success(`已导出至 ${result.outputPath}`);
        } else {
          toast.success("视频导出完成");
        }
      } finally {
        if (activeExportJobIdRef.current === jobId) {
          activeExportJobIdRef.current = null;
          setExportJob(null);
        }
      }
    },
    [activeEstimate.estimatedBytes, commitDoc, exportJob, item.id, onDocumentSaved],
  );

  const handleCancelExport = useCallback(async () => {
    if (!exportJob) return;
    await window.desktop?.studio.cancelExport(exportJob.jobId);
  }, [exportJob]);

  const isOriginalDirect =
    !exportMatchesCurrent &&
    !edited &&
    (isGif ? doc.exportPreset === "gif-compact" : doc.exportPreset === "mp4-original");
  const needsExportSync = !exportMatchesCurrent && !isOriginalDirect;
  const hasPendingPrivacyEdits = !exportMatchesCurrent && edited;

  const handleCopyVideoPath = useCallback(async () => {
    const desktop = window.desktop;
    if (!desktop) return;
    if (hasPendingPrivacyEdits) {
      toast.warning("存在未导出的剪辑、删减或静音修改，已阻止复制原片路径，请先导出成品");
      return;
    }
    const variant: StudioMediaDragVariant = exportMatchesCurrent ? "exported" : "primary";
    const res = await desktop.studio.copyPath(item.id, "path", undefined, variant);
    if (res.ok) {
      toast.success(variant === "exported" ? "已复制成品本地路径" : "已复制原片本地路径");
    } else {
      toast.error(variant === "exported" ? "成品文件不存在，请重新导出" : "复制路径失败");
    }
  }, [exportMatchesCurrent, hasPendingPrivacyEdits, item.id]);

  const handleRevealInFinder = useCallback(async () => {
    const desktop = window.desktop;
    if (!desktop) return;
    if (hasPendingPrivacyEdits) {
      toast.warning("存在未导出的剪辑、删减或静音修改，请先导出后再在 Finder 中定位成品");
      return;
    }
    const variant: StudioMediaDragVariant = exportMatchesCurrent ? "exported" : "primary";
    const res = await desktop.studio.revealItem(item.id, variant);
    if (!res.ok) {
      toast.error(variant === "exported" ? "成品文件不存在，请重新导出" : "无法定位本地文件");
    }
  }, [exportMatchesCurrent, hasPendingPrivacyEdits, item.id]);

  const handleStartOutputDrag = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      const desktop = window.desktop;
      if (!desktop) {
        toast("请在 Electron 桌面端拖拽视频文件");
        return;
      }
      if (hasPendingPrivacyEdits) {
        toast.warning("存在未导出的剪辑、删减或静音修改，已阻止拖出原片，请先点击下方导出后再拖");
        return;
      }
      const variant: StudioMediaDragVariant = exportMatchesCurrent ? "exported" : "primary";
      desktop.studio.startDrag(item.id, variant);
      if (variant === "primary" && needsExportSync) {
        toast.warning("当前拖出的是未导出原片，如需剪辑或压缩成品请先点击导出");
      }
    },
    [exportMatchesCurrent, hasPendingPrivacyEdits, item.id, needsExportSync],
  );

  const handleRetakeLast = useCallback(async () => {
    const desktop = window.desktop;
    if (!desktop || retaking) return;
    setRetaking(true);
    try {
      const res = await desktop.recording.retakeLast(item.id);
      if (res.needsPermission) {
        void desktop.guide.open("intro");
      } else if (!res.ok && res.error) {
        toast.error(res.error);
      }
    } finally {
      setRetaking(false);
    }
  }, [item.id, retaking]);

  const handleOpenQuickLook = useCallback(async () => {
    const desktop = window.desktop;
    if (!desktop) return;
    if (hasPendingPrivacyEdits) {
      toast.warning("存在未导出的剪辑、删减或静音修改，请先导出成品再使用系统快速预览");
      return;
    }
    const res = await desktop.studio.openQuickLook(item.id);
    if (!res.ok) {
      toast.error(res.error ?? "无法打开系统快速预览");
    }
  }, [hasPendingPrivacyEdits, item.id]);

  // Expose commands to CommandPalette
  useImperativeHandle(
    externalCommandRef,
    () => ({
      togglePlay: handleTogglePlay,
      setTrimStartAtPlayhead: handleSetTrimStartAtPlayhead,
      setTrimEndAtPlayhead: handleSetTrimEndAtPlayhead,
      toggleCutAnchor: handleToggleCutAnchor,
      toggleMute: handleToggleMute,
      extractFrame: handleExtractFrame,
      exportWithPreset: (preset, mode) => handleExportVideo(preset, mode),
      copyVideoPath: handleCopyVideoPath,
      revealInFinder: handleRevealInFinder,
      retakeLast: handleRetakeLast,
      openQuickLook: handleOpenQuickLook,
    }),
    [
      handleCopyVideoPath,
      handleExportVideo,
      handleExtractFrame,
      handleOpenQuickLook,
      handleRetakeLast,
      handleRevealInFinder,
      handleSetTrimEndAtPlayhead,
      handleSetTrimStartAtPlayhead,
      handleToggleCutAnchor,
      handleToggleMute,
      handleTogglePlay,
    ],
  );

  // Keyboard shortcuts inside VideoStudioWorkspace (bound on document so Esc resolves before App window listener)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (isEditableElement(event.target)) return;

      const meta = event.metaKey || event.ctrlKey;
      const lower = event.key.toLowerCase();

      if (meta && lower === "k") {
        event.preventDefault();
        onOpenCommandPalette();
        return;
      }
      if (isInsideMenuOrDialog(event.target) || hasOpenMenuOrDialog()) return;

      if (meta && lower === "z") {
        event.preventDefault();
        if (event.shiftKey) {
          handleRedo();
        } else {
          handleUndo();
        }
        return;
      }
      if (meta && lower === "s") {
        event.preventDefault();
        void handleExportVideo(undefined, "save");
        return;
      }
      if (meta && lower === "c") {
        event.preventDefault();
        void handleExportVideo(undefined, "copy");
        return;
      }
      if (meta || event.altKey) return;

      if (event.code === "Space") {
        event.preventDefault();
        handleTogglePlay();
        return;
      }
      if (event.key === ",") {
        event.preventDefault();
        handleStepFrame(-1);
        return;
      }
      if (event.key === ".") {
        event.preventDefault();
        handleStepFrame(1);
        return;
      }
      if (lower === "i") {
        event.preventDefault();
        handleSetTrimStartAtPlayhead();
        return;
      }
      if (lower === "o") {
        event.preventDefault();
        handleSetTrimEndAtPlayhead();
        return;
      }
      if (lower === "c") {
        event.preventDefault();
        handleToggleCutAnchor();
        return;
      }
      if (lower === "m") {
        event.preventDefault();
        handleToggleMute();
        return;
      }
      if (event.key === "Escape" && cutAnchorMs !== null) {
        event.preventDefault();
        setCutAnchorMs(null);
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [
    cutAnchorMs,
    handleExportVideo,
    handleRedo,
    handleSetTrimEndAtPlayhead,
    handleSetTrimStartAtPlayhead,
    handleStepFrame,
    handleToggleCutAnchor,
    handleToggleMute,
    handleTogglePlay,
    handleUndo,
    onOpenCommandPalette,
  ]);

  // Dual-track pointer-capture scrubbing & trim handles
  const clientXToMs = useCallback(
    (clientX: number, surface: HTMLElement | null): number => {
      const targetEl = surface ?? filmTrackRef.current;
      if (!targetEl || durationMs <= 0) return 0;
      const rect = targetEl.getBoundingClientRect();
      if (rect.width <= 0) return 0;
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      return Math.round(ratio * durationMs);
    },
    [durationMs],
  );

  const applyTimelineDrag = useCallback(
    (kind: TimelineDragKind, clientX: number, surface: HTMLElement) => {
      const nextMs = clientXToMs(clientX, surface);
      if (kind === "playhead") {
        seekToMs(nextMs);
        return;
      }
      const minSpan = Math.min(100, durationMs);
      if (kind === "trim-start") {
        const clampedStart = Math.max(0, Math.min(nextMs, docRef.current.trim.endMs - minSpan));
        commitDoc(
          (prev) =>
            setVideoTrim(prev, {
              startMs: Math.max(0, Math.min(nextMs, prev.trim.endMs - minSpan)),
              endMs: prev.trim.endMs,
            }),
          "trim-start",
        );
        seekToMs(clampedStart);
        return;
      }
      const clampedEnd = Math.min(
        durationMs,
        Math.max(nextMs, docRef.current.trim.startMs + minSpan),
      );
      commitDoc(
        (prev) =>
          setVideoTrim(prev, {
            startMs: prev.trim.startMs,
            endMs: Math.min(durationMs, Math.max(nextMs, prev.trim.startMs + minSpan)),
          }),
        "trim-end",
      );
      seekToMs(clampedEnd);
    },
    [clientXToMs, commitDoc, durationMs, seekToMs],
  );

  const handleSliderKeyDown = useCallback(
    (kind: TimelineDragKind, event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (durationMs <= 0) return;
      const isLeft = event.key === "ArrowLeft" || event.key === "ArrowDown";
      const isRight = event.key === "ArrowRight" || event.key === "ArrowUp";
      const isHome = event.key === "Home";
      const isEnd = event.key === "End";
      if (!isLeft && !isRight && !isHome && !isEnd) return;

      event.preventDefault();
      event.stopPropagation();

      if (isPlaying && videoRef.current) {
        videoRef.current.pause();
        setIsPlaying(false);
      }

      const stepMs = event.shiftKey
        ? 1000
        : kind === "playhead"
          ? frameStepMs
          : Math.max(frameStepMs, 200);
      const minSpan = Math.min(100, durationMs);

      if (kind === "playhead") {
        const nextMs = isHome
          ? 0
          : isEnd
            ? durationMs
            : playheadRef.current + (isRight ? stepMs : -stepMs);
        seekToMs(nextMs);
        return;
      }

      if (kind === "trim-start") {
        const current = docRef.current.trim;
        const maxStart = Math.max(0, current.endMs - minSpan);
        const target = isHome
          ? 0
          : isEnd
            ? maxStart
            : current.startMs + (isRight ? stepMs : -stepMs);
        const clampedStart = Math.max(0, Math.min(target, maxStart));
        commitDoc(
          (prev) =>
            setVideoTrim(prev, {
              startMs: Math.max(0, Math.min(clampedStart, prev.trim.endMs - minSpan)),
              endMs: prev.trim.endMs,
            }),
          "trim-start",
        );
        seekToMs(clampedStart);
        return;
      }

      const current = docRef.current.trim;
      const minEnd = Math.min(durationMs, current.startMs + minSpan);
      const target = isHome
        ? minEnd
        : isEnd
          ? durationMs
          : current.endMs + (isRight ? stepMs : -stepMs);
      const clampedEnd = Math.min(durationMs, Math.max(target, minEnd));
      commitDoc(
        (prev) =>
          setVideoTrim(prev, {
            startMs: prev.trim.startMs,
            endMs: Math.min(durationMs, Math.max(clampedEnd, prev.trim.startMs + minSpan)),
          }),
        "trim-end",
      );
      seekToMs(clampedEnd);
    },
    [commitDoc, durationMs, frameStepMs, isPlaying, seekToMs],
  );

  const startTimelineDrag = useCallback(
    (kind: TimelineDragKind, event: PointerEvent<HTMLElement>, surfaceOverride?: HTMLElement) => {
      if (event.button !== 0 || durationMs <= 0) return;
      const surface = surfaceOverride ?? filmTrackRef.current;
      if (!surface) return;
      event.stopPropagation();
      if (isPlaying && videoRef.current) {
        videoRef.current.pause();
        setIsPlaying(false);
      }
      try {
        surface.setPointerCapture(event.pointerId);
      } catch {
        // Ignore synthetic pointer events
      }
      activeDragRef.current = { kind, pointerId: event.pointerId, surface };
      setActiveDragKind(kind);
      applyTimelineDrag(kind, event.clientX, surface);
    },
    [applyTimelineDrag, durationMs, isPlaying],
  );

  const handleTrackPointerMove = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      const active = activeDragRef.current;
      if (!active || active.pointerId !== event.pointerId) return;
      applyTimelineDrag(active.kind, event.clientX, active.surface);
    },
    [applyTimelineDrag],
  );

  const handleTrackPointerEnd = useCallback((event: PointerEvent<HTMLDivElement>) => {
    const active = activeDragRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    activeDragRef.current = null;
    setActiveDragKind(null);
    try {
      if (active.surface.hasPointerCapture(event.pointerId)) {
        active.surface.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore already-released pointer
    }
  }, []);

  const toPercent = (ms: number): number => {
    if (durationMs <= 0) return 0;
    return Math.min(100, Math.max(0, (ms / durationMs) * 100));
  };

  const trimStartPct = toPercent(doc.trim.startMs);
  const trimEndPct = toPercent(doc.trim.endMs);
  const playheadPct = toPercent(playheadMs);
  const pendingCutStartPct =
    cutAnchorMs !== null ? toPercent(Math.min(cutAnchorMs, playheadMs)) : null;
  const pendingCutEndPct =
    cutAnchorMs !== null ? toPercent(Math.max(cutAnchorMs, playheadMs)) : null;

  const dragFileName =
    exportMatchesCurrent && lastExported
      ? formatDestinationFileName(item, lastExported.preset)
      : formatOriginalFileName(item);

  const isDraggingTrim = activeDragKind === "trim-start" || activeDragKind === "trim-end";
  const waveformPeaks = timelinePreview?.waveformPeaks ?? [];

  const undoPortalContent = (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="撤销"
              disabled={!canUndoHistory(history)}
              onClick={handleUndo}
            >
              <Undo2Icon className="size-3.5" />
            </Button>
          }
        />
        <TooltipContent>
          <span>撤销</span>
          <Kbd>⌘Z</Kbd>
        </TooltipContent>
      </Tooltip>

      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="重做"
              disabled={!canRedoHistory(history)}
              onClick={handleRedo}
            >
              <Redo2Icon className="size-3.5" />
            </Button>
          }
        />
        <TooltipContent>
          <span>重做</span>
          <Kbd>⇧⌘Z</Kbd>
        </TooltipContent>
      </Tooltip>
    </>
  );

  const centerContextContent = (
    <div
      className="flex h-7.5 max-w-full items-center gap-1.5 overflow-x-auto whitespace-nowrap [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      style={{ WebkitAppRegion: "no-drag" } as CSSProperties}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant={cutAnchorMs !== null ? "secondary" : "outline"}
              size="xs"
              aria-label={
                cutAnchorMs !== null
                  ? "完成中段隐私删减"
                  : doc.cutSegments.length > 0
                    ? `中段隐私删减（已标记 ${doc.cutSegments.length} 段）`
                    : "中段隐私删减"
              }
              onClick={handleToggleCutAnchor}
              className={cn(
                "h-7",
                cutAnchorMs !== null &&
                  "border-warning/60 bg-warning-soft text-warning hover:bg-warning-soft/80",
              )}
            >
              <ScissorsIcon data-icon="inline-start" className="size-3" />
              <span className="hidden tabular-nums min-[920px]:inline">
                {cutAnchorMs !== null
                  ? "完成中段删减"
                  : doc.cutSegments.length > 0
                    ? `隐私删减 (${doc.cutSegments.length})`
                    : "中段隐私删减"}
              </span>
              {cutAnchorMs === null && doc.cutSegments.length > 0 ? (
                <span className="font-mono text-[10.5px] tabular-nums min-[920px]:hidden">
                  {doc.cutSegments.length}
                </span>
              ) : null}
              <Kbd className="hidden min-[820px]:inline-flex">C</Kbd>
            </Button>
          }
        />
        <TooltipContent>
          {cutAnchorMs !== null ? (
            <span>点击将当前播放头设为删减终点（按 Esc 取消）</span>
          ) : (
            <>
              <span>中段隐私删减：两次点击剔除敏感片段</span>
              <Kbd>C</Kbd>
            </>
          )}
        </TooltipContent>
      </Tooltip>

      <div className="inline-flex items-center">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="outline"
                size="xs"
                aria-label="抽帧标注"
                disabled={extractingFrame}
                onClick={() => void handleExtractFrame("studio")}
                className="h-7 rounded-r-none border-r-0"
              >
                {extractingFrame ? (
                  <Spinner className="size-3" />
                ) : (
                  <CameraIcon data-icon="inline-start" className="size-3" />
                )}
                <span className="hidden min-[920px]:inline">抽帧标注</span>
              </Button>
            }
          />
          <TooltipContent>抽取当前帧为静态截图并进入标注工作台</TooltipContent>
        </Tooltip>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant="outline"
                size="icon-xs"
                disabled={extractingFrame}
                aria-label="更多抽帧动作"
                className="h-7 rounded-l-none"
              >
                <ChevronDownIcon className="size-3" />
              </Button>
            }
          />
          <DropdownMenuContent align="start">
            <DropdownMenuGroup>
              <DropdownMenuItem onClick={() => void handleExtractFrame("studio")}>
                <PencilIcon className="size-3.5" />
                <span>抽当前帧进标注工作台</span>
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => void handleExtractFrame("pin")}>
                <PinIcon className="size-3.5" />
                <span>抽当前帧为置顶悬浮贴图</span>
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => void handleExtractFrame("copy")}>
                <CopyIcon className="size-3.5" />
                <span>复制当前帧 PNG 到剪贴板</span>
              </DropdownMenuItem>
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );

  const rightActionsPortalContent = (
    <>
      {edited ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="xs"
                className="h-7"
                aria-label="还原剪辑"
                onClick={handleResetEdits}
              >
                <RotateCcwIcon data-icon="inline-start" className="size-3" />
                <span className="hidden min-[960px]:inline">还原</span>
              </Button>
            }
          />
          <TooltipContent>重置首尾裁剪、中段删减与静音设置</TooltipContent>
        </Tooltip>
      ) : null}

      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="outline"
              size="xs"
              className="h-7"
              aria-label="同选区重录"
              disabled={retaking}
              onClick={() => void handleRetakeLast()}
            >
              <RotateCcwIcon data-icon="inline-start" className="size-3" />
              <span className="hidden min-[900px]:inline">重录</span>
            </Button>
          }
        />
        <TooltipContent>沿用相同窗口 / 选区立即重新录制</TooltipContent>
      </Tooltip>

      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="icon-xs"
              className="h-7 w-7"
              aria-label="QuickLook 预览"
              onClick={() => void handleOpenQuickLook()}
            >
              <EyeIcon className="size-3.5" />
            </Button>
          }
        />
        <TooltipContent>系统 QuickLook 预览原文件</TooltipContent>
      </Tooltip>
    </>
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background text-foreground">
      {headerSlots?.undoSlot ? createPortal(undoPortalContent, headerSlots.undoSlot) : null}
      {headerSlots?.centerSlot ? createPortal(centerContextContent, headerSlots.centerSlot) : null}
      {headerSlots?.rightSlot
        ? createPortal(rightActionsPortalContent, headerSlots.rightSlot)
        : null}

      <div className="@container flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {!headerSlots ? (
          <div className="flex h-[42px] shrink-0 items-center justify-between gap-2 border-b bg-card px-2.5">
            <div className="flex min-w-0 items-center gap-1 whitespace-nowrap">
              {undoPortalContent}
              <Separator orientation="vertical" className="mx-0.5 h-4" />
              {centerContextContent}
            </div>
            <div className="flex shrink-0 items-center gap-1 whitespace-nowrap">
              {rightActionsPortalContent}
            </div>
          </div>
        ) : null}

        {/* Dotted Precision Video Stage */}
        <main
          className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-3 @[540px]:p-4"
          style={{
            backgroundImage: "radial-gradient(var(--dot-grid) 1px, transparent 1px)",
            backgroundSize: "16px 16px",
          }}
        >
          <div className="group relative flex h-full w-full min-h-0 min-w-0 items-center justify-center overflow-hidden rounded-lg border bg-card shadow-[var(--shadow-overlay)]">
            {isGif ? (
              <img
                src={mediaSrc}
                alt="GIF 录屏预览"
                draggable={false}
                className="block max-h-full max-w-full object-contain select-none"
              />
            ) : videoPlayable ? (
              <video
                ref={videoRef}
                src={mediaSrc}
                poster={posterSrc}
                playsInline
                preload="metadata"
                muted={doc.audio.mute}
                onClick={handleTogglePlay}
                onLoadedMetadata={(e) => {
                  const vid = e.currentTarget;
                  if (initialDocument.trim.startMs > 0 && Number.isFinite(vid.duration)) {
                    vid.currentTime = Math.min(vid.duration, initialDocument.trim.startMs / 1000);
                  }
                }}
                onEnded={() => setIsPlaying(false)}
                onError={() => {
                  setIsPlaying(false);
                  setVideoPlayable(false);
                }}
                className="block max-h-full max-w-full cursor-pointer bg-optical-pill object-contain select-none"
              />
            ) : (
              <div className="flex max-h-full max-w-md flex-col items-center gap-3 overflow-y-auto p-5 text-center">
                {posterSrc ? (
                  <img
                    src={posterSrc}
                    alt="视频封面"
                    draggable={false}
                    className="max-h-48 w-auto rounded-md border object-contain"
                  />
                ) : null}
                <div className="flex items-center gap-1.5 text-xs font-medium text-warning">
                  <AlertTriangleIcon className="size-3.5 shrink-0" />
                  <span>当前内置播放内核暂不支持 H.264 硬解</span>
                </div>
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  仍可在下方时间轴精确裁剪、标记隐私删减与导出，或通过 QuickLook 实时回放。
                </p>
                <Button size="xs" variant="outline" onClick={() => void handleOpenQuickLook()}>
                  <EyeIcon data-icon="inline-start" className="size-3" />
                  <span>打开系统 QuickLook 预览</span>
                </Button>
              </div>
            )}

            {/* Subtle Frame & Timecode HUD Pill */}
            <div className="pointer-events-none absolute bottom-2.5 left-2.5 flex items-center gap-1.5 rounded-md border border-optical-pill-foreground/15 bg-optical-pill/90 px-2 py-1 font-mono text-[10.5px] text-optical-pill-foreground tabular-nums">
              {isPlaying ? <PauseIcon className="size-2.5" /> : <PlayIcon className="size-2.5" />}
              <span>{formatDurationPrecise(playheadMs)}</span>
              <span className="opacity-45">·</span>
              <span className="opacity-80">F{currentFrameNumber}</span>
            </div>

            {/* Hover Quick Frame-Extract Affordance */}
            <button
              type="button"
              disabled={extractingFrame}
              onClick={() => void handleExtractFrame("studio")}
              className="absolute right-2.5 bottom-2.5 inline-flex h-6 items-center gap-1 rounded-md border border-optical-pill-foreground/15 bg-optical-pill/90 px-2 text-[10.5px] font-medium text-optical-pill-foreground opacity-0 transition-opacity outline-none group-hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring"
            >
              <CameraIcon className="size-3" />
              <span>抽此帧进标注</span>
            </button>
          </div>
        </main>

        {/* Q2 Direction B: Dual-Layer Precision Instrument Timeline (Filmstrip + Independent Audio Waveform) */}
        <section
          aria-label="双层精密时间轴"
          className="flex shrink-0 flex-col gap-2 border-t bg-card px-3.5 py-2.5 select-none"
        >
          {/* Transport + Cut Chips / Live Trim Readout Row */}
          <div className="flex min-w-0 items-center justify-between gap-2">
            <div className="flex shrink-0 items-center gap-1">
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="secondary"
                      size="icon-xs"
                      aria-label={isPlaying ? "暂停" : "播放"}
                      onClick={handleTogglePlay}
                    >
                      {isPlaying ? (
                        <PauseIcon className="size-3" />
                      ) : (
                        <PlayIcon className="size-3" />
                      )}
                    </Button>
                  }
                />
                <TooltipContent>
                  <span>{isPlaying ? "暂停" : "播放"}</span>
                  <Kbd>Space</Kbd>
                </TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label="上一帧"
                      onClick={() => handleStepFrame(-1)}
                    >
                      <SkipBackIcon className="size-3" />
                    </Button>
                  }
                />
                <TooltipContent>
                  <span>上一帧</span>
                  <Kbd>,</Kbd>
                </TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label="下一帧"
                      onClick={() => handleStepFrame(1)}
                    >
                      <SkipForwardIcon className="size-3" />
                    </Button>
                  }
                />
                <TooltipContent>
                  <span>下一帧</span>
                  <Kbd>.</Kbd>
                </TooltipContent>
              </Tooltip>

              <div className="ml-1 inline-flex h-6 items-center gap-1.5 rounded-md border bg-muted px-2 font-mono text-[11px] tabular-nums">
                <span className="font-semibold text-foreground">
                  {formatDurationPrecise(playheadMs)}
                </span>
                <span className="text-muted-foreground/50">/</span>
                <span className="font-semibold text-foreground">
                  {formatDurationPrecise(effectiveDurationMs)}
                </span>
                <span className="text-[10px] text-muted-foreground">净长</span>
                {edited && effectiveDurationMs !== durationMs ? (
                  <span className="hidden text-[10px] text-muted-foreground/80 @[480px]:inline">
                    (原 {formatDurationPrecise(durationMs)})
                  </span>
                ) : null}
              </div>

              {saving ? (
                <Badge variant="secondary" className="font-mono text-[10px]">
                  保存中
                </Badge>
              ) : null}
            </div>

            <div className="flex min-w-0 flex-1 items-center justify-end gap-1.5 overflow-x-auto">
              {isDraggingTrim ? (
                <span className="inline-flex h-5 shrink-0 items-center gap-1 rounded-sm border border-foreground/25 bg-signal-soft px-1.5 font-mono text-[10px] font-medium whitespace-nowrap text-foreground tabular-nums">
                  <span>
                    裁切区间 {formatDurationPrecise(doc.trim.startMs)} –{" "}
                    {formatDurationPrecise(doc.trim.endMs)}（净长{" "}
                    {(effectiveDurationMs / 1000).toFixed(1)}s）
                  </span>
                </span>
              ) : (
                <>
                  {cutAnchorMs !== null ? (
                    <span className="inline-flex h-5 shrink-0 items-center gap-1 rounded-sm border border-warning/40 bg-warning-soft px-1.5 font-mono text-[10px] whitespace-nowrap text-warning tabular-nums">
                      <span>起点 {formatDurationPrecise(cutAnchorMs)}</span>
                      <button
                        type="button"
                        aria-label="取消删减起点"
                        onClick={() => setCutAnchorMs(null)}
                        className="hover:opacity-75"
                      >
                        <XIcon className="size-2.5" />
                      </button>
                    </span>
                  ) : null}

                  {doc.cutSegments.map((seg, idx) => (
                    <span
                      key={`${seg.startMs}-${seg.endMs}`}
                      className="inline-flex h-5 shrink-0 items-center gap-1 rounded-sm border bg-muted px-1.5 font-mono text-[10px] whitespace-nowrap text-muted-foreground tabular-nums"
                    >
                      <ScissorsIcon className="size-2.5" />
                      <span>-{((seg.endMs - seg.startMs) / 1000).toFixed(1)}s</span>
                      <button
                        type="button"
                        aria-label={`撤销删减段 ${idx + 1}`}
                        onClick={() => handleRemoveCutSegment(idx)}
                        className="text-muted-foreground hover:text-foreground"
                      >
                        <XIcon className="size-2.5" />
                      </button>
                    </span>
                  ))}

                  <span className="hidden shrink-0 font-mono text-[10px] whitespace-nowrap text-muted-foreground @[600px]:inline">
                    I / O 设起止 · C 删中段 · M 静音
                  </span>
                </>
              )}
            </div>
          </div>

          {/* Timecode Ruler */}
          <div className="relative ml-[64px] flex h-4 items-end justify-between border-b pb-0.5 font-mono text-[9.5px] text-muted-foreground tabular-nums">
            {rulerTicks.map((tick, idx) => {
              const isEdgeOrCenter =
                idx === 0 ||
                idx === rulerTicks.length - 1 ||
                idx === Math.floor(rulerTicks.length / 2);
              return (
                <span
                  key={`${tick}-${idx}`}
                  className={cn(!isEdgeOrCenter && "hidden @[380px]:inline")}
                >
                  {formatDurationPrecise(tick)}
                </span>
              );
            })}
            <div
              className="pointer-events-none absolute -top-0.5 z-10 -translate-x-1/2 rounded-xs bg-primary px-1.5 py-0.5 font-mono text-[9px] leading-none font-semibold text-primary-foreground tabular-nums"
              style={{ left: `clamp(28px, ${playheadPct}%, calc(100% - 28px))` }}
            >
              {formatDurationPrecise(playheadMs)}
            </div>
          </div>

          {/* Dual Tracks Stack */}
          <div className="flex flex-col gap-1.5">
            {/* Track 1: Visual Filmstrip + Trim Brackets + Privacy Cut Hatch */}
            <div className="flex items-stretch gap-2">
              <div className="flex w-14 shrink-0 items-center justify-between rounded-md border bg-background px-1.5 text-[10.5px] text-muted-foreground">
                <FilmIcon className="size-3 shrink-0" />
                <span className="font-medium text-foreground">画面</span>
              </div>

              <div
                ref={filmTrackRef}
                role="slider"
                tabIndex={0}
                aria-label="画面胶片时间轴"
                aria-valuemin={0}
                aria-valuemax={durationMs}
                aria-valuenow={playheadMs}
                aria-valuetext={`播放位置 ${formatDurationPrecise(playheadMs)} / 总长 ${formatDurationPrecise(durationMs)}`}
                onKeyDown={(e) => handleSliderKeyDown("playhead", e)}
                onPointerDown={(e) => startTimelineDrag("playhead", e, e.currentTarget)}
                onPointerMove={handleTrackPointerMove}
                onPointerUp={handleTrackPointerEnd}
                onPointerCancel={handleTrackPointerEnd}
                onLostPointerCapture={handleTrackPointerEnd}
                className="relative h-12 flex-1 cursor-ew-resize overflow-hidden rounded-md border bg-muted touch-none outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-card"
              >
                {/* Real Filmstrip Thumbnails Grid */}
                {timelinePreview && timelinePreview.thumbnails.length > 0 ? (
                  <div
                    className="grid h-full w-full"
                    style={{
                      gridTemplateColumns: `repeat(${timelinePreview.thumbnails.length}, minmax(0, 1fr))`,
                    }}
                  >
                    {timelinePreview.thumbnails.map((thumb, idx) => (
                      <div
                        key={`${thumb.timeMs}-${idx}`}
                        className="h-full w-full overflow-hidden border-r border-border/60 last:border-r-0"
                      >
                        <img
                          src={thumb.dataUrl}
                          alt=""
                          draggable={false}
                          className="h-full w-full object-cover select-none"
                        />
                      </div>
                    ))}
                  </div>
                ) : (
                  <div
                    className={cn(
                      "grid h-full w-full grid-cols-10 bg-card",
                      loadingPreview && "animate-pulse",
                    )}
                  >
                    {Array.from({ length: 10 }).map((_, idx) => (
                      <div
                        key={idx}
                        className="flex flex-col justify-between border-r border-border/60 p-1.5 last:border-r-0"
                      >
                        <div className="h-0.5 w-3/4 rounded-full bg-border" />
                        <div className="h-0.5 w-1/2 rounded-full bg-border/70" />
                        <div className="h-0.5 w-4/5 rounded-full bg-border/50" />
                      </div>
                    ))}
                  </div>
                )}

                {/* Dimmed Out-of-Trim Masks */}
                <div
                  className="pointer-events-none absolute inset-y-0 left-0 bg-background/80"
                  style={{ width: `${trimStartPct}%` }}
                />
                <div
                  className="pointer-events-none absolute inset-y-0 right-0 bg-background/80"
                  style={{ width: `${Math.max(0, 100 - trimEndPct)}%` }}
                />

                {/* Privacy Cut Segments (.snap-cut-hatch + inline undo button) */}
                {doc.cutSegments.map((seg, idx) => {
                  const leftPct = toPercent(seg.startMs);
                  const widthPct = Math.max(1.5, toPercent(seg.endMs) - leftPct);
                  return (
                    <div
                      key={`${seg.startMs}-${seg.endMs}`}
                      className="snap-cut-hatch absolute inset-y-0.5 z-10 flex items-center justify-center border-x border-dashed border-foreground"
                      style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                    >
                      {widthPct >= 6 ? (
                        <button
                          type="button"
                          onPointerDown={(e) => e.stopPropagation()}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleRemoveCutSegment(idx);
                          }}
                          title="点击撤销此中段删减"
                          className="inline-flex h-4 items-center gap-0.5 rounded-xs bg-primary px-1 font-mono text-[8.5px] font-semibold text-primary-foreground tabular-nums hover:opacity-90"
                        >
                          <span>CUT {((seg.endMs - seg.startMs) / 1000).toFixed(1)}s</span>
                          <XIcon className="size-2.5" />
                        </button>
                      ) : null}
                    </div>
                  );
                })}

                {/* Pending Cut Anchor Preview */}
                {pendingCutStartPct !== null && pendingCutEndPct !== null ? (
                  <div
                    className="pointer-events-none absolute inset-y-0.5 z-10 border-x border-dashed border-warning bg-warning-soft"
                    style={{
                      left: `${pendingCutStartPct}%`,
                      width: `${Math.max(0.8, pendingCutEndPct - pendingCutStartPct)}%`,
                    }}
                  />
                ) : null}

                {/* Trim Frame & Left/Right Draggable Handles */}
                <div
                  className="pointer-events-none absolute inset-y-0 z-10 border-y-2 border-foreground"
                  style={{
                    left: `${trimStartPct}%`,
                    right: `${Math.max(0, 100 - trimEndPct)}%`,
                  }}
                >
                  <div
                    role="slider"
                    tabIndex={0}
                    aria-label="拖动调整裁剪起点"
                    aria-valuemin={0}
                    aria-valuemax={doc.trim.endMs}
                    aria-valuenow={doc.trim.startMs}
                    aria-valuetext={`裁剪起点 ${formatDurationPrecise(doc.trim.startMs)}，净长 ${formatDurationPrecise(effectiveDurationMs)}`}
                    onKeyDown={(e) => handleSliderKeyDown("trim-start", e)}
                    onPointerDown={(e) =>
                      startTimelineDrag("trim-start", e, filmTrackRef.current ?? undefined)
                    }
                    className="pointer-events-auto absolute -inset-y-0.5 left-0 flex w-2.5 cursor-col-resize items-center justify-center rounded-l-xs bg-foreground outline-none before:absolute before:inset-y-0 before:-inset-x-2 before:content-[''] focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="h-3.5 w-0.5 rounded-full bg-primary-foreground" />
                  </div>
                  <div
                    role="slider"
                    tabIndex={0}
                    aria-label="拖动调整裁剪终点"
                    aria-valuemin={doc.trim.startMs}
                    aria-valuemax={durationMs}
                    aria-valuenow={doc.trim.endMs}
                    aria-valuetext={`裁剪终点 ${formatDurationPrecise(doc.trim.endMs)}，净长 ${formatDurationPrecise(effectiveDurationMs)}`}
                    onKeyDown={(e) => handleSliderKeyDown("trim-end", e)}
                    onPointerDown={(e) =>
                      startTimelineDrag("trim-end", e, filmTrackRef.current ?? undefined)
                    }
                    className="pointer-events-auto absolute -inset-y-0.5 right-0 flex w-2.5 cursor-col-resize items-center justify-center rounded-r-xs bg-foreground outline-none before:absolute before:inset-y-0 before:-inset-x-2 before:content-[''] focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="h-3.5 w-0.5 rounded-full bg-primary-foreground" />
                  </div>
                </div>

                {/* Playhead Needle */}
                <div
                  className="pointer-events-none absolute inset-y-0 z-20 w-[1.5px] -translate-x-1/2 bg-foreground shadow-[0_0_0_1px_var(--card)]"
                  style={{ left: `${playheadPct}%` }}
                />
              </div>
            </div>

            {/* Track 2: Independent Audio Waveform + Track-Head 1-Click Mute */}
            <div className="flex items-stretch gap-2">
              <div className="flex w-14 shrink-0 items-center justify-between rounded-md border bg-background px-1 text-[10.5px] text-muted-foreground">
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        disabled={!hasAnyAudioTrack}
                        aria-label={doc.audio.mute ? "取消静音导出" : "静音导出"}
                        onClick={handleToggleMute}
                        className={cn("size-5", doc.audio.mute && "text-destructive")}
                      >
                        {doc.audio.mute || !hasAnyAudioTrack ? (
                          <VolumeXIcon className="size-3" />
                        ) : (
                          <Volume2Icon className="size-3" />
                        )}
                      </Button>
                    }
                  />
                  <TooltipContent>
                    {!hasAnyAudioTrack ? (
                      <span>此录屏未包含音频轨道</span>
                    ) : doc.audio.mute ? (
                      <>
                        <span>点击恢复音频导出</span>
                        <Kbd>M</Kbd>
                      </>
                    ) : (
                      <>
                        <span>一键静音导出（封装时剔除音轨）</span>
                        <Kbd>M</Kbd>
                      </>
                    )}
                  </TooltipContent>
                </Tooltip>
                <span className="pr-0.5 font-medium text-foreground">
                  {doc.audio.mute ? "静音" : "声波"}
                </span>
              </div>

              <div
                onPointerDown={(e) => startTimelineDrag("playhead", e, e.currentTarget)}
                onPointerMove={handleTrackPointerMove}
                onPointerUp={handleTrackPointerEnd}
                onPointerCancel={handleTrackPointerEnd}
                onLostPointerCapture={handleTrackPointerEnd}
                className="relative h-10 flex-1 cursor-ew-resize overflow-hidden rounded-md border bg-background touch-none"
              >
                {hasAnyAudioTrack && waveformPeaks.length > 0 ? (
                  <svg
                    viewBox={`0 0 ${waveformPeaks.length * 10} 40`}
                    preserveAspectRatio="none"
                    className={cn(
                      "block h-full w-full text-foreground transition-opacity",
                      doc.audio.mute ? "opacity-15" : "opacity-85",
                    )}
                    aria-hidden="true"
                  >
                    {waveformPeaks.map((peak, idx) => {
                      const barHeight = Math.max(2, Math.round(peak * 32));
                      const y = (40 - barHeight) / 2;
                      return (
                        <rect
                          key={idx}
                          x={idx * 10 + 2}
                          y={y}
                          width={5.5}
                          height={barHeight}
                          rx={1.5}
                          fill="currentColor"
                          opacity={peak < 0.06 ? 0.25 : 0.78}
                        />
                      );
                    })}
                  </svg>
                ) : (
                  <div className="flex h-full items-center justify-center font-mono text-[10px] text-muted-foreground">
                    {loadingPreview
                      ? "正在提取音频波形…"
                      : hasAnyAudioTrack
                        ? "音轨已就绪（含音频流）"
                        : "无音频轨道（纯画面录制）"}
                  </div>
                )}

                {/* Synced Dimmed Out-of-Trim Masks */}
                <div
                  className="pointer-events-none absolute inset-y-0 left-0 bg-background/80"
                  style={{ width: `${trimStartPct}%` }}
                />
                <div
                  className="pointer-events-none absolute inset-y-0 right-0 bg-background/80"
                  style={{ width: `${Math.max(0, 100 - trimEndPct)}%` }}
                />

                {/* Synced Cut Hatch */}
                {doc.cutSegments.map((seg) => {
                  const leftPct = toPercent(seg.startMs);
                  const widthPct = Math.max(1.5, toPercent(seg.endMs) - leftPct);
                  return (
                    <div
                      key={`wave-${seg.startMs}-${seg.endMs}`}
                      className="snap-cut-hatch pointer-events-none absolute inset-y-0.5 z-10 border-x border-dashed border-foreground"
                      style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                    />
                  );
                })}

                {/* Muted Flatline Overlay */}
                {doc.audio.mute && hasAnyAudioTrack ? (
                  <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center gap-1.5 bg-background/80 text-[10.5px] text-muted-foreground">
                    <VolumeXIcon className="size-3" />
                    <span>已静音导出（音频流将在封装阶段剔除）</span>
                  </div>
                ) : null}

                {/* Synced Playhead Needle */}
                <div
                  className="pointer-events-none absolute inset-y-0 z-20 w-[1.5px] -translate-x-1/2 bg-foreground"
                  style={{ left: `${playheadPct}%` }}
                />
              </div>
            </div>
          </div>
        </section>
      </div>

      {/* Q3 Direction B: Right Destination-First Delivery Rail + Live Size Estimates + Tactile Drag-Out Chip */}
      <aside
        aria-label="交付目标与导出面板"
        className="flex w-[260px] shrink-0 flex-col justify-between gap-3 overflow-y-auto border-l bg-card p-3 lg:w-[284px] xl:w-[300px]"
      >
        <div className="flex flex-col gap-3">
          {/* Destination Cards */}
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between text-[11px] font-semibold text-muted-foreground">
              <span>交付目标 · 实时估算</span>
              <span className="font-mono text-foreground tabular-nums">
                净长 {formatDurationPrecise(effectiveDurationMs)}
              </span>
            </div>

            {/* Card 1: GitHub PR / Linear (<10MB) */}
            <button
              type="button"
              onClick={() => handleSelectExportPreset("mp4-pr-10mb")}
              className={cn(
                "flex w-full flex-col gap-1 rounded-lg border p-2.5 text-left transition-colors",
                doc.exportPreset === "mp4-pr-10mb"
                  ? "border-foreground bg-secondary shadow-[var(--shadow-card)]"
                  : "border-border bg-background hover:bg-secondary/60",
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <ShieldCheckIcon className="size-3.5 shrink-0" />
                  <span>GitHub PR / Linear</span>
                </span>
                <span className="font-mono text-[11.5px] font-semibold tabular-nums">
                  ~{formatByteSizeCompact(prEstimate.estimatedBytes)}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 text-[10.5px] text-muted-foreground tabular-nums">
                <span>H.264 压缩 · 9.2MB 预算</span>
                <span className="inline-flex items-center gap-0.5 rounded-xs bg-positive-soft px-1.5 py-0.5 font-mono text-[9.5px] font-medium text-positive tabular-nums">
                  <CheckIcon className="size-2.5 shrink-0" />
                  <span>&lt;10MB</span>
                </span>
              </div>
            </button>

            {/* Card 2: Original Quality MP4 */}
            <button
              type="button"
              onClick={() => handleSelectExportPreset("mp4-original")}
              className={cn(
                "flex w-full flex-col gap-1 rounded-lg border p-2.5 text-left transition-colors",
                doc.exportPreset === "mp4-original"
                  ? "border-foreground bg-secondary shadow-[var(--shadow-card)]"
                  : "border-border bg-background hover:bg-secondary/60",
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <FilmIcon className="size-3.5 shrink-0" />
                  <span>原画 MP4 归档</span>
                </span>
                <span className="font-mono text-[11.5px] font-semibold tabular-nums">
                  ~{formatByteSizeCompact(originalEstimate.estimatedBytes)}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 text-[10.5px] text-muted-foreground tabular-nums">
                <span>
                  {item.width}×{item.height} · H.264
                </span>
                <span className="rounded-xs bg-muted px-1.5 py-0.5 font-mono text-[9.5px] text-muted-foreground">
                  {originalEstimate.isOriginalDirectCopy ? "原片直出" : "重编码 · 零残留"}
                </span>
              </div>
            </button>

            {/* Card 3: Compact GIF */}
            <button
              type="button"
              disabled={gifTooLong}
              onClick={() => handleSelectExportPreset("gif-compact")}
              className={cn(
                "flex w-full flex-col gap-1 rounded-lg border p-2.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-55",
                doc.exportPreset === "gif-compact"
                  ? "border-foreground bg-secondary shadow-[var(--shadow-card)]"
                  : "border-border bg-background hover:bg-secondary/60",
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <ImageIcon className="size-3.5 shrink-0" />
                  <span>文档 / IM 动图 GIF</span>
                </span>
                <span className="font-mono text-[11.5px] font-semibold tabular-nums">
                  {gifTooLong ? "超 30s" : `~${formatByteSizeCompact(gifEstimate.estimatedBytes)}`}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 text-[10.5px] text-muted-foreground tabular-nums">
                <span>轻量动图 · ≤720px · 12fps</span>
                <span
                  className={cn(
                    "rounded-xs px-1.5 py-0.5 font-mono text-[9.5px] font-medium tabular-nums",
                    gifTooLong || gifEstimate.gifWarnLong
                      ? "bg-warning-soft text-warning"
                      : "bg-positive-soft text-positive",
                  )}
                >
                  {gifTooLong
                    ? "需修剪 ≤30s"
                    : gifEstimate.gifWarnLong
                      ? ">15s 体积偏大"
                      : "≤15s 推荐"}
                </span>
              </div>
            </button>

            {gifTooLong && doc.exportPreset === "gif-compact" ? (
              <div className="flex items-center justify-between gap-2 rounded-md border border-warning/30 bg-warning-soft px-2.5 py-1.5 text-[10.5px] text-warning tabular-nums">
                <span>超 30s 禁用 GIF</span>
                <Button
                  size="xs"
                  variant="outline"
                  className="h-5 px-1.5 text-[10px] tabular-nums"
                  onClick={() => handleSelectExportPreset("mp4-pr-10mb")}
                >
                  切至 PR &lt;10MB
                </Button>
              </div>
            ) : null}
          </div>

          {/* Tactile Draggable Output File Chip */}
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2 text-[11px] font-semibold text-muted-foreground">
              <span>拖拽分享文件</span>
              <span
                className={cn(
                  "font-mono text-[10px]",
                  exportMatchesCurrent
                    ? "font-medium text-positive"
                    : needsExportSync
                      ? "font-medium text-warning"
                      : "text-muted-foreground",
                )}
              >
                {exportMatchesCurrent
                  ? "已同步成品"
                  : hasPendingPrivacyEdits
                    ? "待导出 · 隐私保护"
                    : isOriginalDirect
                      ? "原片直出"
                      : "待导出 · 拖原片"}
              </span>
            </div>

            <div
              draggable
              onDragStart={handleStartOutputDrag}
              title={
                hasPendingPrivacyEdits
                  ? "存在未导出的剪辑、删减或静音修改，已禁止拖出原片，请先点击下方导出"
                  : needsExportSync
                    ? "当前将拖出未导出原片，如需剪辑或预设成品请先点击下方导出"
                    : "按住直接拖入 GitHub PR / Linear / 飞书 / Finder"
              }
              className={cn(
                "flex items-center gap-2.5 rounded-lg border border-dashed p-2 transition-colors",
                hasPendingPrivacyEdits
                  ? "cursor-not-allowed border-warning/70 bg-warning-soft/70"
                  : needsExportSync
                    ? "cursor-grab border-warning/60 bg-warning-soft/50 hover:border-warning hover:bg-warning-soft active:cursor-grabbing"
                    : "cursor-grab border-input bg-background hover:border-foreground hover:bg-secondary/60 active:cursor-grabbing",
              )}
            >
              <div className="relative h-8 w-12 shrink-0 overflow-hidden rounded-sm border bg-muted">
                {posterSrc ? (
                  <img
                    src={posterSrc}
                    alt=""
                    draggable={false}
                    className="h-full w-full object-cover select-none"
                  />
                ) : (
                  <div className="flex h-full w-full items-center justify-center text-muted-foreground">
                    <FilmIcon className="size-3.5" />
                  </div>
                )}
              </div>

              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="truncate font-mono text-[11px] font-semibold text-foreground">
                  {dragFileName}
                </span>
                <span
                  className={cn(
                    "truncate text-[10px] tabular-nums",
                    needsExportSync ? "text-warning" : "text-muted-foreground",
                  )}
                >
                  {exportMatchesCurrent && lastExported
                    ? `${formatByteSizeCompact(lastExported.byteSize)} · 按住直拖入 PR / 飞书`
                    : isOriginalDirect
                      ? `${formatByteSizeCompact(item.byteSize)} · 按住直拖入 PR / 飞书`
                      : `原片 ${formatByteSizeCompact(item.byteSize)} · 未含新剪辑/预设`}
                </span>
              </div>

              <GripVerticalIcon
                className={cn(
                  "size-3.5 shrink-0",
                  needsExportSync ? "text-warning" : "text-muted-foreground",
                )}
              />
            </div>

            {hasPendingPrivacyEdits ? (
              <div className="flex items-start gap-1.5 rounded-md border border-warning/40 bg-warning-soft px-2 py-1.5 text-[10.5px] leading-snug text-warning">
                <AlertTriangleIcon className="mt-0.5 size-3 shrink-0" />
                <span>含未导出的剪辑或静音修改，已锁定拖出与路径复制，请先导出</span>
              </div>
            ) : null}
          </div>
        </div>

        {/* Bottom Export Lifecycle Stack */}
        <div className="flex flex-col gap-2 border-t pt-2.5">
          {exportJob ? (
            <div className="flex flex-col gap-2 rounded-lg border bg-background p-2.5">
              <div className="flex items-center justify-between text-[11px]">
                <span className="flex items-center gap-1.5 font-medium text-foreground">
                  <Spinner className="size-3" />
                  <span>{exportJob.stage || "正在封装视频…"}</span>
                </span>
                <span className="font-mono font-semibold tabular-nums">
                  {Math.round(exportJob.progress * 100)}%
                </span>
              </div>
              <Progress value={Math.round(exportJob.progress * 100)} className="h-1.5" />
              <div className="flex items-center justify-between text-[10px] text-muted-foreground">
                <span className="font-mono tabular-nums">
                  {exportJob.preset === "mp4-pr-10mb"
                    ? "PR <10MB 预算"
                    : exportJob.preset === "gif-compact"
                      ? "紧凑动图 GIF"
                      : "原画 MP4"}
                </span>
                <Button
                  size="xs"
                  variant="outline"
                  className="h-5 px-2"
                  onClick={handleCancelExport}
                >
                  取消
                </Button>
              </div>
            </div>
          ) : (
            <>
              <Button
                size="sm"
                disabled={
                  keptSegments.length === 0 || (doc.exportPreset === "gif-compact" && gifTooLong)
                }
                onClick={() => void handleExportVideo(undefined, "copy")}
                className={cn(
                  "h-9 w-full justify-between px-3",
                  copiedFlash && "bg-positive text-primary-foreground hover:bg-positive",
                )}
              >
                <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
                  {copiedFlash ? (
                    <CheckIcon className="size-3.5 shrink-0" />
                  ) : (
                    <CopyIcon className="size-3.5 shrink-0" />
                  )}
                  <span className="truncate">
                    {copiedFlash
                      ? "已写入剪贴板 · 可粘贴/拖出"
                      : formatExportCtaLabel(doc.exportPreset)}
                  </span>
                </span>
                <Kbd className="shrink-0 border-current/25 bg-current/15 text-current">⌘C</Kbd>
              </Button>

              <div className="grid grid-cols-3 gap-1.5">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={
                    keptSegments.length === 0 || (doc.exportPreset === "gif-compact" && gifTooLong)
                  }
                  onClick={() => void handleExportVideo(undefined, "save")}
                >
                  <DownloadIcon data-icon="inline-start" className="size-3" />
                  <span>另存</span>
                </Button>
                <Button size="xs" variant="outline" onClick={() => void handleCopyVideoPath()}>
                  <Link2Icon data-icon="inline-start" className="size-3" />
                  <span>路径</span>
                </Button>
                <Button size="xs" variant="outline" onClick={() => void handleRevealInFinder()}>
                  <FolderOpenIcon data-icon="inline-start" className="size-3" />
                  <span>Finder</span>
                </Button>
              </div>

              <p className="text-[10px] leading-relaxed text-muted-foreground">
                ⌘C 复制视频文件（微信 / 飞书 / Finder 直接 ⌘V）；网页上传框请直接拖动上方文件卡片。
              </p>
            </>
          )}
        </div>
      </aside>
    </div>
  );
}
