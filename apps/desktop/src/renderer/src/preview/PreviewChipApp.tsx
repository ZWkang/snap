import { RECORDING_LIMITS, isGifAsset, isVideoAsset } from "@snap/core";
import {
  Badge,
  Button,
  MotionProvider,
  Progress,
  Spinner,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@snap/design";
import {
  AlertTriangleIcon,
  CheckIcon,
  FilmIcon,
  FolderOpenIcon,
  Link2Icon,
  Minimize2Icon,
  PencilIcon,
  PinIcon,
  PlayIcon,
  ScanTextIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import type { PreviewChipAction, PreviewChipPayload } from "../../../shared/ipc";
import { formatByteSizeCompact, formatDurationClock } from "../lib/format-media";
import { PLATFORM_LABELS } from "../lib/platform";
import { useAppTheme } from "../lib/use-app-theme";

const IMAGE_AUTO_DISMISS_MS = 4000;
const VIDEO_AUTO_DISMISS_MS = RECORDING_LIMITS.previewChipDurationMs;
const HOVER_VIDEO_DELAY_MS = RECORDING_LIMITS.previewChipHoverVideoDelayMs;

const HONEST_VIDEO_DELIVERY_TOOLTIP = PLATFORM_LABELS.previewPasteHint;

function resolveVideoBadgeText(rawBadgeText: string): string {
  const trimmed = rawBadgeText.trim();
  if (!trimmed || trimmed === "已保存" || trimmed === "已复制") {
    return "已存 · 可粘贴/拖出";
  }
  return trimmed;
}

export function PreviewChipApp() {
  useAppTheme();

  const [payload, setPayload] = useState<PreviewChipPayload | null>(null);
  const [showRevision, setShowRevision] = useState(0);
  const [hoverPreviewActive, setHoverPreviewActive] = useState(false);
  const [videoPlaybackError, setVideoPlaybackError] = useState(false);
  const [copiedPathFlash, setCopiedPathFlash] = useState(false);
  const [liveJobProgress, setLiveJobProgress] = useState<number | null>(null);

  const progressBarRef = useRef<HTMLDivElement | null>(null);
  const hoveredRef = useRef(false);
  const lockedRef = useRef(false);
  const dismissedRef = useRef(false);
  const hoverTimerRef = useRef<number | null>(null);
  const copyFlashTimerRef = useRef<number | null>(null);
  const activeJobIdRef = useRef<string | null>(null);

  const clearHoverTimer = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }, []);

  const dismiss = useCallback(() => {
    if (dismissedRef.current) return;
    dismissedRef.current = true;
    clearHoverTimer();
    setHoverPreviewActive(false);
    void window.desktop?.preview.dismiss();
  }, [clearHoverTimer]);

  const performAction = useCallback(
    (action: PreviewChipAction) => {
      if (!payload) return;
      if (action === "copy-path") {
        setCopiedPathFlash(true);
        if (copyFlashTimerRef.current !== null) {
          window.clearTimeout(copyFlashTimerRef.current);
        }
        copyFlashTimerRef.current = window.setTimeout(() => {
          setCopiedPathFlash(false);
          copyFlashTimerRef.current = null;
        }, 1000);
        void window.desktop?.preview.performAction(payload.item.id, action);
        return;
      }

      if (action === "compress-pr" || action === "convert-gif") {
        lockedRef.current = true;
        clearHoverTimer();
        setHoverPreviewActive(false);
        void window.desktop?.preview.performAction(payload.item.id, action);
        return;
      }

      dismissedRef.current = true;
      clearHoverTimer();
      setHoverPreviewActive(false);
      void window.desktop?.preview.performAction(payload.item.id, action);
    },
    [clearHoverTimer, payload],
  );

  // Listen for preview chip payloads and pull active payload on mount to prevent did-finish-load race
  useEffect(() => {
    const desktop = window.desktop;
    if (!desktop) return;

    let cancelled = false;
    let receivedLiveShow = false;

    const applyPayload = (nextPayload: PreviewChipPayload) => {
      clearHoverTimer();
      lockedRef.current = false;
      dismissedRef.current = false;
      activeJobIdRef.current = nextPayload.finalizingJob?.jobId ?? null;
      setLiveJobProgress(nextPayload.finalizingJob?.progress ?? null);
      setHoverPreviewActive(false);
      setVideoPlaybackError(false);
      setCopiedPathFlash(false);
      setPayload(nextPayload);
      setShowRevision((prev) => prev + 1);
    };

    const unsubShow = desktop.preview.onShow((nextPayload) => {
      receivedLiveShow = true;
      applyPayload(nextPayload);
    });

    const unsubProgress = desktop.studio.onExportProgress((event) => {
      if (activeJobIdRef.current && event.jobId === activeJobIdRef.current) {
        if (event.status === "running") {
          setLiveJobProgress(Math.min(1, Math.max(0, event.progress)));
        }
      }
    });

    void desktop.preview
      .getPayload()
      .then((initialPayload) => {
        if (!cancelled && !receivedLiveShow && initialPayload) {
          applyPayload(initialPayload);
        }
      })
      .catch(() => {
        // Ignore if preview pull is unavailable in browser preview
      });

    return () => {
      cancelled = true;
      unsubShow();
      unsubProgress();
      clearHoverTimer();
      if (copyFlashTimerRef.current !== null) {
        window.clearTimeout(copyFlashTimerRef.current);
        copyFlashTimerRef.current = null;
      }
    };
  }, [clearHoverTimer]);

  const effectiveMediaKind = payload?.mediaKind ?? payload?.item.mediaKind;
  const isVideo = Boolean(payload && isVideoAsset(effectiveMediaKind));
  const isGif = Boolean(payload && isGifAsset(effectiveMediaKind));
  const finalizingJob = payload?.finalizingJob ?? null;
  const autoDismissMs = isVideo ? VIDEO_AUTO_DISMISS_MS : IMAGE_AUTO_DISMISS_MS;

  // Countdown bar (4s for images, 8s for video/GIF) that pauses while hovered, dragging, or finalizing
  useEffect(() => {
    if (!payload || finalizingJob) return;

    let remainingMs = autoDismissMs;
    let lastTimestamp = performance.now();
    let rafId = 0;

    if (progressBarRef.current) {
      progressBarRef.current.style.transform = "scaleX(1)";
    }

    const tick = (now: number) => {
      const dt = Math.max(0, now - lastTimestamp);
      lastTimestamp = now;

      if (!hoveredRef.current && !lockedRef.current && !dismissedRef.current) {
        remainingMs = Math.max(0, remainingMs - dt);
        const ratio = remainingMs / autoDismissMs;
        if (progressBarRef.current) {
          progressBarRef.current.style.transform = `scaleX(${ratio})`;
        }

        if (remainingMs <= 0) {
          dismiss();
          return;
        }
      }

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [autoDismissMs, dismiss, finalizingJob, payload, showRevision]);

  // Allow Esc to dismiss chip if focused
  useEffect(() => {
    if (!payload) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        dismiss();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [dismiss, payload]);

  function handleDragStart(event: DragEvent<HTMLDivElement>) {
    if (!payload) return;
    event.preventDefault();
    lockedRef.current = true;
    clearHoverTimer();
    setHoverPreviewActive(false);
    window.desktop?.preview.startDrag(payload.item.id);
  }

  function handleThumbKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      performAction("studio");
    }
  }

  function handleThumbPointerEnter() {
    if (!isVideo || videoPlaybackError) return;
    clearHoverTimer();
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = null;
      setHoverPreviewActive(true);
    }, HOVER_VIDEO_DELAY_MS);
  }

  function handleThumbPointerLeave() {
    clearHoverTimer();
    setHoverPreviewActive(false);
  }

  if (!payload) {
    return null;
  }

  // Finalizing / Transcoding In-Place Compact Progress Capsule
  if (finalizingJob) {
    const progress = liveJobProgress ?? finalizingJob.progress;
    const percent = progress !== null ? Math.round(Math.min(1, Math.max(0, progress)) * 100) : null;
    const cancellable = finalizingJob.cancellable !== false;

    return (
      <MotionProvider>
        <div className="fixed inset-0 flex items-end justify-center overflow-hidden p-2 select-none">
          <div className="flex w-[264px] max-w-full flex-col gap-2 rounded-xl bg-popover p-2.5 text-popover-foreground shadow-[var(--shadow-overlay)]">
            <div className="flex min-w-0 items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <Spinner className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 truncate text-xs font-medium text-foreground">
                  {finalizingJob.label}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                  {percent !== null ? `${percent}%` : "处理中"}
                </span>
                {cancellable ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => void window.desktop?.studio.cancelExport(finalizingJob.jobId)}
                    className="h-5 px-1.5 text-[11px] text-muted-foreground hover:text-destructive"
                  >
                    取消
                  </Button>
                ) : null}
              </div>
            </div>
            <Progress value={percent ?? 35} className="gap-0" />
          </div>
        </div>
      </MotionProvider>
    );
  }

  const posterSrc = payload.posterUrl ?? payload.item.posterUrl ?? payload.item.imageUrl;
  const mediaSrc = payload.mediaUrl ?? payload.item.mediaUrl ?? payload.item.imageUrl;
  const durationMs = payload.durationMs ?? payload.item.durationMs ?? 0;
  const byteSize = payload.item.byteSize;

  const needsPrCompression = !isGif && isVideo && byteSize > RECORDING_LIMITS.prMaxBytes;
  const canQuickGif =
    !isGif &&
    isVideo &&
    byteSize <= RECORDING_LIMITS.prMaxBytes &&
    durationMs > 0 &&
    durationMs <= RECORDING_LIMITS.gifHardDurationMs;

  const metaLabel = isVideo
    ? `${payload.item.width}×${payload.item.height} · ${formatDurationClock(durationMs)} · ${formatByteSizeCompact(byteSize)}`
    : `${payload.item.width}×${payload.item.height} · ${formatByteSizeCompact(byteSize)}`;

  const badgeLabel = isVideo ? resolveVideoBadgeText(payload.badgeText) : payload.badgeText;
  const badgeVariant = payload.badgeTone ?? "positive";
  const badgeTooltip = payload.badgeDetail ?? (isVideo ? HONEST_VIDEO_DELIVERY_TOOLTIP : null);

  return (
    <MotionProvider>
      <TooltipProvider delay={200}>
        <div className="fixed inset-0 flex items-center justify-center overflow-hidden p-2 select-none">
          <div
            onPointerEnter={() => {
              hoveredRef.current = true;
            }}
            onPointerLeave={() => {
              hoveredRef.current = false;
            }}
            className="flex w-[264px] max-w-full flex-col gap-1.5 rounded-xl bg-popover p-2 text-popover-foreground shadow-[var(--shadow-overlay)]"
          >
            {/* Draggable & clickable thumbnail preview */}
            <div
              role="button"
              tabIndex={0}
              draggable
              aria-label={
                isVideo
                  ? "打开 Studio 轻剪辑或按住拖拽分享录屏"
                  : "打开 Studio 编辑或按住拖拽分享截图"
              }
              title={
                isVideo
                  ? `${HONEST_VIDEO_DELIVERY_TOOLTIP}（点击进 Studio 轻剪辑）`
                  : "点击进 Studio 编辑，按住直接拖出 PNG 文件"
              }
              onDragStart={handleDragStart}
              onClick={() => performAction("studio")}
              onKeyDown={handleThumbKeyDown}
              onPointerEnter={handleThumbPointerEnter}
              onPointerLeave={handleThumbPointerLeave}
              className="relative flex h-[104px] w-full cursor-grab items-center justify-center overflow-hidden rounded-sm border border-border bg-background outline-none focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing"
            >
              {isVideo && hoverPreviewActive && !videoPlaybackError ? (
                isGif ? (
                  <img
                    src={mediaSrc}
                    alt=""
                    draggable={false}
                    className="pointer-events-none h-full w-full object-contain select-none"
                  />
                ) : (
                  <video
                    src={mediaSrc}
                    poster={posterSrc}
                    autoPlay
                    muted
                    loop
                    playsInline
                    preload="auto"
                    onError={() => {
                      setVideoPlaybackError(true);
                      setHoverPreviewActive(false);
                    }}
                    className="pointer-events-none h-full w-full object-contain select-none"
                  />
                )
              ) : (
                <img
                  src={posterSrc}
                  alt=""
                  draggable={false}
                  className="pointer-events-none h-full w-full object-contain select-none"
                />
              )}

              {/* Bottom-left 18px Optical Duration Badge for Video / GIF */}
              {isVideo ? (
                <span className="pointer-events-none absolute bottom-1.5 left-1.5 inline-flex h-[18px] items-center gap-1 rounded-sm bg-optical-pill px-1.5 font-mono text-[10px] leading-none font-medium text-optical-pill-foreground tabular-nums">
                  {isGif ? (
                    <span>GIF {formatDurationClock(durationMs)}</span>
                  ) : (
                    <>
                      <PlayIcon className="size-2.5 shrink-0 fill-current" />
                      <span>{formatDurationClock(durationMs)}</span>
                    </>
                  )}
                </span>
              ) : null}

              {/* Top-right Honest Status Badge */}
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span
                      title={badgeTooltip ?? badgeLabel}
                      onClick={(e) => e.stopPropagation()}
                      className="absolute top-1.5 right-1.5 max-w-[calc(100%-12px)] rounded-sm bg-popover shadow-[var(--shadow-card)]"
                    >
                      <Badge variant={badgeVariant} className="max-w-full text-[10px]">
                        {badgeVariant === "positive" ? (
                          <CheckIcon data-icon="inline-start" className="size-2.5 shrink-0" />
                        ) : (
                          <AlertTriangleIcon
                            data-icon="inline-start"
                            className="size-2.5 shrink-0"
                          />
                        )}
                        <span className="truncate">{badgeLabel}</span>
                      </Badge>
                    </span>
                  }
                />
                {badgeTooltip ? (
                  <TooltipContent
                    side="bottom"
                    align="end"
                    className="max-w-[236px] whitespace-normal text-[11px]"
                  >
                    {badgeTooltip}
                  </TooltipContent>
                ) : null}
              </Tooltip>
            </div>

            {isVideo ? (
              <>
                {/* Video Metadata Row + Explicit Copy Path */}
                <div className="flex min-w-0 items-center justify-between gap-1.5">
                  <span
                    title={metaLabel}
                    className="min-w-0 truncate font-mono text-[10.5px] text-muted-foreground tabular-nums"
                  >
                    {metaLabel}
                  </span>

                  <button
                    type="button"
                    onClick={() => performAction("copy-path")}
                    title="复制视频文件本地路径"
                    className="inline-flex h-5 shrink-0 items-center gap-1 rounded-sm px-1.5 text-[10.5px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    {copiedPathFlash ? (
                      <>
                        <CheckIcon className="size-2.5 shrink-0 text-positive" />
                        <span className="text-positive">已复制</span>
                      </>
                    ) : (
                      <>
                        <Link2Icon className="size-2.5 shrink-0" />
                        <span>复制路径</span>
                      </>
                    )}
                  </button>
                </div>

                {/* Size-Adaptive Primary Action + Studio + Finder + Close */}
                <div className="flex min-w-0 items-center justify-between gap-1">
                  <div className="flex min-w-0 items-center gap-1">
                    {needsPrCompression ? (
                      <Button
                        type="button"
                        size="xs"
                        onClick={() => performAction("compress-pr")}
                        title="智能重编码压缩至 10MB 以内，方便上传 GitHub PR / Linear"
                        className="h-6 px-2 text-[11px]"
                      >
                        <Minimize2Icon data-icon="inline-start" className="size-3" />
                        <span>压缩 &lt;10MB</span>
                      </Button>
                    ) : canQuickGif ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() => performAction("convert-gif")}
                        title="转为紧凑差分 GIF（≤720px · 10fps）"
                        className="h-6 px-2 text-[11px]"
                      >
                        <FilmIcon data-icon="inline-start" className="size-3" />
                        <span>转 GIF</span>
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() => performAction("studio")}
                        className="h-6 px-2 text-[11px]"
                      >
                        <PencilIcon data-icon="inline-start" className="size-3" />
                        <span>精修裁剪</span>
                      </Button>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-0.5">
                    {needsPrCompression || canQuickGif ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        title="进 Studio 精修裁剪"
                        aria-label="精修"
                        onClick={() => performAction("studio")}
                      >
                        <PencilIcon className="size-3" />
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      title={PLATFORM_LABELS.revealInFileManager}
                      aria-label={PLATFORM_LABELS.revealInFileManager}
                      onClick={() => performAction("reveal")}
                    >
                      <FolderOpenIcon className="size-3" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      title="删除此录屏（从历史库移除）"
                      aria-label="删除此录屏"
                      onClick={() => performAction("delete")}
                      className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                    >
                      <Trash2Icon className="size-3" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      title="关闭提醒（保留素材）"
                      aria-label="关闭提醒"
                      onClick={dismiss}
                    >
                      <XIcon className="size-3" />
                    </Button>
                  </div>
                </div>
              </>
            ) : (
              /* Image Metadata + Compact Icon Actions (0 regression) */
              <div className="flex min-w-0 items-center justify-between gap-1.5">
                <span
                  title={metaLabel}
                  className="min-w-0 truncate font-mono text-[11px] text-muted-foreground tabular-nums"
                >
                  {metaLabel}
                </span>

                <div className="flex shrink-0 items-center gap-0.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    title="贴图置顶"
                    aria-label="贴图"
                    onClick={() => performAction("pin")}
                  >
                    <PinIcon className="size-3" />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    title="OCR 识字"
                    aria-label="OCR 识字"
                    onClick={() => performAction("ocr")}
                  >
                    <ScanTextIcon className="size-3" />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    title="进 Studio 编辑"
                    aria-label="编辑"
                    onClick={() => performAction("studio")}
                  >
                    <PencilIcon className="size-3" />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    title="删除此截图（从历史库移除）"
                    aria-label="删除此截图"
                    onClick={() => performAction("delete")}
                    className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                  >
                    <Trash2Icon className="size-3" />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    title="关闭提醒（保留素材）"
                    aria-label="关闭提醒"
                    onClick={dismiss}
                  >
                    <XIcon className="size-3" />
                  </Button>
                </div>
              </div>
            )}

            {/* 2px monochrome countdown bar */}
            <div className="h-0.5 w-full overflow-hidden rounded-full bg-muted">
              <div
                ref={progressBarRef}
                className="h-full w-full origin-left bg-signal"
                style={{ transform: "scaleX(1)" }}
              />
            </div>
          </div>
        </div>
      </TooltipProvider>
    </MotionProvider>
  );
}
