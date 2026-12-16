export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Size {
  readonly width: number;
  readonly height: number;
}

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type ResizeHandle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

export interface HudPlacementResult {
  readonly x: number;
  readonly y: number;
  readonly placement: "bottom" | "top" | "inside-bottom";
}

export type ExternalHudPlacement =
  | "bottom"
  | "top"
  | "right"
  | "left"
  | "nearest-free"
  | "fullscreen-bottom-center"
  | "fullscreen-top-right";

export interface ExternalHudPlacementOptions {
  readonly margin?: number;
  readonly gap?: number;
  readonly fullscreenThreshold?: number;
  readonly allowFullscreenBottomCenter?: boolean;
  readonly bottomCenterInset?: number;
  readonly topRightInset?: { readonly x?: number; readonly y?: number };
}

export interface ExternalHudPlacementResult {
  readonly x: number;
  readonly y: number;
  readonly placement: ExternalHudPlacement;
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

export function normalizeRect(start: Point, end: Point): Rect {
  const x = Math.min(start.x, end.x);
  const y = Math.min(start.y, end.y);
  const width = Math.abs(end.x - start.x);
  const height = Math.abs(end.y - start.y);
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
  };
}

export function clampRectToBounds(rect: Rect, bounds: Rect): Rect {
  const maxX = bounds.x + bounds.width;
  const maxY = bounds.y + bounds.height;
  const x = clamp(Math.round(rect.x), bounds.x, maxX);
  const y = clamp(Math.round(rect.y), bounds.y, maxY);
  const right = clamp(Math.round(rect.x + rect.width), x, maxX);
  const bottom = clamp(Math.round(rect.y + rect.height), y, maxY);
  return {
    x,
    y,
    width: Math.max(0, right - x),
    height: Math.max(0, bottom - y),
  };
}

export function nudgeRect(rect: Rect, dx: number, dy: number, bounds: Rect): Rect {
  const x = clamp(Math.round(rect.x + dx), bounds.x, bounds.x + bounds.width - rect.width);
  const y = clamp(Math.round(rect.y + dy), bounds.y, bounds.y + bounds.height - rect.height);
  return { x, y, width: rect.width, height: rect.height };
}

export function resizeRectByHandle(
  rect: Rect,
  handle: ResizeHandle,
  dx: number,
  dy: number,
  bounds: Rect,
  minSize = 8,
): Rect {
  let left = rect.x;
  let top = rect.y;
  let right = rect.x + rect.width;
  let bottom = rect.y + rect.height;

  const minX = bounds.x;
  const minY = bounds.y;
  const maxX = bounds.x + bounds.width;
  const maxY = bounds.y + bounds.height;
  const effMinW = Math.min(minSize, Math.max(0, bounds.width));
  const effMinH = Math.min(minSize, Math.max(0, bounds.height));

  if (handle.includes("w")) {
    const maxLeft = Math.max(minX, Math.min(maxX, right) - effMinW);
    left = clamp(Math.round(left + dx), minX, maxLeft);
    if (right - left < effMinW) {
      right = Math.min(maxX, left + effMinW);
    }
  }
  if (handle.includes("e")) {
    const minRight = Math.min(maxX, Math.max(minX, left) + effMinW);
    right = clamp(Math.round(right + dx), minRight, maxX);
    if (right - left < effMinW) {
      left = Math.max(minX, right - effMinW);
    }
  }
  if (handle.includes("n")) {
    const maxTop = Math.max(minY, Math.min(maxY, bottom) - effMinH);
    top = clamp(Math.round(top + dy), minY, maxTop);
    if (bottom - top < effMinH) {
      bottom = Math.min(maxY, top + effMinH);
    }
  }
  if (handle.includes("s")) {
    const minBottom = Math.min(maxY, Math.max(minY, top) + effMinH);
    bottom = clamp(Math.round(bottom + dy), minBottom, maxY);
    if (bottom - top < effMinH) {
      top = Math.max(minY, bottom - effMinH);
    }
  }

  return clampRectToBounds(
    {
      x: left,
      y: top,
      width: Math.max(0, right - left),
      height: Math.max(0, bottom - top),
    },
    bounds,
  );
}

export function toPhysicalRect(localRect: Rect, scaleFactor: number, maxPhysical: Size): Rect {
  const maxW = Number.isFinite(maxPhysical.width) ? Math.max(0, Math.floor(maxPhysical.width)) : 0;
  const maxH = Number.isFinite(maxPhysical.height)
    ? Math.max(0, Math.floor(maxPhysical.height))
    : 0;
  if (maxW <= 0 || maxH <= 0) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  const safeScale = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
  const rawX = Number.isFinite(localRect.x) ? localRect.x : 0;
  const rawY = Number.isFinite(localRect.y) ? localRect.y : 0;
  const rawW = Number.isFinite(localRect.width) ? localRect.width : 0;
  const rawH = Number.isFinite(localRect.height) ? localRect.height : 0;
  const x = clamp(Math.round(rawX * safeScale), 0, maxW - 1);
  const y = clamp(Math.round(rawY * safeScale), 0, maxH - 1);
  const width = clamp(Math.round(rawW * safeScale), 1, Math.max(1, maxW - x));
  const height = clamp(Math.round(rawH * safeScale), 1, Math.max(1, maxH - y));
  return { x, y, width, height };
}

export function placeFloatingHud(
  selection: Rect,
  viewport: Size,
  hud: Size,
  margin = 12,
  gap = 8,
): HudPlacementResult {
  const centerX = selection.x + selection.width / 2 - hud.width / 2;
  const x = Math.round(clamp(centerX, margin, viewport.width - hud.width - margin));

  const belowY = selection.y + selection.height + gap;
  if (belowY + hud.height + margin <= viewport.height) {
    return { x, y: Math.round(belowY), placement: "bottom" };
  }

  const aboveY = selection.y - hud.height - gap;
  if (aboveY >= margin) {
    return { x, y: Math.round(aboveY), placement: "top" };
  }

  const insideBottomY = clamp(
    selection.y + selection.height - hud.height - margin,
    margin,
    viewport.height - hud.height - margin,
  );
  return { x, y: Math.round(insideBottomY), placement: "inside-bottom" };
}

export function placeDimensionPill(selection: Rect, viewport: Size, pill: Size, margin = 8): Point {
  const x = Math.round(clamp(selection.x, margin, viewport.width - pill.width - margin));
  const aboveY = selection.y - pill.height - margin;
  if (aboveY >= margin) {
    return { x, y: Math.round(aboveY) };
  }
  const insideTopY = clamp(selection.y + margin, margin, viewport.height - pill.height - margin);
  return { x, y: Math.round(insideTopY) };
}

function rectsOverlap(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

export function placeLoupe(
  cursor: Point,
  viewport: Size,
  loupe: Size,
  offset = 20,
  margin = 12,
  avoidRect?: Rect,
): Point {
  const candidates: readonly Point[] = [
    { x: cursor.x + offset, y: cursor.y + offset },
    { x: cursor.x - offset - loupe.width, y: cursor.y + offset },
    { x: cursor.x + offset, y: cursor.y - offset - loupe.height },
    { x: cursor.x - offset - loupe.width, y: cursor.y - offset - loupe.height },
  ];

  for (const pt of candidates) {
    const fits =
      pt.x >= margin &&
      pt.y >= margin &&
      pt.x + loupe.width <= viewport.width - margin &&
      pt.y + loupe.height <= viewport.height - margin;
    if (!fits) continue;
    const rect: Rect = { x: pt.x, y: pt.y, width: loupe.width, height: loupe.height };
    if (avoidRect && rectsOverlap(rect, avoidRect)) continue;
    return { x: Math.round(pt.x), y: Math.round(pt.y) };
  }

  return {
    x: Math.round(clamp(cursor.x + offset, margin, viewport.width - loupe.width - margin)),
    y: Math.round(clamp(cursor.y + offset, margin, viewport.height - loupe.height - margin)),
  };
}

const DEFAULT_MAX_EVEN_SIZE: Size = { width: 3840, height: 2160 };
const MIN_EVEN_DIMENSION = 16;

function toEvenDimension(value: number, maxEven: number): number {
  const safeMax = Math.max(MIN_EVEN_DIMENSION, Math.floor(maxEven / 2) * 2);
  const rounded = Math.round(value);
  const even = rounded - (rounded % 2);
  return clamp(even, MIN_EVEN_DIMENSION, safeMax);
}

export function toEvenPhysicalRect(
  rect: Rect,
  scaleFactor: number,
  maxSize: Size = DEFAULT_MAX_EVEN_SIZE,
): Rect {
  const safeScale = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
  const maxWidth = Math.max(MIN_EVEN_DIMENSION, Math.floor(maxSize.width / 2) * 2);
  const maxHeight = Math.max(MIN_EVEN_DIMENSION, Math.floor(maxSize.height / 2) * 2);

  const x = Math.max(0, Math.round(rect.x * safeScale));
  const y = Math.max(0, Math.round(rect.y * safeScale));

  let width = Math.max(0, rect.width * safeScale);
  let height = Math.max(0, rect.height * safeScale);

  if (width > maxWidth || height > maxHeight) {
    const downscale = Math.min(maxWidth / width, maxHeight / height);
    width *= downscale;
    height *= downscale;
  }

  return {
    x,
    y,
    width: toEvenDimension(width, maxWidth),
    height: toEvenDimension(height, maxHeight),
  };
}

function toViewportRect(viewport: Size | Rect): Rect {
  if ("x" in viewport && "y" in viewport) {
    return viewport;
  }
  return { x: 0, y: 0, width: viewport.width, height: viewport.height };
}

function isRectInside(inner: Rect, outer: Rect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}

function findNearestNonOverlappingSpot(selection: Rect, hudSize: Size, bounds: Rect): Point | null {
  const maxX = bounds.x + bounds.width - hudSize.width;
  const maxY = bounds.y + bounds.height - hudSize.height;
  if (maxX < bounds.x || maxY < bounds.y) {
    return null;
  }

  const selCenterX = selection.x + selection.width / 2;
  const selCenterY = selection.y + selection.height / 2;
  const idealX = clamp(Math.round(selCenterX - hudSize.width / 2), bounds.x, maxX);
  const idealY = clamp(Math.round(selCenterY - hudSize.height / 2), bounds.y, maxY);

  const candidates: Point[] = [];

  const belowY = Math.max(bounds.y, Math.ceil(selection.y + selection.height));
  if (belowY <= maxY) {
    candidates.push({ x: idealX, y: belowY });
  }

  const aboveY = Math.min(maxY, Math.floor(selection.y - hudSize.height));
  if (aboveY >= bounds.y) {
    candidates.push({ x: idealX, y: aboveY });
  }

  const rightX = Math.max(bounds.x, Math.ceil(selection.x + selection.width));
  if (rightX <= maxX) {
    candidates.push({ x: rightX, y: idealY });
  }

  const leftX = Math.min(maxX, Math.floor(selection.x - hudSize.width));
  if (leftX >= bounds.x) {
    candidates.push({ x: leftX, y: idealY });
  }

  let best: Point | null = null;
  let bestDistSq = Number.POSITIVE_INFINITY;

  for (const pt of candidates) {
    const rect: Rect = { x: pt.x, y: pt.y, width: hudSize.width, height: hudSize.height };
    if (!isRectInside(rect, bounds) || rectsOverlap(rect, selection)) {
      continue;
    }
    const cx = pt.x + hudSize.width / 2;
    const cy = pt.y + hudSize.height / 2;
    const dx = cx - selCenterX;
    const dy = cy - selCenterY;
    const distSq = dx * dx + dy * dy;
    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      best = pt;
    }
  }

  return best;
}

export function placeExternalHud(
  selection: Rect,
  hudSize: Size,
  viewport: Size | Rect,
  options?: ExternalHudPlacementOptions,
): ExternalHudPlacementResult {
  const vp = toViewportRect(viewport);
  const margin = options?.margin ?? 12;
  const gap = options?.gap ?? 8;
  const fullscreenThreshold = options?.fullscreenThreshold ?? 0.85;

  const safeBounds: Rect = {
    x: vp.x + margin,
    y: vp.y + margin,
    width: Math.max(0, vp.width - margin * 2),
    height: Math.max(0, vp.height - margin * 2),
  };
  const maxHudX = Math.max(safeBounds.x, safeBounds.x + safeBounds.width - hudSize.width);
  const maxHudY = Math.max(safeBounds.y, safeBounds.y + safeBounds.height - hudSize.height);

  const clipped = clampRectToBounds(selection, vp);
  const vpArea = Math.max(1, vp.width * vp.height);
  const coverage = (clipped.width * clipped.height) / vpArea;

  if (coverage >= fullscreenThreshold) {
    if (options?.allowFullscreenBottomCenter) {
      const bottomInset = options.bottomCenterInset ?? 24;
      const x = Math.round(clamp(vp.x + (vp.width - hudSize.width) / 2, safeBounds.x, maxHudX));
      const y = Math.round(
        clamp(vp.y + vp.height - hudSize.height - bottomInset, safeBounds.y, maxHudY),
      );
      return { x, y, placement: "fullscreen-bottom-center" };
    }
    const insetX = options?.topRightInset?.x ?? margin;
    const insetY = options?.topRightInset?.y ?? margin;
    const x = Math.round(clamp(vp.x + vp.width - hudSize.width - insetX, safeBounds.x, maxHudX));
    const y = Math.round(clamp(vp.y + insetY, safeBounds.y, maxHudY));
    return { x, y, placement: "fullscreen-top-right" };
  }

  const centeredX = Math.round(
    clamp(selection.x + (selection.width - hudSize.width) / 2, safeBounds.x, maxHudX),
  );
  const centeredY = Math.round(
    clamp(selection.y + (selection.height - hudSize.height) / 2, safeBounds.y, maxHudY),
  );

  const primaryCandidates: readonly {
    readonly placement: "bottom" | "top" | "right" | "left";
    readonly x: number;
    readonly y: number;
  }[] = [
    {
      placement: "bottom",
      x: centeredX,
      y: Math.round(selection.y + selection.height + gap),
    },
    {
      placement: "top",
      x: centeredX,
      y: Math.round(selection.y - hudSize.height - gap),
    },
    {
      placement: "right",
      x: Math.round(selection.x + selection.width + gap),
      y: centeredY,
    },
    {
      placement: "left",
      x: Math.round(selection.x - hudSize.width - gap),
      y: centeredY,
    },
  ];

  for (const candidate of primaryCandidates) {
    const rect: Rect = {
      x: candidate.x,
      y: candidate.y,
      width: hudSize.width,
      height: hudSize.height,
    };
    if (isRectInside(rect, safeBounds) && !rectsOverlap(rect, selection)) {
      return {
        x: candidate.x,
        y: candidate.y,
        placement: candidate.placement,
      };
    }
  }

  const nearestFree =
    findNearestNonOverlappingSpot(selection, hudSize, safeBounds) ??
    findNearestNonOverlappingSpot(selection, hudSize, vp);
  if (nearestFree) {
    return {
      x: nearestFree.x,
      y: nearestFree.y,
      placement: "nearest-free",
    };
  }

  const insetX = options?.topRightInset?.x ?? margin;
  const insetY = options?.topRightInset?.y ?? margin;
  const fallbackX = Math.round(
    clamp(vp.x + vp.width - hudSize.width - insetX, safeBounds.x, maxHudX),
  );
  const fallbackY = Math.round(clamp(vp.y + insetY, safeBounds.y, maxHudY));
  return {
    x: fallbackX,
    y: fallbackY,
    placement: "fullscreen-top-right",
  };
}
