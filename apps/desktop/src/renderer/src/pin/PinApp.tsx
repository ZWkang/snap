import type { OcrTableData } from "@snap/core";
import { Separator, cn } from "@snap/design";
import {
  CheckIcon,
  CopyIcon,
  Loader2Icon,
  LockIcon,
  LockOpenIcon,
  MoveUpRightIcon,
  PencilIcon,
  ScanTextIcon,
  Table2Icon,
  XIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
} from "react";
import {
  PIN_MAX_OPACITY,
  PIN_MAX_ZOOM,
  PIN_MIN_OPACITY,
  PIN_MIN_ZOOM,
  type PinWindowState,
} from "../../../shared/ipc";
import { IS_MAC, formatKey } from "../lib/platform";

import { useAppTheme } from "../lib/use-app-theme";

interface DragSession {
  readonly pointerId: number;
  readonly startScreenX: number;
  readonly startScreenY: number;
  moved: boolean;
}

const INTRO_CHROME_DURATION_MS = 1800;
const COMPACT_WIDTH_THRESHOLD = 220;
const ZOOM_STEP = 0.1;
const OPACITY_WHEEL_STEP = 0.05;
const ZOOM_WHEEL_THRESHOLD = 24;
const OPACITY_WHEEL_THRESHOLD = 16;
const READOUT_DURATION_MS = 850;
const COPY_FEEDBACK_MS = 1200;
const PULSE_FEEDBACK_MS = 900;

const OPTICAL_PILL_STYLE: CSSProperties = {
  backgroundColor: "var(--surface-optical-pill)",
  color: "#fafafa",
  boxShadow: "0 0 0 1px rgba(255, 255, 255, 0.16), 0 4px 12px rgba(0, 0, 0, 0.45)",
};

const LOCK_CHIP_STYLE: CSSProperties = {
  backgroundColor: "rgba(10, 10, 10, 0.9)",
  color: "#f59e0b",
  boxShadow: "0 0 0 1px rgba(245, 158, 11, 0.42), 0 4px 12px rgba(0, 0, 0, 0.45)",
};

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function nextCycledOpacity(current: number): number {
  if (current > 0.85) return 0.7;
  if (current > 0.55) return 0.45;
  return 1;
}

function stepPinZoom(current: number, direction: 1 | -1): number {
  if (direction < 0 && current <= PIN_MIN_ZOOM) {
    return PIN_MIN_ZOOM;
  }
  if (direction > 0 && current < 0.3) {
    return 0.3;
  }
  const snapped = Math.round(current * 10) / 10;
  const next = Math.round((snapped + direction * ZOOM_STEP) * 100) / 100;
  return clampNumber(next, PIN_MIN_ZOOM, PIN_MAX_ZOOM);
}

function stepPinOpacity(current: number, direction: 1 | -1): number {
  const next = Math.round((current + direction * OPACITY_WHEEL_STEP) * 100) / 100;
  return clampNumber(next, PIN_MIN_OPACITY, PIN_MAX_OPACITY);
}

export function PinApp() {
  useAppTheme();

  const [pinState, setPinState] = useState<PinWindowState | null>(null);
  const [hovered, setHovered] = useState(false);
  const [introVisible, setIntroVisible] = useState(true);
  const [dragging, setDragging] = useState(false);
  const [copiedFlash, setCopiedFlash] = useState(false);
  const [ocrBusy, setOcrBusy] = useState(false);
  const [ocrTable, setOcrTable] = useState<OcrTableData | null>(null);
  const [pulsing, setPulsing] = useState(false);
  const [readoutText, setReadoutText] = useState<string | null>(null);
  const [windowWidth, setWindowWidth] = useState<number>(() => window.innerWidth);
  const [clickThroughHotkey, setClickThroughHotkey] = useState<string>(
    () => window.desktop?.hotkeys.togglePinClickThrough ?? "Control+Shift+T",
  );
  const pinWheelModeRef = useRef<"zoom" | "opacity">("zoom");

  const pinStateRef = useRef<PinWindowState | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const ocrBusyRef = useRef(false);
  const saveBusyRef = useRef(false);
  const dragRef = useRef<DragSession | null>(null);
  const justDraggedUntilRef = useRef(0);
  const zoomWheelAccumRef = useRef(0);
  const opacityWheelAccumRef = useRef(0);
  const readoutTimerRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const introTimerRef = useRef<number | null>(null);
  const pulseTimerRef = useRef<number | null>(null);

  const flashReadout = useCallback((label: string, durationMs = READOUT_DURATION_MS) => {
    setReadoutText(label);
    if (readoutTimerRef.current !== null) {
      window.clearTimeout(readoutTimerRef.current);
    }
    readoutTimerRef.current = window.setTimeout(() => {
      setReadoutText(null);
      readoutTimerRef.current = null;
    }, durationMs);
  }, []);

  const triggerCopiedFlash = useCallback(() => {
    setCopiedFlash(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedFlash(false);
      copyTimerRef.current = null;
    }, COPY_FEEDBACK_MS);
  }, []);

  const triggerPulseHighlight = useCallback(() => {
    setPulsing(true);
    if (pulseTimerRef.current !== null) {
      window.clearTimeout(pulseTimerRef.current);
    }
    pulseTimerRef.current = window.setTimeout(() => {
      setPulsing(false);
      pulseTimerRef.current = null;
    }, PULSE_FEEDBACK_MS);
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
      triggerCopiedFlash();
      flashReadout("已复制图片");
    }
  }, [flashReadout, triggerCopiedFlash]);

  const handleOcr = useCallback(async () => {
    const current = pinStateRef.current;
    if (!current || !window.desktop || ocrBusyRef.current) return;
    ocrBusyRef.current = true;
    setOcrBusy(true);
    flashReadout("识别中…");
    try {
      const result = await window.desktop.ocr.recognizeItem(current.itemId, undefined, "rendered");
      if (!mountedRef.current || pinStateRef.current?.itemId !== current.itemId) return;
      if (!result.ok) {
        flashReadout("OCR 不可用");
        return;
      }
      const detectedTable = result.table ?? null;
      setOcrTable(detectedTable);
      if (!result.fullText.trim()) {
        const firstQr = result.qrCodes?.[0];
        if (firstQr) {
          await window.desktop.clipboard.writeText(firstQr.payload);
          if (!mountedRef.current) return;
          flashReadout("二维码已复制");
          return;
        }
        flashReadout("未识别到文字");
        return;
      }
      await window.desktop.clipboard.writeText(result.fullText);
      if (!mountedRef.current) return;
      if (detectedTable) {
        flashReadout(
          `OCR 已复制 · 表格 ${detectedTable.rowCount}×${detectedTable.columnCount}`,
          1600,
        );
      } else {
        flashReadout("OCR 已复制");
      }
    } catch {
      if (mountedRef.current) {
        flashReadout("OCR 失败");
      }
    } finally {
      ocrBusyRef.current = false;
      if (mountedRef.current) {
        setOcrBusy(false);
      }
    }
  }, [flashReadout]);

  const handleCopyMarkdownTable = useCallback(async () => {
    const current = pinStateRef.current;
    if (!current || !window.desktop) return;
    if (ocrTable) {
      try {
        await window.desktop.clipboard.writeText(ocrTable.markdown);
        if (mountedRef.current) {
          flashReadout(`Markdown 表格已复制 (${ocrTable.rowCount}×${ocrTable.columnCount})`, 1400);
        }
      } catch {
        if (mountedRef.current) {
          flashReadout("复制表格失败");
        }
      }
      return;
    }

    if (ocrBusyRef.current) return;
    ocrBusyRef.current = true;
    setOcrBusy(true);
    flashReadout("识别表格中…");
    try {
      const result = await window.desktop.ocr.recognizeItem(current.itemId, "smart", "rendered");
      if (!mountedRef.current || pinStateRef.current?.itemId !== current.itemId) return;
      if (!result.ok) {
        flashReadout("OCR 不可用");
        return;
      }
      const detectedTable = result.table ?? null;
      setOcrTable(detectedTable);
      if (!detectedTable) {
        flashReadout("未识别到表格");
        return;
      }
      await window.desktop.clipboard.writeText(detectedTable.markdown);
      if (!mountedRef.current) return;
      flashReadout(
        `Markdown 表格已复制 (${detectedTable.rowCount}×${detectedTable.columnCount})`,
        1400,
      );
    } catch {
      if (mountedRef.current) {
        flashReadout("复制表格失败");
      }
    } finally {
      ocrBusyRef.current = false;
      if (mountedRef.current) {
        setOcrBusy(false);
      }
    }
  }, [flashReadout, ocrTable]);

  const handleSave = useCallback(async () => {
    const current = pinStateRef.current;
    if (!current || !window.desktop || saveBusyRef.current) return;
    saveBusyRef.current = true;
    try {
      const res = await window.desktop.pin.saveItem(current.pinId);
      if (!mountedRef.current) return;
      if (!res.ok && !res.cancelled) {
        flashReadout("保存失败");
      }
    } catch {
      if (mountedRef.current) {
        flashReadout("保存失败");
      }
    } finally {
      saveBusyRef.current = false;
    }
  }, [flashReadout]);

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
    flashReadout(`α ${Math.round(next * 100)}%`);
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

  const pinItemId = pinState?.itemId ?? null;
  const pinImageUrl = pinState?.imageUrl ?? null;
  useEffect(() => {
    setOcrTable(null);
  }, [pinImageUrl, pinItemId]);

  // Subscribe to pin init/state/feedback updates and pull initial state to eliminate did-finish-load races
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
      } else if (
        prev &&
        state.pulseToken !== undefined &&
        state.pulseToken > (prev.pulseToken ?? 0)
      ) {
        triggerPulseHighlight();
        flashReadout("已置顶此贴图");
      }
    });

    const unsubFeedback = desktop.pin.onActionFeedback((payload) => {
      if (payload.copied) {
        triggerCopiedFlash();
      }
      flashReadout(payload.label);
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
      unsubFeedback();
      if (introTimerRef.current !== null) {
        window.clearTimeout(introTimerRef.current);
        introTimerRef.current = null;
      }
      if (pulseTimerRef.current !== null) {
        window.clearTimeout(pulseTimerRef.current);
        pulseTimerRef.current = null;
      }
      if (readoutTimerRef.current !== null) {
        window.clearTimeout(readoutTimerRef.current);
        readoutTimerRef.current = null;
      }
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, [flashReadout, triggerCopiedFlash, triggerPulseHighlight]);

  // Anchored drag controller using main-process global DIP cursor (eliminates mixed-DPI drift)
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
      startScreenX: event.screenX,
      startScreenY: event.screenY,
      moved: false,
    };
    window.desktop?.pin.startDrag();
    setDragging(true);
  }, []);

  const handleDragPointerMove = useCallback((event: PointerEvent<HTMLDivElement>) => {
    setHovered(true);
    const active = dragRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    if (
      !active.moved &&
      Math.hypot(event.screenX - active.startScreenX, event.screenY - active.startScreenY) >= 3
    ) {
      active.moved = true;
    }
    window.desktop?.pin.dragMove();
  }, []);

  const handleDragPointerEnd = useCallback((event: PointerEvent<HTMLDivElement>) => {
    const active = dragRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    if (active.moved) {
      justDraggedUntilRef.current = performance.now() + 260;
    }
    window.desktop?.pin.endDrag();
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore if pointer capture already ended
    }
  }, []);

  // Track window resize for compact <220px layout
  useEffect(() => {
    const onResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Clean up timers on unmount
  useEffect(() => {
    return () => {
      if (readoutTimerRef.current !== null) window.clearTimeout(readoutTimerRef.current);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
    };
  }, []);

  // Sync pinWheelMode and togglePinClickThrough hotkey from main process settings
  useEffect(() => {
    const desktop = window.desktop;
    if (!desktop) return;
    let cancelled = false;
    void desktop.settings
      .getState()
      .then((snap) => {
        if (!cancelled && snap) {
          pinWheelModeRef.current = snap.preferences.pinWheelMode;
          setClickThroughHotkey(snap.preferences.hotkeys.togglePinClickThrough);
        }
      })
      .catch(() => undefined);
    const unsub = desktop.settings.onChanged((snap) => {
      pinWheelModeRef.current = snap.preferences.pinWheelMode;
      setClickThroughHotkey(snap.preferences.hotkeys.togglePinClickThrough);
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, []);

  // Wheel interactions: default Scroll -> Zoom (or Opacity if preferred), Alt flips mode
  useEffect(() => {
    const handleWheel = (event: WheelEvent) => {
      const current = pinStateRef.current;
      if (!current || current.clickThrough) return;
      event.preventDefault();

      const adjustOpacity = pinWheelModeRef.current === "opacity" ? !event.altKey : event.altKey;

      if (adjustOpacity) {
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

  // Keyboard shortcuts: Esc close, Cmd/Ctrl+C copy, O OCR, E edit in Studio, 0 reset zoom
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const current = pinStateRef.current;
      if (current?.clickThrough) return;

      if (event.key === "Escape") {
        event.preventDefault();
        handleClose();
        return;
      }

      if (!current) return;

      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "c") {
        event.preventDefault();
        void handleCopy();
        return;
      }

      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "t") {
        if (event.repeat) return;
        event.preventDefault();
        void window.desktop?.pin.reopenLast().then((res) => {
          if (mountedRef.current && res && !res.ok) {
            flashReadout("无最近关闭贴图");
          }
        });
        return;
      }

      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        if (event.repeat) return;
        event.preventDefault();
        void handleSave();
        return;
      }

      if (!event.metaKey && !event.ctrlKey && !event.altKey && event.key.toLowerCase() === "o") {
        if (event.repeat) return;
        event.preventDefault();
        if (event.shiftKey) {
          void handleCopyMarkdownTable();
        } else {
          void handleOcr();
        }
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
  }, [
    handleClose,
    handleCopy,
    handleCopyMarkdownTable,
    handleEditInStudio,
    handleOcr,
    handleResetZoom,
    handleSave,
  ]);

  if (!pinState) {
    return null;
  }

  const isCompact = windowWidth < COMPACT_WIDTH_THRESHOLD;
  const opacityPercent = Math.round(pinState.opacity * 100);
  const zoomPercent = Math.round(pinState.zoom * 100);
  const isScaled = Math.abs(pinState.zoom - 1) > 0.01;
  const showChrome = (hovered || introVisible) && !pinState.clickThrough;

  return (
    <div
      className={cn(
        "fixed inset-0 select-none overflow-hidden rounded-[10px]",
        dragging ? "cursor-grabbing" : "cursor-grab",
      )}
      onPointerEnter={() => setHovered(true)}
      onPointerMove={handleDragPointerMove}
      onPointerDown={handleDragPointerDown}
      onPointerUp={handleDragPointerEnd}
      onPointerCancel={handleDragPointerEnd}
      onLostPointerCapture={handleDragPointerEnd}
      onPointerLeave={() => {
        if (!dragRef.current) {
          setHovered(false);
          setIntroVisible(false);
        }
      }}
      onDoubleClick={() => {
        if (pinState.clickThrough || performance.now() < justDraggedUntilRef.current) return;
        handleClose();
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        if (pinState.clickThrough) return;
        setHovered(true);
        void window.desktop?.pin.showContextMenu(pinState.pinId);
      }}
    >
      {/* Borderless draggable screenshot surface filling 100% of the aspect-locked pin window */}
      <img
        src={pinState.imageUrl}
        alt=""
        draggable={false}
        className="pointer-events-none block h-full w-full select-none"
      />

      {/* Crisp dual-contrast hairline rim (zero blurry halo; readable over both light and dark backgrounds) */}
      <div
        className={cn(
          "pointer-events-none fixed inset-0 rounded-[10px] transition-shadow duration-150",
          pulsing
            ? "ring-2 ring-inset ring-foreground"
            : pinState.clickThrough
              ? "ring-1 ring-inset ring-warning/80"
              : null,
        )}
        style={
          !pulsing && !pinState.clickThrough
            ? {
                boxShadow:
                  "inset 0 0 0 1px rgba(0, 0, 0, 0.24), inset 0 0 0 2px rgba(255, 255, 255, 0.14)",
              }
            : undefined
        }
      />

      {/* Scheme P1: Top-Right Light Corner Capsule (never blocks top-center content; collapses to [×] < 220px) */}
      <div
        onPointerDown={(event) => event.stopPropagation()}
        onPointerMove={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
        className={cn(
          "fixed top-2 right-2 z-20 flex h-7 max-w-[calc(100%-16px)] cursor-default items-center gap-0.5 rounded-[9px] bg-popover p-0.5 text-popover-foreground whitespace-nowrap shadow-[var(--shadow-overlay)] transition-opacity duration-150",
          showChrome ? "pointer-events-auto opacity-100" : "pointer-events-none opacity-0",
        )}
      >
        {!isCompact ? (
          <>
            <button
              type="button"
              title={`复制图片 (${formatKey("CommandOrControl+C")})`}
              aria-label="复制图片"
              onClick={() => void handleCopy()}
              className={cn(
                "inline-flex size-6 shrink-0 items-center justify-center rounded-md hover:bg-muted",
                copiedFlash ? "text-positive" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {copiedFlash ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
            </button>

            <button
              type="button"
              disabled={ocrBusy}
              title="OCR 提取文字 (O)"
              aria-label="OCR 提取文字"
              onClick={() => void handleOcr()}
              className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
            >
              {ocrBusy ? (
                <Loader2Icon className="size-3.5 animate-spin" />
              ) : (
                <ScanTextIcon className="size-3.5" />
              )}
            </button>

            {ocrTable ? (
              <button
                type="button"
                disabled={ocrBusy}
                title={`复制 Markdown 表格 (${ocrTable.rowCount}×${ocrTable.columnCount} · ⇧O)`}
                aria-label="复制 Markdown 表格"
                onClick={() => void handleCopyMarkdownTable()}
                className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
              >
                <Table2Icon className="size-3.5" />
              </button>
            ) : null}

            <button
              type="button"
              draggable
              title="按住拖出直接发送到聊天窗或编辑器"
              aria-label="拖出发送文件"
              onDragStart={(event) => {
                event.preventDefault();
                event.stopPropagation();
                window.desktop?.pin.startFileDrag(pinState.pinId);
              }}
              className="inline-flex size-6 shrink-0 cursor-grab items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground active:cursor-grabbing"
            >
              <MoveUpRightIcon className="size-3.5" />
            </button>

            <button
              type="button"
              title="进 Studio 编辑并自动收起贴图 (E)"
              aria-label="在 Studio 中编辑"
              onClick={handleEditInStudio}
              className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <PencilIcon className="size-3.5" />
            </button>

            <button
              type="button"
              title={`开启鼠标穿透 (${formatKey(clickThroughHotkey)})`}
              aria-label="开启鼠标穿透"
              aria-pressed={pinState.clickThrough}
              onClick={handleToggleClickThrough}
              className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <LockOpenIcon className="size-3.5" />
            </button>

            <Separator orientation="vertical" className="mx-0.5 h-3.5 shrink-0" />
          </>
        ) : null}

        <button
          type="button"
          title="关闭贴图 (Esc / 双击)"
          aria-label="关闭贴图"
          onClick={handleClose}
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <XIcon className="size-3.5" />
        </button>
      </div>

      {/* Scheme P1: Bottom-Left Subtle Zoom & Opacity Status Pill (hidden when compact <220px) */}
      {!isCompact ? (
        <div
          style={OPTICAL_PILL_STYLE}
          onPointerDown={(event) => event.stopPropagation()}
          onPointerMove={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
          className={cn(
            "fixed bottom-2 left-2 z-20 flex h-6 cursor-default items-center gap-1 rounded-[7px] px-1.5 font-mono text-[10.5px] whitespace-nowrap tabular-nums transition-opacity duration-150",
            showChrome ? "pointer-events-auto opacity-100" : "pointer-events-none opacity-0",
          )}
        >
          <button
            type="button"
            title="点击重置 1:1 原始大小 (0)"
            aria-label={`当前缩放 ${zoomPercent}%，点击重置 1:1`}
            onClick={handleResetZoom}
            className="rounded px-0.5 text-white/90 hover:bg-white/15 hover:text-white"
          >
            {isScaled ? `${zoomPercent}%` : "1:1 · 100%"}
          </button>
          <span className="opacity-35">|</span>
          <button
            type="button"
            title={`点击切换透明度（${IS_MAC ? "Option" : "Alt"} + 滚轮微调）`}
            aria-label={`当前透明度 ${opacityPercent}%`}
            onClick={handleCycleOpacity}
            className="rounded px-0.5 text-white/90 hover:bg-white/15 hover:text-white"
          >
            α {opacityPercent}%
          </button>
        </div>
      ) : null}

      {/* Click-through recovery badge anchored at bottom-right */}
      {pinState.clickThrough ? (
        <div
          style={LOCK_CHIP_STYLE}
          className="pointer-events-none fixed right-2 bottom-2 z-20 flex h-6 items-center gap-1 rounded-[7px] px-2 font-mono text-[10.5px] font-medium whitespace-nowrap tabular-nums"
        >
          <LockIcon className="size-3 shrink-0" />
          <span>
            {isCompact
              ? `${formatKey(clickThroughHotkey)} 解锁`
              : `穿透中 · ${formatKey(clickThroughHotkey)} 解锁`}
          </span>
        </div>
      ) : null}

      {/* Centered 28px Solid Optical Readout Pill (transient zoom/opacity/OCR/copy feedback) */}
      {readoutText ? (
        <div
          style={OPTICAL_PILL_STYLE}
          className="pointer-events-none fixed top-1/2 left-1/2 z-30 flex h-7 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-lg px-2.5 font-mono text-xs font-medium whitespace-nowrap tabular-nums"
        >
          {readoutText}
        </div>
      ) : null}
    </div>
  );
}
