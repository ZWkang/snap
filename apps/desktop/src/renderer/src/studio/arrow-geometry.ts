import type { ArrowAnnotationNode, LineAnnotationNode, Point, Rect } from "@snap/core";

export function translateVectorNode<T extends ArrowAnnotationNode | LineAnnotationNode>(
  node: T,
  dx: number,
  dy: number,
): T {
  return {
    ...node,
    start: { x: Math.round(node.start.x + dx), y: Math.round(node.start.y + dy) },
    end: { x: Math.round(node.end.x + dx), y: Math.round(node.end.y + dy) },
  };
}

export const ARROW_MIN_LENGTH_PX = 10;
export const ARROW_CURVE_SNAP_PX = 10;
export const ARROW_ROTATE_STEM_SCREEN_PX = 28;
export const ARROW_CURVE_HANDLE_MIN_SCREEN_LEN = 44;

export function pointToSegmentDistance(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 0.001) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  const projX = a.x + t * dx;
  const projY = a.y + t * dy;
  return Math.hypot(p.x - projX, p.y - projY);
}

/**
 * Computes the quadratic Bezier control point for a curved arrow using the
 * arrow's perpendicular unit normal at its midpoint.
 */
export function computeArrowControlPoint(start: Point, end: Point, curveOffset: number): Point {
  const mx = (start.x + end.x) / 2;
  const my = (start.y + end.y) / 2;
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len;
  const ny = dx / len;
  return { x: mx + nx * curveOffset, y: my + ny * curveOffset };
}

export function evaluateQuadraticBezier(p0: Point, p1: Point, p2: Point, t: number): Point {
  const inv = 1 - t;
  return {
    x: inv * inv * p0.x + 2 * inv * t * p1.x + t * t * p2.x,
    y: inv * inv * p0.y + 2 * inv * t * p1.y + t * t * p2.y,
  };
}

/**
 * Visual midpoint (apex, t = 0.5) on the rendered arrow shaft.
 * For a quadratic Bezier with control point `mid + n * curveOffset`, B(0.5) = mid + n * (curveOffset / 2).
 */
export function computeArrowCurveApex(start: Point, end: Point, curveOffset = 0): Point {
  const mid: Point = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
  if (Math.abs(curveOffset) <= 0.5) return mid;
  const ctrl = computeArrowControlPoint(start, end, curveOffset);
  return evaluateQuadraticBezier(start, ctrl, end, 0.5);
}

/**
 * Maps a dragged curve-handle cursor position to a signed `curveOffset` such that
 * the curve apex B(0.5) tracks the cursor 1:1, with a straight-line magnetic snap near 0.
 */
export function computeArrowCurveOffsetFromPoint(
  start: Point,
  end: Point,
  cursor: Point,
  snapThresholdPx = ARROW_CURVE_SNAP_PX,
): number {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const len = Math.hypot(dx, dy);
  if (len < 1) return 0;

  const mx = (start.x + end.x) / 2;
  const my = (start.y + end.y) / 2;
  const nx = -dy / len;
  const ny = dx / len;

  const signedDist = (cursor.x - mx) * nx + (cursor.y - my) * ny;
  const maxOffset = Math.max(240, len * 1.5);
  const rawOffset = Math.max(-maxOffset, Math.min(maxOffset, signedDist * 2));

  if (Math.abs(rawOffset) < snapThresholdPx) {
    return 0;
  }
  return Math.round(rawOffset);
}

export function normalizeAngleDegrees(angleRad: number): number {
  const deg = Math.round((angleRad * 180) / Math.PI);
  return ((deg % 360) + 360) % 360;
}

/**
 * Computes the updated endpoint when dragging either tail (`start`) or tip (`end`)
 * relative to the opposite fixed `anchor`, with optional 15° Shift snapping and minimum length guard.
 */
export function computeArrowEndpointUpdate(
  anchor: Point,
  target: Point,
  options?: {
    readonly snapAngle?: boolean;
    readonly minLength?: number;
  },
): Point {
  const minLength = options?.minLength ?? ARROW_MIN_LENGTH_PX;
  const dx = target.x - anchor.x;
  const dy = target.y - anchor.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 0.001) {
    return { x: Math.round(anchor.x + minLength), y: Math.round(anchor.y) };
  }

  let angle = Math.atan2(dy, dx);
  if (options?.snapAngle) {
    const step = Math.PI / 12; // 15°
    angle = Math.round(angle / step) * step;
  }

  const clampedDist = Math.max(minLength, dist);
  return {
    x: Math.round(anchor.x + Math.cos(angle) * clampedDist),
    y: Math.round(anchor.y + Math.sin(angle) * clampedDist),
  };
}

/**
 * Rotates an arrow or line rigidly around its midpoint preserving exact original length
 * (and `curveOffset`, since curvature is stored in the local perpendicular frame).
 */
export function computeArrowRotationUpdate(
  originStart: Point,
  originEnd: Point,
  pointerAngleRad: number,
  originPointerAngleRad: number,
  options?: { readonly snapAngle?: boolean },
): { readonly start: Point; readonly end: Point; readonly angleDeg: number } {
  const midX = (originStart.x + originEnd.x) / 2;
  const midY = (originStart.y + originEnd.y) / 2;
  const originDx = originEnd.x - originStart.x;
  const originDy = originEnd.y - originStart.y;
  const halfLen = Math.hypot(originDx, originDy) / 2;
  const originAngle = Math.atan2(originDy, originDx);

  let nextAngle = originAngle + (pointerAngleRad - originPointerAngleRad);
  if (options?.snapAngle) {
    const step = Math.PI / 12; // 15°
    nextAngle = Math.round(nextAngle / step) * step;
  }

  const cos = Math.cos(nextAngle);
  const sin = Math.sin(nextAngle);
  return {
    start: {
      x: Math.round(midX - cos * halfLen),
      y: Math.round(midY - sin * halfLen),
    },
    end: {
      x: Math.round(midX + cos * halfLen),
      y: Math.round(midY + sin * halfLen),
    },
    angleDeg: normalizeAngleDegrees(nextAngle),
  };
}

/**
 * Places the rotation handle on a short perpendicular stem off the midpoint,
 * always opposite any curve bow so it never collides with endpoints or the curve handle.
 */
export function computeRotateHandlePosition(
  start: Point,
  end: Point,
  curveOffset: number,
  scale: number,
  options?: {
    readonly preferredSide?: 1 | -1;
    readonly cropTop?: number;
  },
): { readonly anchor: Point; readonly point: Point; readonly side: 1 | -1 } {
  const safeScale = Math.max(0.25, Number.isFinite(scale) ? scale : 1);
  const mid: Point = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len;
  const ny = dx / len;
  const stemDoc = ARROW_ROTATE_STEM_SCREEN_PX / safeScale;

  let side: 1 | -1;
  if (options?.preferredSide !== undefined) {
    side = options.preferredSide;
  } else if (Math.abs(curveOffset) > 0.5) {
    side = curveOffset > 0 ? -1 : 1;
  } else {
    side = ny <= 0 ? 1 : -1;
    const minVisibleTop = (options?.cropTop ?? 0) + 18 / safeScale;
    if (mid.y + side * ny * stemDoc < minVisibleTop) {
      side = side === 1 ? -1 : 1;
    }
  }

  return {
    anchor: mid,
    point: {
      x: mid.x + side * nx * stemDoc,
      y: mid.y + side * ny * stemDoc,
    },
    side,
  };
}

/**
 * Shortest distance from a point to a straight or curved arrow shaft, used for generous hit-testing.
 */
export function distanceToArrowShaft(pt: Point, start: Point, end: Point, curveOffset = 0): number {
  if (Math.abs(curveOffset) <= 0.5) {
    return pointToSegmentDistance(pt, start, end);
  }
  const ctrl = computeArrowControlPoint(start, end, curveOffset);
  const steps = 16;
  let minDist = Number.POSITIVE_INFINITY;
  let prev = start;
  for (let i = 1; i <= steps; i += 1) {
    const curr = evaluateQuadraticBezier(start, ctrl, end, i / steps);
    const d = pointToSegmentDistance(pt, prev, curr);
    if (d < minDist) minDist = d;
    prev = curr;
  }
  return minDist;
}

/**
 * Computes exact axis-aligned logical bounding box of a straight or curved arrow/line.
 */
export function computeArrowBounds(start: Point, end: Point, curveOffset = 0, pad = 6): Rect {
  let minX = Math.min(start.x, end.x);
  let minY = Math.min(start.y, end.y);
  let maxX = Math.max(start.x, end.x);
  let maxY = Math.max(start.y, end.y);

  if (Math.abs(curveOffset) > 0.5) {
    const ctrl = computeArrowControlPoint(start, end, curveOffset);
    const denomX = start.x - 2 * ctrl.x + end.x;
    if (Math.abs(denomX) > 1e-6) {
      const tx = (start.x - ctrl.x) / denomX;
      if (tx > 0 && tx < 1) {
        const bx = evaluateQuadraticBezier(start, ctrl, end, tx).x;
        minX = Math.min(minX, bx);
        maxX = Math.max(maxX, bx);
      }
    }
    const denomY = start.y - 2 * ctrl.y + end.y;
    if (Math.abs(denomY) > 1e-6) {
      const ty = (start.y - ctrl.y) / denomY;
      if (ty > 0 && ty < 1) {
        const by = evaluateQuadraticBezier(start, ctrl, end, ty).y;
        minY = Math.min(minY, by);
        maxY = Math.max(maxY, by);
      }
    }
  }

  return {
    x: minX - pad,
    y: minY - pad,
    width: Math.max(12, maxX - minX + pad * 2),
    height: Math.max(12, maxY - minY + pad * 2),
  };
}
