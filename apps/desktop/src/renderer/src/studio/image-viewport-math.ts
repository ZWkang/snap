export interface ImageFitZoomParams {
  readonly canvasWidth: number;
  readonly canvasHeight: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly paddingPx?: number;
  readonly minZoom?: number;
  readonly maxAutoZoom?: number;
}

export interface ViewportScrollMetrics {
  readonly scrollLeft: number;
  readonly scrollTop: number;
  readonly scrollWidth: number;
  readonly scrollHeight: number;
  readonly clientWidth: number;
  readonly clientHeight: number;
}

export interface ViewportOverflowState {
  readonly overflowX: boolean;
  readonly overflowY: boolean;
  readonly isOverflowing: boolean;
  readonly canScrollLeft: boolean;
  readonly canScrollRight: boolean;
  readonly canScrollTop: boolean;
  readonly canScrollBottom: boolean;
}

const ZOOM_PRESET_STEPS: readonly number[] = [25, 50, 75, 100, 125, 150, 175, 200];

/**
 * Computes an integer zoom percentage that fits the rendered canvas (including backdrop)
 * inside the available viewport without clipping, capped at maxAutoZoom (100% by default)
 * so small captures are never upscaled blurry on initial open.
 */
export function computeFitZoomPercent({
  canvasWidth,
  canvasHeight,
  viewportWidth,
  viewportHeight,
  paddingPx = 24,
  minZoom = 25,
  maxAutoZoom = 100,
}: ImageFitZoomParams): number {
  if (
    !Number.isFinite(canvasWidth) ||
    !Number.isFinite(canvasHeight) ||
    !Number.isFinite(viewportWidth) ||
    !Number.isFinite(viewportHeight) ||
    canvasWidth <= 0 ||
    canvasHeight <= 0 ||
    viewportWidth <= 0 ||
    viewportHeight <= 0
  ) {
    return maxAutoZoom;
  }

  const availWidth = Math.max(1, viewportWidth - paddingPx * 2);
  const availHeight = Math.max(1, viewportHeight - paddingPx * 2);
  const fitRatio = Math.min(availWidth / canvasWidth, availHeight / canvasHeight);

  if (fitRatio >= maxAutoZoom / 100) {
    return maxAutoZoom;
  }

  return Math.max(minZoom, Math.min(maxAutoZoom, Math.floor(fitRatio * 100)));
}

/**
 * Steps zoom cleanly onto standard 25% presets whether starting from a preset or an auto-fit value.
 */
export function computeSteppedZoomPercent(
  currentZoom: number,
  direction: "in" | "out",
  minZoom = 25,
  maxZoom = 200,
): number {
  const safeCurrent = Number.isFinite(currentZoom) ? currentZoom : 100;
  const minDelta = 5;

  if (direction === "in") {
    for (const step of ZOOM_PRESET_STEPS) {
      if (step >= safeCurrent + minDelta && step <= maxZoom) {
        return step;
      }
    }
    return maxZoom;
  }

  for (let i = ZOOM_PRESET_STEPS.length - 1; i >= 0; i -= 1) {
    const step = ZOOM_PRESET_STEPS[i]!;
    if (step <= safeCurrent - minDelta && step >= minZoom) {
      return step;
    }
  }
  return minZoom;
}

export function computeViewportOverflowEdges(
  metrics: ViewportScrollMetrics,
  epsilonPx = 2,
): ViewportOverflowState {
  const maxLeft = Math.max(0, metrics.scrollWidth - metrics.clientWidth);
  const maxTop = Math.max(0, metrics.scrollHeight - metrics.clientHeight);
  const overflowX = maxLeft > epsilonPx;
  const overflowY = maxTop > epsilonPx;
  return {
    overflowX,
    overflowY,
    isOverflowing: overflowX || overflowY,
    canScrollLeft: overflowX && metrics.scrollLeft > epsilonPx,
    canScrollRight: overflowX && metrics.scrollLeft < maxLeft - epsilonPx,
    canScrollTop: overflowY && metrics.scrollTop > epsilonPx,
    canScrollBottom: overflowY && metrics.scrollTop < maxTop - epsilonPx,
  };
}
