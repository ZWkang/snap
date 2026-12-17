import {
  addAnnotationNode,
  addCutoutStrip,
  clampRectToBounds,
  computeCutoutLayout,
  getHitTestOrder,
  getInkSpec,
  mapCutoutCoordToSource,
  mapSourceCoordToCutout,
  nextStepNumber,
  normalizeRect,
  removeAnnotationNode,
  removeCutoutStrip,
  setDocumentCrop,
  updateAnnotationNode,
  type AnnotationNode,
  type ArrowAnnotationNode,
  type CutoutAxis,
  type CutoutLayout,
  type CutoutSeamStyle,
  type CutoutStrip,
  type EllipseAnnotationNode,
  type FreehandAnnotationNode,
  type ImageOverlayAnnotationNode,
  type InkTokenId,
  type LineAnnotationNode,
  type LoupeAnnotationNode,
  type LoupeShape,
  type Point,
  type Rect,
  type RectAnnotationNode,
  type RedactAnnotationNode,
  type SnapDocument,
  type SpotlightAnnotationNode,
  type StepCounterAnnotationNode,
  type TextAnnotationNode,
  type TextBackgroundTokenId,
} from "@snap/core";
import { cn } from "@snap/design";
import { RotateCwIcon, ShieldAlertIcon, XIcon } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  ARROW_CURVE_HANDLE_MIN_SCREEN_LEN,
  computeArrowCurveApex,
  computeArrowCurveOffsetFromPoint,
  computeArrowEndpointUpdate,
  computeArrowRotationUpdate,
  computeRotateHandlePosition,
  distanceToArrowShaft,
  normalizeAngleDegrees,
  pointToSegmentDistance,
} from "./arrow-geometry";
import {
  computeBackdropLayout,
  getAnnotationNodeBounds,
  getEffectiveCropRect,
  mapCutoutCenteredRectToSource,
  mapNodeToCutoutSpace,
  renderDocumentToCanvas,
  translateAnnotationNode,
  translateNodeInCutoutSpace,
} from "./render-scene";
import {
  computeHandleResizedNode,
  computeResizeHandlePoint,
  isResizableBoxNode,
  type ResizableBoxNode,
  type ResizeEdge,
  type ResizeHandle,
} from "./shape-resize-geometry";
import {
  TEXT_EDITOR_PLACEHOLDER,
  computeInlineTextEditorGeometry,
  computeTextHitBounds,
  getTextSurfaceSpec,
  getTextTypographySpec,
  resolveTextBackground,
} from "./text-annotation-layout";

export type StudioTool =
  | "select"
  | "crop"
  | "cutout"
  | "arrow"
  | "line"
  | "rect"
  | "ellipse"
  | "freehand"
  | "text"
  | "blur"
  | "redact"
  | "highlight"
  | "step"
  | "spotlight"
  | "loupe";

export interface PrivacyCandidate {
  readonly id: string;
  readonly label: string;
  readonly matchedText: string;
  readonly rect: Rect;
}

export interface InlineTextStyleDraft {
  readonly nodeId: string;
  readonly ink: InkTokenId;
  readonly background: TextBackgroundTokenId;
  readonly halo: boolean;
}

export interface AnnotationCanvasProps {
  readonly image: HTMLImageElement | null;
  readonly document: SnapDocument;
  readonly activeTool: StudioTool;
  readonly activeInk: InkTokenId;
  readonly textBackground: TextBackgroundTokenId;
  readonly strokeWidth: number;
  readonly haloEnabled: boolean;
  readonly redactMode: "solid" | "mosaic" | "blur";
  readonly loupeMagnification?: number;
  readonly loupeShape?: LoupeShape;
  readonly cutoutAxis?: CutoutAxis;
  readonly cutoutSeamStyle?: CutoutSeamStyle;
  readonly zoom: number;
  readonly selectedNodeId: string | null;
  readonly inlineTextStyle?: InlineTextStyleDraft | null;
  readonly privacyCandidates: readonly PrivacyCandidate[];
  readonly onSelectNode: (id: string | null) => void;
  readonly onCommitDocument: (next: SnapDocument, coalesceKey?: string) => void;
  readonly onInlineTextEditStart?: (draft: InlineTextStyleDraft) => void;
  readonly onInlineTextEditEnd?: (committed: boolean) => void;
  readonly onDismissCandidate: (id: string) => void;
  readonly onApplyCandidate: (id: string) => void;
}

interface TextEditorState {
  readonly nodeId: string | null;
  readonly position: Point;
  readonly value: string;
  readonly ink: InkTokenId;
  readonly fontSize: number;
  readonly fontFamily: "sans" | "mono";
  readonly withPill: boolean;
  readonly background: TextBackgroundTokenId;
  readonly halo: boolean;
}

type VectorHandleKind = "start" | "end" | "curve" | "rotate";
type EditableVectorNode = ArrowAnnotationNode | LineAnnotationNode;

interface VectorHandleSession {
  readonly handle: VectorHandleKind;
  readonly nodeId: string;
  readonly pointerId: number;
  readonly originNode: EditableVectorNode;
  readonly originPointerAngle: number;
  readonly rotateSide: 1 | -1;
  changed: boolean;
  latestNode: EditableVectorNode;
}

interface BoxResizeSession {
  readonly handle: ResizeHandle;
  readonly nodeId: string;
  readonly pointerId: number;
  readonly originNode: ResizableBoxNode;
  readonly resizeInCutoutSpace: boolean;
  readonly originCutoutNode?: LoupeAnnotationNode | ImageOverlayAnnotationNode;
  readonly grabOffset: Point;
  changed: boolean;
  latestNode: ResizableBoxNode;
}

const BOX_RESIZE_CORNERS: readonly {
  readonly handle: ResizeHandle;
  readonly label: string;
  readonly cursor: string;
}[] = [
  { handle: "nw", label: "拖动左上角缩放（按住 Shift 等比）", cursor: "cursor-nwse-resize" },
  { handle: "ne", label: "拖动右上角缩放（按住 Shift 等比）", cursor: "cursor-nesw-resize" },
  { handle: "sw", label: "拖动左下角缩放（按住 Shift 等比）", cursor: "cursor-nesw-resize" },
  { handle: "se", label: "拖动右下角缩放（按住 Shift 等比）", cursor: "cursor-nwse-resize" },
];

const BOX_RESIZE_EDGES: readonly {
  readonly handle: ResizeEdge;
  readonly label: string;
  readonly cursor: string;
  readonly axis: "horizontal" | "vertical";
}[] = [
  {
    handle: "n",
    label: "拖动上边缘调整高度（按住 Shift 等比）",
    cursor: "cursor-ns-resize",
    axis: "horizontal",
  },
  {
    handle: "s",
    label: "拖动下边缘调整高度（按住 Shift 等比）",
    cursor: "cursor-ns-resize",
    axis: "horizontal",
  },
  {
    handle: "w",
    label: "拖动左边缘调整宽度（按住 Shift 等比）",
    cursor: "cursor-ew-resize",
    axis: "vertical",
  },
  {
    handle: "e",
    label: "拖动右边缘调整宽度（按住 Shift 等比）",
    cursor: "cursor-ew-resize",
    axis: "vertical",
  },
];

type PointerSession =
  | { readonly kind: "idle" }
  | {
      readonly kind: "draw";
      readonly tool: StudioTool;
      readonly start: Point;
      readonly startCutout: Point;
      readonly nodeId: string;
      readonly points: Point[];
      latestDraft: AnnotationNode | null;
    }
  | {
      readonly kind: "crop";
      readonly start: Point;
      latestCrop: Rect | null;
    }
  | {
      readonly kind: "cutout";
      readonly axis: CutoutAxis;
      readonly startDst: number;
      latestCutout: {
        readonly axis: CutoutAxis;
        readonly startDst: number;
        readonly endDst: number;
      } | null;
    }
  | {
      readonly kind: "move";
      readonly nodeId: string;
      readonly originPoint: Point;
      readonly originCutoutPoint: Point;
      readonly originNode: AnnotationNode;
      readonly coalesceKey: string;
      readonly moved: boolean;
    };

function createNodeId(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function hitTestNode(node: AnnotationNode, pt: Point): boolean {
  const tolerance = 8;
  if (node.type === "arrow") {
    const threshold = Math.max(10, node.strokeWidth + 7);
    return distanceToArrowShaft(pt, node.start, node.end, node.curveOffset ?? 0) <= threshold;
  }
  if (node.type === "line") {
    const threshold = Math.max(10, node.strokeWidth + 7);
    return pointToSegmentDistance(pt, node.start, node.end) <= threshold;
  }
  if (node.type === "freehand") {
    const threshold = node.highlighter
      ? Math.max(12, node.strokeWidth * 2.5)
      : Math.max(tolerance, node.strokeWidth + 6);
    for (let i = 1; i < node.points.length; i += 1) {
      const prev = node.points[i - 1];
      const curr = node.points[i];
      if (prev && curr && pointToSegmentDistance(pt, prev, curr) <= threshold) {
        return true;
      }
    }
    const first = node.points[0];
    return Boolean(first && Math.hypot(pt.x - first.x, pt.y - first.y) <= threshold);
  }
  if (node.type === "step") {
    return Math.hypot(pt.x - node.position.x, pt.y - node.position.y) <= 16;
  }

  const bounds = getAnnotationNodeBounds(node);
  if (node.type === "text") {
    const hitBounds = computeTextHitBounds(bounds, 4);
    return (
      pt.x >= hitBounds.x &&
      pt.x <= hitBounds.x + hitBounds.width &&
      pt.y >= hitBounds.y &&
      pt.y <= hitBounds.y + hitBounds.height
    );
  }
  return (
    pt.x >= bounds.x - 4 &&
    pt.x <= bounds.x + bounds.width + 4 &&
    pt.y >= bounds.y - 4 &&
    pt.y <= bounds.y + bounds.height + 4
  );
}

function findTopmostNodeAt(
  doc: SnapDocument,
  pt: Point,
  cutoutHitContext?: { readonly cutoutPt: Point; readonly cutoutLayout: CutoutLayout },
): AnnotationNode | null {
  for (const node of getHitTestOrder(doc)) {
    if (cutoutHitContext) {
      const mapped = mapNodeToCutoutSpace(node, cutoutHitContext.cutoutLayout);
      if (hitTestNode(mapped, cutoutHitContext.cutoutPt)) return node;
    } else if (hitTestNode(node, pt)) {
      return node;
    }
  }
  return null;
}

function buildDraftNode(
  tool: StudioTool,
  nodeId: string,
  start: Point,
  current: Point,
  points: readonly Point[],
  ink: InkTokenId,
  strokeWidth: number,
  halo: boolean,
  redactMode: "solid" | "mosaic" | "blur",
  loupeMagnification: number,
  loupeShape: LoupeShape,
): AnnotationNode | null {
  switch (tool) {
    case "arrow": {
      const node: ArrowAnnotationNode = {
        id: nodeId,
        type: "arrow",
        ink,
        strokeWidth,
        halo,
        start,
        end: current,
      };
      return node;
    }
    case "line": {
      const node: LineAnnotationNode = {
        id: nodeId,
        type: "line",
        ink,
        strokeWidth,
        halo,
        start,
        end: current,
      };
      return node;
    }
    case "rect": {
      const node: RectAnnotationNode = {
        id: nodeId,
        type: "rect",
        ink,
        strokeWidth,
        halo,
        rect: normalizeRect(start, current),
        radius: 6,
        fillOpacity: 0,
      };
      return node;
    }
    case "ellipse": {
      const node: EllipseAnnotationNode = {
        id: nodeId,
        type: "ellipse",
        ink,
        strokeWidth,
        halo,
        rect: normalizeRect(start, current),
      };
      return node;
    }
    case "freehand":
    case "highlight": {
      const node: FreehandAnnotationNode = {
        id: nodeId,
        type: "freehand",
        ink,
        strokeWidth,
        halo,
        points: [...points],
        highlighter: tool === "highlight",
      };
      return node;
    }
    case "blur":
    case "redact": {
      const node: RedactAnnotationNode = {
        id: nodeId,
        type: "redact",
        ink,
        strokeWidth,
        halo: false,
        rect: normalizeRect(start, current),
        mode: redactMode,
        blockSize: 12,
        source: "manual",
      };
      return node;
    }
    case "spotlight": {
      const node: SpotlightAnnotationNode = {
        id: nodeId,
        type: "spotlight",
        ink,
        strokeWidth,
        halo: false,
        rect: normalizeRect(start, current),
        dimOpacity: 0.58,
        radius: 8,
      };
      return node;
    }
    case "loupe": {
      const dx = current.x - start.x;
      const dy = current.y - start.y;
      const side = Math.max(Math.abs(dx), Math.abs(dy));
      const rect: Rect =
        loupeShape === "circle"
          ? {
              x: dx < 0 ? start.x - side : start.x,
              y: dy < 0 ? start.y - side : start.y,
              width: side,
              height: side,
            }
          : normalizeRect(start, current);
      const node: LoupeAnnotationNode = {
        id: nodeId,
        type: "loupe",
        ink,
        strokeWidth,
        halo,
        rect,
        magnification: loupeMagnification,
        shape: loupeShape,
      };
      return node;
    }
    default:
      return null;
  }
}

function isMeaningfulDraft(node: AnnotationNode): boolean {
  switch (node.type) {
    case "arrow":
    case "line":
      return Math.hypot(node.end.x - node.start.x, node.end.y - node.start.y) >= 4;
    case "rect":
    case "ellipse":
    case "redact":
    case "spotlight":
      return node.rect.width >= 4 && node.rect.height >= 4;
    case "loupe":
      return node.rect.width >= 20 && node.rect.height >= 20;
    case "image":
      return node.rect.width >= 12 && node.rect.height >= 12;
    case "freehand":
      return node.points.length >= 2;
    case "step":
    case "text":
      return true;
  }
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || target.isContentEditable;
}

export function AnnotationCanvas({
  image,
  document: doc,
  activeTool,
  activeInk,
  textBackground,
  strokeWidth,
  haloEnabled,
  redactMode,
  loupeMagnification = 2,
  loupeShape = "circle",
  cutoutAxis = "horizontal",
  cutoutSeamStyle = "torn",
  zoom,
  selectedNodeId,
  inlineTextStyle,
  privacyCandidates,
  onSelectNode,
  onCommitDocument,
  onInlineTextEditStart,
  onInlineTextEditEnd,
  onDismissCandidate,
  onApplyCandidate,
}: AnnotationCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textInputRef = useRef<HTMLInputElement | null>(null);
  const pointerSessionRef = useRef<PointerSession>({ kind: "idle" });
  const dragSeqRef = useRef(0);
  const isComposingRef = useRef(false);
  const textCancelledRef = useRef(false);

  const [draftNode, setDraftNode] = useState<AnnotationNode | null>(null);
  const [draftEditNode, setDraftEditNode] = useState<AnnotationNode | null>(null);
  const [activeVectorHandle, setActiveVectorHandle] = useState<VectorHandleKind | null>(null);
  const [activeResizeCorner, setActiveResizeCorner] = useState<ResizeHandle | null>(null);
  const [handleReadout, setHandleReadout] = useState<{
    readonly label: string;
    readonly left: number;
    readonly top: number;
  } | null>(null);
  const [draftCrop, setDraftCrop] = useState<Rect | null>(null);
  const [draftCutout, setDraftCutout] = useState<{
    readonly axis: CutoutAxis;
    readonly startDst: number;
    readonly endDst: number;
  } | null>(null);
  const [overlayLoadTick, setOverlayLoadTick] = useState(0);
  const [textEditor, setTextEditor] = useState<TextEditorState | null>(null);
  const vectorHandleSessionRef = useRef<VectorHandleSession | null>(null);
  const boxResizeSessionRef = useRef<BoxResizeSession | null>(null);

  const scale = Math.max(0.25, zoom / 100);
  const crop = useMemo(() => getEffectiveCropRect(doc), [doc]);
  const cutoutLayout = useMemo(() => computeCutoutLayout(crop, doc.cutouts), [crop, doc.cutouts]);
  const cutoutsActive = useMemo(
    () =>
      (doc.cutouts?.length ?? 0) > 0 &&
      (cutoutLayout.effectiveWidth !== crop.width ||
        cutoutLayout.effectiveHeight !== crop.height ||
        cutoutLayout.seamsX.length > 0 ||
        cutoutLayout.seamsY.length > 0),
    [crop.height, crop.width, cutoutLayout, doc.cutouts],
  );
  const layout = useMemo(() => computeBackdropLayout(doc, true), [doc]);
  const displayWidth = Math.max(1, Math.round(layout.canvasWidth * scale));
  const displayHeight = Math.max(1, Math.round(layout.canvasHeight * scale));

  // Clear any in-flight handle draft if selection changes externally (e.g., Escape or Undo)
  useEffect(() => {
    const staleVector =
      vectorHandleSessionRef.current && vectorHandleSessionRef.current.nodeId !== selectedNodeId;
    const staleBox =
      boxResizeSessionRef.current && boxResizeSessionRef.current.nodeId !== selectedNodeId;
    if (staleVector || staleBox) {
      vectorHandleSessionRef.current = null;
      boxResizeSessionRef.current = null;
      setDraftEditNode(null);
      setActiveVectorHandle(null);
      setActiveResizeCorner(null);
      setHandleReadout(null);
    }
  }, [selectedNodeId]);

  const effectiveTextEditor = useMemo<TextEditorState | null>(() => {
    if (!textEditor) return null;
    if (textEditor.nodeId && inlineTextStyle && inlineTextStyle.nodeId === textEditor.nodeId) {
      return {
        ...textEditor,
        ink: inlineTextStyle.ink,
        background: inlineTextStyle.background,
        withPill: inlineTextStyle.background !== "none",
        halo: inlineTextStyle.halo,
      };
    }
    return textEditor;
  }, [inlineTextStyle, textEditor]);

  const previewDoc = useMemo(() => {
    let baseDoc = textEditor?.nodeId ? removeAnnotationNode(doc, textEditor.nodeId) : doc;
    if (draftEditNode && baseDoc.nodes[draftEditNode.id]) {
      baseDoc = updateAnnotationNode(baseDoc, draftEditNode.id, () => draftEditNode);
    }
    if (!draftNode) return baseDoc;
    return addAnnotationNode(baseDoc, draftNode);
  }, [doc, draftEditNode, draftNode, textEditor?.nodeId]);

  // Focus text input whenever inline editor opens
  useEffect(() => {
    if (!textEditor) return;
    textCancelledRef.current = false;
    const frame = window.requestAnimationFrame(() => {
      const input = textInputRef.current;
      if (!input) return;
      input.focus();
      const end = input.value.length;
      input.setSelectionRange(end, end);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [textEditor?.position.x, textEditor?.position.y, textEditor?.nodeId]);

  // Keep open inline text editor live-synced when top-bar ink / background / halo changes
  useEffect(() => {
    setTextEditor((prev) => {
      if (!prev) return prev;
      if (prev.nodeId) {
        const current = doc.nodes[prev.nodeId];
        if (current?.type !== "text") return prev;
        const nextBg = resolveTextBackground(current.ink, current.withPill, current.background);
        const nextWithPill = nextBg !== "none";
        if (
          prev.ink === current.ink &&
          prev.background === nextBg &&
          prev.withPill === nextWithPill &&
          prev.halo === current.halo
        ) {
          return prev;
        }
        return {
          ...prev,
          ink: current.ink,
          background: nextBg,
          withPill: nextWithPill,
          halo: current.halo,
        };
      }
      const nextWithPill = textBackground !== "none";
      if (
        prev.ink === activeInk &&
        prev.background === textBackground &&
        prev.withPill === nextWithPill &&
        prev.halo === haloEnabled
      ) {
        return prev;
      }
      return {
        ...prev,
        ink: activeInk,
        background: textBackground,
        withPill: nextWithPill,
        halo: haloEnabled,
      };
    });
  }, [activeInk, doc.nodes, haloEnabled, textBackground]);

  // Render scene to high-DPI canvas whenever document, draft, image, or zoom changes
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !image) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
    const renderScale = Math.min(4, Math.max(1, scale * dpr));
    const targetW = Math.max(1, Math.round(layout.canvasWidth * renderScale));
    const targetH = Math.max(1, Math.round(layout.canvasHeight * renderScale));

    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    renderDocumentToCanvas(ctx, image, previewDoc, renderScale, {
      includeBackdrop: true,
      onOverlayImageLoad: () => setOverlayLoadTick((n) => n + 1),
    });
  }, [image, previewDoc, layout.canvasWidth, layout.canvasHeight, scale, overlayLoadTick]);

  // Delete / Backspace removes selected annotation node
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!selectedNodeId || textEditor) return;
      if (isEditableElement(event.target)) return;
      if (event.key !== "Delete" && event.key !== "Backspace") return;
      if (!doc.nodes[selectedNodeId]) return;

      event.preventDefault();
      onCommitDocument(removeAnnotationNode(doc, selectedNodeId));
      onSelectNode(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [doc, selectedNodeId, textEditor, onCommitDocument, onSelectNode]);

  const toCutoutPoint = useCallback(
    (clientX: number, clientY: number): Point => {
      const canvas = canvasRef.current;
      if (!canvas) return { x: 0, y: 0 };
      const rect = canvas.getBoundingClientRect();
      const canvasLogicalX = (clientX - rect.left) / scale;
      const canvasLogicalY = (clientY - rect.top) / scale;
      return {
        x: canvasLogicalX - layout.imageOffsetX,
        y: canvasLogicalY - layout.imageOffsetY,
      };
    },
    [layout.imageOffsetX, layout.imageOffsetY, scale],
  );

  const toDocPoint = useCallback(
    (clientX: number, clientY: number): Point => {
      const cutoutPt = toCutoutPoint(clientX, clientY);
      if (cutoutsActive) {
        return {
          x: mapCutoutCoordToSource(cutoutPt.x, cutoutLayout.slicesX),
          y: mapCutoutCoordToSource(cutoutPt.y, cutoutLayout.slicesY),
        };
      }
      return {
        x: cutoutPt.x + crop.x,
        y: cutoutPt.y + crop.y,
      };
    },
    [crop.x, crop.y, cutoutLayout.slicesX, cutoutLayout.slicesY, cutoutsActive, toCutoutPoint],
  );

  const toOverlayPoint = useCallback(
    (docPt: Point): { readonly x: number; readonly y: number } => {
      if (cutoutsActive) {
        return {
          x: (mapSourceCoordToCutout(docPt.x, cutoutLayout.slicesX) + layout.imageOffsetX) * scale,
          y: (mapSourceCoordToCutout(docPt.y, cutoutLayout.slicesY) + layout.imageOffsetY) * scale,
        };
      }
      return {
        x: (docPt.x - crop.x + layout.imageOffsetX) * scale,
        y: (docPt.y - crop.y + layout.imageOffsetY) * scale,
      };
    },
    [
      crop.x,
      crop.y,
      cutoutLayout.slicesX,
      cutoutLayout.slicesY,
      cutoutsActive,
      layout.imageOffsetX,
      layout.imageOffsetY,
      scale,
    ],
  );

  const toOverlayRect = useCallback(
    (docRect: Rect): { left: number; top: number; width: number; height: number } => {
      if (cutoutsActive) {
        const x0 = mapSourceCoordToCutout(docRect.x, cutoutLayout.slicesX);
        const y0 = mapSourceCoordToCutout(docRect.y, cutoutLayout.slicesY);
        const x1 = mapSourceCoordToCutout(docRect.x + docRect.width, cutoutLayout.slicesX);
        const y1 = mapSourceCoordToCutout(docRect.y + docRect.height, cutoutLayout.slicesY);
        return {
          left: (x0 + layout.imageOffsetX) * scale,
          top: (y0 + layout.imageOffsetY) * scale,
          width: Math.max(0, x1 - x0) * scale,
          height: Math.max(0, y1 - y0) * scale,
        };
      }
      return {
        left: (docRect.x - crop.x + layout.imageOffsetX) * scale,
        top: (docRect.y - crop.y + layout.imageOffsetY) * scale,
        width: docRect.width * scale,
        height: docRect.height * scale,
      };
    },
    [
      crop.x,
      crop.y,
      cutoutLayout.slicesX,
      cutoutLayout.slicesY,
      cutoutsActive,
      layout.imageOffsetX,
      layout.imageOffsetY,
      scale,
    ],
  );

  const textCommittedRef = useRef(false);

  const commitTextEditor = useCallback(
    (editor: TextEditorState) => {
      if (textCommittedRef.current) return;
      textCommittedRef.current = true;
      const trimmed = editor.value.trim();
      setTextEditor(null);
      if (!trimmed) {
        if (editor.nodeId) {
          onInlineTextEditEnd?.(false);
          onCommitDocument(removeAnnotationNode(doc, editor.nodeId));
          onSelectNode(null);
        }
        return;
      }

      if (editor.nodeId && doc.nodes[editor.nodeId]) {
        const existingNode = doc.nodes[editor.nodeId];
        if (
          existingNode?.type === "text" &&
          existingNode.text === trimmed &&
          existingNode.ink === editor.ink &&
          existingNode.withPill === editor.withPill &&
          resolveTextBackground(
            existingNode.ink,
            existingNode.withPill,
            existingNode.background,
          ) === editor.background &&
          existingNode.halo === editor.halo
        ) {
          onInlineTextEditEnd?.(false);
          onSelectNode(editor.nodeId);
          return;
        }
        const nextDoc = updateAnnotationNode(doc, editor.nodeId, (existing) =>
          existing.type === "text"
            ? {
                ...existing,
                text: trimmed,
                ink: editor.ink,
                withPill: editor.withPill,
                background: editor.background,
                halo: editor.halo,
              }
            : existing,
        );
        onInlineTextEditEnd?.(true);
        onCommitDocument(nextDoc);
        onSelectNode(editor.nodeId);
        return;
      }

      const newNode: TextAnnotationNode = {
        id: createNodeId("text"),
        type: "text",
        ink: editor.ink,
        strokeWidth,
        halo: editor.halo,
        position: editor.position,
        text: trimmed,
        fontSize: editor.fontSize,
        fontFamily: editor.fontFamily,
        withPill: editor.withPill,
        background: editor.background,
      };
      onCommitDocument(addAnnotationNode(doc, newNode));
      onSelectNode(newNode.id);
    },
    [doc, onCommitDocument, onInlineTextEditEnd, onSelectNode, strokeWidth],
  );

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLCanvasElement>) => {
      if (event.button !== 0 || !image) return;
      if (effectiveTextEditor) {
        commitTextEditor(effectiveTextEditor);
        return;
      }

      const cutoutPt = toCutoutPoint(event.clientX, event.clientY);
      const pt = toDocPoint(event.clientX, event.clientY);

      if (activeTool === "select") {
        const hit = findTopmostNodeAt(
          doc,
          pt,
          cutoutsActive ? { cutoutPt, cutoutLayout } : undefined,
        );
        if (!hit) {
          onSelectNode(null);
          pointerSessionRef.current = { kind: "idle" };
          return;
        }
        onSelectNode(hit.id);
        dragSeqRef.current += 1;
        pointerSessionRef.current = {
          kind: "move",
          nodeId: hit.id,
          originPoint: pt,
          originCutoutPoint: cutoutPt,
          originNode: hit,
          coalesceKey: `move-${hit.id}-${dragSeqRef.current}`,
          moved: false,
        };
        event.currentTarget.setPointerCapture(event.pointerId);
        return;
      }

      if (activeTool === "step") {
        const stepNode: StepCounterAnnotationNode = {
          id: createNodeId("step"),
          type: "step",
          ink: activeInk,
          strokeWidth,
          halo: haloEnabled,
          position: { x: Math.round(pt.x), y: Math.round(pt.y) },
          stepNumber: nextStepNumber(doc),
        };
        onCommitDocument(addAnnotationNode(doc, stepNode));
        onSelectNode(stepNode.id);
        return;
      }

      if (activeTool === "text") {
        textCommittedRef.current = false;
        textCancelledRef.current = false;
        onSelectNode(null);
        setTextEditor({
          nodeId: null,
          position: { x: Math.round(pt.x), y: Math.round(pt.y) },
          value: "",
          ink: activeInk,
          fontSize: 14,
          fontFamily: "sans",
          withPill: textBackground !== "none",
          background: textBackground,
          halo: haloEnabled,
        });
        return;
      }

      if (activeTool === "crop") {
        const clampedStart: Point = {
          x: Math.max(0, Math.min(doc.source.width, pt.x)),
          y: Math.max(0, Math.min(doc.source.height, pt.y)),
        };
        const initialCrop: Rect = {
          x: Math.round(clampedStart.x),
          y: Math.round(clampedStart.y),
          width: 0,
          height: 0,
        };
        pointerSessionRef.current = { kind: "crop", start: clampedStart, latestCrop: initialCrop };
        setDraftCrop(initialCrop);
        event.currentTarget.setPointerCapture(event.pointerId);
        return;
      }

      if (activeTool === "cutout") {
        const maxExtent =
          cutoutAxis === "horizontal" ? cutoutLayout.effectiveHeight : cutoutLayout.effectiveWidth;
        const startDst = Math.max(
          0,
          Math.min(maxExtent, cutoutAxis === "horizontal" ? cutoutPt.y : cutoutPt.x),
        );
        const initialCutout = { axis: cutoutAxis, startDst, endDst: startDst };
        pointerSessionRef.current = {
          kind: "cutout",
          axis: cutoutAxis,
          startDst,
          latestCutout: initialCutout,
        };
        setDraftCutout(initialCutout);
        event.currentTarget.setPointerCapture(event.pointerId);
        return;
      }

      // Drawing tools
      const nodeId = createNodeId(activeTool);
      const startPt: Point = { x: Math.round(pt.x), y: Math.round(pt.y) };
      const startCutout: Point = { x: Math.round(cutoutPt.x), y: Math.round(cutoutPt.y) };
      pointerSessionRef.current = {
        kind: "draw",
        tool: activeTool,
        start: startPt,
        startCutout,
        nodeId,
        points: [startPt],
        latestDraft: null,
      };
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    [
      activeInk,
      activeTool,
      commitTextEditor,
      cutoutAxis,
      cutoutLayout,
      cutoutsActive,
      doc,
      haloEnabled,
      image,
      onCommitDocument,
      onSelectNode,
      strokeWidth,
      textBackground,
      effectiveTextEditor,
      toCutoutPoint,
      toDocPoint,
    ],
  );

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLCanvasElement>) => {
      const session = pointerSessionRef.current;
      if (session.kind === "idle") return;

      const cutoutPt = toCutoutPoint(event.clientX, event.clientY);
      const pt = toDocPoint(event.clientX, event.clientY);

      if (session.kind === "move") {
        const dxDst = cutoutPt.x - session.originCutoutPoint.x;
        const dyDst = cutoutPt.y - session.originCutoutPoint.y;
        if (!session.moved && Math.hypot(dxDst, dyDst) < 2) return;
        pointerSessionRef.current = { ...session, moved: true };
        const movedNode = cutoutsActive
          ? translateNodeInCutoutSpace(session.originNode, dxDst, dyDst, cutoutLayout)
          : translateAnnotationNode(
              session.originNode,
              pt.x - session.originPoint.x,
              pt.y - session.originPoint.y,
            );
        const nextDoc = updateAnnotationNode(doc, session.nodeId, () => movedNode);
        onCommitDocument(nextDoc, session.coalesceKey);
        return;
      }

      if (session.kind === "crop") {
        const sourceBounds: Rect = {
          x: 0,
          y: 0,
          width: doc.source.width,
          height: doc.source.height,
        };
        const nextCrop = clampRectToBounds(normalizeRect(session.start, pt), sourceBounds);
        session.latestCrop = nextCrop;
        setDraftCrop(nextCrop);
        return;
      }

      if (session.kind === "cutout") {
        const maxExtent =
          session.axis === "horizontal"
            ? cutoutLayout.effectiveHeight
            : cutoutLayout.effectiveWidth;
        const endDst = Math.max(
          0,
          Math.min(maxExtent, session.axis === "horizontal" ? cutoutPt.y : cutoutPt.x),
        );
        const nextCutout = { axis: session.axis, startDst: session.startDst, endDst };
        session.latestCutout = nextCutout;
        setDraftCutout(nextCutout);
        return;
      }

      if (session.kind === "draw") {
        const currPt: Point = { x: Math.round(pt.x), y: Math.round(pt.y) };
        if (session.tool === "freehand" || session.tool === "highlight") {
          const last = session.points[session.points.length - 1];
          if (!last || Math.hypot(currPt.x - last.x, currPt.y - last.y) >= 2) {
            session.points.push(currPt);
          }
        }
        let nextDraft: AnnotationNode | null;
        if (cutoutsActive && session.tool === "loupe") {
          const currCutoutPt: Point = { x: Math.round(cutoutPt.x), y: Math.round(cutoutPt.y) };
          const cutoutDraft = buildDraftNode(
            session.tool,
            session.nodeId,
            session.startCutout,
            currCutoutPt,
            session.points,
            activeInk,
            strokeWidth,
            haloEnabled,
            redactMode,
            loupeMagnification,
            loupeShape,
          );
          nextDraft =
            cutoutDraft?.type === "loupe"
              ? {
                  ...cutoutDraft,
                  rect: mapCutoutCenteredRectToSource(cutoutDraft.rect, cutoutLayout),
                }
              : cutoutDraft;
        } else {
          nextDraft = buildDraftNode(
            session.tool,
            session.nodeId,
            session.start,
            currPt,
            session.points,
            activeInk,
            strokeWidth,
            haloEnabled,
            redactMode,
            loupeMagnification,
            loupeShape,
          );
        }
        session.latestDraft = nextDraft;
        setDraftNode(nextDraft);
      }
    },
    [
      activeInk,
      cutoutLayout,
      cutoutsActive,
      doc,
      haloEnabled,
      loupeMagnification,
      loupeShape,
      onCommitDocument,
      redactMode,
      strokeWidth,
      toCutoutPoint,
      toDocPoint,
    ],
  );

  const handlePointerUp = useCallback(
    (event: ReactPointerEvent<HTMLCanvasElement>) => {
      const session = pointerSessionRef.current;
      if (session.kind === "idle") return;

      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      pointerSessionRef.current = { kind: "idle" };

      if (session.kind === "crop") {
        const finalCrop = session.latestCrop ?? draftCrop;
        if (finalCrop && finalCrop.width >= 16 && finalCrop.height >= 16) {
          onCommitDocument(setDocumentCrop(doc, finalCrop));
        }
        setDraftCrop(null);
        return;
      }

      if (session.kind === "cutout") {
        const finalCutout = session.latestCutout ?? draftCutout;
        if (finalCutout && Math.abs(finalCutout.endDst - finalCutout.startDst) >= 12) {
          const dstMin = Math.min(finalCutout.startDst, finalCutout.endDst);
          const dstMax = Math.max(finalCutout.startDst, finalCutout.endDst);
          const slices =
            finalCutout.axis === "horizontal" ? cutoutLayout.slicesY : cutoutLayout.slicesX;
          const srcStart = Math.round(mapCutoutCoordToSource(dstMin, slices));
          const srcEnd = Math.round(mapCutoutCoordToSource(dstMax, slices));
          if (srcEnd - srcStart >= 12) {
            const strip: CutoutStrip = {
              id: createNodeId("cutout"),
              axis: finalCutout.axis,
              start: srcStart,
              end: srcEnd,
              seamStyle: cutoutSeamStyle,
            };
            onCommitDocument(addCutoutStrip(doc, strip));
          }
        }
        setDraftCutout(null);
        return;
      }

      if (session.kind === "draw") {
        const finalDraft = session.latestDraft ?? draftNode;
        if (finalDraft && isMeaningfulDraft(finalDraft)) {
          onCommitDocument(addAnnotationNode(doc, finalDraft));
        }
        setDraftNode(null);
      }
    },
    [
      cutoutLayout.slicesX,
      cutoutLayout.slicesY,
      cutoutSeamStyle,
      doc,
      draftCrop,
      draftCutout,
      draftNode,
      onCommitDocument,
    ],
  );

  const handlePointerCancel = useCallback((event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    pointerSessionRef.current = { kind: "idle" };
    setDraftCrop(null);
    setDraftCutout(null);
    setDraftNode(null);
  }, []);

  const handleDoubleClick = useCallback(
    (event: ReactMouseEvent<HTMLCanvasElement>) => {
      if (activeTool !== "select") return;
      const cutoutPt = toCutoutPoint(event.clientX, event.clientY);
      const pt = toDocPoint(event.clientX, event.clientY);
      const hit = findTopmostNodeAt(
        doc,
        pt,
        cutoutsActive ? { cutoutPt, cutoutLayout } : undefined,
      );
      if (hit?.type === "text") {
        textCommittedRef.current = false;
        textCancelledRef.current = false;
        const resolvedBg = resolveTextBackground(hit.ink, hit.withPill, hit.background);
        onSelectNode(hit.id);
        onInlineTextEditStart?.({
          nodeId: hit.id,
          ink: hit.ink,
          background: resolvedBg,
          halo: hit.halo,
        });
        setTextEditor({
          nodeId: hit.id,
          position: hit.position,
          value: hit.text,
          ink: hit.ink,
          fontSize: hit.fontSize,
          fontFamily: hit.fontFamily,
          withPill: resolvedBg !== "none",
          background: resolvedBg,
          halo: hit.halo,
        });
      }
    },
    [
      activeTool,
      cutoutLayout,
      cutoutsActive,
      doc,
      onInlineTextEditStart,
      onSelectNode,
      toCutoutPoint,
      toDocPoint,
    ],
  );

  const handleTextKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      if (!effectiveTextEditor) return;
      if (event.key === "Escape") {
        event.preventDefault();
        textCancelledRef.current = true;
        const editingNodeId = effectiveTextEditor.nodeId;
        setTextEditor(null);
        if (editingNodeId) {
          onInlineTextEditEnd?.(false);
        }
        return;
      }
      if (
        event.key === "Enter" &&
        !isComposingRef.current &&
        !event.nativeEvent.isComposing &&
        event.keyCode !== 229
      ) {
        event.preventDefault();
        commitTextEditor(effectiveTextEditor);
      }
    },
    [commitTextEditor, effectiveTextEditor, onInlineTextEditEnd],
  );

  const handleVectorHandlePointerDown = useCallback(
    (
      event: ReactPointerEvent<HTMLButtonElement>,
      node: EditableVectorNode,
      handle: VectorHandleKind,
    ) => {
      if (event.button !== 0 || !image) return;
      event.preventDefault();
      event.stopPropagation();

      const pt = toDocPoint(event.clientX, event.clientY);
      const midX = (node.start.x + node.end.x) / 2;
      const midY = (node.start.y + node.end.y) / 2;
      const curveOffset = node.type === "arrow" ? (node.curveOffset ?? 0) : 0;
      const rotatePlacement = computeRotateHandlePosition(
        node.start,
        node.end,
        curveOffset,
        scale,
        { cropTop: crop.y },
      );

      vectorHandleSessionRef.current = {
        handle,
        nodeId: node.id,
        pointerId: event.pointerId,
        originNode: node,
        originPointerAngle: Math.atan2(pt.y - midY, pt.x - midX),
        rotateSide: rotatePlacement.side,
        changed: false,
        latestNode: node,
      };
      setActiveVectorHandle(handle);
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Ignore synthetic pointer events without active pointer capture
      }
    },
    [crop.y, image, scale, toDocPoint],
  );

  const handleVectorHandlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      const session = vectorHandleSessionRef.current;
      if (!session || session.pointerId !== event.pointerId) return;
      event.preventDefault();
      event.stopPropagation();

      const pt = toDocPoint(event.clientX, event.clientY);
      const origin = session.originNode;
      let nextNode: EditableVectorNode = origin;
      let label = "";
      let anchorDocPt: Point = pt;

      if (session.handle === "start") {
        const nextStart = computeArrowEndpointUpdate(origin.end, pt, {
          snapAngle: event.shiftKey,
        });
        nextNode = { ...origin, start: nextStart };
        const len = Math.round(Math.hypot(origin.end.x - nextStart.x, origin.end.y - nextStart.y));
        const deg = normalizeAngleDegrees(
          Math.atan2(origin.end.y - nextStart.y, origin.end.x - nextStart.x),
        );
        label = `${len}px · ${deg}°`;
        anchorDocPt = nextStart;
      } else if (session.handle === "end") {
        const nextEnd = computeArrowEndpointUpdate(origin.start, pt, {
          snapAngle: event.shiftKey,
        });
        nextNode = { ...origin, end: nextEnd };
        const len = Math.round(Math.hypot(nextEnd.x - origin.start.x, nextEnd.y - origin.start.y));
        const deg = normalizeAngleDegrees(
          Math.atan2(nextEnd.y - origin.start.y, nextEnd.x - origin.start.x),
        );
        label = `${len}px · ${deg}°`;
        anchorDocPt = nextEnd;
      } else if (session.handle === "curve" && origin.type === "arrow") {
        const nextCurve = computeArrowCurveOffsetFromPoint(origin.start, origin.end, pt);
        nextNode = { ...origin, curveOffset: nextCurve };
        anchorDocPt = computeArrowCurveApex(origin.start, origin.end, nextCurve);
        label = nextCurve === 0 ? "直线" : `弯曲 ${Math.round(Math.abs(nextCurve) / 2)}px`;
      } else if (session.handle === "rotate") {
        const midX = (origin.start.x + origin.end.x) / 2;
        const midY = (origin.start.y + origin.end.y) / 2;
        const pointerAngle = Math.atan2(pt.y - midY, pt.x - midX);
        const rotated = computeArrowRotationUpdate(
          origin.start,
          origin.end,
          pointerAngle,
          session.originPointerAngle,
          { snapAngle: event.shiftKey },
        );
        nextNode = { ...origin, start: rotated.start, end: rotated.end };
        const curveOffset = nextNode.type === "arrow" ? (nextNode.curveOffset ?? 0) : 0;
        anchorDocPt = computeRotateHandlePosition(
          nextNode.start,
          nextNode.end,
          curveOffset,
          scale,
          {
            preferredSide: session.rotateSide,
          },
        ).point;
        label = `${rotated.angleDeg}°`;
      }

      const originCurve = origin.type === "arrow" ? (origin.curveOffset ?? 0) : 0;
      const nextCurve = nextNode.type === "arrow" ? (nextNode.curveOffset ?? 0) : 0;
      const changed =
        nextNode.start.x !== origin.start.x ||
        nextNode.start.y !== origin.start.y ||
        nextNode.end.x !== origin.end.x ||
        nextNode.end.y !== origin.end.y ||
        nextCurve !== originCurve;

      session.changed = changed;
      session.latestNode = nextNode;
      setDraftEditNode(nextNode);
      const overlayPt = toOverlayPoint(anchorDocPt);
      setHandleReadout({ label, left: overlayPt.x, top: overlayPt.y });
    },
    [scale, toDocPoint, toOverlayPoint],
  );

  const finishVectorHandleSession = useCallback(
    (commit: boolean, target?: HTMLButtonElement, pointerId?: number) => {
      const session = vectorHandleSessionRef.current;
      if (!session) return;
      if (pointerId !== undefined && session.pointerId !== pointerId) return;

      vectorHandleSessionRef.current = null;
      if (target && target.hasPointerCapture(session.pointerId)) {
        try {
          target.releasePointerCapture(session.pointerId);
        } catch {
          // Ignore if pointer capture already ended
        }
      }
      setActiveVectorHandle(null);
      setHandleReadout(null);
      setDraftEditNode(null);

      if (commit && session.changed && doc.nodes[session.nodeId]) {
        onCommitDocument(updateAnnotationNode(doc, session.nodeId, () => session.latestNode));
      }
    },
    [doc, onCommitDocument],
  );

  const handleVectorHandlePointerUp = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (
        !vectorHandleSessionRef.current ||
        vectorHandleSessionRef.current.pointerId !== event.pointerId
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      finishVectorHandleSession(true, event.currentTarget, event.pointerId);
    },
    [finishVectorHandleSession],
  );

  const handleVectorHandlePointerCancel = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (
        !vectorHandleSessionRef.current ||
        vectorHandleSessionRef.current.pointerId !== event.pointerId
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      finishVectorHandleSession(false, event.currentTarget, event.pointerId);
    },
    [finishVectorHandleSession],
  );

  const handleResetArrowCurve = useCallback(
    (event: ReactMouseEvent<HTMLButtonElement>, node: EditableVectorNode) => {
      event.preventDefault();
      event.stopPropagation();
      if (node.type !== "arrow" || Math.abs(node.curveOffset ?? 0) <= 0.5) return;
      onCommitDocument(
        updateAnnotationNode(doc, node.id, (existing) =>
          existing.type === "arrow" ? { ...existing, curveOffset: 0 } : existing,
        ),
      );
    },
    [doc, onCommitDocument],
  );

  const handleBoxResizePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>, node: ResizableBoxNode, handle: ResizeHandle) => {
      if (event.button !== 0 || !image) return;
      event.preventDefault();
      event.stopPropagation();

      const resizeInCutoutSpace = cutoutsActive && (node.type === "loupe" || node.type === "image");
      const originCutoutNode = resizeInCutoutSpace
        ? (mapNodeToCutoutSpace(node, cutoutLayout) as
            | LoupeAnnotationNode
            | ImageOverlayAnnotationNode)
        : undefined;
      const startPt = resizeInCutoutSpace
        ? toCutoutPoint(event.clientX, event.clientY)
        : toDocPoint(event.clientX, event.clientY);
      const originBounds = originCutoutNode
        ? originCutoutNode.rect
        : node.type === "freehand"
          ? getAnnotationNodeBounds(node)
          : node.rect;
      const handlePt = computeResizeHandlePoint(originBounds, handle);

      boxResizeSessionRef.current = {
        handle,
        nodeId: node.id,
        pointerId: event.pointerId,
        originNode: node,
        resizeInCutoutSpace,
        originCutoutNode,
        grabOffset: {
          x: handlePt.x - startPt.x,
          y: handlePt.y - startPt.y,
        },
        changed: false,
        latestNode: node,
      };
      setActiveResizeCorner(handle);
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Ignore synthetic pointer events without active pointer capture
      }
    },
    [cutoutLayout, cutoutsActive, image, toCutoutPoint, toDocPoint],
  );

  const handleBoxResizePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      const session = boxResizeSessionRef.current;
      if (!session || session.pointerId !== event.pointerId) return;
      event.preventDefault();
      event.stopPropagation();

      const rawPt = session.resizeInCutoutSpace
        ? toCutoutPoint(event.clientX, event.clientY)
        : toDocPoint(event.clientX, event.clientY);
      const adjustedPt: Point = {
        x: rawPt.x + session.grabOffset.x,
        y: rawPt.y + session.grabOffset.y,
      };
      const nextNode: ResizableBoxNode =
        session.resizeInCutoutSpace && session.originCutoutNode
          ? (() => {
              const resizedCutout = computeHandleResizedNode(
                session.originCutoutNode,
                session.handle,
                adjustedPt,
                { preserveAspect: event.shiftKey },
              );
              return {
                ...resizedCutout,
                rect: mapCutoutCenteredRectToSource(resizedCutout.rect, cutoutLayout),
              };
            })()
          : computeHandleResizedNode(session.originNode, session.handle, adjustedPt, {
              preserveAspect: event.shiftKey,
            });

      const nextBounds = getAnnotationNodeBounds(nextNode);
      const originBounds = getAnnotationNodeBounds(session.originNode);
      const changed =
        nextBounds.x !== originBounds.x ||
        nextBounds.y !== originBounds.y ||
        nextBounds.width !== originBounds.width ||
        nextBounds.height !== originBounds.height;

      session.changed = changed;
      session.latestNode = nextNode;
      setDraftEditNode(nextNode);

      const displayBounds = cutoutsActive
        ? getAnnotationNodeBounds(mapNodeToCutoutSpace(nextNode, cutoutLayout))
        : nextBounds;
      const overlayRect = cutoutsActive
        ? {
            left: (displayBounds.x + layout.imageOffsetX) * scale,
            top: (displayBounds.y + layout.imageOffsetY) * scale,
            width: displayBounds.width * scale,
            height: displayBounds.height * scale,
          }
        : toOverlayRect(nextBounds);
      const anchorX =
        session.handle === "nw" || session.handle === "sw" || session.handle === "w"
          ? overlayRect.left
          : session.handle === "n" || session.handle === "s"
            ? overlayRect.left + overlayRect.width / 2
            : overlayRect.left + overlayRect.width;
      const anchorY =
        session.handle === "nw" || session.handle === "ne" || session.handle === "n"
          ? overlayRect.top
          : session.handle === "w" || session.handle === "e"
            ? overlayRect.top + overlayRect.height / 2
            : overlayRect.top + overlayRect.height;
      setHandleReadout({
        label: `${Math.round(displayBounds.width)} × ${Math.round(displayBounds.height)}`,
        left: anchorX,
        top: anchorY,
      });
    },
    [
      cutoutLayout,
      cutoutsActive,
      layout.imageOffsetX,
      layout.imageOffsetY,
      scale,
      toCutoutPoint,
      toDocPoint,
      toOverlayRect,
    ],
  );

  const finishBoxResizeSession = useCallback(
    (commit: boolean, target?: HTMLButtonElement, pointerId?: number) => {
      const session = boxResizeSessionRef.current;
      if (!session) return;
      if (pointerId !== undefined && session.pointerId !== pointerId) return;

      boxResizeSessionRef.current = null;
      if (target && target.hasPointerCapture(session.pointerId)) {
        try {
          target.releasePointerCapture(session.pointerId);
        } catch {
          // Ignore if pointer capture already ended
        }
      }
      setActiveResizeCorner(null);
      setHandleReadout(null);
      setDraftEditNode(null);

      if (commit && session.changed && doc.nodes[session.nodeId]) {
        onCommitDocument(updateAnnotationNode(doc, session.nodeId, () => session.latestNode));
      }
    },
    [doc, onCommitDocument],
  );

  const handleBoxResizePointerUp = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (
        !boxResizeSessionRef.current ||
        boxResizeSessionRef.current.pointerId !== event.pointerId
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      finishBoxResizeSession(true, event.currentTarget, event.pointerId);
    },
    [finishBoxResizeSession],
  );

  const handleBoxResizePointerCancel = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (
        !boxResizeSessionRef.current ||
        boxResizeSessionRef.current.pointerId !== event.pointerId
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      finishBoxResizeSession(false, event.currentTarget, event.pointerId);
    },
    [finishBoxResizeSession],
  );

  const selectedNode = selectedNodeId ? (doc.nodes[selectedNodeId] ?? null) : null;
  const activeSelectedNode =
    selectedNode && draftEditNode && draftEditNode.id === selectedNode.id
      ? draftEditNode
      : selectedNode;
  const selectedVectorNode: EditableVectorNode | null =
    activeSelectedNode &&
    (activeSelectedNode.type === "arrow" || activeSelectedNode.type === "line")
      ? activeSelectedNode
      : null;
  const selectedResizableNode: ResizableBoxNode | null = isResizableBoxNode(activeSelectedNode)
    ? activeSelectedNode
    : null;

  const selectedBox = useMemo(() => {
    if (!activeSelectedNode || selectedVectorNode) return null;
    if (cutoutsActive) {
      const mappedBounds = getAnnotationNodeBounds(
        mapNodeToCutoutSpace(activeSelectedNode, cutoutLayout),
      );
      return {
        left: (mappedBounds.x + layout.imageOffsetX) * scale,
        top: (mappedBounds.y + layout.imageOffsetY) * scale,
        width: mappedBounds.width * scale,
        height: mappedBounds.height * scale,
      };
    }
    return toOverlayRect(getAnnotationNodeBounds(activeSelectedNode));
  }, [
    activeSelectedNode,
    cutoutLayout,
    cutoutsActive,
    layout.imageOffsetX,
    layout.imageOffsetY,
    scale,
    selectedVectorNode,
    toOverlayRect,
  ]);

  const vectorOverlay = useMemo(() => {
    if (!selectedVectorNode) return null;
    const isArrow = selectedVectorNode.type === "arrow";
    const curveOffset = isArrow ? (selectedVectorNode.curveOffset ?? 0) : 0;
    const startPx = toOverlayPoint(selectedVectorNode.start);
    const endPx = toOverlayPoint(selectedVectorNode.end);
    const screenLen = Math.hypot(endPx.x - startPx.x, endPx.y - startPx.y);
    const apexDoc = computeArrowCurveApex(
      selectedVectorNode.start,
      selectedVectorNode.end,
      curveOffset,
    );
    const apexPx = toOverlayPoint(apexDoc);
    const preferredSide =
      vectorHandleSessionRef.current?.nodeId === selectedVectorNode.id
        ? vectorHandleSessionRef.current.rotateSide
        : undefined;
    const rotatePlacement = computeRotateHandlePosition(
      selectedVectorNode.start,
      selectedVectorNode.end,
      curveOffset,
      scale,
      { preferredSide, cropTop: crop.y },
    );
    const rotateAnchorPx = toOverlayPoint(rotatePlacement.anchor);
    const rotatePointPx = toOverlayPoint(rotatePlacement.point);
    const showCurveHandle =
      isArrow && (screenLen >= ARROW_CURVE_HANDLE_MIN_SCREEN_LEN || activeVectorHandle === "curve");
    const showRotateHandle = activeVectorHandle !== "curve";

    return {
      node: selectedVectorNode,
      isArrow,
      isCurved: Math.abs(curveOffset) > 0.5,
      startPx,
      endPx,
      apexPx,
      rotateAnchorPx,
      rotatePointPx,
      showCurveHandle,
      showRotateHandle,
    };
  }, [activeVectorHandle, crop.y, scale, selectedVectorNode, toOverlayPoint]);

  const draftCropOverlay = useMemo(() => {
    if (!draftCrop || draftCrop.width < 2 || draftCrop.height < 2) return null;
    return toOverlayRect(draftCrop);
  }, [draftCrop, toOverlayRect]);

  const draftCutoutOverlay = useMemo(() => {
    if (!draftCutout) return null;
    const span = Math.abs(draftCutout.endDst - draftCutout.startDst);
    if (span < 2) return null;
    const dstMin = Math.min(draftCutout.startDst, draftCutout.endDst);
    if (draftCutout.axis === "horizontal") {
      return {
        left: layout.imageOffsetX * scale,
        top: (layout.imageOffsetY + dstMin) * scale,
        width: cutoutLayout.effectiveWidth * scale,
        height: span * scale,
        spanPx: Math.round(span),
      };
    }
    return {
      left: (layout.imageOffsetX + dstMin) * scale,
      top: layout.imageOffsetY * scale,
      width: span * scale,
      height: cutoutLayout.effectiveHeight * scale,
      spanPx: Math.round(span),
    };
  }, [
    cutoutLayout.effectiveHeight,
    cutoutLayout.effectiveWidth,
    draftCutout,
    layout.imageOffsetX,
    layout.imageOffsetY,
    scale,
  ]);

  const cursorClass =
    activeTool === "select"
      ? "cursor-default"
      : activeTool === "text"
        ? "cursor-text"
        : activeTool === "cutout"
          ? cutoutAxis === "horizontal"
            ? "cursor-ns-resize"
            : "cursor-ew-resize"
          : "cursor-crosshair";

  const textEditorTypography = effectiveTextEditor
    ? getTextTypographySpec(effectiveTextEditor.fontFamily, effectiveTextEditor.fontSize)
    : null;
  const textEditorSurface = effectiveTextEditor
    ? getTextSurfaceSpec(
        effectiveTextEditor.ink,
        effectiveTextEditor.withPill,
        effectiveTextEditor.background,
      )
    : null;
  const textEditorBox = effectiveTextEditor
    ? computeInlineTextEditorGeometry({
        position: cutoutsActive
          ? {
              x: mapSourceCoordToCutout(effectiveTextEditor.position.x, cutoutLayout.slicesX),
              y: mapSourceCoordToCutout(effectiveTextEditor.position.y, cutoutLayout.slicesY),
            }
          : effectiveTextEditor.position,
        cropOrigin: cutoutsActive ? { x: 0, y: 0 } : { x: crop.x, y: crop.y },
        imageOffset: { x: layout.imageOffsetX, y: layout.imageOffsetY },
        scale,
        displayWidth,
        fontFamily: effectiveTextEditor.fontFamily,
        fontSize: effectiveTextEditor.fontSize,
        withPill: effectiveTextEditor.withPill,
      })
    : null;

  const cutoutSeamBadges = useMemo(() => {
    if (activeTool !== "cutout" || !doc.cutouts || doc.cutouts.length === 0) return [];
    const slotCounts = new Map<string, number>();
    const badges: {
      readonly id: string;
      readonly spanPx: number;
      readonly left: number;
      readonly top: number;
    }[] = [];

    for (const strip of doc.cutouts) {
      if (strip.end <= strip.start) continue;
      const isHoriz = strip.axis === "horizontal";
      const cropStart = isHoriz ? crop.y : crop.x;
      const cropEnd = isHoriz ? crop.y + crop.height : crop.x + crop.width;
      if (strip.end <= cropStart || strip.start >= cropEnd) continue;

      const slices = isHoriz ? cutoutLayout.slicesY : cutoutLayout.slicesX;
      const posDst = mapSourceCoordToCutout(Math.max(strip.start, cropStart), slices);
      const slotKey = `${strip.axis}:${Math.round(posDst)}`;
      const slotIndex = slotCounts.get(slotKey) ?? 0;
      slotCounts.set(slotKey, slotIndex + 1);

      const left = isHoriz
        ? Math.max(
            layout.imageOffsetX * scale + 24,
            (layout.imageOffsetX + cutoutLayout.effectiveWidth) * scale - 24 - slotIndex * 46,
          )
        : (layout.imageOffsetX + posDst) * scale;
      const top = isHoriz
        ? (layout.imageOffsetY + posDst) * scale
        : Math.max(
            layout.imageOffsetY * scale + 14,
            (layout.imageOffsetY + cutoutLayout.effectiveHeight) * scale - 24 - slotIndex * 24,
          );

      badges.push({
        id: strip.id,
        spanPx: Math.round(strip.end - strip.start),
        left,
        top,
      });
    }
    return badges;
  }, [
    activeTool,
    crop.height,
    crop.width,
    crop.x,
    crop.y,
    cutoutLayout.effectiveHeight,
    cutoutLayout.effectiveWidth,
    cutoutLayout.slicesX,
    cutoutLayout.slicesY,
    doc.cutouts,
    layout.imageOffsetX,
    layout.imageOffsetY,
    scale,
  ]);

  return (
    <div
      className="relative inline-block shrink-0 select-none"
      style={{ width: displayWidth, height: displayHeight }}
    >
      <canvas
        ref={canvasRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onDoubleClick={handleDoubleClick}
        className={cn("block rounded-sm shadow-[var(--shadow-overlay)] touch-none", cursorClass)}
        style={{ width: displayWidth, height: displayHeight }}
      />

      {/* Interactive Vector Handles for Selected Arrow / Line (Endpoint, Curve Bend & Rotation) */}
      {vectorOverlay && !textEditor ? (
        <>
          <svg
            aria-hidden="true"
            width={displayWidth}
            height={displayHeight}
            className="pointer-events-none absolute inset-0 z-10 overflow-visible"
          >
            {vectorOverlay.isCurved ? (
              <path
                d={`M ${vectorOverlay.startPx.x} ${vectorOverlay.startPx.y} L ${vectorOverlay.apexPx.x} ${vectorOverlay.apexPx.y} L ${vectorOverlay.endPx.x} ${vectorOverlay.endPx.y}`}
                fill="none"
                stroke="var(--foreground)"
                strokeOpacity={0.35}
                strokeWidth={1}
                strokeDasharray="3 3"
              />
            ) : null}
            {vectorOverlay.showRotateHandle ? (
              <line
                x1={vectorOverlay.rotateAnchorPx.x}
                y1={vectorOverlay.rotateAnchorPx.y}
                x2={vectorOverlay.rotatePointPx.x}
                y2={vectorOverlay.rotatePointPx.y}
                stroke="var(--foreground)"
                strokeOpacity={0.5}
                strokeWidth={1.25}
                strokeDasharray="2.5 2.5"
              />
            ) : null}
          </svg>

          {/* Curve / Bend Midpoint Handle (Arrows Only, Double-Click to Straighten) */}
          {vectorOverlay.showCurveHandle ? (
            <button
              type="button"
              aria-label="拖动弯曲箭头（双击拉直）"
              title="拖动弯曲箭头 · 双击拉直"
              onPointerDown={(e) => handleVectorHandlePointerDown(e, vectorOverlay.node, "curve")}
              onPointerMove={handleVectorHandlePointerMove}
              onPointerUp={handleVectorHandlePointerUp}
              onPointerCancel={handleVectorHandlePointerCancel}
              onLostPointerCapture={() => finishVectorHandleSession(true)}
              onDoubleClick={(e) => handleResetArrowCurve(e, vectorOverlay.node)}
              className={cn(
                "group absolute z-[15] flex size-7 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full touch-none outline-none focus-visible:ring-2 focus-visible:ring-ring",
                activeVectorHandle === "curve" ? "cursor-grabbing" : "cursor-grab",
              )}
              style={{
                left: vectorOverlay.apexPx.x,
                top: vectorOverlay.apexPx.y,
              }}
            >
              <span
                className={cn(
                  "block size-2.5 rotate-45 rounded-[2px] border-[1.5px] shadow-xs transition-transform group-hover:scale-125",
                  vectorOverlay.isCurved || activeVectorHandle === "curve"
                    ? "border-foreground bg-primary"
                    : "border-foreground bg-background",
                )}
              />
            </button>
          ) : null}

          {/* Dedicated Rotation Handle (Rotates Around Center Preserving Length & Curvature) */}
          {vectorOverlay.showRotateHandle ? (
            <button
              type="button"
              aria-label="拖动围绕中心旋转（按住 Shift 吸附 15°）"
              title="拖动旋转（按住 Shift 吸附 15°）"
              onPointerDown={(e) => handleVectorHandlePointerDown(e, vectorOverlay.node, "rotate")}
              onPointerMove={handleVectorHandlePointerMove}
              onPointerUp={handleVectorHandlePointerUp}
              onPointerCancel={handleVectorHandlePointerCancel}
              onLostPointerCapture={() => finishVectorHandleSession(true)}
              className={cn(
                "group absolute z-[15] flex size-7 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full touch-none outline-none focus-visible:ring-2 focus-visible:ring-ring",
                activeVectorHandle === "rotate" ? "cursor-grabbing" : "cursor-grab",
              )}
              style={{
                left: vectorOverlay.rotatePointPx.x,
                top: vectorOverlay.rotatePointPx.y,
              }}
            >
              <span
                className={cn(
                  "inline-flex size-5 items-center justify-center rounded-full border bg-background/95 text-foreground shadow-xs transition-transform group-hover:scale-110",
                  activeVectorHandle === "rotate"
                    ? "border-foreground ring-2 ring-ring/40"
                    : "border-foreground/75",
                )}
              >
                <RotateCwIcon className="size-3" />
              </span>
            </button>
          ) : null}

          {/* Start (Tail) Endpoint Handle */}
          <button
            type="button"
            aria-label={
              vectorOverlay.isArrow
                ? "拖动调整箭尾位置（按住 Shift 吸附 15°）"
                : "拖动调整起点（按住 Shift 吸附 15°）"
            }
            title={
              vectorOverlay.isArrow
                ? "拖动调整箭尾（按住 Shift 吸附 15°）"
                : "拖动调整起点（按住 Shift 吸附 15°）"
            }
            onPointerDown={(e) => handleVectorHandlePointerDown(e, vectorOverlay.node, "start")}
            onPointerMove={handleVectorHandlePointerMove}
            onPointerUp={handleVectorHandlePointerUp}
            onPointerCancel={handleVectorHandlePointerCancel}
            onLostPointerCapture={() => finishVectorHandleSession(true)}
            className="group absolute z-20 flex size-7 -translate-x-1/2 -translate-y-1/2 cursor-move items-center justify-center rounded-full touch-none outline-none focus-visible:ring-2 focus-visible:ring-ring"
            style={{
              left: vectorOverlay.startPx.x,
              top: vectorOverlay.startPx.y,
            }}
          >
            <span
              className={cn(
                "block size-2.5 rounded-full border-[1.5px] border-foreground bg-background shadow-xs transition-transform group-hover:scale-125",
                activeVectorHandle === "start" && "scale-125 ring-2 ring-ring/40",
              )}
            />
          </button>

          {/* End (Tip) Endpoint Handle */}
          <button
            type="button"
            aria-label={
              vectorOverlay.isArrow
                ? "拖动调整箭头长度与方向（按住 Shift 吸附 15°）"
                : "拖动调整终点（按住 Shift 吸附 15°）"
            }
            title={
              vectorOverlay.isArrow
                ? "拖动调整长度与方向（按住 Shift 吸附 15°）"
                : "拖动调整终点（按住 Shift 吸附 15°）"
            }
            onPointerDown={(e) => handleVectorHandlePointerDown(e, vectorOverlay.node, "end")}
            onPointerMove={handleVectorHandlePointerMove}
            onPointerUp={handleVectorHandlePointerUp}
            onPointerCancel={handleVectorHandlePointerCancel}
            onLostPointerCapture={() => finishVectorHandleSession(true)}
            className="group absolute z-20 flex size-7 -translate-x-1/2 -translate-y-1/2 cursor-move items-center justify-center rounded-full touch-none outline-none focus-visible:ring-2 focus-visible:ring-ring"
            style={{
              left: vectorOverlay.endPx.x,
              top: vectorOverlay.endPx.y,
            }}
          >
            <span
              className={cn(
                "inline-flex size-3 items-center justify-center rounded-full border-[1.5px] border-foreground bg-background shadow-xs transition-transform group-hover:scale-125",
                activeVectorHandle === "end" && "scale-125 ring-2 ring-ring/40",
              )}
            >
              <span className="size-1 rounded-full bg-foreground" />
            </span>
          </button>
        </>
      ) : null}

      {/* Selected Node Bounding Frame (Interactive 4-Corner Resize for Highlighter / Shapes; Clean Frame Only for Text / Step) */}
      {selectedBox && !textEditor ? (
        <>
          <div
            aria-hidden="true"
            className="pointer-events-none absolute border border-foreground/80"
            style={{
              left: selectedBox.left - 2,
              top: selectedBox.top - 2,
              width: selectedBox.width + 4,
              height: selectedBox.height + 4,
            }}
          />
          {selectedResizableNode
            ? BOX_RESIZE_CORNERS.map((item) => {
                const cornerLeft =
                  item.handle === "nw" || item.handle === "sw"
                    ? selectedBox.left - 2
                    : selectedBox.left + selectedBox.width + 2;
                const cornerTop =
                  item.handle === "nw" || item.handle === "ne"
                    ? selectedBox.top - 2
                    : selectedBox.top + selectedBox.height + 2;
                const isActive = activeResizeCorner === item.handle;

                return (
                  <button
                    key={item.handle}
                    type="button"
                    aria-label={item.label}
                    title={item.label}
                    onPointerDown={(e) =>
                      handleBoxResizePointerDown(e, selectedResizableNode, item.handle)
                    }
                    onPointerMove={handleBoxResizePointerMove}
                    onPointerUp={handleBoxResizePointerUp}
                    onPointerCancel={handleBoxResizePointerCancel}
                    onLostPointerCapture={() => finishBoxResizeSession(true)}
                    className={cn(
                      "group absolute z-20 flex size-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full touch-none outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      item.cursor,
                    )}
                    style={{
                      left: cornerLeft,
                      top: cornerTop,
                    }}
                  >
                    <span
                      className={cn(
                        "block size-2.5 rounded-xs border-[1.5px] border-foreground bg-background shadow-xs transition-transform group-hover:scale-125",
                        isActive && "scale-125 ring-2 ring-ring/40",
                      )}
                    />
                  </button>
                );
              })
            : null}
          {selectedResizableNode && selectedResizableNode.type !== "freehand"
            ? BOX_RESIZE_EDGES.map((item) => {
                if (item.axis === "horizontal" && selectedBox.width < 36) return null;
                if (item.axis === "vertical" && selectedBox.height < 36) return null;
                const edgeLeft =
                  item.handle === "w"
                    ? selectedBox.left - 2
                    : item.handle === "e"
                      ? selectedBox.left + selectedBox.width + 2
                      : selectedBox.left + selectedBox.width / 2;
                const edgeTop =
                  item.handle === "n"
                    ? selectedBox.top - 2
                    : item.handle === "s"
                      ? selectedBox.top + selectedBox.height + 2
                      : selectedBox.top + selectedBox.height / 2;
                const isActive = activeResizeCorner === item.handle;

                return (
                  <button
                    key={item.handle}
                    type="button"
                    aria-label={item.label}
                    title={item.label}
                    onPointerDown={(e) =>
                      handleBoxResizePointerDown(e, selectedResizableNode, item.handle)
                    }
                    onPointerMove={handleBoxResizePointerMove}
                    onPointerUp={handleBoxResizePointerUp}
                    onPointerCancel={handleBoxResizePointerCancel}
                    onLostPointerCapture={() => finishBoxResizeSession(true)}
                    className={cn(
                      "group absolute z-20 flex size-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full touch-none outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      item.cursor,
                    )}
                    style={{
                      left: edgeLeft,
                      top: edgeTop,
                    }}
                  >
                    <span
                      className={cn(
                        "block rounded-full border-[1.5px] border-foreground bg-background shadow-xs transition-transform group-hover:scale-125",
                        item.axis === "horizontal" ? "h-1.5 w-3.5" : "h-3.5 w-1.5",
                        isActive && "scale-125 ring-2 ring-ring/40",
                      )}
                    />
                  </button>
                );
              })
            : null}
        </>
      ) : null}

      {/* Compact Live Readout Pill (Shown Only During Active Vector or Corner Handle Drag) */}
      {handleReadout && !textEditor ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute z-30 -translate-x-1/2 -translate-y-full rounded-sm border bg-popover px-1.5 py-0.5 font-mono text-[10px] font-medium text-popover-foreground tabular-nums whitespace-nowrap shadow-[var(--shadow-card)]"
          style={{
            left: handleReadout.left,
            top: Math.max(22, handleReadout.top - 16),
          }}
        >
          {handleReadout.label}
        </div>
      ) : null}

      {/* Interactive Crop Drag Preview */}
      {draftCropOverlay && draftCrop ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute border border-dashed border-foreground bg-background/10"
          style={{
            left: draftCropOverlay.left,
            top: draftCropOverlay.top,
            width: draftCropOverlay.width,
            height: draftCropOverlay.height,
          }}
        >
          <span className="absolute -top-6 left-0 inline-flex h-5 items-center rounded-sm border bg-popover px-1.5 font-mono text-[10px] font-medium text-popover-foreground tabular-nums whitespace-nowrap shadow-[var(--shadow-card)]">
            {draftCrop.width} × {draftCrop.height}
          </span>
        </div>
      ) : null}

      {/* Interactive Cut-out Strip Drag Preview */}
      {draftCutoutOverlay ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute z-20 border border-dashed border-destructive/85 bg-destructive/20"
          style={{
            left: draftCutoutOverlay.left,
            top: draftCutoutOverlay.top,
            width: draftCutoutOverlay.width,
            height: draftCutoutOverlay.height,
          }}
        >
          <span className="absolute top-1 left-2 inline-flex h-5 items-center rounded-sm border border-destructive/40 bg-popover px-1.5 font-mono text-[10px] font-medium text-destructive tabular-nums whitespace-nowrap shadow-[var(--shadow-card)]">
            裁除 {draftCutoutOverlay.spanPx}px
          </span>
        </div>
      ) : null}

      {/* Removable Seam Badges when Cutout Tool is Active */}
      {cutoutSeamBadges.map((badge) => (
        <button
          key={badge.id}
          type="button"
          aria-label="撤销此裁除带"
          title={`撤销裁除 (${badge.spanPx}px)`}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => onCommitDocument(removeCutoutStrip(doc, badge.id))}
          className="absolute z-20 inline-flex h-5 -translate-x-1/2 -translate-y-1/2 items-center gap-0.5 rounded-full border border-border bg-popover px-1.5 font-mono text-[10px] text-muted-foreground tabular-nums shadow-xs transition-colors hover:border-destructive/60 hover:text-destructive"
          style={{ left: badge.left, top: badge.top }}
        >
          <XIcon className="size-2.5" />
          <span>{badge.spanPx}</span>
        </button>
      ))}

      {/* Auto-Redact Privacy Candidate Overlay Boxes */}
      {privacyCandidates.map((candidate) => {
        const box = toOverlayRect(candidate.rect);
        const outOfView =
          box.left + box.width < 0 ||
          box.top + box.height < 0 ||
          box.left > displayWidth ||
          box.top > displayHeight;
        if (outOfView) return null;

        const chipAbove = box.top >= 26;

        return (
          <div
            key={candidate.id}
            onPointerDown={(e) => e.stopPropagation()}
            className="absolute rounded-xs border border-dashed border-warning bg-warning-soft/50 transition-colors hover:bg-warning-soft/75"
            style={{
              left: box.left,
              top: box.top,
              width: Math.max(12, box.width),
              height: Math.max(12, box.height),
            }}
          >
            {/* Clicking the dashed region itself applies redaction */}
            <button
              type="button"
              aria-label={`一键脱敏 ${candidate.label}`}
              onClick={() => onApplyCandidate(candidate.id)}
              className="absolute inset-0 cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-warning"
            />

            {/* Floating Solid 1px Hairline Action Chip */}
            <div
              className={cn(
                "absolute left-0 z-20 flex h-6 max-w-48 items-center gap-1 rounded-md border border-warning/70 bg-popover px-1.5 text-[11px] text-popover-foreground shadow-[var(--shadow-card)]",
                chipAbove ? "-top-7" : "top-full mt-1",
              )}
            >
              <button
                type="button"
                onClick={() => onApplyCandidate(candidate.id)}
                className="flex min-w-0 items-center gap-1 font-medium whitespace-nowrap hover:text-warning"
                title={`点击遮罩：${candidate.matchedText}`}
              >
                <ShieldAlertIcon className="size-3 shrink-0 text-warning" />
                <span className="min-w-0 truncate">{candidate.label}</span>
              </button>
              <button
                type="button"
                aria-label={`忽略 ${candidate.label}`}
                onClick={() => onDismissCandidate(candidate.id)}
                className="inline-flex size-4 shrink-0 items-center justify-center rounded-xs text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <XIcon className="size-2.5" />
              </button>
            </div>
          </div>
        );
      })}

      {/* Native WYSIWYG Inline Text Input (Auto-sized to match rendered text + full Chinese IME support) */}
      {effectiveTextEditor && textEditorBox && textEditorTypography && textEditorSurface ? (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          className="absolute z-30 inline-flex items-center overflow-hidden"
          style={{
            left: textEditorBox.left,
            top: textEditorBox.top,
            height: textEditorBox.height,
            maxWidth: textEditorBox.maxWidth,
            backgroundColor: textEditorSurface.backgroundColor,
            borderRadius: `${textEditorBox.borderRadius}px`,
            boxShadow: effectiveTextEditor.withPill
              ? `inset 0 0 0 ${textEditorBox.borderWidth}px ${textEditorSurface.borderColor}, 0 0 0 1.5px var(--ring)`
              : "0 0 0 1.5px var(--ring)",
          }}
        >
          <span
            aria-hidden="true"
            className="pointer-events-none invisible block whitespace-pre"
            style={{
              fontFamily: textEditorTypography.fontFamily,
              fontWeight: textEditorTypography.fontWeight,
              fontSize: `${textEditorBox.fontSize}px`,
              lineHeight: `${textEditorBox.lineHeight}px`,
              letterSpacing: "0px",
              paddingLeft: `${textEditorBox.padX}px`,
              paddingRight: `${textEditorBox.padRight}px`,
              minWidth: `${textEditorBox.minWidth}px`,
            }}
          >
            {effectiveTextEditor.value.length > 0
              ? effectiveTextEditor.value
              : TEXT_EDITOR_PLACEHOLDER}
          </span>
          <input
            ref={textInputRef}
            type="text"
            size={1}
            aria-label="文字标注内容"
            value={effectiveTextEditor.value}
            placeholder={TEXT_EDITOR_PLACEHOLDER}
            onChange={(e) =>
              setTextEditor((prev) => (prev ? { ...prev, value: e.target.value } : null))
            }
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={() => {
              isComposingRef.current = false;
            }}
            onKeyDown={handleTextKeyDown}
            onBlur={() => {
              if (!textCancelledRef.current && effectiveTextEditor) {
                commitTextEditor(effectiveTextEditor);
              }
            }}
            className="absolute inset-0 size-full border-0 bg-transparent p-0 outline-none placeholder:text-current/45"
            style={{
              fontFamily: textEditorTypography.fontFamily,
              fontWeight: textEditorTypography.fontWeight,
              fontSize: `${textEditorBox.fontSize}px`,
              lineHeight: `${textEditorBox.lineHeight}px`,
              letterSpacing: "0px",
              paddingLeft: `${textEditorBox.padX}px`,
              paddingRight: `${textEditorBox.padRight}px`,
              paddingTop: `${textEditorBox.padY}px`,
              paddingBottom: `${textEditorBox.padY}px`,
              color: textEditorSurface.textColor,
              caretColor: textEditorSurface.textColor,
              textShadow:
                !effectiveTextEditor.withPill && effectiveTextEditor.halo
                  ? `0 0 2px ${getInkSpec(effectiveTextEditor.ink).halo}`
                  : undefined,
            }}
          />
        </div>
      ) : null}
    </div>
  );
}
