import {
  ANNOTATION_INKS,
  DEFAULT_RECORDING_PREFERENCES,
  RECORDING_LIMITS,
  clampRectToBounds,
  formatColorValue,
  getColorFormatLabel,
  nextColorFormat,
  normalizeRect,
  nudgeRect,
  placeDimensionPill,
  placeExternalHud,
  placeFloatingHud,
  placeLoupe,
  resizeRectByHandle,
  rgbToHex,
  toPhysicalRect,
  type AnnotationNode,
  type ColorFormat,
  type InkTokenId,
  type Point,
  type RecordingPreferences,
  type RecordingTarget,
  type Rect,
  type ResizeHandle,
  type RgbColor,
  type Size,
} from "@snap/core";
import { CountdownReadout, Kbd, MotionProvider, Separator, cn } from "@snap/design";
import {
  AlertTriangleIcon,
  AppWindowIcon,
  ArrowLeftIcon,
  ArrowUpRightIcon,
  BoxSelectIcon,
  CheckIcon,
  CircleIcon,
  CopyIcon,
  DownloadIcon,
  Grid2x2Icon,
  HistoryIcon,
  ListOrderedIcon,
  Maximize2Icon,
  PanelsTopLeftIcon,
  PenLineIcon,
  PencilIcon,
  PinIcon,
  Redo2Icon,
  RotateCcwIcon,
  ScanTextIcon,
  ScrollTextIcon,
  SquareIcon,
  Trash2Icon,
  TypeIcon,
  Undo2Icon,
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
  AudioDevicesSnapshot,
  CaptureCommitAction,
  ElementSnapCandidate,
  OverlayPreparePayload,
  RecordingStateSnapshot,
  WindowSnapTarget,
} from "../../../shared/ipc";
import { OverlayAnnotationLayer } from "./OverlayAnnotationLayer";
import { PreRecordDock, type PreRecordPopoverKind } from "./PreRecordDock";
import {
  adjustSelectionEdgeByKey,
  buildOverlayRenderDocument,
  buildSelectionAnnotationsPayload,
  type ArrowKeyName,
  type OverlayAnnotTool,
  type OverlayRedactStyle,
} from "./overlay-annotations";
import { renderDocumentToCanvas } from "../studio/render-scene";
import { IS_MAC, formatKey } from "../lib/platform";
import { useAppTheme } from "../lib/use-app-theme";
import {
  DEFAULT_EDGE_SNAP_THRESHOLD_PX,
  INITIAL_WHEEL_DEPTH_STATE,
  MIN_SNAP_WINDOW_DIM_PX,
  consumeWheelDepthDelta,
  findWindowsAtPoint,
  formatElementSnapLabel,
  formatWindowSnapBadgeHint,
  getSnapStackKey,
  isPointInRect,
  mergeElementsIntoSnapStack,
  resolveLastStillSelectionRect,
  resolveNextStackDepth,
  shouldInstantCommitWindowClick,
  snapSelectionEdgesToWindows,
  stepWindowDepth,
  type SnapLayerKind,
  type SnapStackLayer,
  type WheelDepthState,
} from "./window-snap";

const LOUPE_COLS = 15;
const LOUPE_ROWS = 11;
const LOUPE_CELL = 8;
const LOUPE_CANVAS_W = LOUPE_COLS * LOUPE_CELL;
const LOUPE_CANVAS_H = LOUPE_ROWS * LOUPE_CELL;
const LOUPE_BOX_SIZE = { width: 160, height: 146 } as const;
const DOCK_SIZE = { width: 608, height: 40 } as const;
const DOCK_WITH_ANNOT_SIZE = { width: 616, height: 82 } as const;
const OCR_DOCK_SIZE = { width: 492, height: 40 } as const;

interface OverlayAnnotSnapshot {
  readonly nodes: Readonly<Record<string, AnnotationNode>>;
  readonly nodeOrder: readonly string[];
}

interface OverlayAnnotHistory {
  readonly past: readonly OverlayAnnotSnapshot[];
  readonly present: OverlayAnnotSnapshot;
  readonly future: readonly OverlayAnnotSnapshot[];
}

const EMPTY_ANNOT_SNAPSHOT: OverlayAnnotSnapshot = { nodes: {}, nodeOrder: [] };
const EMPTY_ANNOT_HISTORY: OverlayAnnotHistory = {
  past: [],
  present: EMPTY_ANNOT_SNAPSHOT,
  future: [],
};

const OVERLAY_ANNOT_TOOLS: readonly {
  readonly id: Exclude<OverlayAnnotTool, "none">;
  readonly label: string;
  readonly keycap: string;
  readonly icon: typeof SquareIcon;
}[] = [
  { id: "rect", label: "矩形框", keycap: "1", icon: SquareIcon },
  { id: "ellipse", label: "椭圆框", keycap: "2", icon: CircleIcon },
  { id: "arrow", label: "箭头", keycap: "3", icon: ArrowUpRightIcon },
  { id: "freehand", label: "画笔", keycap: "4", icon: PenLineIcon },
  { id: "text", label: "文字", keycap: "5", icon: TypeIcon },
  { id: "redact", label: "马赛克 / 打码", keycap: "6", icon: Grid2x2Icon },
  { id: "step", label: "步骤序号", keycap: "7", icon: ListOrderedIcon },
] as const;

const OVERLAY_STROKE_PRESETS: readonly { readonly value: number; readonly label: string }[] = [
  { value: 2, label: "细" },
  { value: 3.5, label: "中" },
  { value: 5.5, label: "粗" },
] as const;

const OVERLAY_REDACT_STYLES: readonly {
  readonly id: OverlayRedactStyle;
  readonly label: string;
}[] = [
  { id: "mosaic", label: "马赛克" },
  { id: "blur", label: "模糊" },
  { id: "solid", label: "纯黑" },
] as const;
const DEFAULT_PRE_RECORD_DOCK_SIZE: Size = { width: 540, height: 40 };
const PILL_SIZE = { width: 136, height: 24 } as const;
const PILL_WITH_APP_SIZE = { width: 260, height: 24 } as const;
const DRAG_THRESHOLD_PX = 4;
const DOUBLE_CLICK_MS = 400;
const MIN_SCROLL_CAPTURE_DIM_PX = 24;
const AX_HIT_TEST_THROTTLE_MS = 65;
const AX_EMPTY_CACHE_RADIUS_PX = 4;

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
      readonly snapLayerKind: SnapLayerKind;
      readonly instantCommit: boolean;
      readonly modifierPressed: boolean;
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

interface HoverSnapState {
  readonly target: WindowSnapTarget | null;
  readonly element: ElementSnapCandidate | null;
  readonly layerKind: SnapLayerKind;
  readonly layerKey: string;
  readonly index: number;
  readonly total: number;
  readonly stackKey: string;
}

const EMPTY_HOVER_SNAP: HoverSnapState = {
  target: null,
  element: null,
  layerKind: "window",
  layerKey: "",
  index: 0,
  total: 0,
  stackKey: "",
};

interface AxElementCacheEntry {
  readonly sessionId: string;
  readonly windowId: number;
  readonly leafBounds: Rect | null;
  readonly queryPoint: Point;
  readonly elements: readonly ElementSnapCandidate[];
}

interface PendingAxQuery {
  readonly sessionId: string;
  readonly windowId: number;
  readonly ownerPid: number;
  readonly windowBounds: Rect;
  readonly pt: Point;
}

interface SnapGuides {
  readonly vertical: readonly number[];
  readonly horizontal: readonly number[];
}

interface PendingPointerMove {
  readonly x: number;
  readonly y: number;
  readonly altKey: boolean;
}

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

function clampValue(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

function areNumberListsEqual(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function getMinWindowSnapDim(intent: OverlayPreparePayload["intent"] | undefined): number {
  return intent === "motion" ? RECORDING_LIMITS.minDimensionPx : MIN_SNAP_WINDOW_DIM_PX;
}

export type AxHitTestUpdate =
  | { readonly kind: "stale" }
  | {
      readonly kind: "elements";
      readonly leafBounds: Rect;
      readonly queryPoint: Point;
      readonly elements: readonly ElementSnapCandidate[];
    }
  | {
      readonly kind: "empty";
      readonly queryPoint: Point;
      readonly shouldSyncHover: boolean;
    };

export function resolveAxHitTestUpdate(
  windowStack: readonly WindowSnapTarget[],
  resElements: readonly ElementSnapCandidate[],
  bounds: Rect,
  queryPoint: Point,
  currentPoint: Point,
): AxHitTestUpdate {
  const mergedAll = mergeElementsIntoSnapStack(windowStack, resElements, bounds);
  const firstElementLayer = mergedAll.find((layer) => layer.kind === "element");
  if (firstElementLayer) {
    if (!isPointInRect(currentPoint, firstElementLayer.bounds)) {
      return { kind: "stale" };
    }
    const containingElements: ElementSnapCandidate[] = [];
    for (const layer of mergedAll) {
      if (layer.kind === "element" && layer.element && isPointInRect(currentPoint, layer.bounds)) {
        containingElements.push(layer.element);
      }
    }
    return {
      kind: "elements",
      leafBounds: firstElementLayer.bounds,
      queryPoint,
      elements: containingElements,
    };
  }

  return {
    kind: "empty",
    queryPoint,
    shouldSyncHover:
      Math.hypot(currentPoint.x - queryPoint.x, currentPoint.y - queryPoint.y) <=
      AX_EMPTY_CACHE_RADIUS_PX,
  };
}

export function resolveSnapClickRecordingKind(
  snapLayerKind: SnapLayerKind,
  intent: OverlayPreparePayload["intent"] | undefined,
  isMac: boolean,
): "window" | "region" {
  if (snapLayerKind === "element") {
    return "region";
  }
  return intent !== "motion" || isMac ? "window" : "region";
}

export function resolveBridgeWindowTarget(
  recordingTargetKind: "region" | "window" | "fullscreen",
  snappedWindow: WindowSnapTarget | null,
): WindowSnapTarget | null {
  return recordingTargetKind === "window" ? snappedWindow : null;
}

function hoverSnapFromStack(
  stack: readonly SnapStackLayer[],
  index: number,
  stackKey: string,
): HoverSnapState {
  const layer = stack[index];
  if (!layer) return EMPTY_HOVER_SNAP;
  const target: WindowSnapTarget =
    layer.kind === "element" ? { ...layer.window, bounds: layer.bounds } : layer.window;
  return {
    target,
    element: layer.element ?? null,
    layerKind: layer.kind,
    layerKey: layer.key,
    index,
    total: stack.length,
    stackKey,
  };
}

function buildHoverSnapAt(
  windows: readonly WindowSnapTarget[],
  point: Point,
  viewportBounds: Rect,
  previous: HoverSnapState,
  minWindowDim = MIN_SNAP_WINDOW_DIM_PX,
  elements: readonly ElementSnapCandidate[] = [],
): HoverSnapState {
  const windowStack = findWindowsAtPoint(windows, point, viewportBounds, { minWindowDim });
  const stack = mergeElementsIntoSnapStack(windowStack, elements, viewportBounds);
  if (stack.length === 0) return EMPTY_HOVER_SNAP;
  const stackKey = getSnapStackKey(stack);
  let index = resolveNextStackDepth(previous.stackKey, stackKey, previous.index, stack.length);
  // Preserve explicit user wheel selection on a deeper window when async AX results arrive.
  if (
    previous.stackKey !== stackKey &&
    previous.layerKind === "window" &&
    previous.index > 0 &&
    previous.layerKey
  ) {
    const preservedIdx = stack.findIndex((layer) => layer.key === previous.layerKey);
    if (preservedIdx >= 0) {
      index = preservedIdx;
    }
  }
  return hoverSnapFromStack(stack, index, stackKey);
}

function placeWindowBadge(bounds: Rect, viewport: Size, safeTopInset: number, pillW = 220): Point {
  const effectiveW = Math.min(pillW, Math.max(0, viewport.width - 16));
  const pillH = 24;
  const topFloor = Math.max(48, safeTopInset + 50);
  const x = Math.round(clampValue(bounds.x + 8, 8, viewport.width - effectiveW - 8));
  const aboveY = bounds.y - pillH - 6;
  if (aboveY >= topFloor) {
    return {
      x: Math.round(clampValue(bounds.x, 8, viewport.width - effectiveW - 8)),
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
  useAppTheme();

  const stageRef = useRef<HTMLDivElement | null>(null);
  const backingCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const backingCtxRef = useRef<CanvasRenderingContext2D | null>(null);
  const loupeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const loupeCtxRef = useRef<CanvasRenderingContext2D | null>(null);
  const bitmapRef = useRef<ImageBitmap | null>(null);
  const dragRef = useRef<DragInteraction>({ kind: "none" });
  const exportingRef = useRef(false);
  const cursorRef = useRef<Point>({ x: 320, y: 240 });
  const cursorInsideRef = useRef(false);
  const selectionRef = useRef<Rect | null>(null);
  const hoverSnapRef = useRef<HoverSnapState>(EMPTY_HOVER_SNAP);
  const wheelDepthStateRef = useRef<WheelDepthState>(INITIAL_WHEEL_DEPTH_STATE);
  const axCacheRef = useRef<AxElementCacheEntry | null>(null);
  const axRequestSeqRef = useRef<number>(0);
  const axLastQueryAtRef = useRef<number>(0);
  const axThrottleTimerRef = useRef<number | null>(null);
  const axPendingQueryRef = useRef<PendingAxQuery | null>(null);
  const axSessionUntrustedRef = useRef<boolean>(false);
  const snapGuidesRef = useRef<SnapGuides | null>(null);
  const altKeyRef = useRef(false);
  const shiftBareTapRef = useRef(false);
  const sampledHexRef = useRef<string>("#0A0A0A");
  const sampledRgbRef = useRef<RgbColor>({ r: 10, g: 10, b: 10 });
  const colorFormatRef = useRef<ColorFormat>("hex");
  const lastSnapClickRef = useRef<{ windowId: number; at: number } | null>(null);
  const lastFreeSelectionClickRef = useRef<{ at: number } | null>(null);
  const historyOffsetRef = useRef(0);
  const historyTotalRef = useRef(0);
  const historySeqRef = useRef(0);
  const copiedHexTimerRef = useRef<number | null>(null);
  const readyTimerRef = useRef<number | null>(null);
  const moveRafRef = useRef<number | null>(null);
  const pendingMoveRef = useRef<PendingPointerMove | null>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const micTestActiveRef = useRef(false);
  const micTestStartingRef = useRef(false);
  const micTestRevisionRef = useRef(0);
  const micStreamRef = useRef<MediaStream | null>(null);
  const micAudioCtxRef = useRef<AudioContext | null>(null);
  const micRafRef = useRef<number | null>(null);
  const startingRecordingRef = useRef(false);
  const startingScrollCaptureRef = useRef(false);
  const revertingToScreenshotRef = useRef(false);
  const prepareRevisionRef = useRef(0);
  const suppressLostCaptureRef = useRef(false);

  const [session, setSession] = useState<OverlayPreparePayload | null>(null);
  const [selection, setSelection] = useState<Rect | null>(null);
  const [cursor, setCursor] = useState<Point>({ x: 320, y: 240 });
  const [cursorInside, setCursorInside] = useState(false);
  const [sampledHex, setSampledHex] = useState<string>("#0A0A0A");
  const [sampledRgb, setSampledRgb] = useState<RgbColor>({ r: 10, g: 10, b: 10 });
  const [colorFormat, setColorFormat] = useState<ColorFormat>("hex");
  const [historyOffset, setHistoryOffset] = useState(0);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [activeAnnotTool, setActiveAnnotTool] = useState<OverlayAnnotTool>("none");
  const [activeAnnotInk, setActiveAnnotInk] = useState<InkTokenId>("crimson");
  const [annotStrokeWidth, setAnnotStrokeWidth] = useState<number>(3.5);
  const [annotRedactStyle, setAnnotRedactStyle] = useState<OverlayRedactStyle>("mosaic");
  const [annotHistory, setAnnotHistory] = useState<OverlayAnnotHistory>(EMPTY_ANNOT_HISTORY);
  const activeAnnotToolRef = useRef<OverlayAnnotTool>("none");
  activeAnnotToolRef.current = activeAnnotTool;
  const annotHistoryRef = useRef<OverlayAnnotHistory>(EMPTY_ANNOT_HISTORY);
  annotHistoryRef.current = annotHistory;
  const isEditingAnnotTextRef = useRef(false);
  const [isDragging, setIsDragging] = useState(false);
  const [copiedHexFlash, setCopiedHexFlash] = useState(false);
  const [snapMode, setSnapMode] = useState<"window" | "free">("window");
  const snapModeRef = useRef<"window" | "free">("window");
  snapModeRef.current = snapMode;
  const [hoverSnap, setHoverSnap] = useState<HoverSnapState>(EMPTY_HOVER_SNAP);
  const [snapGuides, setSnapGuides] = useState<SnapGuides | null>(null);
  const [snappedWindow, setSnappedWindow] = useState<WindowSnapTarget | null>(null);
  const [showRuler, setShowRuler] = useState(false);

  // Motion (recording live-curtain) states
  const [recordingPrefs, setRecordingPrefs] = useState<RecordingPreferences>(
    DEFAULT_RECORDING_PREFERENCES,
  );
  const [recordingTargetKind, setRecordingTargetKind] = useState<
    "region" | "window" | "fullscreen"
  >("region");
  const [downgradedFromWindow, setDowngradedFromWindow] = useState<WindowSnapTarget | null>(null);
  const [audioDevices, setAudioDevices] = useState<AudioDevicesSnapshot | null>(null);
  const [recordingState, setRecordingState] = useState<RecordingStateSnapshot | null>(null);
  const [openPopover, setOpenPopover] = useState<PreRecordPopoverKind>(null);
  const [micTestActive, setMicTestActive] = useState(false);
  const [micTestRms, setMicTestRms] = useState(0);
  const [micTestError, setMicTestError] = useState<string | null>(null);
  const [recordingError, setRecordingError] = useState<string | null>(null);
  const [startingRecording, setStartingRecording] = useState(false);
  const [preRecordDockSize, setPreRecordDockSize] = useState<Size>(DEFAULT_PRE_RECORD_DOCK_SIZE);

  const sessionRef = useRef<OverlayPreparePayload | null>(null);
  sessionRef.current = session;
  const snappedWindowRef = useRef<WindowSnapTarget | null>(null);
  snappedWindowRef.current = snappedWindow;
  const recordingTargetKindRef = useRef<"region" | "window" | "fullscreen">("region");
  recordingTargetKindRef.current = recordingTargetKind;
  const recordingPrefsRef = useRef<RecordingPreferences>(DEFAULT_RECORDING_PREFERENCES);
  recordingPrefsRef.current = recordingPrefs;
  const openPopoverRef = useRef<PreRecordPopoverKind>(null);
  openPopoverRef.current = openPopover;
  const recordingStateRef = useRef<RecordingStateSnapshot | null>(null);
  recordingStateRef.current = recordingState;
  const audioDevicesRef = useRef<AudioDevicesSnapshot | null>(null);
  audioDevicesRef.current = audioDevices;

  const teardownLocalMicProbe = useCallback(() => {
    if (micRafRef.current !== null) {
      cancelAnimationFrame(micRafRef.current);
      micRafRef.current = null;
    }
    if (micStreamRef.current) {
      for (const track of micStreamRef.current.getTracks()) {
        track.stop();
      }
      micStreamRef.current = null;
    }
    if (micAudioCtxRef.current) {
      const ctx = micAudioCtxRef.current;
      micAudioCtxRef.current = null;
      void ctx.close().catch(() => {
        // Ignore AudioContext close error if already closed
      });
    }
    setMicTestRms(0);
  }, []);

  const stopMicTestIfActive = useCallback(() => {
    micTestRevisionRef.current += 1;
    teardownLocalMicProbe();
    const wasRunning = micTestActiveRef.current || micTestStartingRef.current;
    micTestStartingRef.current = false;
    micTestActiveRef.current = false;
    setMicTestActive(false);
    if (wasRunning) {
      void window.desktop?.recording.testMicStop();
    }
  }, [teardownLocalMicProbe]);

  const updateSelection = useCallback((next: Rect | null) => {
    selectionRef.current = next;
    setSelection(next);
  }, []);

  const updateCursorInside = useCallback((inside: boolean) => {
    cursorInsideRef.current = inside;
    setCursorInside(inside);
  }, []);

  const syncSnapGuides = useCallback((next: SnapGuides | null) => {
    const prev = snapGuidesRef.current;
    if (prev === null && next === null) return;
    if (
      prev !== null &&
      next !== null &&
      areNumberListsEqual(prev.vertical, next.vertical) &&
      areNumberListsEqual(prev.horizontal, next.horizontal)
    ) {
      return;
    }
    snapGuidesRef.current = next;
    setSnapGuides(next);
  }, []);

  const clearAxThrottleTimer = useCallback(() => {
    if (axThrottleTimerRef.current !== null) {
      window.clearTimeout(axThrottleTimerRef.current);
      axThrottleTimerRef.current = null;
    }
    axPendingQueryRef.current = null;
  }, []);

  const resetAxState = useCallback(
    (resetSessionTrust = false) => {
      axRequestSeqRef.current += 1;
      clearAxThrottleTimer();
      axCacheRef.current = null;
      if (resetSessionTrust) {
        axSessionUntrustedRef.current = false;
        axLastQueryAtRef.current = 0;
      }
    },
    [clearAxThrottleTimer],
  );

  useEffect(() => {
    return () => {
      axRequestSeqRef.current += 1;
      if (axThrottleTimerRef.current !== null) {
        window.clearTimeout(axThrottleTimerRef.current);
        axThrottleTimerRef.current = null;
      }
      axPendingQueryRef.current = null;
    };
  }, []);

  const getCachedElementsFor = useCallback(
    (
      currentSession: OverlayPreparePayload | null,
      topWindow: WindowSnapTarget | undefined,
      pt: Point,
    ): readonly ElementSnapCandidate[] => {
      if (
        !currentSession ||
        currentSession.intent === "motion" ||
        currentSession.elementSnapEnabled === false ||
        currentSession.accessibilityGranted === false ||
        axSessionUntrustedRef.current ||
        !topWindow ||
        typeof topWindow.ownerPid !== "number" ||
        topWindow.ownerPid <= 0
      ) {
        return [];
      }
      const cache = axCacheRef.current;
      if (
        !cache ||
        cache.sessionId !== currentSession.sessionId ||
        cache.windowId !== topWindow.windowId
      ) {
        return [];
      }
      if (cache.leafBounds && isPointInRect(pt, cache.leafBounds)) {
        return cache.elements;
      }
      return [];
    },
    [],
  );

  const syncHoverSnap = useCallback((next: HoverSnapState, preserveWheelState = false) => {
    const prev = hoverSnapRef.current;
    if (!preserveWheelState && prev.stackKey !== next.stackKey) {
      wheelDepthStateRef.current = INITIAL_WHEEL_DEPTH_STATE;
    }
    if (
      prev.layerKey === next.layerKey &&
      prev.index === next.index &&
      prev.total === next.total &&
      prev.stackKey === next.stackKey
    ) {
      return;
    }
    hoverSnapRef.current = next;
    setHoverSnap(next);
  }, []);

  const executeAxHitTest = useCallback(
    (query: PendingAxQuery) => {
      const desktop = window.desktop;
      const activeSession = sessionRef.current;
      if (
        !desktop?.overlay.hitTestElement ||
        !activeSession ||
        activeSession.sessionId !== query.sessionId ||
        activeSession.intent === "motion" ||
        activeSession.elementSnapEnabled === false ||
        activeSession.accessibilityGranted === false ||
        axSessionUntrustedRef.current ||
        selectionRef.current ||
        dragRef.current.kind !== "none" ||
        snapModeRef.current !== "window" ||
        !cursorInsideRef.current
      ) {
        return;
      }

      const reqSeq = ++axRequestSeqRef.current;
      axLastQueryAtRef.current = performance.now();
      const globalPoint = {
        x: Math.round((activeSession.displayOrigin?.x ?? 0) + query.pt.x),
        y: Math.round((activeSession.displayOrigin?.y ?? 0) + query.pt.y),
      };

      void desktop.overlay
        .hitTestElement({
          sessionId: query.sessionId,
          displayId: activeSession.displayId,
          globalPoint,
          targetPid: query.ownerPid,
          windowBounds: query.windowBounds,
        })
        .then((res) => {
          if (reqSeq !== axRequestSeqRef.current) return;
          const latestSession = sessionRef.current;
          if (
            !latestSession ||
            latestSession.sessionId !== query.sessionId ||
            latestSession.intent === "motion" ||
            selectionRef.current ||
            dragRef.current.kind !== "none" ||
            snapModeRef.current !== "window" ||
            !cursorInsideRef.current
          ) {
            return;
          }
          if (!res.trusted) {
            axSessionUntrustedRef.current = true;
            axCacheRef.current = null;
            return;
          }

          const currentPt = cursorRef.current;
          const bounds: Rect = {
            x: 0,
            y: 0,
            width: latestSession.width,
            height: latestSession.height,
          };
          const minDim = getMinWindowSnapDim(latestSession.intent);
          const windowStack = findWindowsAtPoint(latestSession.windows, currentPt, bounds, {
            minWindowDim: minDim,
          });
          if (windowStack[0]?.windowId !== query.windowId) {
            return;
          }

          const update = resolveAxHitTestUpdate(
            windowStack,
            res.elements,
            bounds,
            query.pt,
            currentPt,
          );
          if (update.kind === "stale") {
            return;
          }
          if (update.kind === "elements") {
            axCacheRef.current = {
              sessionId: query.sessionId,
              windowId: query.windowId,
              leafBounds: update.leafBounds,
              queryPoint: update.queryPoint,
              elements: update.elements,
            };

            const next = buildHoverSnapAt(
              latestSession.windows,
              currentPt,
              bounds,
              hoverSnapRef.current,
              minDim,
              update.elements,
            );
            syncHoverSnap(next);
            return;
          }

          axCacheRef.current = {
            sessionId: query.sessionId,
            windowId: query.windowId,
            leafBounds: null,
            queryPoint: update.queryPoint,
            elements: [],
          };
          if (!update.shouldSyncHover) {
            return;
          }

          const next = buildHoverSnapAt(
            latestSession.windows,
            currentPt,
            bounds,
            hoverSnapRef.current,
            minDim,
            [],
          );
          syncHoverSnap(next);
        })
        .catch(() => {
          // Non-fatal: hover snapping continues at window level.
        });
    },
    [syncHoverSnap],
  );

  const scheduleAxHitTest = useCallback(
    (currentSession: OverlayPreparePayload, topWindow: WindowSnapTarget | undefined, pt: Point) => {
      if (
        !window.desktop?.overlay.hitTestElement ||
        currentSession.intent === "motion" ||
        currentSession.elementSnapEnabled === false ||
        currentSession.accessibilityGranted === false ||
        axSessionUntrustedRef.current ||
        selectionRef.current ||
        dragRef.current.kind !== "none" ||
        snapModeRef.current !== "window" ||
        !topWindow ||
        typeof topWindow.ownerPid !== "number" ||
        topWindow.ownerPid <= 0
      ) {
        clearAxThrottleTimer();
        return;
      }

      const cache = axCacheRef.current;
      if (
        cache &&
        cache.sessionId === currentSession.sessionId &&
        cache.windowId === topWindow.windowId
      ) {
        if (cache.leafBounds && isPointInRect(pt, cache.leafBounds)) {
          clearAxThrottleTimer();
          return;
        }
        if (
          !cache.leafBounds &&
          Math.hypot(pt.x - cache.queryPoint.x, pt.y - cache.queryPoint.y) <=
            AX_EMPTY_CACHE_RADIUS_PX
        ) {
          return;
        }
      }

      const query: PendingAxQuery = {
        sessionId: currentSession.sessionId,
        windowId: topWindow.windowId,
        ownerPid: topWindow.ownerPid,
        windowBounds: topWindow.bounds,
        pt,
      };
      const elapsed = performance.now() - axLastQueryAtRef.current;
      if (elapsed >= AX_HIT_TEST_THROTTLE_MS) {
        clearAxThrottleTimer();
        executeAxHitTest(query);
        return;
      }

      axPendingQueryRef.current = query;
      if (axThrottleTimerRef.current === null) {
        const delayMs = Math.max(8, Math.ceil(AX_HIT_TEST_THROTTLE_MS - elapsed));
        axThrottleTimerRef.current = window.setTimeout(() => {
          axThrottleTimerRef.current = null;
          const pending = axPendingQueryRef.current;
          axPendingQueryRef.current = null;
          if (pending) {
            executeAxHitTest(pending);
          }
        }, delayMs);
      }
    },
    [clearAxThrottleTimer, executeAxHitTest],
  );

  const clearHoverSnap = useCallback(() => {
    resetAxState(false);
    wheelDepthStateRef.current = INITIAL_WHEEL_DEPTH_STATE;
    syncHoverSnap(EMPTY_HOVER_SNAP);
  }, [resetAxState, syncHoverSnap]);

  const refreshHoverSnapAt = useCallback(
    (windows: readonly WindowSnapTarget[], pt: Point, bounds: Rect, resetDepth = false) => {
      const currentSession = sessionRef.current;
      const minDim = getMinWindowSnapDim(currentSession?.intent);
      const windowStack = findWindowsAtPoint(windows, pt, bounds, { minWindowDim: minDim });
      const topWindow = windowStack[0];
      const cachedElements = getCachedElementsFor(currentSession, topWindow, pt);
      const next = buildHoverSnapAt(
        windows,
        pt,
        bounds,
        resetDepth ? EMPTY_HOVER_SNAP : hoverSnapRef.current,
        minDim,
        cachedElements,
      );
      syncHoverSnap(next);
      if (currentSession && topWindow) {
        scheduleAxHitTest(currentSession, topWindow, pt);
      } else {
        clearAxThrottleTimer();
      }
    },
    [clearAxThrottleTimer, getCachedElementsFor, scheduleAxHitTest, syncHoverSnap],
  );

  const cycleHoverDepth = useCallback(
    (delta: -1 | 1, pt: Point, preserveWheelState = false): boolean => {
      const currentSession = sessionRef.current;
      if (!currentSession || !cursorInsideRef.current) return false;
      if (currentSession.intent === "motion" && recordingStateRef.current?.phase === "countdown") {
        return false;
      }
      if (
        selectionRef.current ||
        dragRef.current.kind !== "none" ||
        openPopoverRef.current !== null ||
        snapModeRef.current !== "window" ||
        currentSession.windows.length === 0
      ) {
        return false;
      }
      const bounds: Rect = {
        x: 0,
        y: 0,
        width: currentSession.width,
        height: currentSession.height,
      };
      const windowStack = findWindowsAtPoint(currentSession.windows, pt, bounds, {
        minWindowDim: getMinWindowSnapDim(currentSession.intent),
      });
      const cachedElements = getCachedElementsFor(currentSession, windowStack[0], pt);
      const stack = mergeElementsIntoSnapStack(windowStack, cachedElements, bounds);
      if (stack.length <= 1) {
        if (stack.length === 0) {
          syncHoverSnap(EMPTY_HOVER_SNAP, preserveWheelState);
        } else {
          syncHoverSnap(hoverSnapFromStack(stack, 0, getSnapStackKey(stack)), preserveWheelState);
        }
        return false;
      }
      const stackKey = getSnapStackKey(stack);
      const baseIndex = resolveNextStackDepth(
        hoverSnapRef.current.stackKey,
        stackKey,
        hoverSnapRef.current.index,
        stack.length,
      );
      const nextIndex = stepWindowDepth(baseIndex, delta, stack.length, true);
      syncHoverSnap(hoverSnapFromStack(stack, nextIndex, stackKey), preserveWheelState);
      return true;
    },
    [getCachedElementsFor, syncHoverSnap],
  );

  const releaseActivePointerCapture = useCallback(() => {
    const pointerId = activePointerIdRef.current;
    if (pointerId === null) return;
    activePointerIdRef.current = null;
    suppressLostCaptureRef.current = true;
    try {
      if (stageRef.current?.hasPointerCapture(pointerId)) {
        stageRef.current.releasePointerCapture(pointerId);
      }
    } catch {
      // Ignore if pointer already released by browser
    } finally {
      suppressLostCaptureRef.current = false;
    }
  }, []);

  const cancelActiveDrag = useCallback(() => {
    if (moveRafRef.current !== null) {
      cancelAnimationFrame(moveRafRef.current);
      moveRafRef.current = null;
    }
    pendingMoveRef.current = null;
    if (dragRef.current.kind !== "none") {
      dragRef.current = { kind: "none" };
      setIsDragging(false);
    }
    releaseActivePointerCapture();
    syncSnapGuides(null);
  }, [releaseActivePointerCapture, syncSnapGuides]);

  const resetOverlay = useCallback(() => {
    prepareRevisionRef.current += 1;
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
    hoverSnapRef.current = EMPTY_HOVER_SNAP;
    wheelDepthStateRef.current = INITIAL_WHEEL_DEPTH_STATE;
    resetAxState(true);
    sessionRef.current = null;
    snapGuidesRef.current = null;
    altKeyRef.current = false;
    shiftBareTapRef.current = false;
    lastSnapClickRef.current = null;
    lastFreeSelectionClickRef.current = null;
    historySeqRef.current += 1;
    historyOffsetRef.current = 0;
    historyTotalRef.current = 0;
    setHistoryOffset(0);
    setHistoryTotal(0);
    activeAnnotToolRef.current = "none";
    annotHistoryRef.current = EMPTY_ANNOT_HISTORY;
    isEditingAnnotTextRef.current = false;
    setActiveAnnotTool("none");
    setAnnotHistory(EMPTY_ANNOT_HISTORY);
    if (copiedHexTimerRef.current !== null) {
      window.clearTimeout(copiedHexTimerRef.current);
      copiedHexTimerRef.current = null;
    }
    stopMicTestIfActive();
    startingRecordingRef.current = false;
    startingScrollCaptureRef.current = false;
    revertingToScreenshotRef.current = false;
    setIsDragging(false);
    updateCursorInside(false);
    setSelection(null);
    setSession(null);
    setCopiedHexFlash(false);
    setSnapMode("window");
    setHoverSnap(EMPTY_HOVER_SNAP);
    setSnapGuides(null);
    setSnappedWindow(null);
    setShowRuler(false);
    setRecordingTargetKind("region");
    setDowngradedFromWindow(null);
    setOpenPopover(null);
    setMicTestActive(false);
    setMicTestRms(0);
    setMicTestError(null);
    setRecordingError(null);
    setStartingRecording(false);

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
  }, [releaseActivePointerCapture, resetAxState, stopMicTestIfActive, updateCursorInside]);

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
    const nextRgb: RgbColor = {
      r: pixel[0] ?? 0,
      g: pixel[1] ?? 0,
      b: pixel[2] ?? 0,
    };
    const nextHex = rgbToHex(nextRgb.r, nextRgb.g, nextRgb.b);
    if (nextHex !== sampledHexRef.current) {
      sampledHexRef.current = nextHex;
      sampledRgbRef.current = nextRgb;
      setSampledHex(nextHex);
      setSampledRgb(nextRgb);
    }
  }, []);

  const resetInlineAnnotations = useCallback(() => {
    activeAnnotToolRef.current = "none";
    annotHistoryRef.current = EMPTY_ANNOT_HISTORY;
    isEditingAnnotTextRef.current = false;
    setActiveAnnotTool("none");
    setAnnotHistory(EMPTY_ANNOT_HISTORY);
  }, []);

  const handleCommitInlineAnnotation = useCallback((node: AnnotationNode) => {
    const prev = annotHistoryRef.current;
    const nextPresent: OverlayAnnotSnapshot = {
      nodes: { ...prev.present.nodes, [node.id]: node },
      nodeOrder: prev.present.nodeOrder.includes(node.id)
        ? prev.present.nodeOrder
        : [...prev.present.nodeOrder, node.id],
    };
    const nextHistory: OverlayAnnotHistory = {
      past: [...prev.past.slice(-29), prev.present],
      present: nextPresent,
      future: [],
    };
    annotHistoryRef.current = nextHistory;
    setAnnotHistory(nextHistory);
  }, []);

  const handleUndoInlineAnnotation = useCallback(() => {
    const prev = annotHistoryRef.current;
    if (prev.past.length === 0) return;
    const previous = prev.past[prev.past.length - 1]!;
    const nextHistory: OverlayAnnotHistory = {
      past: prev.past.slice(0, -1),
      present: previous,
      future: [prev.present, ...prev.future],
    };
    annotHistoryRef.current = nextHistory;
    setAnnotHistory(nextHistory);
  }, []);

  const handleRedoInlineAnnotation = useCallback(() => {
    const prev = annotHistoryRef.current;
    if (prev.future.length === 0) return;
    const next = prev.future[0]!;
    const nextHistory: OverlayAnnotHistory = {
      past: [...prev.past, prev.present],
      present: next,
      future: prev.future.slice(1),
    };
    annotHistoryRef.current = nextHistory;
    setAnnotHistory(nextHistory);
  }, []);

  const handleToggleAnnotTool = useCallback((tool: Exclude<OverlayAnnotTool, "none">) => {
    const next = activeAnnotToolRef.current === tool ? "none" : tool;
    activeAnnotToolRef.current = next;
    setActiveAnnotTool(next);
  }, []);

  const handleEditingAnnotTextChange = useCallback((editing: boolean) => {
    isEditingAnnotTextRef.current = editing;
  }, []);

  const stepHistoryReplay = useCallback(
    async (delta: number) => {
      const desktop = window.desktop;
      const activeSession = sessionRef.current;
      if (!desktop || !activeSession || activeSession.intent === "motion") return;
      const maxHistory = Math.max(historyTotalRef.current, activeSession.historyCount ?? 0);
      if (maxHistory <= 0) return;

      const nextOffset = clampValue(historyOffsetRef.current + delta, 0, maxHistory);
      if (nextOffset === historyOffsetRef.current) return;

      const reqSeq = ++historySeqRef.current;
      const reqSessionId = activeSession.sessionId;
      try {
        let bytes: Uint8Array | null = null;
        let mimeType = "image/bmp";
        let restoredRect: Rect | null = null;
        let resolvedTotal = maxHistory;

        if (nextOffset === 0) {
          const liveFrame = await desktop.overlay.getSessionFrame(
            activeSession.sessionId,
            activeSession.displayId,
          );
          if (!liveFrame || liveFrame.bytes.byteLength === 0) return;
          bytes = liveFrame.bytes;
          mimeType = liveFrame.mimeType;
        } else {
          const snapshot = await desktop.overlay.getHistorySnapshot(
            activeSession.sessionId,
            activeSession.displayId,
            nextOffset,
          );
          if (!snapshot || snapshot.bytes.byteLength === 0) return;
          bytes = snapshot.bytes;
          mimeType = snapshot.mimeType;
          restoredRect = snapshot.committedRect ?? null;
          resolvedTotal = snapshot.totalCount;
        }

        const blob = new Blob([new Uint8Array(bytes)], { type: mimeType });
        const bitmap = await createImageBitmap(blob);
        if (
          historySeqRef.current !== reqSeq ||
          sessionRef.current?.sessionId !== reqSessionId ||
          sessionRef.current?.intent === "motion"
        ) {
          bitmap.close();
          return;
        }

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

        historyOffsetRef.current = nextOffset;
        historyTotalRef.current = resolvedTotal;
        setHistoryOffset(nextOffset);
        setHistoryTotal(resolvedTotal);
        resetInlineAnnotations();

        const bounds: Rect = {
          x: 0,
          y: 0,
          width: activeSession.width,
          height: activeSession.height,
        };
        if (restoredRect) {
          const clamped = clampRectToBounds(restoredRect, bounds);
          if (clamped.width >= 4 && clamped.height >= 4) {
            updateSelection(clamped);
            clearHoverSnap();
            setSnappedWindow(null);
          } else {
            updateSelection(null);
          }
        } else if (nextOffset === 0) {
          updateSelection(null);
          setSnappedWindow(null);
        } else {
          updateSelection(null);
          setSnappedWindow(null);
        }

        updateLoupeAt(cursorRef.current, activeSession);
      } catch {
        // Ignore transient decode failure during rapid stepping
      }
    },
    [clearHoverSnap, resetInlineAnnotations, updateLoupeAt, updateSelection],
  );

  useEffect(() => {
    const desktop = window.desktop;
    if (!desktop) return;

    const unsubPrepare = desktop.overlay.onPrepare((payload) => {
      const prepareRev = ++prepareRevisionRef.current;
      void (async () => {
        const motionMode = payload.intent === "motion";
        try {
          stopMicTestIfActive();

          const canvas = backingCanvasRef.current;
          if (motionMode) {
            if (bitmapRef.current) {
              bitmapRef.current.close();
              bitmapRef.current = null;
            }
            backingCtxRef.current = null;
            loupeCtxRef.current = null;
            if (canvas) {
              canvas.width = 0;
              canvas.height = 0;
            }
          } else {
            const frame = await desktop.overlay.getSessionFrame(
              payload.sessionId,
              payload.displayId,
            );
            if (!frame || frame.bytes.byteLength === 0) {
              throw new Error("未获取到当前显示器的冻结帧");
            }
            const blob = new Blob([new Uint8Array(frame.bytes)], { type: frame.mimeType });
            const bitmap = await createImageBitmap(blob);

            if (prepareRevisionRef.current !== prepareRev) {
              bitmap.close();
              return;
            }

            if (bitmapRef.current) {
              bitmapRef.current.close();
            }
            bitmapRef.current = bitmap;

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
          }

          if (prepareRevisionRef.current !== prepareRev) return;

          const initPt: Point = {
            x: clampValue(payload.initialCursor.x, 0, payload.width),
            y: clampValue(payload.initialCursor.y, 0, payload.height),
          };
          const bounds: Rect = { x: 0, y: 0, width: payload.width, height: payload.height };
          const clampedInitSelection =
            motionMode && payload.initialSelection
              ? clampRectToBounds(payload.initialSelection, bounds)
              : null;
          const validInitSelection =
            clampedInitSelection &&
            clampedInitSelection.width >= 4 &&
            clampedInitSelection.height >= 4
              ? clampedInitSelection
              : null;

          const initialHoverSnap =
            !validInitSelection && payload.isFocusedDisplay && payload.windows.length > 0
              ? buildHoverSnapAt(
                  payload.windows,
                  initPt,
                  bounds,
                  EMPTY_HOVER_SNAP,
                  getMinWindowSnapDim(payload.intent),
                )
              : EMPTY_HOVER_SNAP;

          const coversFull =
            validInitSelection !== null &&
            validInitSelection.width >= payload.width - 2 &&
            validInitSelection.height >= payload.height - 2;

          dragRef.current = { kind: "none" };
          lastSnapClickRef.current = null;
          lastFreeSelectionClickRef.current = null;
          shiftBareTapRef.current = false;
          historySeqRef.current += 1;
          historyOffsetRef.current = 0;
          historyTotalRef.current = motionMode ? 0 : (payload.historyCount ?? 0);
          setHistoryOffset(0);
          setHistoryTotal(motionMode ? 0 : (payload.historyCount ?? 0));
          resetInlineAnnotations();
          startingRecordingRef.current = false;
          startingScrollCaptureRef.current = false;
          revertingToScreenshotRef.current = false;
          selectionRef.current = validInitSelection;
          cursorRef.current = initPt;
          hoverSnapRef.current = initialHoverSnap;
          wheelDepthStateRef.current = INITIAL_WHEEL_DEPTH_STATE;
          snapGuidesRef.current = null;
          altKeyRef.current = false;
          setIsDragging(false);
          setCursor(initPt);
          updateCursorInside(payload.isFocusedDisplay);
          setSelection(validInitSelection);
          setSnapMode("window");
          setHoverSnap(initialHoverSnap);
          setSnapGuides(null);
          setSnappedWindow(null);
          setShowRuler(false);
          const initialDowngraded: WindowSnapTarget | null =
            motionMode && payload.initialDowngradedFromWindow
              ? {
                  ...payload.initialDowngradedFromWindow,
                  bounds: clampRectToBounds(payload.initialDowngradedFromWindow.bounds, bounds),
                }
              : null;

          setRecordingTargetKind(coversFull && !initialDowngraded ? "fullscreen" : "region");
          setDowngradedFromWindow(initialDowngraded);
          setOpenPopover(null);
          setMicTestActive(false);
          setMicTestRms(0);
          setMicTestError(null);
          setRecordingError(null);
          setStartingRecording(false);
          if (payload.initialRecordingPrefs) {
            setRecordingPrefs(payload.initialRecordingPrefs);
          }
          resetAxState(true);
          sessionRef.current = payload;
          setSession(payload);

          if (
            !motionMode &&
            !validInitSelection &&
            payload.isFocusedDisplay &&
            initialHoverSnap.target
          ) {
            scheduleAxHitTest(payload, initialHoverSnap.target, initPt);
          }

          if (motionMode) {
            void desktop.recording
              .listAudioDevices()
              .then((devices) => {
                if (prepareRevisionRef.current === prepareRev) {
                  setAudioDevices(devices);
                }
              })
              .catch(() => {
                // Keep null devices list if helper unavailable
              });
            if (!payload.initialRecordingPrefs) {
              void desktop.recording
                .getPreferences()
                .then((prefs) => {
                  if (prepareRevisionRef.current === prepareRev) {
                    setRecordingPrefs(prefs);
                  }
                })
                .catch(() => {
                  // Fall back to default prefs
                });
            }
            void desktop.recording
              .getState()
              .then((state) => {
                if (prepareRevisionRef.current !== prepareRev) return;
                setRecordingState(state);
                const restoredTarget = state.target ?? state.pendingSelection;
                if (restoredTarget && restoredTarget.displayId === payload.displayId) {
                  if (restoredTarget.kind === "window" && validInitSelection) {
                    const matched = payload.windows.find(
                      (w) => w.windowId === restoredTarget.windowId,
                    );
                    const restoredWindow: WindowSnapTarget = matched
                      ? {
                          ...matched,
                          bounds: clampRectToBounds(matched.bounds, bounds),
                        }
                      : {
                          windowId: restoredTarget.windowId,
                          appName: restoredTarget.appName ?? state.targetAppName ?? "",
                          title: restoredTarget.windowTitle ?? state.targetWindowTitle ?? "",
                          bounds: validInitSelection,
                        };
                    setSnappedWindow(IS_MAC ? restoredWindow : null);
                    setDowngradedFromWindow(IS_MAC ? null : restoredWindow);
                    setRecordingTargetKind(IS_MAC ? "window" : "region");
                  } else if (restoredTarget.kind === "fullscreen") {
                    setSnappedWindow(null);
                    setDowngradedFromWindow(null);
                    setRecordingTargetKind("fullscreen");
                  }
                }
              })
              .catch(() => {
                // Ignore if recording state unavailable
              });
          }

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
        } catch (err) {
          if (prepareRevisionRef.current === prepareRev) {
            const message = err instanceof Error ? err.message : "冻结帧解码失败";
            desktop.overlay.notifyPrepareFailed(payload.sessionId, payload.displayId, message);
          }
        }
      })();
    });

    const unsubReset = desktop.overlay.onReset(() => {
      resetOverlay();
    });

    const unsubClearSelection = desktop.overlay.onClearSelection((clearPayload) => {
      const currentSession = sessionRef.current;
      if (
        !currentSession ||
        currentSession.sessionId !== clearPayload.sessionId ||
        currentSession.displayId === clearPayload.activeDisplayId
      ) {
        return;
      }
      releaseActivePointerCapture();
      if (moveRafRef.current !== null) {
        cancelAnimationFrame(moveRafRef.current);
        moveRafRef.current = null;
      }
      pendingMoveRef.current = null;
      dragRef.current = { kind: "none" };
      lastSnapClickRef.current = null;
      altKeyRef.current = false;
      setIsDragging(false);
      updateCursorInside(false);
      updateSelection(null);
      clearHoverSnap();
      syncSnapGuides(null);
      setSnappedWindow(null);
      setDowngradedFromWindow(null);
      setRecordingTargetKind("region");
      setOpenPopover(null);
      setRecordingError(null);
    });

    const unsubRecState = desktop.recording.onStateChanged((snapshot) => {
      setRecordingState(snapshot);
      if (snapshot.micTestActive === false && micTestActiveRef.current) {
        micTestRevisionRef.current += 1;
        teardownLocalMicProbe();
        micTestActiveRef.current = false;
        setMicTestActive(false);
      }
    });

    const unsubMeter = desktop.recording.onMeter((meter) => {
      if (micTestActiveRef.current && !micStreamRef.current) {
        setMicTestRms(meter.micRms);
      }
    });

    desktop.overlay.notifyMounted();

    return () => {
      unsubPrepare();
      unsubReset();
      unsubClearSelection();
      unsubRecState();
      unsubMeter();
      stopMicTestIfActive();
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
  }, [
    clearHoverSnap,
    releaseActivePointerCapture,
    resetAxState,
    resetOverlay,
    scheduleAxHitTest,
    stopMicTestIfActive,
    syncSnapGuides,
    teardownLocalMicProbe,
    updateCursorInside,
    updateSelection,
  ]);

  useEffect(() => {
    if (!session || !session.isFocusedDisplay || session.intent === "motion") return;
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
      if (
        !desktop ||
        !session ||
        !targetRect ||
        !backing ||
        exportingRef.current ||
        startingScrollCaptureRef.current
      ) {
        return;
      }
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

        let renderedPngBytes: Uint8Array | undefined;
        let initialAnnotations: ReturnType<typeof buildSelectionAnnotationsPayload> | undefined;
        const annotSnapshot = annotHistoryRef.current.present;
        if (annotSnapshot.nodeOrder.length > 0 && bitmapRef.current) {
          const annotatedCanvas = document.createElement("canvas");
          annotatedCanvas.width = phys.width;
          annotatedCanvas.height = phys.height;
          const annotatedCtx = annotatedCanvas.getContext("2d");
          if (annotatedCtx) {
            const doc = buildOverlayRenderDocument({
              sessionId: session.sessionId,
              displayWidth: session.width,
              displayHeight: session.height,
              scaleFactor: session.scaleFactor,
              selection: targetRect,
              nodes: annotSnapshot.nodes,
              nodeOrder: annotSnapshot.nodeOrder,
            });
            renderDocumentToCanvas(annotatedCtx, bitmapRef.current, doc, session.scaleFactor, {
              includeBackdrop: false,
            });
            const renderedBlob = await new Promise<Blob | null>((resolve) =>
              annotatedCanvas.toBlob(resolve, "image/png"),
            );
            if (renderedBlob) {
              renderedPngBytes = new Uint8Array(await renderedBlob.arrayBuffer());
              initialAnnotations = buildSelectionAnnotationsPayload(
                annotSnapshot.nodes,
                annotSnapshot.nodeOrder,
                targetRect,
              );
            }
          }
        }

        await desktop.capture.commit({
          sessionId: session.sessionId,
          displayId: session.displayId,
          rect: targetRect,
          scaleFactor: session.scaleFactor,
          action,
          pngBytes,
          ...(renderedPngBytes && initialAnnotations
            ? { renderedPngBytes, initialAnnotations }
            : {}),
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

  const handleStartScrollCapture = useCallback(
    async (overrideRect?: Rect, overrideWindow?: WindowSnapTarget | null) => {
      const desktop = window.desktop;
      const targetRect = overrideRect ?? selectionRef.current;
      const targetWindow = overrideWindow !== undefined ? overrideWindow : snappedWindowRef.current;
      if (
        !desktop?.scrollCapture ||
        !session ||
        !targetRect ||
        startingScrollCaptureRef.current ||
        exportingRef.current
      ) {
        return;
      }
      if (
        targetRect.width < MIN_SCROLL_CAPTURE_DIM_PX ||
        targetRect.height < MIN_SCROLL_CAPTURE_DIM_PX
      ) {
        setRecordingError(
          `长截图区域至少需 ${MIN_SCROLL_CAPTURE_DIM_PX}×${MIN_SCROLL_CAPTURE_DIM_PX}px`,
        );
        return;
      }

      startingScrollCaptureRef.current = true;
      setRecordingError(null);
      const reqSessionId = session.sessionId;
      try {
        const result = await desktop.scrollCapture.start({
          sessionId: reqSessionId,
          displayId: session.displayId,
          rect: targetRect,
          scaleFactor: session.scaleFactor,
          ...(targetWindow
            ? {
                ...(targetWindow.appName ? { appName: targetWindow.appName } : {}),
                ...(targetWindow.title ? { windowTitle: targetWindow.title } : {}),
              }
            : {}),
        });
        if (!result.ok) {
          if (result.needsPermission) {
            void desktop.guide.open("intro");
          }
          if (sessionRef.current?.sessionId === reqSessionId) {
            setRecordingError(result.error ?? "无法启动长截图，请重试");
          }
        }
      } catch (err) {
        if (sessionRef.current?.sessionId === reqSessionId) {
          setRecordingError(err instanceof Error ? err.message : "无法启动长截图，请重试");
        }
      } finally {
        startingScrollCaptureRef.current = false;
      }
    },
    [session],
  );

  const handleApplyLastStillSelection = useCallback(() => {
    if (!session || session.intent === "motion") return;
    const bounds: Rect = { x: 0, y: 0, width: session.width, height: session.height };
    const clamped = resolveLastStillSelectionRect(
      session.lastStillSelection,
      session.displayId,
      bounds,
    );
    if (!clamped) return;
    cancelActiveDrag();
    window.desktop?.overlay.claimActiveDisplay(session.sessionId, session.displayId);
    updateSelection(clamped);
    snappedWindowRef.current = null;
    setSnappedWindow(null);
    lastSnapClickRef.current = null;
    clearHoverSnap();
    syncSnapGuides(null);
    setRecordingError(null);
  }, [cancelActiveDrag, clearHoverSnap, session, syncSnapGuides, updateSelection]);

  const updateRecordingPrefs = useCallback(
    (patch: Partial<RecordingPreferences>) => {
      if (patch.format === "gif") {
        stopMicTestIfActive();
        if (openPopoverRef.current === "mic") {
          setOpenPopover(null);
        }
      } else if (patch.microphoneDeviceId !== undefined && micTestActiveRef.current) {
        stopMicTestIfActive();
      }
      setRecordingPrefs((prev) => {
        const next = { ...prev, ...patch };
        recordingPrefsRef.current = next;
        return next;
      });
      setRecordingError(null);
      void window.desktop?.recording
        .updatePreferences(patch)
        .then((persisted) => {
          recordingPrefsRef.current = persisted;
          setRecordingPrefs(persisted);
        })
        .catch(() => {
          // Keep optimistic preference state if persistence is unavailable
        });
    },
    [stopMicTestIfActive],
  );

  const handleOpenPopoverChange = useCallback(
    (next: PreRecordPopoverKind) => {
      if (openPopoverRef.current === "mic" && next !== "mic") {
        stopMicTestIfActive();
      }
      setOpenPopover(next);
      if (next === "mic") {
        void window.desktop?.recording
          .listAudioDevices()
          .then((devices) => setAudioDevices(devices))
          .catch(() => {
            // Keep existing device snapshot
          });
      }
    },
    [stopMicTestIfActive],
  );

  const handleToggleMicTest = useCallback(async () => {
    const desktop = window.desktop;
    if (!desktop) return;
    if (micTestActiveRef.current || micTestStartingRef.current) {
      stopMicTestIfActive();
      return;
    }

    const rev = ++micTestRevisionRef.current;
    micTestStartingRef.current = true;
    setMicTestError(null);
    const selectedId = recordingPrefsRef.current.microphoneDeviceId;
    const res = await desktop.recording.testMicStart(selectedId);
    if (micTestRevisionRef.current !== rev) {
      micTestStartingRef.current = false;
      if (res.ok) {
        void desktop.recording.testMicStop();
      }
      return;
    }
    if (!res.ok) {
      micTestStartingRef.current = false;
      micTestActiveRef.current = false;
      setMicTestActive(false);
      setMicTestError(res.error ?? "麦克风测试启动失败，请检查麦克风权限。");
      return;
    }

    micTestStartingRef.current = false;
    micTestActiveRef.current = true;
    setMicTestActive(true);

    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices || typeof mediaDevices.getUserMedia !== "function") {
      stopMicTestIfActive();
      setMicTestError("当前运行环境不支持麦克风实时采样");
      return;
    }

    try {
      let matchedBrowserDeviceId: string | null = null;
      if (selectedId && typeof mediaDevices.enumerateDevices === "function") {
        const coreAudioName = audioDevicesRef.current?.inputs
          .find((dev) => dev.id === selectedId)
          ?.name.trim()
          .toLowerCase();
        if (coreAudioName) {
          const browserDevices = await mediaDevices.enumerateDevices();
          if (micTestRevisionRef.current !== rev) {
            return;
          }
          const audioInputs = browserDevices.filter((dev) => dev.kind === "audioinput");
          const exact = audioInputs.find((dev) => dev.label.trim().toLowerCase() === coreAudioName);
          const partial =
            exact ??
            audioInputs.find((dev) => {
              const label = dev.label.trim().toLowerCase();
              return (
                label.length > 0 && (label.includes(coreAudioName) || coreAudioName.includes(label))
              );
            });
          if (partial && partial.deviceId) {
            matchedBrowserDeviceId = partial.deviceId;
          }
        }
      }

      const audioConstraints: MediaTrackConstraints = matchedBrowserDeviceId
        ? {
            deviceId: { exact: matchedBrowserDeviceId },
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
          }
        : {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
          };

      let stream: MediaStream;
      try {
        stream = await mediaDevices.getUserMedia({ audio: audioConstraints, video: false });
      } catch (constraintError) {
        if (
          matchedBrowserDeviceId &&
          constraintError instanceof DOMException &&
          (constraintError.name === "OverconstrainedError" ||
            constraintError.name === "NotFoundError")
        ) {
          stream = await mediaDevices.getUserMedia({ audio: true, video: false });
        } else {
          throw constraintError;
        }
      }

      if (micTestRevisionRef.current !== rev) {
        for (const track of stream.getTracks()) {
          track.stop();
        }
        return;
      }

      const audioCtx = new AudioContext();
      if (audioCtx.state === "suspended") {
        await audioCtx.resume();
      }
      if (micTestRevisionRef.current !== rev) {
        for (const track of stream.getTracks()) {
          track.stop();
        }
        void audioCtx.close().catch(() => {
          // Ignore AudioContext close error if already closed
        });
        return;
      }
      const source = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.6;
      source.connect(analyser);

      micStreamRef.current = stream;
      micAudioCtxRef.current = audioCtx;

      const samples = new Float32Array(analyser.fftSize);
      const sampleLoop = () => {
        if (micTestRevisionRef.current !== rev || !micAudioCtxRef.current) return;
        analyser.getFloatTimeDomainData(samples);
        let sumSquares = 0;
        for (let i = 0; i < samples.length; i++) {
          const val = samples[i] ?? 0;
          sumSquares += val * val;
        }
        const rms = Math.sqrt(sumSquares / Math.max(1, samples.length));
        setMicTestRms(Math.min(1, rms * 3.2));
        micRafRef.current = requestAnimationFrame(sampleLoop);
      };
      micRafRef.current = requestAnimationFrame(sampleLoop);
    } catch (err) {
      if (micTestRevisionRef.current !== rev) return;
      stopMicTestIfActive();
      const message =
        err instanceof Error && err.message
          ? `麦克风采样失败：${err.message}`
          : "无法打开麦克风，请在系统设置中检查麦克风权限。";
      setMicTestError(message);
    }
  }, [stopMicTestIfActive]);

  const buildCurrentRecordingTarget = useCallback(
    (rect: Rect | null): RecordingTarget | null => {
      if (!session || !rect || rect.width < 4 || rect.height < 4) return null;
      const originX = session.displayOrigin?.x ?? 0;
      const originY = session.displayOrigin?.y ?? 0;
      if (recordingTargetKindRef.current === "fullscreen") {
        return {
          kind: "fullscreen",
          displayId: session.displayId,
          scaleFactor: session.scaleFactor,
          bounds: { x: originX, y: originY, width: session.width, height: session.height },
        };
      }
      const win = snappedWindowRef.current;
      if (recordingTargetKindRef.current === "window" && win) {
        const globalWindowBounds: Rect = win.globalBounds ?? {
          x: Math.round(originX + win.bounds.x),
          y: Math.round(originY + win.bounds.y),
          width: Math.round(win.bounds.width),
          height: Math.round(win.bounds.height),
        };
        return {
          kind: "window",
          windowId: win.windowId,
          displayId: session.displayId,
          scaleFactor: session.scaleFactor,
          bounds: globalWindowBounds,
          appName: win.appName,
          windowTitle: win.title,
        };
      }
      return {
        kind: "region",
        displayId: session.displayId,
        localRect: rect,
        scaleFactor: session.scaleFactor,
      };
    },
    [session],
  );

  const downgradeWindowToRegion = useCallback((sourceWindow: WindowSnapTarget) => {
    setDowngradedFromWindow(sourceWindow);
    setSnappedWindow(null);
    setRecordingTargetKind("region");
    setRecordingError(null);
  }, []);

  const restoreDowngradedWindow = useCallback(() => {
    if (!downgradedFromWindow || !session) return;
    const bounds: Rect = { x: 0, y: 0, width: session.width, height: session.height };
    const clamped = clampRectToBounds(downgradedFromWindow.bounds, bounds);
    const restored: WindowSnapTarget = { ...downgradedFromWindow, bounds: clamped };
    updateSelection(clamped);
    setSnappedWindow(IS_MAC ? restored : null);
    setRecordingTargetKind(IS_MAC ? "window" : "region");
    setDowngradedFromWindow(null);
    setRecordingError(null);
  }, [downgradedFromWindow, session, updateSelection]);

  const handleSelectFullscreenRecording = useCallback(() => {
    if (!session) return;
    const fullRect: Rect = { x: 0, y: 0, width: session.width, height: session.height };
    window.desktop?.overlay.claimActiveDisplay(session.sessionId, session.displayId);
    updateSelection(fullRect);
    clearHoverSnap();
    syncSnapGuides(null);
    setSnappedWindow(null);
    setDowngradedFromWindow(null);
    setRecordingTargetKind("fullscreen");
    setRecordingError(null);
  }, [clearHoverSnap, session, syncSnapGuides, updateSelection]);

  const handleApplyLastRecordingSelection = useCallback(() => {
    if (!session) return;
    const last = session.lastRecordingSelection ?? recordingStateRef.current?.lastSelection ?? null;
    if (!last) {
      setRecordingError("暂无可复用的上次录屏选区");
      return;
    }
    const bounds: Rect = { x: 0, y: 0, width: session.width, height: session.height };
    setRecordingError(null);
    clearHoverSnap();
    syncSnapGuides(null);
    setDowngradedFromWindow(null);

    if (last.kind === "fullscreen") {
      window.desktop?.overlay.claimActiveDisplay(session.sessionId, session.displayId);
      updateSelection(bounds);
      setSnappedWindow(null);
      setRecordingTargetKind("fullscreen");
      return;
    }

    if (last.kind === "window") {
      const matched = session.windows.find((w) => w.windowId === last.windowId);
      if (matched) {
        const clamped = clampRectToBounds(matched.bounds, bounds);
        const targetWin: WindowSnapTarget = { ...matched, bounds: clamped };
        window.desktop?.overlay.claimActiveDisplay(session.sessionId, session.displayId);
        updateSelection(clamped);
        setSnappedWindow(IS_MAC ? targetWin : null);
        setDowngradedFromWindow(IS_MAC ? null : targetWin);
        setRecordingTargetKind(IS_MAC ? "window" : "region");
        return;
      }
      setRecordingError("上次录制的窗口当前已关闭或不在当前屏幕");
      return;
    }

    const clamped = clampRectToBounds(last.localRect, bounds);
    if (
      clamped.width >= RECORDING_LIMITS.minDimensionPx &&
      clamped.height >= RECORDING_LIMITS.minDimensionPx
    ) {
      window.desktop?.overlay.claimActiveDisplay(session.sessionId, session.displayId);
      updateSelection(clamped);
      setSnappedWindow(null);
      setRecordingTargetKind("region");
    } else {
      setRecordingError("上次选区尺寸超出当前屏幕范围");
    }
  }, [clearHoverSnap, session, syncSnapGuides, updateSelection]);

  const handleBridgeFromScreenshot = useCallback(async () => {
    const desktop = window.desktop;
    const rect = selectionRef.current;
    if (!desktop || !session || !rect || rect.width < 4 || rect.height < 4) return;
    resetInlineAnnotations();
    const res = await desktop.recording.bridgeFromScreenshot({
      sessionId: session.sessionId,
      displayId: session.displayId,
      selection: rect,
      scaleFactor: session.scaleFactor,
      windowTarget: resolveBridgeWindowTarget(
        recordingTargetKindRef.current,
        snappedWindowRef.current,
      ),
    });
    if (!res.ok && res.error) {
      setRecordingError(res.error);
    }
  }, [session]);

  const handleRevertToScreenshot = useCallback(async () => {
    if (revertingToScreenshotRef.current || startingRecordingRef.current) return;
    revertingToScreenshotRef.current = true;
    try {
      stopMicTestIfActive();
      setOpenPopover(null);
      const res = await window.desktop?.recording.revertToScreenshot();
      if (res && !res.ok && !res.cancelled) {
        void window.desktop?.recording.discard(true);
      }
    } finally {
      revertingToScreenshotRef.current = false;
    }
  }, [stopMicTestIfActive]);

  const handleEnterArranging = useCallback(async () => {
    stopMicTestIfActive();
    setOpenPopover(null);
    const pendingTarget = buildCurrentRecordingTarget(selectionRef.current);
    await window.desktop?.recording.enterArranging(pendingTarget, downgradedFromWindow);
  }, [buildCurrentRecordingTarget, downgradedFromWindow, stopMicTestIfActive]);

  const handleCancelMotion = useCallback(async () => {
    stopMicTestIfActive();
    setOpenPopover(null);
    await window.desktop?.recording.discard(true);
  }, [stopMicTestIfActive]);

  const handleBeginRecording = useCallback(async () => {
    const desktop = window.desktop;
    const rect = selectionRef.current;
    if (
      !desktop ||
      !session ||
      !rect ||
      startingRecordingRef.current ||
      revertingToScreenshotRef.current
    ) {
      return;
    }
    if (
      recordingTargetKindRef.current === "region" &&
      (rect.width < RECORDING_LIMITS.minDimensionPx ||
        rect.height < RECORDING_LIMITS.minDimensionPx)
    ) {
      setRecordingError(
        `录制区域至少需 ${RECORDING_LIMITS.minDimensionPx}×${RECORDING_LIMITS.minDimensionPx}px`,
      );
      return;
    }
    const target = buildCurrentRecordingTarget(rect);
    if (!target) return;

    stopMicTestIfActive();
    setOpenPopover(null);
    setRecordingError(null);
    startingRecordingRef.current = true;
    setStartingRecording(true);
    try {
      const prefs = recordingPrefsRef.current;
      const isGif = prefs.format === "gif";
      const result = await desktop.recording.begin({
        sessionId: session.sessionId,
        target,
        format: prefs.format,
        fps: prefs.fps,
        countdownSeconds: prefs.countdownSeconds,
        audio: {
          captureSystemAudio: isGif ? false : prefs.captureSystemAudio,
          captureMicrophone: isGif ? false : prefs.captureMicrophone,
          microphoneDeviceId: prefs.microphoneDeviceId,
        },
      });
      if (!result.ok) {
        if (result.needsPermission) {
          void desktop.guide.open("intro");
        }
        setRecordingError(result.error ?? "无法启动录屏，请检查权限或磁盘可用空间。");
      }
    } finally {
      startingRecordingRef.current = false;
      setStartingRecording(false);
    }
  }, [buildCurrentRecordingTarget, session, stopMicTestIfActive]);

  const beginRecordingFromHoveredWindow = useCallback(
    (targetWin: WindowSnapTarget) => {
      if (!session || startingRecordingRef.current || revertingToScreenshotRef.current) return;
      window.desktop?.overlay.claimActiveDisplay(session.sessionId, session.displayId);
      const allowMotionWindowTarget = IS_MAC;
      const nextSnapped = allowMotionWindowTarget ? targetWin : null;
      const nextKind: "window" | "region" = allowMotionWindowTarget ? "window" : "region";
      updateSelection(targetWin.bounds);
      snappedWindowRef.current = nextSnapped;
      setSnappedWindow(nextSnapped);
      setDowngradedFromWindow(allowMotionWindowTarget ? null : targetWin);
      recordingTargetKindRef.current = nextKind;
      setRecordingTargetKind(nextKind);
      clearHoverSnap();
      syncSnapGuides(null);
      setRecordingError(null);
      void handleBeginRecording();
    },
    [clearHoverSnap, handleBeginRecording, session, syncSnapGuides, updateSelection],
  );

  const applyPointerMove = useCallback(
    (move: PendingPointerMove) => {
      if (!session) return;
      if (session.intent === "motion" && recordingStateRef.current?.phase === "countdown") {
        return;
      }
      const pt: Point = { x: move.x, y: move.y };
      cursorRef.current = pt;
      setCursor(pt);
      updateCursorInside(true);
      if (session.intent !== "motion") {
        updateLoupeAt(pt, session);
      }

      const bounds: Rect = { x: 0, y: 0, width: session.width, height: session.height };
      const drag = dragRef.current;

      if (drag.kind === "select") {
        const dist = Math.hypot(pt.x - drag.start.x, pt.y - drag.start.y);
        if (!drag.moved && dist < DRAG_THRESHOLD_PX) {
          return;
        }
        if (!drag.moved) {
          dragRef.current = { ...drag, moved: true };
          clearHoverSnap();
          setSnappedWindow(null);
          setDowngradedFromWindow(null);
          setRecordingTargetKind("region");
          setIsDragging(true);
        }
        const raw = clampRectToBounds(normalizeRect(drag.start, pt), bounds);
        if (
          snapModeRef.current === "window" &&
          !move.altKey &&
          !altKeyRef.current &&
          session.windows.length > 0
        ) {
          const snapped = snapSelectionEdgesToWindows(
            raw,
            session.windows,
            bounds,
            DEFAULT_EDGE_SNAP_THRESHOLD_PX,
            {
              activeEdges: {
                left: pt.x < drag.start.x,
                right: pt.x >= drag.start.x,
                top: pt.y < drag.start.y,
                bottom: pt.y >= drag.start.y,
              },
              minWidth: 1,
              minHeight: 1,
            },
          );
          updateSelection(snapped.rect);
          syncSnapGuides(
            snapped.verticalGuides.length > 0 || snapped.horizontalGuides.length > 0
              ? { vertical: snapped.verticalGuides, horizontal: snapped.horizontalGuides }
              : null,
          );
        } else {
          updateSelection(raw);
          syncSnapGuides(null);
        }
        return;
      }

      if (drag.kind === "move") {
        const dx = pt.x - drag.originCursor.x;
        const dy = pt.y - drag.originCursor.y;
        if (!drag.moved && Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX) {
          dragRef.current = { ...drag, moved: true };
          if (
            session.intent === "motion" &&
            recordingTargetKindRef.current === "window" &&
            snappedWindowRef.current
          ) {
            downgradeWindowToRegion(snappedWindowRef.current);
          } else if (
            session.intent === "motion" &&
            recordingTargetKindRef.current === "fullscreen"
          ) {
            setRecordingTargetKind("region");
          }
        }
        syncSnapGuides(null);
        updateSelection(nudgeRect(drag.originRect, dx, dy, bounds));
        return;
      }

      if (drag.kind === "resize") {
        const dx = pt.x - drag.originCursor.x;
        const dy = pt.y - drag.originCursor.y;
        const minDim = session.intent === "motion" ? RECORDING_LIMITS.minDimensionPx : 8;
        const raw = resizeRectByHandle(drag.originRect, drag.handle, dx, dy, bounds, minDim);
        if (
          snapModeRef.current === "window" &&
          !move.altKey &&
          !altKeyRef.current &&
          session.windows.length > 0
        ) {
          const snapped = snapSelectionEdgesToWindows(
            raw,
            session.windows,
            bounds,
            DEFAULT_EDGE_SNAP_THRESHOLD_PX,
            {
              activeEdges: {
                left: drag.handle.includes("w"),
                right: drag.handle.includes("e"),
                top: drag.handle.includes("n"),
                bottom: drag.handle.includes("s"),
              },
              minWidth: minDim,
              minHeight: minDim,
            },
          );
          updateSelection(snapped.rect);
          syncSnapGuides(
            snapped.verticalGuides.length > 0 || snapped.horizontalGuides.length > 0
              ? { vertical: snapped.verticalGuides, horizontal: snapped.horizontalGuides }
              : null,
          );
        } else {
          updateSelection(raw);
          syncSnapGuides(null);
        }
        return;
      }

      syncSnapGuides(null);

      // Idle hover: update window snap highlight when no selection exists
      if (!selectionRef.current && snapModeRef.current === "window" && session.windows.length > 0) {
        refreshHoverSnapAt(session.windows, pt, bounds);
      } else if (hoverSnapRef.current.target !== null) {
        clearHoverSnap();
      }
    },
    [
      clearHoverSnap,
      downgradeWindowToRegion,
      refreshHoverSnapAt,
      session,
      syncSnapGuides,
      updateCursorInside,
      updateLoupeAt,
      updateSelection,
    ],
  );

  const toggleSnapMode = useCallback(() => {
    if (!session) return;
    const bounds: Rect = { x: 0, y: 0, width: session.width, height: session.height };
    const next = snapModeRef.current === "window" ? "free" : "window";
    snapModeRef.current = next;
    setSnapMode(next);
    if (next === "free") {
      clearHoverSnap();
      syncSnapGuides(null);
      if (dragRef.current.kind === "select") {
        dragRef.current = {
          ...dragRef.current,
          snapCandidate: null,
          snapLayerKind: "window",
          instantCommit: false,
        };
      }
    } else if (
      session.windows.length > 0 &&
      !selectionRef.current &&
      dragRef.current.kind === "none"
    ) {
      if (cursorInsideRef.current) {
        refreshHoverSnapAt(session.windows, cursorRef.current, bounds, true);
      } else {
        clearHoverSnap();
      }
    }
    if (dragRef.current.kind === "select" || dragRef.current.kind === "resize") {
      const pt = pendingMoveRef.current ?? cursorRef.current;
      applyPointerMove({
        x: pt.x,
        y: pt.y,
        altKey: altKeyRef.current,
      });
    }
  }, [applyPointerMove, clearHoverSnap, refreshHoverSnapAt, session, syncSnapGuides]);

  // Global keyboard shortcuts inside active Overlay
  useEffect(() => {
    if (!session) return;

    const bounds: Rect = { x: 0, y: 0, width: session.width, height: session.height };
    const motionMode = session.intent === "motion";
    const defaultAction: CaptureCommitAction = session.initialAction === "ocr" ? "ocr" : "copy";

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Alt") {
        if (!altKeyRef.current) {
          altKeyRef.current = true;
          if (pendingMoveRef.current) {
            pendingMoveRef.current = { ...pendingMoveRef.current, altKey: true };
          }
          if (dragRef.current.kind === "select" || dragRef.current.kind === "resize") {
            const pt = pendingMoveRef.current ?? cursorRef.current;
            applyPointerMove({
              x: pt.x,
              y: pt.y,
              altKey: true,
            });
          }
        }
        return;
      }

      if (event.defaultPrevented) return;

      if (motionMode) {
        const phase = recordingStateRef.current?.phase;
        if (phase === "countdown") {
          if (event.key === "Escape") {
            event.preventDefault();
            void handleCancelMotion();
          }
          return;
        }

        if (event.key === "Escape") {
          event.preventDefault();
          if (openPopoverRef.current !== null) {
            handleOpenPopoverChange(null);
            return;
          }
          if (session.bridgedFromFrozenStill) {
            void handleRevertToScreenshot();
            return;
          }
          if (selectionRef.current || dragRef.current.kind !== "none") {
            cancelActiveDrag();
            updateSelection(null);
            setSnappedWindow(null);
            setDowngradedFromWindow(null);
            setRecordingTargetKind("region");
            setRecordingError(null);
            if (
              snapModeRef.current === "window" &&
              session.windows.length > 0 &&
              cursorInsideRef.current
            ) {
              refreshHoverSnapAt(session.windows, cursorRef.current, bounds, true);
            } else {
              clearHoverSnap();
            }
            return;
          }
          void handleCancelMotion();
          return;
        }

        if (event.key === "Tab") {
          event.preventDefault();
          toggleSnapMode();
          return;
        }

        if (!event.metaKey && !event.ctrlKey && !event.altKey) {
          if (!event.shiftKey && !selectionRef.current && dragRef.current.kind === "none") {
            const isPrevLayer = event.key === "[" || event.code === "BracketLeft";
            const isNextLayer = event.key === "]" || event.code === "BracketRight";
            if (isPrevLayer || isNextLayer) {
              if (cycleHoverDepth(isNextLayer ? 1 : -1, cursorRef.current)) {
                event.preventDefault();
                wheelDepthStateRef.current = INITIAL_WHEEL_DEPTH_STATE;
              }
              return;
            }
          }

          const lower = event.key.toLowerCase();
          if (lower === "f") {
            event.preventDefault();
            handleSelectFullscreenRecording();
            return;
          }
          if (lower === "l") {
            event.preventDefault();
            handleApplyLastRecordingSelection();
            return;
          }
          if (lower === "g") {
            event.preventDefault();
            const nextFormat = recordingPrefsRef.current.format === "mp4" ? "gif" : "mp4";
            updateRecordingPrefs({ format: nextFormat });
            return;
          }
          if (lower === "a") {
            if (recordingPrefsRef.current.format === "gif") return;
            event.preventDefault();
            updateRecordingPrefs({
              captureSystemAudio: !recordingPrefsRef.current.captureSystemAudio,
            });
            return;
          }
          if (lower === "m") {
            if (recordingPrefsRef.current.format === "gif") return;
            event.preventDefault();
            updateRecordingPrefs({
              captureMicrophone: !recordingPrefsRef.current.captureMicrophone,
            });
            return;
          }
        }

        const currentSelection = selectionRef.current;
        if (!currentSelection || currentSelection.width < 4 || currentSelection.height < 4) {
          if (
            event.key === "Enter" &&
            !event.repeat &&
            dragRef.current.kind === "none" &&
            openPopoverRef.current === null &&
            snapModeRef.current === "window" &&
            hoverSnapRef.current.target
          ) {
            event.preventDefault();
            beginRecordingFromHoveredWindow(hoverSnapRef.current.target);
          }
          return;
        }

        const step = event.shiftKey ? 10 : 1;
        if (
          event.key === "ArrowUp" ||
          event.key === "ArrowDown" ||
          event.key === "ArrowLeft" ||
          event.key === "ArrowRight"
        ) {
          event.preventDefault();
          if (recordingTargetKindRef.current === "window" && snappedWindowRef.current) {
            downgradeWindowToRegion(snappedWindowRef.current);
          } else if (recordingTargetKindRef.current === "fullscreen") {
            setRecordingTargetKind("region");
          }
          const dx = event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0;
          const dy = event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0;
          updateSelection(nudgeRect(currentSelection, dx, dy, bounds));
          return;
        }

        if (event.key === "Enter" && !event.repeat) {
          event.preventDefault();
          void handleBeginRecording();
        }
        return;
      }

      // Pure screenshot mode (0 regression, strictly no bare V/G keys)
      if (isEditingAnnotTextRef.current) {
        return;
      }

      if (event.key === "Shift" && !event.metaKey && !event.ctrlKey && !event.altKey) {
        if (!event.repeat) {
          shiftBareTapRef.current = true;
        }
        return;
      }
      shiftBareTapRef.current = false;

      if (event.key === "Escape") {
        event.preventDefault();
        if (activeAnnotToolRef.current !== "none") {
          activeAnnotToolRef.current = "none";
          setActiveAnnotTool("none");
          return;
        }
        void window.desktop?.capture.cancel();
        return;
      }

      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "z") {
        if (annotHistoryRef.current.past.length > 0 || annotHistoryRef.current.future.length > 0) {
          event.preventDefault();
          if (event.shiftKey) {
            handleRedoInlineAnnotation();
          } else {
            handleUndoInlineAnnotation();
          }
          return;
        }
      }

      if (event.key === "Tab") {
        event.preventDefault();
        toggleSnapMode();
        return;
      }

      if (event.key.toLowerCase() === "r" && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        setShowRuler((prev) => !prev);
        return;
      }

      if (
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        dragRef.current.kind === "none"
      ) {
        if (event.key === "," || event.code === "Comma") {
          event.preventDefault();
          void stepHistoryReplay(1);
          return;
        }
        if (event.key === "." || event.code === "Period") {
          event.preventDefault();
          void stepHistoryReplay(-1);
          return;
        }
      }

      if (event.key.toLowerCase() === "c" && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        const formattedColor = formatColorValue(sampledRgbRef.current, colorFormatRef.current);
        void window.desktop?.clipboard.writeText(formattedColor);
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

      if (
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        !selectionRef.current &&
        dragRef.current.kind === "none"
      ) {
        const isPrevLayer = event.key === "[" || event.code === "BracketLeft";
        const isNextLayer = event.key === "]" || event.code === "BracketRight";
        if (isPrevLayer || isNextLayer) {
          if (cycleHoverDepth(isNextLayer ? 1 : -1, cursorRef.current)) {
            event.preventDefault();
            wheelDepthStateRef.current = INITIAL_WHEEL_DEPTH_STATE;
          }
          return;
        }
      }

      const currentSelection = selectionRef.current;
      const hasValidStillSelection = Boolean(
        dragRef.current.kind === "none" &&
        currentSelection &&
        currentSelection.width >= 4 &&
        currentSelection.height >= 4,
      );
      const activeHoveredWindow =
        !hasValidStillSelection &&
        dragRef.current.kind === "none" &&
        snapModeRef.current === "window"
          ? hoverSnapRef.current.target
          : null;

      if (
        hasValidStillSelection &&
        session.initialAction !== "ocr" &&
        session.initialAction !== "scroll" &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        !event.repeat
      ) {
        const matchedTool = OVERLAY_ANNOT_TOOLS.find((tool) => tool.keycap === event.key);
        if (matchedTool) {
          event.preventDefault();
          handleToggleAnnotTool(matchedTool.id);
          return;
        }
      }

      if (hasValidStillSelection && currentSelection) {
        if (
          event.key === "ArrowUp" ||
          event.key === "ArrowDown" ||
          event.key === "ArrowLeft" ||
          event.key === "ArrowRight"
        ) {
          event.preventDefault();
          if (event.altKey && !event.metaKey && !event.ctrlKey) {
            updateSelection(
              adjustSelectionEdgeByKey(
                currentSelection,
                event.key as ArrowKeyName,
                event.shiftKey,
                bounds,
                1,
                8,
              ),
            );
            return;
          }
          const step = event.shiftKey ? 10 : 1;
          const dx = event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0;
          const dy = event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0;
          updateSelection(nudgeRect(currentSelection, dx, dy, bounds));
          return;
        }
      }

      if (!hasValidStillSelection && !activeHoveredWindow) return;

      const triggerStillCommit = (action: CaptureCommitAction) => {
        if (hasValidStillSelection) {
          void commitSelection(action);
          return;
        }
        if (activeHoveredWindow) {
          window.desktop?.overlay.claimActiveDisplay(session.sessionId, session.displayId);
          void commitSelection(action, activeHoveredWindow.bounds, activeHoveredWindow);
        }
      };

      const triggerScrollCapture = () => {
        if (hasValidStillSelection) {
          void handleStartScrollCapture();
          return;
        }
        if (activeHoveredWindow) {
          window.desktop?.overlay.claimActiveDisplay(session.sessionId, session.displayId);
          void handleStartScrollCapture(activeHoveredWindow.bounds, activeHoveredWindow);
        }
      };

      if (event.key === "Enter" && !event.repeat) {
        event.preventDefault();
        if (session.initialAction === "scroll") {
          triggerScrollCapture();
        } else {
          triggerStillCommit(defaultAction);
        }
        return;
      }
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.repeat &&
        event.key.toLowerCase() === "s"
      ) {
        event.preventDefault();
        triggerStillCommit("save");
        return;
      }
      if (!event.metaKey && !event.ctrlKey && !event.altKey && !event.repeat) {
        const lower = event.key.toLowerCase();
        if (lower === "e") {
          event.preventDefault();
          triggerStillCommit("studio");
          return;
        }
        if (lower === "p") {
          event.preventDefault();
          triggerStillCommit("pin");
          return;
        }
        if (lower === "o") {
          event.preventDefault();
          triggerStillCommit("ocr");
          return;
        }
        if (lower === "l") {
          event.preventDefault();
          triggerScrollCapture();
        }
      }
    };

    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === "Shift" && shiftBareTapRef.current) {
        shiftBareTapRef.current = false;
        if (sessionRef.current && sessionRef.current.intent !== "motion") {
          const next = nextColorFormat(colorFormatRef.current);
          colorFormatRef.current = next;
          setColorFormat(next);
        }
        return;
      }
      if (event.key !== "Alt") return;
      if (altKeyRef.current) {
        altKeyRef.current = false;
        if (pendingMoveRef.current) {
          pendingMoveRef.current = { ...pendingMoveRef.current, altKey: false };
        }
        if (dragRef.current.kind === "select" || dragRef.current.kind === "resize") {
          const pt = pendingMoveRef.current ?? cursorRef.current;
          applyPointerMove({
            x: pt.x,
            y: pt.y,
            altKey: false,
          });
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [
    applyPointerMove,
    beginRecordingFromHoveredWindow,
    cancelActiveDrag,
    clearHoverSnap,
    commitSelection,
    cycleHoverDepth,
    downgradeWindowToRegion,
    handleApplyLastRecordingSelection,
    handleBeginRecording,
    handleCancelMotion,
    handleOpenPopoverChange,
    handleRedoInlineAnnotation,
    handleRevertToScreenshot,
    handleSelectFullscreenRecording,
    handleStartScrollCapture,
    handleToggleAnnotTool,
    handleUndoInlineAnnotation,
    refreshHoverSnapAt,
    session,
    stepHistoryReplay,
    toggleSnapMode,
    updateRecordingPrefs,
    updateSelection,
  ]);

  // Mouse wheel z-order window stack drill-down (non-passive so scrolling stays cleanly inside overlay)
  useEffect(() => {
    if (!session) return;
    const stage = stageRef.current;
    if (!stage) return;

    const onWheel = (event: WheelEvent) => {
      if (session.intent === "motion" && recordingStateRef.current?.phase === "countdown") {
        return;
      }
      if (
        selectionRef.current ||
        dragRef.current.kind !== "none" ||
        openPopoverRef.current !== null ||
        snapModeRef.current !== "window" ||
        session.windows.length === 0
      ) {
        return;
      }

      const pt: Point = {
        x: clampValue(event.clientX, 0, session.width),
        y: clampValue(event.clientY, 0, session.height),
      };
      const bounds: Rect = { x: 0, y: 0, width: session.width, height: session.height };
      const windowStack = findWindowsAtPoint(session.windows, pt, bounds, {
        minWindowDim: getMinWindowSnapDim(session.intent),
      });
      const cachedElements = getCachedElementsFor(session, windowStack[0], pt);
      const stack = mergeElementsIntoSnapStack(windowStack, cachedElements, bounds);
      if (stack.length <= 1) return;

      cursorRef.current = pt;
      setCursor(pt);
      updateCursorInside(true);

      event.preventDefault();
      const stackKey = getSnapStackKey(stack);
      if (hoverSnapRef.current.stackKey !== stackKey) {
        syncHoverSnap(hoverSnapFromStack(stack, 0, stackKey));
      }

      const { step, nextState } = consumeWheelDepthDelta(
        wheelDepthStateRef.current,
        event.deltaY,
        event.deltaMode,
        performance.now(),
      );
      wheelDepthStateRef.current = nextState;
      if (step !== 0) {
        cycleHoverDepth(step, pt, true);
      }
    };

    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      stage.removeEventListener("wheel", onWheel);
    };
  }, [cycleHoverDepth, getCachedElementsFor, session, syncHoverSnap, updateCursorInside]);

  const finishDrag = useCallback(() => {
    if (moveRafRef.current !== null) {
      cancelAnimationFrame(moveRafRef.current);
      moveRafRef.current = null;
    }
    const pending = pendingMoveRef.current;
    pendingMoveRef.current = null;
    if (pending) {
      applyPointerMove({ ...pending, altKey: altKeyRef.current });
    }

    const drag = dragRef.current;
    if (drag.kind === "none") {
      syncSnapGuides(null);
      releaseActivePointerCapture();
      return;
    }
    dragRef.current = { kind: "none" };
    setIsDragging(false);
    syncSnapGuides(null);
    releaseActivePointerCapture();

    if (drag.kind === "select") {
      const minValid = session?.intent === "motion" ? RECORDING_LIMITS.minDimensionPx : 4;
      if (
        !drag.moved &&
        drag.snapCandidate &&
        snapModeRef.current === "window" &&
        drag.snapCandidate.bounds.width >= minValid &&
        drag.snapCandidate.bounds.height >= minValid
      ) {
        const candidate = drag.snapCandidate;
        if (session) {
          window.desktop?.overlay.claimActiveDisplay(session.sessionId, session.displayId);
        }
        if (session?.intent !== "motion" && session?.initialAction === "scroll") {
          updateSelection(candidate.bounds);
          snappedWindowRef.current = candidate;
          setSnappedWindow(candidate);
          setDowngradedFromWindow(null);
          recordingTargetKindRef.current = "region";
          setRecordingTargetKind("region");
          clearHoverSnap();
          lastSnapClickRef.current = { windowId: candidate.windowId, at: Date.now() };
          if (!drag.modifierPressed) {
            void handleStartScrollCapture(candidate.bounds, candidate);
          }
          return;
        }
        if (session?.intent !== "motion" && session?.initialAction === "ocr") {
          const ocrTargetKind = resolveSnapClickRecordingKind(
            drag.snapLayerKind,
            session?.intent,
            IS_MAC,
          );
          updateSelection(candidate.bounds);
          snappedWindowRef.current = candidate;
          setSnappedWindow(candidate);
          setDowngradedFromWindow(null);
          recordingTargetKindRef.current = ocrTargetKind;
          setRecordingTargetKind(ocrTargetKind);
          clearHoverSnap();
          lastSnapClickRef.current = { windowId: candidate.windowId, at: Date.now() };
          if (!drag.modifierPressed) {
            void commitSelection("ocr", candidate.bounds, candidate);
          }
          return;
        }
        if (session?.intent !== "motion" && drag.instantCommit) {
          clearHoverSnap();
          void commitSelection("copy", candidate.bounds, candidate);
          return;
        }
        updateSelection(candidate.bounds);
        const isElementSnap = drag.snapLayerKind === "element";
        const nextKind = resolveSnapClickRecordingKind(drag.snapLayerKind, session?.intent, IS_MAC);
        const nextSnapped =
          session?.intent !== "motion" || nextKind === "window" ? candidate : null;
        snappedWindowRef.current = nextSnapped;
        setSnappedWindow(nextSnapped);
        setDowngradedFromWindow(
          !isElementSnap && session?.intent === "motion" && !IS_MAC ? candidate : null,
        );
        recordingTargetKindRef.current = nextKind;
        setRecordingTargetKind(nextKind);
        clearHoverSnap();
        lastSnapClickRef.current = { windowId: candidate.windowId, at: Date.now() };
        return;
      }

      const current = selectionRef.current;
      if (current && current.width >= minValid && current.height >= minValid) {
        if (session?.intent !== "motion" && session?.initialAction === "ocr") {
          void commitSelection("ocr", current, null);
        } else if (session?.intent !== "motion" && session?.initialAction === "scroll") {
          void handleStartScrollCapture(current, null);
        }
      } else {
        updateSelection(null);
        setSnappedWindow(null);
        setDowngradedFromWindow(null);
        setRecordingTargetKind("region");
        if (
          session &&
          snapModeRef.current === "window" &&
          session.windows.length > 0 &&
          cursorInsideRef.current
        ) {
          const bounds: Rect = { x: 0, y: 0, width: session.width, height: session.height };
          refreshHoverSnapAt(session.windows, cursorRef.current, bounds, true);
        }
      }
      return;
    }

    if (session?.intent !== "motion" && drag.kind === "move" && !drag.moved) {
      if (snappedWindow && lastSnapClickRef.current) {
        const elapsed = Date.now() - lastSnapClickRef.current.at;
        if (
          lastSnapClickRef.current.windowId === snappedWindow.windowId &&
          elapsed <= DOUBLE_CLICK_MS
        ) {
          lastSnapClickRef.current = null;
          lastFreeSelectionClickRef.current = null;
          if (session?.initialAction === "scroll") {
            void handleStartScrollCapture(drag.originRect, snappedWindow);
          } else {
            const action: CaptureCommitAction = session?.initialAction === "ocr" ? "ocr" : "copy";
            void commitSelection(action, drag.originRect, snappedWindow);
          }
          return;
        }
      }

      const now = Date.now();
      if (
        lastFreeSelectionClickRef.current &&
        now - lastFreeSelectionClickRef.current.at <= DOUBLE_CLICK_MS
      ) {
        lastFreeSelectionClickRef.current = null;
        if (session?.initialAction === "scroll") {
          void handleStartScrollCapture(drag.originRect, snappedWindow ?? null);
        } else {
          const action: CaptureCommitAction = session?.initialAction === "ocr" ? "ocr" : "copy";
          void commitSelection(action, drag.originRect, snappedWindow ?? null);
        }
        return;
      }
      lastFreeSelectionClickRef.current = { at: now };
    } else if (drag.kind === "move" && drag.moved) {
      lastFreeSelectionClickRef.current = null;
    }
  }, [
    applyPointerMove,
    clearHoverSnap,
    commitSelection,
    handleStartScrollCapture,
    refreshHoverSnapAt,
    releaseActivePointerCapture,
    session,
    snappedWindow,
    syncSnapGuides,
    updateSelection,
  ]);

  useEffect(() => {
    if (!session) return;
    const onWindowPointerUp = () => finishDrag();
    const onWindowBlur = () => {
      altKeyRef.current = false;
      if (pendingMoveRef.current) {
        pendingMoveRef.current = { ...pendingMoveRef.current, altKey: false };
      }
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
    shiftBareTapRef.current = false;
    const motionMode = session.intent === "motion";
    if (motionMode && recordingStateRef.current?.phase === "countdown") return;

    if (openPopoverRef.current !== null) {
      handleOpenPopoverChange(null);
      return;
    }

    if (event.button === 2) {
      event.preventDefault();
      const pt: Point = { x: event.clientX, y: event.clientY };
      cursorRef.current = pt;
      setCursor(pt);
      updateCursorInside(true);
      if (!motionMode && activeAnnotToolRef.current !== "none") {
        activeAnnotToolRef.current = "none";
        setActiveAnnotTool("none");
        return;
      }
      if (selectionRef.current || dragRef.current.kind !== "none") {
        cancelActiveDrag();
        resetInlineAnnotations();
        updateSelection(null);
        setSnappedWindow(null);
        setDowngradedFromWindow(null);
        setRecordingTargetKind("region");
        setRecordingError(null);
        lastSnapClickRef.current = null;
        if (snapModeRef.current === "window" && session.windows.length > 0) {
          const bounds: Rect = { x: 0, y: 0, width: session.width, height: session.height };
          refreshHoverSnapAt(session.windows, pt, bounds, true);
        }
      } else if (motionMode) {
        if (session.bridgedFromFrozenStill) {
          void handleRevertToScreenshot();
        } else {
          void handleCancelMotion();
        }
      } else {
        void window.desktop?.capture.cancel();
      }
      return;
    }
    if (event.button !== 0) return;

    capturePointerOnStage(event.pointerId);
    window.desktop?.overlay.claimActiveDisplay(session.sessionId, session.displayId);
    const pt: Point = { x: event.clientX, y: event.clientY };
    altKeyRef.current = event.altKey;
    cursorRef.current = pt;
    setCursor(pt);
    updateCursorInside(true);
    if (!motionMode) {
      updateLoupeAt(pt, session);
    }

    const bounds: Rect = { x: 0, y: 0, width: session.width, height: session.height };
    let snapCandidate: WindowSnapTarget | null = null;
    let snapLayerKind: SnapLayerKind = "window";
    if (!selectionRef.current && snapModeRef.current === "window" && session.windows.length > 0) {
      const minDim = getMinWindowSnapDim(session.intent);
      const windowStack = findWindowsAtPoint(session.windows, pt, bounds, {
        minWindowDim: minDim,
      });
      const cachedElements = getCachedElementsFor(session, windowStack[0], pt);
      const resolved = buildHoverSnapAt(
        session.windows,
        pt,
        bounds,
        hoverSnapRef.current,
        minDim,
        cachedElements,
      );
      syncHoverSnap(resolved);
      snapCandidate = resolved.target;
      snapLayerKind = resolved.layerKind;
    }

    const modifierPressed = IS_MAC ? event.metaKey : event.ctrlKey;
    const instantCommit = shouldInstantCommitWindowClick(
      session.windowSnapClickBehavior,
      modifierPressed,
      motionMode,
    );
    setRecordingError(null);
    dragRef.current = {
      kind: "select",
      start: pt,
      moved: false,
      snapCandidate,
      snapLayerKind,
      instantCommit,
      modifierPressed,
    };
    if (!snapCandidate) {
      resetInlineAnnotations();
      syncSnapGuides(null);
      setSnappedWindow(null);
      setDowngradedFromWindow(null);
      setRecordingTargetKind("region");
      setIsDragging(true);
      updateSelection({ x: Math.round(pt.x), y: Math.round(pt.y), width: 0, height: 0 });
    }
  }

  function handlePointerDownMove(event: PointerEvent<HTMLDivElement>) {
    const currentSelection = selectionRef.current;
    if (!session || !currentSelection || event.button !== 0) return;
    if (session.intent === "motion" && recordingStateRef.current?.phase === "countdown") return;
    event.stopPropagation();
    if (openPopoverRef.current !== null) {
      handleOpenPopoverChange(null);
    }
    capturePointerOnStage(event.pointerId);
    window.desktop?.overlay.claimActiveDisplay(session.sessionId, session.displayId);
    setRecordingError(null);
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
    if (!session || !currentSelection || event.button !== 0) return;
    if (session.intent === "motion" && recordingStateRef.current?.phase === "countdown") return;
    event.stopPropagation();
    if (openPopoverRef.current !== null) {
      handleOpenPopoverChange(null);
    }
    // Single-window anti-silent-downgrade: dragging any resize handle immediately downgrades to region mode
    if (
      session.intent === "motion" &&
      recordingTargetKindRef.current === "window" &&
      snappedWindowRef.current
    ) {
      downgradeWindowToRegion(snappedWindowRef.current);
    } else if (session.intent === "motion" && recordingTargetKindRef.current === "fullscreen") {
      setRecordingTargetKind("region");
    }
    capturePointerOnStage(event.pointerId);
    window.desktop?.overlay.claimActiveDisplay(session.sessionId, session.displayId);
    setRecordingError(null);
    altKeyRef.current = event.altKey;
    const pt: Point = { x: event.clientX, y: event.clientY };
    dragRef.current = { kind: "resize", handle, originCursor: pt, originRect: currentSelection };
    setIsDragging(true);
  }

  function handlePointerMove(event: PointerEvent<HTMLDivElement>) {
    if (!session) return;
    cursorInsideRef.current = true;
    altKeyRef.current = event.altKey;
    pendingMoveRef.current = { x: event.clientX, y: event.clientY, altKey: event.altKey };
    if (moveRafRef.current !== null) return;
    moveRafRef.current = requestAnimationFrame(() => {
      moveRafRef.current = null;
      const nextPt = pendingMoveRef.current;
      pendingMoveRef.current = null;
      if (nextPt) {
        applyPointerMove({ ...nextPt, altKey: altKeyRef.current });
      }
    });
  }

  function handlePointerUp() {
    finishDrag();
  }

  function handlePointerCancel() {
    if (suppressLostCaptureRef.current) return;
    releaseActivePointerCapture();
    if (moveRafRef.current !== null) {
      cancelAnimationFrame(moveRafRef.current);
      moveRafRef.current = null;
    }
    pendingMoveRef.current = null;
    syncSnapGuides(null);
    if (dragRef.current.kind !== "none") {
      dragRef.current = { kind: "none" };
      setIsDragging(false);
      const current = selectionRef.current;
      const minValid =
        sessionRef.current?.intent === "motion" ? RECORDING_LIMITS.minDimensionPx : 4;
      if (current && (current.width < minValid || current.height < minValid)) {
        updateSelection(null);
        setSnappedWindow(null);
        setDowngradedFromWindow(null);
        setRecordingTargetKind("region");
      }
    }
  }

  function handlePointerLeave() {
    if (dragRef.current.kind === "none") {
      updateCursorInside(false);
      clearHoverSnap();
    }
  }

  const viewport: Size = session
    ? { width: session.width, height: session.height }
    : { width: 1280, height: 800 };
  const safeTopInset = session?.safeTopInset ?? 0;
  const topBarOffsetPx = Math.max(12, safeTopInset + 10);
  const isMotionIntent = session?.intent === "motion";
  const isCountdown = Boolean(isMotionIntent && recordingState?.phase === "countdown");
  const isOcrMode = !isMotionIntent && session?.initialAction === "ocr";
  const isScrollMode = !isMotionIntent && session?.initialAction === "scroll";
  const defaultCommitAction: CaptureCommitAction = isOcrMode ? "ocr" : "copy";
  const minSelectionDim = isMotionIntent ? RECORDING_LIMITS.minDimensionPx : 4;
  const hasValidSelection = Boolean(
    selection && selection.width >= minSelectionDim && selection.height >= minSelectionDim,
  );
  const activeSnapPreview =
    !isCountdown && !hasValidSelection && !isDragging && cursorInside && snapMode === "window"
      ? hoverSnap.target
      : null;
  const activeSnapElement =
    activeSnapPreview && hoverSnap.layerKind === "element" ? hoverSnap.element : null;
  const activeSnapLayerIndex = activeSnapPreview ? hoverSnap.index : 0;
  const activeSnapLayerTotal = activeSnapPreview ? hoverSnap.total : 0;
  const activeSnapLabel = activeSnapPreview
    ? activeSnapElement
      ? formatElementSnapLabel(activeSnapPreview.appName, activeSnapElement)
      : activeSnapLayerTotal > 1 &&
          activeSnapPreview.appName &&
          activeSnapPreview.title &&
          activeSnapPreview.title !== activeSnapPreview.appName
        ? `${activeSnapPreview.appName} · ${activeSnapPreview.title}`
        : activeSnapPreview.appName || activeSnapPreview.title || "窗口"
    : "";
  const showSnapBadgeHint = Boolean(
    activeSnapPreview &&
    (activeSnapPreview.bounds.width >= 260 ||
      (activeSnapElement !== null && activeSnapLayerTotal > 1)),
  );
  const snapBadgeHint =
    activeSnapElement && activeSnapPreview && activeSnapPreview.bounds.width < 260
      ? "滚轮切层"
      : formatWindowSnapBadgeHint({
          isMotionMode: Boolean(isMotionIntent),
          initialAction: session?.initialAction,
          clickBehavior: session?.windowSnapClickBehavior,
          layerCount: activeSnapLayerTotal,
        });
  const estimatedBadgeWidth =
    activeSnapLayerTotal > 1 ? (showSnapBadgeHint ? 410 : 250) : showSnapBadgeHint ? 320 : 220;
  const lastStillSelectionRect =
    session && !isMotionIntent
      ? resolveLastStillSelectionRect(session.lastStillSelection, session.displayId, {
          x: 0,
          y: 0,
          width: session.width,
          height: session.height,
        })
      : null;

  const displayArea = Math.max(1, viewport.width * viewport.height);
  const previewCoversAlmostScreen = Boolean(
    activeSnapPreview &&
    (activeSnapPreview.bounds.width * activeSnapPreview.bounds.height) / displayArea > 0.8,
  );

  const isCountdownTargetDisplay = Boolean(
    isCountdown &&
    session &&
    (recordingState?.target?.displayId === undefined ||
      recordingState.target.displayId === session.displayId),
  );

  const countdownCutout: Rect | null = isCountdownTargetDisplay
    ? (selection ??
      (() => {
        const target = recordingState?.target;
        if (target?.kind === "region") {
          return target.localRect;
        }
        if (target?.kind === "window" && target.bounds) {
          const originX = session?.displayOrigin?.x ?? 0;
          const originY = session?.displayOrigin?.y ?? 0;
          const localRect: Rect = {
            x: Math.round(target.bounds.x - originX),
            y: Math.round(target.bounds.y - originY),
            width: Math.round(target.bounds.width),
            height: Math.round(target.bounds.height),
          };
          return clampRectToBounds(localRect, {
            x: 0,
            y: 0,
            width: viewport.width,
            height: viewport.height,
          });
        }
        return {
          x: 0,
          y: 0,
          width: viewport.width,
          height: viewport.height,
        };
      })())
    : null;

  const scrimCutout: Rect | null = countdownCutout
    ? countdownCutout
    : hasValidSelection && selection
      ? selection
      : activeSnapPreview
        ? activeSnapPreview.bounds
        : null;

  const showInlineAnnotBar = Boolean(!isMotionIntent && !isOcrMode && !isScrollMode);
  const stillDockSize = isOcrMode
    ? OCR_DOCK_SIZE
    : showInlineAnnotBar
      ? DOCK_WITH_ANNOT_SIZE
      : DOCK_SIZE;
  const nextInlineStepNumber = (() => {
    let maxStep = 0;
    for (const id of annotHistory.present.nodeOrder) {
      const node = annotHistory.present.nodes[id];
      if (node?.type === "step" && node.stepNumber > maxStep) {
        maxStep = node.stepNumber;
      }
    }
    return maxStep + 1;
  })();

  const stillDockPos =
    !isMotionIntent && hasValidSelection && selection
      ? placeFloatingHud(selection, viewport, stillDockSize, 12, 8)
      : null;

  const motionDockPos =
    isMotionIntent && !isCountdown && hasValidSelection && selection
      ? placeExternalHud(selection, preRecordDockSize, viewport, {
          margin: 12,
          gap: 10,
          fullscreenThreshold: RECORDING_LIMITS.fullscreenAreaThreshold,
          allowFullscreenBottomCenter: true,
          bottomCenterInset: 24,
        })
      : null;

  const pillSize = snappedWindow ? PILL_WITH_APP_SIZE : PILL_SIZE;
  const rawPillPos =
    !isCountdown && hasValidSelection && selection
      ? placeDimensionPill(selection, viewport, pillSize, 8)
      : null;

  const activeDockRect: Rect | null =
    !isMotionIntent && stillDockPos
      ? {
          x: stillDockPos.x,
          y: stillDockPos.y,
          width: stillDockSize.width,
          height: stillDockSize.height,
        }
      : isMotionIntent && motionDockPos
        ? {
            x: motionDockPos.x,
            y: motionDockPos.y,
            width: preRecordDockSize.width,
            height: preRecordDockSize.height,
          }
        : null;

  const pillPos =
    rawPillPos &&
    selection &&
    activeDockRect &&
    rawPillPos.x < activeDockRect.x + activeDockRect.width &&
    rawPillPos.x + pillSize.width > activeDockRect.x &&
    rawPillPos.y < activeDockRect.y + activeDockRect.height &&
    rawPillPos.y + pillSize.height > activeDockRect.y
      ? {
          x: Math.round(
            clampValue(selection.x + 8, 8, Math.max(8, viewport.width - pillSize.width - 8)),
          ),
          y: Math.round(
            clampValue(selection.y + 8, 8, Math.max(8, viewport.height - pillSize.height - 8)),
          ),
        }
      : rawPillPos;

  const windowBadgePos = activeSnapPreview
    ? placeWindowBadge(activeSnapPreview.bounds, viewport, safeTopInset, estimatedBadgeWidth)
    : null;

  const dockAvoidRect: Rect | undefined = stillDockPos
    ? {
        x: stillDockPos.x,
        y: stillDockPos.y,
        width: stillDockSize.width,
        height: stillDockSize.height,
      }
    : undefined;

  const showCrosshair = Boolean(
    session && !isCountdown && cursorInside && (!hasValidSelection || isDragging),
  );
  const showLoupe = Boolean(!isMotionIntent && showCrosshair);
  const loupePos = placeLoupe(cursor, viewport, LOUPE_BOX_SIZE, 20, 12, dockAvoidRect);

  const rulerSegments =
    session && !isMotionIntent && showRuler
      ? computeRulerGuides(hasValidSelection ? selection : null, cursor, viewport)
      : null;

  const hasLastRecordingSelection = Boolean(
    session?.lastRecordingSelection ?? recordingState?.lastSelection,
  );
  const showCountdownBadge = isCountdownTargetDisplay;
  const countdownCenter: Point = countdownCutout
    ? {
        x: Math.round(
          clampValue(countdownCutout.x + countdownCutout.width / 2, 120, viewport.width - 120),
        ),
        y: Math.round(
          clampValue(countdownCutout.y + countdownCutout.height / 2, 88, viewport.height - 88),
        ),
      }
    : { x: Math.round(viewport.width / 2), y: Math.round(viewport.height / 2) };

  return (
    <MotionProvider>
      <div
        ref={stageRef}
        className="fixed inset-0 select-none overflow-hidden"
        style={{
          opacity: session ? 1 : 0,
          pointerEvents: session ? "auto" : "none",
          cursor:
            !session || isCountdown
              ? "default"
              : hasValidSelection && !isDragging
                ? "default"
                : "crosshair",
        }}
        onContextMenu={(e) => e.preventDefault()}
        onPointerDown={handlePointerDownStage}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onLostPointerCapture={handlePointerCancel}
        onPointerLeave={handlePointerLeave}
      >
        {/* Frozen Fullscreen Backing Canvas (still screenshot mode only) */}
        <canvas
          ref={backingCanvasRef}
          className={cn(
            "pointer-events-none fixed inset-0 h-full w-full",
            isMotionIntent && "hidden",
          )}
        />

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
                fill={isMotionIntent ? "rgba(0, 0, 0, 0.36)" : "rgba(0, 0, 0, 0.46)"}
                fillRule="evenodd"
                d={
                  scrimCutout
                    ? `M0 0 H${session.width} V${session.height} H0 Z M${scrimCutout.x} ${scrimCutout.y} H${scrimCutout.x + scrimCutout.width} V${scrimCutout.y + scrimCutout.height} H${scrimCutout.x} Z`
                    : `M0 0 H${session.width} V${session.height} H0 Z`
                }
              />
            </svg>

            {/* Dual-contrast 1px Crosshair (visible before selection or while dragging, hidden when cursor ruler replaces it) */}
            {showCrosshair && !(showRuler && !isMotionIntent && !hasValidSelection) ? (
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
                    className="pointer-events-none fixed flex h-6 max-w-[calc(100vw-16px)] items-center gap-1.5 rounded-md px-2 text-xs font-medium whitespace-nowrap"
                  >
                    {activeSnapElement ? (
                      <BoxSelectIcon className="size-3 shrink-0" />
                    ) : (
                      <AppWindowIcon className="size-3 shrink-0" />
                    )}
                    <span className="min-w-0 max-w-[160px] truncate">{activeSnapLabel}</span>
                    <span
                      className="shrink-0 font-mono text-[11px] tabular-nums"
                      style={{ color: "#9a9aa2" }}
                    >
                      {isMotionIntent &&
                      activeSnapPreview.globalBounds &&
                      (activeSnapPreview.globalBounds.width > activeSnapPreview.bounds.width + 2 ||
                        activeSnapPreview.globalBounds.height > activeSnapPreview.bounds.height + 2)
                        ? `跨屏 ${activeSnapPreview.globalBounds.width}×${activeSnapPreview.globalBounds.height}`
                        : `${activeSnapPreview.bounds.width}×${activeSnapPreview.bounds.height}`}
                    </span>
                    {activeSnapLayerTotal > 1 ? (
                      <span
                        className="shrink-0 rounded-sm px-1 py-px font-mono text-[10px] font-medium tabular-nums"
                        style={{
                          backgroundColor: "rgba(255, 255, 255, 0.14)",
                          color: "#fafafa",
                        }}
                      >
                        {activeSnapLayerIndex + 1}/{activeSnapLayerTotal}
                      </span>
                    ) : null}
                    {showSnapBadgeHint ? (
                      <span
                        className="shrink-0 text-[11px] font-normal"
                        style={{ color: "#c4c4cc" }}
                      >
                        {snapBadgeHint}
                      </span>
                    ) : null}
                  </div>
                ) : null}
              </>
            ) : null}

            {/* Magnetic Window-Edge Snap Guides (1px dual-contrast hairlines while dragging) */}
            {!isCountdown && isDragging && snapGuides ? (
              <svg
                className="pointer-events-none fixed inset-0 z-20 h-full w-full"
                viewBox={`0 0 ${session.width} ${session.height}`}
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                {snapGuides.vertical.map((x) => {
                  const lineX = clampValue(Math.round(x), 0, Math.max(0, session.width - 1)) + 0.5;
                  return (
                    <g key={`snap-v-${x}`}>
                      <line
                        x1={lineX}
                        y1={0}
                        x2={lineX}
                        y2={session.height}
                        stroke="rgba(0, 0, 0, 0.45)"
                        strokeWidth={2}
                      />
                      <line
                        x1={lineX}
                        y1={0}
                        x2={lineX}
                        y2={session.height}
                        stroke="rgba(255, 255, 255, 0.9)"
                        strokeWidth={1}
                      />
                    </g>
                  );
                })}
                {snapGuides.horizontal.map((y) => {
                  const lineY = clampValue(Math.round(y), 0, Math.max(0, session.height - 1)) + 0.5;
                  return (
                    <g key={`snap-h-${y}`}>
                      <line
                        x1={0}
                        y1={lineY}
                        x2={session.width}
                        y2={lineY}
                        stroke="rgba(0, 0, 0, 0.45)"
                        strokeWidth={2}
                      />
                      <line
                        x1={0}
                        y1={lineY}
                        x2={session.width}
                        y2={lineY}
                        stroke="rgba(255, 255, 255, 0.9)"
                        strokeWidth={1}
                      />
                    </g>
                  );
                })}
              </svg>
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

            {/* Top Notch-Safe Control Bar: Still Mode (0 regression) vs Live-Curtain Motion Mode */}
            {!isDragging && !isCountdown ? (
              isMotionIntent ? (
                <div
                  onPointerDown={(e) => e.stopPropagation()}
                  style={{ top: `${topBarOffsetPx}px` }}
                  className="fixed left-1/2 z-30 flex max-w-[calc(100vw-24px)] -translate-x-1/2 flex-col items-center gap-1.5"
                >
                  <div className="flex h-8 max-w-full items-center gap-1.5 overflow-hidden rounded-lg bg-popover px-2 text-[11px] text-popover-foreground whitespace-nowrap shadow-[var(--shadow-overlay)]">
                    <span className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-muted px-1.5 py-0.5 font-medium text-foreground">
                      <span className="size-1.5 shrink-0 rounded-full bg-destructive" />
                      <span>录屏</span>
                      <span className="text-muted-foreground">·</span>
                      <span className="font-mono uppercase">{recordingPrefs.format}</span>
                    </span>

                    <button
                      type="button"
                      onClick={() => void handleEnterArranging()}
                      title="临时收起遮罩以整理桌面窗口"
                      className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-border bg-card px-2 font-medium text-foreground shadow-[var(--shadow-btn-secondary)] transition-colors hover:bg-muted"
                    >
                      <PanelsTopLeftIcon className="size-3 shrink-0" />
                      <span>整理底窗</span>
                    </button>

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
                    ) : null}

                    <button
                      type="button"
                      onClick={handleSelectFullscreenRecording}
                      className={cn(
                        "inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 transition-colors hover:bg-muted",
                        recordingTargetKind === "fullscreen"
                          ? "font-medium text-foreground"
                          : "text-muted-foreground",
                      )}
                    >
                      <Maximize2Icon className="size-3 shrink-0" />
                      <span>全屏</span>
                      <Kbd>F</Kbd>
                    </button>

                    <Separator orientation="vertical" className="h-3.5 shrink-0" />

                    <button
                      type="button"
                      disabled={!hasLastRecordingSelection}
                      onClick={handleApplyLastRecordingSelection}
                      className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-45"
                    >
                      <HistoryIcon className="size-3 shrink-0" />
                      <span>上次</span>
                      <Kbd>L</Kbd>
                    </button>

                    <Separator orientation="vertical" className="h-3.5 shrink-0" />

                    {session.bridgedFromFrozenStill ? (
                      <button
                        type="button"
                        onClick={() => void handleRevertToScreenshot()}
                        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 font-medium text-foreground transition-colors hover:bg-muted"
                      >
                        <ArrowLeftIcon className="size-3 shrink-0" />
                        <span>退回截屏</span>
                        <Kbd>Esc</Kbd>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void handleCancelMotion()}
                        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 font-medium text-foreground transition-colors hover:bg-muted"
                      >
                        <XIcon className="size-3 shrink-0" />
                        <span>退出</span>
                        <Kbd>Esc</Kbd>
                      </button>
                    )}
                  </div>

                  {/* Single-Window Honest Privacy Boundary Strip */}
                  {recordingTargetKind === "window" && snappedWindow ? (
                    <div className="flex max-w-full items-center gap-2 rounded-lg bg-popover px-2.5 py-1 text-[11px] text-popover-foreground whitespace-nowrap shadow-[var(--shadow-overlay)]">
                      <AppWindowIcon className="size-3.5 shrink-0 text-foreground" />
                      <span className="truncate text-muted-foreground">
                        仅录主窗（防通知穿帮；不含外部下拉/右键菜单）
                      </span>
                      <button
                        type="button"
                        onClick={() => downgradeWindowToRegion(snappedWindow)}
                        className="inline-flex h-5 shrink-0 items-center rounded-md border border-border bg-secondary px-1.5 font-medium text-foreground transition-colors hover:bg-muted"
                      >
                        改录屏幕区域（含菜单）
                      </button>
                    </div>
                  ) : null}

                  {/* Anti-Silent-Downgrade Warning Amber Banner */}
                  {downgradedFromWindow ? (
                    <div
                      role="status"
                      className="flex max-w-full items-center gap-2 rounded-lg border border-warning/50 bg-popover px-2.5 py-1 text-[11px] whitespace-nowrap shadow-[var(--shadow-overlay)]"
                    >
                      <span className="inline-flex items-center gap-1.5 rounded-sm bg-warning-soft px-1.5 py-0.5 font-medium text-warning">
                        <AlertTriangleIcon className="size-3.5 shrink-0" />
                        <span>
                          {IS_MAC
                            ? "已切为「屏幕区域录制」· 选区内通知/弹窗将入镜"
                            : "已按窗口范围设为「屏幕区域录制」· 选区内其他窗口/通知将入镜"}
                        </span>
                      </span>
                      {IS_MAC ? (
                        <button
                          type="button"
                          onClick={restoreDowngradedWindow}
                          className="inline-flex h-5 shrink-0 items-center gap-1 rounded-md border border-warning/40 bg-card px-1.5 font-medium text-foreground transition-colors hover:bg-muted"
                        >
                          <RotateCcwIcon className="size-3 shrink-0" />
                          <span>恢复仅录此窗口</span>
                        </button>
                      ) : null}
                    </div>
                  ) : null}

                  {/* Inline Recording Error Banner */}
                  {recordingError ? (
                    <div
                      role="alert"
                      className="flex max-w-full items-center gap-2 rounded-lg border border-destructive/40 bg-popover px-2.5 py-1 text-[11px] text-destructive shadow-[var(--shadow-overlay)]"
                    >
                      <AlertTriangleIcon className="size-3.5 shrink-0" />
                      <span className="truncate">{recordingError}</span>
                      <button
                        type="button"
                        aria-label="关闭提示"
                        onClick={() => setRecordingError(null)}
                        className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm hover:bg-muted"
                      >
                        <XIcon className="size-3" />
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : (
                <div
                  onPointerDown={(e) => e.stopPropagation()}
                  style={{ top: `${topBarOffsetPx}px` }}
                  className="fixed left-1/2 z-30 flex h-8 max-w-[calc(100vw-24px)] -translate-x-1/2 items-center gap-1.5 overflow-hidden rounded-lg bg-popover px-2 text-[11px] text-popover-foreground whitespace-nowrap shadow-[var(--shadow-overlay)]"
                >
                  <span className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-muted px-1.5 py-0.5 font-medium text-foreground">
                    {isScrollMode ? (
                      <>
                        <ScrollTextIcon className="size-3 shrink-0" />
                        <span>长截图选区</span>
                      </>
                    ) : isOcrMode ? (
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
                      {activeSnapLayerTotal > 1 ? (
                        <>
                          <span className="inline-flex shrink-0 items-center gap-1 px-1 text-muted-foreground">
                            <Kbd>[</Kbd>
                            <Kbd>]</Kbd>
                            <span>切层</span>
                          </span>
                          <Separator orientation="vertical" className="h-3.5 shrink-0" />
                        </>
                      ) : null}
                    </>
                  ) : (
                    <>
                      <span className="inline-flex shrink-0 items-center gap-1 px-1 text-muted-foreground">
                        <Kbd>拖拽</Kbd> 框选
                      </span>
                      <Separator orientation="vertical" className="h-3.5 shrink-0" />
                    </>
                  )}

                  {lastStillSelectionRect ? (
                    <>
                      <button
                        type="button"
                        onClick={handleApplyLastStillSelection}
                        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                      >
                        <HistoryIcon className="size-3 shrink-0" />
                        <span>上次选区</span>
                      </button>
                      <Separator orientation="vertical" className="h-3.5 shrink-0" />
                    </>
                  ) : null}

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
                    <Kbd>⏎</Kbd> {isScrollMode ? "长截图" : isOcrMode ? "识别" : "复制"}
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
              )
            ) : null}

            {/* Still-mode inline error notice (e.g., if bridgeFromScreenshot fails) */}
            {!isMotionIntent && !isDragging && recordingError ? (
              <div
                role="alert"
                onPointerDown={(e) => e.stopPropagation()}
                style={{ top: `${topBarOffsetPx + 40}px` }}
                className="fixed left-1/2 z-30 flex max-w-[calc(100vw-24px)] -translate-x-1/2 items-center gap-2 rounded-lg border border-destructive/40 bg-popover px-2.5 py-1 text-[11px] text-destructive shadow-[var(--shadow-overlay)]"
              >
                <AlertTriangleIcon className="size-3.5 shrink-0" />
                <span className="truncate">{recordingError}</span>
                <button
                  type="button"
                  aria-label="关闭提示"
                  onClick={() => setRecordingError(null)}
                  className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm hover:bg-muted"
                >
                  <XIcon className="size-3" />
                </button>
              </div>
            ) : null}

            {/* Selection Frame (1px outer dual-contrast hairline + inline annotations + 8 handles + move drag) */}
            {!isCountdown && hasValidSelection && selection ? (
              <div
                onPointerDown={handlePointerDownMove}
                onDoubleClick={() => {
                  if (!isMotionIntent && activeAnnotTool === "none") {
                    if (isScrollMode) {
                      void handleStartScrollCapture();
                    } else {
                      void commitSelection(defaultCommitAction);
                    }
                  }
                }}
                className="fixed z-10"
                style={{
                  left: `${selection.x - 1}px`,
                  top: `${selection.y - 1}px`,
                  width: `${selection.width + 2}px`,
                  height: `${selection.height + 2}px`,
                  border: "1px solid #ffffff",
                  boxShadow: "0 0 0 1px rgba(0, 0, 0, 0.78)",
                  cursor: activeAnnotTool !== "none" ? "crosshair" : "move",
                }}
              >
                {showInlineAnnotBar && session ? (
                  <OverlayAnnotationLayer
                    sessionId={session.sessionId}
                    displayWidth={session.width}
                    displayHeight={session.height}
                    scaleFactor={session.scaleFactor}
                    bitmap={bitmapRef.current}
                    selection={selection}
                    activeTool={activeAnnotTool}
                    activeInk={activeAnnotInk}
                    strokeWidth={annotStrokeWidth}
                    redactStyle={annotRedactStyle}
                    nodes={annotHistory.present.nodes}
                    nodeOrder={annotHistory.present.nodeOrder}
                    nextStep={nextInlineStepNumber}
                    onCommitNode={handleCommitInlineAnnotation}
                    onExitTool={() => {
                      activeAnnotToolRef.current = "none";
                      setActiveAnnotTool("none");
                    }}
                    onEditingTextChange={handleEditingAnnotTextChange}
                  />
                ) : null}

                {HANDLES.map((h) => (
                  <button
                    key={h.id}
                    type="button"
                    aria-label={`Resize ${h.id}`}
                    onPointerDown={(e) => handlePointerDownHandle(h.id, e)}
                    className={`absolute z-10 size-2.5 rounded-[2px] border ${h.posClass}`}
                    style={{
                      backgroundColor: "#ffffff",
                      borderColor: "rgba(0,0,0,0.8)",
                      cursor: h.cursor,
                    }}
                  />
                ))}
              </div>
            ) : null}

            {/* Countdown Perimeter Frame + Restrained Monochrome 3-2-1 Readout */}
            {isCountdown && countdownCutout ? (
              <div
                className="pointer-events-none fixed"
                style={{
                  left: `${countdownCutout.x - 1}px`,
                  top: `${countdownCutout.y - 1}px`,
                  width: `${countdownCutout.width + 2}px`,
                  height: `${countdownCutout.height + 2}px`,
                  border: "2px solid #ffffff",
                  boxShadow: "0 0 0 1px rgba(0, 0, 0, 0.78)",
                }}
              />
            ) : null}

            {showCountdownBadge && recordingState ? (
              <div
                onPointerDown={(e) => e.stopPropagation()}
                style={{
                  left: `${countdownCenter.x}px`,
                  top: `${countdownCenter.y}px`,
                }}
                className="fixed z-40 flex -translate-x-1/2 -translate-y-1/2 flex-col items-center gap-2 rounded-2xl bg-popover px-6 py-4 text-popover-foreground shadow-[var(--shadow-overlay)]"
              >
                <CountdownReadout value={Math.max(1, recordingState.countdownRemaining)} />
                <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground whitespace-nowrap">
                  <Kbd>{formatKey("Control+Shift+V")}</Kbd>
                  <span>跳过</span>
                  <span>·</span>
                  <Kbd>Esc</Kbd>
                  <span>取消</span>
                </div>
              </div>
            ) : null}

            {/* Dimension Pill (Solid Black Optical Pill) */}
            {!isCountdown && hasValidSelection && selection && pillPos ? (
              <div
                className="pointer-events-none fixed z-20 flex h-6 items-center gap-1.5 rounded-md px-2 font-mono text-xs font-medium whitespace-nowrap tabular-nums"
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
                ) : isMotionIntent && recordingTargetKind === "fullscreen" ? (
                  <>
                    <span className="font-sans text-[11px]">全屏</span>
                    <span style={{ color: "#9a9aa2" }}>·</span>
                  </>
                ) : null}
                <span>
                  {isMotionIntent &&
                  snappedWindow?.globalBounds &&
                  (snappedWindow.globalBounds.width > selection.width + 2 ||
                    snappedWindow.globalBounds.height > selection.height + 2)
                    ? `跨屏 ${snappedWindow.globalBounds.width} × ${snappedWindow.globalBounds.height}`
                    : `${selection.width} × ${selection.height}`}
                </span>
                <span style={{ color: "#9a9aa2" }}>@{session.scaleFactor}x</span>
              </div>
            ) : null}

            {/* Solid 1px Hairline Floating Capture Dock (Still Screenshot Mode) */}
            {!isMotionIntent && hasValidSelection && selection && stillDockPos ? (
              <div
                onPointerDown={(e) => e.stopPropagation()}
                className="fixed z-30 flex max-w-[calc(100vw-24px)] flex-col items-start gap-1.5 transition-opacity duration-150"
                style={{
                  left: `${stillDockPos.x}px`,
                  top: `${stillDockPos.y}px`,
                  opacity: isDragging ? 0.25 : 1,
                  pointerEvents: isDragging ? "none" : "auto",
                }}
              >
                {showInlineAnnotBar ? (
                  <div className="flex h-9 max-w-full items-center gap-0.5 overflow-hidden rounded-xl bg-popover px-1.5 text-popover-foreground whitespace-nowrap shadow-[var(--shadow-overlay)]">
                    {OVERLAY_ANNOT_TOOLS.map((tool) => {
                      const ToolIcon = tool.icon;
                      const active = activeAnnotTool === tool.id;
                      return (
                        <button
                          key={tool.id}
                          type="button"
                          title={`${tool.label} (${tool.keycap})`}
                          aria-label={tool.label}
                          aria-pressed={active}
                          onClick={() => handleToggleAnnotTool(tool.id)}
                          className={cn(
                            "inline-flex size-7 shrink-0 items-center justify-center rounded-lg transition-colors",
                            active
                              ? "bg-foreground text-background"
                              : "text-muted-foreground hover:bg-muted hover:text-foreground",
                          )}
                        >
                          <ToolIcon className="size-3.5" />
                        </button>
                      );
                    })}

                    {activeAnnotTool !== "none" ? (
                      <>
                        <Separator orientation="vertical" className="mx-1 h-4 shrink-0" />
                        {activeAnnotTool === "redact" ? (
                          <div className="flex items-center gap-0.5">
                            {OVERLAY_REDACT_STYLES.map((styleOpt) => (
                              <button
                                key={styleOpt.id}
                                type="button"
                                onClick={() => setAnnotRedactStyle(styleOpt.id)}
                                className={cn(
                                  "h-6 rounded-md px-1.5 text-[11px] font-medium transition-colors",
                                  annotRedactStyle === styleOpt.id
                                    ? "bg-muted text-foreground"
                                    : "text-muted-foreground hover:bg-muted/70 hover:text-foreground",
                                )}
                              >
                                {styleOpt.label}
                              </button>
                            ))}
                          </div>
                        ) : (
                          <div className="flex items-center gap-1">
                            {ANNOTATION_INKS.map((ink) => (
                              <button
                                key={ink.id}
                                type="button"
                                title={ink.label}
                                aria-label={ink.label}
                                aria-pressed={activeAnnotInk === ink.id}
                                onClick={() => setActiveAnnotInk(ink.id)}
                                className={cn(
                                  "inline-flex size-5 items-center justify-center rounded-full transition-transform",
                                  activeAnnotInk === ink.id
                                    ? "ring-2 ring-foreground ring-offset-1 ring-offset-popover"
                                    : "hover:scale-110",
                                )}
                              >
                                <span
                                  className="size-3.5 rounded-full border border-black/20"
                                  style={{ backgroundColor: ink.hex }}
                                />
                              </button>
                            ))}

                            {activeAnnotTool !== "text" && activeAnnotTool !== "step" ? (
                              <>
                                <Separator
                                  orientation="vertical"
                                  className="mx-0.5 h-3.5 shrink-0"
                                />
                                {OVERLAY_STROKE_PRESETS.map((preset) => (
                                  <button
                                    key={preset.value}
                                    type="button"
                                    title={`线宽：${preset.label}`}
                                    aria-label={`线宽 ${preset.label}`}
                                    onClick={() => setAnnotStrokeWidth(preset.value)}
                                    className={cn(
                                      "inline-flex h-6 w-6 items-center justify-center rounded-md text-[10.5px] font-medium",
                                      annotStrokeWidth === preset.value
                                        ? "bg-muted text-foreground"
                                        : "text-muted-foreground hover:bg-muted/70 hover:text-foreground",
                                    )}
                                  >
                                    {preset.label}
                                  </button>
                                ))}
                              </>
                            ) : null}
                          </div>
                        )}
                      </>
                    ) : null}

                    {annotHistory.past.length > 0 || annotHistory.future.length > 0 ? (
                      <>
                        <Separator orientation="vertical" className="mx-1 h-4 shrink-0" />
                        <button
                          type="button"
                          title={`撤销标注 (${formatKey("CommandOrControl+Z")})`}
                          aria-label="撤销标注"
                          disabled={annotHistory.past.length === 0}
                          onClick={handleUndoInlineAnnotation}
                          className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-35"
                        >
                          <Undo2Icon className="size-3.5" />
                        </button>
                        <button
                          type="button"
                          title={`重做标注 (${formatKey("CommandOrControl+Shift+Z")})`}
                          aria-label="重做标注"
                          disabled={annotHistory.future.length === 0}
                          onClick={handleRedoInlineAnnotation}
                          className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-35"
                        >
                          <Redo2Icon className="size-3.5" />
                        </button>
                      </>
                    ) : null}

                    {annotHistory.present.nodeOrder.length > 0 ? (
                      <button
                        type="button"
                        title="清空当前标注"
                        aria-label="清空当前标注"
                        onClick={resetInlineAnnotations}
                        className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-destructive"
                      >
                        <Trash2Icon className="size-3.5" />
                      </button>
                    ) : null}
                  </div>
                ) : null}

                <div className="flex h-10 max-w-full items-center gap-1 overflow-hidden rounded-xl bg-popover p-1 text-popover-foreground whitespace-nowrap shadow-[var(--shadow-overlay)]">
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

                  {!isOcrMode && !isScrollMode ? (
                    <button
                      type="button"
                      onClick={() => void handleStartScrollCapture()}
                      className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                      <ScrollTextIcon className="size-3.5 shrink-0" />
                      <span>长截图</span>
                      <Kbd>L</Kbd>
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

                  {/* Single 32x32px icon-only Bridge-to-Recording trigger (right of Save, left of Separator/X) */}
                  <button
                    type="button"
                    title="录此区域"
                    aria-label="录此区域"
                    onClick={() => void handleBridgeFromScreenshot()}
                    className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <span className="inline-flex size-4 items-center justify-center rounded-full border border-current">
                      <span className="size-1.5 rounded-full bg-destructive" />
                    </span>
                  </button>

                  {isOcrMode || isScrollMode ? (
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
                    onClick={() =>
                      void (isScrollMode
                        ? handleStartScrollCapture()
                        : commitSelection(defaultCommitAction))
                    }
                    className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-primary px-2.5 text-xs font-medium text-primary-foreground shadow-[var(--shadow-btn-primary)] hover:opacity-90"
                  >
                    {isScrollMode ? (
                      <>
                        <ScrollTextIcon className="size-3.5 shrink-0" />
                        <span>长截图</span>
                      </>
                    ) : isOcrMode ? (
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
              </div>
            ) : null}

            {/* Pre-Record Dock (Motion Recording Mode, placed strictly via placeExternalHud) */}
            {isMotionIntent && !isCountdown && hasValidSelection && selection && motionDockPos ? (
              <PreRecordDock
                left={motionDockPos.x}
                top={motionDockPos.y}
                viewportHeight={viewport.height}
                isDragging={isDragging}
                starting={startingRecording}
                prefs={recordingPrefs}
                audioDevices={audioDevices}
                micTestActive={micTestActive}
                micTestRms={micTestRms}
                micTestError={micTestError}
                openPopover={openPopover}
                onOpenPopoverChange={handleOpenPopoverChange}
                onUpdatePrefs={updateRecordingPrefs}
                onToggleMicTest={() => void handleToggleMicTest()}
                onBegin={() => void handleBeginRecording()}
                onCancel={() =>
                  void (session.bridgedFromFrozenStill
                    ? handleRevertToScreenshot()
                    : handleCancelMotion())
                }
                onMeasureSize={setPreRecordDockSize}
              />
            ) : null}

            {/* Snip History Replay Indicator (visible ONLY when replaying past frozen captures) */}
            {!isMotionIntent && historyOffset > 0 && historyTotal > 0 ? (
              <div
                onPointerDown={(e) => e.stopPropagation()}
                style={{
                  ...OPTICAL_PILL_STYLE,
                  top: `${Math.max(12, safeTopInset + 10)}px`,
                }}
                className="fixed left-1/2 z-30 flex h-7 -translate-x-1/2 items-center gap-2 rounded-lg px-2.5 text-[11px] font-medium whitespace-nowrap tabular-nums"
              >
                <HistoryIcon className="size-3.5 shrink-0 text-amber-400" />
                <span>
                  历史回放 {historyOffset}/{historyTotal}
                </span>
                <span className="opacity-40">·</span>
                <span className="text-[10.5px] opacity-80">, / . 切换</span>
                <button
                  type="button"
                  onClick={() => void stepHistoryReplay(-historyOffset)}
                  className="ml-0.5 rounded bg-white/15 px-1.5 py-0.5 text-[10.5px] hover:bg-white/25"
                >
                  回到当前
                </button>
              </div>
            ) : null}

            {/* 15x11 Real-Pixel Optical Loupe (Solid 1px Hairline) */}
            <div
              className="pointer-events-none fixed flex w-[160px] flex-col gap-1.5 rounded-xl bg-popover p-1.5 text-popover-foreground shadow-[var(--shadow-overlay)]"
              style={{
                left: `${loupePos.x}px`,
                top: `${loupePos.y}px`,
                display: showLoupe ? "flex" : "none",
              }}
            >
              <div className="relative h-[88px] w-[120px] self-center overflow-hidden rounded-lg border border-border">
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
                  <span className="text-muted-foreground">
                    POS {Math.round(cursor.x)}, {Math.round(cursor.y)}
                  </span>
                  <span className="text-[9.5px] text-muted-foreground">
                    {getColorFormatLabel(colorFormat)} · ⇧
                  </span>
                </div>
                <div className="flex items-center justify-between gap-1">
                  <span className="inline-flex min-w-0 items-center gap-1">
                    <span
                      className="size-2.5 shrink-0 rounded-[2px] border border-border"
                      style={{ backgroundColor: sampledHex }}
                    />
                    <span className="truncate">
                      {copiedHexFlash ? "已复制" : formatColorValue(sampledRgb, colorFormat)}
                    </span>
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
    </MotionProvider>
  );
}
