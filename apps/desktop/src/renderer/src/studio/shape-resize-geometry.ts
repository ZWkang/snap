import type {
  AnnotationNode,
  EllipseAnnotationNode,
  FreehandAnnotationNode,
  Point,
  Rect,
  RectAnnotationNode,
  RedactAnnotationNode,
  SpotlightAnnotationNode,
} from "@snap/core";

export type ResizeCorner = "nw" | "ne" | "sw" | "se";

export type ResizableBoxNode =
  | RectAnnotationNode
  | EllipseAnnotationNode
  | RedactAnnotationNode
  | SpotlightAnnotationNode
  | FreehandAnnotationNode;

export function isResizableBoxNode(node: AnnotationNode | null): node is ResizableBoxNode {
  return (
    node !== null &&
    (node.type === "rect" ||
      node.type === "ellipse" ||
      node.type === "redact" ||
      node.type === "spotlight" ||
      node.type === "freehand")
  );
}

export function computeFreehandVisualPad(node: FreehandAnnotationNode): number {
  return node.highlighter ? Math.max(8, node.strokeWidth * 2.25) : node.strokeWidth + 4;
}

/**
 * Resizes an axis-aligned rectangle from one of its four corners anchored at the opposite corner,
 * enforcing minimum dimensions and optional Shift aspect-ratio preservation.
 */
export function computeResizedRect(
  origin: Rect,
  corner: ResizeCorner,
  cursor: Point,
  options?: {
    readonly minWidth?: number;
    readonly minHeight?: number;
    readonly preserveAspect?: boolean;
  },
): Rect {
  const minW = Math.max(8, options?.minWidth ?? 12);
  const minH = Math.max(8, options?.minHeight ?? 12);

  const isWest = corner === "nw" || corner === "sw";
  const isNorth = corner === "nw" || corner === "ne";
  const anchorX = isWest ? origin.x + origin.width : origin.x;
  const anchorY = isNorth ? origin.y + origin.height : origin.y;
  const dirX = isWest ? -1 : 1;
  const dirY = isNorth ? -1 : 1;

  let width = Math.max(minW, (cursor.x - anchorX) * dirX);
  let height = Math.max(minH, (cursor.y - anchorY) * dirY);

  if (options?.preserveAspect && origin.width > 0 && origin.height > 0) {
    const scale = Math.max(width / origin.width, height / origin.height);
    width = origin.width * scale;
    height = origin.height * scale;
    if (width < minW || height < minH) {
      const minScale = Math.max(minW / origin.width, minH / origin.height);
      width = origin.width * minScale;
      height = origin.height * minScale;
    }
  }

  const x = isWest ? anchorX - width : anchorX;
  const y = isNorth ? anchorY - height : anchorY;

  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
  };
}

/**
 * Resizes a box-based shape (`rect`, `ellipse`, `redact`, `spotlight`) or scales a `freehand`
 * (pen / highlighter) stroke from any of its 4 bounding corners while preserving all style tokens.
 */
export function computeCornerResizedNode<T extends ResizableBoxNode>(
  originNode: T,
  corner: ResizeCorner,
  cursor: Point,
  options?: { readonly preserveAspect?: boolean },
): T {
  if (originNode.type !== "freehand") {
    const nextRect = computeResizedRect(originNode.rect, corner, cursor, {
      minWidth: 12,
      minHeight: 12,
      preserveAspect: options?.preserveAspect,
    });
    return {
      ...originNode,
      rect: nextRect,
    };
  }

  if (originNode.points.length === 0) {
    return originNode;
  }

  let rawMinX = Number.POSITIVE_INFINITY;
  let rawMinY = Number.POSITIVE_INFINITY;
  let rawMaxX = Number.NEGATIVE_INFINITY;
  let rawMaxY = Number.NEGATIVE_INFINITY;
  for (const pt of originNode.points) {
    if (pt.x < rawMinX) rawMinX = pt.x;
    if (pt.y < rawMinY) rawMinY = pt.y;
    if (pt.x > rawMaxX) rawMaxX = pt.x;
    if (pt.y > rawMaxY) rawMaxY = pt.y;
  }

  const rawW = rawMaxX - rawMinX;
  const rawH = rawMaxY - rawMinY;
  const pad = computeFreehandVisualPad(originNode);
  const originVisual: Rect = {
    x: rawMinX - pad,
    y: rawMinY - pad,
    width: Math.max(12, rawW + pad * 2),
    height: Math.max(12, rawH + pad * 2),
  };

  const nextVisual = computeResizedRect(originVisual, corner, cursor, {
    minWidth: Math.max(16, pad * 2 + 4),
    minHeight: Math.max(16, pad * 2 + 4),
    preserveAspect: options?.preserveAspect,
  });

  const nextInnerX = nextVisual.x + pad;
  const nextInnerY = nextVisual.y + pad;
  const nextInnerW = Math.max(0, nextVisual.width - pad * 2);
  const nextInnerH = Math.max(0, nextVisual.height - pad * 2);

  const nextPoints: Point[] = originNode.points.map((pt) => {
    const x =
      rawW >= 2
        ? nextInnerX + ((pt.x - rawMinX) / rawW) * nextInnerW
        : nextVisual.x + nextVisual.width / 2;
    const y =
      rawH >= 2
        ? nextInnerY + ((pt.y - rawMinY) / rawH) * nextInnerH
        : nextVisual.y + nextVisual.height / 2;
    return {
      x: Math.round(x * 10) / 10,
      y: Math.round(y * 10) / 10,
    };
  });

  return {
    ...originNode,
    points: nextPoints,
  };
}
