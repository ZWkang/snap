import {
  AudioLevelDot,
  Kbd,
  LiveBeacon,
  MotionProvider,
  Separator,
  Spinner,
  cn,
} from "@snap/design";
import {
  AlertTriangleIcon,
  AppWindowIcon,
  BookmarkIcon,
  GripVerticalIcon,
  InfoIcon,
  MicIcon,
  MicOffIcon,
  Minimize2Icon,
  MoreHorizontalIcon,
  PauseIcon,
  PlayIcon,
  RotateCcwIcon,
  SquareIcon,
  Trash2Icon,
  Volume2Icon,
  VolumeXIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState, type PointerEvent } from "react";
import type {
  RecordingMeterPayload,
  RecordingStateSnapshot,
  RecordingToastAction,
  RecordingToastPayload,
} from "../../../shared/ipc";
import { formatDurationClock } from "../lib/format-media";
import { IS_MAC, formatKey } from "../lib/platform";
import { useAppTheme } from "../lib/use-app-theme";
import {
  DEFAULT_HUD_TOAST_DURATION_MS,
  computeHudToastDisplayMs,
  dismissHudToast,
  enqueueHudToast,
  pruneExpiredHudToasts,
  type HudToastEntry,
} from "./toast-queue";

const DRAG_MOVE_THRESHOLD_PX = 3;

interface DragSession {
  readonly pointerId: number;
  readonly startScreenX: number;
  readonly startScreenY: number;
  totalTravel: number;
}

export function RecordingHudApp() {
  useAppTheme();

  const [snapshot, setSnapshot] = useState<RecordingStateSnapshot | null>(null);
  const [meter, setMeter] = useState<RecordingMeterPayload | null>(null);
  const [toastQueue, setToastQueue] = useState<readonly HudToastEntry[]>([]);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [markPulse, setMarkPulse] = useState(false);
  const [localDiscardConfirmUntilMs, setLocalDiscardConfirmUntilMs] = useState<number | null>(null);
  const [dismissedDiscardUntilMs, setDismissedDiscardUntilMs] = useState<number | null>(null);
  const [spaceBannerDismissed, setSpaceBannerDismissed] = useState(false);
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== "undefined" ? window.innerWidth : 436,
  );
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [clockAnchor, setClockAnchor] = useState<{
    readonly elapsedMs: number;
    readonly atMs: number;
  }>(() => ({
    elapsedMs: 0,
    atMs: Date.now(),
  }));

  const dragRef = useRef<DragSession | null>(null);
  const lastDragTravelRef = useRef(0);
  const toastSeqRef = useRef(0);
  const toastQueueRef = useRef<readonly HudToastEntry[]>([]);
  toastQueueRef.current = toastQueue;
  const discardExpiresAtRef = useRef<number | null>(null);

  const dismissToast = useCallback(
    (
      id: string,
      options?: {
        readonly cancelDiscardConfirm?: boolean;
        readonly sessionId?: string;
        readonly expiresAtMs?: number;
        readonly seq?: number;
        readonly deliverySeq?: number;
      },
    ) => {
      const currentQueue = toastQueueRef.current;
      const matchedEntry =
        options?.seq !== undefined
          ? currentQueue.find((entry) => entry.seq === options.seq)
          : currentQueue.find((entry) => entry.id === id);
      if (options?.seq !== undefined && !matchedEntry) {
        return;
      }
      const targetDeliverySeq = options?.deliverySeq ?? matchedEntry?.deliverySeq;
      setToastQueue((prev) => {
        if (options?.seq !== undefined && !prev.some((entry) => entry.seq === options.seq)) {
          return prev;
        }
        return dismissHudToast(prev, id, Date.now(), targetDeliverySeq);
      });
      if (matchedEntry) {
        window.desktop?.recording.hudDismissToast(id, targetDeliverySeq);
      }
      if (id === "discard-confirm") {
        const targetExpiresAt = options?.expiresAtMs;
        setLocalDiscardConfirmUntilMs((prev) =>
          prev === null || targetExpiresAt === undefined || prev === targetExpiresAt ? null : prev,
        );
        setDismissedDiscardUntilMs((prev) => {
          if (targetExpiresAt === undefined) {
            return discardExpiresAtRef.current ?? Date.now();
          }
          if (
            discardExpiresAtRef.current !== null &&
            discardExpiresAtRef.current !== targetExpiresAt
          ) {
            return prev;
          }
          return targetExpiresAt;
        });
        if (options?.cancelDiscardConfirm !== false) {
          const context =
            options?.sessionId !== undefined || options?.expiresAtMs !== undefined
              ? {
                  ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
                  ...(options.expiresAtMs !== undefined
                    ? { expiresAtMs: options.expiresAtMs }
                    : {}),
                }
              : undefined;
          void window.desktop?.recording.clearDiscardConfirm(context);
        }
      }
    },
    [],
  );

  const pushToast = useCallback((payload: RecordingToastPayload) => {
    // Fixed 84px HUD toast expansion displays 1 notification at a time without clipping (AP-09),
    // while preserving consecutive cold-start / burst notifications in a FIFO queue.
    const seq = ++toastSeqRef.current;
    setToastQueue((prev) =>
      enqueueHudToast(prev, payload, seq, DEFAULT_HUD_TOAST_DURATION_MS, undefined, Date.now()),
    );
  }, []);

  const activeToast = toastQueue[0] ?? null;

  useEffect(() => {
    if (!activeToast || activeToast.durationMs <= 0) return;
    const activeId = activeToast.id;
    const activeSeq = activeToast.seq;
    const activeDeliverySeq = activeToast.deliverySeq;
    const activeSessionId = activeToast.sessionId;
    const activeExpiresAtMs = activeToast.expiresAtMs;
    const dismissOptions = {
      seq: activeSeq,
      ...(activeDeliverySeq !== undefined ? { deliverySeq: activeDeliverySeq } : {}),
      ...(activeSessionId !== undefined ? { sessionId: activeSessionId } : {}),
      ...(activeExpiresAtMs !== undefined ? { expiresAtMs: activeExpiresAtMs } : {}),
    };
    const remainingMs = computeHudToastDisplayMs(activeToast, Date.now());
    if (remainingMs <= 0) {
      dismissToast(activeId, dismissOptions);
      return;
    }
    const timerId = window.setTimeout(() => {
      dismissToast(activeId, dismissOptions);
    }, remainingMs);
    return () => {
      window.clearTimeout(timerId);
    };
  }, [
    activeToast?.id,
    activeToast?.seq,
    activeToast?.deliverySeq,
    activeToast?.sessionId,
    activeToast?.durationMs,
    activeToast?.expiresAtMs,
    dismissToast,
  ]);

  useEffect(() => {
    const desktop = window.desktop;
    if (!desktop) return;

    let cancelled = false;
    const syncToastsWithSnapshot = (next: RecordingStateSnapshot): void => {
      const now = Date.now();
      setToastQueue((prev) => {
        const pruned = pruneExpiredHudToasts(prev, now, next.sessionId);
        if (next.discardConfirmExpiresAtMs === null) {
          return dismissHudToast(pruned, "discard-confirm", now);
        }
        return pruned;
      });
    };

    const unsubState = desktop.recording.onStateChanged((next) => {
      setSnapshot(next);
      setClockAnchor({ elapsedMs: next.elapsedMs, atMs: Date.now() });
      syncToastsWithSnapshot(next);
      if (next.phase !== "recording" && next.phase !== "paused") {
        setOverflowOpen(false);
        setLocalDiscardConfirmUntilMs(null);
      }
      if (next.phase !== "paused" || next.pauseReason !== "space-changed") {
        setSpaceBannerDismissed(false);
      }
      if (next.discardConfirmExpiresAtMs === null) {
        setLocalDiscardConfirmUntilMs(null);
        setDismissedDiscardUntilMs(null);
      }
    });

    const unsubMeter = desktop.recording.onMeter((nextMeter) => {
      setMeter(nextMeter);
      setClockAnchor({ elapsedMs: nextMeter.elapsedMs, atMs: Date.now() });
    });

    const unsubToast = desktop.recording.onToast((payload) => {
      pushToast(payload);
    });

    // Subscribe to toast/state IPC listeners BEFORE calling getState() so main's
    // flushPendingToast() delivers any cold-start pending toast reliably.
    void desktop.recording
      .getState()
      .then((initial) => {
        if (cancelled) return;
        setSnapshot(initial);
        setClockAnchor({ elapsedMs: initial.elapsedMs, atMs: Date.now() });
        syncToastsWithSnapshot(initial);
      })
      .catch(() => {
        // Ignore if recording service is not initialized yet
      });

    return () => {
      cancelled = true;
      unsubState();
      unsubMeter();
      unsubToast();
    };
  }, [pushToast]);

  // Smooth clock ticker while recording or while discard confirmation window is active
  const phase = snapshot?.phase ?? "idle";
  const discardExpiresAt =
    snapshot?.discardConfirmExpiresAtMs ?? localDiscardConfirmUntilMs ?? null;
  discardExpiresAtRef.current = discardExpiresAt;
  const needsClockTick = phase === "recording" || discardExpiresAt !== null;

  useEffect(() => {
    if (!needsClockTick) return;
    const id = window.setInterval(() => {
      setNowMs(Date.now());
    }, 200);
    return () => window.clearInterval(id);
  }, [needsClockTick]);

  // Track BrowserWindow innerWidth to switch cleanly between fullscreen compact pill and full region bar
  useEffect(() => {
    const handleResize = () => {
      setViewportWidth(window.innerWidth);
    };
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  // Close overflow menu on Escape
  useEffect(() => {
    if (!overflowOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOverflowOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [overflowOpen]);

  // Anchored pointer-capture drag using main-process global DIP cursor (eliminates mixed-DPI drift, AP-08)
  const handleDragPointerDown = useCallback((event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic events without active pointer
    }
    lastDragTravelRef.current = 0;
    dragRef.current = {
      pointerId: event.pointerId,
      startScreenX: event.screenX,
      startScreenY: event.screenY,
      totalTravel: 0,
    };
    window.desktop?.recording.hudStartDrag();
  }, []);

  const handleDragPointerMove = useCallback((event: PointerEvent<HTMLElement>) => {
    const active = dragRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    const travel = Math.hypot(
      event.screenX - active.startScreenX,
      event.screenY - active.startScreenY,
    );
    active.totalTravel = Math.max(active.totalTravel, travel);
    lastDragTravelRef.current = active.totalTravel;
    window.desktop?.recording.hudDragMove();
  }, []);

  const handleDragPointerEnd = useCallback((event: PointerEvent<HTMLElement>) => {
    const active = dragRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    lastDragTravelRef.current = active.totalTravel;
    dragRef.current = null;
    window.desktop?.recording.hudEndDrag();
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore if pointer already released
    }
  }, []);

  const handleDiscardClick = useCallback(async () => {
    const desktop = window.desktop;
    if (!desktop) return;
    const now = Date.now();
    const confirmActive =
      discardExpiresAt !== null &&
      discardExpiresAt !== dismissedDiscardUntilMs &&
      now <= discardExpiresAt;
    const result = await desktop.recording.discard(
      false,
      confirmActive
        ? {
            ...(snapshot?.sessionId ? { sessionId: snapshot.sessionId } : {}),
            expiresAtMs: discardExpiresAt,
          }
        : { armOnly: true },
    );
    if (result.needsConfirm) {
      const expiresAt = result.confirmExpiresAtMs ?? Date.now() + 3000;
      setDismissedDiscardUntilMs(null);
      setLocalDiscardConfirmUntilMs(expiresAt);
    } else if (result.ok) {
      setOverflowOpen(false);
      setLocalDiscardConfirmUntilMs(null);
      setDismissedDiscardUntilMs(null);
    }
  }, [discardExpiresAt, dismissedDiscardUntilMs, snapshot?.sessionId]);

  const handleToastAction = useCallback(
    (toastItem: HudToastEntry, action: RecordingToastAction) => {
      const desktop = window.desktop;
      dismissToast(toastItem.id, {
        cancelDiscardConfirm: action.id !== "confirm-discard",
        seq: toastItem.seq,
        ...(toastItem.deliverySeq !== undefined ? { deliverySeq: toastItem.deliverySeq } : {}),
        ...(toastItem.sessionId !== undefined ? { sessionId: toastItem.sessionId } : {}),
        ...(toastItem.expiresAtMs !== undefined ? { expiresAtMs: toastItem.expiresAtMs } : {}),
      });
      if (!desktop) return;
      switch (action.id) {
        case "resume":
          void desktop.recording.resume();
          break;
        case "confirm-discard": {
          setOverflowOpen(false);
          setLocalDiscardConfirmUntilMs(null);
          setDismissedDiscardUntilMs(null);
          const now = Date.now();
          if (toastItem.expiresAtMs !== undefined && now > toastItem.expiresAtMs) {
            break;
          }
          if (toastItem.sessionId !== undefined && snapshot?.sessionId !== toastItem.sessionId) {
            break;
          }
          void desktop.recording.discard(false, {
            ...(toastItem.sessionId ? { sessionId: toastItem.sessionId } : {}),
            ...(toastItem.expiresAtMs !== undefined ? { expiresAtMs: toastItem.expiresAtMs } : {}),
          });
          break;
        }
        case "open-settings":
          void desktop.capture.openPermissionSettings();
          break;
        case "reveal":
          void desktop.capture.revealAppInFinder();
          break;
        case "dismiss":
          break;
      }
    },
    [dismissToast, snapshot?.sessionId],
  );

  if (!snapshot && activeToast === null) {
    return null;
  }

  const isRecording = phase === "recording";
  const isPaused = phase === "paused";
  const isArranging = phase === "arranging";
  const isFinalizing = phase === "finalizing";
  const isFullscreenCompact =
    snapshot?.target?.kind === "fullscreen" || (viewportWidth > 80 && viewportWidth < 360);

  const displayElapsedMs = isRecording
    ? clockAnchor.elapsedMs + Math.max(0, nowMs - clockAnchor.atMs)
    : (meter?.elapsedMs ?? snapshot?.elapsedMs ?? 0);

  const discardConfirmActive =
    discardExpiresAt !== null &&
    discardExpiresAt !== dismissedDiscardUntilMs &&
    nowMs <= discardExpiresAt;
  const showSpacePausedBanner =
    isPaused &&
    snapshot?.pauseReason === "space-changed" &&
    !spaceBannerDismissed &&
    activeToast === null;

  const hasVisibleHud = isArranging || isRecording || isPaused || isFinalizing;
  if (!hasVisibleHud && activeToast === null) {
    return null;
  }

  return (
    <MotionProvider>
      <div className="fixed inset-0 flex flex-col items-end gap-1 overflow-hidden bg-transparent p-1 select-none">
        {/* Sub-state 1: Arranging Desktop Windows Panel */}
        {isArranging ? (
          <div className="flex h-8 max-w-full items-center gap-1.5 rounded-xl bg-popover px-2 text-xs text-popover-foreground whitespace-nowrap shadow-[var(--shadow-overlay)]">
            <div
              role="presentation"
              title="拖动位置"
              onPointerDown={handleDragPointerDown}
              onPointerMove={handleDragPointerMove}
              onPointerUp={handleDragPointerEnd}
              onPointerCancel={handleDragPointerEnd}
              onLostPointerCapture={handleDragPointerEnd}
              className="inline-flex h-6 w-4 shrink-0 cursor-grab items-center justify-center text-muted-foreground hover:text-foreground active:cursor-grabbing"
            >
              <GripVerticalIcon className="size-3.5" />
            </div>

            <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-hidden="true" />
            <span className="font-medium text-foreground">整理底窗中</span>

            <Separator orientation="vertical" className="mx-0.5 h-4 shrink-0" />

            <button
              type="button"
              onClick={() => void window.desktop?.recording.resumeFromArranging()}
              className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-primary px-2 text-[11px] font-medium text-primary-foreground shadow-[var(--shadow-btn-primary)] hover:opacity-90"
            >
              <span>继续选区</span>
              <Kbd className="bg-primary-foreground/15 text-primary-foreground">
                {formatKey("Control+Shift+V")}
              </Kbd>
            </button>

            <button
              type="button"
              aria-label="取消录屏"
              title="取消录屏"
              onClick={() => void window.desktop?.recording.cancelArranging()}
              className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <XIcon className="size-3.5" />
            </button>
          </div>
        ) : null}

        {/* Sub-state 2: Recording / Paused Island (Collapsed vs Fullscreen Compact vs Region Full) */}
        {snapshot && (isRecording || isPaused) ? (
          snapshot.hudCollapsed ? (
            <button
              type="button"
              title="点击展开录屏控制栏，按住拖动位置"
              aria-label="展开录屏控制栏"
              onPointerDown={handleDragPointerDown}
              onPointerMove={handleDragPointerMove}
              onPointerUp={handleDragPointerEnd}
              onPointerCancel={handleDragPointerEnd}
              onLostPointerCapture={handleDragPointerEnd}
              onClick={() => {
                if (lastDragTravelRef.current >= DRAG_MOVE_THRESHOLD_PX) return;
                void window.desktop?.recording.hudSetCollapsed(false);
              }}
              className="inline-flex h-6 min-w-[54px] cursor-grab items-center justify-center gap-1 rounded-lg bg-popover px-1.5 text-popover-foreground whitespace-nowrap shadow-[var(--shadow-overlay)] active:cursor-grabbing"
            >
              <span
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  isRecording ? "bg-destructive" : "bg-warning",
                )}
              />
              <span className="font-mono text-[11px] leading-none font-medium tabular-nums">
                {formatDurationClock(displayElapsedMs)}
              </span>
            </button>
          ) : (
            <div
              className={cn(
                "flex h-[30px] max-w-full items-center rounded-xl bg-popover text-xs text-popover-foreground whitespace-nowrap shadow-[var(--shadow-overlay)]",
                isFullscreenCompact ? "gap-0.5 px-1.5" : "gap-1 px-1.5",
              )}
            >
              {/* High-Frequency Safe Zone */}
              <div
                role="presentation"
                title="拖动控制栏"
                onPointerDown={handleDragPointerDown}
                onPointerMove={handleDragPointerMove}
                onPointerUp={handleDragPointerEnd}
                onPointerCancel={handleDragPointerEnd}
                onLostPointerCapture={handleDragPointerEnd}
                className="inline-flex h-6 w-3 shrink-0 cursor-grab items-center justify-center text-muted-foreground hover:text-foreground active:cursor-grabbing"
              >
                <GripVerticalIcon className="size-3" />
              </div>

              <LiveBeacon
                active={isRecording}
                tone={isRecording ? "destructive" : "warning"}
                className="mx-0.5 size-2"
              />

              <span className="min-w-[36px] font-mono text-[11px] font-medium text-foreground tabular-nums">
                {formatDurationClock(displayElapsedMs)}
              </span>

              {/* Region / Window Mode: Audio 2px Level Micro-Dots + Single-Window Badge (hidden in compact fullscreen pill or inline overflow) */}
              {!isFullscreenCompact && !overflowOpen ? (
                <>
                  {snapshot.audio.captureMicrophone ? (
                    <button
                      type="button"
                      disabled={!IS_MAC}
                      title={
                        !IS_MAC
                          ? "Windows 暂不支持录制中动态静音"
                          : snapshot.audio.micMuted
                            ? "取消麦克风静音"
                            : "静音麦克风"
                      }
                      aria-label={snapshot.audio.micMuted ? "取消麦克风静音" : "静音麦克风"}
                      aria-pressed={snapshot.audio.micMuted}
                      onClick={() => void window.desktop?.recording.toggleMicMute()}
                      className={cn(
                        "inline-flex h-5.5 shrink-0 items-center gap-1 rounded-md px-1 transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50",
                        snapshot.audio.micMuted
                          ? "text-destructive"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {snapshot.audio.micMuted ? (
                        <MicOffIcon className="size-3 shrink-0" />
                      ) : (
                        <MicIcon className="size-3 shrink-0" />
                      )}
                      <AudioLevelDot
                        level={meter?.micRms ?? 0}
                        muted={snapshot.audio.micMuted || isPaused}
                      />
                    </button>
                  ) : null}

                  {snapshot.audio.captureSystemAudio ? (
                    <button
                      type="button"
                      disabled={!IS_MAC}
                      title={
                        !IS_MAC
                          ? "Windows 暂不支持录制中动态静音"
                          : snapshot.audio.sysAudioMuted
                            ? "取消系统音静音"
                            : "静音系统音"
                      }
                      aria-label={snapshot.audio.sysAudioMuted ? "取消系统音静音" : "静音系统音"}
                      aria-pressed={snapshot.audio.sysAudioMuted}
                      onClick={() => void window.desktop?.recording.toggleSysAudioMute()}
                      className={cn(
                        "inline-flex h-5.5 shrink-0 items-center gap-1 rounded-md px-1 transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50",
                        snapshot.audio.sysAudioMuted
                          ? "text-destructive"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {snapshot.audio.sysAudioMuted ? (
                        <VolumeXIcon className="size-3 shrink-0" />
                      ) : (
                        <Volume2Icon className="size-3 shrink-0" />
                      )}
                      <AudioLevelDot
                        level={meter?.sysRms ?? 0}
                        muted={snapshot.audio.sysAudioMuted || isPaused}
                      />
                    </button>
                  ) : null}

                  {snapshot.target?.kind === "window" ? (
                    <span
                      title={`仅录主窗：${snapshot.targetAppName ?? snapshot.target.appName ?? "单窗"}`}
                      className="inline-flex h-5 max-w-[74px] shrink-0 items-center gap-1 rounded-sm bg-muted px-1 text-[10px] text-muted-foreground"
                    >
                      <AppWindowIcon className="size-2.5 shrink-0" />
                      <span className="min-w-0 truncate">
                        {snapshot.targetAppName || snapshot.target.appName || "单窗"}
                      </span>
                    </span>
                  ) : null}
                </>
              ) : null}

              <Separator orientation="vertical" className="mx-0.5 h-3.5 shrink-0" />

              {/* Same-row Inline Overflow Swapper (strictly zero vertical overflow inside 40-44px HUD window) */}
              {overflowOpen ? (
                <div role="menu" aria-label="录屏次级操作" className="flex items-center gap-0.5">
                  <button
                    type="button"
                    role="menuitem"
                    title="重新录制"
                    onClick={() => {
                      setOverflowOpen(false);
                      void window.desktop?.recording.restart();
                    }}
                    className="inline-flex h-5.5 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-foreground transition-colors hover:bg-muted"
                  >
                    <RotateCcwIcon className="size-3 shrink-0" />
                    <span>重录</span>
                  </button>

                  <button
                    type="button"
                    role="menuitem"
                    title={
                      discardConfirmActive
                        ? "再次点击立即放弃录屏（不保存）"
                        : `放弃录屏 (${formatKey("Control+Shift+X")})`
                    }
                    onClick={() => void handleDiscardClick()}
                    className={cn(
                      "inline-flex h-5.5 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium transition-colors",
                      discardConfirmActive
                        ? "bg-destructive text-destructive-foreground"
                        : "text-destructive hover:bg-destructive/15",
                    )}
                  >
                    <Trash2Icon className="size-3 shrink-0" />
                    <span>{discardConfirmActive ? "确认放弃" : "放弃"}</span>
                    {!isFullscreenCompact && !discardConfirmActive ? (
                      <Kbd className="bg-current/10 text-current">
                        {formatKey("Control+Shift+X")}
                      </Kbd>
                    ) : null}
                  </button>

                  <button
                    type="button"
                    title="返回主控制栏"
                    aria-label="关闭次级操作"
                    onClick={() => setOverflowOpen(false)}
                    className="inline-flex size-5.5 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    <XIcon className="size-3" />
                  </button>
                </div>
              ) : (
                <>
                  {!isFullscreenCompact && !isPaused ? (
                    <button
                      type="button"
                      title={`标记重点镜头 (${formatKey("Control+Shift+M")})`}
                      aria-label="标记重点镜头"
                      onClick={() => {
                        setMarkPulse(true);
                        window.setTimeout(() => setMarkPulse(false), 550);
                        void window.desktop?.recording.markHighlight();
                      }}
                      className={cn(
                        "inline-flex size-5.5 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-muted",
                        markPulse
                          ? "bg-primary/15 text-foreground"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <BookmarkIcon className={cn("size-3", markPulse && "fill-current")} />
                    </button>
                  ) : null}

                  <button
                    type="button"
                    title={
                      isPaused
                        ? `继续录制 (${formatKey("Control+Shift+K")})`
                        : `暂停录制 (${formatKey("Control+Shift+K")})`
                    }
                    aria-label={isPaused ? "继续录制" : "暂停录制"}
                    onClick={() =>
                      void (isPaused
                        ? window.desktop?.recording.resume()
                        : window.desktop?.recording.pause())
                    }
                    className={cn(
                      "inline-flex size-5.5 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-muted",
                      isPaused ? "text-warning" : "text-foreground",
                    )}
                  >
                    {isPaused ? (
                      <PlayIcon className="size-3 fill-current" />
                    ) : (
                      <PauseIcon className="size-3 fill-current" />
                    )}
                  </button>

                  <button
                    type="button"
                    title={`停止录制并保存 (${formatKey("Control+Shift+V")})`}
                    aria-label="停止录制"
                    onClick={() => void window.desktop?.recording.stop()}
                    className={cn(
                      "inline-flex h-5.5 shrink-0 items-center justify-center rounded-md bg-destructive/15 text-[11px] font-medium text-destructive transition-colors hover:bg-destructive/25",
                      isFullscreenCompact ? "w-5.5" : "gap-1 px-1.5",
                    )}
                  >
                    <SquareIcon className="size-2.5 shrink-0 fill-current" />
                    {!isFullscreenCompact ? <span>停止</span> : null}
                  </button>

                  {/* Strict Divider isolating Low-Frequency Destructive Actions */}
                  <Separator orientation="vertical" className="mx-0.5 h-3.5 shrink-0" />

                  <button
                    type="button"
                    title="折叠为边角计时标"
                    aria-label="折叠控制栏"
                    onClick={() => {
                      setOverflowOpen(false);
                      void window.desktop?.recording.hudSetCollapsed(true);
                    }}
                    className="inline-flex size-5.5 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    <Minimize2Icon className="size-3" />
                  </button>

                  <button
                    type="button"
                    title="更多操作（重录 / 放弃）"
                    aria-label="更多操作"
                    aria-expanded={overflowOpen}
                    onClick={() => setOverflowOpen(true)}
                    className={cn(
                      "inline-flex size-5.5 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-muted",
                      discardConfirmActive
                        ? "bg-muted text-foreground"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <MoreHorizontalIcon className="size-3.5" />
                  </button>
                </>
              )}
            </div>
          )
        ) : null}

        {/* Sub-state 3: Finalizing Status Pill */}
        {snapshot && isFinalizing ? (
          <div className="flex h-7 items-center gap-1.5 rounded-xl bg-popover px-2.5 text-[11px] text-popover-foreground whitespace-nowrap shadow-[var(--shadow-overlay)]">
            <Spinner className="size-3 shrink-0 text-muted-foreground" />
            <span className="font-medium text-foreground">正在封装录屏</span>
            {snapshot.finalizingProgress !== null && snapshot.finalizingProgress !== undefined ? (
              <span className="font-mono text-muted-foreground tabular-nums">
                {Math.round(snapshot.finalizingProgress * 100)}%
              </span>
            ) : null}
          </div>
        ) : null}

        {/* Non-Focus-Stealing Toast Stack */}
        {showSpacePausedBanner ? (
          <div
            role="status"
            className="flex max-w-full items-center gap-2 rounded-lg border border-warning/45 bg-popover px-2.5 py-1 text-[11px] text-popover-foreground shadow-[var(--shadow-overlay)]"
          >
            <AlertTriangleIcon className="size-3.5 shrink-0 text-warning" />
            <span className="truncate text-foreground">已切出录制桌面 · 自动暂停</span>
            <button
              type="button"
              onClick={() => void window.desktop?.recording.resume()}
              className="inline-flex h-5 shrink-0 items-center rounded-md bg-primary px-1.5 text-[10px] font-medium text-primary-foreground hover:opacity-90"
            >
              继续
            </button>
            <button
              type="button"
              aria-label="关闭通知"
              onClick={() => setSpaceBannerDismissed(true)}
              className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <XIcon className="size-3" />
            </button>
          </div>
        ) : null}

        {activeToast ? (
          <div
            key={activeToast.id}
            role={activeToast.tone === "error" ? "alert" : "status"}
            className={cn(
              "flex max-w-full items-center gap-2 rounded-lg border bg-popover px-2.5 py-1 text-[11px] shadow-[var(--shadow-overlay)]",
              activeToast.tone === "error"
                ? "border-destructive/45 text-destructive"
                : activeToast.tone === "warning"
                  ? "border-warning/45 text-warning"
                  : "border-border text-popover-foreground",
            )}
          >
            {activeToast.tone === "info" ? (
              <InfoIcon className="size-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <AlertTriangleIcon className="size-3.5 shrink-0" />
            )}
            <div className="flex min-w-0 flex-col">
              <span className="truncate font-medium text-foreground">{activeToast.title}</span>
              {activeToast.detail ? (
                <span className="truncate text-[10px] text-muted-foreground">
                  {activeToast.detail}
                </span>
              ) : null}
            </div>
            {activeToast.action ? (
              <button
                type="button"
                onClick={() => {
                  if (activeToast.action) {
                    handleToastAction(activeToast, activeToast.action);
                  }
                }}
                className={cn(
                  "inline-flex h-5 shrink-0 items-center rounded-md px-1.5 text-[10px] font-medium transition-opacity hover:opacity-90",
                  activeToast.action.id === "confirm-discard"
                    ? "bg-destructive text-destructive-foreground"
                    : "border border-border bg-secondary text-foreground hover:bg-muted",
                )}
              >
                {activeToast.action.label}
              </button>
            ) : null}
            <button
              type="button"
              aria-label="关闭通知"
              onClick={() =>
                dismissToast(activeToast.id, {
                  seq: activeToast.seq,
                  ...(activeToast.deliverySeq !== undefined
                    ? { deliverySeq: activeToast.deliverySeq }
                    : {}),
                  ...(activeToast.sessionId !== undefined
                    ? { sessionId: activeToast.sessionId }
                    : {}),
                  ...(activeToast.expiresAtMs !== undefined
                    ? { expiresAtMs: activeToast.expiresAtMs }
                    : {}),
                })
              }
              className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <XIcon className="size-3" />
            </button>
          </div>
        ) : null}
      </div>
    </MotionProvider>
  );
}
