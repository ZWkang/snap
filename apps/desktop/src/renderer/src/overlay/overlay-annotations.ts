import {
  FRAME_PRESETS,
  resizeRectByHandle,
  type AnnotationNode,
  type Point,
  type Rect,
  type ResizeHandle,
  type SnapDocument,
} from "@snap/core";
import type { OverlayInitialAnnotationsPayload } from "../../../shared/ipc";

export type OverlayAnnotTool =
  | "none"
  | "rect"
  | "ellipse"
  | "arrow"
  | "freehand"
  | "text"
  | "redact"
  | "step";

export type OverlayRedactStyle = "mosaic" | "blur" | "solid";

export type ArrowKeyName = "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight";

/**
 * Adjusts a single selection edge outward (`shrink = false`) or inward (`shrink = true`)
 * by `stepPx` while clamping cleanly to `bounds` and preserving `minSize`.
 */
export function adjustSelectionEdgeByKey(
  rect: Rect,
  key: ArrowKeyName,
  shrink: boolean,
  bounds: Rect,
  stepPx = 1,
  minSize = 8,
): Rect {
  const delta = Math.max(1, Math.round(stepPx));
  let handle: ResizeHandle;
  let dx = 0;
  let dy = 0;
  switch (key) {
    case "ArrowRight":
      handle = "e";
      dx = shrink ? -delta : delta;
      break;
    case "ArrowLeft":
      handle = "w";
      dx = shrink ? delta : -delta;
      break;
    case "ArrowDown":
      handle = "s";
      dy = shrink ? -delta : delta;
      break;
    case "ArrowUp":
      handle = "n";
      dy = shrink ? delta : -delta;
      break;
  }
  return resizeRectByHandle(rect, handle, dx, dy, bounds, minSize);
}

function shiftPoint(pt: Point, offsetX: number, offsetY: number): Point {
  return {
    x: Number((pt.x - offsetX).toFixed(2)),
    y: Number((pt.y - offsetY).toFixed(2)),
  };
}

function shiftRect(rect: Rect, offsetX: number, offsetY: number): Rect {
  return {
    x: Number((rect.x - offsetX).toFixed(2)),
    y: Number((rect.y - offsetY).toFixed(2)),
    width: rect.width,
    height: rect.height,
  };
}

/**
 * Translates a display-local overlay annotation node into selection-local document coordinates
 * so resizing the capture selection before commit keeps annotations pinned to screen content.
 */
export function translateAnnotationNodeToSelection(
  node: AnnotationNode,
  offsetX: number,
  offsetY: number,
): AnnotationNode {
  switch (node.type) {
    case "rect":
    case "ellipse":
    case "redact":
    case "spotlight":
    case "loupe":
    case "image":
      return {
        ...node,
        rect: shiftRect(node.rect, offsetX, offsetY),
      };
    case "line":
    case "arrow":
      return {
        ...node,
        start: shiftPoint(node.start, offsetX, offsetY),
        end: shiftPoint(node.end, offsetX, offsetY),
      };
    case "freehand":
      return {
        ...node,
        points: node.points.map((pt) => shiftPoint(pt, offsetX, offsetY)),
      };
    case "text":
    case "step":
      return {
        ...node,
        position: shiftPoint(node.position, offsetX, offsetY),
      };
  }
}

export function buildSelectionAnnotationsPayload(
  nodes: Readonly<Record<string, AnnotationNode>>,
  nodeOrder: readonly string[],
  selection: Rect,
): OverlayInitialAnnotationsPayload {
  const translatedNodes: Record<string, AnnotationNode> = {};
  const validOrder: string[] = [];
  for (const id of nodeOrder) {
    const node = nodes[id];
    if (!node) continue;
    translatedNodes[id] = translateAnnotationNodeToSelection(node, selection.x, selection.y);
    validOrder.push(id);
  }
  return {
    nodes: translatedNodes,
    nodeOrder: validOrder,
  };
}

export function buildOverlayRenderDocument(params: {
  readonly sessionId: string;
  readonly displayWidth: number;
  readonly displayHeight: number;
  readonly scaleFactor: number;
  readonly selection: Rect;
  readonly nodes: Readonly<Record<string, AnnotationNode>>;
  readonly nodeOrder: readonly string[];
  readonly draftNode?: AnnotationNode | null;
}): SnapDocument {
  const nodes: Record<string, AnnotationNode> = { ...params.nodes };
  const nodeOrder = [...params.nodeOrder];
  if (params.draftNode) {
    nodes[params.draftNode.id] = params.draftNode;
    if (!nodeOrder.includes(params.draftNode.id)) {
      nodeOrder.push(params.draftNode.id);
    }
  }
  return {
    schemaVersion: 1,
    id: `overlay-${params.sessionId}`,
    createdAt: "",
    source: {
      width: params.displayWidth,
      height: params.displayHeight,
      scaleFactor: params.scaleFactor,
      colorSpace: "srgb",
    },
    cropRect: params.selection,
    backdrop: FRAME_PRESETS.none,
    nodes,
    nodeOrder,
    burnedInRedactions: false,
  };
}
