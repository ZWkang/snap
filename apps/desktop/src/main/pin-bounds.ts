export interface PinRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface PinPoint {
  readonly x: number;
  readonly y: number;
}

export interface PinDisplayArea {
  readonly bounds: PinRect;
  readonly workArea: PinRect;
}

export interface PinDragAnchor {
  readonly windowX: number;
  readonly windowY: number;
  readonly cursorX: number;
  readonly cursorY: number;
}

export interface ClickThroughCandidate {
  readonly pinId: string;
  readonly visible: boolean;
  readonly clickThrough: boolean;
  readonly bounds: PinRect;
}

const SEAM_TOLERANCE_PX = 8;

function clampNumber(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

export function pointInRect(point: PinPoint, rect: PinRect): boolean {
  return (
    point.x >= rect.x &&
    point.x <= rect.x + rect.width &&
    point.y >= rect.y &&
    point.y <= rect.y + rect.height
  );
}

function rangesOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && bStart < aEnd;
}

function distanceSquaredToRect(point: PinPoint, rect: PinRect): number {
  const nearestX = clampNumber(point.x, rect.x, rect.x + rect.width);
  const nearestY = clampNumber(point.y, rect.y, rect.y + rect.height);
  const dx = point.x - nearestX;
  const dy = point.y - nearestY;
  return dx * dx + dy * dy;
}

export function findDisplayForPoint(
  point: PinPoint,
  displays: readonly PinDisplayArea[],
): PinDisplayArea | null {
  if (displays.length === 0) return null;
  for (const display of displays) {
    if (pointInRect(point, display.bounds)) {
      return display;
    }
  }
  let best = displays[0] ?? null;
  let bestDist = best ? distanceSquaredToRect(point, best.bounds) : Number.POSITIVE_INFINITY;
  for (let i = 1; i < displays.length; i += 1) {
    const candidate = displays[i];
    if (!candidate) continue;
    const dist = distanceSquaredToRect(point, candidate.bounds);
    if (dist < bestDist) {
      best = candidate;
      bestDist = dist;
    }
  }
  return best;
}

/**
 * Strictly clamps a pin rectangle inside a single display's workArea so it never hides
 * under the macOS menu bar or slides off-screen.
 */
export function clampBoundsToWorkArea(rect: PinRect, workArea: PinRect): PinRect {
  const width = Math.max(1, Math.round(rect.width));
  const height = Math.max(1, Math.round(rect.height));
  const maxX = Math.max(workArea.x, workArea.x + workArea.width - width);
  const maxY = Math.max(workArea.y, workArea.y + workArea.height - height);
  return {
    x: Math.round(clampNumber(rect.x, workArea.x, maxX)),
    y: Math.round(clampNumber(rect.y, workArea.y, maxY)),
    width,
    height,
  };
}

/**
 * Computes drag bounds from the pointerdown anchor + current global DIP cursor position
 * (eliminating mixed-DPI cumulative delta drift) while preventing outer-edge / menu-bar escape
 * and still allowing seamless dragging across adjacent multi-display seams.
 */
export function computeAnchoredDragBounds(params: {
  readonly anchor: PinDragAnchor;
  readonly cursor: PinPoint;
  readonly size: { readonly width: number; readonly height: number };
  readonly displays: readonly PinDisplayArea[];
}): PinRect {
  const { anchor, cursor, size, displays } = params;
  const width = Math.max(1, Math.round(size.width));
  const height = Math.max(1, Math.round(size.height));
  const rawX = Math.round(anchor.windowX + (cursor.x - anchor.cursorX));
  const rawY = Math.round(anchor.windowY + (cursor.y - anchor.cursorY));

  const target = findDisplayForPoint(cursor, displays);
  if (!target) {
    return { x: rawX, y: rawY, width, height };
  }

  const wa = target.workArea;
  if (displays.length === 1) {
    return clampBoundsToWorkArea({ x: rawX, y: rawY, width, height }, wa);
  }

  let hasLeftNeighbor = false;
  let hasRightNeighbor = false;
  let hasTopNeighbor = false;
  let hasBottomNeighbor = false;

  let unionMinX = wa.x;
  let unionMaxX = wa.x + wa.width;
  let unionMinY = wa.y;
  let unionMaxY = wa.y + wa.height;

  for (const display of displays) {
    unionMinX = Math.min(unionMinX, display.workArea.x);
    unionMaxX = Math.max(unionMaxX, display.workArea.x + display.workArea.width);
    unionMinY = Math.min(unionMinY, display.workArea.y);
    unionMaxY = Math.max(unionMaxY, display.workArea.y + display.workArea.height);

    if (display === target) continue;

    const overlapsY = rangesOverlap(
      rawY,
      rawY + height,
      display.bounds.y,
      display.bounds.y + display.bounds.height,
    );
    const overlapsX = rangesOverlap(
      rawX,
      rawX + width,
      display.bounds.x,
      display.bounds.x + display.bounds.width,
    );

    if (
      overlapsY &&
      Math.abs(display.bounds.x + display.bounds.width - target.bounds.x) <= SEAM_TOLERANCE_PX
    ) {
      hasLeftNeighbor = true;
    }
    if (
      overlapsY &&
      Math.abs(display.bounds.x - (target.bounds.x + target.bounds.width)) <= SEAM_TOLERANCE_PX
    ) {
      hasRightNeighbor = true;
    }
    if (
      overlapsX &&
      Math.abs(display.bounds.y + display.bounds.height - target.bounds.y) <= SEAM_TOLERANCE_PX
    ) {
      hasTopNeighbor = true;
    }
    if (
      overlapsX &&
      Math.abs(display.bounds.y - (target.bounds.y + target.bounds.height)) <= SEAM_TOLERANCE_PX
    ) {
      hasBottomNeighbor = true;
    }
  }

  const minX = hasLeftNeighbor ? unionMinX : wa.x;
  const maxX = Math.max(minX, (hasRightNeighbor ? unionMaxX : wa.x + wa.width) - width);
  const minY = hasTopNeighbor ? unionMinY : wa.y;
  const maxY = Math.max(minY, (hasBottomNeighbor ? unionMaxY : wa.y + wa.height) - height);

  return {
    x: Math.round(clampNumber(rawX, minX, maxX)),
    y: Math.round(clampNumber(rawY, minY, maxY)),
    width,
    height,
  };
}

/**
 * Picks the best target pin for Ctrl+Shift+T click-through toggle:
 * 1. Top-most visible click-through pin directly under cursor
 * 2. Top-most visible normal pin directly under cursor
 * 3. Top-most visible click-through pin anywhere (prevents "stuck locked pin")
 * 4. Top-most visible MRU pin, else top-most MRU pin
 */
export function selectPinForClickThroughToggle(
  mruOrderedPins: readonly ClickThroughCandidate[],
  cursor: PinPoint,
): string | null {
  for (let i = mruOrderedPins.length - 1; i >= 0; i -= 1) {
    const candidate = mruOrderedPins[i];
    if (candidate?.visible && candidate.clickThrough && pointInRect(cursor, candidate.bounds)) {
      return candidate.pinId;
    }
  }

  for (let i = mruOrderedPins.length - 1; i >= 0; i -= 1) {
    const candidate = mruOrderedPins[i];
    if (candidate?.visible && pointInRect(cursor, candidate.bounds)) {
      return candidate.pinId;
    }
  }

  for (let i = mruOrderedPins.length - 1; i >= 0; i -= 1) {
    const candidate = mruOrderedPins[i];
    if (candidate?.visible && candidate.clickThrough) {
      return candidate.pinId;
    }
  }

  for (let i = mruOrderedPins.length - 1; i >= 0; i -= 1) {
    const candidate = mruOrderedPins[i];
    if (candidate?.visible) {
      return candidate.pinId;
    }
  }

  return mruOrderedPins[mruOrderedPins.length - 1]?.pinId ?? null;
}
