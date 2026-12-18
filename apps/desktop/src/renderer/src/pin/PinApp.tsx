import {
  formatColorValue,
  getColorFormatLabel,
  nextColorFormat,
  parseColorText,
  type ColorFormat,
  type OcrTableData,
  type RgbColor,
} from "@snap/core";
import { Separator, cn } from "@snap/design";
import {
  CheckIcon,
  CopyIcon,
  Loader2Icon,
  LockIcon,
  LockOpenIcon,
  Maximize2Icon,
  Minimize2Icon,
  MoveUpRightIcon,
  PencilIcon,
  PipetteIcon,
  ScanTextIcon,
  Table2Icon,
  XIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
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
  type PinUpdatePatch,
  type PinWindowState,
} from "../../../shared/ipc";
import {
  isQuarterTurnRotation,
  mapPinDisplayPointToSourcePixel,
  stepPinRotation,
} from "../../../shared/pin-transform";
import { IS_MAC, formatKey } from "../lib/platform";
import { useAppTheme } from "../lib/use-app-theme";

interface DragSession {
  readonly pointerId: number;
  readonly startScreenX: number;
  readonly startScreenY: number;
  moved: boolean;
}

interface ReadoutState {
  readonly label: string;
  readonly swatchHex?: string;
}

interface SampledPinPixel {
  readonly rgb: RgbColor;
  readonly hex: string;
  readonly x: number;
  readonly y: number;
  readonly clientX: number;
  readonly clientY: number;
}

const INTRO_CHROME_DURATION_MS = 1800;
const COMPACT_WIDTH_THRESHOLD = 264;
const ZOOM_STEP = 0.1;
const OPACITY_WHEEL_STEP = 0.05;
const ZOOM_WHEEL_THRESHOLD = 24;
const OPACITY_WHEEL_THRESHOLD = 16;
const READOUT_DURATION_MS = 850;
const COPY_FEEDBACK_MS = 1200;
const PULSE_FEEDBACK_MS = 900;
const PIN_LOUPE_COLS = 11;
const PIN_LOUPE_ROWS = 9;
const PIN_LOUPE_CELL = 8;
const PIN_LOUPE_CANVAS_W = PIN_LOUPE_COLS * PIN_LOUPE_CELL;
const PIN_LOUPE_CANVAS_H = PIN_LOUPE_ROWS * PIN_LOUPE_CELL;
const PIN_LOUPE_BOX_W = 126;
const PIN_LOUPE_BOX_H = 116;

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

const CHECKERBOARD_STYLE: CSSProperties = {
  backgroundImage:
    "linear-gradient(45deg, rgba(128,128,128,0.22) 25%, transparent 25%), linear-gradient(-45deg, rgba(128,128,128,0.22) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, rgba(128,128,128,0.22) 75%), linear-gradient(-45deg, transparent 75%, rgba(128,128,128,0.22) 75%)",
  backgroundSize: "12px 12px",
  backgroundPosition: "0 0, 0 6px, 6px -6px, -6px 0",
};

function clampNumber(value: number, min: number, max: number): number {
  if (max < min) return min;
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

function isLikelyCodeText(text: string): boolean {
  if (text.includes("```") || text.includes("=>") || text.includes("::")) return true;
  const lines = text.split(/\r?\n/);
  if (lines.length >= 2 && lines.some((l) => /^\s{2,}/.test(l))) return true;
  return /[{};=<>/\\[\]`]/.test(text) && !/[\u4e00-\u9fff]{6,}/.test(text);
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
  const [readout, setReadout] = useState<ReadoutState | null>(null);
  const [windowSize, setWindowSize] = useState(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));
  const [clickThroughHotkey, setClickThroughHotkey] = useState<string>(
    () => window.desktop?.hotkeys.togglePinClickThrough ?? "Control+Shift+T",
  );
  const [colorFormat, setColorFormat] = useState<ColorFormat>("hex");
  const [colorPickMode, setColorPickMode] = useState(false);
  const [sampledPixel, setSampledPixel] = useState<SampledPinPixel | null>(null);

  const pinWheelModeRef = useRef<"zoom" | "opacity">("zoom");
  const pinStateRef = useRef<PinWindowState | null>(null);
  const colorFormatRef = useRef<ColorFormat>("hex");
  const colorPickModeRef = useRef(false);
  const shiftBareTapRef = useRef(false);
  const pointerLocalRef = useRef<{ x: number; y: number } | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const sampleCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const sampleCtxRef = useRef<CanvasRenderingContext2D | null>(null);
  const sampleSourceUrlRef = useRef<string | null>(null);
  const loupeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    colorFormatRef.current = colorFormat;
  }, [colorFormat]);

  useEffect(() => {
    colorPickModeRef.current = colorPickMode;
  }, [colorPickMode]);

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

  const flashReadout = useCallback(
    (label: string, durationMs = READOUT_DURATION_MS, swatchHex?: string) => {
      setReadout({ label, ...(swatchHex ? { swatchHex } : {}) });
      if (readoutTimerRef.current !== null) {
        window.clearTimeout(readoutTimerRef.current);
      }
      readoutTimerRef.current = window.setTimeout(() => {
        setReadout(null);
        readoutTimerRef.current = null;
      }, durationMs);
    },
    [],
  );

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

  const applyPatch = useCallback((patch: PinUpdatePatch) => {
    const current = pinStateRef.current;
    if (!current) return;
    const optimistic: PinWindowState = {
      ...current,
      ...(patch.opacity !== undefined ? { opacity: patch.opacity } : {}),
      ...(patch.zoom !== undefined ? { zoom: patch.zoom } : {}),
      ...(patch.clickThrough !== undefined ? { clickThrough: patch.clickThrough } : {}),
      ...(patch.rotation !== undefined ? { rotation: patch.rotation } : {}),
      ...(patch.flipX !== undefined ? { flipX: patch.flipX } : {}),
      ...(patch.flipY !== undefined ? { flipY: patch.flipY } : {}),
      ...(patch.collapsed !== undefined ? { collapsed: patch.collapsed } : {}),
    };
    pinStateRef.current = optimistic;
    setPinState(optimistic);
    if (patch.collapsed || patch.clickThrough) {
      setColorPickMode(false);
      setSampledPixel(null);
    }
    void window.desktop?.pin.update(current.pinId, patch);
  }, []);

  const ensureSampleCanvas = useCallback((): CanvasRenderingContext2D | null => {
    const current = pinStateRef.current;
    const img = imgRef.current;
    if (
      !current ||
      (current.sourceKind && current.sourceKind !== "image") ||
      !img ||
      !img.complete ||
      img.naturalWidth <= 0 ||
      img.naturalHeight <= 0
    ) {
      return null;
    }
    if (
      sampleCanvasRef.current &&
      sampleCtxRef.current &&
      sampleSourceUrlRef.current === current.imageUrl &&
      sampleCanvasRef.current.width === img.naturalWidth &&
      sampleCanvasRef.current.height === img.naturalHeight
    ) {
      return sampleCtxRef.current;
    }
    const canvas = sampleCanvasRef.current ?? document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    sampleCanvasRef.current = canvas;
    sampleCtxRef.current = ctx;
    sampleSourceUrlRef.current = current.imageUrl;
    return ctx;
  }, []);

  const sampleColorAtClientPoint = useCallback(
    (clientX: number, clientY: number, renderLoupe = false): SampledPinPixel | null => {
      const current = pinStateRef.current;
      if (!current || (current.sourceKind && current.sourceKind !== "image")) return null;
      const ctx = ensureSampleCanvas();
      const backing = sampleCanvasRef.current;
      if (!ctx || !backing) return null;

      const winW = Math.max(1, window.innerWidth);
      const winH = Math.max(1, window.innerHeight);
      const normX = clampNumber(clientX / winW, 0, 1);
      const normY = clampNumber(clientY / winH, 0, 1);
      const mapped = mapPinDisplayPointToSourcePixel({
        normX,
        normY,
        srcWidth: backing.width,
        srcHeight: backing.height,
        rotation: current.rotation,
        flipX: current.flipX,
        flipY: current.flipY,
      });

      const pixel = ctx.getImageData(mapped.x, mapped.y, 1, 1).data;
      const rgb: RgbColor = {
        r: pixel[0] ?? 0,
        g: pixel[1] ?? 0,
        b: pixel[2] ?? 0,
      };
      const hex = formatColorValue(rgb, "hex");

      if (renderLoupe && loupeCanvasRef.current) {
        const lCtx = loupeCanvasRef.current.getContext("2d");
        if (lCtx) {
          const halfC = Math.floor(PIN_LOUPE_COLS / 2);
          const halfR = Math.floor(PIN_LOUPE_ROWS / 2);
          lCtx.clearRect(0, 0, PIN_LOUPE_CANVAS_W, PIN_LOUPE_CANVAS_H);
          lCtx.fillStyle = "#09090b";
          lCtx.fillRect(0, 0, PIN_LOUPE_CANVAS_W, PIN_LOUPE_CANVAS_H);

          // Sample neighborhood in display space so rotated/flipped pins match what user sees
          for (let row = 0; row < PIN_LOUPE_ROWS; row += 1) {
            for (let col = 0; col < PIN_LOUPE_COLS; col += 1) {
              const sampleClientX = clientX + (col - halfC);
              const sampleClientY = clientY + (row - halfR);
              if (
                sampleClientX < 0 ||
                sampleClientX >= winW ||
                sampleClientY < 0 ||
                sampleClientY >= winH
              ) {
                continue;
              }
              const pt = mapPinDisplayPointToSourcePixel({
                normX: sampleClientX / winW,
                normY: sampleClientY / winH,
                srcWidth: backing.width,
                srcHeight: backing.height,
                rotation: current.rotation,
                flipX: current.flipX,
                flipY: current.flipY,
              });
              const data = ctx.getImageData(pt.x, pt.y, 1, 1).data;
              lCtx.fillStyle = `rgb(${data[0] ?? 0}, ${data[1] ?? 0}, ${data[2] ?? 0})`;
              lCtx.fillRect(
                col * PIN_LOUPE_CELL,
                row * PIN_LOUPE_CELL,
                PIN_LOUPE_CELL,
                PIN_LOUPE_CELL,
              );
            }
          }
          lCtx.strokeStyle = "rgba(255, 255, 255, 0.1)";
          lCtx.lineWidth = 1;
          for (let c = 1; c < PIN_LOUPE_COLS; c += 1) {
            lCtx.beginPath();
            lCtx.moveTo(c * PIN_LOUPE_CELL + 0.5, 0);
            lCtx.lineTo(c * PIN_LOUPE_CELL + 0.5, PIN_LOUPE_CANVAS_H);
            lCtx.stroke();
          }
          for (let r = 1; r < PIN_LOUPE_ROWS; r += 1) {
            lCtx.beginPath();
            lCtx.moveTo(0, r * PIN_LOUPE_CELL + 0.5);
            lCtx.lineTo(PIN_LOUPE_CANVAS_W, r * PIN_LOUPE_CELL + 0.5);
            lCtx.stroke();
          }
        }
      }

      return {
        rgb,
        hex,
        x: mapped.x,
        y: mapped.y,
        clientX,
        clientY,
      };
    },
    [ensureSampleCanvas],
  );

  useEffect(() => {
    if (!colorPickMode || !sampledPixel) return;
    sampleColorAtClientPoint(sampledPixel.clientX, sampledPixel.clientY, true);
  }, [colorPickMode, sampleColorAtClientPoint, sampledPixel]);

  const parsedColorPin = useMemo(() => {
    if (pinState?.sourceKind !== "color") return null;
    return parseColorText(pinState.colorHex ?? pinState.sourceText ?? "");
  }, [pinState?.colorHex, pinState?.sourceKind, pinState?.sourceText]);

  const handleCopy = useCallback(async () => {
    const current = pinStateRef.current;
    if (!current || !window.desktop) return;
    if (current.sourceKind === "color") {
      const parsed = parseColorText(current.colorHex ?? current.sourceText ?? "");
      const value = parsed
        ? formatColorValue(parsed, colorFormatRef.current)
        : (current.colorHex ?? current.sourceText ?? "");
      if (!value) return;
      await window.desktop.clipboard.writeText(value);
      triggerCopiedFlash();
      flashReadout(`已复制 ${value}`, 1100, parsed?.rgbHex);
      return;
    }
    const result = await window.desktop.pin.copyImage(current.pinId);
    if (result?.ok) {
      triggerCopiedFlash();
    }
  }, [flashReadout, triggerCopiedFlash]);

  const handleCopyColorAtPointer = useCallback(
    async (clientX?: number, clientY?: number) => {
      const current = pinStateRef.current;
      if (!current || !window.desktop) return;
      if (current.sourceKind === "color") {
        await handleCopy();
        return;
      }
      if (current.sourceKind && current.sourceKind !== "image") return;
      const pt =
        clientX !== undefined && clientY !== undefined
          ? { x: clientX, y: clientY }
          : pointerLocalRef.current;
      if (!pt) {
        flashReadout("将光标移至图像像素上按 C 取色", 1200);
        return;
      }
      const sampled = sampleColorAtClientPoint(pt.x, pt.y, colorPickModeRef.current);
      if (!sampled) return;
      const formatted = formatColorValue(sampled.rgb, colorFormatRef.current);
      await window.desktop.clipboard.writeText(formatted);
      triggerCopiedFlash();
      flashReadout(`${formatted} 已复制`, 1150, sampled.hex);
    },
    [flashReadout, handleCopy, sampleColorAtClientPoint, triggerCopiedFlash],
  );

  const handleOcr = useCallback(async () => {
    const current = pinStateRef.current;
    if (
      !current ||
      (current.sourceKind && current.sourceKind !== "image") ||
      !window.desktop ||
      ocrBusyRef.current
    ) {
      return;
    }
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
    if (!current || (current.sourceKind && current.sourceKind !== "image") || !window.desktop) {
      return;
    }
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
    if (current.collapsed) {
      applyPatch({ collapsed: false, zoom: 1 });
      flashReadout("已展开 · 100%");
      return;
    }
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

  const handleToggleCollapse = useCallback(() => {
    const current = pinStateRef.current;
    if (!current) return;
    const next = !current.collapsed;
    applyPatch({ collapsed: next });
    flashReadout(next ? "缩略图模式" : "已展开");
  }, [applyPatch, flashReadout]);

  const handleRotate = useCallback(
    (delta: 90 | -90) => {
      const current = pinStateRef.current;
      if (!current || (current.sourceKind && current.sourceKind !== "image")) return;
      const next = stepPinRotation(current.rotation, delta);
      applyPatch({ rotation: next });
      flashReadout(`旋转 ${next}°`);
    },
    [applyPatch, flashReadout],
  );

  const handleToggleFlip = useCallback(
    (axis: "x" | "y") => {
      const current = pinStateRef.current;
      if (!current || (current.sourceKind && current.sourceKind !== "image")) return;
      if (axis === "x") {
        applyPatch({ flipX: !current.flipX });
        flashReadout("水平翻转");
      } else {
        applyPatch({ flipY: !current.flipY });
        flashReadout("垂直翻转");
      }
    },
    [applyPatch, flashReadout],
  );

  const handleToggleColorPickMode = useCallback(() => {
    const current = pinStateRef.current;
    if (!current || current.collapsed || (current.sourceKind && current.sourceKind !== "image")) {
      return;
    }
    setColorPickMode((prev) => {
      const next = !prev;
      if (!next) {
        setSampledPixel(null);
      } else if (pointerLocalRef.current) {
        const sampled = sampleColorAtClientPoint(
          pointerLocalRef.current.x,
          pointerLocalRef.current.y,
          true,
        );
        if (sampled) setSampledPixel(sampled);
      }
      flashReadout(next ? "取色模式 · ⇧切格式 / 点击复制" : "退出取色", 1200);
      return next;
    });
  }, [flashReadout, sampleColorAtClientPoint]);

  const handleEditInStudio = useCallback(() => {
    const current = pinStateRef.current;
    if (!current || (current.sourceKind && current.sourceKind !== "image")) return;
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
    sampleSourceUrlRef.current = null;
  }, [pinImageUrl, pinItemId]);

  useEffect(() => {
    const desktop = window.desktop;
    if (!desktop) return;

    let cancelled = false;
    const hydrateState = (state: PinWindowState) => {
      pinStateRef.current = state;
      setPinState(state);
      setWindowSize({ width: window.innerWidth, height: window.innerHeight });
    };

    const unsubInit = desktop.pin.onInit((state) => {
      hydrateState(state);
    });

    const unsubState = desktop.pin.onStateChanged((state) => {
      const prev = pinStateRef.current;
      hydrateState(state);
      if (state.collapsed || state.clickThrough) {
        setColorPickMode(false);
        setSampledPixel(null);
      }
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
      flashReadout(payload.label, READOUT_DURATION_MS, payload.swatchHex);
    });

    void desktop.pin
      .getInitState()
      .then((initial) => {
        if (!cancelled && initial && !pinStateRef.current) {
          hydrateState(initial);
        }
      })
      .catch(() => undefined);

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

  const handleDragPointerDown = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      setHovered(true);
      pointerLocalRef.current = { x: event.clientX, y: event.clientY };

      if (colorPickModeRef.current) {
        event.preventDefault();
        void handleCopyColorAtPointer(event.clientX, event.clientY);
        return;
      }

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
    },
    [handleCopyColorAtPointer],
  );

  const handleDragPointerMove = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      setHovered(true);
      pointerLocalRef.current = { x: event.clientX, y: event.clientY };

      if (colorPickModeRef.current) {
        const sampled = sampleColorAtClientPoint(event.clientX, event.clientY, true);
        if (sampled) {
          setSampledPixel(sampled);
        }
        return;
      }

      const active = dragRef.current;
      if (!active || active.pointerId !== event.pointerId) return;
      if (
        !active.moved &&
        Math.hypot(event.screenX - active.startScreenX, event.screenY - active.startScreenY) >= 3
      ) {
        active.moved = true;
      }
      window.desktop?.pin.dragMove();
    },
    [sampleColorAtClientPoint],
  );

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

  useEffect(() => {
    const onResize = () => {
      setWindowSize({ width: window.innerWidth, height: window.innerHeight });
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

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

      if (current.collapsed) return;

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

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const current = pinStateRef.current;
      if (current?.clickThrough) return;

      if (event.key === "Shift" && !event.metaKey && !event.ctrlKey && !event.altKey) {
        if (!event.repeat) {
          shiftBareTapRef.current = true;
        }
        return;
      }
      shiftBareTapRef.current = false;

      if (event.key === "Escape") {
        event.preventDefault();
        if (colorPickModeRef.current) {
          setColorPickMode(false);
          setSampledPixel(null);
          flashReadout("退出取色");
          return;
        }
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

      if (!event.metaKey && !event.ctrlKey && !event.altKey) {
        const lower = event.key.toLowerCase();
        if (lower === "m" && !event.repeat) {
          event.preventDefault();
          handleToggleCollapse();
          return;
        }
        if (lower === "i" && !event.repeat) {
          event.preventDefault();
          handleToggleColorPickMode();
          return;
        }
        if (lower === "c" && !event.shiftKey) {
          event.preventDefault();
          void handleCopyColorAtPointer();
          return;
        }
        if (lower === "1" && !event.repeat) {
          event.preventDefault();
          handleRotate(-90);
          return;
        }
        if (lower === "2" && !event.repeat) {
          event.preventDefault();
          handleRotate(90);
          return;
        }
        if (lower === "3" && !event.repeat) {
          event.preventDefault();
          handleToggleFlip("x");
          return;
        }
        if (lower === "4" && !event.repeat) {
          event.preventDefault();
          handleToggleFlip("y");
          return;
        }
        if (lower === "o") {
          if (event.repeat) return;
          event.preventDefault();
          if (event.shiftKey) {
            void handleCopyMarkdownTable();
          } else {
            void handleOcr();
          }
          return;
        }
        if (lower === "e") {
          event.preventDefault();
          handleEditInStudio();
          return;
        }
        if (event.key === "0") {
          event.preventDefault();
          handleResetZoom();
        }
      }
    };

    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.key !== "Shift" || !shiftBareTapRef.current) return;
      shiftBareTapRef.current = false;
      const current = pinStateRef.current;
      if (!current || current.clickThrough) return;
      if (colorPickModeRef.current || current.sourceKind === "color") {
        const next = nextColorFormat(colorFormatRef.current);
        colorFormatRef.current = next;
        setColorFormat(next);
        flashReadout(`色值格式 · ${getColorFormatLabel(next)}`, 750);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
    };
  }, [
    flashReadout,
    handleClose,
    handleCopy,
    handleCopyColorAtPointer,
    handleCopyMarkdownTable,
    handleEditInStudio,
    handleOcr,
    handleResetZoom,
    handleRotate,
    handleSave,
    handleToggleCollapse,
    handleToggleColorPickMode,
    handleToggleFlip,
  ]);

  if (!pinState) {
    return null;
  }

  const isImagePin = !pinState.sourceKind || pinState.sourceKind === "image";
  const isTextPin = pinState.sourceKind === "text";
  const isColorPin = pinState.sourceKind === "color";
  const isCollapsed = pinState.collapsed;
  const isCompact = windowSize.width < COMPACT_WIDTH_THRESHOLD;
  const opacityPercent = Math.round(pinState.opacity * 100);
  const zoomPercent = Math.round(pinState.zoom * 100);
  const isScaled = Math.abs(pinState.zoom - 1) > 0.01;
  const showChrome = (hovered || introVisible) && !pinState.clickThrough && !isCollapsed;
  const quarterTurn = isQuarterTurnRotation(pinState.rotation);
  const imageTransformStyle: CSSProperties = {
    position: "absolute",
    top: "50%",
    left: "50%",
    width: quarterTurn ? "100vh" : "100%",
    height: quarterTurn ? "100vw" : "100%",
    maxWidth: "none",
    maxHeight: "none",
    transform: `translate(-50%, -50%) scale(${pinState.flipX ? -1 : 1}, ${pinState.flipY ? -1 : 1}) rotate(${pinState.rotation}deg)`,
    transformOrigin: "center center",
  };
  const collapsedImageTransformStyle: CSSProperties | undefined =
    pinState.rotation !== 0 || pinState.flipX || pinState.flipY
      ? {
          transform: `scale(${pinState.flipX ? -1 : 1}, ${pinState.flipY ? -1 : 1}) rotate(${pinState.rotation}deg)`,
          transformOrigin: "center center",
        }
      : undefined;

  const loupePosition = sampledPixel
    ? {
        left: clampNumber(
          sampledPixel.clientX + 14 + PIN_LOUPE_BOX_W > windowSize.width - 8
            ? sampledPixel.clientX - PIN_LOUPE_BOX_W - 14
            : sampledPixel.clientX + 14,
          6,
          Math.max(6, windowSize.width - PIN_LOUPE_BOX_W - 6),
        ),
        top: clampNumber(
          sampledPixel.clientY + 14 + PIN_LOUPE_BOX_H > windowSize.height - 8
            ? sampledPixel.clientY - PIN_LOUPE_BOX_H - 14
            : sampledPixel.clientY + 14,
          6,
          Math.max(6, windowSize.height - PIN_LOUPE_BOX_H - 6),
        ),
      }
    : null;

  const activeColorPinValue = parsedColorPin
    ? formatColorValue(parsedColorPin, colorFormat)
    : (pinState.colorHex ?? pinState.sourceText ?? "");
  const isCodeText = isTextPin && isLikelyCodeText(pinState.sourceText ?? "");

  return (
    <div
      className={cn(
        "fixed inset-0 select-none overflow-hidden rounded-[10px]",
        colorPickMode ? "cursor-crosshair" : dragging ? "cursor-grabbing" : "cursor-grab",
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
      onDoubleClick={(event) => {
        if (pinState.clickThrough || performance.now() < justDraggedUntilRef.current) return;
        if (colorPickModeRef.current) return;
        if (isCollapsed || event.shiftKey) {
          handleToggleCollapse();
          return;
        }
        handleClose();
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        if (pinState.clickThrough) return;
        setHovered(true);
        void window.desktop?.pin.showContextMenu(pinState.pinId);
      }}
    >
      {/* Surface Layer: Image / Text Card / Color Swatch Card */}
      {isImagePin ? (
        isCollapsed ? (
          <img
            ref={imgRef}
            src={pinState.imageUrl}
            alt=""
            draggable={false}
            style={collapsedImageTransformStyle}
            className="pointer-events-none block h-full w-full select-none object-cover"
          />
        ) : (
          <img
            ref={imgRef}
            src={pinState.imageUrl}
            alt=""
            draggable={false}
            style={imageTransformStyle}
            className="pointer-events-none block select-none"
          />
        )
      ) : isColorPin ? (
        isCollapsed ? (
          <div className="relative h-full w-full" style={CHECKERBOARD_STYLE}>
            <div
              className="h-full w-full"
              style={{ backgroundColor: parsedColorPin?.rgbString ?? pinState.colorHex }}
            />
          </div>
        ) : (
          <div className="flex h-full w-full flex-col bg-popover text-popover-foreground">
            <div className="relative flex-1" style={CHECKERBOARD_STYLE}>
              <div
                className="flex h-full w-full items-end justify-between p-2.5"
                style={{ backgroundColor: parsedColorPin?.rgbString ?? pinState.colorHex }}
              >
                <span
                  className="rounded-md px-1.5 py-0.5 font-mono text-xs font-semibold tracking-tight"
                  style={{
                    color: parsedColorPin?.contrastText ?? "#fafafa",
                    backgroundColor:
                      parsedColorPin?.contrastText === "#171717"
                        ? "rgba(255, 255, 255, 0.28)"
                        : "rgba(0, 0, 0, 0.24)",
                  }}
                >
                  {activeColorPinValue}
                </span>
                <span
                  className="rounded px-1 py-0.5 font-mono text-[9.5px] font-medium"
                  style={{
                    color: parsedColorPin?.contrastText ?? "#fafafa",
                    opacity: 0.78,
                  }}
                >
                  {getColorFormatLabel(colorFormat)} · ⇧
                </span>
              </div>
            </div>
            {parsedColorPin ? (
              <div
                onPointerDown={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                className="flex flex-col gap-0.5 border-t border-border bg-popover px-2.5 py-2 font-mono text-[10.5px] tabular-nums"
              >
                {(
                  [
                    ["HEX", parsedColorPin.hex],
                    ["RGB", parsedColorPin.rgbString],
                    ["HSL", parsedColorPin.hslString],
                  ] as const
                ).map(([label, val]) => (
                  <button
                    key={label}
                    type="button"
                    onClick={() => {
                      void window.desktop?.clipboard.writeText(val);
                      triggerCopiedFlash();
                      flashReadout(`已复制 ${val}`, 1000, parsedColorPin.rgbHex);
                    }}
                    className="flex items-center justify-between gap-2 rounded px-1 py-0.5 text-left hover:bg-muted"
                  >
                    <span className="text-muted-foreground">{label}</span>
                    <span className="truncate text-foreground">{val}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        )
      ) : isCollapsed ? (
        <div className="flex h-full w-full flex-col items-center justify-center bg-popover p-1.5 text-popover-foreground">
          <span className="font-mono text-base font-semibold leading-none text-foreground">Aa</span>
          <span className="mt-1 max-w-full truncate font-mono text-[9px] text-muted-foreground">
            {(pinState.sourceText ?? "").slice(0, 8)}
          </span>
        </div>
      ) : (
        <div className="flex h-full w-full flex-col bg-popover p-3.5 text-popover-foreground">
          <div
            className={cn(
              "min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words leading-relaxed text-foreground [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
              isCodeText ? "font-mono text-[12px]" : "text-[13px]",
            )}
            style={{
              fontSize: `${Math.round((isCodeText ? 12 : 13) * clampNumber(pinState.zoom, 0.75, 2.2))}px`,
            }}
          >
            {pinState.sourceText ?? ""}
          </div>
        </div>
      )}

      {/* Collapsed thumbnail expand affordance on hover */}
      {isCollapsed && hovered && !pinState.clickThrough ? (
        <div className="pointer-events-none fixed inset-0 z-20 flex items-center justify-center bg-black/35">
          <Maximize2Icon className="size-4 text-white drop-shadow" />
        </div>
      ) : null}

      {/* Crisp dual-contrast hairline rim */}
      <div
        className={cn(
          "pointer-events-none fixed inset-0 rounded-[10px] transition-shadow duration-150",
          pulsing
            ? "ring-2 ring-inset ring-foreground"
            : pinState.clickThrough
              ? "ring-1 ring-inset ring-warning/80"
              : colorPickMode
                ? "ring-1 ring-inset ring-primary/80"
                : null,
        )}
        style={
          !pulsing && !pinState.clickThrough && !colorPickMode
            ? {
                boxShadow:
                  "inset 0 0 0 1px rgba(0, 0, 0, 0.24), inset 0 0 0 2px rgba(255, 255, 255, 0.14)",
              }
            : undefined
        }
      />

      {/* Top-Right Corner Capsule */}
      {!isCollapsed ? (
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
                title={
                  isImagePin
                    ? `复制图片 (${formatKey("CommandOrControl+C")})`
                    : isColorPin
                      ? `复制色值 (${formatKey("CommandOrControl+C")})`
                      : `复制文本 (${formatKey("CommandOrControl+C")})`
                }
                aria-label={isImagePin ? "复制图片" : isColorPin ? "复制色值" : "复制文本"}
                onClick={() => void handleCopy()}
                className={cn(
                  "inline-flex size-6 shrink-0 items-center justify-center rounded-md hover:bg-muted",
                  copiedFlash ? "text-positive" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {copiedFlash ? (
                  <CheckIcon className="size-3.5" />
                ) : (
                  <CopyIcon className="size-3.5" />
                )}
              </button>

              {isImagePin ? (
                <>
                  <button
                    type="button"
                    title="像素取色 (I · 悬停按 C 直复)"
                    aria-label="像素取色"
                    aria-pressed={colorPickMode}
                    onClick={handleToggleColorPickMode}
                    className={cn(
                      "inline-flex size-6 shrink-0 items-center justify-center rounded-md hover:bg-muted",
                      colorPickMode
                        ? "bg-muted text-foreground"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <PipetteIcon className="size-3.5" />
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
                </>
              ) : null}

              <button
                type="button"
                title="折叠为缩略图 (M / Shift+双击)"
                aria-label="折叠为缩略图"
                onClick={handleToggleCollapse}
                className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <Minimize2Icon className="size-3.5" />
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
      ) : null}

      {/* Bottom-Left Subtle Zoom, Rotation & Opacity Status Pill */}
      {!isCompact && !isCollapsed ? (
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
          {isImagePin && (pinState.rotation !== 0 || pinState.flipX || pinState.flipY) ? (
            <>
              <span className="opacity-35">|</span>
              <span className="text-white/80">
                {pinState.rotation !== 0 ? `${pinState.rotation}°` : ""}
                {pinState.flipX ? "⇄" : ""}
                {pinState.flipY ? "⇅" : ""}
              </span>
            </>
          ) : null}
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

      {/* Inline Pin Pixel Loupe (clamped strictly inside window bounds) */}
      {isImagePin && colorPickMode && sampledPixel && loupePosition ? (
        <div
          className="pointer-events-none fixed z-30 flex flex-col gap-1 rounded-xl bg-popover p-1.5 text-popover-foreground shadow-[var(--shadow-overlay)]"
          style={{
            left: `${loupePosition.left}px`,
            top: `${loupePosition.top}px`,
            width: `${PIN_LOUPE_BOX_W}px`,
          }}
        >
          <div className="relative h-[72px] w-[88px] self-center overflow-hidden rounded-md border border-border">
            <canvas
              ref={loupeCanvasRef}
              width={PIN_LOUPE_CANVAS_W}
              height={PIN_LOUPE_CANVAS_H}
              className="block h-[72px] w-[88px]"
              style={{ imageRendering: "pixelated" }}
            />
            <span
              className="pointer-events-none absolute"
              style={{
                left: `${Math.floor(PIN_LOUPE_COLS / 2) * PIN_LOUPE_CELL}px`,
                top: `${Math.floor(PIN_LOUPE_ROWS / 2) * PIN_LOUPE_CELL}px`,
                width: `${PIN_LOUPE_CELL}px`,
                height: `${PIN_LOUPE_CELL}px`,
                border: "1px solid #ffffff",
                boxShadow: "0 0 0 1px #000000",
              }}
            />
          </div>
          <div className="flex items-center justify-between gap-1 px-0.5 font-mono text-[9.5px] tabular-nums">
            <span className="inline-flex min-w-0 items-center gap-1">
              <span
                className="size-2.5 shrink-0 rounded-[2px] border border-border"
                style={{ backgroundColor: sampledPixel.hex }}
              />
              <span className="truncate font-medium">
                {formatColorValue(sampledPixel.rgb, colorFormat)}
              </span>
            </span>
            <span className="shrink-0 text-[9px] text-muted-foreground">
              {getColorFormatLabel(colorFormat)}
            </span>
          </div>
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
            {isCompact || isCollapsed
              ? formatKey(clickThroughHotkey)
              : `穿透中 · ${formatKey(clickThroughHotkey)} 解锁`}
          </span>
        </div>
      ) : null}

      {/* Centered Solid Optical Readout Pill */}
      {readout ? (
        <div
          style={OPTICAL_PILL_STYLE}
          className="pointer-events-none fixed top-1/2 left-1/2 z-30 flex h-7 max-w-[calc(100%-16px)] -translate-x-1/2 -translate-y-1/2 items-center justify-center gap-1.5 rounded-lg px-2.5 font-mono text-xs font-medium whitespace-nowrap tabular-nums"
        >
          {readout.swatchHex ? (
            <span
              className="size-3 shrink-0 rounded-[3px] border border-white/40"
              style={{ backgroundColor: readout.swatchHex }}
            />
          ) : null}
          <span className="truncate">{readout.label}</span>
        </div>
      ) : null}
    </div>
  );
}
