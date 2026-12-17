import {
  ANNOTATION_INKS,
  DEFAULT_APP_PREFERENCES,
  addAnnotationNode,
  canRedo,
  canUndo,
  clearCutoutStrips,
  collectBurnInNodeIds,
  computeCutoutLayout,
  createDocumentHistory,
  createVideoProjectDocument,
  findSensitiveRectsInOcrLines,
  isVideoAsset,
  mapCutoutCoordToSource,
  pushDocumentState,
  redoDocument,
  removeAnnotationNode,
  setDocumentBackdrop,
  setDocumentCrop,
  stripBurnedNodes,
  undoDocument,
  updateAnnotationNode,
  type AnnotationNode,
  type AppPreferences,
  type CutoutAxis,
  type CutoutSeamStyle,
  type DocumentHistory,
  type FramePresetId,
  type ImageExportScale,
  type ImageOverlayAnnotationNode,
  type InkTokenId,
  type LoupeShape,
  type OcrTableData,
  type Rect,
  type RedactAnnotationNode,
  type SnapDocument,
  type TextBackgroundTokenId,
  type VideoExportPreset,
  type VideoProjectDocument,
  type VideoTelemetryData,
} from "@snap/core";
import {
  Badge,
  Button,
  Kbd,
  Separator,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  cn,
  toast,
} from "@snap/design";
import {
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  CircleIcon,
  CopyIcon,
  CropIcon,
  DownloadIcon,
  ExternalLinkIcon,
  EyeOffIcon,
  FlameIcon,
  FocusIcon,
  FrameIcon,
  Grid2x2Icon,
  HandIcon,
  HighlighterIcon,
  ImagePlusIcon,
  ListOrderedIcon,
  Loader2Icon,
  Maximize2Icon,
  MinusIcon,
  MousePointer2Icon,
  PinIcon,
  PlusIcon,
  QrCodeIcon,
  Redo2Icon,
  RotateCcwIcon,
  ScanTextIcon,
  ScissorsIcon,
  SearchIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  SquareIcon,
  Table2Icon,
  Trash2Icon,
  TypeIcon,
  Undo2Icon,
  XIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import type { ChangeEvent as ReactChangeEvent } from "react";
import { createPortal } from "react-dom";
import type { CaptureItemSummary, QrCodeDetection } from "../../../shared/ipc";
import { formatKey } from "../lib/platform";
import {
  AnnotationCanvas,
  type InlineTextStyleDraft,
  type PrivacyCandidate,
  type StudioTool,
} from "./AnnotationCanvas";
import {
  computeFitZoomPercent,
  computeSteppedZoomPercent,
  computeViewportOverflowEdges,
  type ViewportOverflowState,
} from "./image-viewport-math";
import {
  computeBackdropLayout,
  exportBurnedRawPngBytes,
  exportDocumentToPngBytes,
  getAnnotationNodeBounds,
  getEffectiveCropRect,
  resolveExportScale,
  type ExportOptions,
} from "./render-scene";
import {
  getContrastingBackgroundForInk,
  getContrastingInkForBackground,
  resolveTextBackground,
} from "./text-annotation-layout";
import {
  getStyleForTool,
  getStyleToolForAnnotationNode,
  isStyleableStudioTool,
  loadToolStyleMemory,
  saveToolStyleMemory,
  updateStyleForTool,
  type RedactMode,
  type StyleableStudioTool,
  type ToolStyleMemory,
  type ToolStylePatch,
} from "./tool-style-memory";
import {
  VideoStudioWorkspace,
  type VideoStudioHandle,
  type VideoStudioStateMeta,
} from "./VideoStudioWorkspace";

export interface StudioEditorHandle {
  readonly runAutoRedact: () => Promise<void>;
  readonly burnInRedactions: () => Promise<void>;
  readonly runOcr: (mode: "smart" | "code") => Promise<void>;
  readonly copyOcrTable: (format: "markdown" | "tsv") => Promise<void>;
  readonly setFramePreset: (preset: FramePresetId) => void;
  readonly copyImage: (mode?: "standard" | "ai-1568") => Promise<void>;
  readonly copyMarkdownPath: () => Promise<void>;
  readonly savePng: () => Promise<void>;
  readonly pinCurrent: () => Promise<void>;
  readonly getActiveFramePreset: () => FramePresetId;
  readonly hasPendingRedactions: () => boolean;
}

export interface StudioHeaderSlots {
  readonly undoSlot: HTMLDivElement | null;
  readonly centerSlot: HTMLDivElement | null;
  readonly rightSlot: HTMLDivElement | null;
}

export interface StudioEditorProps {
  readonly item: CaptureItemSummary;
  readonly appPreferences?: AppPreferences;
  readonly initialDocument?: SnapDocument;
  readonly initialVideoDocument?: VideoProjectDocument;
  readonly initialVideoTelemetry?: VideoTelemetryData;
  readonly initialVerifiedExportPath?: string;
  readonly initialVerifiedExportPreset?: VideoExportPreset;
  readonly initialVerifiedExportStale?: boolean;
  readonly onDocumentSaved?: (item: CaptureItemSummary) => void;
  readonly onOpenExtractedItem?: (item: CaptureItemSummary) => void;
  readonly onOpenCommandPalette: () => void;
  readonly onTriggerCapture?: (mode: "area" | "fullscreen" | "ocr") => void;
  readonly onPinCurrent?: (pngBytes: Uint8Array) => void | Promise<void>;
  readonly onRunOcr?: (mode: "smart" | "code") => void | Promise<void>;
  readonly externalCommandRef?: RefObject<StudioEditorHandle | null>;
  readonly externalVideoCommandRef?: RefObject<VideoStudioHandle | null>;
  readonly onStateMetaChange?: (meta: {
    readonly framePreset: FramePresetId;
    readonly hasPendingRedactions: boolean;
  }) => void;
  readonly onVideoStateMetaChange?: (meta: VideoStudioStateMeta) => void;
  readonly headerSlots?: StudioHeaderSlots;
}

type ExportScaleOption = "1x" | "2x" | "ai-1568";

const STROKE_WIDTH_PRESETS: readonly { readonly value: number; readonly label: string }[] = [
  { value: 2, label: "细" },
  { value: 3.5, label: "中" },
  { value: 5, label: "粗" },
] as const;

interface StudioToolDef {
  readonly id: StudioTool;
  readonly label: string;
  readonly keycap: string;
  readonly icon: typeof MousePointer2Icon;
}

const STUDIO_TOOL_GROUPS: readonly (readonly StudioToolDef[])[] = [
  [
    { id: "select", label: "选择对象", keycap: "V", icon: MousePointer2Icon },
    { id: "crop", label: "非破坏性裁切", keycap: "C", icon: CropIcon },
    { id: "cutout", label: "折叠裁除", keycap: "K", icon: ScissorsIcon },
  ],
  [
    { id: "arrow", label: "精准箭头", keycap: "A", icon: ArrowUpRightIcon },
    { id: "rect", label: "矩形框选", keycap: "R", icon: SquareIcon },
    { id: "ellipse", label: "椭圆框选", keycap: "O", icon: CircleIcon },
    { id: "text", label: "文字注释", keycap: "T", icon: TypeIcon },
  ],
  [
    { id: "highlight", label: "荧光高亮笔", keycap: "H", icon: HighlighterIcon },
    { id: "step", label: "步骤序号", keycap: "N", icon: ListOrderedIcon },
    { id: "spotlight", label: "聚光灯聚焦", keycap: "S", icon: FocusIcon },
    { id: "loupe", label: "放大镜", keycap: "G", icon: SearchIcon },
  ],
  [
    { id: "blur", label: "马赛克 / 模糊", keycap: "B", icon: Grid2x2Icon },
    { id: "redact", label: "纯黑脱敏", keycap: "X", icon: EyeOffIcon },
  ],
] as const;

const LOUPE_MAG_OPTIONS: readonly number[] = [1.5, 2, 3] as const;

const LOUPE_SHAPE_OPTIONS: readonly { readonly id: LoupeShape; readonly label: string }[] = [
  { id: "circle", label: "圆形" },
  { id: "rounded", label: "圆角" },
] as const;

const CUTOUT_AXIS_OPTIONS: readonly { readonly id: CutoutAxis; readonly label: string }[] = [
  { id: "horizontal", label: "横向裁除" },
  { id: "vertical", label: "纵向裁除" },
] as const;

const CUTOUT_SEAM_OPTIONS: readonly { readonly id: CutoutSeamStyle; readonly label: string }[] = [
  { id: "torn", label: "锯齿" },
  { id: "line", label: "虚线" },
  { id: "clean", label: "无痕" },
] as const;

const IMAGE_OPACITY_OPTIONS: readonly { readonly value: number; readonly label: string }[] = [
  { value: 1, label: "100%" },
  { value: 0.8, label: "80%" },
  { value: 0.5, label: "50%" },
] as const;

const IMAGE_RADIUS_OPTIONS: readonly { readonly value: number; readonly label: string }[] = [
  { value: 0, label: "直角" },
  { value: 10, label: "圆角" },
  { value: 20, label: "大圆角" },
] as const;

function resolveInitialExportScale(
  prefScale: ImageExportScale,
  itemScaleFactor: number,
): ExportScaleOption {
  if (prefScale === "ai-1568") return "ai-1568";
  if (prefScale === "1x") return "1x";
  return itemScaleFactor >= 2 ? "2x" : "1x";
}

const FRAME_QUICK_OPTIONS: readonly { readonly id: FramePresetId; readonly label: string }[] = [
  { id: "pr-compact", label: "PR Compact" },
  { id: "presentation-16-9", label: "16:9" },
  { id: "light-card", label: "Light Card" },
  { id: "none", label: "无包装" },
] as const;

const REDACT_MODE_OPTIONS: readonly { readonly id: RedactMode; readonly label: string }[] = [
  { id: "solid", label: "纯黑" },
  { id: "mosaic", label: "马赛克" },
  { id: "blur", label: "模糊" },
] as const;

const EXPORT_SCALE_OPTIONS: readonly { readonly id: ExportScaleOption; readonly label: string }[] =
  [
    { id: "1x", label: "1x" },
    { id: "2x", label: "2x" },
    { id: "ai-1568", label: "AI" },
  ] as const;

const INK_CSS_VAR: Readonly<Record<InkTokenId, string>> = {
  crimson: "var(--ink-crimson)",
  amber: "var(--ink-amber)",
  emerald: "var(--ink-emerald)",
  cobalt: "var(--ink-cobalt)",
  violet: "var(--ink-violet)",
  obsidian: "var(--ink-obsidian)",
  chalk: "var(--ink-chalk)",
};

const TEXT_BACKGROUND_OPTIONS: readonly {
  readonly id: TextBackgroundTokenId;
  readonly label: string;
}[] = [
  { id: "none", label: "无底色（透明）" },
  { id: "obsidian", label: "深黑底" },
  { id: "chalk", label: "纯白底" },
  { id: "crimson", label: "绯红底" },
  { id: "amber", label: "琥珀底" },
  { id: "emerald", label: "翠绿底" },
  { id: "cobalt", label: "钴蓝底" },
  { id: "violet", label: "紫罗兰底" },
] as const;

const AUTOSAVE_DEBOUNCE_MS = 500;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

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

function rectsMostlyOverlap(a: Rect, b: Rect): boolean {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.width, b.x + b.width);
  const y1 = Math.min(a.y + a.height, b.y + b.height);
  if (x1 <= x0 || y1 <= y0) return false;
  const interArea = (x1 - x0) * (y1 - y0);
  const aArea = Math.max(1, a.width * a.height);
  return interArea / aArea >= 0.55;
}

function buildAutoRedactNode(candidate: PrivacyCandidate): RedactAnnotationNode {
  const suffix =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().slice(0, 6)
      : Math.random().toString(36).slice(2, 8);
  return {
    id: `redact-auto-${suffix}`,
    type: "redact",
    ink: "obsidian",
    strokeWidth: 2,
    halo: false,
    rect: candidate.rect,
    mode: "solid",
    blockSize: 12,
    source: "auto-privacy",
    label: candidate.label,
  };
}

function appendCacheBuster(url: string, token: number): string {
  if (token <= 0) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}v=${token}`;
}

function loadImageFromBlob(
  blob: Blob,
): Promise<{ readonly image: HTMLImageElement; readonly revoke: () => void }> {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(blob);
    const img = new Image();
    img.addEventListener(
      "load",
      () => resolve({ image: img, revoke: () => URL.revokeObjectURL(objectUrl) }),
      { once: true },
    );
    img.addEventListener(
      "error",
      () => {
        URL.revokeObjectURL(objectUrl);
        reject(new Error("Failed to decode image blob"));
      },
      { once: true },
    );
    img.src = objectUrl;
  });
}

async function loadImageSafe(
  itemId: string,
  fallbackUrl: string,
): Promise<{ readonly image: HTMLImageElement; readonly revoke: () => void }> {
  const desktop = window.desktop;
  if (desktop?.studio.readItemImageBytes) {
    const payload = await desktop.studio.readItemImageBytes(itemId, "raw");
    if (!payload || payload.bytes.byteLength === 0) {
      throw new Error("Failed to read capture image bytes via IPC");
    }
    const blob = new Blob([new Uint8Array(payload.bytes)], { type: payload.mimeType });
    return loadImageFromBlob(blob);
  }

  // Browser / design workbench preview mode (non-Electron same-origin URL)
  const response = await fetch(fallbackUrl, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`Failed to fetch capture image (${response.status})`);
  }
  const blob = await response.blob();
  return loadImageFromBlob(blob);
}

export function StudioEditor(props: StudioEditorProps) {
  if (isVideoAsset(props.item)) {
    const videoDoc =
      props.initialVideoDocument ??
      createVideoProjectDocument({
        durationMs: props.item.durationMs ?? 0,
        width: props.item.width,
        height: props.item.height,
        fps: props.item.fps ?? 30,
        codec: props.item.codec ?? "h264",
        hasSystemAudio: Boolean(props.item.hasSystemAudio),
        hasMicAudio: Boolean(props.item.hasMicAudio),
        byteSize: props.item.byteSize,
        appName: props.item.appName,
        windowTitle: props.item.windowTitle,
      });

    return (
      <VideoStudioWorkspace
        item={props.item}
        initialDocument={videoDoc}
        initialTelemetry={props.initialVideoTelemetry}
        initialVerifiedExportPath={props.initialVerifiedExportPath}
        initialVerifiedExportPreset={props.initialVerifiedExportPreset}
        initialVerifiedExportStale={props.initialVerifiedExportStale}
        onDocumentSaved={props.onDocumentSaved}
        onOpenExtractedItem={props.onOpenExtractedItem}
        onOpenCommandPalette={props.onOpenCommandPalette}
        externalCommandRef={props.externalVideoCommandRef}
        onStateMetaChange={props.onVideoStateMetaChange}
        headerSlots={props.headerSlots}
      />
    );
  }

  if (!props.initialDocument) {
    return null;
  }

  return <ImageStudioEditor {...props} initialDocument={props.initialDocument} />;
}

interface ImageStudioEditorProps extends StudioEditorProps {
  readonly initialDocument: SnapDocument;
}

type ImageZoomMode = "fit" | "manual";

const VIEWPORT_PADDING_PX = 24;

const EMPTY_OVERFLOW_STATE: ViewportOverflowState = {
  overflowX: false,
  overflowY: false,
  isOverflowing: false,
  canScrollLeft: false,
  canScrollRight: false,
  canScrollTop: false,
  canScrollBottom: false,
};

interface ActiveInlineTextDraft extends InlineTextStyleDraft {
  readonly touchedInk?: boolean;
  readonly touchedBackground?: boolean;
  readonly touchedHalo?: boolean;
}

function nodeSupportsInk(node: AnnotationNode): boolean {
  return node.type !== "redact" && node.type !== "spotlight" && node.type !== "image";
}

function nodeSupportsStrokeWidth(node: AnnotationNode): boolean {
  return (
    node.type !== "redact" &&
    node.type !== "spotlight" &&
    node.type !== "text" &&
    node.type !== "step" &&
    node.type !== "image"
  );
}

function toolSupportsInk(tool: StudioTool): boolean {
  return (
    isStyleableStudioTool(tool) && tool !== "blur" && tool !== "redact" && tool !== "spotlight"
  );
}

function toolSupportsStrokeWidth(tool: StudioTool): boolean {
  return toolSupportsInk(tool) && tool !== "text" && tool !== "step";
}

function isSameOverflowState(a: ViewportOverflowState, b: ViewportOverflowState): boolean {
  return (
    a.overflowX === b.overflowX &&
    a.overflowY === b.overflowY &&
    a.isOverflowing === b.isOverflowing &&
    a.canScrollLeft === b.canScrollLeft &&
    a.canScrollRight === b.canScrollRight &&
    a.canScrollTop === b.canScrollTop &&
    a.canScrollBottom === b.canScrollBottom
  );
}

function ImageStudioEditor({
  item,
  appPreferences = DEFAULT_APP_PREFERENCES,
  initialDocument,
  onDocumentSaved,
  onOpenCommandPalette,
  onPinCurrent,
  onRunOcr,
  externalCommandRef,
  onStateMetaChange,
  headerSlots,
}: ImageStudioEditorProps) {
  const [history, setHistory] = useState<DocumentHistory>(() =>
    createDocumentHistory(initialDocument),
  );
  const [activeTool, setActiveTool] = useState<StudioTool>("arrow");
  const [toolStyles, setToolStyles] = useState<ToolStyleMemory>(() => loadToolStyleMemory());
  const prevDefaultRedactStyleRef = useRef(appPreferences.defaultRedactStyle);
  useEffect(() => {
    if (prevDefaultRedactStyleRef.current === appPreferences.defaultRedactStyle) return;
    prevDefaultRedactStyleRef.current = appPreferences.defaultRedactStyle;
    const mode = appPreferences.defaultRedactStyle;
    const targetTool: StudioTool = mode === "solid" ? "redact" : "blur";
    setToolStyles((prev) => {
      const next = updateStyleForTool(prev, targetTool, { redactMode: mode });
      saveToolStyleMemory(undefined, next);
      return next;
    });
  }, [appPreferences.defaultRedactStyle]);
  const [zoomMode, setZoomMode] = useState<ImageZoomMode>("fit");
  const [manualZoom, setManualZoom] = useState<number>(100);
  const [viewportSize, setViewportSize] = useState<{
    readonly width: number;
    readonly height: number;
  }>({ width: 0, height: 0 });
  const [overflowEdges, setOverflowEdges] = useState<ViewportOverflowState>(EMPTY_OVERFLOW_STATE);
  const [spaceHeld, setSpaceHeld] = useState<boolean>(false);
  const [isPanning, setIsPanning] = useState<boolean>(false);
  const [exportScale, setExportScale] = useState<ExportScaleOption>(() =>
    resolveInitialExportScale(appPreferences.exportScale, item.scaleFactor),
  );
  const exportScalePrefRef = useRef(appPreferences.exportScale);
  exportScalePrefRef.current = appPreferences.exportScale;
  const prevExportScalePrefRef = useRef(appPreferences.exportScale);
  useEffect(() => {
    if (prevExportScalePrefRef.current === appPreferences.exportScale) return;
    prevExportScalePrefRef.current = appPreferences.exportScale;
    setExportScale(resolveInitialExportScale(appPreferences.exportScale, item.scaleFactor));
  }, [appPreferences.exportScale, item.scaleFactor]);
  const [loupeMagnification, setLoupeMagnification] = useState<number>(2);
  const [loupeShape, setLoupeShape] = useState<LoupeShape>("circle");
  const [cutoutAxis, setCutoutAxis] = useState<CutoutAxis>("horizontal");
  const [cutoutSeamStyle, setCutoutSeamStyle] = useState<CutoutSeamStyle>("torn");
  const [ocrQrCodes, setOcrQrCodes] = useState<readonly QrCodeDetection[]>([]);
  const [ocrTable, setOcrTable] = useState<OcrTableData | null>(null);
  const overlayFileInputRef = useRef<HTMLInputElement | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [inlineTextDraft, setInlineTextDraft] = useState<ActiveInlineTextDraft | null>(null);
  const [framePickerOpen, setFramePickerOpen] = useState<boolean>(false);
  const [privacyInspectorOpen, setPrivacyInspectorOpen] = useState<boolean>(false);
  const [lastFramePreset, setLastFramePreset] = useState<FramePresetId>(
    initialDocument.backdrop.preset !== "none"
      ? initialDocument.backdrop.preset
      : appPreferences.defaultFramePreset !== "none"
        ? appPreferences.defaultFramePreset
        : "pr-compact",
  );
  const [privacyCandidates, setPrivacyCandidates] = useState<readonly PrivacyCandidate[]>([]);
  const [scanningPrivacy, setScanningPrivacy] = useState<boolean>(false);
  const [runningOcr, setRunningOcr] = useState<boolean>(false);
  const [burningIn, setBurningIn] = useState<boolean>(false);
  const [copiedFlash, setCopiedFlash] = useState<boolean>(false);
  const [saving, setSaving] = useState<boolean>(false);
  const [loadedImageState, setLoadedImageState] = useState<{
    readonly itemId: string;
    readonly reloadToken: number;
    readonly image: HTMLImageElement;
  } | null>(null);
  const [imageReloadToken, setImageReloadToken] = useState<number>(0);
  const [saveTick, setSaveTick] = useState<number>(0);

  const loadedItemIdRef = useRef<string>(item.id);
  const mountedRef = useRef<boolean>(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const lastSavedTickRef = useRef<number>(0);
  const saveSeqRef = useRef<number>(0);
  const historyRef = useRef(history);
  historyRef.current = history;
  const toolStylesRef = useRef(toolStyles);
  toolStylesRef.current = toolStyles;
  const inlineTextDraftRef = useRef<ActiveInlineTextDraft | null>(inlineTextDraft);
  inlineTextDraftRef.current = inlineTextDraft;
  const pendingSaveRef = useRef<{
    readonly itemId: string;
    readonly doc: SnapDocument;
    readonly tick: number;
    readonly image: HTMLImageElement;
  } | null>(null);
  const fallbackImageUrlRef = useRef<string>(item.rawImageUrl || item.imageUrl);
  fallbackImageUrlRef.current = item.rawImageUrl || item.imageUrl;
  const copiedTimerRef = useRef<number | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const panSessionRef = useRef<{
    readonly pointerId: number;
    readonly startX: number;
    readonly startY: number;
    readonly startScrollLeft: number;
    readonly startScrollTop: number;
  } | null>(null);
  const spaceHeldRef = useRef<boolean>(false);
  spaceHeldRef.current = spaceHeld;
  const isOverflowingRef = useRef<boolean>(false);
  isOverflowingRef.current = overflowEdges.isOverflowing;

  const loadedImageReadyForSave = Boolean(
    loadedImageState &&
    loadedImageState.itemId === item.id &&
    loadedImageState.reloadToken === imageReloadToken,
  );
  const loadedImage = loadedImageReadyForSave && loadedImageState ? loadedImageState.image : null;

  const doc = history.present;
  const selectedNode = selectedNodeId ? (doc.nodes[selectedNodeId] ?? null) : null;
  const activeInlineTextDraft =
    inlineTextDraft && inlineTextDraft.nodeId === selectedNodeId ? inlineTextDraft : null;
  const activeToolStyle = getStyleForTool(toolStyles, activeTool);
  const activeInk = activeToolStyle.ink;
  const activeStrokeWidth = activeToolStyle.strokeWidth;
  const activeHalo = activeToolStyle.halo;
  const activeRedactMode: RedactMode =
    activeTool === "redact"
      ? (activeToolStyle.redactMode ?? "solid")
      : activeTool === "blur"
        ? (activeToolStyle.redactMode ?? "mosaic")
        : (toolStyles.blur.redactMode ?? "mosaic");
  const activeTextBackground: TextBackgroundTokenId = toolStyles.text.textBackground ?? "obsidian";

  const effectiveInk = activeInlineTextDraft
    ? activeInlineTextDraft.ink
    : selectedNode
      ? selectedNode.ink
      : activeInk;
  const effectiveStrokeWidth = selectedNode ? selectedNode.strokeWidth : activeStrokeWidth;
  const effectiveHalo = activeInlineTextDraft
    ? activeInlineTextDraft.halo
    : selectedNode
      ? selectedNode.halo
      : activeHalo;
  const effectiveRedactMode =
    selectedNode?.type === "redact" ? selectedNode.mode : activeRedactMode;
  const effectiveTextBackground: TextBackgroundTokenId = activeInlineTextDraft
    ? activeInlineTextDraft.background
    : selectedNode?.type === "text"
      ? resolveTextBackground(selectedNode.ink, selectedNode.withPill, selectedNode.background)
      : activeTextBackground;

  const isFramed = doc.backdrop.preset !== "none";
  const canvasLayout = useMemo(() => computeBackdropLayout(doc, true), [doc]);
  const fitZoom = useMemo(
    () =>
      computeFitZoomPercent({
        canvasWidth: canvasLayout.canvasWidth,
        canvasHeight: canvasLayout.canvasHeight,
        viewportWidth: viewportSize.width,
        viewportHeight: viewportSize.height,
        paddingPx: VIEWPORT_PADDING_PX,
      }),
    [canvasLayout.canvasWidth, canvasLayout.canvasHeight, viewportSize.width, viewportSize.height],
  );
  const effectiveZoom = zoomMode === "fit" ? fitZoom : manualZoom;
  const effectiveZoomRef = useRef<number>(effectiveZoom);
  effectiveZoomRef.current = effectiveZoom;

  const redactCount = useMemo(() => {
    let count = 0;
    for (const id of doc.nodeOrder) {
      if (doc.nodes[id]?.type === "redact") count += 1;
    }
    return count;
  }, [doc.nodeOrder, doc.nodes]);

  const hasPendingRedactions = redactCount > 0;

  const isCropped = useMemo(() => {
    const crop = getEffectiveCropRect(doc);
    return (
      crop.x > 0 || crop.y > 0 || crop.width < doc.source.width || crop.height < doc.source.height
    );
  }, [doc]);

  // Reset editor state cleanly whenever switching to another capture item
  useEffect(() => {
    loadedItemIdRef.current = item.id;
    lastSavedTickRef.current = 0;
    setHistory(createDocumentHistory(initialDocument));
    setSelectedNodeId(null);
    inlineTextDraftRef.current = null;
    setInlineTextDraft(null);
    setPrivacyCandidates([]);
    setOcrQrCodes([]);
    setOcrTable(null);
    setFramePickerOpen(false);
    setPrivacyInspectorOpen(false);
    setRunningOcr(false);
    setSaveTick(0);
    setSaving(false);
    setZoomMode("fit");
    setManualZoom(100);
    setSpaceHeld(false);
    setIsPanning(false);
    panSessionRef.current = null;
    viewportRef.current?.scrollTo({ left: 0, top: 0 });
    setExportScale(resolveInitialExportScale(exportScalePrefRef.current, item.scaleFactor));
    if (initialDocument.backdrop.preset !== "none") {
      setLastFramePreset(initialDocument.backdrop.preset);
    }
  }, [item.id, initialDocument, item.scaleFactor]);

  // Report live document meta up to parent (for CommandPalette badges)
  useEffect(() => {
    onStateMetaChange?.({
      framePreset: doc.backdrop.preset,
      hasPendingRedactions,
    });
  }, [doc.backdrop.preset, hasPendingRedactions, onStateMetaChange]);

  // Load un-annotated raw image safely via trusted IPC bytes -> same-origin blob URL.
  // Depends only on item.id & imageReloadToken (bumped on burn-in) so autosave cache-buster URL
  // updates never re-decode raw.png or re-trigger the autosave effect in a loop.
  useEffect(() => {
    let cancelled = false;
    let revokeUrl = () => {};
    const targetItemId = item.id;
    const targetReloadToken = imageReloadToken;
    const url = appendCacheBuster(fallbackImageUrlRef.current, targetReloadToken);

    void loadImageSafe(targetItemId, url)
      .then(({ image, revoke }) => {
        if (cancelled) {
          revoke();
          return;
        }
        revokeUrl = revoke;
        setLoadedImageState({
          itemId: targetItemId,
          reloadToken: targetReloadToken,
          image,
        });
      })
      .catch(() => {
        if (!cancelled) {
          setLoadedImageState(null);
        }
      });

    return () => {
      cancelled = true;
      revokeUrl();
    };
  }, [item.id, imageReloadToken]);

  // Cleanup copy flash timer on unmount
  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  const flushPendingSave = useCallback(
    (payload: {
      readonly itemId: string;
      readonly doc: SnapDocument;
      readonly tick: number;
      readonly image: HTMLImageElement;
    }) => {
      const desktop = window.desktop;
      if (!desktop || payload.tick <= lastSavedTickRef.current) return;
      const seq = ++saveSeqRef.current;
      pendingSaveRef.current = null;
      if (loadedItemIdRef.current === payload.itemId) {
        setSaving(true);
      }
      void (async () => {
        try {
          const renderedBytes = await exportDocumentToPngBytes(payload.image, payload.doc, {
            scale: "original",
            includeBackdrop: true,
          });
          if (saveSeqRef.current !== seq && loadedItemIdRef.current === payload.itemId) return;
          const res = await desktop.studio.saveDocument(payload.itemId, payload.doc, renderedBytes);
          if (res.ok) {
            if (loadedItemIdRef.current === payload.itemId && saveSeqRef.current === seq) {
              lastSavedTickRef.current = Math.max(lastSavedTickRef.current, payload.tick);
            }
            if (
              res.item &&
              (loadedItemIdRef.current !== payload.itemId || saveSeqRef.current === seq)
            ) {
              onDocumentSaved?.(res.item);
            }
          } else if (loadedItemIdRef.current === payload.itemId && saveSeqRef.current === seq) {
            toast.error(`自动保存失败，请使用 ${formatKey("CommandOrControl+S")} 手动保存`);
          }
        } catch {
          if (loadedItemIdRef.current === payload.itemId && saveSeqRef.current === seq) {
            toast.error(`自动保存失败，请使用 ${formatKey("CommandOrControl+S")} 手动保存`);
          }
        } finally {
          if (loadedItemIdRef.current === payload.itemId && saveSeqRef.current === seq) {
            setSaving(false);
          }
        }
      })();
    },
    [onDocumentSaved],
  );

  // Flush any dirty edits when unmounting or closing the Studio window
  useEffect(() => {
    const flushNow = () => {
      const pending = pendingSaveRef.current;
      if (pending) {
        flushPendingSave(pending);
      }
    };
    window.addEventListener("beforeunload", flushNow);
    return () => {
      window.removeEventListener("beforeunload", flushNow);
      flushNow();
    };
  }, [flushPendingSave]);

  // Debounced non-destructive auto-save (~500ms)
  useEffect(() => {
    if (
      saveTick <= 0 ||
      saveTick <= lastSavedTickRef.current ||
      !loadedImageReadyForSave ||
      !loadedImage ||
      !window.desktop
    ) {
      return;
    }
    const payload = {
      itemId: item.id,
      doc,
      tick: saveTick,
      image: loadedImage,
    };
    pendingSaveRef.current = payload;

    const timer = window.setTimeout(() => {
      if (pendingSaveRef.current === payload) {
        flushPendingSave(payload);
      }
    }, AUTOSAVE_DEBOUNCE_MS);

    return () => window.clearTimeout(timer);
  }, [saveTick, doc, item.id, loadedImage, loadedImageReadyForSave, flushPendingSave]);

  const commitDocument = useCallback((next: SnapDocument, coalesceKey?: string) => {
    setHistory((prev) =>
      pushDocumentState(
        prev,
        next,
        coalesceKey ? { coalesceKey, coalesceWindowMs: 400 } : undefined,
      ),
    );
    setSaveTick((n) => n + 1);
  }, []);

  const handleUndo = useCallback(() => {
    if (!canUndo(historyRef.current)) return;
    setHistory((prev) => (canUndo(prev) ? undoDocument(prev) : prev));
    setSaveTick((n) => n + 1);
  }, []);

  const handleRedo = useCallback(() => {
    if (!canRedo(historyRef.current)) return;
    setHistory((prev) => (canRedo(prev) ? redoDocument(prev) : prev));
    setSaveTick((n) => n + 1);
  }, []);

  const updateToolStyle = useCallback((tool: StudioTool, patch: ToolStylePatch) => {
    const prev = toolStylesRef.current;
    const next = updateStyleForTool(prev, tool, patch);
    if (next === prev) return;
    toolStylesRef.current = next;
    setToolStyles(next);
    saveToolStyleMemory(undefined, next);
  }, []);

  const handleSelectTool = useCallback((tool: StudioTool) => {
    setActiveTool(tool);
    setFramePickerOpen(false);
    setPrivacyInspectorOpen(false);
    if (tool !== "select") {
      setSelectedNodeId(null);
    }
  }, []);

  const handleInlineTextEditStart = useCallback((draft: InlineTextStyleDraft) => {
    const next: ActiveInlineTextDraft = { ...draft };
    inlineTextDraftRef.current = next;
    setInlineTextDraft(next);
  }, []);

  const handleInlineTextEditEnd = useCallback(
    (committed: boolean) => {
      const draft = inlineTextDraftRef.current;
      inlineTextDraftRef.current = null;
      setInlineTextDraft(null);
      if (!committed || !draft) return;
      const patch: ToolStylePatch = {
        ...(draft.touchedInk ? { ink: draft.ink } : {}),
        ...(draft.touchedBackground ? { textBackground: draft.background } : {}),
        ...(draft.touchedHalo ? { halo: draft.halo } : {}),
      };
      if (Object.keys(patch).length > 0) {
        updateToolStyle("text", patch);
      }
    },
    [updateToolStyle],
  );

  const handleSelectInk = useCallback(
    (ink: InkTokenId) => {
      if (activeInlineTextDraft) {
        const nextBg: TextBackgroundTokenId =
          activeInlineTextDraft.background === ink
            ? getContrastingBackgroundForInk(ink)
            : activeInlineTextDraft.background;
        const next: ActiveInlineTextDraft = {
          ...activeInlineTextDraft,
          ink,
          background: nextBg,
          touchedInk: true,
        };
        inlineTextDraftRef.current = next;
        setInlineTextDraft(next);
        return;
      }
      if (selectedNodeId && doc.nodes[selectedNodeId]) {
        const existing = doc.nodes[selectedNodeId];
        if (!nodeSupportsInk(existing)) return;
        if (existing.type === "text") {
          const currentBg = resolveTextBackground(
            existing.ink,
            existing.withPill,
            existing.background,
          );
          const nextBg: TextBackgroundTokenId =
            currentBg === ink ? getContrastingBackgroundForInk(ink) : currentBg;
          updateToolStyle("text", { ink });
          commitDocument(
            updateAnnotationNode(doc, selectedNodeId, (node) =>
              node.type === "text"
                ? { ...node, ink, withPill: nextBg !== "none", background: nextBg }
                : node,
            ),
            `ink-${selectedNodeId}`,
          );
          return;
        }
        updateToolStyle(getStyleToolForAnnotationNode(existing), { ink });
        commitDocument(
          updateAnnotationNode(doc, selectedNodeId, (node) => ({ ...node, ink })),
          `ink-${selectedNodeId}`,
        );
        return;
      }
      if (!toolSupportsInk(activeTool)) return;
      updateToolStyle(activeTool, { ink });
    },
    [activeInlineTextDraft, activeTool, commitDocument, doc, selectedNodeId, updateToolStyle],
  );

  const handleSelectTextBackground = useCallback(
    (background: TextBackgroundTokenId) => {
      if (activeInlineTextDraft) {
        const nextInk: InkTokenId =
          background !== "none" && activeInlineTextDraft.ink === background
            ? getContrastingInkForBackground(background)
            : activeInlineTextDraft.ink;
        const next: ActiveInlineTextDraft = {
          ...activeInlineTextDraft,
          ink: nextInk,
          background,
          touchedBackground: true,
        };
        inlineTextDraftRef.current = next;
        setInlineTextDraft(next);
        return;
      }
      if (selectedNodeId && doc.nodes[selectedNodeId]?.type === "text") {
        const existing = doc.nodes[selectedNodeId];
        if (existing?.type !== "text") return;
        const nextInk =
          background !== "none" && existing.ink === background
            ? getContrastingInkForBackground(background)
            : existing.ink;
        updateToolStyle("text", { textBackground: background });
        commitDocument(
          updateAnnotationNode(doc, selectedNodeId, (node) =>
            node.type === "text"
              ? { ...node, ink: nextInk, withPill: background !== "none", background }
              : node,
          ),
          `text-bg-${selectedNodeId}`,
        );
        return;
      }
      updateToolStyle("text", { textBackground: background });
    },
    [activeInlineTextDraft, commitDocument, doc, selectedNodeId, updateToolStyle],
  );

  const handleSelectStrokeWidth = useCallback(
    (width: number) => {
      if (selectedNodeId && doc.nodes[selectedNodeId]) {
        const existing = doc.nodes[selectedNodeId];
        if (!nodeSupportsStrokeWidth(existing)) return;
        updateToolStyle(getStyleToolForAnnotationNode(existing), { strokeWidth: width });
        commitDocument(
          updateAnnotationNode(doc, selectedNodeId, (node) => ({ ...node, strokeWidth: width })),
          `stroke-${selectedNodeId}`,
        );
        return;
      }
      if (!toolSupportsStrokeWidth(activeTool)) return;
      updateToolStyle(activeTool, { strokeWidth: width });
    },
    [activeTool, commitDocument, doc, selectedNodeId, updateToolStyle],
  );

  const handleToggleHalo = useCallback(() => {
    if (activeInlineTextDraft) {
      const next: ActiveInlineTextDraft = {
        ...activeInlineTextDraft,
        halo: !activeInlineTextDraft.halo,
        touchedHalo: true,
      };
      inlineTextDraftRef.current = next;
      setInlineTextDraft(next);
      return;
    }
    if (selectedNodeId && doc.nodes[selectedNodeId]) {
      const existing = doc.nodes[selectedNodeId];
      if (!nodeSupportsInk(existing)) return;
      const next = !existing.halo;
      updateToolStyle(getStyleToolForAnnotationNode(existing), { halo: next });
      commitDocument(
        updateAnnotationNode(doc, selectedNodeId, (node) => ({ ...node, halo: next })),
        `halo-${selectedNodeId}`,
      );
      return;
    }
    if (!toolSupportsInk(activeTool)) return;
    const next = !getStyleForTool(toolStylesRef.current, activeTool).halo;
    updateToolStyle(activeTool, { halo: next });
  }, [activeInlineTextDraft, activeTool, commitDocument, doc, selectedNodeId, updateToolStyle]);

  const handleSelectRedactMode = useCallback(
    (mode: RedactMode) => {
      if (selectedNodeId && doc.nodes[selectedNodeId]?.type === "redact") {
        updateToolStyle(mode === "solid" ? "redact" : "blur", { redactMode: mode });
        commitDocument(
          updateAnnotationNode(doc, selectedNodeId, (node) =>
            node.type === "redact" ? { ...node, mode } : node,
          ),
          `redact-mode-${selectedNodeId}`,
        );
        return;
      }
      const targetTool: StyleableStudioTool = mode === "solid" ? "redact" : "blur";
      updateToolStyle(targetTool, { redactMode: mode });
      setPrivacyInspectorOpen(false);
      if (selectedNodeId !== null) {
        setSelectedNodeId(null);
      }
      if (activeTool !== targetTool) {
        setActiveTool(targetTool);
      }
    },
    [activeTool, commitDocument, doc, selectedNodeId, updateToolStyle],
  );

  const handleSetFramePreset = useCallback(
    (preset: FramePresetId) => {
      if (preset !== "none") {
        setLastFramePreset(preset);
      } else {
        setFramePickerOpen(false);
      }
      commitDocument(setDocumentBackdrop(doc, preset));
    },
    [commitDocument, doc],
  );

  const handleToggleFrame = useCallback(() => {
    setPrivacyInspectorOpen(false);
    if (framePickerOpen) {
      setFramePickerOpen(false);
      return;
    }
    setFramePickerOpen(true);
    if (doc.backdrop.preset === "none") {
      const target = lastFramePreset !== "none" ? lastFramePreset : "pr-compact";
      commitDocument(setDocumentBackdrop(doc, target));
    }
  }, [commitDocument, doc, framePickerOpen, lastFramePreset]);

  const handleResetCrop = useCallback(() => {
    commitDocument(
      setDocumentCrop(doc, {
        x: 0,
        y: 0,
        width: doc.source.width,
        height: doc.source.height,
      }),
    );
  }, [commitDocument, doc]);

  const handleClearCutouts = useCallback(() => {
    if (!doc.cutouts || doc.cutouts.length === 0) return;
    commitDocument(clearCutoutStrips(doc));
  }, [commitDocument, doc]);

  const handleSelectLoupeMagnification = useCallback(
    (mag: number) => {
      setLoupeMagnification(mag);
      if (selectedNodeId && doc.nodes[selectedNodeId]?.type === "loupe") {
        commitDocument(
          updateAnnotationNode(doc, selectedNodeId, (node) =>
            node.type === "loupe" ? { ...node, magnification: mag } : node,
          ),
          `loupe-mag-${selectedNodeId}`,
        );
      }
    },
    [commitDocument, doc, selectedNodeId],
  );

  const handleSelectLoupeShape = useCallback(
    (shape: LoupeShape) => {
      setLoupeShape(shape);
      if (selectedNodeId && doc.nodes[selectedNodeId]?.type === "loupe") {
        commitDocument(
          updateAnnotationNode(doc, selectedNodeId, (node) =>
            node.type === "loupe" ? { ...node, shape } : node,
          ),
          `loupe-shape-${selectedNodeId}`,
        );
      }
    },
    [commitDocument, doc, selectedNodeId],
  );

  const handleUpdateSelectedImageNode = useCallback(
    (
      patch: Partial<Pick<ImageOverlayAnnotationNode, "opacity" | "borderRadius" | "shadow">>,
      coalescePrefix: string,
    ) => {
      if (!selectedNodeId || doc.nodes[selectedNodeId]?.type !== "image") return;
      commitDocument(
        updateAnnotationNode(doc, selectedNodeId, (node) =>
          node.type === "image" ? { ...node, ...patch } : node,
        ),
        `${coalescePrefix}-${selectedNodeId}`,
      );
    },
    [commitDocument, doc, selectedNodeId],
  );

  const insertImageOverlay = useCallback(
    (dataUrl: string, naturalWidth: number, naturalHeight: number, expectedItemId?: string) => {
      if (!mountedRef.current) return false;
      if (expectedItemId && loadedItemIdRef.current !== expectedItemId) return false;
      const currentDoc = historyRef.current.present;
      const crop = getEffectiveCropRect(currentDoc);
      const cutoutLayout = computeCutoutLayout(crop, currentDoc.cutouts);
      const maxW = Math.max(64, cutoutLayout.effectiveWidth * 0.48);
      const maxH = Math.max(64, cutoutLayout.effectiveHeight * 0.48);
      const aspect = Math.max(0.1, naturalWidth / Math.max(1, naturalHeight));
      let width = Math.min(naturalWidth, maxW);
      let height = width / aspect;
      if (height > maxH) {
        height = maxH;
        width = height * aspect;
      }
      width = Math.max(48, Math.round(width));
      height = Math.max(48, Math.round(height));
      const centerX = mapCutoutCoordToSource(cutoutLayout.effectiveWidth / 2, cutoutLayout.slicesX);
      const centerY = mapCutoutCoordToSource(
        cutoutLayout.effectiveHeight / 2,
        cutoutLayout.slicesY,
      );
      const suffix =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID().slice(0, 8)
          : Math.random().toString(36).slice(2, 8);
      const node: ImageOverlayAnnotationNode = {
        id: `image-${suffix}`,
        type: "image",
        ink: "obsidian",
        strokeWidth: 2,
        halo: false,
        rect: {
          x: Math.round(centerX - width / 2),
          y: Math.round(centerY - height / 2),
          width,
          height,
        },
        dataUrl,
        borderRadius: 10,
        opacity: 1,
        shadow: true,
      };
      commitDocument(addAnnotationNode(currentDoc, node));
      setSelectedNodeId(node.id);
      setActiveTool("select");
      setFramePickerOpen(false);
      setPrivacyInspectorOpen(false);
      return true;
    },
    [commitDocument],
  );

  const handlePasteImageOverlay = useCallback(async () => {
    if (!window.desktop) {
      toast.error("请在 Electron 桌面端中粘贴剪贴板图片");
      return;
    }
    const targetItemId = item.id;
    try {
      const res = await window.desktop.studio.readClipboardImageDataUrl();
      if (!mountedRef.current || loadedItemIdRef.current !== targetItemId) return;
      if (!res.ok || !res.dataUrl || !res.width || !res.height) {
        toast(res.error ?? "剪贴板中没有可粘贴的图片");
        return;
      }
      if (insertImageOverlay(res.dataUrl, res.width, res.height, targetItemId)) {
        toast.success("已粘贴图片贴纸，可拖拽调整位置和大小");
      }
    } catch {
      if (mountedRef.current && loadedItemIdRef.current === targetItemId) {
        toast.error("读取剪贴板图片失败");
      }
    }
  }, [insertImageOverlay, item.id]);

  const handleOverlayFileChange = useCallback(
    (event: ReactChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.target.value = "";
      if (!file) return;
      if (!file.type.startsWith("image/")) {
        toast.error("仅支持插入 PNG、JPEG、WebP 或 GIF 图片");
        return;
      }
      if (file.size > 12 * 1024 * 1024) {
        toast.error("单张图片贴纸不能超过 12 MB");
        return;
      }
      const targetItemId = item.id;
      const reader = new FileReader();
      reader.addEventListener(
        "load",
        () => {
          if (!mountedRef.current || loadedItemIdRef.current !== targetItemId) return;
          const dataUrl = typeof reader.result === "string" ? reader.result : null;
          if (!dataUrl || !dataUrl.startsWith("data:image/")) {
            toast.error("读取图片文件失败");
            return;
          }
          const img = new Image();
          img.addEventListener(
            "load",
            () => {
              if (!mountedRef.current || loadedItemIdRef.current !== targetItemId) return;
              if (
                insertImageOverlay(
                  dataUrl,
                  img.naturalWidth || 240,
                  img.naturalHeight || 240,
                  targetItemId,
                )
              ) {
                toast.success("已插入图片贴纸");
              }
            },
            { once: true },
          );
          img.addEventListener(
            "error",
            () => {
              if (!mountedRef.current || loadedItemIdRef.current !== targetItemId) return;
              toast.error("图片格式无法解析");
            },
            { once: true },
          );
          img.src = dataUrl;
        },
        { once: true },
      );
      reader.addEventListener(
        "error",
        () => {
          if (!mountedRef.current || loadedItemIdRef.current !== targetItemId) return;
          toast.error("读取图片文件失败");
        },
        { once: true },
      );
      reader.readAsDataURL(file);
    },
    [insertImageOverlay, item.id],
  );

  const handleApplyCandidate = useCallback(
    (candidateId: string) => {
      const candidate = privacyCandidates.find((c) => c.id === candidateId);
      if (!candidate) return;
      commitDocument(addAnnotationNode(doc, buildAutoRedactNode(candidate)));
      setPrivacyCandidates((prev) => prev.filter((c) => c.id !== candidateId));
      toast.success(`已遮罩 ${candidate.label}`);
    },
    [commitDocument, doc, privacyCandidates],
  );

  const handleDismissCandidate = useCallback((candidateId: string) => {
    setPrivacyCandidates((prev) => prev.filter((c) => c.id !== candidateId));
  }, []);

  const handleApplyAllCandidates = useCallback(() => {
    if (privacyCandidates.length === 0) return;
    let nextDoc = doc;
    for (const candidate of privacyCandidates) {
      nextDoc = addAnnotationNode(nextDoc, buildAutoRedactNode(candidate));
    }
    const count = privacyCandidates.length;
    commitDocument(nextDoc);
    setPrivacyCandidates([]);
    toast.success(`已一键遮罩全部 ${count} 处敏感信息`);
  }, [commitDocument, doc, privacyCandidates]);

  const handleRunAutoRedact = useCallback(async () => {
    setFramePickerOpen(false);
    setPrivacyInspectorOpen(true);
    if (!window.desktop) {
      toast.error("自动脱敏需要 Electron 本地 Vision OCR 引擎");
      return;
    }
    if (scanningPrivacy) return;
    setScanningPrivacy(true);
    try {
      const res = await window.desktop.ocr.recognizeItem(item.id, appPreferences.defaultOcrMode);
      if (!res.ok) {
        toast.error(res.error ?? "本地 Vision OCR 暂不可用");
        return;
      }

      const enabledCategories = new Set(appPreferences.enabledPrivacyCategories);
      const detected = findSensitiveRectsInOcrLines(
        res.lines,
        doc.source.width,
        doc.source.height,
      ).filter((cand) => enabledCategories.has(cand.category));
      const existingRedacts: Rect[] = [];
      for (const id of doc.nodeOrder) {
        const node = doc.nodes[id];
        if (node?.type === "redact") existingRedacts.push(node.rect);
      }

      const fresh: PrivacyCandidate[] = detected
        .filter((cand) => !existingRedacts.some((rect) => rectsMostlyOverlap(cand.rect, rect)))
        .map((cand) => ({
          id: cand.id,
          label: cand.label,
          matchedText: cand.matchedText,
          rect: cand.rect,
        }));

      setPrivacyCandidates(fresh);
      if (fresh.length > 0) {
        toast.warning(`检测到 ${fresh.length} 处疑似敏感信息，可点击标签或一键脱敏`);
      } else {
        toast.success("本地隐私扫描完成：未发现未遮罩的密钥或敏感字段");
      }
    } finally {
      setScanningPrivacy(false);
    }
  }, [
    appPreferences.defaultOcrMode,
    appPreferences.enabledPrivacyCategories,
    doc.nodeOrder,
    doc.nodes,
    doc.source.height,
    doc.source.width,
    item.id,
    scanningPrivacy,
  ]);

  const handleBurnInRedactions = useCallback(async () => {
    if (!window.desktop || !loadedImage || !hasPendingRedactions || burningIn) return;
    setBurningIn(true);
    pendingSaveRef.current = null;
    saveSeqRef.current += 1;
    setSaving(false);
    try {
      const burnedIds = collectBurnInNodeIds(doc, getAnnotationNodeBounds);
      const burnedRawBytes = await exportBurnedRawPngBytes(loadedImage, doc, burnedIds);
      const burnedDoc = stripBurnedNodes(doc, burnedIds);
      const res = await window.desktop.studio.burnInRedactions(item.id, burnedDoc, burnedRawBytes);
      if (!res.ok) {
        toast.error("烧录脱敏像素失败");
        return;
      }

      pendingSaveRef.current = null;
      inlineTextDraftRef.current = null;
      setInlineTextDraft(null);
      setHistory(createDocumentHistory(burnedDoc));
      setSelectedNodeId(null);
      setPrivacyCandidates([]);
      setImageReloadToken((n) => n + 1);
      const needsCompositeRerender =
        burnedDoc.nodeOrder.length > 0 ||
        burnedDoc.backdrop.preset !== "none" ||
        (burnedDoc.cutouts?.length ?? 0) > 0 ||
        burnedDoc.cropRect.x > 0 ||
        burnedDoc.cropRect.y > 0 ||
        burnedDoc.cropRect.width < burnedDoc.source.width ||
        burnedDoc.cropRect.height < burnedDoc.source.height;
      if (needsCompositeRerender) {
        setSaveTick((n) => n + 1);
      } else {
        lastSavedTickRef.current = 0;
        setSaveTick(0);
      }
      if (res.item) {
        onDocumentSaved?.(res.item);
      }
      toast.success("已彻底烧录脱敏像素，原始像素不可恢复");
    } finally {
      setBurningIn(false);
    }
  }, [burningIn, doc, hasPendingRedactions, item.id, loadedImage, onDocumentSaved]);

  const renderForAction = useCallback(
    async (scaleChoice: ExportOptions["scale"]): Promise<Uint8Array | null> => {
      if (!loadedImage) return null;
      return exportDocumentToPngBytes(loadedImage, doc, {
        scale: scaleChoice,
        includeBackdrop: true,
      });
    },
    [doc, loadedImage],
  );

  const handleCopyImage = useCallback(
    async (mode: "standard" | "ai-1568" = "standard") => {
      if (!window.desktop) return;
      const targetScale: ExportOptions["scale"] = mode === "ai-1568" ? "ai-1568" : exportScale;
      const bytes = await renderForAction(targetScale);
      if (!bytes) return;
      const res = await window.desktop.studio.copyBytes(bytes);
      if (res.ok) {
        setCopiedFlash(true);
        if (copiedTimerRef.current !== null) {
          window.clearTimeout(copiedTimerRef.current);
        }
        copiedTimerRef.current = window.setTimeout(() => setCopiedFlash(false), 1600);
        const layout = computeBackdropLayout(doc, true);
        const resolvedScale = resolveExportScale(doc, {
          scale: targetScale,
          includeBackdrop: true,
        });
        const outW = Math.round(layout.canvasWidth * resolvedScale);
        const outH = Math.round(layout.canvasHeight * resolvedScale);
        toast.success(
          targetScale === "ai-1568"
            ? `已复制给 AI (${outW} × ${outH} · ≤1568px)`
            : `已复制合成图像 (${outW} × ${outH})`,
        );
        if (hasPendingRedactions && appPreferences.remindBurnInRedactions) {
          toast.warning("当前截图含未烧录脱敏层，原图仍保留在历史工程中", {
            action: {
              label: "永久烧录",
              onClick: () => void handleBurnInRedactions(),
            },
          });
        }
      }
    },
    [
      appPreferences.remindBurnInRedactions,
      doc,
      exportScale,
      handleBurnInRedactions,
      hasPendingRedactions,
      renderForAction,
    ],
  );

  const handleCopyMarkdownPath = useCallback(async () => {
    if (!window.desktop) return;
    const bytes = await renderForAction("original");
    const res = await window.desktop.studio.copyPath(item.id, "markdown", bytes ?? undefined);
    if (res.ok) {
      toast.success("已复制 Markdown 图片引用路径");
    }
  }, [item.id, renderForAction]);

  const handleSavePng = useCallback(async () => {
    if (!window.desktop) return;
    const bytes = await renderForAction(exportScale);
    if (!bytes) return;
    try {
      const res = await window.desktop.studio.saveBytes(bytes, undefined, item.appName);
      if (res.ok && !res.cancelled && res.savedPath) {
        const formatLabel =
          res.format === "jpeg" ||
          (!res.format &&
            (res.savedPath.toLowerCase().endsWith(".jpg") ||
              res.savedPath.toLowerCase().endsWith(".jpeg")))
            ? "JPEG"
            : "PNG";
        toast.success(`已导出 ${formatLabel} 文件`);
        if (hasPendingRedactions && appPreferences.remindBurnInRedactions) {
          toast.warning("原图仍含未烧录脱敏层，建议永久烧录以防历史工程泄漏", {
            action: {
              label: "永久烧录",
              onClick: () => void handleBurnInRedactions(),
            },
          });
        }
      } else if (!res.ok && !res.cancelled) {
        toast.error(res.error ?? "导出图像失败");
      }
    } catch {
      toast.error("导出图像失败");
    }
  }, [
    appPreferences.remindBurnInRedactions,
    exportScale,
    handleBurnInRedactions,
    hasPendingRedactions,
    item.appName,
    renderForAction,
  ]);

  const handlePinCurrent = useCallback(async () => {
    const bytes = await renderForAction("original");
    if (!bytes) return;
    if (onPinCurrent) {
      await onPinCurrent(bytes);
      return;
    }
    const res = await window.desktop?.pin.create(item.id, bytes);
    if (res?.ok) {
      toast.success(res.deduplicated ? "该截图已置顶，已为你高亮定位" : "已钉为置顶悬浮贴图");
    }
  }, [item.id, onPinCurrent, renderForAction]);

  const handleRunOcrAction = useCallback(
    async (mode: "smart" | "code") => {
      if (runningOcr) return;
      const requestItemId = item.id;
      setRunningOcr(true);
      try {
        if (onRunOcr) {
          await onRunOcr(mode);
          return;
        }
        if (!window.desktop) {
          toast.error("OCR 需要 Electron 本地 Vision 引擎");
          return;
        }
        const res = await window.desktop.ocr.recognizeItem(requestItemId, mode);
        if (!mountedRef.current || loadedItemIdRef.current !== requestItemId) {
          return;
        }
        if (!res.ok) {
          toast.error(res.error ?? "OCR 识别失败");
          return;
        }
        const qrCodes = res.qrCodes ?? [];
        const table = res.table ?? null;
        setOcrQrCodes(qrCodes);
        setOcrTable(table);
        const hasText = res.fullText.trim().length > 0;
        if (!hasText && qrCodes.length === 0) {
          toast("画面中未识别到文字或二维码");
          return;
        }
        if (hasText) {
          try {
            await window.desktop.clipboard.writeText(res.fullText);
          } catch {
            if (!mountedRef.current || loadedItemIdRef.current !== requestItemId) {
              return;
            }
            toast.error("复制识别文字失败");
            return;
          }
          if (!mountedRef.current || loadedItemIdRef.current !== requestItemId) {
            return;
          }
          if (table && qrCodes.length > 0) {
            toast.success(
              `已复制识别文字，另识别到 ${table.rowCount}×${table.columnCount} 表格与 ${qrCodes.length} 个二维码`,
            );
          } else if (table) {
            toast.success(`已复制识别文字，另识别到 ${table.rowCount}×${table.columnCount} 表格`);
          } else if (qrCodes.length > 0) {
            toast.success(`已复制识别文字，另发现 ${qrCodes.length} 个二维码`);
          } else {
            toast.success(mode === "code" ? "已提取代码块文字并复制" : "已提取 OCR 文字并复制");
          }
        } else if (qrCodes[0]) {
          try {
            await window.desktop.clipboard.writeText(qrCodes[0].payload);
            if (!mountedRef.current || loadedItemIdRef.current !== requestItemId) {
              return;
            }
            toast.success("已识别二维码内容并复制到剪贴板");
          } catch {
            if (!mountedRef.current || loadedItemIdRef.current !== requestItemId) {
              return;
            }
            toast.error("复制二维码内容失败");
          }
        }
      } catch {
        if (mountedRef.current && loadedItemIdRef.current === requestItemId) {
          toast.error("OCR 识别失败");
        }
      } finally {
        if (mountedRef.current && loadedItemIdRef.current === requestItemId) {
          setRunningOcr(false);
        }
      }
    },
    [item.id, onRunOcr, runningOcr],
  );

  const handleCopyOcrTable = useCallback(
    async (format: "markdown" | "tsv") => {
      if (!window.desktop) {
        toast.error("请在 Electron 桌面端中复制表格");
        return;
      }

      const requestItemId = item.id;
      const writeTable = async (table: OcrTableData) => {
        const content = format === "markdown" ? table.markdown : table.tsv;
        try {
          await window.desktop?.clipboard.writeText(content);
          if (!mountedRef.current || loadedItemIdRef.current !== requestItemId) {
            return;
          }
          toast.success(
            format === "markdown"
              ? `已复制 Markdown 表格（${table.rowCount}×${table.columnCount}）`
              : `已复制 TSV 表格（${table.rowCount}×${table.columnCount}）`,
          );
        } catch {
          if (!mountedRef.current || loadedItemIdRef.current !== requestItemId) {
            return;
          }
          toast.error(format === "markdown" ? "复制 Markdown 表格失败" : "复制 TSV 表格失败");
        }
      };

      if (ocrTable) {
        await writeTable(ocrTable);
        return;
      }

      if (runningOcr) return;
      setRunningOcr(true);
      try {
        const res = await window.desktop.ocr.recognizeItem(requestItemId, "smart");
        if (!mountedRef.current || loadedItemIdRef.current !== requestItemId) {
          return;
        }
        if (!res.ok) {
          toast.error(res.error ?? "OCR 识别失败");
          return;
        }
        setOcrQrCodes(res.qrCodes ?? []);
        const detectedTable = res.table ?? null;
        setOcrTable(detectedTable);
        if (!detectedTable) {
          toast("当前图片未识别到结构化表格");
          return;
        }
        await writeTable(detectedTable);
      } catch {
        if (mountedRef.current && loadedItemIdRef.current === requestItemId) {
          toast.error("OCR 识别失败");
        }
      } finally {
        if (mountedRef.current && loadedItemIdRef.current === requestItemId) {
          setRunningOcr(false);
        }
      }
    },
    [item.id, ocrTable, runningOcr],
  );

  // Expose imperative actions for CommandPalette integration
  useImperativeHandle(
    externalCommandRef,
    () => ({
      runAutoRedact: handleRunAutoRedact,
      burnInRedactions: handleBurnInRedactions,
      runOcr: handleRunOcrAction,
      copyOcrTable: handleCopyOcrTable,
      setFramePreset: handleSetFramePreset,
      copyImage: handleCopyImage,
      copyMarkdownPath: handleCopyMarkdownPath,
      savePng: handleSavePng,
      pinCurrent: handlePinCurrent,
      getActiveFramePreset: () => doc.backdrop.preset,
      hasPendingRedactions: () => hasPendingRedactions,
    }),
    [
      doc.backdrop.preset,
      handleBurnInRedactions,
      handleCopyImage,
      handleCopyMarkdownPath,
      handleCopyOcrTable,
      handlePinCurrent,
      handleRunAutoRedact,
      handleRunOcrAction,
      handleSavePng,
      handleSetFramePreset,
      hasPendingRedactions,
    ],
  );

  const handleZoomIn = useCallback(() => {
    const next = computeSteppedZoomPercent(effectiveZoomRef.current, "in");
    setZoomMode("manual");
    setManualZoom(next);
  }, []);

  const handleZoomOut = useCallback(() => {
    const next = computeSteppedZoomPercent(effectiveZoomRef.current, "out");
    setZoomMode("manual");
    setManualZoom(next);
  }, []);

  const handleZoomActual = useCallback(() => {
    setZoomMode("manual");
    setManualZoom(100);
  }, []);

  const handleFitToWindow = useCallback(() => {
    setZoomMode("fit");
    viewportRef.current?.scrollTo({ left: 0, top: 0 });
  }, []);

  const syncOverflowEdges = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    const next = computeViewportOverflowEdges({
      scrollLeft: el.scrollLeft,
      scrollTop: el.scrollTop,
      scrollWidth: el.scrollWidth,
      scrollHeight: el.scrollHeight,
      clientWidth: el.clientWidth,
      clientHeight: el.clientHeight,
    });
    setOverflowEdges((prev) => (isSameOverflowState(prev, next) ? prev : next));
  }, []);

  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el) return;

    const measure = () => {
      const width = el.clientWidth;
      const height = el.clientHeight;
      setViewportSize((prev) =>
        prev.width === width && prev.height === height ? prev : { width, height },
      );
      syncOverflowEdges();
    };

    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [syncOverflowEdges]);

  useLayoutEffect(() => {
    syncOverflowEdges();
  }, [
    syncOverflowEdges,
    effectiveZoom,
    canvasLayout.canvasWidth,
    canvasLayout.canvasHeight,
    loadedImage,
    viewportSize.width,
    viewportSize.height,
  ]);

  useEffect(() => {
    if (!overflowEdges.isOverflowing) {
      setSpaceHeld(false);
      if (panSessionRef.current) {
        panSessionRef.current = null;
        setIsPanning(false);
      }
    }
  }, [overflowEdges.isOverflowing]);

  // Hold Space (when canvas overflows) to drag-pan without interfering with text inputs or annotation tools
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code !== "Space" && event.key !== " ") return;
      if (!isOverflowingRef.current) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (
        isEditableElement(event.target) ||
        isInsideMenuOrDialog(event.target) ||
        hasOpenMenuOrDialog()
      ) {
        return;
      }
      if (
        event.target instanceof HTMLElement &&
        event.target.matches(":focus-visible") &&
        event.target.closest("button, a, [role='button'], [role='radio']")
      ) {
        return;
      }
      event.preventDefault();
      if (!event.repeat) {
        setSpaceHeld(true);
      }
    };

    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code !== "Space" && event.key !== " ") return;
      if (spaceHeldRef.current) {
        setSpaceHeld(false);
      }
    };

    const onBlur = () => {
      setSpaceHeld(false);
      panSessionRef.current = null;
      setIsPanning(false);
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  const handleViewportPointerDownCapture = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!isOverflowingRef.current) return;
      const isMiddleButton = event.button === 1;
      const isSpaceDrag = event.button === 0 && spaceHeldRef.current;
      if (!isMiddleButton && !isSpaceDrag) return;
      const el = viewportRef.current;
      if (!el) return;

      event.preventDefault();
      event.stopPropagation();
      panSessionRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startScrollLeft: el.scrollLeft,
        startScrollTop: el.scrollTop,
      };
      try {
        el.setPointerCapture(event.pointerId);
      } catch {
        // Ignore synthetic pointer events without an active pointer ID
      }
      setIsPanning(true);
    },
    [],
  );

  const handleViewportPointerMoveCapture = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const session = panSessionRef.current;
      if (!session || session.pointerId !== event.pointerId) return;
      const el = viewportRef.current;
      if (!el) return;

      event.preventDefault();
      event.stopPropagation();
      el.scrollLeft = session.startScrollLeft - (event.clientX - session.startX);
      el.scrollTop = session.startScrollTop - (event.clientY - session.startY);
      syncOverflowEdges();
    },
    [syncOverflowEdges],
  );

  const endViewportPan = useCallback((pointerId?: number) => {
    const session = panSessionRef.current;
    if (!session) return;
    if (pointerId !== undefined && session.pointerId !== pointerId) return;
    panSessionRef.current = null;
    setIsPanning(false);
    const el = viewportRef.current;
    if (el && el.hasPointerCapture(session.pointerId)) {
      try {
        el.releasePointerCapture(session.pointerId);
      } catch {
        // Ignore if pointer capture already ended
      }
    }
  }, []);

  const handleViewportPointerUpCapture = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!panSessionRef.current || panSessionRef.current.pointerId !== event.pointerId) return;
      event.preventDefault();
      event.stopPropagation();
      endViewportPan(event.pointerId);
    },
    [endViewportPan],
  );

  // Studio keyboard shortcuts (bound on document so Esc resolves before App window listener)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const editable = isEditableElement(event.target);
      const key = event.key.toLowerCase();
      const mod = event.metaKey || event.ctrlKey;

      if (mod) {
        if (key === "k") {
          event.preventDefault();
          onOpenCommandPalette();
          return;
        }
        if (editable || isInsideMenuOrDialog(event.target) || hasOpenMenuOrDialog()) return;

        if (key === "z" && event.shiftKey) {
          event.preventDefault();
          handleRedo();
          return;
        }
        if (key === "z") {
          event.preventDefault();
          handleUndo();
          return;
        }
        if (key === "c" && event.altKey) {
          event.preventDefault();
          void handleCopyMarkdownPath();
          return;
        }
        if (key === "c" && event.shiftKey) {
          event.preventDefault();
          void handleCopyImage("ai-1568");
          return;
        }
        if (key === "c") {
          event.preventDefault();
          void handleCopyImage("standard");
          return;
        }
        if (key === "v" && !event.shiftKey && !event.altKey) {
          event.preventDefault();
          void handlePasteImageOverlay();
          return;
        }
        if (key === "s") {
          event.preventDefault();
          void handleSavePng();
          return;
        }
        if (key === "p") {
          event.preventDefault();
          void handlePinCurrent();
          return;
        }
        if (key === "x" && event.shiftKey) {
          event.preventDefault();
          void handleRunAutoRedact();
          return;
        }
        if (key === "=" || key === "+") {
          event.preventDefault();
          handleZoomIn();
          return;
        }
        if (key === "-") {
          event.preventDefault();
          handleZoomOut();
          return;
        }
        if (key === "0") {
          event.preventDefault();
          handleZoomActual();
          return;
        }
        if (key === "9") {
          event.preventDefault();
          handleFitToWindow();
          return;
        }
        return;
      }

      if (editable || isInsideMenuOrDialog(event.target) || hasOpenMenuOrDialog() || event.altKey) {
        return;
      }

      if (event.key === "Escape") {
        if (selectedNodeId !== null || framePickerOpen || privacyInspectorOpen) {
          event.preventDefault();
          setSelectedNodeId(null);
          setFramePickerOpen(false);
          setPrivacyInspectorOpen(false);
        }
        return;
      }

      switch (key) {
        case "v":
          handleSelectTool("select");
          return;
        case "c":
          handleSelectTool("crop");
          return;
        case "a":
          handleSelectTool("arrow");
          return;
        case "l":
          handleSelectTool("line");
          return;
        case "r":
          handleSelectTool("rect");
          return;
        case "o":
          handleSelectTool("ellipse");
          return;
        case "p":
          handleSelectTool("freehand");
          return;
        case "t":
          handleSelectTool("text");
          return;
        case "b":
          handleSelectTool("blur");
          return;
        case "x":
          handleSelectTool("redact");
          return;
        case "h":
          handleSelectTool("highlight");
          return;
        case "n":
          handleSelectTool("step");
          return;
        case "s":
          handleSelectTool("spotlight");
          return;
        case "g":
          handleSelectTool("loupe");
          return;
        case "k":
          handleSelectTool("cutout");
          return;
        case "i":
          overlayFileInputRef.current?.click();
          return;
        case "f":
          handleToggleFrame();
          return;
        case "[": {
          const idx = STROKE_WIDTH_PRESETS.findIndex((p) => p.value === effectiveStrokeWidth);
          const nextPreset = STROKE_WIDTH_PRESETS[idx === -1 ? 0 : Math.max(0, idx - 1)];
          if (nextPreset) handleSelectStrokeWidth(nextPreset.value);
          return;
        }
        case "]": {
          const idx = STROKE_WIDTH_PRESETS.findIndex((p) => p.value === effectiveStrokeWidth);
          const nextPreset =
            STROKE_WIDTH_PRESETS[
              idx === -1
                ? STROKE_WIDTH_PRESETS.length - 1
                : Math.min(STROKE_WIDTH_PRESETS.length - 1, idx + 1)
            ];
          if (nextPreset) handleSelectStrokeWidth(nextPreset.value);
          return;
        }
        default: {
          if (key >= "1" && key <= "7") {
            const inkSpec = ANNOTATION_INKS[Number(key) - 1];
            if (inkSpec) handleSelectInk(inkSpec.id);
          }
        }
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [
    effectiveStrokeWidth,
    framePickerOpen,
    handleCopyImage,
    handleCopyMarkdownPath,
    handleFitToWindow,
    handlePasteImageOverlay,
    handlePinCurrent,
    handleRedo,
    handleRunAutoRedact,
    handleSavePng,
    handleSelectInk,
    handleSelectStrokeWidth,
    handleSelectTool,
    handleToggleFrame,
    handleUndo,
    handleZoomActual,
    handleZoomIn,
    handleZoomOut,
    onOpenCommandPalette,
    selectedNodeId,
  ]);

  // Derived display dimensions for Bottom Status Rail
  const outputDimensions = useMemo(() => {
    const scale = resolveExportScale(doc, { scale: exportScale, includeBackdrop: true });
    const width = Math.max(1, Math.round(canvasLayout.canvasWidth * scale));
    const height = Math.max(1, Math.round(canvasLayout.canvasHeight * scale));
    const scaleLabel = exportScale === "ai-1568" ? "AI" : `${Number(scale.toFixed(1))}x`;
    return { width, height, scaleLabel };
  }, [canvasLayout.canvasHeight, canvasLayout.canvasWidth, doc, exportScale]);

  const showPrivacyContext =
    !framePickerOpen &&
    (activeTool === "blur" ||
      activeTool === "redact" ||
      selectedNode?.type === "redact" ||
      privacyInspectorOpen);
  const showCropContext = !framePickerOpen && !showPrivacyContext && activeTool === "crop";
  const showCutoutContext = !framePickerOpen && !showPrivacyContext && activeTool === "cutout";
  const showImageContext =
    !framePickerOpen &&
    !showPrivacyContext &&
    !showCropContext &&
    !showCutoutContext &&
    selectedNode?.type === "image";
  const showLoupeContext =
    !framePickerOpen &&
    !showPrivacyContext &&
    !showCropContext &&
    !showCutoutContext &&
    !showImageContext &&
    (selectedNode ? selectedNode.type === "loupe" : activeTool === "loupe");
  const showSelectIdleContext =
    !framePickerOpen &&
    !showPrivacyContext &&
    !showCutoutContext &&
    activeTool === "select" &&
    selectedNode === null;
  const showTextContext =
    !framePickerOpen &&
    !showPrivacyContext &&
    !showCropContext &&
    !showCutoutContext &&
    !showImageContext &&
    !showLoupeContext &&
    !showSelectIdleContext &&
    (selectedNode ? selectedNode.type === "text" : activeTool === "text");
  const effectiveLoupeMag =
    selectedNode?.type === "loupe" ? selectedNode.magnification : loupeMagnification;
  const effectiveLoupeShape = selectedNode?.type === "loupe" ? selectedNode.shape : loupeShape;
  const cutoutCount = doc.cutouts?.length ?? 0;

  const undoPortalContent = (
    <>
      <Separator orientation="vertical" className="mx-0.5 h-4 shrink-0" />
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="icon-xs"
              className="size-7 shrink-0"
              aria-label="撤销"
              disabled={!canUndo(history)}
              onClick={handleUndo}
            >
              <Undo2Icon className="size-3.5" />
            </Button>
          }
        />
        <TooltipContent>
          <span>撤销</span>
          <Kbd>{formatKey("CommandOrControl+Z")}</Kbd>
        </TooltipContent>
      </Tooltip>

      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="icon-xs"
              className="size-7 shrink-0"
              aria-label="重做"
              disabled={!canRedo(history)}
              onClick={handleRedo}
            >
              <Redo2Icon className="size-3.5" />
            </Button>
          }
        />
        <TooltipContent>
          <span>重做</span>
          <Kbd>{formatKey("CommandOrControl+Shift+Z")}</Kbd>
        </TooltipContent>
      </Tooltip>
    </>
  );

  const centerContextContent = (
    <div
      className="flex h-7.5 max-w-full items-center gap-1.5 overflow-x-auto rounded-lg border bg-background px-2 whitespace-nowrap [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      style={{ WebkitAppRegion: "no-drag" } as CSSProperties}
    >
      {framePickerOpen ? (
        <>
          <span className="hidden text-[11px] text-muted-foreground min-[920px]:inline">
            包装预设
          </span>
          <div className="flex shrink-0 items-center gap-0.5 rounded-md bg-muted p-0.5">
            {FRAME_QUICK_OPTIONS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                onClick={() => handleSetFramePreset(preset.id)}
                className={cn(
                  "h-5.5 shrink-0 rounded-sm px-2 text-[11px] font-medium whitespace-nowrap transition-colors",
                  doc.backdrop.preset === preset.id
                    ? "bg-card text-foreground shadow-[var(--shadow-btn-secondary)]"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {preset.label}
              </button>
            ))}
          </div>
        </>
      ) : showPrivacyContext ? (
        <>
          <div className="flex shrink-0 items-center gap-0.5 rounded-md bg-muted p-0.5">
            {REDACT_MODE_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => handleSelectRedactMode(opt.id)}
                className={cn(
                  "h-5.5 shrink-0 rounded-sm px-2 text-[11px] font-medium whitespace-nowrap transition-colors",
                  effectiveRedactMode === opt.id
                    ? "bg-card text-foreground shadow-[var(--shadow-btn-secondary)]"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <Separator orientation="vertical" className="h-3.5 shrink-0" />

          {privacyCandidates.length > 0 ? (
            <Button
              size="xs"
              variant="outline"
              onClick={handleApplyAllCandidates}
              className="h-5.5 border-warning/60 bg-warning-soft px-2 text-[11px] text-warning hover:bg-warning-soft/80 hover:text-warning"
            >
              <ShieldAlertIcon data-icon="inline-start" className="size-3" />
              应用全部 ({privacyCandidates.length})
            </Button>
          ) : (
            <Button
              size="xs"
              variant="outline"
              disabled={scanningPrivacy}
              onClick={() => void handleRunAutoRedact()}
              className="h-5.5 px-2 text-[11px]"
            >
              {scanningPrivacy ? (
                <Loader2Icon data-icon="inline-start" className="size-3 animate-spin" />
              ) : (
                <ShieldAlertIcon data-icon="inline-start" className="size-3 text-warning" />
              )}
              <span>扫描密钥</span>
            </Button>
          )}

          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="xs"
                  variant={hasPendingRedactions ? "destructive" : "outline"}
                  disabled={!hasPendingRedactions || burningIn}
                  onClick={() => void handleBurnInRedactions()}
                  className="h-5.5 px-2 text-[11px]"
                >
                  {burningIn ? (
                    <Loader2Icon data-icon="inline-start" className="size-3 animate-spin" />
                  ) : (
                    <FlameIcon data-icon="inline-start" className="size-3" />
                  )}
                  <span>烧录脱敏</span>
                </Button>
              }
            />
            <TooltipContent>
              {hasPendingRedactions
                ? "彻底烧录脱敏像素，原始像素不可恢复"
                : "先框选或扫描添加脱敏遮罩后再烧录"}
            </TooltipContent>
          </Tooltip>

          {selectedNode?.type === "redact" ? (
            <>
              <Separator orientation="vertical" className="h-3.5 shrink-0" />
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      className="size-5.5 text-muted-foreground hover:text-destructive"
                      aria-label="删除选中脱敏"
                      onClick={() => {
                        commitDocument(removeAnnotationNode(doc, selectedNode.id));
                        setSelectedNodeId(null);
                      }}
                    >
                      <Trash2Icon className="size-3.5" />
                    </Button>
                  }
                />
                <TooltipContent>
                  <span>删除选中</span>
                  <Kbd>⌫</Kbd>
                </TooltipContent>
              </Tooltip>
            </>
          ) : null}
        </>
      ) : showCropContext ? (
        <>
          <span className="hidden text-[11px] text-muted-foreground min-[860px]:inline">
            拖拽画布裁切区域（非破坏性）
          </span>
          <Separator orientation="vertical" className="hidden h-3.5 shrink-0 min-[860px]:block" />
          <Button
            size="xs"
            variant="outline"
            disabled={!isCropped}
            onClick={handleResetCrop}
            className="h-5.5 px-2 text-[11px]"
          >
            <RotateCcwIcon data-icon="inline-start" className="size-3" />
            重置裁切
          </Button>
        </>
      ) : showCutoutContext ? (
        <>
          <div className="flex shrink-0 items-center gap-0.5 rounded-md bg-muted p-0.5">
            {CUTOUT_AXIS_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setCutoutAxis(opt.id)}
                className={cn(
                  "h-5.5 shrink-0 rounded-sm px-2 text-[11px] font-medium whitespace-nowrap transition-colors",
                  cutoutAxis === opt.id
                    ? "bg-card text-foreground shadow-[var(--shadow-btn-secondary)]"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <Separator orientation="vertical" className="h-3.5 shrink-0" />
          <div className="flex shrink-0 items-center gap-0.5 rounded-md bg-muted p-0.5">
            {CUTOUT_SEAM_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setCutoutSeamStyle(opt.id)}
                className={cn(
                  "h-5.5 shrink-0 rounded-sm px-1.5 text-[11px] font-medium whitespace-nowrap transition-colors",
                  cutoutSeamStyle === opt.id
                    ? "bg-card text-foreground shadow-[var(--shadow-btn-secondary)]"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>
          {cutoutCount > 0 ? (
            <>
              <Separator orientation="vertical" className="h-3.5 shrink-0" />
              <Button
                size="xs"
                variant="outline"
                onClick={handleClearCutouts}
                className="h-5.5 px-2 text-[11px]"
              >
                <RotateCcwIcon data-icon="inline-start" className="size-3" />
                清除裁除 ({cutoutCount})
              </Button>
            </>
          ) : null}
        </>
      ) : showImageContext && selectedNode?.type === "image" ? (
        <>
          <span className="text-[10.5px] text-muted-foreground">透明度</span>
          <div className="flex shrink-0 items-center gap-0.5 rounded-md bg-muted p-0.5">
            {IMAGE_OPACITY_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() =>
                  handleUpdateSelectedImageNode({ opacity: opt.value }, "image-opacity")
                }
                className={cn(
                  "h-5.5 shrink-0 rounded-sm px-1.5 font-mono text-[11px] font-medium transition-colors",
                  Math.abs(selectedNode.opacity - opt.value) < 0.05
                    ? "bg-card text-foreground shadow-[var(--shadow-btn-secondary)]"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <Separator orientation="vertical" className="h-3.5 shrink-0" />
          <div className="flex shrink-0 items-center gap-0.5 rounded-md bg-muted p-0.5">
            {IMAGE_RADIUS_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() =>
                  handleUpdateSelectedImageNode({ borderRadius: opt.value }, "image-radius")
                }
                className={cn(
                  "h-5.5 shrink-0 rounded-sm px-1.5 text-[11px] font-medium transition-colors",
                  selectedNode.borderRadius === opt.value
                    ? "bg-card text-foreground shadow-[var(--shadow-btn-secondary)]"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <Separator orientation="vertical" className="h-3.5 shrink-0" />
          <button
            type="button"
            onClick={() =>
              handleUpdateSelectedImageNode({ shadow: !selectedNode.shadow }, "image-shadow")
            }
            className={cn(
              "inline-flex h-5.5 shrink-0 items-center gap-1 rounded-sm px-1.5 text-[11px] font-medium whitespace-nowrap transition-colors",
              selectedNode.shadow
                ? "bg-signal-soft text-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <CheckIcon className="size-3 shrink-0" />
            <span>阴影</span>
          </button>
          <Separator orientation="vertical" className="h-3.5 shrink-0" />
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="size-5.5 text-muted-foreground hover:text-destructive"
                  aria-label="删除选中贴纸"
                  onClick={() => {
                    commitDocument(removeAnnotationNode(doc, selectedNode.id));
                    setSelectedNodeId(null);
                  }}
                >
                  <Trash2Icon className="size-3.5" />
                </Button>
              }
            />
            <TooltipContent>
              <span>删除选中</span>
              <Kbd>⌫</Kbd>
            </TooltipContent>
          </Tooltip>
        </>
      ) : showSelectIdleContext ? (
        <>
          <span className="max-w-44 truncate text-xs font-medium text-foreground">
            {item.appName || "截图"}
          </span>
          <span className="text-border">·</span>
          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
            {outputDimensions.width}×{outputDimensions.height} @{outputDimensions.scaleLabel}
          </span>
          {privacyCandidates.length > 0 ? (
            <>
              <Separator orientation="vertical" className="h-3.5 shrink-0" />
              <Button
                size="xs"
                variant="outline"
                onClick={handleApplyAllCandidates}
                className="h-5.5 border-warning/60 bg-warning-soft px-2 text-[11px] text-warning hover:bg-warning-soft/80 hover:text-warning"
              >
                <ShieldAlertIcon data-icon="inline-start" className="size-3" />
                应用脱敏 ({privacyCandidates.length})
              </Button>
            </>
          ) : null}
          {hasPendingRedactions ? (
            <>
              <Separator orientation="vertical" className="h-3.5 shrink-0" />
              <Button
                size="xs"
                variant="destructive"
                disabled={burningIn}
                onClick={() => void handleBurnInRedactions()}
                className="h-5.5 px-2 text-[11px]"
              >
                {burningIn ? (
                  <Loader2Icon data-icon="inline-start" className="size-3 animate-spin" />
                ) : (
                  <FlameIcon data-icon="inline-start" className="size-3" />
                )}
                烧录脱敏
              </Button>
            </>
          ) : null}
        </>
      ) : (
        <>
          {/* 7 Domain B --ink-* Swatches (1-7 keys) */}
          {showLoupeContext ? (
            <>
              <div className="flex shrink-0 items-center gap-0.5 rounded-md bg-muted p-0.5">
                {LOUPE_MAG_OPTIONS.map((mag) => (
                  <button
                    key={mag}
                    type="button"
                    onClick={() => handleSelectLoupeMagnification(mag)}
                    className={cn(
                      "h-5.5 shrink-0 rounded-sm px-1.5 font-mono text-[11px] font-medium transition-colors",
                      Math.abs(effectiveLoupeMag - mag) < 0.05
                        ? "bg-card text-foreground shadow-[var(--shadow-btn-secondary)]"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {mag}x
                  </button>
                ))}
              </div>
              <Separator orientation="vertical" className="h-3.5 shrink-0" />
              <div className="flex shrink-0 items-center gap-0.5 rounded-md bg-muted p-0.5">
                {LOUPE_SHAPE_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => handleSelectLoupeShape(opt.id)}
                    className={cn(
                      "h-5.5 shrink-0 rounded-sm px-1.5 text-[11px] font-medium transition-colors",
                      effectiveLoupeShape === opt.id
                        ? "bg-card text-foreground shadow-[var(--shadow-btn-secondary)]"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              <Separator orientation="vertical" className="h-3.5 shrink-0" />
            </>
          ) : null}

          {showTextContext ? (
            <span className="text-[10.5px] text-muted-foreground">字色</span>
          ) : null}
          <div
            className="flex shrink-0 items-center gap-1.5"
            role="radiogroup"
            aria-label={showTextContext ? "文字颜色色板" : "标注墨水色板"}
          >
            {ANNOTATION_INKS.map((swatch, index) => {
              const selected = swatch.id === effectiveInk;
              return (
                <Tooltip key={swatch.id}>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        aria-label={`${swatch.label} (${index + 1})`}
                        onMouseDown={showTextContext ? (e) => e.preventDefault() : undefined}
                        onClick={() => handleSelectInk(swatch.id)}
                        className={cn(
                          "size-3.5 shrink-0 rounded-full transition-transform outline-none focus-visible:ring-2 focus-visible:ring-ring active:scale-95",
                          selected && "ring-2 ring-foreground ring-offset-1 ring-offset-background",
                        )}
                        style={{
                          backgroundColor: INK_CSS_VAR[swatch.id],
                          boxShadow: "inset 0 0 0 1px rgba(128, 128, 128, 0.3)",
                        }}
                      />
                    }
                  />
                  <TooltipContent side="bottom" sideOffset={6}>
                    <span>{swatch.label}</span>
                    <Kbd>{index + 1}</Kbd>
                  </TooltipContent>
                </Tooltip>
              );
            })}
          </div>

          <Separator orientation="vertical" className="h-3.5 shrink-0" />

          {showTextContext ? (
            <>
              <span className="text-[10.5px] text-muted-foreground">底色</span>
              <div
                className="flex shrink-0 items-center gap-1.5"
                role="radiogroup"
                aria-label="文字底色色板"
              >
                {TEXT_BACKGROUND_OPTIONS.map((opt) => {
                  const selected = opt.id === effectiveTextBackground;
                  return (
                    <Tooltip key={opt.id}>
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            aria-label={opt.label}
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => handleSelectTextBackground(opt.id)}
                            className={cn(
                              "size-3.5 shrink-0 rounded-full transition-transform outline-none focus-visible:ring-2 focus-visible:ring-ring active:scale-95",
                              selected &&
                                "ring-2 ring-foreground ring-offset-1 ring-offset-background",
                            )}
                            style={
                              opt.id === "none"
                                ? {
                                    backgroundColor: "var(--card)",
                                    backgroundImage:
                                      "linear-gradient(135deg, transparent 43%, var(--destructive) 44%, var(--destructive) 56%, transparent 57%)",
                                    boxShadow: "inset 0 0 0 1px rgba(128, 128, 128, 0.45)",
                                  }
                                : {
                                    backgroundColor:
                                      opt.id === "obsidian"
                                        ? "#0a0a0a"
                                        : opt.id === "chalk"
                                          ? "#fafafa"
                                          : INK_CSS_VAR[opt.id],
                                    boxShadow: "inset 0 0 0 1px rgba(128, 128, 128, 0.35)",
                                  }
                            }
                          />
                        }
                      />
                      <TooltipContent side="bottom" sideOffset={6}>
                        {opt.label}
                      </TooltipContent>
                    </Tooltip>
                  );
                })}
              </div>

              {effectiveTextBackground === "none" ? (
                <>
                  <Separator orientation="vertical" className="h-3.5 shrink-0" />
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={handleToggleHalo}
                    className={cn(
                      "inline-flex h-5.5 shrink-0 items-center gap-1 rounded-sm px-1.5 text-[11px] font-medium whitespace-nowrap transition-colors",
                      effectiveHalo
                        ? "bg-signal-soft text-foreground"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <CheckIcon className="size-3 shrink-0" />
                    <span>护边</span>
                  </button>
                </>
              ) : null}
            </>
          ) : (
            <>
              {/* 3 Stroke Width Presets ([ / ]) */}
              <div className="flex shrink-0 items-center gap-0.5 rounded-md bg-muted p-0.5">
                {STROKE_WIDTH_PRESETS.map((preset) => (
                  <button
                    key={preset.value}
                    type="button"
                    aria-label={`线宽 ${preset.label} (${preset.value}px)`}
                    onClick={() => handleSelectStrokeWidth(preset.value)}
                    className={cn(
                      "h-5.5 shrink-0 rounded-sm px-1.5 text-[11px] font-medium transition-colors",
                      effectiveStrokeWidth === preset.value
                        ? "bg-card text-foreground shadow-[var(--shadow-btn-secondary)]"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>

              <Separator orientation="vertical" className="h-3.5 shrink-0" />

              {/* Auto-Halo Toggle */}
              <button
                type="button"
                onClick={handleToggleHalo}
                className={cn(
                  "inline-flex h-5.5 shrink-0 items-center gap-1 rounded-sm px-1.5 text-[11px] font-medium whitespace-nowrap transition-colors",
                  effectiveHalo
                    ? "bg-signal-soft text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <CheckIcon className="size-3 shrink-0" />
                <span>护边</span>
              </button>
            </>
          )}

          {selectedNode ? (
            <>
              <Separator orientation="vertical" className="h-3.5 shrink-0" />
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      className="size-5.5 text-muted-foreground hover:text-destructive"
                      aria-label="删除选中标注"
                      onClick={() => {
                        commitDocument(removeAnnotationNode(doc, selectedNode.id));
                        setSelectedNodeId(null);
                      }}
                    >
                      <Trash2Icon className="size-3.5" />
                    </Button>
                  }
                />
                <TooltipContent>
                  <span>删除选中</span>
                  <Kbd>⌫</Kbd>
                </TooltipContent>
              </Tooltip>
            </>
          ) : null}

          {privacyCandidates.length > 0 ? (
            <>
              <Separator orientation="vertical" className="h-3.5 shrink-0" />
              <Button
                size="xs"
                variant="outline"
                onClick={handleApplyAllCandidates}
                className="h-5.5 border-warning/60 bg-warning-soft px-2 text-[11px] text-warning hover:bg-warning-soft/80 hover:text-warning"
              >
                <ShieldAlertIcon data-icon="inline-start" className="size-3" />
                脱敏 ({privacyCandidates.length})
              </Button>
            </>
          ) : hasPendingRedactions ? (
            <>
              <Separator orientation="vertical" className="h-3.5 shrink-0" />
              <Button
                size="xs"
                variant="destructive"
                disabled={burningIn}
                onClick={() => void handleBurnInRedactions()}
                className="h-5.5 px-2 text-[11px]"
              >
                {burningIn ? (
                  <Loader2Icon data-icon="inline-start" className="size-3 animate-spin" />
                ) : (
                  <FlameIcon data-icon="inline-start" className="size-3" />
                )}
                烧录
              </Button>
            </>
          ) : null}
        </>
      )}
    </div>
  );

  const rightActionsPortalContent = (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="outline"
              size="xs"
              className="h-7 shrink-0"
              disabled={runningOcr}
              onClick={() => void handleRunOcrAction("smart")}
              aria-label="提取当前图文字 (OCR)"
            >
              {runningOcr ? (
                <Loader2Icon data-icon="inline-start" className="size-3.5 animate-spin" />
              ) : (
                <ScanTextIcon data-icon="inline-start" className="size-3.5" />
              )}
              <span className="hidden min-[960px]:inline">识字</span>
            </Button>
          }
        />
        <TooltipContent>提取当前截图文字并复制 (OCR)</TooltipContent>
      </Tooltip>

      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="outline"
              size="xs"
              className="h-7 shrink-0"
              onClick={() => void handlePinCurrent()}
              aria-label="置顶悬浮贴图"
            >
              <PinIcon data-icon="inline-start" className="size-3.5" />
              <span className="hidden min-[900px]:inline">贴图</span>
            </Button>
          }
        />
        <TooltipContent>
          <span>置顶悬浮贴图</span>
          <Kbd>{formatKey("CommandOrControl+P")}</Kbd>
        </TooltipContent>
      </Tooltip>
    </>
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background text-foreground">
      {/* Portal Scheme B controls cleanly into App.tsx's single 44px unified header */}
      {headerSlots?.undoSlot ? createPortal(undoPortalContent, headerSlots.undoSlot) : null}
      {headerSlots?.centerSlot ? createPortal(centerContextContent, headerSlots.centerSlot) : null}
      {headerSlots?.rightSlot
        ? createPortal(rightActionsPortalContent, headerSlots.rightSlot)
        : null}

      {/* Fallback single inline bar only if StudioEditor is ever mounted without headerSlots */}
      {!headerSlots ? (
        <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b bg-card px-2.5">
          <div className="flex shrink-0 items-center gap-1">{undoPortalContent}</div>
          <div className="flex min-w-0 flex-1 items-center justify-center overflow-hidden">
            {centerContextContent}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">{rightActionsPortalContent}</div>
        </div>
      ) : null}

      {/* Left 44px Vertical Tool Rail + Unobstructed Darkroom Canvas Stage */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <nav
          aria-label="标注与脱敏工具条"
          className="flex w-11 shrink-0 flex-col items-center gap-0.5 overflow-y-auto border-r bg-card py-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {STUDIO_TOOL_GROUPS.map((group, groupIndex) => (
            <div key={group[0]?.id ?? groupIndex} className="flex flex-col items-center gap-0.5">
              {groupIndex > 0 ? <span className="my-1 h-px w-5 shrink-0 bg-border" /> : null}
              {group.map((toolItem) => {
                const Icon = toolItem.icon;
                const active =
                  !framePickerOpen && !privacyInspectorOpen && activeTool === toolItem.id;
                return (
                  <Tooltip key={toolItem.id}>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          aria-pressed={active}
                          aria-label={`${toolItem.label} (${toolItem.keycap})`}
                          onClick={() => handleSelectTool(toolItem.id)}
                          className={cn(
                            "relative inline-flex h-7 w-7.5 shrink-0 items-center justify-center rounded-md border transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                            active
                              ? "border-border bg-secondary text-foreground shadow-[var(--shadow-btn-secondary)]"
                              : "border-transparent text-muted-foreground hover:bg-muted hover:text-foreground",
                          )}
                        >
                          <Icon className="size-3.5 shrink-0" />
                          <span className="pointer-events-none absolute right-0.5 bottom-0 font-mono text-[7.5px] leading-none font-medium text-muted-foreground/75">
                            {toolItem.keycap}
                          </span>
                        </button>
                      }
                    />
                    <TooltipContent side="right">
                      <span>{toolItem.label}</span>
                      <Kbd>{toolItem.keycap}</Kbd>
                    </TooltipContent>
                  </Tooltip>
                );
              })}

              {/* Group 4 tail: Local Auto Privacy Scan Shield */}
              {groupIndex === STUDIO_TOOL_GROUPS.length - 1 ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        disabled={scanningPrivacy}
                        aria-pressed={privacyInspectorOpen}
                        aria-label={`本地自动脱敏扫描 (${formatKey("CommandOrControl+Shift+X")})`}
                        onClick={() => void handleRunAutoRedact()}
                        className={cn(
                          "relative inline-flex h-7 w-7.5 shrink-0 items-center justify-center rounded-md border transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          privacyInspectorOpen
                            ? "border-border bg-secondary text-foreground shadow-[var(--shadow-btn-secondary)]"
                            : privacyCandidates.length > 0
                              ? "border-warning/50 bg-warning-soft text-warning"
                              : "border-transparent text-muted-foreground hover:bg-muted hover:text-foreground",
                        )}
                      >
                        {scanningPrivacy ? (
                          <Loader2Icon className="size-3.5 animate-spin" />
                        ) : doc.burnedInRedactions || redactCount > 0 ? (
                          <ShieldCheckIcon className="size-3.5 text-positive" />
                        ) : (
                          <ShieldAlertIcon
                            className={cn(
                              "size-3.5",
                              privacyCandidates.length > 0
                                ? "text-warning"
                                : "text-muted-foreground",
                            )}
                          />
                        )}
                        {privacyCandidates.length > 0 ? (
                          <span className="pointer-events-none absolute top-0.5 right-0.5 size-1.5 rounded-full bg-warning" />
                        ) : null}
                      </button>
                    }
                  />
                  <TooltipContent side="right">
                    <span>本地自动脱敏扫描</span>
                    <Kbd>{formatKey("CommandOrControl+Shift+X")}</Kbd>
                  </TooltipContent>
                </Tooltip>
              ) : null}
            </div>
          ))}

          <span className="my-1 h-px w-5 shrink-0 bg-border" />

          {/* Group 5: Insert Image Overlay & Backdrop Frame Preset Toggle */}
          <input
            ref={overlayFileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            className="hidden"
            onChange={handleOverlayFileChange}
          />
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-label="插入图片贴纸 (I，或 ⌘V 粘贴)"
                  onClick={() => overlayFileInputRef.current?.click()}
                  className="relative inline-flex h-7 w-7.5 shrink-0 items-center justify-center rounded-md border border-transparent text-muted-foreground transition-colors outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <ImagePlusIcon className="size-3.5 shrink-0" />
                  <span className="pointer-events-none absolute right-0.5 bottom-0 font-mono text-[7.5px] leading-none font-medium text-muted-foreground/75">
                    I
                  </span>
                </button>
              }
            />
            <TooltipContent side="right">
              <span>插入图片贴纸（也支持 {formatKey("CommandOrControl+V")} 粘贴）</span>
              <Kbd>I</Kbd>
            </TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-pressed={framePickerOpen || isFramed}
                  aria-label="衬底展示包装 (F)"
                  onClick={handleToggleFrame}
                  className={cn(
                    "relative inline-flex h-7 w-7.5 shrink-0 items-center justify-center rounded-md border transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    framePickerOpen || isFramed
                      ? "border-border bg-secondary text-foreground shadow-[var(--shadow-btn-secondary)]"
                      : "border-transparent text-muted-foreground hover:bg-muted hover:text-foreground",
                  )}
                >
                  <FrameIcon className="size-3.5 shrink-0" />
                  <span className="pointer-events-none absolute right-0.5 bottom-0 font-mono text-[7.5px] leading-none font-medium text-muted-foreground/75">
                    F
                  </span>
                </button>
              }
            />
            <TooltipContent side="right">
              <span>衬底展示包装</span>
              <Kbd>F</Kbd>
            </TooltipContent>
          </Tooltip>
        </nav>

        {/* Full-Height Unobstructed Dot-Grid Canvas Viewport */}
        <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
          <div
            ref={viewportRef}
            onScroll={syncOverflowEdges}
            onPointerDownCapture={handleViewportPointerDownCapture}
            onPointerMoveCapture={handleViewportPointerMoveCapture}
            onPointerUpCapture={handleViewportPointerUpCapture}
            onPointerCancelCapture={handleViewportPointerUpCapture}
            onLostPointerCapture={() => endViewportPan()}
            className={cn(
              "relative flex min-h-0 min-w-0 flex-1 overflow-auto p-6 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
              isPanning
                ? "cursor-grabbing select-none [&_*]:!cursor-grabbing"
                : spaceHeld && overflowEdges.isOverflowing
                  ? "cursor-grab [&_*]:!cursor-grab"
                  : null,
            )}
            style={{
              backgroundImage: "radial-gradient(var(--dot-grid) 1px, transparent 1px)",
              backgroundSize: "16px 16px",
            }}
          >
            {loadedImage ? (
              <div className="m-auto shrink-0">
                <AnnotationCanvas
                  image={loadedImage}
                  document={doc}
                  activeTool={activeTool}
                  activeInk={activeInk}
                  textBackground={activeTextBackground}
                  strokeWidth={activeStrokeWidth}
                  haloEnabled={activeHalo}
                  redactMode={activeRedactMode}
                  loupeMagnification={loupeMagnification}
                  loupeShape={loupeShape}
                  cutoutAxis={cutoutAxis}
                  cutoutSeamStyle={cutoutSeamStyle}
                  zoom={effectiveZoom}
                  selectedNodeId={selectedNodeId}
                  inlineTextStyle={activeInlineTextDraft}
                  privacyCandidates={privacyCandidates}
                  onSelectNode={setSelectedNodeId}
                  onCommitDocument={commitDocument}
                  onInlineTextEditStart={handleInlineTextEditStart}
                  onInlineTextEditEnd={handleInlineTextEditEnd}
                  onDismissCandidate={handleDismissCandidate}
                  onApplyCandidate={handleApplyCandidate}
                />
              </div>
            ) : (
              <div className="m-auto flex items-center gap-2 rounded-lg border bg-card px-3 py-2 text-xs text-muted-foreground shadow-[var(--shadow-card)]">
                <Loader2Icon className="size-3.5 animate-spin" />
                <span>正在载入高清画布…</span>
              </div>
            )}
          </div>

          {/* Non-blocking directional overflow cues when zoomed past viewport bounds */}
          {overflowEdges.canScrollLeft ? (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 left-0 z-10 flex w-7 items-center justify-start bg-gradient-to-r from-foreground/[0.08] via-foreground/[0.025] to-transparent pl-1 dark:from-black/45 dark:via-black/15"
            >
              <span className="inline-flex size-5 items-center justify-center rounded-full border border-border/60 bg-background/80 text-muted-foreground shadow-xs backdrop-blur-[2px]">
                <ChevronLeftIcon className="size-3" />
              </span>
            </div>
          ) : null}
          {overflowEdges.canScrollRight ? (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 right-0 z-10 flex w-7 items-center justify-end bg-gradient-to-l from-foreground/[0.08] via-foreground/[0.025] to-transparent pr-1 dark:from-black/45 dark:via-black/15"
            >
              <span className="inline-flex size-5 items-center justify-center rounded-full border border-border/60 bg-background/80 text-muted-foreground shadow-xs backdrop-blur-[2px]">
                <ChevronRightIcon className="size-3" />
              </span>
            </div>
          ) : null}
          {overflowEdges.canScrollTop ? (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 top-0 z-10 flex h-6 items-start justify-center bg-gradient-to-b from-foreground/[0.08] via-foreground/[0.025] to-transparent pt-1 dark:from-black/45 dark:via-black/15"
            >
              <span className="inline-flex size-4.5 items-center justify-center rounded-full border border-border/60 bg-background/80 text-muted-foreground shadow-xs backdrop-blur-[2px]">
                <ChevronUpIcon className="size-3" />
              </span>
            </div>
          ) : null}
          {overflowEdges.canScrollBottom ? (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex h-6 items-end justify-center bg-gradient-to-t from-foreground/[0.08] via-foreground/[0.025] to-transparent pb-1 dark:from-black/45 dark:via-black/15"
            >
              <span className="inline-flex size-4.5 items-center justify-center rounded-full border border-border/60 bg-background/80 text-muted-foreground shadow-xs backdrop-blur-[2px]">
                <ChevronDownIcon className="size-3" />
              </span>
            </div>
          ) : null}

          {/* On-Demand Vision Table & QR / Barcode Result Bars */}
          {ocrTable !== null || ocrQrCodes.length > 0 ? (
            <div className="pointer-events-none absolute right-4 bottom-3 left-4 z-20 flex flex-col items-center gap-2">
              {ocrTable !== null ? (
                <div className="pointer-events-auto flex w-full max-w-xl min-w-0 items-center justify-between gap-3 rounded-xl border border-border bg-card px-3 py-2 shadow-[var(--shadow-overlay)]">
                  <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
                    <Table2Icon className="size-3.5 shrink-0 text-primary" />
                    <span className="truncate">
                      识别到表格 ·{" "}
                      <span className="font-mono tabular-nums">{ocrTable.rowCount}</span> 行 ×{" "}
                      <span className="font-mono tabular-nums">{ocrTable.columnCount}</span> 列
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      size="xs"
                      variant="outline"
                      className="h-6 px-2 text-[11px]"
                      onClick={() => void handleCopyOcrTable("markdown")}
                    >
                      <CopyIcon data-icon="inline-start" className="size-3" />
                      复制 Markdown
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      className="h-6 px-2 text-[11px]"
                      onClick={() => void handleCopyOcrTable("tsv")}
                    >
                      复制 TSV
                    </Button>
                    <button
                      type="button"
                      aria-label="关闭表格识别结果"
                      onClick={() => setOcrTable(null)}
                      className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    >
                      <XIcon className="size-3.5" />
                    </button>
                  </div>
                </div>
              ) : null}

              {ocrQrCodes.length > 0 ? (
                <div className="pointer-events-auto flex w-full max-w-xl min-w-0 flex-col gap-1.5 rounded-xl border border-border bg-card px-3 py-2 shadow-[var(--shadow-overlay)]">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                      <QrCodeIcon className="size-3.5 text-primary" />
                      <span className="tabular-nums">
                        识别到 {ocrQrCodes.length} 个二维码 / 条码
                      </span>
                    </div>
                    <button
                      type="button"
                      aria-label="关闭二维码识别结果"
                      onClick={() => setOcrQrCodes([])}
                      className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    >
                      <XIcon className="size-3.5" />
                    </button>
                  </div>
                  <div className="flex max-h-40 flex-col gap-1 overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                    {ocrQrCodes.map((qr, idx) => (
                      <div
                        key={`${qr.symbology}-${idx}-${qr.payload.slice(0, 24)}`}
                        className="flex min-w-0 items-center gap-2 rounded-lg border border-border/70 bg-background px-2 py-1"
                      >
                        <span
                          className="min-w-0 flex-1 truncate font-mono text-[11px] text-foreground"
                          title={qr.payload}
                        >
                          {qr.payload}
                        </span>
                        <Button
                          size="xs"
                          variant="ghost"
                          className="h-6 shrink-0 px-2 text-[11px]"
                          onClick={() => {
                            void (async () => {
                              if (!window.desktop) {
                                toast.error("请在 Electron 桌面端中复制内容");
                                return;
                              }
                              try {
                                await window.desktop.clipboard.writeText(qr.payload);
                                toast.success("已复制二维码内容");
                              } catch {
                                toast.error("复制二维码内容失败");
                              }
                            })();
                          }}
                        >
                          <CopyIcon data-icon="inline-start" className="size-3" />
                          复制
                        </Button>
                        {qr.isUrl ? (
                          <Button
                            size="xs"
                            variant="outline"
                            className="h-6 shrink-0 px-2 text-[11px]"
                            onClick={() => {
                              void (async () => {
                                if (!window.desktop) {
                                  toast.error("请在 Electron 桌面端中打开链接");
                                  return;
                                }
                                try {
                                  const res = await window.desktop.ocr.openQrUrl(qr.payload);
                                  if (!res.ok) {
                                    toast.error(res.error ?? "无法打开该链接");
                                  }
                                } catch {
                                  toast.error("无法打开该链接");
                                }
                              })();
                            }}
                          >
                            <ExternalLinkIcon data-icon="inline-start" className="size-3" />
                            打开链接
                          </Button>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      {/* 36px Bottom Status Rail */}
      <footer className="flex h-9 shrink-0 items-center justify-between gap-2 border-t bg-card px-3">
        {/* Left: Zoom + Fit + Pan Hint + Tabular Dimensions */}
        <div className="flex min-w-0 items-center gap-2">
          <div className="inline-flex h-6 shrink-0 items-center rounded-md border bg-background px-0.5 whitespace-nowrap">
            <button
              type="button"
              aria-label="缩小画布"
              disabled={effectiveZoom <= 25}
              onClick={handleZoomOut}
              className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
            >
              <MinusIcon className="size-3" />
            </button>
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={`实际大小 100% (${formatKey("CommandOrControl+0")})`}
                    onClick={handleZoomActual}
                    className="px-1.5 font-mono text-[11px] font-medium text-foreground tabular-nums hover:text-muted-foreground"
                  >
                    {effectiveZoom}%
                  </button>
                }
              />
              <TooltipContent>
                <span>实际大小 100%</span>
                <Kbd>{formatKey("CommandOrControl+0")}</Kbd>
              </TooltipContent>
            </Tooltip>
            <button
              type="button"
              aria-label="放大画布"
              disabled={effectiveZoom >= 200}
              onClick={handleZoomIn}
              className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
            >
              <PlusIcon className="size-3" />
            </button>
          </div>

          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-pressed={zoomMode === "fit"}
                  aria-label={`适配窗口 (${formatKey("CommandOrControl+9")})`}
                  onClick={handleFitToWindow}
                  className={cn(
                    "inline-flex h-6 shrink-0 items-center gap-1 rounded-md border px-1.5 text-[11px] font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    zoomMode === "fit"
                      ? "border-border bg-secondary text-foreground shadow-[var(--shadow-btn-secondary)]"
                      : "border-transparent text-muted-foreground hover:border-border/60 hover:bg-muted hover:text-foreground",
                  )}
                >
                  <Maximize2Icon className="size-3 shrink-0" />
                  <span>适配</span>
                </button>
              }
            />
            <TooltipContent>
              <span>
                {zoomMode === "fit" ? `已适配窗口 (${fitZoom}%)` : "适配当前窗口完整显示"}
              </span>
              <Kbd>{formatKey("CommandOrControl+9")}</Kbd>
            </TooltipContent>
          </Tooltip>

          {overflowEdges.isOverflowing ? (
            <span
              className={cn(
                "inline-flex h-5.5 shrink-0 items-center gap-1 rounded-md border px-1.5 text-[10px] whitespace-nowrap transition-colors",
                isPanning || spaceHeld
                  ? "border-border bg-secondary text-foreground"
                  : "border-border/70 bg-muted/60 text-muted-foreground",
              )}
              title="可直接使用触控板或滚轮滚动，或按住空格键 / 鼠标中键拖移画布"
            >
              <HandIcon className="size-3 shrink-0" />
              <span>{isPanning ? "拖移画布中" : "可滚动 · 空格拖移"}</span>
            </span>
          ) : null}

          <Separator orientation="vertical" className="h-4 shrink-0" />

          <span className="min-w-0 truncate font-mono text-[11px] text-muted-foreground tabular-nums">
            {outputDimensions.width} × {outputDimensions.height} · @{outputDimensions.scaleLabel} ·{" "}
            {formatBytes(item.byteSize)}
          </span>

          {saving ? (
            <Badge variant="secondary" className="shrink-0 font-mono text-[10px]">
              保存中
            </Badge>
          ) : doc.burnedInRedactions ? (
            <Badge
              variant="positive"
              className="hidden shrink-0 font-mono text-[10px] sm:inline-flex"
            >
              已烧录脱敏
            </Badge>
          ) : null}
        </div>

        {/* Right: Export Scale Switcher + Save PNG + Copy Image */}
        <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
          <div
            role="radiogroup"
            aria-label="导出倍率"
            className="inline-flex shrink-0 rounded-md border bg-muted p-0.5"
          >
            {EXPORT_SCALE_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={exportScale === opt.id}
                onClick={() => setExportScale(opt.id)}
                className={cn(
                  "h-5 shrink-0 rounded-xs px-1.5 font-mono text-[11px] font-medium whitespace-nowrap transition-colors",
                  exportScale === opt.id
                    ? "bg-card text-foreground shadow-[var(--shadow-btn-secondary)]"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <Button size="xs" variant="outline" onClick={() => void handleSavePng()}>
            <DownloadIcon data-icon="inline-start" className="size-3" />
            {appPreferences.exportFormat === "jpeg" ? "保存 JPG" : "保存 PNG"}
            <Kbd>{formatKey("CommandOrControl+S")}</Kbd>
          </Button>

          <Button
            size="xs"
            onClick={() => void handleCopyImage("standard")}
            className={cn(copiedFlash && "bg-positive text-primary-foreground hover:bg-positive")}
          >
            {copiedFlash ? (
              <CheckIcon data-icon="inline-start" className="size-3" />
            ) : (
              <CopyIcon data-icon="inline-start" className="size-3" />
            )}
            {copiedFlash ? "已复制" : "复制图片"}
            <Kbd className="border-current/25 bg-current/15 text-current">
              {formatKey("CommandOrControl+C")}
            </Kbd>
          </Button>
        </div>
      </footer>
    </div>
  );
}
