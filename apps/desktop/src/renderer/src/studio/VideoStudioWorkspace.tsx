import {
  RECORDING_LIMITS,
  addCutSegment,
  canRedoHistory,
  canUndoHistory,
  computeEffectiveDurationMs,
  computeKeptSegments,
  createHistoryStack,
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
  ChevronLeftIcon,
  ChevronRightIcon,
  CommandIcon,
  CopyIcon,
  DownloadIcon,
  EyeIcon,
  PauseIcon,
  PencilIcon,
  PinIcon,
  PlayIcon,
  Redo2Icon,
  RotateCcwIcon,
  ScissorsIcon,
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
  type PointerEvent,
  type RefObject,
} from "react";
import type { CaptureItemSummary } from "../../../shared/ipc";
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
  readonly openQuickLook: () => Promise<void>;
}

export interface VideoStudioStateMeta {
  readonly isMuted: boolean;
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
}

type TimelineDragKind = "playhead" | "trim-start" | "trim-end";

interface ExportJobState {
  readonly jobId: string;
  readonly preset: VideoExportPreset;
  readonly progress: number;
  readonly stage?: string;
}

const AUTOSAVE_DEBOUNCE_MS = 500;

const EXPORT_PRESET_OPTIONS: readonly {
  readonly id: VideoExportPreset;
  readonly label: string;
  readonly shortLabel: string;
}[] = [
  { id: "mp4-original", label: "MP4 原画", shortLabel: "MP4 原画" },
  { id: "mp4-pr-10mb", label: "PR 压缩 (<10MB)", shortLabel: "PR <10MB" },
  { id: "gif-compact", label: "GIF (≤720px · 10fps)", shortLabel: "GIF" },
] as const;

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || target.isContentEditable;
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

export function VideoStudioWorkspace({
  item,
  initialDocument,
  onDocumentSaved,
  onOpenExtractedItem,
  onOpenCommandPalette,
  externalCommandRef,
  onStateMetaChange,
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
  const [exportJob, setExportJob] = useState<ExportJobState | null>(null);
  const [copiedFlash, setCopiedFlash] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const activeDragRef = useRef<{
    readonly kind: TimelineDragKind;
    readonly pointerId: number;
  } | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const copyFlashTimerRef = useRef<number | null>(null);
  const initialMountRef = useRef(true);
  const activeExportJobIdRef = useRef<string | null>(null);

  const keptSegments = useMemo(() => computeKeptSegments(doc), [doc]);
  const effectiveDurationMs = useMemo(() => computeEffectiveDurationMs(doc), [doc]);
  const edited = useMemo(() => hasVideoEdits(doc), [doc]);
  const gifTooLong = effectiveDurationMs > RECORDING_LIMITS.gifHardDurationMs;
  const gifWarnLong = !gifTooLong && effectiveDurationMs > RECORDING_LIMITS.gifWarnDurationMs;
  const hasAnyAudioTrack = Boolean(
    doc.source.hasSystemAudio || doc.source.hasMicAudio || item.hasSystemAudio || item.hasMicAudio,
  );

  // Notify parent App of video metadata for CommandPalette
  useEffect(() => {
    onStateMetaChange?.({
      isMuted: doc.audio.mute,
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
    onStateMetaChange,
  ]);

  // Keep <video> muted attribute in sync with project audio state
  useEffect(() => {
    const video = videoRef.current;
    if (video) {
      video.muted = doc.audio.mute;
    }
  }, [doc.audio.mute]);

  // Debounced non-destructive auto-save of VideoProjectDocument
  useEffect(() => {
    if (initialMountRef.current) {
      initialMountRef.current = false;
      return;
    }
    const desktop = window.desktop;
    if (!desktop) return;

    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
    }

    let cancelled = false;
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      setSaving(true);
      void desktop.studio
        .saveVideoDocument(item.id, doc)
        .then((res) => {
          if (cancelled) return;
          if (res.ok && res.item) {
            onDocumentSaved?.(res.item);
          }
        })
        .finally(() => {
          if (!cancelled) {
            setSaving(false);
          }
        });
    }, AUTOSAVE_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, [doc, item.id, onDocumentSaved]);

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
      setHistory((prev) => {
        const next = updater(prev.present);
        if (next === prev.present) return prev;
        return pushHistoryState(prev, next, coalesceKey ? { coalesceKey } : undefined);
      });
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

  // Playback rAF loop that respects trim bounds and automatically skips cutSegments dark zones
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
        // Check if playhead entered any cut segment and skip immediately past it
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

      rafId = window.requestAnimationFrame(tick);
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
    setHistory((prev) => undoHistory(prev));
  }, []);

  const handleRedo = useCallback(() => {
    setHistory((prev) => redoHistory(prev));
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
      toast("已设删减起点，移动播放头后再次点击完成中段删减");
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
      `已标记中段删减 ${formatDurationPrecise(startMs)} – ${formatDurationPrecise(endMs)}`,
    );
  }, [commitDoc, cutAnchorMs]);

  const handleResetEdits = useCallback(() => {
    setCutAnchorMs(null);
    commitDoc((prev) => {
      let next = setVideoTrim(prev, { startMs: 0, endMs: prev.source.durationMs });
      for (let i = next.cutSegments.length - 1; i >= 0; i--) {
        next = removeCutSegment(next, i);
      }
      return next;
    });
    toast("已重置首尾裁剪与中段删减");
  }, [commitDoc]);

  const handleToggleMute = useCallback(() => {
    commitDoc((prev) => setVideoMuted(prev, !prev.audio.mute));
  }, [commitDoc]);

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
          toast.success("已抽帧为静态截图并在 Studio 打开标注");
          onOpenExtractedItem?.(res.item);
        } else if (action === "pin") {
          toast.success("已将当前帧钉为置顶悬浮贴图");
        } else {
          toast.success("已复制当前帧图像至剪贴板");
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
      activeExportJobIdRef.current = jobId;
      setExportJob({ jobId, preset, progress: 0 });

      try {
        const result = await desktop.studio.exportVideo({
          itemId: item.id,
          preset,
          mode,
          document: currentDoc,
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
        if (mode === "copy") {
          setCopiedFlash(true);
          if (copyFlashTimerRef.current !== null) {
            window.clearTimeout(copyFlashTimerRef.current);
          }
          copyFlashTimerRef.current = window.setTimeout(() => {
            setCopiedFlash(false);
            copyFlashTimerRef.current = null;
          }, 1200);
          toast.success(
            result.byteSize
              ? `已导出并复制文件（${formatByteSizeCompact(result.byteSize)}）`
              : "已导出并复制文件至剪贴板",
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
    [exportJob, item.id],
  );

  const handleCancelExport = useCallback(async () => {
    if (!exportJob) return;
    await window.desktop?.studio.cancelExport(exportJob.jobId);
  }, [exportJob]);

  const handleCopyVideoPath = useCallback(async () => {
    const desktop = window.desktop;
    if (!desktop) return;
    const res = await desktop.studio.copyPath(item.id, "path");
    if (res.ok) {
      toast.success("已复制视频本地路径");
    } else {
      toast.error("复制路径失败");
    }
  }, [item.id]);

  const handleOpenQuickLook = useCallback(async () => {
    const desktop = window.desktop;
    if (!desktop) return;
    const res = await desktop.studio.openQuickLook(item.id);
    if (!res.ok) {
      toast.error(res.error ?? "无法打开 QuickLook 预览");
    }
  }, [item.id]);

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
      openQuickLook: handleOpenQuickLook,
    }),
    [
      handleCopyVideoPath,
      handleExportVideo,
      handleExtractFrame,
      handleOpenQuickLook,
      handleSetTrimEndAtPlayhead,
      handleSetTrimStartAtPlayhead,
      handleToggleCutAnchor,
      handleToggleMute,
      handleTogglePlay,
    ],
  );

  // Keyboard shortcuts inside VideoStudioWorkspace
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isEditableElement(event.target)) return;

      const meta = event.metaKey || event.ctrlKey;
      const lower = event.key.toLowerCase();

      if (meta && lower === "k") {
        event.preventDefault();
        onOpenCommandPalette();
        return;
      }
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
      if (event.key === "Escape" && cutAnchorMs !== null) {
        event.preventDefault();
        setCutAnchorMs(null);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    cutAnchorMs,
    handleExportVideo,
    handleRedo,
    handleSetTrimEndAtPlayhead,
    handleSetTrimStartAtPlayhead,
    handleStepFrame,
    handleToggleCutAnchor,
    handleTogglePlay,
    handleUndo,
    onOpenCommandPalette,
  ]);

  // Single-track Timeline pointer-capture scrubbing & trim handles
  const clientXToMs = useCallback(
    (clientX: number): number => {
      const track = trackRef.current;
      if (!track || durationMs <= 0) return 0;
      const rect = track.getBoundingClientRect();
      if (rect.width <= 0) return 0;
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      return Math.round(ratio * durationMs);
    },
    [durationMs],
  );

  const applyTimelineDrag = useCallback(
    (kind: TimelineDragKind, clientX: number) => {
      const nextMs = clientXToMs(clientX);
      if (kind === "playhead") {
        seekToMs(nextMs);
        return;
      }
      if (kind === "trim-start") {
        commitDoc(
          (prev) =>
            setVideoTrim(prev, {
              startMs: Math.min(nextMs, prev.trim.endMs - 100),
              endMs: prev.trim.endMs,
            }),
          "trim-start",
        );
        seekToMs(Math.min(nextMs, docRef.current.trim.endMs));
        return;
      }
      commitDoc(
        (prev) =>
          setVideoTrim(prev, {
            startMs: prev.trim.startMs,
            endMs: Math.max(nextMs, prev.trim.startMs + 100),
          }),
        "trim-end",
      );
      seekToMs(Math.max(nextMs, docRef.current.trim.startMs));
    },
    [clientXToMs, commitDoc, seekToMs],
  );

  const startTimelineDrag = useCallback(
    (kind: TimelineDragKind, event: PointerEvent<HTMLElement>) => {
      if (event.button !== 0 || durationMs <= 0) return;
      event.stopPropagation();
      if (isPlaying && videoRef.current) {
        videoRef.current.pause();
        setIsPlaying(false);
      }
      try {
        trackRef.current?.setPointerCapture(event.pointerId);
      } catch {
        // Ignore synthetic pointer events
      }
      activeDragRef.current = { kind, pointerId: event.pointerId };
      applyTimelineDrag(kind, event.clientX);
    },
    [applyTimelineDrag, durationMs, isPlaying],
  );

  const handleTrackPointerMove = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      const active = activeDragRef.current;
      if (!active || active.pointerId !== event.pointerId) return;
      applyTimelineDrag(active.kind, event.clientX);
    },
    [applyTimelineDrag],
  );

  const handleTrackPointerEnd = useCallback((event: PointerEvent<HTMLDivElement>) => {
    const active = activeDragRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    activeDragRef.current = null;
    try {
      if (trackRef.current?.hasPointerCapture(event.pointerId)) {
        trackRef.current.releasePointerCapture(event.pointerId);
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

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background text-foreground">
      {/* 48px Restrained Top Rail — Strictly 4 Tool Groups (No Crop / Speed / Frame / Video Annotations) */}
      <div className="@container flex h-12 shrink-0 items-center justify-between gap-2 border-b bg-card px-2.5">
        {/* Group 1: Undo / Redo */}
        <div className="flex shrink-0 items-center gap-1 whitespace-nowrap">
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
              <Kbd>⌘⇧Z</Kbd>
            </TooltipContent>
          </Tooltip>
        </div>

        {/* Group 2: Trim + Mid-Segment Cut */}
        <div className="flex shrink-0 items-center gap-1 rounded-xl border bg-muted/70 p-0.5 whitespace-nowrap">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={handleSetTrimStartAtPlayhead}
                  className="h-6.5 px-2 text-xs"
                >
                  <SkipBackIcon data-icon="inline-start" className="size-3" />
                  <span className="hidden @[740px]:inline">设起点</span>
                  <Kbd>I</Kbd>
                </Button>
              }
            />
            <TooltipContent>
              <span>将播放头设为首部裁剪起点</span>
              <Kbd>I</Kbd>
            </TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={handleSetTrimEndAtPlayhead}
                  className="h-6.5 px-2 text-xs"
                >
                  <SkipForwardIcon data-icon="inline-start" className="size-3" />
                  <span className="hidden @[740px]:inline">设终点</span>
                  <Kbd>O</Kbd>
                </Button>
              }
            />
            <TooltipContent>
              <span>将播放头设为尾部裁剪终点</span>
              <Kbd>O</Kbd>
            </TooltipContent>
          </Tooltip>

          <Separator orientation="vertical" className="h-4 shrink-0" />

          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant={cutAnchorMs !== null ? "secondary" : "ghost"}
                  size="xs"
                  onClick={handleToggleCutAnchor}
                  className={cn(
                    "h-6.5 px-2 text-xs",
                    cutAnchorMs !== null && "border border-warning/50 text-warning",
                  )}
                >
                  <ScissorsIcon data-icon="inline-start" className="size-3" />
                  <span>{cutAnchorMs !== null ? "完成删减段" : "中段删减"}</span>
                  {doc.cutSegments.length > 0 && cutAnchorMs === null ? (
                    <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                      {doc.cutSegments.length}
                    </span>
                  ) : null}
                  <Kbd>C</Kbd>
                </Button>
              }
            />
            <TooltipContent>
              <span>点击两次标记并物理切除中段区间</span>
              <Kbd>C</Kbd>
            </TooltipContent>
          </Tooltip>

          {cutAnchorMs !== null ? (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="取消标记删减段"
              onClick={() => setCutAnchorMs(null)}
            >
              <XIcon className="size-3" />
            </Button>
          ) : edited ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label="重置裁剪"
                    onClick={handleResetEdits}
                  >
                    <RotateCcwIcon className="size-3" />
                  </Button>
                }
              />
              <TooltipContent>重置全部裁剪与删减</TooltipContent>
            </Tooltip>
          ) : null}
        </div>

        {/* Group 3 & 4: One-Click Mute + Extract Frame Dropdown + ⌘K */}
        <div className="flex shrink-0 items-center gap-1 whitespace-nowrap">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant={doc.audio.mute ? "secondary" : "outline"}
                  size="xs"
                  onClick={handleToggleMute}
                  className={cn(doc.audio.mute && "border-warning/50 text-warning")}
                >
                  {doc.audio.mute ? (
                    <VolumeXIcon data-icon="inline-start" className="size-3.5" />
                  ) : (
                    <Volume2Icon data-icon="inline-start" className="size-3.5" />
                  )}
                  <span className="hidden @[720px]:inline">
                    {doc.audio.mute ? "已静音" : hasAnyAudioTrack ? "一键静音" : "无音轨"}
                  </span>
                </Button>
              }
            />
            <TooltipContent>
              {doc.audio.mute ? "取消静音（导出将恢复原音轨）" : "一键静音（导出物理移除音轨）"}
            </TooltipContent>
          </Tooltip>

          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button variant="outline" size="xs" disabled={extractingFrame}>
                  {extractingFrame ? (
                    <Spinner className="size-3" />
                  ) : (
                    <CameraIcon data-icon="inline-start" className="size-3.5" />
                  )}
                  <span className="hidden @[760px]:inline">抽帧截图</span>
                  <ChevronDownIcon data-icon="inline-end" className="size-3" />
                </Button>
              }
            />
            <DropdownMenuContent align="end" className="w-48">
              <DropdownMenuGroup>
                <DropdownMenuItem onClick={() => void handleExtractFrame("studio")}>
                  <PencilIcon className="size-3.5" />
                  <span>在 Studio 打开标注</span>
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => void handleExtractFrame("pin")}>
                  <PinIcon className="size-3.5" />
                  <span>钉为悬浮贴图 (Pin)</span>
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => void handleExtractFrame("copy")}>
                  <CopyIcon className="size-3.5" />
                  <span>复制当前帧图像</span>
                </DropdownMenuItem>
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>

          <Separator orientation="vertical" className="mx-0.5 h-4 shrink-0" />

          <Button
            variant="outline"
            size="xs"
            onClick={onOpenCommandPalette}
            aria-label="打开命令面板"
          >
            <CommandIcon data-icon="inline-start" className="size-3" />
            <Kbd>⌘K</Kbd>
          </Button>
        </div>
      </div>

      {/* Dotted Stage: Video Player / Animated GIF / Graceful Poster + QuickLook Fallback */}
      <main
        className="relative flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-3 overflow-hidden p-5"
        style={{
          backgroundImage: "radial-gradient(var(--dot-grid) 1px, transparent 1px)",
          backgroundSize: "16px 16px",
        }}
      >
        <div className="relative flex max-h-full max-w-full flex-col items-center justify-center overflow-hidden rounded-xl border border-border bg-card shadow-[var(--shadow-overlay)]">
          {isGif ? (
            <img
              src={isPlaying ? mediaSrc : posterSrc}
              alt={`Recording ${item.width}x${item.height}`}
              onClick={handleTogglePlay}
              className="max-h-[calc(100vh-260px)] max-w-full cursor-pointer object-contain select-none"
            />
          ) : videoPlayable && mediaSrc ? (
            <video
              ref={videoRef}
              src={mediaSrc}
              poster={posterSrc}
              muted={doc.audio.mute}
              playsInline
              preload="metadata"
              onClick={handleTogglePlay}
              onLoadedMetadata={() => {
                if (videoRef.current && docRef.current.trim.startMs > 0) {
                  videoRef.current.currentTime = docRef.current.trim.startMs / 1000;
                }
              }}
              onError={() => {
                setIsPlaying(false);
                setVideoPlayable(false);
              }}
              className="max-h-[calc(100vh-260px)] max-w-full cursor-pointer bg-background object-contain select-none"
            />
          ) : (
            /* Graceful Poster Fallback (never a black box or dead error) */
            <div className="relative flex flex-col items-center justify-center bg-background">
              <img
                src={posterSrc}
                alt={`Recording poster ${item.width}x${item.height}`}
                className="max-h-[calc(100vh-300px)] max-w-full object-contain select-none"
              />
              <div className="flex w-full items-center justify-between gap-3 border-t border-border bg-card px-3 py-2 text-xs">
                <div className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                  <AlertTriangleIcon className="size-3.5 shrink-0 text-warning" />
                  <span className="min-w-0 truncate">
                    内置解码器暂不支持此视频流，时间轴剪辑与原生导出仍完整可用
                  </span>
                </div>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => void handleOpenQuickLook()}
                  className="shrink-0"
                >
                  <EyeIcon data-icon="inline-start" className="size-3" />
                  <span>QuickLook 预览</span>
                </Button>
              </div>
            </div>
          )}

          {/* Subtle Muted Indicator Badge on Stage */}
          {doc.audio.mute ? (
            <span className="pointer-events-none absolute top-2 right-2 inline-flex items-center gap-1 rounded-sm bg-optical-pill px-1.5 py-0.5 text-[10px] font-medium text-optical-pill-foreground">
              <VolumeXIcon className="size-2.5 shrink-0" />
              <span>已静音</span>
            </span>
          ) : null}
        </div>
      </main>

      {/* 72px Single-Track Precision Timeline (Trim Handles + Cut Hatched Zones + Scrubbing) */}
      <section
        aria-label="视频单轨时间轴"
        className="flex h-[72px] shrink-0 flex-col justify-between gap-1.5 border-t bg-card px-3 py-2 select-none"
      >
        {/* Top Row: Transport + Playhead Readout + Cut Segment Removers + Net Duration */}
        <div className="flex min-w-0 items-center justify-between gap-2">
          <div className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              variant="outline"
              size="icon-xs"
              aria-label={isPlaying ? "暂停 (Space)" : "播放 (Space)"}
              title={isPlaying ? "暂停 (Space)" : "播放 (Space)"}
              disabled={!isGif && !videoPlayable}
              onClick={handleTogglePlay}
            >
              {isPlaying ? (
                <PauseIcon className="size-3 fill-current" />
              ) : (
                <PlayIcon className="size-3 fill-current" />
              )}
            </Button>

            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="上一帧 (,)"
              title={`上一帧 (,) · -${frameStepMs}ms`}
              onClick={() => handleStepFrame(-1)}
            >
              <ChevronLeftIcon className="size-3.5" />
            </Button>

            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="下一帧 (.)"
              title={`下一帧 (.) · +${frameStepMs}ms`}
              onClick={() => handleStepFrame(1)}
            >
              <ChevronRightIcon className="size-3.5" />
            </Button>

            <span className="ml-1 font-mono text-[11px] font-medium text-foreground tabular-nums">
              {formatDurationPrecise(playheadMs)}
            </span>
            <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
              / {formatDurationPrecise(durationMs)}
            </span>

            {!isGif && videoPlayable ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label="QuickLook 原生预览"
                      onClick={() => void handleOpenQuickLook()}
                      className="ml-1 text-muted-foreground"
                    >
                      <EyeIcon className="size-3" />
                    </Button>
                  }
                />
                <TooltipContent>使用 macOS QuickLook 预览</TooltipContent>
              </Tooltip>
            ) : null}
          </div>

          {/* Cut Segment Quick-Remove Chips */}
          {doc.cutSegments.length > 0 ? (
            <div className="flex min-w-0 items-center gap-1 overflow-x-auto">
              {doc.cutSegments.map((seg, index) => (
                <span
                  key={`${seg.startMs}-${seg.endMs}`}
                  className="inline-flex h-5 shrink-0 items-center gap-1 rounded-sm border border-border bg-muted px-1.5 font-mono text-[10px] text-muted-foreground tabular-nums"
                >
                  <ScissorsIcon className="size-2.5 shrink-0 text-destructive" />
                  <span>
                    {formatDurationPrecise(seg.startMs)}–{formatDurationPrecise(seg.endMs)}
                  </span>
                  <button
                    type="button"
                    aria-label={`移除删减段 ${index + 1}`}
                    onClick={() => commitDoc((prev) => removeCutSegment(prev, index))}
                    className="inline-flex size-3.5 items-center justify-center rounded-xs text-muted-foreground hover:bg-card hover:text-foreground"
                  >
                    <XIcon className="size-2.5" />
                  </button>
                </span>
              ))}
            </div>
          ) : null}

          <div className="flex shrink-0 items-center gap-1.5 font-mono text-[11px] tabular-nums">
            <span className="text-muted-foreground">净时长</span>
            <span className="font-medium text-foreground">
              {formatDurationPrecise(effectiveDurationMs)}
            </span>
            {keptSegments.length > 1 ? (
              <span className="text-muted-foreground">· {keptSegments.length} 段</span>
            ) : null}
          </div>
        </div>

        {/* Single-Track Scrubbing & Trim Rail */}
        <div
          ref={trackRef}
          role="slider"
          tabIndex={0}
          aria-label="时间轴播放进度"
          aria-valuemin={0}
          aria-valuemax={durationMs}
          aria-valuenow={playheadMs}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft") {
              e.preventDefault();
              seekToMs(playheadRef.current - (e.shiftKey ? 1000 : frameStepMs));
            } else if (e.key === "ArrowRight") {
              e.preventDefault();
              seekToMs(playheadRef.current + (e.shiftKey ? 1000 : frameStepMs));
            }
          }}
          onPointerDown={(e) => startTimelineDrag("playhead", e)}
          onPointerMove={handleTrackPointerMove}
          onPointerUp={handleTrackPointerEnd}
          onPointerCancel={handleTrackPointerEnd}
          className="relative h-7 w-full cursor-pointer overflow-hidden rounded-md border border-border bg-muted"
        >
          {/* Dimmed Trimmed-Out Left & Right Regions */}
          {trimStartPct > 0 ? (
            <div
              className="pointer-events-none absolute inset-y-0 left-0 bg-background/75"
              style={{ width: `${trimStartPct}%` }}
            />
          ) : null}
          {trimEndPct < 100 ? (
            <div
              className="pointer-events-none absolute inset-y-0 right-0 bg-background/75"
              style={{ width: `${100 - trimEndPct}%` }}
            />
          ) : null}

          {/* Active Kept Trim Span Border */}
          <div
            className="pointer-events-none absolute inset-y-0 border-y-2 border-foreground/75 bg-secondary/50"
            style={{
              left: `${trimStartPct}%`,
              width: `${Math.max(0, trimEndPct - trimStartPct)}%`,
            }}
          />

          {/* Diagonal-Hatched Cut Segments Dark Zones */}
          {doc.cutSegments.map((seg, index) => {
            const leftPct = toPercent(seg.startMs);
            const widthPct = Math.max(0.5, toPercent(seg.endMs) - leftPct);
            return (
              <div
                key={`${seg.startMs}-${seg.endMs}`}
                title={`中段删减 ${formatDurationPrecise(seg.startMs)} – ${formatDurationPrecise(seg.endMs)}（点击右上角 × 移除）`}
                className="snap-cut-hatch group/cut absolute inset-y-0 border-x border-destructive/60 bg-background/85"
                style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
              >
                <button
                  type="button"
                  aria-label={`删除中段删减 ${index + 1}`}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    commitDoc((prev) => removeCutSegment(prev, index));
                  }}
                  className="absolute top-0.5 right-0.5 inline-flex size-3.5 items-center justify-center rounded-xs bg-popover/95 text-muted-foreground opacity-0 shadow-[var(--shadow-card)] transition-opacity group-hover/cut:opacity-100 hover:text-destructive focus-visible:opacity-100"
                >
                  <XIcon className="size-2.5" />
                </button>
              </div>
            );
          })}

          {/* Pending Cut-In Preview Highlight */}
          {pendingCutStartPct !== null && pendingCutEndPct !== null ? (
            <div
              className="pointer-events-none absolute inset-y-0 border-x border-dashed border-warning bg-warning-soft"
              style={{
                left: `${pendingCutStartPct}%`,
                width: `${Math.max(0.5, pendingCutEndPct - pendingCutStartPct)}%`,
              }}
            />
          ) : null}

          {/* Left Trim Handle */}
          <button
            type="button"
            aria-label="拖动裁剪起点"
            title={`起点 ${formatDurationPrecise(doc.trim.startMs)}`}
            onPointerDown={(e) => startTimelineDrag("trim-start", e)}
            style={{ left: `${trimStartPct}%` }}
            className="absolute inset-y-0 z-10 flex w-2.5 -translate-x-1/2 cursor-ew-resize items-center justify-center rounded-xs bg-foreground text-background shadow-[var(--shadow-card)]"
          >
            <span className="h-3 w-0.5 rounded-full bg-background/70" />
          </button>

          {/* Right Trim Handle */}
          <button
            type="button"
            aria-label="拖动裁剪终点"
            title={`终点 ${formatDurationPrecise(doc.trim.endMs)}`}
            onPointerDown={(e) => startTimelineDrag("trim-end", e)}
            style={{ left: `${trimEndPct}%` }}
            className="absolute inset-y-0 z-10 flex w-2.5 -translate-x-1/2 cursor-ew-resize items-center justify-center rounded-xs bg-foreground text-background shadow-[var(--shadow-card)]"
          >
            <span className="h-3 w-0.5 rounded-full bg-background/70" />
          </button>

          {/* Playhead Needle */}
          <div
            className="pointer-events-none absolute inset-y-0 z-20 w-0.5 -translate-x-1/2 bg-foreground"
            style={{ left: `${playheadPct}%` }}
          >
            <span className="absolute -top-0.5 left-1/2 size-2 -translate-x-1/2 rotate-45 rounded-[1px] bg-foreground" />
          </div>
        </div>
      </section>

      {/* 36px Bottom Export Rail: 3-Tier Preset + Save ⌘S + Export & Copy File ⌘C + Progress */}
      <footer className="flex h-9 shrink-0 items-center justify-between gap-2 border-t bg-card px-3">
        {/* Left: Technical Readout or Active Cancellable Export Progress */}
        <div className="flex min-w-0 items-center gap-2">
          {exportJob ? (
            <div className="flex min-w-0 items-center gap-2">
              <Spinner className="size-3 shrink-0 text-muted-foreground" />
              <div className="w-24 shrink-0">
                <Progress value={Math.round(exportJob.progress * 100)} className="gap-0" />
              </div>
              <span className="font-mono text-[11px] text-foreground tabular-nums">
                {Math.round(exportJob.progress * 100)}%
              </span>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => void handleCancelExport()}
                className="h-5 px-1.5 text-[11px] text-muted-foreground hover:text-destructive"
              >
                取消
              </Button>
            </div>
          ) : (
            <>
              <span className="min-w-0 truncate font-mono text-[11px] text-muted-foreground tabular-nums">
                {item.width} × {item.height} · {fps}fps · {formatByteSizeCompact(item.byteSize)}
              </span>

              {saving ? (
                <Badge variant="secondary" className="shrink-0 font-mono text-[10px]">
                  保存中
                </Badge>
              ) : null}

              {gifTooLong ? (
                <Badge
                  variant="warning"
                  title="GIF 仅支持 30 秒以内片段，请先裁剪后再选 GIF"
                  className="hidden shrink-0 text-[10px] sm:inline-flex"
                >
                  超 30s 禁用 GIF
                </Badge>
              ) : gifWarnLong && doc.exportPreset === "gif-compact" ? (
                <Badge variant="warning" className="hidden shrink-0 text-[10px] sm:inline-flex">
                  超 15s GIF 体积较大
                </Badge>
              ) : null}
            </>
          )}
        </div>

        {/* Right: 3-Tier Export Preset Switcher + Save + Export & Copy */}
        <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
          <div
            role="radiogroup"
            aria-label="导出预设档位"
            className="inline-flex shrink-0 items-center gap-0.5 rounded-md border bg-muted p-0.5"
          >
            {EXPORT_PRESET_OPTIONS.map((opt) => {
              const active = doc.exportPreset === opt.id;
              const disabled = opt.id === "gif-compact" && gifTooLong;
              return (
                <Tooltip key={opt.id}>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        role="radio"
                        aria-checked={active}
                        disabled={disabled}
                        onClick={() => handleSelectExportPreset(opt.id)}
                        className={cn(
                          "h-5 shrink-0 rounded-xs px-1.5 font-mono text-[10.5px] font-medium whitespace-nowrap transition-colors disabled:pointer-events-none disabled:opacity-45",
                          active
                            ? "bg-card text-foreground shadow-[var(--shadow-btn-secondary)]"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {opt.shortLabel}
                      </button>
                    }
                  />
                  <TooltipContent>
                    {disabled ? "净时长超过 30s，请先在时间轴裁剪至 30s 以内再导出 GIF" : opt.label}
                  </TooltipContent>
                </Tooltip>
              );
            })}
          </div>

          <Button
            size="xs"
            variant="outline"
            disabled={Boolean(exportJob)}
            onClick={() => void handleExportVideo(undefined, "save")}
          >
            <DownloadIcon data-icon="inline-start" className="size-3" />
            <span>保存</span>
            <Kbd>⌘S</Kbd>
          </Button>

          <Button
            size="xs"
            disabled={Boolean(exportJob)}
            onClick={() => void handleExportVideo(undefined, "copy")}
            className={cn(copiedFlash && "bg-positive text-primary-foreground hover:bg-positive")}
          >
            {copiedFlash ? (
              <CheckIcon data-icon="inline-start" className="size-3" />
            ) : (
              <CopyIcon data-icon="inline-start" className="size-3" />
            )}
            <span>{copiedFlash ? "已复制文件" : "导出并复制文件"}</span>
            <Kbd className="border-current/25 bg-current/15 text-current">⌘C</Kbd>
          </Button>
        </div>
      </footer>
    </div>
  );
}
