import { LiveBeacon, MotionProvider, Separator, Spinner, cn } from "@snap/design";
import {
  CameraIcon,
  CheckIcon,
  GripVerticalIcon,
  PencilIcon,
  PinIcon,
  Undo2Icon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState, type PointerEvent } from "react";
import type { ScrollCaptureCommitAction, ScrollCaptureStateSnapshot } from "../../../shared/ipc";
import { useAppTheme } from "../lib/use-app-theme";

export function ScrollHudApp() {
  useAppTheme();

  const [snapshot, setSnapshot] = useState<ScrollCaptureStateSnapshot | null>(null);
  const [busyAction, setBusyAction] = useState<"step" | "finish" | null>(null);
  const dragPointerIdRef = useRef<number | null>(null);

  useEffect(() => {
    const desktop = window.desktop;
    if (!desktop) return;

    let cancelled = false;

    const unsub = desktop.scrollCapture.onStateChanged((next) => {
      setSnapshot(next);
      if (next.phase === "idle") {
        setBusyAction(null);
        if (dragPointerIdRef.current !== null) {
          dragPointerIdRef.current = null;
          desktop.scrollCapture.endHudDrag();
        }
      }
    });

    void desktop.scrollCapture
      .getState()
      .then((initial) => {
        if (!cancelled) {
          setSnapshot(initial);
        }
      })
      .catch(() => {
        // Ignore if scroll capture controller is not yet ready
      });

    return () => {
      cancelled = true;
      unsub();
    };
  }, []);

  const handleDragPointerDown = useCallback((event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic events without active pointer
    }
    dragPointerIdRef.current = event.pointerId;
    window.desktop?.scrollCapture.startHudDrag();
  }, []);

  const handleDragPointerEnd = useCallback((event: PointerEvent<HTMLElement>) => {
    if (dragPointerIdRef.current !== event.pointerId) return;
    dragPointerIdRef.current = null;
    window.desktop?.scrollCapture.endHudDrag();
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore if pointer already released
    }
  }, []);

  const handleDragPointerMove = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      if (dragPointerIdRef.current !== event.pointerId) return;
      if ((event.buttons & 1) === 0) {
        handleDragPointerEnd(event);
        return;
      }
      window.desktop?.scrollCapture.moveHudDrag();
    },
    [handleDragPointerEnd],
  );

  const handleStep = useCallback(async () => {
    const desktop = window.desktop;
    if (!desktop || busyAction !== null) return;
    setBusyAction("step");
    try {
      await desktop.scrollCapture.step();
    } catch {
      // Failure state is reported via main-process snapshot updates
    } finally {
      setBusyAction((prev) => (prev === "step" ? null : prev));
    }
  }, [busyAction]);

  const handleUndo = useCallback(() => {
    const desktop = window.desktop;
    if (!desktop || !snapshot?.canUndo || snapshot.phase !== "capturing") return;
    void desktop.scrollCapture.undo().catch(() => undefined);
  }, [snapshot?.canUndo, snapshot?.phase]);

  const handleFinish = useCallback(
    async (action: ScrollCaptureCommitAction) => {
      const desktop = window.desktop;
      if (!desktop || busyAction === "finish" || snapshot?.phase !== "capturing") return;
      setBusyAction("finish");
      try {
        await desktop.scrollCapture.finish(action);
      } catch {
        // Post-dismissal errors are surfaced via main-process notification
      } finally {
        setBusyAction((prev) => (prev === "finish" ? null : prev));
      }
    },
    [busyAction, snapshot?.phase],
  );

  const handleCancel = useCallback(() => {
    void window.desktop?.scrollCapture.cancel().catch(() => undefined);
  }, []);

  const phase = snapshot?.phase ?? "idle";
  const isFinalizing = phase === "finalizing";

  if (!snapshot || phase === "idle") {
    return null;
  }

  const isWarningStatus =
    snapshot.lastStatus === "low-confidence-mismatch" ||
    snapshot.lastStatus === "max-height-reached";
  const isErrorStatus = snapshot.lastStatus === "error";
  const beaconTone = isErrorStatus ? "destructive" : isWarningStatus ? "warning" : "positive";
  const statusText = snapshot.statusMessage || "请缓慢向下滚动目标区域…";
  const actionsDisabled = isFinalizing || busyAction === "finish";

  return (
    <MotionProvider>
      <div className="fixed inset-0 flex items-center justify-center overflow-hidden bg-transparent p-0.5 select-none">
        <div className="flex h-11 w-full items-center gap-1 rounded-xl border border-border/75 bg-popover px-1.5 text-xs text-popover-foreground whitespace-nowrap shadow-[var(--shadow-overlay)]">
          <div
            role="presentation"
            title="拖动控制栏位置"
            onPointerDown={handleDragPointerDown}
            onPointerMove={handleDragPointerMove}
            onPointerUp={handleDragPointerEnd}
            onPointerCancel={handleDragPointerEnd}
            onLostPointerCapture={handleDragPointerEnd}
            className="inline-flex h-7 w-3.5 shrink-0 cursor-grab items-center justify-center text-muted-foreground transition-colors hover:text-foreground active:cursor-grabbing"
          >
            <GripVerticalIcon className="size-3.5" />
          </div>

          {isFinalizing ? (
            <Spinner className="size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <LiveBeacon
              active={snapshot.autoCapturing && !isErrorStatus}
              tone={beaconTone}
              className="mx-0.5 shrink-0"
            />
          )}

          {snapshot.previewDataUrl ? (
            <div
              title="最新拼接底部边缘实时预览"
              className="relative h-8 w-11 shrink-0 overflow-hidden rounded-[5px] border border-border/80 bg-muted/60"
            >
              <img
                src={snapshot.previewDataUrl}
                alt=""
                draggable={false}
                className="block h-full w-full object-cover object-bottom"
              />
            </div>
          ) : null}

          <div className="flex min-w-0 flex-1 flex-col justify-center overflow-hidden pr-0.5">
            <div className="truncate font-mono text-[11px] leading-tight font-medium text-foreground tabular-nums">
              {snapshot.frameCount} 帧 · {snapshot.totalHeight} px
            </div>
            <div
              title={statusText}
              className={cn(
                "truncate text-[10px] leading-tight",
                isErrorStatus
                  ? "text-destructive"
                  : isWarningStatus
                    ? "text-warning"
                    : "text-muted-foreground",
              )}
            >
              {statusText}
            </div>
          </div>

          <Separator orientation="vertical" className="h-4 shrink-0" />

          <button
            type="button"
            disabled={actionsDisabled || busyAction === "step"}
            title="手动抓取一帧"
            aria-label="抓一帧"
            onClick={() => void handleStep()}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-foreground transition-colors hover:bg-muted disabled:pointer-events-none disabled:opacity-40"
          >
            <CameraIcon className="size-3 shrink-0" />
            <span>抓一帧</span>
          </button>

          <button
            type="button"
            disabled={actionsDisabled || !snapshot.canUndo}
            title="撤销上一帧"
            aria-label="撤销上一帧"
            onClick={handleUndo}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-foreground transition-colors hover:bg-muted disabled:pointer-events-none disabled:opacity-40"
          >
            <Undo2Icon className="size-3 shrink-0" />
            <span>撤销</span>
          </button>

          <Separator orientation="vertical" className="h-4 shrink-0" />

          <button
            type="button"
            disabled={actionsDisabled}
            title="完成并进入精修"
            aria-label="精修"
            onClick={() => void handleFinish("studio")}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-foreground transition-colors hover:bg-muted disabled:pointer-events-none disabled:opacity-40"
          >
            <PencilIcon className="size-3 shrink-0" />
            <span>精修</span>
          </button>

          <button
            type="button"
            disabled={actionsDisabled}
            title="完成并贴图置顶"
            aria-label="贴图"
            onClick={() => void handleFinish("pin")}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-foreground transition-colors hover:bg-muted disabled:pointer-events-none disabled:opacity-40"
          >
            <PinIcon className="size-3 shrink-0" />
            <span>贴图</span>
          </button>

          <button
            type="button"
            disabled={actionsDisabled}
            title="完成并复制到剪贴板"
            aria-label="完成复制"
            onClick={() => void handleFinish("copy")}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md bg-primary px-2.5 text-[11px] font-medium text-primary-foreground shadow-[var(--shadow-btn-primary)] transition-opacity hover:opacity-90 disabled:pointer-events-none disabled:opacity-50"
          >
            <CheckIcon className="size-3 shrink-0" />
            <span>完成复制</span>
          </button>

          <button
            type="button"
            title="取消滚动截屏 (Esc)"
            aria-label="取消滚动截屏"
            onClick={handleCancel}
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <XIcon className="size-3.5" />
          </button>
        </div>
      </div>
    </MotionProvider>
  );
}
