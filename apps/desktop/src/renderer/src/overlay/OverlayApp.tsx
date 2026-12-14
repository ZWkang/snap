import {
  clampRectToBounds,
  normalizeRect,
  nudgeRect,
  placeDimensionPill,
  placeFloatingHud,
  placeLoupe,
  resizeRectByHandle,
  toPhysicalRect,
  type Point,
  type Rect,
  type ResizeHandle,
  type Size,
} from "@snap/core";
import { Kbd, Separator, cn, useTheme } from "@snap/design";
import {
  AppWindowIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  PencilIcon,
  PinIcon,
  ScanTextIcon,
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
import type {
  CaptureCommitAction,
  OverlayPreparePayload,
  WindowSnapTarget,
} from "../../../shared/ipc";

const LOUPE_COLS = 15;
const LOUPE_ROWS = 11;
const LOUPE_CELL = 8;
const LOUPE_CANVAS_W = LOUPE_COLS * LOUPE_CELL;
const LOUPE_CANVAS_H = LOUPE_ROWS * LOUPE_CELL;
const LOUPE_BOX_SIZE = { width: 132, height: 140 } as const;
const DOCK_SIZE = { width: 476, height: 40 } as const;
const PILL_SIZE = { width: 136, height: 24 } as const;
const PILL_WITH_APP_SIZE = { width: 260, height: 24 } as const;
const DRAG_THRESHOLD_PX = 4;
const DOUBLE_CLICK_MS = 400;

const OPTICAL_PILL_STYLE: CSSProperties = {
  backgroundColor: "var(--surface-optical-pill)",
  color: "#fafafa",
  boxShadow: "0 0 0 1px rgba(255, 255, 255, 0.18), 0 4px 12px rgba(0, 0, 0, 0.5)",
};

type DragInteraction =
  | { readonly kind: "none" }
  | {
      readonly kind: "select";
      readonly start: Point;
      readonly moved: boolean;
      readonly snapCandidate: WindowSnapTarget | null;
    }
  | {
      readonly kind: "move";
      readonly originCursor: Point;
      readonly originRect: Rect;
      readonly moved: boolean;
    }
  | {
      readonly kind: "resize";
      readonly handle: ResizeHandle;
      readonly originCursor: Point;
      readonly originRect: Rect;
    };

interface RulerSegment {
  readonly id: "top" | "bottom" | "left" | "right";
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly distance: number;
  readonly label: string;
  readonly labelX: number;
  readonly labelY: number;
  readonly orientation: "vertical" | "horizontal";
}

const HANDLES: readonly {
  readonly id: ResizeHandle;
  readonly posClass: string;
  readonly cursor: string;
}[] = [
  { id: "nw", posClass: "-left-1 -top-1", cursor: "nwse-resize" },
  { id: "n", posClass: "left-1/2 -top-1 -translate-x-1/2", cursor: "ns-resize" },
  { id: "ne", posClass: "-right-1 -top-1", cursor: "nesw-resize" },
  { id: "e", posClass: "-right-1 top-1/2 -translate-y-1/2", cursor: "ew-resize" },
  { id: "se", posClass: "-right-1 -bottom-1", cursor: "nwse-resize" },
  { id: "s", posClass: "left-1/2 -bottom-1 -translate-x-1/2", cursor: "ns-resize" },
  { id: "sw", posClass: "-left-1 -bottom-1", cursor: "nesw-resize" },
  { id: "w", posClass: "-left-1 top-1/2 -translate-y-1/2", cursor: "ew-resize" },
];

function toHexByte(n: number): string {
  return n.toString(16).padStart(2, "0").toUpperCase();
}

function rgbToHex(r: number, g: number, b: number): string {
  return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
}

function clampValue(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

function findWindowAtPoint(
  windows: readonly WindowSnapTarget[],
  point: Point,
  viewportBounds: Rect,
): WindowSnapTarget | null {
  for (const win of windows) {
    const clamped = clampRectToBounds(win.bounds, viewportBounds);
    if (clamped.width < 8 || clamped.height < 8) continue;
    if (
      point.x >= clamped.x &&
      point.x <= clamped.x + clamped.width &&
      point.y >= clamped.y &&
      point.y <= clamped.y + clamped.height
    ) {
      return {
        windowId: win.windowId,
        appName: win.appName,
        title: win.title,
        bounds: clamped,
      };
    }
  }
  return null;
}

function placeWindowBadge(bounds: Rect, viewport: Size, safeTopInset: number): Point {
  const pillW = 220;
  const pillH = 24;
  const topFloor = Math.max(48, safeTopInset + 50);
  const x = Math.round(clampValue(bounds.x + 8, 8, viewport.width - pillW - 8));
  const aboveY = bounds.y - pillH - 6;
  if (aboveY >= topFloor) {
    return {
      x: Math.round(clampValue(bounds.x, 8, viewport.width - pillW - 8)),
      y: Math.round(aboveY),
    };
  }
  const insideY = Math.round(
    clampValue(Math.max(bounds.y + 10, topFloor), 8, viewport.height - pillH - 8),
  );
  return { x, y: insideY };
}

function computeRulerGuides(
  selection: Rect | null,
  cursor: Point,
  viewport: Size,
): readonly RulerSegment[] {
  const pillW = 72;
  const pillH = 20;

  let leftEdge: number;
  let rightEdge: number;
  let topEdge: number;
  let bottomEdge: number;
  let midX: number;
  let midY: number;

  if (selection && selection.width >= 4 && selection.height >= 4) {
    leftEdge = Math.round(selection.x);
    rightEdge = Math.round(selection.x + selection.width);
    topEdge = Math.round(selection.y);
    bottomEdge = Math.round(selection.y + selection.height);
    midX = Math.round(selection.x + selection.width / 2);
    midY = Math.round(selection.y + selection.height / 2);
  } else {
    const cx = Math.round(clampValue(cursor.x, 0, viewport.width));
    const cy = Math.round(clampValue(cursor.y, 0, viewport.height));
    leftEdge = cx;
    rightEdge = cx;
    topEdge = cy;
    bottomEdge = cy;
    midX = cx;
    midY = cy;
  }

  const distTop = Math.max(0, topEdge);
  const distBottom = Math.max(0, Math.round(viewport.height - bottomEdge));
  const distLeft = Math.max(0, leftEdge);
  const distRight = Math.max(0, Math.round(viewport.width - rightEdge));

  return [
    {
      id: "top",
      x1: midX,
      y1: 0,
      x2: midX,
      y2: topEdge,
      distance: distTop,
      label: `↑ ${distTop}px`,
      labelX: Math.round(clampValue(midX + 8, 8, viewport.width - pillW - 8)),
      labelY: Math.round(clampValue(distTop / 2 - pillH / 2, 8, viewport.height - pillH - 8)),
      orientation: "vertical",
    },
    {
      id: "bottom",
      x1: midX,
      y1: bottomEdge,
      x2: midX,
      y2: viewport.height,
      distance: distBottom,
      label: `↓ ${distBottom}px`,
      labelX: Math.round(clampValue(midX + 8, 8, viewport.width - pillW - 8)),
      labelY: Math.round(
        clampValue(bottomEdge + distBottom / 2 - pillH / 2, 8, viewport.height - pillH - 8),
      ),
      orientation: "vertical",
    },
    {
      id: "left",
      x1: 0,
      y1: midY,
      x2: leftEdge,
      y2: midY,
      distance: distLeft,
      label: `← ${distLeft}px`,
      labelX: Math.round(clampValue(distLeft / 2 - pillW / 2, 8, viewport.width - pillW - 8)),
      labelY: Math.round(clampValue(midY - pillH - 6, 8, viewport.height - pillH - 8)),
      orientation: "horizontal",
    },
    {
      id: "right",
      x1: rightEdge,
      y1: midY,
      x2: viewport.width,
      y2: midY,
      distance: distRight,
      label: `→ ${distRight}px`,
      labelX: Math.round(
        clampValue(rightEdge + distRight / 2 - pillW / 2, 8, viewport.width - pillW - 8),
      ),
      labelY: Math.round(clampValue(midY - pillH - 6, 8, viewport.height - pillH - 8)),
      orientation: "horizontal",
    },
  ];
}

export function OverlayApp() {
  useTheme("system");

  const stageRef = useRef<HTMLDivElement | null>(null);
  const backingCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const backingCtxRef = useRef<CanvasRenderingContext2D | null>(null);
  const loupeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const loupeCtxRef = useRef<CanvasRenderingContext2D | null>(null);
  const bitmapRef = useRef<ImageBitmap | null>(null);
  const dragRef = useRef<DragInteraction>({ kind: "none" });
  const exportingRef = useRef(false);
  const cursorRef = useRef<Point>({ x: 320, y: 240 });
  const selectionRef = useRef<Rect | null>(null);
  const hoveredWindowRef = useRef<WindowSnapTarget | null>(null);
  const sampledHexRef = useRef<string>("#0A0A0A");
  const lastSnapClickRef = useRef<{ windowId: number; at: number } | null>(null);
  const copiedHexTimerRef = useRef<number | null>(null);
  const readyTimerRef = useRef<number | null>(null);
  const moveRafRef = useRef<number | null>(null);
  const pendingMoveRef = useRef<Point | null>(null);
  const activePointerIdRef = useRef<number | null>(null);

  const [session, setSession] = useState<OverlayPreparePayload | null>(null);
  const [selection, setSelection] = useState<Rect | null>(null);
  const [cursor, setCursor] = useState<Point>({ x: 320, y: 240 });
  const [cursorInside, setCursorInside] = useState(false);
  const [sampledHex, setSampledHex] = useState<string>("#0A0A0A");
  const [isDragging, setIsDragging] = useState(false);
  const [copiedHexFlash, setCopiedHexFlash] = useState(false);
  const [snapMode, setSnapMode] = useState<"window" | "free">("window");
  const [hoveredWindow, setHoveredWindow] = useState<WindowSnapTarget | null>(null);
  const [snappedWindow, setSnappedWindow] = useState<WindowSnapTarget | null>(null);
  const [showRuler, setShowRuler] = useState(false);

  const updateSelection = useCallback((next: Rect | null) => {
    selectionRef.current = next;
    setSelection(next);
  }, []);

  const updateHoveredWindow = useCallback((next: WindowSnapTarget | null) => {
    if ((hoveredWindowRef.current?.windowId ?? null) === (next?.windowId ?? null)) {
      return;
    }
    hoveredWindowRef.current = next;
    setHoveredWindow(next);
  }, []);

  const releaseActivePointerCapture = useCallback(() => {
    const pointerId = activePointerIdRef.current;
    if (pointerId === null) return;
    activePointerIdRef.current = null;
    try {
      if (stageRef.current?.hasPointerCapture(pointerId)) {
        stageRef.current.releasePointerCapture(pointerId);
      }
    } catch {
      // Ignore if pointer already released by browser
    }
  }, []);

  const resetOverlay = useCallback(() => {
    releaseActivePointerCapture();
    if (moveRafRef.current !== null) {
      cancelAnimationFrame(moveRafRef.current);
      moveRafRef.current = null;
    }
    pendingMoveRef.current = null;
    if (readyTimerRef.current !== null) {
      window.clearTimeout(readyTimerRef.current);
      readyTimerRef.current = null;
    }
    dragRef.current = { kind: "none" };
    exportingRef.current = false;
    selectionRef.current = null;
    hoveredWindowRef.current = null;
    lastSnapClickRef.current = null;
    if (copiedHexTimerRef.current !== null) {
      window.clearTimeout(copiedHexTimerRef.current);
      copiedHexTimerRef.current = null;
    }
    setIsDragging(false);
    setCursorInside(false);
    setSelection(null);
    setSession(null);
    setCopiedHexFlash(false);
    setSnapMode("window");
    setHoveredWindow(null);
    setSnappedWindow(null);
    setShowRuler(false);

    if (bitmapRef.current) {
      bitmapRef.current.close();
      bitmapRef.current = null;
    }
    backingCtxRef.current = null;
    loupeCtxRef.current = null;
    const canvas = backingCanvasRef.current;
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }, [releaseActivePointerCapture]);

  const updateLoupeAt = useCallback((point: Point, currentSession: OverlayPreparePayload) => {
    const backing = backingCanvasRef.current;
    const loupe = loupeCanvasRef.current;
    if (!backing || !loupe || backing.width === 0 || backing.height === 0) return;

    const bCtx = backingCtxRef.current ?? backing.getContext("2d", { willReadFrequently: true });
    const lCtx = loupeCtxRef.current ?? loupe.getContext("2d");
    if (!bCtx || !lCtx) return;
    backingCtxRef.current = bCtx;
    loupeCtxRef.current = lCtx;

    const px = Math.min(
      backing.width - 1,
      Math.max(0, Math.round(point.x * currentSession.scaleFactor)),
    );
    const py = Math.min(
      backing.height - 1,
      Math.max(0, Math.round(point.y * currentSession.scaleFactor)),
    );

    const halfX = Math.floor(LOUPE_COLS / 2);
    const halfY = Math.floor(LOUPE_ROWS / 2);

    lCtx.imageSmoothingEnabled = false;
    lCtx.fillStyle = "#000000";
    lCtx.fillRect(0, 0, LOUPE_CANVAS_W, LOUPE_CANVAS_H);

    const sx = Math.max(0, px - halfX);
    const sy = Math.max(0, py - halfY);
    const sw = Math.min(backing.width - sx, LOUPE_COLS - (sx - (px - halfX)));
    const sh = Math.min(backing.height - sy, LOUPE_ROWS - (sy - (py - halfY)));
    const dx = (sx - (px - halfX)) * LOUPE_CELL;
    const dy = (sy - (py - halfY)) * LOUPE_CELL;

    if (sw > 0 && sh > 0) {
      lCtx.drawImage(backing, sx, sy, sw, sh, dx, dy, sw * LOUPE_CELL, sh * LOUPE_CELL);
    }

    // Crisp 1px subtle pixel grid lines
    lCtx.strokeStyle = "rgba(255, 255, 255, 0.08)";
    lCtx.lineWidth = 1;
    lCtx.beginPath();
    for (let c = 1; c < LOUPE_COLS; c++) {
      const gx = c * LOUPE_CELL + 0.5;
      lCtx.moveTo(gx, 0);
      lCtx.lineTo(gx, LOUPE_CANVAS_H);
    }
    for (let r = 1; r < LOUPE_ROWS; r++) {
      const gy = r * LOUPE_CELL + 0.5;
      lCtx.moveTo(0, gy);
      lCtx.lineTo(LOUPE_CANVAS_W, gy);
    }
    lCtx.stroke();

    const pixel = bCtx.getImageData(px, py, 1, 1).data;
    const nextHex = rgbToHex(pixel[0] ?? 0, pixel[1] ?? 0, pixel[2] ?? 0);
    if (nextHex !== sampledHexRef.current) {
      sampledHexRef.current = nextHex;
      setSampledHex(nextHex);
    }
  }, []);

  useEffect(() => {
    const desktop = window.desktop;
    if (!desktop) return;

    const unsubPrepare = desktop.overlay.onPrepare((payload) => {
      void (async () => {
        try {
          const response = await fetch(payload.imageUrl);
          const blob = await response.blob();
          const bitmap = await createImageBitmap(blob);

          if (bitmapRef.current) {
            bitmapRef.current.close();
          }
          bitmapRef.current = bitmap;

          const canvas = backingCanvasRef.current;
          if (canvas) {
            canvas.width = bitmap.width;
            canvas.height = bitmap.height;
            const ctx = canvas.getContext("2d", { willReadFrequently: true });
            backingCtxRef.current = ctx;
            if (ctx) {
              ctx.clearRect(0, 0, bitmap.width, bitmap.height);
              ctx.drawImage(bitmap, 0, 0);
            }
          }
          loupeCtxRef.current = null;

          const initPt: Point = {
            x: clampValue(payload.initialCursor.x, 0, payload.width),
            y: clampValue(payload.initialCursor.y, 0, payload.height),
          };
          const bounds: Rect = { x: 0, y: 0, width: payload.width, height: payload.height };
          const initialHover =
            payload.isFocusedDisplay && payload.windows.length > 0
              ? findWindowAtPoint(payload.windows, initPt, bounds)
              : null;

          dragRef.current = { kind: "none" };
          lastSnapClickRef.current = null;
          selectionRef.current = null;
          cursorRef.current = initPt;
          hoveredWindowRef.current = initialHover;
          setIsDragging(false);
          setCursor(initPt);
          setCursorInside(payload.isFocusedDisplay);
          setSelection(null);
          setSnapMode("window");
          setHoveredWindow(initialHover);
          setSnappedWindow(null);
          setShowRuler(false);
          setSession(payload);

          // Hidden macOS BrowserWindows pause requestAnimationFrame until shown,
          // so race rAF against a short 24ms fallback to avoid the 700ms ready stall.
          let notified = false;
          const notifyOnce = () => {
            if (notified) return;
            notified = true;
            if (readyTimerRef.current !== null) {
              window.clearTimeout(readyTimerRef.current);
              readyTimerRef.current = null;
            }
            desktop.overlay.notifyFrameReady(payload.sessionId, payload.displayId);
          };
          if (readyTimerRef.current !== null) {
            window.clearTimeout(readyTimerRef.current);
          }
          readyTimerRef.current = window.setTimeout(notifyOnce, 24);
          requestAnimationFrame(notifyOnce);
        } catch {
          desktop.overlay.notifyFrameReady(payload.sessionId, payload.displayId);
        }
      })();
    });

    const unsubReset = desktop.overlay.onReset(() => {
      resetOverlay();
    });

    return () => {
      unsubPrepare();
      unsubReset();
      if (copiedHexTimerRef.current !== null) {
        window.clearTimeout(copiedHexTimerRef.current);
      }
      if (readyTimerRef.current !== null) {
        window.clearTimeout(readyTimerRef.current);
      }
      if (moveRafRef.current !== null) {
        cancelAnimationFrame(moveRafRef.current);
      }
    };
  }, [resetOverlay]);

  useEffect(() => {
    if (!session || !session.isFocusedDisplay) return;
    updateLoupeAt(cursorRef.current, session);
  }, [session, updateLoupeAt]);

  const commitSelection = useCallback(
    async (
      action: CaptureCommitAction,
      overrideRect?: Rect,
      overrideWindow?: WindowSnapTarget | null,
    ) => {
      const desktop = window.desktop;
      const backing = backingCanvasRef.current;
      const targetRect = overrideRect ?? selectionRef.current;
      const targetWindow = overrideWindow !== undefined ? overrideWindow : snappedWindow;
      if (!desktop || !session || !targetRect || !backing || exportingRef.current) return;
      if (targetRect.width < 2 || targetRect.height < 2) return;

      exportingRef.current = true;
      try {
        const phys = toPhysicalRect(targetRect, session.scaleFactor, {
          width: backing.width,
          height: backing.height,
        });

        const exportCanvas = document.createElement("canvas");
        exportCanvas.width = phys.width;
        exportCanvas.height = phys.height;
        const ctx = exportCanvas.getContext("2d");
        if (!ctx) return;

        ctx.drawImage(
          backing,
          phys.x,
          phys.y,
          phys.width,
          phys.height,
          0,
          0,
          phys.width,
          phys.height,
        );

        const pngBlob = await new Promise<Blob | null>((resolve) =>
          exportCanvas.toBlob(resolve, "image/png"),
        );
        if (!pngBlob) return;

        const pngBytes = new Uint8Array(await pngBlob.arrayBuffer());
        await desktop.capture.commit({
          sessionId: session.sessionId,
          displayId: session.displayId,
          rect: targetRect,
          scaleFactor: session.scaleFactor,
          action,
          pngBytes,
          ...(targetWindow
            ? { appName: targetWindow.appName, windowTitle: targetWindow.title }
            : {}),
        });
      } finally {
        exportingRef.current = false;
      }
    },
    [session, snappedWindow],
  );

  // Global keyboard shortcuts inside active Overlay
  useEffect(() => {
    if (!session) return;

    const bounds: Rect = { x: 0, y: 0, width: session.width, height: session.height };
    const defaultAction: CaptureCommitAction = session.initialAction === "ocr" ? "ocr" : "copy";

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        void window.desktop?.capture.cancel();
        return;
      }

      if (event.key === "Tab") {
        event.preventDefault();
        setSnapMode((prev) => {
          const next = prev === "window" ? "free" : "window";
          if (next === "free") {
            updateHoveredWindow(null);
          } else if (session.windows.length > 0 && !selectionRef.current) {
            updateHoveredWindow(findWindowAtPoint(session.windows, cursorRef.current, bounds));
          }
          return next;
        });
        return;
      }

      if (event.key.toLowerCase() === "r" && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        setShowRuler((prev) => !prev);
        return;
      }

      if (event.key.toLowerCase() === "c" && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        void window.desktop?.clipboard.writeText(sampledHex);
        setCopiedHexFlash(true);
        if (copiedHexTimerRef.current !== null) {
          window.clearTimeout(copiedHexTimerRef.current);
        }
        copiedHexTimerRef.current = window.setTimeout(() => {
          setCopiedHexFlash(false);
          copiedHexTimerRef.current = null;
        }, 900);
        return;
      }

      const currentSelection = selectionRef.current;
      if (!currentSelection || currentSelection.width < 4 || currentSelection.height < 4) return;

      const step = event.shiftKey ? 10 : 1;
      if (event.key === "ArrowUp") {
        event.preventDefault();
        updateSelection(nudgeRect(currentSelection, 0, -step, bounds));
        return;
      }
      if (event.key === "ArrowDown") {
        event.preventDefault();
        updateSelection(nudgeRect(currentSelection, 0, step, bounds));
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        updateSelection(nudgeRect(currentSelection, -step, 0, bounds));
        return;
      }
      if (event.key === "ArrowRight") {
        event.preventDefault();
        updateSelection(nudgeRect(currentSelection, step, 0, bounds));
        return;
      }

      if (event.key === "Enter") {
        event.preventDefault();
        void commitSelection(defaultAction);
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void commitSelection("save");
        return;
      }
      if (!event.metaKey && !event.ctrlKey && !event.altKey) {
        const lower = event.key.toLowerCase();
        if (lower === "e") {
          event.preventDefault();
          void commitSelection("studio");
          return;
        }
        if (lower === "p") {
          event.preventDefault();
          void commitSelection("pin");
          return;
        }
        if (lower === "o") {
          event.preventDefault();
          void commitSelection("ocr");
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [commitSelection, sampledHex, session, updateHoveredWindow, updateSelection]);

  const applyPointerMove = useCallback(
    (pt: Point) => {
      if (!session) return;
      cursorRef.current = pt;
      setCursor(pt);
      setCursorInside(true);
      updateLoupeAt(pt, session);

      const bounds: Rect = { x: 0, y: 0, width: session.width, height: session.height };
      const drag = dragRef.current;

      if (drag.kind === "select") {
        const dist = Math.hypot(pt.x - drag.start.x, pt.y - drag.start.y);
        if (!drag.moved && dist < DRAG_THRESHOLD_PX) {
          return;
        }
        if (!drag.moved) {
          dragRef.current = { ...drag, moved: true };
          updateHoveredWindow(null);
          setSnappedWindow(null);
          setIsDragging(true);
        }
        const next = clampRectToBounds(normalizeRect(drag.start, pt), bounds);
        updateSelection(next);
        return;
      }

      if (drag.kind === "move") {
        const dx = pt.x - drag.originCursor.x;
        const dy = pt.y - drag.originCursor.y;
        if (!drag.moved && Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX) {
          dragRef.current = { ...drag, moved: true };
        }
        updateSelection(nudgeRect(drag.originRect, dx, dy, bounds));
        return;
      }

      if (drag.kind === "resize") {
        const dx = pt.x - drag.originCursor.x;
        const dy = pt.y - drag.originCursor.y;
        updateSelection(resizeRectByHandle(drag.originRect, drag.handle, dx, dy, bounds, 8));
        return;
      }

      // Idle hover: update window snap highlight when no selection exists
      if (!selectionRef.current && snapMode === "window" && session.windows.length > 0) {
        updateHoveredWindow(findWindowAtPoint(session.windows, pt, bounds));
      } else if (hoveredWindowRef.current !== null) {
        updateHoveredWindow(null);
      }
    },
    [session, snapMode, updateHoveredWindow, updateLoupeAt, updateSelection],
  );

  const finishDrag = useCallback(() => {
    releaseActivePointerCapture();
    if (moveRafRef.current !== null) {
      cancelAnimationFrame(moveRafRef.current);
      moveRafRef.current = null;
    }
    const pending = pendingMoveRef.current;
    pendingMoveRef.current = null;
    if (pending) {
      applyPointerMove(pending);
    }

    const drag = dragRef.current;
    if (drag.kind === "none") return;
    dragRef.current = { kind: "none" };
    setIsDragging(false);

    if (drag.kind === "select") {
      if (!drag.moved && drag.snapCandidate) {
        const candidate = drag.snapCandidate;
        updateSelection(candidate.bounds);
        setSnappedWindow(candidate);
        updateHoveredWindow(null);
        if (session?.initialAction === "ocr") {
          void commitSelection("ocr", candidate.bounds, candidate);
        } else {
          lastSnapClickRef.current = { windowId: candidate.windowId, at: Date.now() };
        }
        return;
      }

      const current = selectionRef.current;
      if (current && current.width >= 4 && current.height >= 4) {
        if (session?.initialAction === "ocr") {
          void commitSelection("ocr", current, null);
        }
      } else {
        updateSelection(null);
        setSnappedWindow(null);
      }
      return;
    }

    if (drag.kind === "move" && !drag.moved && snappedWindow && lastSnapClickRef.current) {
      const elapsed = Date.now() - lastSnapClickRef.current.at;
      if (
        lastSnapClickRef.current.windowId === snappedWindow.windowId &&
        elapsed <= DOUBLE_CLICK_MS
      ) {
        lastSnapClickRef.current = null;
        const action: CaptureCommitAction = session?.initialAction === "ocr" ? "ocr" : "copy";
        void commitSelection(action, drag.originRect, snappedWindow);
      }
    }
  }, [
    applyPointerMove,
    commitSelection,
    releaseActivePointerCapture,
    session,
    snappedWindow,
    updateHoveredWindow,
    updateSelection,
  ]);

  useEffect(() => {
    if (!session) return;
    const onWindowPointerUp = () => finishDrag();
    const onWindowBlur = () => {
      if (dragRef.current.kind !== "none") {
        finishDrag();
      }
    };
    window.addEventListener("pointerup", onWindowPointerUp);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("pointerup", onWindowPointerUp);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [finishDrag, session]);

  function capturePointerOnStage(pointerId: number) {
    activePointerIdRef.current = pointerId;
    try {
      stageRef.current?.setPointerCapture(pointerId);
    } catch {
      // Ignore synthetic events without active pointer
    }
  }

  function handlePointerDownStage(event: PointerEvent<HTMLDivElement>) {
    if (!session) return;
    if (event.button === 2) {
      event.preventDefault();
      if (selectionRef.current) {
        updateSelection(null);
        setSnappedWindow(null);
        lastSnapClickRef.current = null;
      } else {
        void window.desktop?.capture.cancel();
      }
      return;
    }
    if (event.button !== 0) return;

    capturePointerOnStage(event.pointerId);
    const pt: Point = { x: event.clientX, y: event.clientY };
    cursorRef.current = pt;
    setCursor(pt);
    setCursorInside(true);
    updateLoupeAt(pt, session);

    const bounds: Rect = { x: 0, y: 0, width: session.width, height: session.height };
    const snapCandidate =
      !selectionRef.current && snapMode === "window" && session.windows.length > 0
        ? findWindowAtPoint(session.windows, pt, bounds)
        : null;

    dragRef.current = { kind: "select", start: pt, moved: false, snapCandidate };
    if (!snapCandidate) {
      setSnappedWindow(null);
      setIsDragging(true);
      updateSelection({ x: Math.round(pt.x), y: Math.round(pt.y), width: 0, height: 0 });
    }
  }

  function handlePointerDownMove(event: PointerEvent<HTMLDivElement>) {
    const currentSelection = selectionRef.current;
    if (!currentSelection || event.button !== 0) return;
    event.stopPropagation();
    capturePointerOnStage(event.pointerId);
    const pt: Point = { x: event.clientX, y: event.clientY };
    dragRef.current = {
      kind: "move",
      originCursor: pt,
      originRect: currentSelection,
      moved: false,
    };
    setIsDragging(true);
  }

  function handlePointerDownHandle(handle: ResizeHandle, event: PointerEvent<HTMLButtonElement>) {
    const currentSelection = selectionRef.current;
    if (!currentSelection || event.button !== 0) return;
    event.stopPropagation();
    capturePointerOnStage(event.pointerId);
    const pt: Point = { x: event.clientX, y: event.clientY };
    dragRef.current = { kind: "resize", handle, originCursor: pt, originRect: currentSelection };
    setIsDragging(true);
  }

  function handlePointerMove(event: PointerEvent<HTMLDivElement>) {
    if (!session) return;
    pendingMoveRef.current = { x: event.clientX, y: event.clientY };
    if (moveRafRef.current !== null) return;
    moveRafRef.current = requestAnimationFrame(() => {
      moveRafRef.current = null;
      const nextPt = pendingMoveRef.current;
      pendingMoveRef.current = null;
      if (nextPt) {
        applyPointerMove(nextPt);
      }
    });
  }

  function handlePointerUp() {
    finishDrag();
  }

  function handlePointerLeave() {
    if (dragRef.current.kind === "none") {
      setCursorInside(false);
    }
  }

  function toggleSnapMode() {
    if (!session) return;
    const bounds: Rect = { x: 0, y: 0, width: session.width, height: session.height };
    setSnapMode((prev) => {
      const next = prev === "window" ? "free" : "window";
      if (next === "free") {
        updateHoveredWindow(null);
      } else if (session.windows.length > 0 && !selectionRef.current) {
        updateHoveredWindow(findWindowAtPoint(session.windows, cursorRef.current, bounds));
      }
      return next;
    });
  }

  const viewport: Size = session
    ? { width: session.width, height: session.height }
    : { width: 1280, height: 800 };
  const safeTopInset = session?.safeTopInset ?? 0;
  const topBarOffsetPx = Math.max(12, safeTopInset + 10);
  const isOcrMode = session?.initialAction === "ocr";
  const defaultCommitAction: CaptureCommitAction = isOcrMode ? "ocr" : "copy";
  const hasValidSelection = Boolean(selection && selection.width >= 4 && selection.height >= 4);
  const activeSnapPreview =
    !hasValidSelection && !isDragging && snapMode === "window" ? hoveredWindow : null;

  const displayArea = Math.max(1, viewport.width * viewport.height);
  const previewCoversAlmostScreen = Boolean(
    activeSnapPreview &&
    (activeSnapPreview.bounds.width * activeSnapPreview.bounds.height) / displayArea > 0.8,
  );

  const scrimCutout: Rect | null =
    hasValidSelection && selection
      ? selection
      : activeSnapPreview
        ? activeSnapPreview.bounds
        : null;

  const dockPos =
    hasValidSelection && selection ? placeFloatingHud(selection, viewport, DOCK_SIZE, 12, 8) : null;

  const pillPos =
    hasValidSelection && selection
      ? placeDimensionPill(selection, viewport, snappedWindow ? PILL_WITH_APP_SIZE : PILL_SIZE, 8)
      : null;

  const windowBadgePos = activeSnapPreview
    ? placeWindowBadge(activeSnapPreview.bounds, viewport, safeTopInset)
    : null;

  const dockAvoidRect: Rect | undefined = dockPos
    ? { x: dockPos.x, y: dockPos.y, width: DOCK_SIZE.width, height: DOCK_SIZE.height }
    : undefined;

  const showLoupe = Boolean(session && cursorInside && (!hasValidSelection || isDragging));
  const loupePos = placeLoupe(cursor, viewport, LOUPE_BOX_SIZE, 20, 12, dockAvoidRect);

  const rulerSegments =
    session && showRuler
      ? computeRulerGuides(hasValidSelection ? selection : null, cursor, viewport)
      : null;

  return (
    <div
      ref={stageRef}
      className="fixed inset-0 select-none overflow-hidden"
      style={{
        opacity: session ? 1 : 0,
        cursor: hasValidSelection && !isDragging ? "default" : "crosshair",
      }}
      onContextMenu={(e) => e.preventDefault()}
      onPointerDown={handlePointerDownStage}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerLeave={handlePointerLeave}
    >
      {/* Frozen Fullscreen Backing Canvas */}
      <canvas ref={backingCanvasRef} className="pointer-events-none fixed inset-0 h-full w-full" />

      {session ? (
        <>
          {/* SVG evenodd Scrim leaving selection or snapped window 100% uncolored and sharp */}
          <svg
            className="pointer-events-none fixed inset-0 h-full w-full"
            viewBox={`0 0 ${session.width} ${session.height}`}
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <path
              fill="rgba(0, 0, 0, 0.46)"
              fillRule="evenodd"
              d={
                scrimCutout
                  ? `M0 0 H${session.width} V${session.height} H0 Z M${scrimCutout.x} ${scrimCutout.y} H${scrimCutout.x + scrimCutout.width} V${scrimCutout.y + scrimCutout.height} H${scrimCutout.x} Z`
                  : `M0 0 H${session.width} V${session.height} H0 Z`
              }
            />
          </svg>

          {/* Dual-contrast 1px Crosshair (visible before selection or while dragging, hidden when cursor ruler replaces it) */}
          {showLoupe && !(showRuler && !hasValidSelection) ? (
            <>
              <div
                className="pointer-events-none fixed inset-x-0"
                style={{
                  top: `${Math.round(cursor.y)}px`,
                  height: 2,
                  borderTop: "1px solid rgba(255,255,255,0.72)",
                  borderBottom: "1px solid rgba(0,0,0,0.48)",
                }}
              />
              <div
                className="pointer-events-none fixed inset-y-0"
                style={{
                  left: `${Math.round(cursor.x)}px`,
                  width: 2,
                  borderLeft: "1px solid rgba(255,255,255,0.72)",
                  borderRight: "1px solid rgba(0,0,0,0.48)",
                }}
              />
            </>
          ) : null}

          {/* Smart Window Snap Highlight Frame + App Name Pill */}
          {activeSnapPreview ? (
            <>
              <div
                className="pointer-events-none fixed"
                style={{
                  boxSizing: "border-box",
                  left: `${activeSnapPreview.bounds.x}px`,
                  top: `${activeSnapPreview.bounds.y}px`,
                  width: `${activeSnapPreview.bounds.width}px`,
                  height: `${activeSnapPreview.bounds.height}px`,
                  backgroundColor: previewCoversAlmostScreen
                    ? "rgba(0, 0, 0, 0.16)"
                    : "transparent",
                  border: "2px solid #ffffff",
                  boxShadow: "inset 0 0 0 1px rgba(0, 0, 0, 0.78), 0 0 0 1px rgba(0, 0, 0, 0.78)",
                }}
              />
              {windowBadgePos ? (
                <div
                  style={{
                    ...OPTICAL_PILL_STYLE,
                    left: `${windowBadgePos.x}px`,
                    top: `${windowBadgePos.y}px`,
                  }}
                  className="pointer-events-none fixed flex h-6 max-w-[220px] items-center gap-1.5 rounded-md px-2 text-xs font-medium whitespace-nowrap"
                >
                  <AppWindowIcon className="size-3 shrink-0" />
                  <span className="min-w-0 truncate">
                    {activeSnapPreview.appName || activeSnapPreview.title || "窗口"}
                  </span>
                  <span
                    className="shrink-0 font-mono text-[11px] tabular-nums"
                    style={{ color: "#9a9aa2" }}
                  >
                    {activeSnapPreview.bounds.width}×{activeSnapPreview.bounds.height}
                  </span>
                </div>
              ) : null}
            </>
          ) : null}

          {/* Pixel Ruler / Edge-Distance Guides (R toggle) */}
          {rulerSegments ? (
            <>
              <svg
                className="pointer-events-none fixed inset-0 h-full w-full"
                viewBox={`0 0 ${session.width} ${session.height}`}
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                {rulerSegments.map((seg) => {
                  if (seg.distance < 1) return null;
                  const tick = 3.5;
                  return (
                    <g key={seg.id}>
                      {/* Outer dark contrast stroke */}
                      <line
                        x1={seg.x1}
                        y1={seg.y1}
                        x2={seg.x2}
                        y2={seg.y2}
                        stroke="rgba(0, 0, 0, 0.72)"
                        strokeWidth={3}
                      />
                      {/* Inner crisp light dashed guide */}
                      <line
                        x1={seg.x1}
                        y1={seg.y1}
                        x2={seg.x2}
                        y2={seg.y2}
                        stroke="#fafafa"
                        strokeWidth={1}
                        strokeDasharray="3 3"
                      />
                      {/* End-cap ticks */}
                      {seg.orientation === "vertical" ? (
                        <>
                          <line
                            x1={seg.x1 - tick}
                            y1={seg.y1 + 0.5}
                            x2={seg.x1 + tick}
                            y2={seg.y1 + 0.5}
                            stroke="#fafafa"
                            strokeWidth={1.25}
                          />
                          <line
                            x1={seg.x2 - tick}
                            y1={seg.y2 - 0.5}
                            x2={seg.x2 + tick}
                            y2={seg.y2 - 0.5}
                            stroke="#fafafa"
                            strokeWidth={1.25}
                          />
                        </>
                      ) : (
                        <>
                          <line
                            x1={seg.x1 + 0.5}
                            y1={seg.y1 - tick}
                            x2={seg.x1 + 0.5}
                            y2={seg.y1 + tick}
                            stroke="#fafafa"
                            strokeWidth={1.25}
                          />
                          <line
                            x1={seg.x2 - 0.5}
                            y1={seg.y2 - tick}
                            x2={seg.x2 - 0.5}
                            y2={seg.y2 + tick}
                            stroke="#fafafa"
                            strokeWidth={1.25}
                          />
                        </>
                      )}
                    </g>
                  );
                })}
              </svg>

              {rulerSegments.map((seg) =>
                seg.distance >= 12 ? (
                  <div
                    key={seg.id}
                    style={{
                      ...OPTICAL_PILL_STYLE,
                      left: `${seg.labelX}px`,
                      top: `${seg.labelY}px`,
                    }}
                    className="pointer-events-none fixed flex h-5 items-center rounded-md px-1.5 font-mono text-[11px] font-medium whitespace-nowrap tabular-nums"
                  >
                    {seg.label}
                  </div>
                ) : null,
              )}
            </>
          ) : null}

          {/* Top Notch-Safe Capture Control Bar (Solid 1px Hairline, interactive, anti-overflow) */}
          {!isDragging ? (
            <div
              onPointerDown={(e) => e.stopPropagation()}
              style={{ top: `${topBarOffsetPx}px` }}
              className="fixed left-1/2 flex h-8 max-w-[calc(100vw-24px)] -translate-x-1/2 items-center gap-1.5 overflow-hidden rounded-lg bg-popover px-2 text-[11px] text-popover-foreground whitespace-nowrap shadow-[var(--shadow-overlay)]"
            >
              <span className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-muted px-1.5 py-0.5 font-medium text-foreground">
                {isOcrMode ? (
                  <>
                    <ScanTextIcon className="size-3 shrink-0" />
                    <span>OCR 框选</span>
                  </>
                ) : (
                  <>
                    <span className="size-1.5 shrink-0 rounded-full bg-positive" />
                    <span>截屏模式</span>
                  </>
                )}
              </span>

              <Separator orientation="vertical" className="h-3.5 shrink-0" />

              {session.windows.length > 0 ? (
                <>
                  <button
                    type="button"
                    onClick={toggleSnapMode}
                    className={cn(
                      "inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 transition-colors hover:bg-muted",
                      snapMode === "window"
                        ? "font-medium text-foreground"
                        : "text-muted-foreground",
                    )}
                  >
                    <Kbd>Tab</Kbd>
                    <span>{snapMode === "window" ? "窗口吸附" : "自由框选"}</span>
                  </button>
                  <Separator orientation="vertical" className="h-3.5 shrink-0" />
                </>
              ) : (
                <>
                  <span className="inline-flex shrink-0 items-center gap-1 px-1 text-muted-foreground">
                    <Kbd>拖拽</Kbd> 框选
                  </span>
                  <Separator orientation="vertical" className="h-3.5 shrink-0" />
                </>
              )}

              <button
                type="button"
                onClick={() => setShowRuler((prev) => !prev)}
                className={cn(
                  "inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 transition-colors hover:bg-muted",
                  showRuler ? "font-medium text-foreground" : "text-muted-foreground",
                )}
              >
                <Kbd>R</Kbd>
                <span>标尺</span>
              </button>
              <Separator orientation="vertical" className="h-3.5 shrink-0" />
              <span className="inline-flex shrink-0 items-center gap-1 px-1 text-muted-foreground">
                <Kbd>C</Kbd> 吸色
              </span>
              <Separator orientation="vertical" className="h-3.5 shrink-0" />
              <span className="inline-flex shrink-0 items-center gap-1 px-1 text-muted-foreground">
                <Kbd>⏎</Kbd> {isOcrMode ? "识别" : "复制"}
              </span>
              <Separator orientation="vertical" className="h-3.5 shrink-0" />
              <button
                type="button"
                onClick={() => void window.desktop?.capture.cancel()}
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 font-medium text-foreground transition-colors hover:bg-muted"
              >
                <XIcon className="size-3 shrink-0" />
                <span>退出</span>
                <Kbd>Esc</Kbd>
              </button>
            </div>
          ) : null}

          {/* Selection Frame (1px outer dual-contrast hairline + 8 handles + move drag) */}
          {hasValidSelection && selection ? (
            <div
              onPointerDown={handlePointerDownMove}
              onDoubleClick={() => void commitSelection(defaultCommitAction)}
              className="fixed"
              style={{
                left: `${selection.x - 1}px`,
                top: `${selection.y - 1}px`,
                width: `${selection.width + 2}px`,
                height: `${selection.height + 2}px`,
                border: "1px solid #ffffff",
                boxShadow: "0 0 0 1px rgba(0, 0, 0, 0.78)",
                cursor: "move",
              }}
            >
              {HANDLES.map((h) => (
                <button
                  key={h.id}
                  type="button"
                  aria-label={`Resize ${h.id}`}
                  onPointerDown={(e) => handlePointerDownHandle(h.id, e)}
                  className={`absolute size-2.5 rounded-[2px] border ${h.posClass}`}
                  style={{
                    backgroundColor: "#ffffff",
                    borderColor: "rgba(0,0,0,0.8)",
                    cursor: h.cursor,
                  }}
                />
              ))}
            </div>
          ) : null}

          {/* Dimension Pill (Solid Black Optical Pill) */}
          {hasValidSelection && selection && pillPos ? (
            <div
              className="pointer-events-none fixed flex h-6 items-center gap-1.5 rounded-md px-2 font-mono text-xs font-medium whitespace-nowrap tabular-nums"
              style={{
                ...OPTICAL_PILL_STYLE,
                left: `${pillPos.x}px`,
                top: `${pillPos.y}px`,
              }}
            >
              {snappedWindow ? (
                <>
                  <span className="max-w-[120px] truncate font-sans text-[11px]">
                    {snappedWindow.appName || snappedWindow.title || "窗口"}
                  </span>
                  <span style={{ color: "#9a9aa2" }}>·</span>
                </>
              ) : null}
              <span>
                {selection.width} × {selection.height}
              </span>
              <span style={{ color: "#9a9aa2" }}>@{session.scaleFactor}x</span>
            </div>
          ) : null}

          {/* Solid 1px Hairline Floating Capture Dock */}
          {hasValidSelection && selection && dockPos ? (
            <div
              onPointerDown={(e) => e.stopPropagation()}
              className="fixed flex h-10 max-w-[calc(100vw-24px)] items-center gap-1 overflow-hidden rounded-xl bg-popover p-1 text-popover-foreground whitespace-nowrap shadow-[var(--shadow-overlay)] transition-opacity duration-150"
              style={{
                left: `${dockPos.x}px`,
                top: `${dockPos.y}px`,
                opacity: isDragging ? 0.25 : 1,
                pointerEvents: isDragging ? "none" : "auto",
              }}
            >
              {!isOcrMode ? (
                <button
                  type="button"
                  onClick={() => void commitSelection("ocr")}
                  className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <ScanTextIcon className="size-3.5 shrink-0" />
                  <span>OCR</span>
                  <Kbd>O</Kbd>
                </button>
              ) : null}

              <button
                type="button"
                onClick={() => void commitSelection("pin")}
                className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <PinIcon className="size-3.5 shrink-0" />
                <span>贴图</span>
                <Kbd>P</Kbd>
              </button>

              <button
                type="button"
                onClick={() => void commitSelection("studio")}
                className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <PencilIcon className="size-3.5 shrink-0" />
                <span>精修</span>
                <Kbd>E</Kbd>
              </button>

              <button
                type="button"
                onClick={() => void commitSelection("save")}
                className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <DownloadIcon className="size-3.5 shrink-0" />
                <span>保存</span>
              </button>

              {isOcrMode ? (
                <button
                  type="button"
                  onClick={() => void commitSelection("copy")}
                  className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <CopyIcon className="size-3.5 shrink-0" />
                  <span>复制</span>
                </button>
              ) : null}

              <Separator orientation="vertical" className="mx-0.5 h-5 shrink-0" />

              <button
                type="button"
                aria-label="取消捕获"
                onClick={() => void window.desktop?.capture.cancel()}
                className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <XIcon className="size-4" />
              </button>

              <button
                type="button"
                onClick={() => void commitSelection(defaultCommitAction)}
                className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-primary px-2.5 text-xs font-medium text-primary-foreground shadow-[var(--shadow-btn-primary)] hover:opacity-90"
              >
                {isOcrMode ? (
                  <>
                    <ScanTextIcon className="size-3.5 shrink-0" />
                    <span>OCR</span>
                  </>
                ) : (
                  <>
                    <CopyIcon className="size-3.5 shrink-0" />
                    <span>复制</span>
                  </>
                )}
                <Kbd className="bg-primary-foreground/15 text-primary-foreground">⏎</Kbd>
              </button>
            </div>
          ) : null}

          {/* 15x11 Real-Pixel Optical Loupe (Solid 1px Hairline) */}
          <div
            className="pointer-events-none fixed flex w-[132px] flex-col gap-1.5 rounded-xl bg-popover p-1.5 text-popover-foreground shadow-[var(--shadow-overlay)]"
            style={{
              left: `${loupePos.x}px`,
              top: `${loupePos.y}px`,
              display: showLoupe ? "flex" : "none",
            }}
          >
            <div className="relative h-[88px] w-[120px] overflow-hidden rounded-lg border border-border">
              <canvas
                ref={loupeCanvasRef}
                width={LOUPE_CANVAS_W}
                height={LOUPE_CANVAS_H}
                className="block h-[88px] w-[120px]"
                style={{ imageRendering: "pixelated" }}
              />
              <span
                className="pointer-events-none absolute"
                style={{
                  left: `${Math.floor(LOUPE_COLS / 2) * LOUPE_CELL}px`,
                  top: `${Math.floor(LOUPE_ROWS / 2) * LOUPE_CELL}px`,
                  width: `${LOUPE_CELL}px`,
                  height: `${LOUPE_CELL}px`,
                  border: "1px solid #ffffff",
                  boxShadow: "0 0 0 1px #000000",
                }}
              />
            </div>

            <div className="flex flex-col gap-0.5 px-0.5 font-mono text-[10px] font-medium tabular-nums">
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">POS</span>
                <span className="truncate">
                  {Math.round(cursor.x)}, {Math.round(cursor.y)}
                </span>
              </div>
              <div className="flex items-center justify-between gap-1">
                <span className="inline-flex min-w-0 items-center gap-1">
                  <span
                    className="size-2.5 shrink-0 rounded-[2px] border border-border"
                    style={{ backgroundColor: sampledHex }}
                  />
                  <span className="truncate">{copiedHexFlash ? "已复制" : sampledHex}</span>
                </span>
                {copiedHexFlash ? (
                  <CheckIcon className="size-3 shrink-0 text-positive" />
                ) : (
                  <Kbd>C</Kbd>
                )}
              </div>
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
}
