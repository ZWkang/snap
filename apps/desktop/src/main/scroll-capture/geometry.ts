import type { Rect } from "@snap/core";

export const BORDER_OUTSET_PX = 3;

export function computeScrollBorderBounds(regionGlobalRect: Rect): Rect {
  return {
    x: Math.round(regionGlobalRect.x - BORDER_OUTSET_PX),
    y: Math.round(regionGlobalRect.y - BORDER_OUTSET_PX),
    width: Math.max(
      BORDER_OUTSET_PX * 2 + 16,
      Math.round(regionGlobalRect.width + BORDER_OUTSET_PX * 2),
    ),
    height: Math.max(
      BORDER_OUTSET_PX * 2 + 16,
      Math.round(regionGlobalRect.height + BORDER_OUTSET_PX * 2),
    ),
  };
}

/**
 * Validates and clips a display-local `rect` to `[0, displayBounds.width] x [0, displayBounds.height]`.
 * Returns `null` for non-finite inputs, non-positive sizes, or completely off-screen rects.
 */
export function clampRectToDisplayBounds(
  displayBounds: Rect,
  rect: Rect,
): { readonly localRect: Rect; readonly globalRect: Rect } | null {
  if (
    !Number.isFinite(displayBounds.x) ||
    !Number.isFinite(displayBounds.y) ||
    !Number.isFinite(displayBounds.width) ||
    !Number.isFinite(displayBounds.height) ||
    displayBounds.width <= 0 ||
    displayBounds.height <= 0
  ) {
    return null;
  }

  if (
    !Number.isFinite(rect.x) ||
    !Number.isFinite(rect.y) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height) ||
    rect.width <= 0 ||
    rect.height <= 0
  ) {
    return null;
  }

  const maxW = Math.max(1, Math.round(displayBounds.width));
  const maxH = Math.max(1, Math.round(displayBounds.height));

  const left = Math.max(0, Math.min(Math.round(rect.x), maxW));
  const top = Math.max(0, Math.min(Math.round(rect.y), maxH));
  const right = Math.max(0, Math.min(Math.round(rect.x + rect.width), maxW));
  const bottom = Math.max(0, Math.min(Math.round(rect.y + rect.height), maxH));

  const width = right - left;
  const height = bottom - top;
  if (width <= 0 || height <= 0) {
    return null;
  }

  const localRect: Rect = { x: left, y: top, width, height };
  const globalRect: Rect = {
    x: Math.round(displayBounds.x + left),
    y: Math.round(displayBounds.y + top),
    width,
    height,
  };
  return { localRect, globalRect };
}
