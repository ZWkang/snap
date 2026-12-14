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

  if (handle.includes("w")) {
    left = clamp(Math.round(left + dx), minX, right - minSize);
  }
  if (handle.includes("e")) {
    right = clamp(Math.round(right + dx), left + minSize, maxX);
  }
  if (handle.includes("n")) {
    top = clamp(Math.round(top + dy), minY, bottom - minSize);
  }
  if (handle.includes("s")) {
    bottom = clamp(Math.round(bottom + dy), top + minSize, maxY);
  }

  return {
    x: left,
    y: top,
    width: Math.max(minSize, right - left),
    height: Math.max(minSize, bottom - top),
  };
}

export function toPhysicalRect(localRect: Rect, scaleFactor: number, maxPhysical: Size): Rect {
  const safeScale = scaleFactor > 0 ? scaleFactor : 1;
  const x = clamp(Math.round(localRect.x * safeScale), 0, Math.max(0, maxPhysical.width - 1));
  const y = clamp(Math.round(localRect.y * safeScale), 0, Math.max(0, maxPhysical.height - 1));
  const width = clamp(
    Math.round(localRect.width * safeScale),
    1,
    Math.max(1, maxPhysical.width - x),
  );
  const height = clamp(
    Math.round(localRect.height * safeScale),
    1,
    Math.max(1, maxPhysical.height - y),
  );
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
