import { clampRectToBounds, type Point, type Rect } from "@snap/core";
import type {
  CaptureInitialAction,
  ElementSnapCandidate,
  LastStillSelection,
  WindowSnapClickBehavior,
  WindowSnapTarget,
} from "../../../shared/ipc";

export const MIN_SNAP_WINDOW_DIM_PX = 8;
export const MIN_SNAP_ELEMENT_DIM_PX = 12;
export const ELEMENT_WINDOW_SIMILARITY_PX = 6;
export const ELEMENT_DUPLICATE_EDGE_PX = 3;
export const MIN_STILL_SELECTION_DIM_PX = 4;
export const DEFAULT_EDGE_SNAP_THRESHOLD_PX = 6;
export const WHEEL_STEP_THRESHOLD_PX = 36;
export const WHEEL_STEP_COOLDOWN_MS = 120;
export const WHEEL_IDLE_RESET_MS = 260;

export interface WindowDepthResolution {
  readonly target: WindowSnapTarget | null;
  readonly index: number;
  readonly total: number;
}

export type SnapLayerKind = "element" | "window";

export interface SnapStackLayer {
  readonly kind: SnapLayerKind;
  readonly key: string;
  readonly window: WindowSnapTarget;
  readonly element?: ElementSnapCandidate;
  readonly bounds: Rect;
}

export interface MergeElementSnapOptions {
  readonly minElementDim?: number;
  readonly windowSimilarityPx?: number;
  readonly duplicateEdgePx?: number;
}

export interface FindWindowsAtPointOptions {
  readonly minWindowDim?: number;
}

export interface ResolveWindowDepthOptions {
  readonly wrap?: boolean;
  readonly minWindowDim?: number;
}

export interface WheelDepthState {
  readonly accumulatedDelta: number;
  readonly lastEventAtMs: number;
  readonly lastStepAtMs: number;
}

export const INITIAL_WHEEL_DEPTH_STATE: WheelDepthState = {
  accumulatedDelta: 0,
  lastEventAtMs: Number.NEGATIVE_INFINITY,
  lastStepAtMs: Number.NEGATIVE_INFINITY,
};

export interface WheelDepthStepResult {
  readonly step: -1 | 0 | 1;
  readonly nextState: WheelDepthState;
}

export interface SnapEdgeMask {
  readonly left?: boolean;
  readonly right?: boolean;
  readonly top?: boolean;
  readonly bottom?: boolean;
}

export interface SnapSelectionEdgesOptions {
  readonly activeEdges?: SnapEdgeMask;
  readonly minWidth?: number;
  readonly minHeight?: number;
}

export interface EdgeSnapResult {
  readonly rect: Rect;
  readonly verticalGuides: readonly number[];
  readonly horizontalGuides: readonly number[];
}

interface AxisSnapMatch {
  readonly value: number;
  readonly dist: number;
}

interface ReconciledAxis {
  readonly start: number;
  readonly end: number;
  readonly guides: readonly number[];
}

function isValidViewport(viewportBounds: Rect): boolean {
  return (
    Number.isFinite(viewportBounds.x) &&
    Number.isFinite(viewportBounds.y) &&
    Number.isFinite(viewportBounds.width) &&
    Number.isFinite(viewportBounds.height) &&
    viewportBounds.width > 0 &&
    viewportBounds.height > 0
  );
}

function clampNumber(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function normalizeViewportBounds(viewportBounds: Rect): Rect | null {
  if (!isValidViewport(viewportBounds)) return null;
  const minX = normalizeZero(Math.ceil(viewportBounds.x));
  const minY = normalizeZero(Math.ceil(viewportBounds.y));
  const maxX = normalizeZero(Math.floor(viewportBounds.x + viewportBounds.width));
  const maxY = normalizeZero(Math.floor(viewportBounds.y + viewportBounds.height));
  const width = maxX - minX;
  const height = maxY - minY;
  if (width <= 0 || height <= 0) return null;
  return { x: minX, y: minY, width, height };
}

function sanitizeMinExtent(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(1, value) : fallback;
}

export function findWindowsAtPoint(
  windows: readonly WindowSnapTarget[],
  point: Point,
  viewportBounds: Rect,
  options?: FindWindowsAtPointOptions,
): readonly WindowSnapTarget[] {
  const intViewport = normalizeViewportBounds(viewportBounds);
  if (
    windows.length === 0 ||
    !Number.isFinite(point.x) ||
    !Number.isFinite(point.y) ||
    !intViewport
  ) {
    return [];
  }

  const minWindowDim = sanitizeMinExtent(options?.minWindowDim, MIN_SNAP_WINDOW_DIM_PX);
  const hits: WindowSnapTarget[] = [];
  const seenWindowIds = new Set<number>();

  for (const win of windows) {
    if (seenWindowIds.has(win.windowId)) continue;
    const clamped = clampRectToBounds(win.bounds, intViewport);
    if (clamped.width < minWindowDim || clamped.height < minWindowDim) {
      continue;
    }
    seenWindowIds.add(win.windowId);
    if (
      point.x >= clamped.x &&
      point.x <= clamped.x + clamped.width &&
      point.y >= clamped.y &&
      point.y <= clamped.y + clamped.height
    ) {
      hits.push({
        ...win,
        bounds: clamped,
      });
    }
  }

  return hits;
}

export function getWindowStackKey(stack: readonly WindowSnapTarget[]): string {
  if (stack.length === 0) return "";
  return stack.map((win) => win.windowId).join(",");
}

export function normalizeWindowDepth(depthIndex: number, total: number, wrap = false): number {
  if (total <= 0 || !Number.isFinite(depthIndex)) return 0;
  const intDepth = Math.trunc(depthIndex);
  if (wrap) {
    return ((intDepth % total) + total) % total;
  }
  return Math.min(Math.max(intDepth, 0), total - 1);
}

export function stepWindowDepth(
  currentIndex: number,
  delta: number,
  total: number,
  wrap = true,
): number {
  if (total <= 1) return 0;
  const base = normalizeWindowDepth(currentIndex, total, false);
  if (!Number.isFinite(delta) || delta === 0) return base;
  return normalizeWindowDepth(base + Math.trunc(delta), total, wrap);
}

export function resolveNextStackDepth(
  previousStackKey: string,
  nextStackKey: string,
  currentDepth: number,
  nextTotal: number,
): number {
  if (nextTotal <= 0 || nextStackKey.length === 0 || nextStackKey !== previousStackKey) {
    return 0;
  }
  return normalizeWindowDepth(currentDepth, nextTotal, false);
}

export function resolveWindowAtPointWithDepth(
  windows: readonly WindowSnapTarget[],
  point: Point,
  viewportBounds: Rect,
  depthIndex: number,
  options?: ResolveWindowDepthOptions,
): WindowDepthResolution {
  const stack = findWindowsAtPoint(
    windows,
    point,
    viewportBounds,
    options?.minWindowDim !== undefined ? { minWindowDim: options.minWindowDim } : undefined,
  );
  const total = stack.length;
  if (total === 0) {
    return { target: null, index: 0, total: 0 };
  }
  const index = normalizeWindowDepth(depthIndex, total, options?.wrap ?? false);
  return {
    target: stack[index] ?? null,
    index,
    total,
  };
}

export function consumeWheelDepthDelta(
  state: WheelDepthState,
  deltaY: number,
  deltaMode: number,
  nowMs: number,
): WheelDepthStepResult {
  if (!Number.isFinite(deltaY) || deltaY === 0 || !Number.isFinite(nowMs)) {
    return { step: 0, nextState: state };
  }

  const normalizedDelta =
    deltaMode === 1 ? deltaY * WHEEL_STEP_THRESHOLD_PX : deltaMode === 2 ? deltaY * 120 : deltaY;

  const effectiveLastStepAtMs =
    nowMs < state.lastStepAtMs ? Number.NEGATIVE_INFINITY : state.lastStepAtMs;
  const clockRegressed = nowMs < state.lastEventAtMs;

  if (nowMs - effectiveLastStepAtMs < WHEEL_STEP_COOLDOWN_MS) {
    return {
      step: 0,
      nextState: {
        accumulatedDelta: 0,
        lastEventAtMs: nowMs,
        lastStepAtMs: effectiveLastStepAtMs,
      },
    };
  }

  const idleReset = clockRegressed || nowMs - state.lastEventAtMs > WHEEL_IDLE_RESET_MS;
  const directionChanged =
    state.accumulatedDelta !== 0 &&
    Math.sign(state.accumulatedDelta) !== Math.sign(normalizedDelta);
  const nextAccumulated =
    (idleReset || directionChanged ? 0 : state.accumulatedDelta) + normalizedDelta;

  if (Math.abs(nextAccumulated) >= WHEEL_STEP_THRESHOLD_PX) {
    return {
      step: nextAccumulated > 0 ? 1 : -1,
      nextState: {
        accumulatedDelta: 0,
        lastEventAtMs: nowMs,
        lastStepAtMs: nowMs,
      },
    };
  }

  return {
    step: 0,
    nextState: {
      accumulatedDelta: nextAccumulated,
      lastEventAtMs: nowMs,
      lastStepAtMs: effectiveLastStepAtMs,
    },
  };
}

function findNearestLine(
  edge: number,
  candidates: readonly number[],
  thresholdPx: number,
): AxisSnapMatch | null {
  let bestValue: number | null = null;
  let bestDist = Number.POSITIVE_INFINITY;

  for (const candidate of candidates) {
    const dist = Math.abs(edge - candidate);
    if (dist <= thresholdPx && dist < bestDist) {
      bestDist = dist;
      bestValue = candidate;
    }
  }

  return bestValue === null ? null : { value: bestValue, dist: bestDist };
}

function dedupeGuides(values: readonly number[]): readonly number[] {
  if (values.length <= 1) return values;
  const first = values[0];
  const second = values[1];
  if (first !== undefined && second !== undefined && first === second) {
    return [first];
  }
  return values;
}

function reconcileAxisSnap(
  start: number,
  end: number,
  startSnap: AxisSnapMatch | null,
  endSnap: AxisSnapMatch | null,
  minExtent: number,
  axisMin: number,
  axisMax: number,
): ReconciledAxis {
  if (!startSnap && !endSnap) {
    return { start, end, guides: [] };
  }

  const sanitizedMin = sanitizeMinExtent(minExtent, 1);
  const rawExtent = end - start;
  const rawClampedStart = clampNumber(Math.round(start), axisMin, axisMax);
  const rawClampedEnd = clampNumber(Math.round(end), rawClampedStart, axisMax);
  const rawClampedExtent = rawClampedEnd - rawClampedStart;
  const effectiveMin =
    rawExtent > 0
      ? rawClampedExtent > 0
        ? Math.max(1, Math.min(rawClampedExtent, sanitizedMin))
        : sanitizedMin
      : 0;

  const tryCandidate = (
    candStart: number,
    candEnd: number,
    useStartSnap: boolean,
    useEndSnap: boolean,
  ): ReconciledAxis | null => {
    const clampedStart = clampNumber(Math.round(candStart), axisMin, axisMax);
    const clampedEnd = clampNumber(Math.round(candEnd), axisMin, axisMax);
    if (clampedEnd < clampedStart || clampedEnd - clampedStart < effectiveMin) {
      return null;
    }
    if (useStartSnap && startSnap && clampedStart !== startSnap.value) {
      return null;
    }
    if (useEndSnap && endSnap && clampedEnd !== endSnap.value) {
      return null;
    }
    const guides: number[] = [];
    if (useStartSnap && startSnap) guides.push(startSnap.value);
    if (useEndSnap && endSnap) guides.push(endSnap.value);
    return { start: clampedStart, end: clampedEnd, guides: dedupeGuides(guides) };
  };

  if (startSnap && endSnap) {
    const both = tryCandidate(startSnap.value, endSnap.value, true, true);
    if (both) return both;

    const tryStartFirst = startSnap.dist <= endSnap.dist;
    const first = tryStartFirst
      ? tryCandidate(startSnap.value, end, true, false)
      : tryCandidate(start, endSnap.value, false, true);
    if (first) return first;

    const second = tryStartFirst
      ? tryCandidate(start, endSnap.value, false, true)
      : tryCandidate(startSnap.value, end, true, false);
    if (second) return second;

    return { start, end, guides: [] };
  }

  if (startSnap) {
    return tryCandidate(startSnap.value, end, true, false) ?? { start, end, guides: [] };
  }

  if (endSnap) {
    return tryCandidate(start, endSnap.value, false, true) ?? { start, end, guides: [] };
  }

  return { start, end, guides: [] };
}

export function snapSelectionEdgesToWindows(
  rect: Rect,
  windows: readonly WindowSnapTarget[],
  viewportBounds: Rect,
  thresholdPx = DEFAULT_EDGE_SNAP_THRESHOLD_PX,
  options?: SnapSelectionEdgesOptions,
): EdgeSnapResult {
  const intViewport = normalizeViewportBounds(viewportBounds);
  if (
    windows.length === 0 ||
    !Number.isFinite(thresholdPx) ||
    thresholdPx <= 0 ||
    !Number.isFinite(rect.x) ||
    !Number.isFinite(rect.y) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height) ||
    rect.width < 0 ||
    rect.height < 0 ||
    !intViewport
  ) {
    return { rect, verticalGuides: [], horizontalGuides: [] };
  }

  const candidateXs: number[] = [];
  const candidateYs: number[] = [];
  const seenWindowIds = new Set<number>();

  for (const win of windows) {
    if (seenWindowIds.has(win.windowId)) continue;
    const clamped = clampRectToBounds(win.bounds, intViewport);
    if (clamped.width < MIN_SNAP_WINDOW_DIM_PX || clamped.height < MIN_SNAP_WINDOW_DIM_PX) {
      continue;
    }
    seenWindowIds.add(win.windowId);
    candidateXs.push(clamped.x, clamped.x + clamped.width);
    candidateYs.push(clamped.y, clamped.y + clamped.height);
  }

  if (candidateXs.length === 0) {
    return { rect, verticalGuides: [], horizontalGuides: [] };
  }

  const active = options?.activeEdges;
  const snapLeft = active?.left ?? true;
  const snapRight = active?.right ?? true;
  const snapTop = active?.top ?? true;
  const snapBottom = active?.bottom ?? true;

  const left = rect.x;
  const right = rect.x + rect.width;
  const top = rect.y;
  const bottom = rect.y + rect.height;

  const leftSnap = snapLeft ? findNearestLine(left, candidateXs, thresholdPx) : null;
  const rightSnap = snapRight ? findNearestLine(right, candidateXs, thresholdPx) : null;
  const topSnap = snapTop ? findNearestLine(top, candidateYs, thresholdPx) : null;
  const bottomSnap = snapBottom ? findNearestLine(bottom, candidateYs, thresholdPx) : null;

  const minWidth = sanitizeMinExtent(options?.minWidth, 1);
  const minHeight = sanitizeMinExtent(options?.minHeight, 1);

  const xAxis = reconcileAxisSnap(
    left,
    right,
    leftSnap,
    rightSnap,
    minWidth,
    intViewport.x,
    intViewport.x + intViewport.width,
  );
  const yAxis = reconcileAxisSnap(
    top,
    bottom,
    topSnap,
    bottomSnap,
    minHeight,
    intViewport.y,
    intViewport.y + intViewport.height,
  );

  if (xAxis.guides.length === 0 && yAxis.guides.length === 0) {
    return { rect, verticalGuides: [], horizontalGuides: [] };
  }

  const snappedRect = clampRectToBounds(
    {
      x: xAxis.start,
      y: yAxis.start,
      width: Math.max(0, xAxis.end - xAxis.start),
      height: Math.max(0, yAxis.end - yAxis.start),
    },
    intViewport,
  );

  return {
    rect: snappedRect,
    verticalGuides: xAxis.guides,
    horizontalGuides: yAxis.guides,
  };
}

export function shouldInstantCommitWindowClick(
  behavior: WindowSnapClickBehavior | undefined,
  modifierPressed: boolean,
  isMotionMode: boolean,
): boolean {
  if (isMotionMode) return false;
  return behavior === "instant-copy" ? !modifierPressed : modifierPressed;
}

export function formatWindowSnapBadgeHint(options: {
  readonly isMotionMode: boolean;
  readonly initialAction?: CaptureInitialAction;
  readonly clickBehavior?: WindowSnapClickBehavior;
  readonly layerCount: number;
}): string {
  const suffix = options.layerCount > 1 ? " · 滚轮切层" : "";
  if (options.isMotionMode) {
    return `⏎ 录屏${suffix}`;
  }
  if (options.initialAction === "scroll") {
    return `单击长截图${suffix}`;
  }
  if (options.initialAction === "ocr") {
    return `单击识别${suffix}`;
  }
  if (options.clickBehavior === "instant-copy") {
    return `单击复制${suffix}`;
  }
  return `⏎ 复制${suffix}`;
}

const AX_ROLE_LABELS: Readonly<Record<string, string>> = {
  AXButton: "按钮",
  AXPopUpButton: "下拉按钮",
  AXMenuButton: "菜单按钮",
  AXCheckBox: "复选框",
  AXRadioButton: "单选框",
  AXTextField: "输入框",
  AXTextArea: "文本区",
  AXComboBox: "组合框",
  AXSearchField: "搜索框",
  AXGroup: "分组",
  AXScrollArea: "滚动区",
  AXToolbar: "工具栏",
  AXTabGroup: "标签栏",
  AXTable: "表格",
  AXOutline: "大纲",
  AXList: "列表",
  AXImage: "图像",
  AXWebArea: "网页区",
  AXSplitGroup: "分栏",
  AXSheet: "面板",
  AXMenuBar: "菜单栏",
  AXMenu: "菜单",
  AXSlider: "滑块",
  AXLink: "链接",
  AXStaticText: "文本",
};

function isFiniteRect(rect: Rect): boolean {
  return (
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.y) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.width > 0 &&
    rect.height > 0
  );
}

function rectsWithinEdgeTolerance(a: Rect, b: Rect, tolerancePx: number): boolean {
  return (
    Math.abs(a.x - b.x) <= tolerancePx &&
    Math.abs(a.y - b.y) <= tolerancePx &&
    Math.abs(a.x + a.width - (b.x + b.width)) <= tolerancePx &&
    Math.abs(a.y + a.height - (b.y + b.height)) <= tolerancePx
  );
}

export function isPointInRect(point: Point, rect: Rect): boolean {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || !isFiniteRect(rect)) {
    return false;
  }
  return (
    point.x >= rect.x &&
    point.x <= rect.x + rect.width &&
    point.y >= rect.y &&
    point.y <= rect.y + rect.height
  );
}

export function formatAxRoleLabel(role: string): string {
  const trimmed = role.trim();
  return AX_ROLE_LABELS[trimmed] ?? "元素";
}

export function formatElementSnapLabel(appName: string, element: ElementSnapCandidate): string {
  const roleLabel = formatAxRoleLabel(element.role);
  const trimmedApp = appName.trim();
  if (trimmedApp) {
    return `${trimmedApp} · ${roleLabel}`;
  }
  const trimmedTitle = element.title.trim();
  if (trimmedTitle) {
    return `${roleLabel} · ${trimmedTitle}`;
  }
  return roleLabel;
}

export function mergeElementsIntoSnapStack(
  windowStack: readonly WindowSnapTarget[],
  elements: readonly ElementSnapCandidate[],
  viewportBounds: Rect,
  options?: MergeElementSnapOptions,
): readonly SnapStackLayer[] {
  const intViewport = normalizeViewportBounds(viewportBounds);
  if (!intViewport || windowStack.length === 0) {
    return [];
  }

  const minElementDim = sanitizeMinExtent(options?.minElementDim, MIN_SNAP_ELEMENT_DIM_PX);
  const windowSimilarityPx =
    typeof options?.windowSimilarityPx === "number" && Number.isFinite(options.windowSimilarityPx)
      ? Math.max(0, options.windowSimilarityPx)
      : ELEMENT_WINDOW_SIMILARITY_PX;
  const duplicateEdgePx =
    typeof options?.duplicateEdgePx === "number" && Number.isFinite(options.duplicateEdgePx)
      ? Math.max(0, options.duplicateEdgePx)
      : ELEMENT_DUPLICATE_EDGE_PX;

  const windowLayers: SnapStackLayer[] = [];
  for (const win of windowStack) {
    const clampedWin = clampRectToBounds(win.bounds, intViewport);
    if (clampedWin.width <= 0 || clampedWin.height <= 0) continue;
    windowLayers.push({
      kind: "window",
      key: `win:${win.windowId}`,
      window: { ...win, bounds: clampedWin },
      bounds: clampedWin,
    });
  }
  if (windowLayers.length === 0) {
    return [];
  }

  const topWindowLayer = windowLayers[0];
  if (!topWindowLayer || elements.length === 0) {
    return windowLayers;
  }

  const topWindowBounds = topWindowLayer.bounds;
  const elementLayers: SnapStackLayer[] = [];

  for (const el of elements) {
    if (!isFiniteRect(el.bounds)) continue;
    const clampedToViewport = clampRectToBounds(el.bounds, intViewport);
    const clamped = clampRectToBounds(clampedToViewport, topWindowBounds);
    if (clamped.width < minElementDim || clamped.height < minElementDim) {
      continue;
    }
    if (rectsWithinEdgeTolerance(clamped, topWindowBounds, windowSimilarityPx)) {
      continue;
    }
    if (
      elementLayers.some((existing) =>
        rectsWithinEdgeTolerance(existing.bounds, clamped, duplicateEdgePx),
      )
    ) {
      continue;
    }

    elementLayers.push({
      kind: "element",
      key: `el:${topWindowLayer.window.windowId}:${el.role}:${clamped.x},${clamped.y},${clamped.width},${clamped.height}`,
      window: topWindowLayer.window,
      element: { ...el, bounds: clamped },
      bounds: clamped,
    });
  }

  return [...elementLayers, ...windowLayers];
}

export function getSnapStackKey(stack: readonly SnapStackLayer[]): string {
  if (stack.length === 0) return "";
  return stack.map((layer) => layer.key).join("|");
}

export function resolveLastStillSelectionRect(
  lastSelection: LastStillSelection | null | undefined,
  displayId: number,
  viewportBounds: Rect,
  minDim = MIN_STILL_SELECTION_DIM_PX,
): Rect | null {
  if (!lastSelection || lastSelection.displayId !== displayId) return null;
  const intViewport = normalizeViewportBounds(viewportBounds);
  if (!intViewport) return null;
  const { x, y, width, height } = lastSelection.rect;
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  const safeMinDim = sanitizeMinExtent(minDim, MIN_STILL_SELECTION_DIM_PX);
  const clamped = clampRectToBounds(lastSelection.rect, intViewport);
  if (clamped.width < safeMinDim || clamped.height < safeMinDim) {
    return null;
  }
  return clamped;
}
