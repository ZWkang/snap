import { isQuarterTurnRotation, type PinRotation } from "../shared/pin-transform";

export const PIN_COLLAPSED_THUMBNAIL_SIZE = 64;
export const PIN_COLOR_CARD_SIZE = { width: 228, height: 156 } as const;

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

export interface PinProportionalSizeParams {
  readonly baseWidth: number;
  readonly baseHeight: number;
  readonly aspectRatio?: number;
  readonly zoom: number;
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly minLongestEdge?: number;
  readonly minShortEdge?: number;
}

/**
 * Parses PNG IHDR dimensions directly from raw PNG bytes without allocating an image decoder.
 */
export function readPngDimensionsFromBytes(
  bytes: Uint8Array,
): { readonly width: number; readonly height: number } | null {
  if (bytes.byteLength < 24) return null;
  if (
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a ||
    bytes[12] !== 0x49 ||
    bytes[13] !== 0x48 ||
    bytes[14] !== 0x44 ||
    bytes[15] !== 0x52
  ) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width === 0 || height === 0) return null;
  return { width, height };
}

/**
 * Resolves logical display dimensions for a Pin window from rendered PNG bytes (which reflect
 * Studio crops and backdrop frames) falling back to stored item dimensions when unavailable.
 */
export function resolvePinLogicalDimensions(params: {
  readonly fallbackWidth: number;
  readonly fallbackHeight: number;
  readonly scaleFactor: number;
  readonly pngBytes?: Uint8Array;
}): { readonly width: number; readonly height: number } {
  const safeScale =
    Number.isFinite(params.scaleFactor) && params.scaleFactor > 0 ? params.scaleFactor : 1;
  if (params.pngBytes) {
    const dim = readPngDimensionsFromBytes(params.pngBytes);
    if (dim) {
      return {
        width: Math.max(1, Math.round(dim.width / safeScale)),
        height: Math.max(1, Math.round(dim.height / safeScale)),
      };
    }
  }
  return {
    width: Math.max(1, Math.round(params.fallbackWidth)),
    height: Math.max(1, Math.round(params.fallbackHeight)),
  };
}

/**
 * Computes integer pin window dimensions at `zoom` while preserving the exact source `aspectRatio`
 * within the display's 2D `(maxWidth, maxHeight)` cap so zoomed pins never drift into letterbox gaps.
 */
export function computePinProportionalSize({
  baseWidth,
  baseHeight,
  aspectRatio,
  zoom,
  maxWidth,
  maxHeight,
  minLongestEdge = 160,
  minShortEdge = 48,
}: PinProportionalSizeParams): {
  readonly width: number;
  readonly height: number;
  readonly effectiveZoom: number;
} {
  const safeBaseW = Math.max(1, baseWidth);
  const safeBaseH = Math.max(1, baseHeight);
  const safeRatio =
    aspectRatio !== undefined && Number.isFinite(aspectRatio) && aspectRatio > 0
      ? aspectRatio
      : safeBaseW / safeBaseH;
  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const effMaxW = Math.max(minShortEdge, Math.round(maxWidth));
  const effMaxH = Math.max(minShortEdge, Math.round(maxHeight));

  let targetW = safeBaseW * safeZoom;
  let targetH = targetW / safeRatio;

  if (targetW > effMaxW || targetH > effMaxH) {
    const scaleDown = Math.min(effMaxW / targetW, effMaxH / targetH);
    targetW *= scaleDown;
    targetH *= scaleDown;
  }

  const longest = Math.max(targetW, targetH);
  const effMinLongest = Math.min(minLongestEdge, Math.max(effMaxW, effMaxH));
  if (longest < effMinLongest) {
    const scaleUp = effMinLongest / Math.max(longest, 1);
    targetW *= scaleUp;
    targetH *= scaleUp;
    if (targetW > effMaxW || targetH > effMaxH) {
      const reClamp = Math.min(effMaxW / targetW, effMaxH / targetH);
      targetW *= reClamp;
      targetH *= reClamp;
    }
  }

  let width: number;
  let height: number;
  if (safeRatio >= 1) {
    width = Math.round(clampNumber(targetW, minShortEdge, effMaxW));
    height = Math.round(clampNumber(width / safeRatio, minShortEdge, effMaxH));
  } else {
    height = Math.round(clampNumber(targetH, minShortEdge, effMaxH));
    width = Math.round(clampNumber(height * safeRatio, minShortEdge, effMaxW));
  }

  const baseMax = Math.max(safeBaseW, safeBaseH, 1);
  const currentMax = Math.max(width, height, 1);
  const effectiveZoom = Number((currentMax / baseMax).toFixed(3));
  return { width, height, effectiveZoom };
}

export function computeRotatedPinLayout(params: {
  readonly currentBounds: PinRect;
  readonly baseWidth: number;
  readonly baseHeight: number;
  readonly baseAspectRatio: number;
  readonly zoom: number;
  readonly rotation: PinRotation;
  readonly workArea: PinRect;
  readonly maxDimension: number;
  readonly minLongestEdge: number;
  readonly minShortEdge: number;
}): {
  readonly bounds: PinRect;
  readonly aspectRatio: number;
  readonly effectiveZoom: number;
} {
  const quarterTurn = isQuarterTurnRotation(params.rotation);
  const effBaseW = quarterTurn ? params.baseHeight : params.baseWidth;
  const effBaseH = quarterTurn ? params.baseWidth : params.baseHeight;
  const effAspect = quarterTurn
    ? 1 / Math.max(0.01, params.baseAspectRatio)
    : Math.max(0.01, params.baseAspectRatio);
  const maxW = Math.min(
    params.maxDimension,
    Math.max(params.minLongestEdge, params.workArea.width),
  );
  const maxH = Math.min(
    params.maxDimension,
    Math.max(params.minLongestEdge, params.workArea.height),
  );
  const sized = computePinProportionalSize({
    baseWidth: effBaseW,
    baseHeight: effBaseH,
    aspectRatio: effAspect,
    zoom: params.zoom,
    maxWidth: maxW,
    maxHeight: maxH,
    minLongestEdge: params.minLongestEdge,
    minShortEdge: params.minShortEdge,
  });
  const centered: PinRect = {
    x: Math.round(params.currentBounds.x + (params.currentBounds.width - sized.width) / 2),
    y: Math.round(params.currentBounds.y + (params.currentBounds.height - sized.height) / 2),
    width: sized.width,
    height: sized.height,
  };
  return {
    bounds: clampBoundsToWorkArea(centered, params.workArea),
    aspectRatio: effAspect,
    effectiveZoom: sized.effectiveZoom,
  };
}

export function computeCollapsedThumbnailBounds(
  currentBounds: PinRect,
  workArea: PinRect,
  thumbnailSize = PIN_COLLAPSED_THUMBNAIL_SIZE,
): PinRect {
  const size = Math.max(48, Math.round(thumbnailSize));
  return clampBoundsToWorkArea(
    {
      x: Math.round(currentBounds.x),
      y: Math.round(currentBounds.y),
      width: size,
      height: size,
    },
    workArea,
  );
}

export function computeExpandedPinBounds(
  collapsedBounds: PinRect,
  expandedSize: { readonly width: number; readonly height: number },
  workArea: PinRect,
): PinRect {
  return clampBoundsToWorkArea(
    {
      x: Math.round(collapsedBounds.x),
      y: Math.round(collapsedBounds.y),
      width: Math.max(48, Math.round(expandedSize.width)),
      height: Math.max(48, Math.round(expandedSize.height)),
    },
    workArea,
  );
}

function estimateCharUnits(line: string): number {
  let units = 0;
  for (const ch of line) {
    const code = ch.codePointAt(0) ?? 0;
    // CJK / fullwidth characters occupy roughly 1.85 Latin columns
    units += code > 0x2e7f ? 1.85 : 1;
  }
  return units;
}

export function computeTextPinInitialSize(text: string): {
  readonly width: number;
  readonly height: number;
} {
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  let maxUnits = 0;
  for (const line of lines) {
    maxUnits = Math.max(maxUnits, estimateCharUnits(line));
  }
  const width = Math.round(clampNumber(maxUnits * 8.2 + 44, 224, 460));
  const colsPerLine = Math.max(14, Math.floor((width - 36) / 8.2));
  let wrappedLines = 0;
  for (const line of lines) {
    const units = Math.max(1, estimateCharUnits(line));
    wrappedLines += Math.max(1, Math.ceil(units / colsPerLine));
  }
  const height = Math.round(clampNumber(wrappedLines * 21 + 48, 88, 380));
  return { width, height };
}
