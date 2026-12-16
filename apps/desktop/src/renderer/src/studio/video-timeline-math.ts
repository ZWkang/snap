export type TimelinePlayheadVisibility = "visible" | "left" | "right";

export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (max < min) return min;
  return Math.max(min, Math.min(max, value));
}

export function computeTrackWidthPx(viewportWidth: number, zoom: number): number {
  const safeViewport = Math.max(1, Math.floor(viewportWidth));
  if (!Number.isFinite(zoom) || zoom <= 1.001) {
    return safeViewport;
  }
  return Math.max(safeViewport, Math.round(safeViewport * zoom));
}

/**
 * Computes the horizontal scrollLeft that keeps the playhead anchored in view
 * across timeline zoom changes instead of resetting to 0s.
 */
export function computeZoomAnchoredScrollLeft(params: {
  readonly prevZoom: number;
  readonly nextZoom: number;
  readonly prevScrollLeft: number;
  readonly viewportWidth: number;
  readonly playheadMs: number;
  readonly totalDurationMs: number;
}): number {
  const { prevZoom, nextZoom, prevScrollLeft, viewportWidth, playheadMs, totalDurationMs } = params;
  if (nextZoom <= 1.001 || viewportWidth <= 0 || totalDurationMs <= 0) {
    return 0;
  }

  const safeViewport = Math.max(1, viewportWidth);
  const prevTrackWidth = computeTrackWidthPx(safeViewport, prevZoom);
  const nextTrackWidth = computeTrackWidthPx(safeViewport, nextZoom);
  const maxScrollLeft = Math.max(0, nextTrackWidth - safeViewport);
  if (maxScrollLeft <= 0) {
    return 0;
  }

  const clampedPlayheadMs = clampNumber(playheadMs, 0, totalDurationMs);
  const ratio = clampedPlayheadMs / totalDurationMs;
  const prevPlayheadPx = ratio * prevTrackWidth;
  const nextPlayheadPx = ratio * nextTrackWidth;
  const safePrevScroll = clampNumber(prevScrollLeft, 0, Math.max(0, prevTrackWidth - safeViewport));
  const wasVisible =
    prevPlayheadPx >= safePrevScroll && prevPlayheadPx <= safePrevScroll + safeViewport;

  if (!wasVisible) {
    return Math.round(clampNumber(nextPlayheadPx - safeViewport * 0.5, 0, maxScrollLeft));
  }

  let anchorOffset = prevPlayheadPx - safePrevScroll;
  if (nextZoom > prevZoom) {
    const edgePad = Math.min(28, Math.floor(safeViewport * 0.25));
    anchorOffset = clampNumber(anchorOffset, edgePad, Math.max(edgePad, safeViewport - edgePad));
  }

  return Math.round(clampNumber(nextPlayheadPx - anchorOffset, 0, maxScrollLeft));
}

export function computePlayheadScrollTarget(params: {
  readonly playheadPx: number;
  readonly scrollLeft: number;
  readonly viewportWidth: number;
  readonly trackWidthPx: number;
  readonly mode: "center" | "follow";
}): number {
  const { playheadPx, scrollLeft, viewportWidth, trackWidthPx, mode } = params;
  const maxScrollLeft = Math.max(0, trackWidthPx - viewportWidth);
  if (maxScrollLeft <= 0 || viewportWidth <= 0) {
    return 0;
  }

  if (mode === "center") {
    return Math.round(clampNumber(playheadPx - viewportWidth * 0.5, 0, maxScrollLeft));
  }

  const margin = Math.min(48, Math.round(viewportWidth * 0.15));
  if (playheadPx < scrollLeft + margin || playheadPx > scrollLeft + viewportWidth - margin) {
    return Math.round(clampNumber(playheadPx - viewportWidth * 0.25, 0, maxScrollLeft));
  }

  return Math.round(clampNumber(scrollLeft, 0, maxScrollLeft));
}

export function getPlayheadVisibility(
  playheadPx: number,
  scrollLeft: number,
  viewportWidth: number,
): TimelinePlayheadVisibility {
  if (viewportWidth <= 0) return "visible";
  if (playheadPx < scrollLeft - 0.5) return "left";
  if (playheadPx > scrollLeft + viewportWidth + 0.5) return "right";
  return "visible";
}

/**
 * Computes generous straddling edge resize handle geometry for timeline effect blocks
 * while keeping at least 8px of central move hit area on very short blocks.
 */
export function computeEffectHandleLayout(blockWidthPx: number): {
  readonly outsidePx: number;
  readonly insidePx: number;
  readonly hitWidthPx: number;
} {
  const outsidePx = 5;
  const safeWidth = Math.max(12, blockWidthPx);
  const insidePx = Math.max(4, Math.min(9, Math.floor((safeWidth - 8) / 2)));
  return {
    outsidePx,
    insidePx,
    hitWidthPx: outsidePx + insidePx,
  };
}
