import { Separator, cn, useTheme } from "@snap/design";
import { CheckIcon, CopyIcon, LockIcon, LockOpenIcon, PencilIcon, XIcon } from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
} from "react";
import type { PinWindowState } from "../../../shared/ipc";

interface DragSession {
  readonly pointerId: number;
  lastScreenX: number;
  lastScreenY: number;
}

const INTRO_CHROME_DURATION_MS = 1800;

const OPTICAL_PILL_STYLE: CSSProperties = {
  backgroundColor: "var(--surface-optical-pill)",
  color: "#fafafa",
  boxShadow: "0 0 0 1px rgba(255, 255, 255, 0.18), 0 4px 12px rgba(0, 0, 0, 0.5)",
};

const COMPACT_WIDTH_THRESHOLD = 240;
const MIN_ZOOM = 0.25;
const MAX_ZOOM = 4;
const ZOOM_STEP = 0.1;
const MIN_OPACITY = 0.2;
const MAX_OPACITY = 1;
const OPACITY_WHEEL_STEP = 0.05;
const ZOOM_WHEEL_THRESHOLD = 24;
const OPACITY_WHEEL_THRESHOLD = 16;
const READOUT_DURATION_MS = 700;
const COPY_FEEDBACK_MS = 1200;

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function nextCycledOpacity(current: number): number {
  if (current > 0.85) return 0.7;
  if (current > 0.55) return 0.45;
  return 1;
}

function stepPinZoom(current: number, direction: 1 | -1): number {
  if (direction < 0 && current <= MIN_ZOOM) {
    return MIN_ZOOM;
  }
  if (direction > 0 && current < 0.3) {
    return 0.3;
  }
  const snapped = Math.round(current * 10) / 10;
  const next = Math.round((snapped + direction * ZOOM_STEP) * 100) / 100;
  return clampNumber(next, MIN_ZOOM, MAX_ZOOM);
}

function stepPinOpacity(current: number, direction: 1 | -1): number {
  const next = Math.round((current + direction * OPACITY_WHEEL_STEP) * 100) / 100;
  return clampNumber(next, MIN_OPACITY, MAX_OPACITY);
}

export function PinApp() {
  useTheme("system");

  const [pinState, setPinState] = useState<PinWindowState | null>(null);
  const [hovered, setHovered] = useState(false);
  const [introVisible, setIntroVisible] = useState(true);
  const [dragging, setDragging] = useState(false);
  const [copiedFlash, setCopiedFlash] = useState(false);
  const [readoutText, setReadoutText] = useState<string | null>(null);
  const [windowWidth, setWindowWidth] = useState<number>(() => window.innerWidth);

  const pinStateRef = useRef<PinWindowState | null>(null);
  const dragRef = useRef<DragSession | null>(null);
  const zoomWheelAccumRef = useRef(0);
  const opacityWheelAccumRef = useRef(0);
  const readoutTimerRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const introTimerRef = useRef<number | null>(null);

  const flashReadout = useCallback((label: string) => {
    setReadoutText(label);
    if (readoutTimerRef.current !== null) {
      window.clearTimeout(readoutTimerRef.current);
    }
    readoutTimerRef.current = window.setTimeout(() => {
      setReadoutText(null);
      readoutTimerRef.current = null;
    }, READOUT_DURATION_MS);
  }, []);

  const applyPatch = useCallback(
    (patch: { opacity?: number; zoom?: number; clickThrough?: boolean }) => {
      const current = pinStateRef.current;
      if (!current) return;
      const optimistic: PinWindowState = {
        ...current,
        ...(patch.opacity !== undefined ? { opacity: patch.opacity } : {}),
        ...(patch.zoom !== undefined ? { zoom: patch.zoom } : {}),
        ...(patch.clickThrough !== undefined ? { clickThrough: patch.clickThrough } : {}),
      };
      pinStateRef.current = optimistic;
      setPinState(optimistic);
      void window.desktop?.pin.update(current.pinId, patch);
    },
    [],
  );

  const handleCopy = useCallback(async () => {
    const current = pinStateRef.current;
    if (!current) return;
    const result = await window.desktop?.studio.copyItem(current.itemId);
    if (result?.ok) {
      setCopiedFlash(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedFlash(false);
        copyTimerRef.current = null;
      }, COPY_FEEDBACK_MS);
    }
  }, []);

  const handleResetZoom = useCallback(() => {
    const current = pinStateRef.current;
    if (!current) return;
    applyPatch({ zoom: 1 });
    flashReadout("100%");
  }, [applyPatch, flashReadout]);

  const handleCycleOpacity = useCallback(() => {
    const current = pinStateRef.current;
    if (!current) return;
    const next = nextCycledOpacity(current.opacity);
    applyPatch({ opacity: next });
    flashReadout(`${Math.round(next * 100)}%`);
  }, [applyPatch, flashReadout]);

  const handleToggleClickThrough = useCallback(() => {
    const current = pinStateRef.current;
    if (!current) return;
    const next = !current.clickThrough;
    applyPatch({ clickThrough: next });
    flashReadout(next ? "穿透已开" : "恢复交互");
  }, [applyPatch, flashReadout]);

  const handleEditInStudio = useCallback(() => {
    const current = pinStateRef.current;
    if (!current) return;
    void window.desktop?.pin.editInStudio(current.itemId);
  }, []);

  const handleClose = useCallback(() => {
    const current = pinStateRef.current;
    if (current) {
      void window.desktop?.pin.close(current.pinId);
      return;
    }
    void window.desktop?.pin.closeCurrent();
  }, []);

  // Subscribe to pin init/state updates and pull initial state to eliminate did-finish-load races
  useEffect(() => {
    const desktop = window.desktop;
    if (!desktop) return;

    let cancelled = false;
    const hydrateState = (state: PinWindowState) => {
      pinStateRef.current = state;
      setPinState(state);
      setWindowWidth(window.innerWidth);
    };

    const unsubInit = desktop.pin.onInit((state) => {
      hydrateState(state);
    });

    const unsubState = desktop.pin.onStateChanged((state) => {
      const prev = pinStateRef.current;
      hydrateState(state);
      if (prev && prev.clickThrough !== state.clickThrough) {
        flashReadout(state.clickThrough ? "穿透已开" : "恢复交互");
      }
    });

    void desktop.pin
      .getInitState()
      .then((initial) => {
        if (!cancelled && initial && !pinStateRef.current) {
          hydrateState(initial);
        }
      })
      .catch(() => {
        // Ignore if init pull is unavailable in browser preview
      });

    introTimerRef.current = window.setTimeout(() => {
      setIntroVisible(false);
      introTimerRef.current = null;
    }, INTRO_CHROME_DURATION_MS);

    return () => {
      cancelled = true;
      unsubInit();
      unsubState();
      if (introTimerRef.current !== null) {
        window.clearTimeout(introTimerRef.current);
        introTimerRef.current = null;
      }
    };
  }, [flashReadout]);

  // Pointer-capture drag controller (avoids -webkit-app-region: drag swallowing hover & button clicks on macOS)
  const handleDragPointerDown = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    setHovered(true);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic events without active pointer
    }
    dragRef.current = {
      pointerId: event.pointerId,
      lastScreenX: event.screenX,
      lastScreenY: event.screenY,
    };
    setDragging(true);
  }, []);

  const handleDragPointerMove = useCallback((event: PointerEvent<HTMLDivElement>) => {
    setHovered(true);
    const active = dragRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    const dx = Math.round(event.screenX - active.lastScreenX);
    const dy = Math.round(event.screenY - active.lastScreenY);
    if (dx === 0 && dy === 0) return;
    active.lastScreenX += dx;
    active.lastScreenY += dy;
    window.desktop?.pin.moveBy(dx, dy);
  }, []);

  const handleDragPointerEnd = useCallback((event: PointerEvent<HTMLDivElement>) => {
    const active = dragRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore if pointer already released
    }
  }, []);

  // Cleanup timers on unmount
  useEffect(() => {
    return () => {
      if (readoutTimerRef.current !== null) {
        window.clearTimeout(readoutTimerRef.current);
      }
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  // Track window width for compact chrome adaptation (< 240px)
  useEffect(() => {
    const handleResize = () => {
      setWindowWidth(window.innerWidth);
    };
    const handleBlur = () => {
      setHovered(false);
    };
    window.addEventListener("resize", handleResize);
    window.addEventListener("blur", handleBlur);
    return () => {
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("blur", handleBlur);
    };
  }, []);

  // Wheel gestures: zoom (25%-400% in 10% steps) & Option + wheel smooth opacity (20%-100%)
  useEffect(() => {
    const handleWheel = (event: WheelEvent) => {
      const current = pinStateRef.current;
      if (!current || event.deltaY === 0) return;
      event.preventDefault();

      if (event.altKey) {
        opacityWheelAccumRef.current += event.deltaY;
        if (Math.abs(opacityWheelAccumRef.current) < OPACITY_WHEEL_THRESHOLD) {
          return;
        }
        const direction: 1 | -1 = opacityWheelAccumRef.current < 0 ? 1 : -1;
        opacityWheelAccumRef.current = 0;
        const nextOpacity = stepPinOpacity(current.opacity, direction);
        if (nextOpacity !== current.opacity) {
          applyPatch({ opacity: nextOpacity });
        }
        flashReadout(`α ${Math.round(nextOpacity * 100)}%`);
        return;
      }

      zoomWheelAccumRef.current += event.deltaY;
      if (Math.abs(zoomWheelAccumRef.current) < ZOOM_WHEEL_THRESHOLD) {
        return;
      }
      const direction: 1 | -1 = zoomWheelAccumRef.current < 0 ? 1 : -1;
      zoomWheelAccumRef.current = 0;
      const nextZoom = stepPinZoom(current.zoom, direction);
      if (nextZoom !== current.zoom) {
        applyPatch({ zoom: nextZoom });
      }
      flashReadout(`${Math.round(nextZoom * 100)}%`);
    };

    window.addEventListener("wheel", handleWheel, { passive: false });
    return () => window.removeEventListener("wheel", handleWheel);
  }, [applyPatch, flashReadout]);

  // Keyboard shortcuts: Esc close (works even before hydration), Cmd/Ctrl+C copy, E edit in Studio, 0 reset zoom
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        handleClose();
        return;
      }

      const current = pinStateRef.current;
      if (!current) return;

      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "c") {
        event.preventDefault();
        void handleCopy();
        return;
      }

      if (!event.metaKey && !event.ctrlKey && !event.altKey && event.key.toLowerCase() === "e") {
        event.preventDefault();
        handleEditInStudio();
        return;
      }

      if (!event.altKey && event.key === "0") {
        event.preventDefault();
        handleResetZoom();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [handleClose, handleCopy, handleEditInStudio, handleResetZoom]);

  if (!pinState) {
    return null;
  }

  const isCompact = windowWidth < COMPACT_WIDTH_THRESHOLD;
  const opacityPercent = Math.round(pinState.opacity * 100);
  const isScaled = Math.abs(pinState.zoom - 1) > 0.01;
  const showChrome = (hovered || introVisible) && !pinState.clickThrough;

  return (
    <div
      className={cn(
        "fixed inset-0 select-none overflow-hidden rounded-lg shadow-[var(--shadow-overlay)]",
        dragging ? "cursor-grabbing" : "cursor-grab",
      )}
      onPointerEnter={() => setHovered(true)}
      onPointerMove={handleDragPointerMove}
      onPointerDown={handleDragPointerDown}
      onPointerUp={handleDragPointerEnd}
      onPointerCancel={handleDragPointerEnd}
      onPointerLeave={() => {
        if (!dragRef.current) {
          setHovered(false);
          setIntroVisible(false);
        }
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        setHovered(true);
      }}
    >
      {/* Borderless draggable screenshot surface */}
      <img
        src={pinState.imageUrl}
        alt=""
        draggable={false}
        className="pointer-events-none block h-full w-full select-none object-contain"
      />

      {/* Crisp 1px inset hairline frame so border stays visible at transparent window edges */}
      <div className="pointer-events-none fixed inset-0 rounded-lg ring-1 ring-inset ring-border" />

      {/* Hover PinChrome Pill (32px Solid 1px Hairline) */}
      <div
        onPointerDown={(event) => event.stopPropagation()}
        onPointerMove={(event) => event.stopPropagation()}
        className={cn(
          "fixed top-2 left-1/2 z-20 flex h-8 max-w-[calc(100%-16px)] -translate-x-1/2 cursor-default items-center gap-0.5 rounded-xl bg-popover p-1 text-popover-foreground whitespace-nowrap shadow-[var(--shadow-overlay)] transition-opacity duration-150",
          showChrome ? "pointer-events-auto opacity-100" : "pointer-events-none opacity-0",
        )}
      >
        <button
          type="button"
          title="切换透明度（Option + 滚轮微调）"
          aria-label={`当前透明度 ${opacityPercent}%`}
          onClick={handleCycleOpacity}
          className="inline-flex h-6 shrink-0 items-center justify-center rounded-lg px-2 font-mono text-[11px] font-medium tabular-nums text-foreground hover:bg-muted"
        >
          {opacityPercent}%
        </button>

        <Separator orientation="vertical" className="mx-0.5 h-3.5 shrink-0" />

        {!isCompact ? (
          <>
            <button
              type="button"
              title="重置 1:1 缩放 (0)"
              aria-label="重置 1:1 缩放"
              onClick={handleResetZoom}
              className={cn(
                "inline-flex h-6 shrink-0 items-center justify-center rounded-lg px-1.5 font-mono text-[11px] tabular-nums hover:bg-muted",
                isScaled
                  ? "font-medium text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              1:1
            </button>

            <button
              type="button"
              title="在 Studio 中编辑 (E)"
              aria-label="在 Studio 中编辑"
              onClick={handleEditInStudio}
              className="inline-flex size-6 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <PencilIcon className="size-3.5" />
            </button>
          </>
        ) : null}

        <button
          type="button"
          title="复制图片 (⌘C)"
          aria-label="复制图片"
          onClick={() => void handleCopy()}
          className={cn(
            "inline-flex size-6 shrink-0 items-center justify-center rounded-lg hover:bg-muted",
            copiedFlash ? "text-positive" : "text-muted-foreground hover:text-foreground",
          )}
        >
          {copiedFlash ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
        </button>

        <button
          type="button"
          title={pinState.clickThrough ? "关闭鼠标穿透" : "开启鼠标穿透"}
          aria-label="切换鼠标穿透"
          aria-pressed={pinState.clickThrough}
          onClick={handleToggleClickThrough}
          className={cn(
            "inline-flex size-6 shrink-0 items-center justify-center rounded-lg transition-colors",
            pinState.clickThrough
              ? "bg-signal-soft text-foreground"
              : "text-muted-foreground hover:bg-muted hover:text-foreground",
          )}
        >
          {pinState.clickThrough ? (
            <LockIcon className="size-3.5" />
          ) : (
            <LockOpenIcon className="size-3.5" />
          )}
        </button>

        <button
          type="button"
          title="关闭贴图 (Esc)"
          aria-label="关闭贴图"
          onClick={handleClose}
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <XIcon className="size-3.5" />
        </button>
      </div>

      {/* Subtle click-through recovery hint so locked pins never feel stuck */}
      {pinState.clickThrough ? (
        <div
          style={OPTICAL_PILL_STYLE}
          className="pointer-events-none fixed bottom-2 left-1/2 flex h-6 -translate-x-1/2 items-center gap-1 rounded-md px-2 font-mono text-[10px] font-medium whitespace-nowrap tabular-nums opacity-80"
        >
          <LockIcon className="size-3 shrink-0" />
          <span>穿透中 · ⌃⇧T 恢复</span>
        </div>
      ) : null}

      {/* Centered 28px Solid Optical Readout Pill (700ms zoom/opacity feedback) */}
      {readoutText ? (
        <div
          style={OPTICAL_PILL_STYLE}
          className="pointer-events-none fixed top-1/2 left-1/2 flex h-7 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-lg px-2.5 font-mono text-xs font-medium whitespace-nowrap tabular-nums"
        >
          {readoutText}
        </div>
      ) : null}
    </div>
  );
}
