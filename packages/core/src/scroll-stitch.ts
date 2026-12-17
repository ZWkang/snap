export interface RgbaFrame {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray | Uint8Array;
}

export interface HorizontalRange {
  readonly start: number;
  readonly end: number;
}

export type ScrollHorizontalAlignMode = "crop" | "pad";

export interface ScrollStitchOptions {
  readonly maxOutputHeightPx?: number;
  readonly maxFrames?: number;
  readonly minOverlapRows?: number;
  readonly maxStickyHeaderRatio?: number;
  readonly maxStickyFooterRatio?: number;
  readonly minConfidence?: number;
  readonly minScrollDeltaPx?: number;
  readonly seamFeatherRows?: number;
  readonly maxHorizontalDriftPx?: number;
  readonly horizontalAlignMode?: ScrollHorizontalAlignMode;
}

export interface ResolvedScrollStitchOptions {
  readonly maxOutputHeightPx: number;
  readonly maxFrames: number;
  readonly minOverlapRows: number;
  readonly maxStickyHeaderRatio: number;
  readonly maxStickyFooterRatio: number;
  readonly minConfidence: number;
  readonly minScrollDeltaPx: number;
  readonly seamFeatherRows: number;
  readonly maxHorizontalDriftPx: number;
  readonly horizontalAlignMode: ScrollHorizontalAlignMode;
}

export const DEFAULT_SCROLL_STITCH_OPTIONS: ResolvedScrollStitchOptions = {
  maxOutputHeightPx: 20_000,
  maxFrames: 120,
  minOverlapRows: 24,
  maxStickyHeaderRatio: 0.35,
  maxStickyFooterRatio: 0.25,
  minConfidence: 0.78,
  minScrollDeltaPx: 4,
  seamFeatherRows: 3,
  maxHorizontalDriftPx: 24,
  horizontalAlignMode: "crop",
};

export type ScrollAlignmentStatus =
  | "matched"
  | "duplicate-no-movement"
  | "low-confidence-mismatch"
  | "dimension-mismatch"
  | "invalid-frame";

export interface ScrollAlignmentResult {
  readonly status: ScrollAlignmentStatus;
  readonly deltaY: number;
  readonly deltaX?: number;
  readonly confidence: number;
  readonly overlapRows: number;
  readonly stickyTopRows: number;
  readonly stickyBottomRows: number;
  readonly activeXRange: HorizontalRange;
  readonly reason?: string;
}

export type ScrollStitchStatus =
  | "initialized"
  | "appended"
  | "duplicate-no-movement"
  | "low-confidence-mismatch"
  | "dimension-mismatch"
  | "height-limit-reached"
  | "invalid-frame";

export interface ScrollStitchAppendResult {
  readonly status: ScrollStitchStatus;
  readonly deltaY: number;
  readonly deltaX?: number;
  readonly confidence: number;
  readonly stickyTopRows: number;
  readonly stickyBottomRows: number;
  readonly activeXRange: HorizontalRange;
  readonly totalHeight: number;
  readonly frameCount: number;
  readonly reason?: string;
}

export interface ScrollStitchStats {
  readonly width: number;
  readonly totalHeight: number;
  readonly frameCount: number;
  readonly stripCount: number;
  readonly stickyTopRows: number;
  readonly stickyBottomRows: number;
  readonly activeXRange: HorizontalRange;
  readonly estimatedMemoryBytes: number;
}

interface ActiveBandScan {
  readonly isStatic: boolean;
  readonly globalMad: number;
  readonly activeXRange: HorizontalRange;
}

interface CandidateEvaluation {
  readonly deltaY: number;
  readonly confidence: number;
  readonly rankScore: number;
  readonly hasVerticalTexture: boolean;
}

interface StitchStrip {
  readonly data: Uint8Array;
  readonly rowCount: number;
  readonly featherLead: number;
  readonly deltaX: number;
  readonly prevCumulativeDeltaX: number;
  readonly prevBaseCutBottom: number;
  readonly prevCutBottom: number;
  readonly prevStickyTop: number;
  readonly prevStickyBottom: number;
  readonly prevActiveXRange: HorizontalRange;
  readonly prevFooterTail: Uint8Array;
}

const SIG_BINS = 8;
const SIG_CHANNELS = 4;
const SIG_STRIDE = SIG_BINS * SIG_CHANNELS;
const MAX_BAND_BUCKETS = 64;
const MAX_BAND_SCAN_ROWS = 128;
const MAX_STICKY_SCAN_COLS = 128;
const MAX_COARSE_SAMPLE_ROWS = 40;
const MAX_FINE_SAMPLE_ROWS = 72;
const MAX_FINE_SAMPLE_COLS = 72;
const COARSE_TOP_CANDIDATES = 12;
const COARSE_RAW_TOP_CANDIDATES = 4;
const MIN_STICKY_ROWS = 4;
const PIXEL_CHANGE_THRESHOLD = 8;
const STICKY_ROW_DIFF_THRESHOLD = 3.0;
const STICKY_ROW_CHANGED_RATIO = 0.04;
const SCROLLED_ROW_DIFF_THRESHOLD = 14.0;
const SCROLLED_ROW_CHANGED_RATIO = 0.12;
const INLIER_SIG_ROW_DIFF_THRESHOLD = 14.0;
const MIN_CONTIGUOUS_INLIER_RATIO = 0.65;
const GOLDEN_RATIO_CONJUGATE = 0.6180339887498949;
const COLUMN_ACTIVE_DIFF_THRESHOLD = 1.2;
const MIN_VERTICAL_STDDEV = 2.0;
const SAD_NORMALIZATION_RANGE = 64;
const MIN_RELIABLE_OVERLAP_RATIO = 0.2;
const MAX_OVERLAP_SUPPORT_ROWS = 120;
const OVERLAP_RANK_BONUS = 0.08;
const REVERSE_AMBIGUITY_MARGIN = 0.02;
const FAST_PATH_1D_CONFIDENCE = 0.86;
const HORIZONTAL_DRIFT_HYSTERESIS = 0.03;
const HORIZONTAL_COARSE_STEP_PX = 4;
const HORIZONTAL_COARSE_TOP_K = 3;
const MIN_CROP_OVERLAP_WIDTH_PX = 16;
const MIN_SHIFTED_MATCH_WIDTH_PX = 16;

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function finiteOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? value : fallback;
}

function resolveOptions(options?: ScrollStitchOptions): ResolvedScrollStitchOptions {
  return {
    maxOutputHeightPx: Math.max(
      1,
      Math.floor(
        finiteOr(options?.maxOutputHeightPx, DEFAULT_SCROLL_STITCH_OPTIONS.maxOutputHeightPx),
      ),
    ),
    maxFrames: Math.max(
      1,
      Math.floor(finiteOr(options?.maxFrames, DEFAULT_SCROLL_STITCH_OPTIONS.maxFrames)),
    ),
    minOverlapRows: Math.max(
      4,
      Math.floor(finiteOr(options?.minOverlapRows, DEFAULT_SCROLL_STITCH_OPTIONS.minOverlapRows)),
    ),
    maxStickyHeaderRatio: clamp(
      finiteOr(options?.maxStickyHeaderRatio, DEFAULT_SCROLL_STITCH_OPTIONS.maxStickyHeaderRatio),
      0,
      0.49,
    ),
    maxStickyFooterRatio: clamp(
      finiteOr(options?.maxStickyFooterRatio, DEFAULT_SCROLL_STITCH_OPTIONS.maxStickyFooterRatio),
      0,
      0.49,
    ),
    minConfidence: clamp(
      finiteOr(options?.minConfidence, DEFAULT_SCROLL_STITCH_OPTIONS.minConfidence),
      0,
      1,
    ),
    minScrollDeltaPx: Math.max(
      1,
      Math.floor(
        finiteOr(options?.minScrollDeltaPx, DEFAULT_SCROLL_STITCH_OPTIONS.minScrollDeltaPx),
      ),
    ),
    seamFeatherRows: clamp(
      Math.floor(finiteOr(options?.seamFeatherRows, DEFAULT_SCROLL_STITCH_OPTIONS.seamFeatherRows)),
      0,
      8,
    ),
    maxHorizontalDriftPx: clamp(
      Math.floor(
        finiteOr(options?.maxHorizontalDriftPx, DEFAULT_SCROLL_STITCH_OPTIONS.maxHorizontalDriftPx),
      ),
      0,
      128,
    ),
    horizontalAlignMode:
      options?.horizontalAlignMode === "pad" || options?.horizontalAlignMode === "crop"
        ? options.horizontalAlignMode
        : DEFAULT_SCROLL_STITCH_OPTIONS.horizontalAlignMode,
  };
}

export function validateRgbaFrame(frame: RgbaFrame): string | null {
  if (!Number.isInteger(frame.width) || frame.width <= 0) {
    return `Invalid frame width (${frame.width}): expected a positive integer.`;
  }
  if (!Number.isInteger(frame.height) || frame.height <= 0) {
    return `Invalid frame height (${frame.height}): expected a positive integer.`;
  }
  if (!(frame.data instanceof Uint8Array || frame.data instanceof Uint8ClampedArray)) {
    return "Invalid frame pixel buffer: expected Uint8Array or Uint8ClampedArray.";
  }
  const expectedBytes = frame.width * frame.height * 4;
  if (frame.data.byteLength !== expectedBytes) {
    return `Invalid frame byteLength (${frame.data.byteLength}): expected ${expectedBytes} for ${frame.width}x${frame.height} RGBA.`;
  }
  return null;
}

function buildSampleIndices(start: number, end: number, maxSamples: number): number[] {
  const span = end - start;
  if (span <= 0) return [];
  if (span <= maxSamples) {
    const indices: number[] = [];
    for (let i = start; i < end; i++) {
      indices.push(i);
    }
    return indices;
  }
  const indices: number[] = [];
  const step = (span - 1) / (maxSamples - 1);
  for (let i = 0; i < maxSamples; i++) {
    indices.push(start + Math.round(i * step));
  }
  return indices;
}

function buildCenteredSampleIndices(start: number, end: number, maxSamples: number): number[] {
  const span = end - start;
  if (span <= 0) return [];
  if (span <= maxSamples) {
    const indices: number[] = [];
    for (let i = start; i < end; i++) {
      indices.push(i);
    }
    return indices;
  }
  const indices: number[] = [];
  for (let i = 0; i < maxSamples; i++) {
    indices.push(start + Math.floor(((i + 0.5) * span) / maxSamples));
  }
  return indices;
}

function rgbaPixelDiff(
  a: Uint8ClampedArray | Uint8Array,
  aOffset: number,
  b: Uint8ClampedArray | Uint8Array,
  bOffset: number,
): number {
  const rgbDiff =
    (Math.abs((a[aOffset] ?? 0) - (b[bOffset] ?? 0)) +
      Math.abs((a[aOffset + 1] ?? 0) - (b[bOffset + 1] ?? 0)) +
      Math.abs((a[aOffset + 2] ?? 0) - (b[bOffset + 2] ?? 0))) /
    3;
  const alphaDiff = Math.abs((a[aOffset + 3] ?? 0) - (b[bOffset + 3] ?? 0));
  return alphaDiff > rgbDiff ? alphaDiff : rgbDiff;
}

function computeOverlapSupport(overlap: number, roiHeight: number, minOverlapRows: number): number {
  const targetOverlap = Math.max(
    minOverlapRows,
    Math.min(roiHeight * MIN_RELIABLE_OVERLAP_RATIO, MAX_OVERLAP_SUPPORT_ROWS),
  );
  return targetOverlap <= 0 ? 1 : Math.min(1, overlap / targetOverlap);
}

function computeCandidateRankScore(confidence: number, overlap: number, roiHeight: number): number {
  const overlapRatio = roiHeight <= 0 ? 0 : overlap / roiHeight;
  return confidence * (1 - OVERLAP_RANK_BONUS + OVERLAP_RANK_BONUS * overlapRatio);
}

function measureColumnActivity(
  prevData: Uint8ClampedArray | Uint8Array,
  nextData: Uint8ClampedArray | Uint8Array,
  width: number,
  x: number,
  sampleRows: readonly number[],
): { readonly meanDiff: number; readonly changedRows: number } {
  let diffSum = 0;
  let changedRows = 0;
  for (let i = 0; i < sampleRows.length; i++) {
    const y = sampleRows[i] ?? 0;
    const offset = (y * width + x) * 4;
    const d = rgbaPixelDiff(prevData, offset, nextData, offset);
    diffSum += d;
    if (d > PIXEL_CHANGE_THRESHOLD) {
      changedRows++;
    }
  }
  const meanDiff = sampleRows.length === 0 ? 0 : diffSum / sampleRows.length;
  return { meanDiff, changedRows };
}

/**
 * Isolates the primary horizontally active band so static sidebars (e.g. IDE file trees)
 * do not bias vertical alignment toward deltaY = 0.
 */
function detectActiveHorizontalBand(prev: RgbaFrame, next: RgbaFrame): ActiveBandScan {
  const { width, height } = prev;
  const fullRange: HorizontalRange = { start: 0, end: width };
  const sampleRows = buildSampleIndices(0, height, MAX_BAND_SCAN_ROWS);
  const bucketCount = Math.min(width, MAX_BAND_BUCKETS);

  const bucketStarts = new Int32Array(bucketCount);
  const bucketEnds = new Int32Array(bucketCount);
  const bucketMeanDiff = new Float32Array(bucketCount);
  const bucketActive = new Uint8Array(bucketCount);

  let totalDiffSum = 0;
  let totalChangedSamples = 0;
  let totalSamples = 0;

  const minChangedRows = Math.max(3, Math.ceil(sampleRows.length * 0.025));

  for (let b = 0; b < bucketCount; b++) {
    const x0 = Math.floor((b * width) / bucketCount);
    const x1 = Math.max(x0 + 1, Math.floor(((b + 1) * width) / bucketCount));
    bucketStarts[b] = x0;
    bucketEnds[b] = x1;

    const sampleCols = buildSampleIndices(x0, x1, 4);
    let bDiffSum = 0;
    let bChangedRows = 0;

    for (let r = 0; r < sampleRows.length; r++) {
      const y = sampleRows[r] ?? 0;
      const rowBase = y * width;
      let rowDiffSum = 0;
      for (let c = 0; c < sampleCols.length; c++) {
        const x = sampleCols[c] ?? x0;
        const offset = (rowBase + x) * 4;
        const d = rgbaPixelDiff(prev.data, offset, next.data, offset);
        rowDiffSum += d;
        totalDiffSum += d;
        if (d > PIXEL_CHANGE_THRESHOLD) {
          totalChangedSamples++;
        }
        totalSamples++;
      }
      const rowMean = sampleCols.length === 0 ? 0 : rowDiffSum / sampleCols.length;
      bDiffSum += rowMean;
      if (rowMean > PIXEL_CHANGE_THRESHOLD) {
        bChangedRows++;
      }
    }

    const meanDiff = sampleRows.length === 0 ? 0 : bDiffSum / sampleRows.length;
    bucketMeanDiff[b] = meanDiff;
    if (meanDiff >= COLUMN_ACTIVE_DIFF_THRESHOLD || bChangedRows >= minChangedRows) {
      bucketActive[b] = 1;
    }
  }

  const globalMad = totalSamples === 0 ? 0 : totalDiffSum / totalSamples;
  const globalChangedRatio = totalSamples === 0 ? 0 : totalChangedSamples / totalSamples;

  if (globalMad <= 2.5 && globalChangedRatio <= 0.005) {
    return { isStatic: true, globalMad, activeXRange: fullRange };
  }

  // Bridge narrow internal gutters (e.g. column padding) without merging wide static sidebars
  const maxGapBuckets = Math.max(1, Math.floor(bucketCount * 0.06));
  let b = 0;
  while (b < bucketCount) {
    if ((bucketActive[b] ?? 0) === 1) {
      let nextActive = b + 1;
      while (nextActive < bucketCount && (bucketActive[nextActive] ?? 0) === 0) {
        nextActive++;
      }
      const gapLen = nextActive - b - 1;
      if (nextActive < bucketCount && gapLen > 0 && gapLen <= maxGapBuckets) {
        for (let g = b + 1; g < nextActive; g++) {
          bucketActive[g] = 1;
        }
      }
      b = nextActive;
    } else {
      b++;
    }
  }

  const minBandWidth = Math.max(4, Math.floor(width * 0.12));
  let bestStart = 0;
  let bestEnd = 0;
  let bestEnergy = -1;

  let runStart = -1;
  let runEnergy = 0;
  for (let i = 0; i <= bucketCount; i++) {
    const active = i < bucketCount && (bucketActive[i] ?? 0) === 1;
    if (active) {
      if (runStart < 0) {
        runStart = i;
        runEnergy = 0;
      }
      const bw = (bucketEnds[i] ?? width) - (bucketStarts[i] ?? 0);
      runEnergy += (bucketMeanDiff[i] ?? 0) * bw;
    } else if (runStart >= 0) {
      const pxStart = bucketStarts[runStart] ?? 0;
      const pxEnd = bucketEnds[i - 1] ?? width;
      if (pxEnd - pxStart >= minBandWidth && runEnergy > bestEnergy) {
        bestEnergy = runEnergy;
        bestStart = pxStart;
        bestEnd = pxEnd;
      }
      runStart = -1;
    }
  }

  if (bestEnergy < 0) {
    if (globalMad <= 4.0 && globalChangedRatio <= 0.02) {
      return { isStatic: true, globalMad, activeXRange: fullRange };
    }
    return { isStatic: false, globalMad, activeXRange: fullRange };
  }

  // Tighten bucket edges to exact column transitions so static sidebar borders stay excluded
  const bucketSpan = Math.max(1, Math.ceil(width / bucketCount));
  let tightStart = bestStart;
  const maxLeftTighten = Math.min(bestEnd - minBandWidth, bestStart + bucketSpan * 2);
  while (tightStart < maxLeftTighten) {
    const activity = measureColumnActivity(prev.data, next.data, width, tightStart, sampleRows);
    if (
      activity.meanDiff >= COLUMN_ACTIVE_DIFF_THRESHOLD ||
      activity.changedRows >= minChangedRows
    ) {
      break;
    }
    tightStart++;
  }

  let tightEnd = bestEnd;
  const minRightTighten = Math.max(tightStart + minBandWidth, bestEnd - bucketSpan * 2);
  while (tightEnd > minRightTighten) {
    const activity = measureColumnActivity(prev.data, next.data, width, tightEnd - 1, sampleRows);
    if (
      activity.meanDiff >= COLUMN_ACTIVE_DIFF_THRESHOLD ||
      activity.changedRows >= minChangedRows
    ) {
      break;
    }
    tightEnd--;
  }

  return {
    isStatic: false,
    globalMad,
    activeXRange: { start: tightStart, end: tightEnd },
  };
}

function isRowStationary(
  prev: RgbaFrame,
  next: RgbaFrame,
  y: number,
  sampleCols: readonly number[],
): boolean {
  if (sampleCols.length === 0) return true;
  const rowBase = y * prev.width;
  let inlierDiffSum = 0;
  let changed = 0;
  for (let i = 0; i < sampleCols.length; i++) {
    const x = sampleCols[i] ?? 0;
    const offset = (rowBase + x) * 4;
    const d = rgbaPixelDiff(prev.data, offset, next.data, offset);
    if (d > PIXEL_CHANGE_THRESHOLD + 2) {
      changed++;
    } else {
      inlierDiffSum += d;
    }
  }
  const changedRatio = changed / sampleCols.length;
  if (changedRatio > STICKY_ROW_CHANGED_RATIO) {
    return false;
  }
  const inlierCount = sampleCols.length - changed;
  const inlierMeanDiff = inlierCount === 0 ? 255 : inlierDiffSum / inlierCount;
  return inlierMeanDiff <= STICKY_ROW_DIFF_THRESHOLD;
}

function isRowScrolledMatch(
  prev: RgbaFrame,
  prevY: number,
  next: RgbaFrame,
  nextY: number,
  sampleCols: readonly number[],
  deltaX = 0,
): boolean {
  if (sampleCols.length === 0) return false;
  const prevRowBase = prevY * prev.width;
  const nextRowBase = nextY * next.width;
  let inlierDiffSum = 0;
  let changed = 0;
  let validCount = 0;
  const outlierThreshold = PIXEL_CHANGE_THRESHOLD * 2;
  for (let i = 0; i < sampleCols.length; i++) {
    const x = sampleCols[i] ?? 0;
    const nextX = x - deltaX;
    if (x < 0 || x >= prev.width || nextX < 0 || nextX >= next.width) {
      continue;
    }
    validCount++;
    const d = rgbaPixelDiff(prev.data, (prevRowBase + x) * 4, next.data, (nextRowBase + nextX) * 4);
    if (d > outlierThreshold) {
      changed++;
    } else {
      inlierDiffSum += d;
    }
  }
  if (validCount === 0) return false;
  const changedRatio = changed / validCount;
  if (changedRatio > SCROLLED_ROW_CHANGED_RATIO) {
    return false;
  }
  const inlierCount = validCount - changed;
  const inlierMeanDiff = inlierCount === 0 ? 255 : inlierDiffSum / inlierCount;
  return inlierMeanDiff <= SCROLLED_ROW_DIFF_THRESHOLD;
}

function detectStickyEdges(
  prev: RgbaFrame,
  next: RgbaFrame,
  activeXRange: HorizontalRange,
  options: ResolvedScrollStitchOptions,
): { readonly stickyTopRows: number; readonly stickyBottomRows: number } {
  const { height } = prev;
  const sampleCols = buildCenteredSampleIndices(
    activeXRange.start,
    activeXRange.end,
    MAX_STICKY_SCAN_COLS,
  );

  const maxStickyTop = Math.floor(height * options.maxStickyHeaderRatio);
  let top = 0;
  while (top < maxStickyTop && isRowStationary(prev, next, top, sampleCols)) {
    top++;
  }
  if (top < MIN_STICKY_ROWS) {
    top = 0;
  }

  const maxStickyBottom = Math.floor(height * options.maxStickyFooterRatio);
  let bottom = 0;
  while (
    bottom < maxStickyBottom &&
    height - 1 - bottom > top &&
    isRowStationary(prev, next, height - 1 - bottom, sampleCols)
  ) {
    bottom++;
  }
  if (bottom < MIN_STICKY_ROWS) {
    bottom = 0;
  }

  return { stickyTopRows: top, stickyBottomRows: bottom };
}

/**
 * Downsamples each row in the active horizontal band into 8 RGBA spatial bins (32 floats)
 * for fast coarse displacement screening while remaining sensitive to horizontal layout, color, and alpha.
 */
function computeRowSignatures(
  frame: RgbaFrame,
  roiTop: number,
  roiHeight: number,
  activeXRange: HorizontalRange,
): Float32Array {
  const signatures = new Float32Array(roiHeight * SIG_STRIDE);
  const roiWidth = activeXRange.end - activeXRange.start;
  const binSampleCols: number[][] = [];

  for (let bin = 0; bin < SIG_BINS; bin++) {
    const bx0 = activeXRange.start + Math.floor((bin * roiWidth) / SIG_BINS);
    const bx1 = Math.max(
      bx0 + 1,
      activeXRange.start + Math.floor(((bin + 1) * roiWidth) / SIG_BINS),
    );
    binSampleCols.push(buildSampleIndices(bx0, Math.min(bx1, activeXRange.end), 8));
  }

  const { width, data } = frame;
  for (let r = 0; r < roiHeight; r++) {
    const rowBase = (roiTop + r) * width;
    const sigBase = r * SIG_STRIDE;
    for (let bin = 0; bin < SIG_BINS; bin++) {
      const cols = binSampleCols[bin] ?? [];
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumA = 0;
      for (let c = 0; c < cols.length; c++) {
        const offset = (rowBase + (cols[c] ?? activeXRange.start)) * 4;
        sumR += data[offset] ?? 0;
        sumG += data[offset + 1] ?? 0;
        sumB += data[offset + 2] ?? 0;
        sumA += data[offset + 3] ?? 0;
      }
      const inv = cols.length === 0 ? 0 : 1 / cols.length;
      const outIdx = sigBase + bin * SIG_CHANNELS;
      signatures[outIdx] = sumR * inv;
      signatures[outIdx + 1] = sumG * inv;
      signatures[outIdx + 2] = sumB * inv;
      signatures[outIdx + 3] = sumA * inv;
    }
  }

  return signatures;
}

function lowerBound(arr: Int32Array, value: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((arr[mid] ?? 0) < value) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function appendSampledActiveRows(
  out: number[],
  activeRows: Int32Array,
  rangeStart: number,
  rangeEnd: number,
  shift: number,
  maxSamples: number,
): void {
  const loIdx = lowerBound(activeRows, rangeStart + shift);
  const hiIdx = lowerBound(activeRows, rangeEnd + shift);
  const available = hiIdx - loIdx;
  if (available <= 0) return;
  if (available <= maxSamples) {
    for (let i = loIdx; i < hiIdx; i++) {
      out.push((activeRows[i] ?? 0) - shift);
    }
    return;
  }
  const stride = available / maxSamples;
  for (let i = 0; i < maxSamples; i++) {
    const lo = Math.floor(i * stride);
    const hi = Math.max(lo + 1, Math.floor((i + 1) * stride));
    const frac = (i * GOLDEN_RATIO_CONJUGATE) % 1;
    const pick = loIdx + Math.min(available - 1, lo + Math.floor(frac * (hi - lo)));
    out.push((activeRows[pick] ?? 0) - shift);
  }
}

function buildFeatureAwareSampleRows(
  rangeStart: number,
  rangeEnd: number,
  maxSamples: number,
  activeNextRows: Int32Array,
  activePrevRows?: Int32Array,
  deltaY = 0,
): number[] {
  const span = rangeEnd - rangeStart;
  if (span <= 0) return [];
  if (span <= maxSamples) {
    const indices: number[] = [];
    for (let i = rangeStart; i < rangeEnd; i++) {
      indices.push(i);
    }
    return indices;
  }

  const picked = new Set<number>();
  const addFromActive = (rows: Int32Array, shift: number, budget: number): void => {
    const tmp: number[] = [];
    appendSampledActiveRows(tmp, rows, rangeStart, rangeEnd, shift, budget);
    for (let i = 0; i < tmp.length; i++) {
      picked.add(tmp[i] ?? rangeStart);
    }
  };

  const activeBudget = activePrevRows ? Math.floor(maxSamples / 3) : Math.floor(maxSamples / 2);
  addFromActive(activeNextRows, 0, activeBudget);
  if (activePrevRows) {
    addFromActive(activePrevRows, deltaY, activeBudget);
  }

  const uniformBudget = Math.max(activeBudget, maxSamples - picked.size);
  const uniform = buildStratifiedSampleIndices(rangeStart, rangeEnd, uniformBudget);
  for (let i = 0; i < uniform.length; i++) {
    picked.add(uniform[i] ?? rangeStart);
  }

  const sorted = Array.from(picked);
  sorted.sort((a, b) => a - b);
  return sorted;
}

function computeSignatureVerticalStdDev(
  signatures: Float32Array,
  startRow: number,
  overlapRows: number,
  activeRows: Int32Array,
): number {
  const sampleRows = buildFeatureAwareSampleRows(
    startRow,
    startRow + overlapRows,
    MAX_FINE_SAMPLE_ROWS,
    activeRows,
  );
  if (sampleRows.length < 2) return 0;

  let rgbVarSum = 0;
  let alphaVarSum = 0;
  for (let k = 0; k < SIG_STRIDE; k++) {
    let sum = 0;
    let sumSq = 0;
    for (let i = 0; i < sampleRows.length; i++) {
      const row = sampleRows[i] ?? 0;
      const v = signatures[row * SIG_STRIDE + k] ?? 0;
      sum += v;
      sumSq += v * v;
    }
    const mean = sum / sampleRows.length;
    const variance = Math.max(0, sumSq - sum * mean);
    if ((k & 3) === 3) {
      alphaVarSum += variance;
    } else {
      rgbVarSum += variance;
    }
  }
  const rgbStd = Math.sqrt(rgbVarSum / (sampleRows.length * SIG_BINS * 3));
  const alphaStd = Math.sqrt(alphaVarSum / (sampleRows.length * SIG_BINS));
  return alphaStd > rgbStd ? alphaStd : rgbStd;
}

function buildStratifiedSampleIndices(start: number, end: number, maxSamples: number): number[] {
  const span = end - start;
  if (span <= 0) return [];
  if (span <= maxSamples) {
    const indices: number[] = [];
    for (let i = start; i < end; i++) {
      indices.push(i);
    }
    return indices;
  }
  const indices: number[] = [];
  const stride = span / maxSamples;
  for (let i = 0; i < maxSamples; i++) {
    const lo = Math.floor(i * stride);
    const hi = Math.max(lo + 1, Math.floor((i + 1) * stride));
    const frac = (i * GOLDEN_RATIO_CONJUGATE) % 1;
    indices.push(start + Math.min(span - 1, lo + Math.floor(frac * (hi - lo))));
  }
  return indices;
}

function selectInformativeRows(sig: Float32Array, roiHeight: number): Int32Array {
  if (roiHeight <= MAX_COARSE_SAMPLE_ROWS) {
    const all = new Int32Array(roiHeight);
    for (let r = 0; r < roiHeight; r++) {
      all[r] = r;
    }
    return all;
  }

  const mean = new Float32Array(SIG_STRIDE);
  for (let r = 0; r < roiHeight; r++) {
    const base = r * SIG_STRIDE;
    for (let k = 0; k < SIG_STRIDE; k++) {
      mean[k] = (mean[k] ?? 0) + (sig[base + k] ?? 0);
    }
  }
  const invH = 1 / roiHeight;
  for (let k = 0; k < SIG_STRIDE; k++) {
    mean[k] = (mean[k] ?? 0) * invH;
  }

  const activity = new Float32Array(roiHeight);
  let minActivity = Infinity;
  let maxActivity = 0;
  for (let r = 0; r < roiHeight; r++) {
    const base = r * SIG_STRIDE;
    let energy = 0;
    for (let k = 0; k < SIG_STRIDE; k++) {
      energy += Math.abs((sig[base + k] ?? 0) - (mean[k] ?? 0));
    }
    activity[r] = energy;
    if (energy < minActivity) {
      minActivity = energy;
    }
    if (energy > maxActivity) {
      maxActivity = energy;
    }
  }

  if (maxActivity - minActivity <= 1e-3) {
    const all = new Int32Array(roiHeight);
    for (let r = 0; r < roiHeight; r++) {
      all[r] = r;
    }
    return all;
  }

  const threshold = minActivity + (maxActivity - minActivity) * 0.15;
  const active: number[] = [];
  for (let r = 0; r < roiHeight; r++) {
    if ((activity[r] ?? 0) >= threshold) {
      active.push(r);
    }
  }
  if (active.length < 4) {
    const all = new Int32Array(roiHeight);
    for (let r = 0; r < roiHeight; r++) {
      all[r] = r;
    }
    return all;
  }
  return Int32Array.from(active);
}

function findCoarseCandidates(
  sigPrev: Float32Array,
  sigNext: Float32Array,
  activeNextRows: Int32Array,
  roiHeight: number,
  maxDeltaY: number,
  minOverlapRows: number,
  minDeltaY = 0,
): {
  readonly candidates: number[];
  readonly searchRadius: number;
  readonly bestScore: number;
  readonly bestMad: number;
} {
  const count = maxDeltaY - minDeltaY + 1;
  if (count <= 0) {
    return { candidates: [], searchRadius: 1, bestScore: 0, bestMad: 255 };
  }

  const deltas = new Int32Array(count);
  const mads = new Float32Array(count);
  const scores = new Float32Array(count);

  let activeEnd = activeNextRows.length;
  let bestScore = 0;
  let bestMad = 255;
  for (let idx = 0; idx < count; idx++) {
    const d = minDeltaY + idx;
    const overlap = roiHeight - d;
    while (activeEnd > 0 && (activeNextRows[activeEnd - 1] ?? 0) >= overlap) {
      activeEnd--;
    }

    const useActive = activeEnd >= 8;
    const poolLen = useActive ? activeEnd : overlap;
    const sampleCount = poolLen <= MAX_COARSE_SAMPLE_ROWS ? poolLen : MAX_COARSE_SAMPLE_ROWS;
    const stride = sampleCount === 0 ? 0 : poolLen / sampleCount;

    let diffSum = 0;
    for (let i = 0; i < sampleCount; i++) {
      let poolIdx = i;
      if (sampleCount < poolLen) {
        const lo = Math.floor(i * stride);
        const hi = Math.max(lo + 1, Math.floor((i + 1) * stride));
        const frac = (i * GOLDEN_RATIO_CONJUGATE) % 1;
        poolIdx = Math.min(poolLen - 1, lo + Math.floor(frac * (hi - lo)));
      }
      const r = useActive ? (activeNextRows[poolIdx] ?? 0) : poolIdx;
      diffSum += signatureRowDiff(sigPrev, r + d, sigNext, r);
    }

    const mad = sampleCount === 0 ? 255 : diffSum / sampleCount;
    const sadProxy = 1 / (1 + mad / 16);
    const support = computeOverlapSupport(overlap, roiHeight, minOverlapRows);
    const rankScore = computeCandidateRankScore(sadProxy * support, overlap, roiHeight);
    deltas[idx] = d;
    mads[idx] = mad;
    scores[idx] = rankScore;
    if (rankScore > bestScore) bestScore = rankScore;
    if (mad < bestMad) bestMad = mad;
  }

  const selected: number[] = [];
  const order = Array.from({ length: count }, (_, i) => i);
  const addDistinct = (limit: number): void => {
    for (let i = 0; i < order.length && selected.length < limit; i++) {
      const d = deltas[order[i] ?? 0] ?? 0;
      let nearExisting = false;
      for (let j = 0; j < selected.length; j++) {
        if (Math.abs((selected[j] ?? 0) - d) < 2) {
          nearExisting = true;
          break;
        }
      }
      if (!nearExisting) {
        selected.push(d);
      }
    }
  };

  order.sort((a, b) => (scores[b] ?? 0) - (scores[a] ?? 0));
  addDistinct(COARSE_TOP_CANDIDATES);

  order.sort((a, b) => (mads[a] ?? 255) - (mads[b] ?? 255));
  addDistinct(selected.length + COARSE_RAW_TOP_CANDIDATES);

  return { candidates: selected, searchRadius: 1, bestScore, bestMad };
}

function signatureRowDiff(
  sigPrev: Float32Array,
  prevRow: number,
  sigNext: Float32Array,
  nextRow: number,
): number {
  const prevBase = prevRow * SIG_STRIDE;
  const nextBase = nextRow * SIG_STRIDE;
  let diffSum = 0;
  for (let bin = 0; bin < SIG_BINS; bin++) {
    const p = prevBase + bin * SIG_CHANNELS;
    const q = nextBase + bin * SIG_CHANNELS;
    const rgbDiff =
      (Math.abs((sigPrev[p] ?? 0) - (sigNext[q] ?? 0)) +
        Math.abs((sigPrev[p + 1] ?? 0) - (sigNext[q + 1] ?? 0)) +
        Math.abs((sigPrev[p + 2] ?? 0) - (sigNext[q + 2] ?? 0))) /
      3;
    const alphaDiff = Math.abs((sigPrev[p + 3] ?? 0) - (sigNext[q + 3] ?? 0));
    diffSum += alphaDiff > rgbDiff ? alphaDiff : rgbDiff;
  }
  return diffSum / SIG_BINS;
}

function scorePixelSpan(
  prev: RgbaFrame,
  next: RgbaFrame,
  roiTop: number,
  spanStartRow: number,
  spanRows: number,
  deltaY: number,
  sampleCols: readonly number[],
  activePrevRows: Int32Array,
  activeNextRows: Int32Array,
  sigMad: number,
  deltaX = 0,
): number {
  const sampleRows = buildFeatureAwareSampleRows(
    spanStartRow,
    spanStartRow + spanRows,
    MAX_FINE_SAMPLE_ROWS,
    activeNextRows,
    activePrevRows,
    deltaY,
  );
  const colCount = sampleCols.length;
  if (sampleRows.length === 0 || colCount === 0) return 0;

  const width = prev.width;
  const prevData = prev.data;
  const nextData = next.data;

  let sumAbsDiff = 0;
  let sumP0 = 0;
  let sumP1 = 0;
  let sumP2 = 0;
  let sumP3 = 0;
  let sumQ0 = 0;
  let sumQ1 = 0;
  let sumQ2 = 0;
  let sumQ3 = 0;
  let sumPP0 = 0;
  let sumPP1 = 0;
  let sumPP2 = 0;
  let sumPP3 = 0;
  let sumQQ0 = 0;
  let sumQQ1 = 0;
  let sumQQ2 = 0;
  let sumQQ3 = 0;
  let sumPQ0 = 0;
  let sumPQ1 = 0;
  let sumPQ2 = 0;
  let sumPQ3 = 0;
  let pixelCount = 0;

  for (let i = 0; i < sampleRows.length; i++) {
    const r = sampleRows[i] ?? 0;
    const prevRowBase = (roiTop + r + deltaY) * width;
    const nextRowBase = (roiTop + r) * width;
    for (let c = 0; c < colCount; c++) {
      const x = sampleCols[c] ?? 0;
      const nextX = x - deltaX;
      if (x < 0 || x >= width || nextX < 0 || nextX >= width) {
        continue;
      }
      const pIdx = (prevRowBase + x) * 4;
      const qIdx = (nextRowBase + nextX) * 4;
      const p0 = prevData[pIdx] ?? 0;
      const p1 = prevData[pIdx + 1] ?? 0;
      const p2 = prevData[pIdx + 2] ?? 0;
      const p3 = prevData[pIdx + 3] ?? 0;
      const q0 = nextData[qIdx] ?? 0;
      const q1 = nextData[qIdx + 1] ?? 0;
      const q2 = nextData[qIdx + 2] ?? 0;
      const q3 = nextData[qIdx + 3] ?? 0;

      const rgbDiff = (Math.abs(p0 - q0) + Math.abs(p1 - q1) + Math.abs(p2 - q2)) / 3;
      const alphaDiff = Math.abs(p3 - q3);
      sumAbsDiff += alphaDiff > rgbDiff ? alphaDiff : rgbDiff;

      sumP0 += p0;
      sumP1 += p1;
      sumP2 += p2;
      sumP3 += p3;
      sumQ0 += q0;
      sumQ1 += q1;
      sumQ2 += q2;
      sumQ3 += q3;
      sumPP0 += p0 * p0;
      sumPP1 += p1 * p1;
      sumPP2 += p2 * p2;
      sumPP3 += p3 * p3;
      sumQQ0 += q0 * q0;
      sumQQ1 += q1 * q1;
      sumQQ2 += q2 * q2;
      sumQQ3 += q3 * q3;
      sumPQ0 += p0 * q0;
      sumPQ1 += p1 * q1;
      sumPQ2 += p2 * q2;
      sumPQ3 += p3 * q3;
      pixelCount++;
    }
  }

  if (pixelCount === 0) return 0;

  const mad = Math.max(sumAbsDiff / pixelCount, sigMad);
  const varP =
    Math.max(0, sumPP0 - (sumP0 * sumP0) / pixelCount) +
    Math.max(0, sumPP1 - (sumP1 * sumP1) / pixelCount) +
    Math.max(0, sumPP2 - (sumP2 * sumP2) / pixelCount) +
    Math.max(0, sumPP3 - (sumP3 * sumP3) / pixelCount);
  const varQ =
    Math.max(0, sumQQ0 - (sumQ0 * sumQ0) / pixelCount) +
    Math.max(0, sumQQ1 - (sumQ1 * sumQ1) / pixelCount) +
    Math.max(0, sumQQ2 - (sumQ2 * sumQ2) / pixelCount) +
    Math.max(0, sumQQ3 - (sumQ3 * sumQ3) / pixelCount);
  const covPQ =
    sumPQ0 -
    (sumP0 * sumQ0) / pixelCount +
    (sumPQ1 - (sumP1 * sumQ1) / pixelCount) +
    (sumPQ2 - (sumP2 * sumQ2) / pixelCount) +
    (sumPQ3 - (sumP3 * sumQ3) / pixelCount);
  const denom = Math.sqrt(varP * varQ);
  const zncc = denom > 1e-6 ? clamp(covPQ / denom, 0, 1) : 0;
  const sadScore = Math.max(0, 1 - mad / SAD_NORMALIZATION_RANGE);
  return sadScore * zncc;
}

function evaluateCandidateFine(
  prev: RgbaFrame,
  next: RgbaFrame,
  roiTop: number,
  roiHeight: number,
  sampleCols: readonly number[],
  sigPrev: Float32Array,
  sigNext: Float32Array,
  activePrevRows: Int32Array,
  activeNextRows: Int32Array,
  deltaY: number,
  minOverlapRows: number,
  deltaX = 0,
): CandidateEvaluation {
  const overlap = roiHeight - deltaY;
  const prevVertStd = computeSignatureVerticalStdDev(sigPrev, deltaY, overlap, activePrevRows);
  const nextVertStd = computeSignatureVerticalStdDev(sigNext, 0, overlap, activeNextRows);
  if (Math.min(prevVertStd, nextVertStd) < MIN_VERTICAL_STDDEV) {
    return { deltaY, confidence: 0, rankScore: 0, hasVerticalTexture: false };
  }

  // Scan every row at 1px signature resolution for full-overlap MAD and longest contiguous matching interior span
  let totalSigDiff = 0;
  let bestRunStart = 0;
  let bestRunLen = 0;
  let bestRunSigDiff = 0;
  let runStart = -1;
  let runSigDiff = 0;
  for (let r = 0; r <= overlap; r++) {
    const rowDiff = r < overlap ? signatureRowDiff(sigPrev, r + deltaY, sigNext, r) : Infinity;
    if (r < overlap) {
      totalSigDiff += rowDiff;
    }
    if (rowDiff <= INLIER_SIG_ROW_DIFF_THRESHOLD) {
      if (runStart < 0) {
        runStart = r;
        runSigDiff = 0;
      }
      runSigDiff += rowDiff;
    } else if (runStart >= 0) {
      const len = r - runStart;
      if (len > bestRunLen) {
        bestRunLen = len;
        bestRunStart = runStart;
        bestRunSigDiff = runSigDiff;
      }
      runStart = -1;
    }
  }

  const fullSigMad = overlap > 0 ? totalSigDiff / overlap : 255;

  // Multiplying normalized SAD by per-channel ZNCC and overlap support rejects sparse dark-mode mismatches and tiny coincidental bars
  let confidence =
    scorePixelSpan(
      prev,
      next,
      roiTop,
      0,
      overlap,
      deltaY,
      sampleCols,
      activePrevRows,
      activeNextRows,
      fullSigMad,
      deltaX,
    ) * computeOverlapSupport(overlap, roiHeight, minOverlapRows);
  let effectiveOverlap = overlap;

  const runRatio = bestRunLen / overlap;
  if (
    bestRunLen < overlap &&
    bestRunLen >= minOverlapRows &&
    runRatio >= MIN_CONTIGUOUS_INLIER_RATIO
  ) {
    const runPrevStd = computeSignatureVerticalStdDev(
      sigPrev,
      deltaY + bestRunStart,
      bestRunLen,
      activePrevRows,
    );
    const runNextStd = computeSignatureVerticalStdDev(
      sigNext,
      bestRunStart,
      bestRunLen,
      activeNextRows,
    );
    if (Math.min(runPrevStd, runNextStd) >= MIN_VERTICAL_STDDEV) {
      const runSigMad = bestRunSigDiff / bestRunLen;
      const runConfidence =
        scorePixelSpan(
          prev,
          next,
          roiTop,
          bestRunStart,
          bestRunLen,
          deltaY,
          sampleCols,
          activePrevRows,
          activeNextRows,
          runSigMad,
          deltaX,
        ) *
        (0.75 + 0.25 * runRatio) *
        computeOverlapSupport(bestRunLen, roiHeight, minOverlapRows);
      if (runConfidence > confidence) {
        confidence = runConfidence;
        effectiveOverlap = bestRunLen;
      }
    }
  }

  return {
    deltaY,
    confidence,
    rankScore: computeCandidateRankScore(confidence, effectiveOverlap, roiHeight),
    hasVerticalTexture: true,
  };
}

function expandCandidateDeltas(
  candidates: readonly number[],
  searchRadius: number,
  minDeltaY: number,
  maxDeltaY: number,
  smallProbeLimit: number,
): Set<number> {
  const fineDeltaSet = new Set<number>();
  for (let d = minDeltaY; d <= smallProbeLimit; d++) {
    fineDeltaSet.add(d);
  }
  for (let i = 0; i < candidates.length; i++) {
    const center = candidates[i] ?? minDeltaY;
    const lo = Math.max(minDeltaY, center - searchRadius);
    const hi = Math.min(maxDeltaY, center + searchRadius);
    for (let d = lo; d <= hi; d++) {
      fineDeltaSet.add(d);
    }
  }
  return fineDeltaSet;
}

function computeShiftedHorizontalRanges(
  activeXRange: HorizontalRange,
  frameWidth: number,
  deltaX: number,
): { readonly prevRange: HorizontalRange; readonly nextRange: HorizontalRange } | null {
  if (deltaX === 0) {
    return { prevRange: activeXRange, nextRange: activeXRange };
  }
  const prevStart = Math.max(0, activeXRange.start, deltaX, activeXRange.start + deltaX);
  const prevEnd = Math.min(
    frameWidth,
    activeXRange.end,
    frameWidth + deltaX,
    activeXRange.end + deltaX,
  );
  const overlapWidth = prevEnd - prevStart;
  const activeWidth = activeXRange.end - activeXRange.start;
  const minRequiredWidth = Math.max(MIN_SHIFTED_MATCH_WIDTH_PX, Math.floor(activeWidth * 0.5));
  if (overlapWidth < minRequiredWidth) {
    return null;
  }
  return {
    prevRange: { start: prevStart, end: prevEnd },
    nextRange: { start: prevStart - deltaX, end: prevEnd - deltaX },
  };
}

function evaluateAlignmentAtDeltaX(
  prev: RgbaFrame,
  next: RgbaFrame,
  roiTop: number,
  roiHeight: number,
  maxDeltaY: number,
  prevRange: HorizontalRange,
  nextRange: HorizontalRange,
  stickyTopRows: number,
  stickyBottomRows: number,
  activeXRange: HorizontalRange,
  resolved: ResolvedScrollStitchOptions,
  deltaX: number,
): ScrollAlignmentResult {
  const sigPrev = computeRowSignatures(prev, roiTop, roiHeight, prevRange);
  const sigNext = computeRowSignatures(next, roiTop, roiHeight, nextRange);
  const activePrevRows = selectInformativeRows(sigPrev, roiHeight);
  const activeNextRows = selectInformativeRows(sigNext, roiHeight);
  const { candidates, searchRadius } = findCoarseCandidates(
    sigPrev,
    sigNext,
    activeNextRows,
    roiHeight,
    maxDeltaY,
    resolved.minOverlapRows,
  );

  const smallProbeLimit = Math.min(maxDeltaY, Math.max(12, resolved.minScrollDeltaPx * 2));
  const fineDeltaSet = expandCandidateDeltas(
    candidates,
    searchRadius,
    0,
    maxDeltaY,
    smallProbeLimit,
  );

  const sampleCols = buildSampleIndices(prevRange.start, prevRange.end, MAX_FINE_SAMPLE_COLS);

  let bestStatic: CandidateEvaluation | null = null;
  let bestMoving: CandidateEvaluation | null = null;
  let anyVerticalTexture = false;

  for (const deltaY of fineDeltaSet) {
    const evaluated = evaluateCandidateFine(
      prev,
      next,
      roiTop,
      roiHeight,
      sampleCols,
      sigPrev,
      sigNext,
      activePrevRows,
      activeNextRows,
      deltaY,
      resolved.minOverlapRows,
      deltaX,
    );
    if (evaluated.hasVerticalTexture) {
      anyVerticalTexture = true;
    }
    if (deltaY < resolved.minScrollDeltaPx) {
      if (bestStatic === null || evaluated.rankScore > bestStatic.rankScore) {
        bestStatic = evaluated;
      }
    } else if (bestMoving === null || evaluated.rankScore > bestMoving.rankScore) {
      bestMoving = evaluated;
    }
  }

  const staticConf = bestStatic?.confidence ?? 0;
  const movingConf = bestMoving?.confidence ?? 0;

  if (
    bestStatic !== null &&
    staticConf >= resolved.minConfidence &&
    bestStatic.rankScore >= (bestMoving?.rankScore ?? 0)
  ) {
    return {
      status: "duplicate-no-movement",
      deltaY: bestStatic.deltaY,
      deltaX,
      confidence: staticConf,
      overlapRows: roiHeight - bestStatic.deltaY,
      stickyTopRows,
      stickyBottomRows,
      activeXRange,
    };
  }

  if (bestMoving !== null && movingConf >= resolved.minConfidence) {
    const reverseCoarse = findCoarseCandidates(
      sigNext,
      sigPrev,
      activePrevRows,
      roiHeight,
      maxDeltaY,
      resolved.minOverlapRows,
      resolved.minScrollDeltaPx,
    );
    const reverseFineDeltaSet = expandCandidateDeltas(
      reverseCoarse.candidates,
      reverseCoarse.searchRadius,
      resolved.minScrollDeltaPx,
      maxDeltaY,
      smallProbeLimit,
    );
    const reverseSampleCols =
      deltaX === 0
        ? sampleCols
        : buildSampleIndices(nextRange.start, nextRange.end, MAX_FINE_SAMPLE_COLS);

    let bestReverse: CandidateEvaluation | null = null;
    for (const revDeltaY of reverseFineDeltaSet) {
      const evaluated = evaluateCandidateFine(
        next,
        prev,
        roiTop,
        roiHeight,
        reverseSampleCols,
        sigNext,
        sigPrev,
        activeNextRows,
        activePrevRows,
        revDeltaY,
        resolved.minOverlapRows,
        -deltaX,
      );
      if (bestReverse === null || evaluated.rankScore > bestReverse.rankScore) {
        bestReverse = evaluated;
      }
    }

    if (
      bestReverse !== null &&
      bestReverse.confidence >= resolved.minConfidence &&
      bestReverse.rankScore >= bestMoving.rankScore - REVERSE_AMBIGUITY_MARGIN
    ) {
      return {
        status: "low-confidence-mismatch",
        deltaY: 0,
        deltaX: 0,
        confidence: movingConf,
        overlapRows: 0,
        stickyTopRows,
        stickyBottomRows,
        activeXRange,
        reason: `Reverse or ambiguous scroll detected (best reverse deltaY=-${bestReverse.deltaY} conf=${bestReverse.confidence.toFixed(3)} vs forward deltaY=${bestMoving.deltaY} conf=${movingConf.toFixed(3)}).`,
      };
    }

    return {
      status: "matched",
      deltaY: bestMoving.deltaY,
      deltaX,
      confidence: movingConf,
      overlapRows: roiHeight - bestMoving.deltaY,
      stickyTopRows,
      stickyBottomRows,
      activeXRange,
    };
  }

  const bestOverall = Math.max(staticConf, movingConf);
  return {
    status: "low-confidence-mismatch",
    deltaY: 0,
    deltaX: 0,
    confidence: bestOverall,
    overlapRows: 0,
    stickyTopRows,
    stickyBottomRows,
    activeXRange,
    reason: anyVerticalTexture
      ? `Alignment confidence (${bestOverall.toFixed(3)}) is below minConfidence (${resolved.minConfidence.toFixed(3)}).`
      : "Insufficient vertical texture in overlap region to determine scroll displacement.",
  };
}

export function alignScrollFrames(
  prev: RgbaFrame,
  next: RgbaFrame,
  options?: ScrollStitchOptions,
): ScrollAlignmentResult {
  return alignScrollFramesInternal(prev, next, options, null);
}

function alignScrollFramesInternal(
  prev: RgbaFrame,
  next: RgbaFrame,
  options: ScrollStitchOptions | undefined,
  prevObservedXRange: HorizontalRange | null,
): ScrollAlignmentResult {
  const prevErr = validateRgbaFrame(prev);
  if (prevErr !== null) {
    return {
      status: "invalid-frame",
      deltaY: 0,
      deltaX: 0,
      confidence: 0,
      overlapRows: 0,
      stickyTopRows: 0,
      stickyBottomRows: 0,
      activeXRange: { start: 0, end: 0 },
      reason: `Invalid previous frame: ${prevErr}`,
    };
  }

  const nextErr = validateRgbaFrame(next);
  if (nextErr !== null) {
    return {
      status: "invalid-frame",
      deltaY: 0,
      deltaX: 0,
      confidence: 0,
      overlapRows: 0,
      stickyTopRows: 0,
      stickyBottomRows: 0,
      activeXRange: { start: 0, end: prev.width },
      reason: `Invalid next frame: ${nextErr}`,
    };
  }

  if (prev.width !== next.width || prev.height !== next.height) {
    return {
      status: "dimension-mismatch",
      deltaY: 0,
      deltaX: 0,
      confidence: 0,
      overlapRows: 0,
      stickyTopRows: 0,
      stickyBottomRows: 0,
      activeXRange: { start: 0, end: prev.width },
      reason: `Frame dimensions changed from ${prev.width}x${prev.height} to ${next.width}x${next.height}.`,
    };
  }

  const resolved = resolveOptions(options);
  const rawBand = detectActiveHorizontalBand(prev, next);
  const clampedActiveXRange: HorizontalRange =
    prevObservedXRange !== null &&
    Math.min(rawBand.activeXRange.end, prevObservedXRange.end) -
      Math.max(rawBand.activeXRange.start, prevObservedXRange.start) >=
      MIN_SHIFTED_MATCH_WIDTH_PX
      ? {
          start: Math.max(rawBand.activeXRange.start, prevObservedXRange.start),
          end: Math.min(rawBand.activeXRange.end, prevObservedXRange.end),
        }
      : prevObservedXRange !== null &&
          prevObservedXRange.end - prevObservedXRange.start >= MIN_SHIFTED_MATCH_WIDTH_PX
        ? prevObservedXRange
        : rawBand.activeXRange;
  const band: ActiveBandScan = {
    isStatic: rawBand.isStatic,
    globalMad: rawBand.globalMad,
    activeXRange: clampedActiveXRange,
  };
  if (band.isStatic) {
    return {
      status: "duplicate-no-movement",
      deltaY: 0,
      deltaX: 0,
      confidence: clamp(1 - band.globalMad / 255, 0, 1),
      overlapRows: prev.height,
      stickyTopRows: 0,
      stickyBottomRows: 0,
      activeXRange: band.activeXRange,
    };
  }

  const { stickyTopRows, stickyBottomRows } = detectStickyEdges(
    prev,
    next,
    band.activeXRange,
    resolved,
  );
  const roiTop = stickyTopRows;
  const roiHeight = prev.height - stickyTopRows - stickyBottomRows;
  const maxDeltaY = roiHeight - resolved.minOverlapRows;

  if (maxDeltaY < resolved.minScrollDeltaPx) {
    return {
      status: "low-confidence-mismatch",
      deltaY: 0,
      deltaX: 0,
      confidence: 0,
      overlapRows: Math.max(0, roiHeight),
      stickyTopRows,
      stickyBottomRows,
      activeXRange: band.activeXRange,
      reason: `Scrollable height (${roiHeight}px) is too small for minOverlapRows (${resolved.minOverlapRows}) and minScrollDeltaPx (${resolved.minScrollDeltaPx}).`,
    };
  }

  // Zero-overhead 1D fast path: vertical-only scrolls skip horizontal search completely.
  const zeroDxResult = evaluateAlignmentAtDeltaX(
    prev,
    next,
    roiTop,
    roiHeight,
    maxDeltaY,
    band.activeXRange,
    band.activeXRange,
    stickyTopRows,
    stickyBottomRows,
    band.activeXRange,
    resolved,
    0,
  );
  if (zeroDxResult.status === "duplicate-no-movement") {
    return zeroDxResult;
  }
  const fastPathThreshold = Math.max(resolved.minConfidence, FAST_PATH_1D_CONFIDENCE);
  if (zeroDxResult.status === "matched" && zeroDxResult.confidence >= fastPathThreshold) {
    return zeroDxResult;
  }

  const maxDx = Math.min(resolved.maxHorizontalDriftPx, Math.floor(prev.width * 0.25) - 1);
  if (maxDx < 1) {
    return zeroDxResult;
  }

  // Bounded coarse-to-fine 2D horizontal-drift search: coarse step 4px, then ±3px refinement.
  const coarseDxs: number[] = [];
  for (let d = HORIZONTAL_COARSE_STEP_PX; d <= maxDx; d += HORIZONTAL_COARSE_STEP_PX) {
    coarseDxs.push(d, -d);
  }
  if (maxDx % HORIZONTAL_COARSE_STEP_PX !== 0 && maxDx >= 2) {
    coarseDxs.push(maxDx, -maxDx);
  }

  const coarseHits: {
    readonly dx: number;
    readonly bestScore: number;
    readonly bestMad: number;
  }[] = [];
  for (let i = 0; i < coarseDxs.length; i++) {
    const dx = coarseDxs[i] ?? 0;
    const ranges = computeShiftedHorizontalRanges(band.activeXRange, prev.width, dx);
    if (!ranges) continue;
    const sigPrev = computeRowSignatures(prev, roiTop, roiHeight, ranges.prevRange);
    const sigNext = computeRowSignatures(next, roiTop, roiHeight, ranges.nextRange);
    const activeNextRows = selectInformativeRows(sigNext, roiHeight);
    const screened = findCoarseCandidates(
      sigPrev,
      sigNext,
      activeNextRows,
      roiHeight,
      maxDeltaY,
      resolved.minOverlapRows,
    );
    coarseHits.push({ dx, bestScore: screened.bestScore, bestMad: screened.bestMad });
  }

  const fineDxSet = new Set<number>();
  const nearZeroRadius = Math.min(3, maxDx);
  for (let d = 1; d <= nearZeroRadius; d++) {
    fineDxSet.add(d);
    fineDxSet.add(-d);
  }

  const addRefinementAround = (centerDx: number): void => {
    const lo = Math.max(-maxDx, centerDx - 3);
    const hi = Math.min(maxDx, centerDx + 3);
    for (let d = lo; d <= hi; d++) {
      if (d !== 0) {
        fineDxSet.add(d);
      }
    }
  };

  if (coarseHits.length > 0) {
    const byScore = coarseHits.toSorted((a, b) => b.bestScore - a.bestScore);
    for (let i = 0; i < Math.min(HORIZONTAL_COARSE_TOP_K, byScore.length); i++) {
      const hit = byScore[i];
      if (hit) addRefinementAround(hit.dx);
    }
    const byMad = coarseHits.toSorted((a, b) => a.bestMad - b.bestMad);
    if (byMad[0]) {
      addRefinementAround(byMad[0].dx);
    }
  }

  const fineDxs = Array.from(fineDxSet).toSorted((a, b) => {
    const absDiff = Math.abs(a) - Math.abs(b);
    return absDiff !== 0 ? absDiff : a - b;
  });

  let best2dMatched: ScrollAlignmentResult | null = null;
  let best2dStatic: ScrollAlignmentResult | null = null;

  for (let i = 0; i < fineDxs.length; i++) {
    const dx = fineDxs[i] ?? 0;
    const ranges = computeShiftedHorizontalRanges(band.activeXRange, prev.width, dx);
    if (!ranges) continue;
    const candidate = evaluateAlignmentAtDeltaX(
      prev,
      next,
      roiTop,
      roiHeight,
      maxDeltaY,
      ranges.prevRange,
      ranges.nextRange,
      stickyTopRows,
      stickyBottomRows,
      band.activeXRange,
      resolved,
      dx,
    );
    if (candidate.status === "matched") {
      if (
        best2dMatched === null ||
        candidate.confidence > best2dMatched.confidence + 1e-4 ||
        (Math.abs(candidate.confidence - best2dMatched.confidence) <= 1e-4 &&
          Math.abs(candidate.deltaX ?? 0) < Math.abs(best2dMatched.deltaX ?? 0))
      ) {
        best2dMatched = candidate;
      }
    } else if (candidate.status === "duplicate-no-movement") {
      if (best2dStatic === null || candidate.confidence > best2dStatic.confidence) {
        best2dStatic = candidate;
      }
    }
  }

  // Anti-jitter hysteresis: only prefer non-zero dx over matched dx=0 if confidence improves by >= 0.03.
  if (best2dMatched !== null) {
    if (
      zeroDxResult.status !== "matched" ||
      best2dMatched.confidence >= zeroDxResult.confidence + HORIZONTAL_DRIFT_HYSTERESIS
    ) {
      return best2dMatched;
    }
  }

  if (zeroDxResult.status === "matched") {
    return zeroDxResult;
  }

  if (best2dStatic !== null && best2dStatic.confidence >= resolved.minConfidence) {
    return best2dStatic;
  }

  return zeroDxResult;
}

function copyFrameRows(frame: RgbaFrame, startRow: number, endRow: number): Uint8Array {
  const clampedStart = clamp(startRow, 0, frame.height);
  const clampedEnd = clamp(endRow, clampedStart, frame.height);
  const rowBytes = frame.width * 4;
  return new Uint8Array(frame.data.subarray(clampedStart * rowBytes, clampedEnd * rowBytes));
}

function blitAlignedRows(
  src: Uint8Array,
  srcWidth: number,
  srcStartRow: number,
  rowCount: number,
  srcOffsetX: number,
  dst: Uint8ClampedArray,
  dstWidth: number,
  dstStartRow: number,
  originBaseX: number,
): void {
  if (rowCount <= 0) return;
  const relX = srcOffsetX - originBaseX;
  const dstStart = Math.max(0, relX);
  const dstEnd = Math.min(dstWidth, relX + srcWidth);
  const copyCols = dstEnd - dstStart;
  if (copyCols <= 0) return;

  const srcStart = dstStart - relX;
  if (srcStart === 0 && dstStart === 0 && copyCols === srcWidth && srcWidth === dstWidth) {
    const rowBytes = srcWidth * 4;
    dst.set(
      src.subarray(srcStartRow * rowBytes, (srcStartRow + rowCount) * rowBytes),
      dstStartRow * rowBytes,
    );
    return;
  }

  const srcRowBytes = srcWidth * 4;
  const dstRowBytes = dstWidth * 4;
  const copyBytes = copyCols * 4;
  const srcByteOffset = srcStart * 4;
  const dstByteOffset = dstStart * 4;
  for (let r = 0; r < rowCount; r++) {
    const s = (srcStartRow + r) * srcRowBytes + srcByteOffset;
    const d = (dstStartRow + r) * dstRowBytes + dstByteOffset;
    dst.set(src.subarray(s, s + copyBytes), d);
  }
}

function featherAlignedRow(
  src: Uint8Array,
  srcWidth: number,
  srcRow: number,
  srcOffsetX: number,
  dst: Uint8ClampedArray,
  dstWidth: number,
  dstRow: number,
  originBaseX: number,
  weightNext: number,
): void {
  const relX = srcOffsetX - originBaseX;
  const dstStart = Math.max(0, relX);
  const dstEnd = Math.min(dstWidth, relX + srcWidth);
  const copyCols = dstEnd - dstStart;
  if (copyCols <= 0) return;

  const srcStart = dstStart - relX;
  const weightPrev = 1 - weightNext;
  const srcRowBase = srcRow * srcWidth * 4;
  const dstRowBase = dstRow * dstWidth * 4;

  for (let c = 0; c < copyCols; c++) {
    const s = srcRowBase + (srcStart + c) * 4;
    const d = dstRowBase + (dstStart + c) * 4;
    const prevAlpha = dst[d + 3] ?? 0;
    if (prevAlpha === 0) {
      dst[d] = src[s] ?? 0;
      dst[d + 1] = src[s + 1] ?? 0;
      dst[d + 2] = src[s + 2] ?? 0;
      dst[d + 3] = src[s + 3] ?? 0;
    } else {
      dst[d] = Math.round((dst[d] ?? 0) * weightPrev + (src[s] ?? 0) * weightNext);
      dst[d + 1] = Math.round((dst[d + 1] ?? 0) * weightPrev + (src[s + 1] ?? 0) * weightNext);
      dst[d + 2] = Math.round((dst[d + 2] ?? 0) * weightPrev + (src[s + 2] ?? 0) * weightNext);
      dst[d + 3] = Math.round(prevAlpha * weightPrev + (src[s + 3] ?? 0) * weightNext);
    }
  }
}

export class ScrollStitchSession {
  private readonly options: ResolvedScrollStitchOptions;
  private width = 0;
  private height = 0;
  private frameCount = 0;
  private baseFrame: Uint8Array | null = null;
  private latestFrame: Uint8Array | null = null;
  private previousFrame: Uint8Array | null = null;
  private baseCutBottom = 0;
  private committedCutBottom = 0;
  private bodyRows = 0;
  private stickyTopRows = 0;
  private stickyBottomRows = 0;
  private cumulativeDeltaX = 0;
  private latestValidXRange: HorizontalRange | null = null;
  private activeXRange: HorizontalRange = { start: 0, end: 0 };
  private footerTail: Uint8Array = new Uint8Array(0);
  private readonly strips: StitchStrip[] = [];

  constructor(options?: ScrollStitchOptions) {
    this.options = resolveOptions(options);
  }

  private getCurrentTotalHeight(): number {
    if (this.frameCount === 0) return 0;
    const footerRows = this.width === 0 ? 0 : this.footerTail.byteLength / (this.width * 4);
    return this.bodyRows + footerRows;
  }

  appendFrame(frame: RgbaFrame): ScrollStitchAppendResult {
    const validationErr = validateRgbaFrame(frame);
    if (validationErr !== null) {
      return {
        status: "invalid-frame",
        deltaY: 0,
        confidence: 0,
        stickyTopRows: this.stickyTopRows,
        stickyBottomRows: this.stickyBottomRows,
        activeXRange: this.activeXRange,
        totalHeight: this.getCurrentTotalHeight(),
        frameCount: this.frameCount,
        reason: validationErr,
      };
    }

    if (this.frameCount === 0) {
      if (frame.height > this.options.maxOutputHeightPx) {
        return {
          status: "height-limit-reached",
          deltaY: 0,
          confidence: 0,
          stickyTopRows: 0,
          stickyBottomRows: 0,
          activeXRange: { start: 0, end: frame.width },
          totalHeight: 0,
          frameCount: 0,
          reason: `Initial frame height (${frame.height}px) exceeds maxOutputHeightPx (${this.options.maxOutputHeightPx}px).`,
        };
      }

      const copy = new Uint8Array(frame.data);
      this.width = frame.width;
      this.height = frame.height;
      this.frameCount = 1;
      this.baseFrame = copy;
      this.latestFrame = copy;
      this.previousFrame = null;
      this.baseCutBottom = frame.height;
      this.committedCutBottom = frame.height;
      this.bodyRows = frame.height;
      this.stickyTopRows = 0;
      this.stickyBottomRows = 0;
      this.cumulativeDeltaX = 0;
      this.latestValidXRange = null;
      this.activeXRange = { start: 0, end: frame.width };
      this.footerTail = new Uint8Array(0);

      return {
        status: "initialized",
        deltaY: 0,
        deltaX: 0,
        confidence: 1,
        stickyTopRows: 0,
        stickyBottomRows: 0,
        activeXRange: this.activeXRange,
        totalHeight: frame.height,
        frameCount: 1,
      };
    }

    if (frame.width !== this.width || frame.height !== this.height) {
      return {
        status: "dimension-mismatch",
        deltaY: 0,
        confidence: 0,
        stickyTopRows: this.stickyTopRows,
        stickyBottomRows: this.stickyBottomRows,
        activeXRange: this.activeXRange,
        totalHeight: this.getCurrentTotalHeight(),
        frameCount: this.frameCount,
        reason: `Expected ${this.width}x${this.height} frame, received ${frame.width}x${frame.height}.`,
      };
    }

    if (this.frameCount >= this.options.maxFrames) {
      return {
        status: "height-limit-reached",
        deltaY: 0,
        confidence: 0,
        stickyTopRows: this.stickyTopRows,
        stickyBottomRows: this.stickyBottomRows,
        activeXRange: this.activeXRange,
        totalHeight: this.getCurrentTotalHeight(),
        frameCount: this.frameCount,
        reason: `Reached maxFrames limit (${this.options.maxFrames}).`,
      };
    }

    const latestBuffer = this.latestFrame;
    if (latestBuffer === null) {
      throw new Error("ScrollStitchSession internal invariant violated: missing latestFrame.");
    }

    const prevFrame: RgbaFrame = {
      width: this.width,
      height: this.height,
      data: latestBuffer,
    };
    const alignment = alignScrollFramesInternal(
      prevFrame,
      frame,
      this.options,
      this.latestValidXRange,
    );

    const stepDeltaX = alignment.deltaX ?? 0;

    if (alignment.status !== "matched") {
      return {
        status: alignment.status,
        deltaY: alignment.deltaY,
        deltaX: stepDeltaX,
        confidence: alignment.confidence,
        stickyTopRows: this.stickyTopRows,
        stickyBottomRows: this.stickyBottomRows,
        activeXRange: alignment.activeXRange,
        totalHeight: this.getCurrentTotalHeight(),
        frameCount: this.frameCount,
        reason: alignment.reason,
      };
    }

    const projectedHeight = this.getCurrentTotalHeight() + alignment.deltaY;
    if (projectedHeight > this.options.maxOutputHeightPx) {
      return {
        status: "height-limit-reached",
        deltaY: alignment.deltaY,
        deltaX: stepDeltaX,
        confidence: alignment.confidence,
        stickyTopRows: this.stickyTopRows,
        stickyBottomRows: this.stickyBottomRows,
        activeXRange: alignment.activeXRange,
        totalHeight: this.getCurrentTotalHeight(),
        frameCount: this.frameCount,
        reason: `Projected output height (${projectedHeight}px) exceeds maxOutputHeightPx (${this.options.maxOutputHeightPx}px).`,
      };
    }

    const prevBaseCutBottom = this.baseCutBottom;
    const prevCutBottom = this.committedCutBottom;
    const prevStickyTop = this.stickyTopRows;
    const prevStickyBottom = this.stickyBottomRows;
    const prevCumulativeDeltaX = this.cumulativeDeltaX;
    const prevActiveXRange = this.activeXRange;
    const prevFooterTail = this.footerTail;

    let nextStickyTop = alignment.stickyTopRows;
    let nextStickyBottom = alignment.stickyBottomRows;
    let effectivePrevCutBottom = this.height - nextStickyBottom;
    let guardStickyTop = nextStickyTop;

    if (this.strips.length > 0) {
      const stickySampleCols = buildCenteredSampleIndices(
        alignment.activeXRange.start,
        alignment.activeXRange.end,
        MAX_STICKY_SCAN_COLS,
      );
      const shiftedForSticky = computeShiftedHorizontalRanges(
        alignment.activeXRange,
        this.width,
        stepDeltaX,
      );
      const scrolledSampleCols =
        stepDeltaX === 0 || !shiftedForSticky
          ? stickySampleCols
          : buildCenteredSampleIndices(
              shiftedForSticky.prevRange.start,
              shiftedForSticky.prevRange.end,
              MAX_STICKY_SCAN_COLS,
            );

      if (alignment.stickyTopRows === this.stickyTopRows) {
        nextStickyTop = this.stickyTopRows;
      } else if (alignment.stickyTopRows > this.stickyTopRows) {
        nextStickyTop = this.stickyTopRows === 0 ? alignment.stickyTopRows : this.stickyTopRows;
      } else {
        let allScrolled = true;
        for (let y = this.stickyTopRows - 1; y >= alignment.stickyTopRows; y--) {
          const srcY = y + alignment.deltaY;
          if (
            srcY >= prevCutBottom ||
            !isRowScrolledMatch(prevFrame, srcY, frame, y, scrolledSampleCols, stepDeltaX)
          ) {
            allScrolled = false;
            break;
          }
        }
        if (allScrolled) {
          nextStickyTop = alignment.stickyTopRows;
        } else {
          let verifiedTop = this.stickyTopRows;
          for (let y = this.stickyTopRows - 1; y >= alignment.stickyTopRows; y--) {
            const srcY = y + alignment.deltaY;
            if (srcY >= prevCutBottom) break;
            if (isRowStationary(prevFrame, frame, y, stickySampleCols)) break;
            if (!isRowScrolledMatch(prevFrame, srcY, frame, y, scrolledSampleCols, stepDeltaX))
              break;
            verifiedTop = y;
          }
          nextStickyTop = verifiedTop;
        }
      }

      guardStickyTop = Math.max(nextStickyTop, alignment.stickyTopRows);
      effectivePrevCutBottom = prevCutBottom;
      const tentativeStripStartY = effectivePrevCutBottom - alignment.deltaY;

      if (alignment.stickyBottomRows === this.stickyBottomRows) {
        nextStickyBottom = this.stickyBottomRows;
      } else if (alignment.stickyBottomRows > this.stickyBottomRows) {
        nextStickyBottom =
          this.stickyBottomRows === 0 &&
          tentativeStripStartY < this.height - alignment.stickyBottomRows
            ? alignment.stickyBottomRows
            : this.stickyBottomRows;
      } else {
        const candidateCutBottom = this.height - alignment.stickyBottomRows;
        let allScrolled = true;
        for (let y = prevCutBottom; y < candidateCutBottom; y++) {
          const dstY = y - alignment.deltaY;
          if (
            dstY < guardStickyTop ||
            !isRowScrolledMatch(prevFrame, y, frame, dstY, scrolledSampleCols, stepDeltaX)
          ) {
            allScrolled = false;
            break;
          }
        }
        if (allScrolled) {
          nextStickyBottom = alignment.stickyBottomRows;
        } else {
          let verifiedCutBottom = prevCutBottom;
          for (let y = prevCutBottom; y < candidateCutBottom; y++) {
            const dstY = y - alignment.deltaY;
            if (dstY < guardStickyTop) break;
            if (isRowStationary(prevFrame, frame, y, stickySampleCols)) break;
            if (!isRowScrolledMatch(prevFrame, y, frame, dstY, scrolledSampleCols, stepDeltaX))
              break;
            verifiedCutBottom = y + 1;
          }
          nextStickyBottom = this.height - verifiedCutBottom;
        }
      }
    }

    const nextCutBottom = this.height - nextStickyBottom;
    const stripStartY = effectivePrevCutBottom - alignment.deltaY;
    const stripEndY = nextCutBottom;

    if (stripStartY < guardStickyTop || stripStartY >= stripEndY) {
      return {
        status: "low-confidence-mismatch",
        deltaY: 0,
        deltaX: 0,
        confidence: alignment.confidence,
        stickyTopRows: this.stickyTopRows,
        stickyBottomRows: this.stickyBottomRows,
        activeXRange: alignment.activeXRange,
        totalHeight: this.getCurrentTotalHeight(),
        frameCount: this.frameCount,
        reason: `Scroll step (${alignment.deltaY}px) exceeded recoverable content below previous sticky cut (stripStartY=${stripStartY}, stickyTop=${guardStickyTop}, stripEndY=${stripEndY}).`,
      };
    }

    if (this.strips.length === 0) {
      this.baseCutBottom = nextCutBottom;
      this.bodyRows = nextCutBottom;
    }

    const addedRows = stripEndY - stripStartY;
    const availableBodyAboveHeader = Math.max(0, this.bodyRows - guardStickyTop);
    const featherLead = Math.min(
      this.options.seamFeatherRows,
      Math.max(0, stripStartY - guardStickyTop),
      availableBodyAboveHeader,
    );

    const stripData = copyFrameRows(frame, stripStartY - featherLead, stripEndY);
    const nextFooterTail = copyFrameRows(frame, nextCutBottom, this.height);

    this.strips.push({
      data: stripData,
      rowCount: addedRows,
      featherLead,
      deltaX: stepDeltaX,
      prevCumulativeDeltaX,
      prevBaseCutBottom,
      prevCutBottom,
      prevStickyTop,
      prevStickyBottom,
      prevActiveXRange,
      prevFooterTail,
    });

    this.previousFrame = latestBuffer;
    this.latestFrame = new Uint8Array(frame.data);
    this.latestValidXRange = null;
    this.committedCutBottom = nextCutBottom;
    this.bodyRows += addedRows;
    this.stickyTopRows = nextStickyTop;
    this.stickyBottomRows = nextStickyBottom;
    this.cumulativeDeltaX = prevCumulativeDeltaX + stepDeltaX;
    this.activeXRange = alignment.activeXRange;
    this.footerTail = nextFooterTail;
    this.frameCount += 1;

    return {
      status: "appended",
      deltaY: alignment.deltaY,
      deltaX: stepDeltaX,
      confidence: alignment.confidence,
      stickyTopRows: this.stickyTopRows,
      stickyBottomRows: this.stickyBottomRows,
      activeXRange: this.activeXRange,
      totalHeight: this.getCurrentTotalHeight(),
      frameCount: this.frameCount,
    };
  }

  undoLastFrame(): boolean {
    if (this.frameCount === 0) {
      return false;
    }

    if (this.strips.length === 0) {
      this.width = 0;
      this.height = 0;
      this.frameCount = 0;
      this.baseFrame = null;
      this.latestFrame = null;
      this.previousFrame = null;
      this.baseCutBottom = 0;
      this.committedCutBottom = 0;
      this.bodyRows = 0;
      this.stickyTopRows = 0;
      this.stickyBottomRows = 0;
      this.cumulativeDeltaX = 0;
      this.latestValidXRange = null;
      this.activeXRange = { start: 0, end: 0 };
      this.footerTail = new Uint8Array(0);
      return true;
    }

    const removed = this.strips.pop();
    if (!removed) {
      return false;
    }

    this.baseCutBottom = removed.prevBaseCutBottom;
    this.committedCutBottom = removed.prevCutBottom;
    this.stickyTopRows = removed.prevStickyTop;
    this.stickyBottomRows = removed.prevStickyBottom;
    this.cumulativeDeltaX = removed.prevCumulativeDeltaX;
    this.activeXRange = removed.prevActiveXRange;
    this.footerTail = removed.prevFooterTail;
    this.frameCount -= 1;

    if (this.strips.length === 0) {
      this.bodyRows = this.baseCutBottom;
      this.latestFrame = this.baseFrame;
      this.previousFrame = null;
      this.latestValidXRange = null;
    } else {
      this.bodyRows -= removed.rowCount;
      if (this.previousFrame !== null) {
        this.latestFrame = this.previousFrame;
        this.previousFrame = null;
        this.latestValidXRange = null;
      } else {
        const reconstructed = this.reconstructLatestViewport();
        this.latestFrame = reconstructed.data;
        this.latestValidXRange = reconstructed.validXRange;
      }
    }

    return true;
  }

  private computeHorizontalLayout(mode: "viewport" | ScrollHorizontalAlignMode): {
    readonly outWidth: number;
    readonly originBaseX: number;
  } {
    if (this.width <= 0) {
      return { outWidth: 0, originBaseX: 0 };
    }
    if (mode === "viewport") {
      return { outWidth: this.width, originBaseX: this.cumulativeDeltaX };
    }

    let minOffset = 0;
    let maxOffset = 0;
    let runningOffset = 0;
    for (let i = 0; i < this.strips.length; i++) {
      const strip = this.strips[i];
      if (!strip) continue;
      runningOffset += strip.deltaX;
      if (runningOffset < minOffset) minOffset = runningOffset;
      if (runningOffset > maxOffset) maxOffset = runningOffset;
    }

    if (minOffset === 0 && maxOffset === 0) {
      return { outWidth: this.width, originBaseX: 0 };
    }

    if (mode === "pad") {
      return {
        outWidth: maxOffset - minOffset + this.width,
        originBaseX: minOffset,
      };
    }

    const commonLeft = maxOffset;
    const commonRight = minOffset + this.width;
    const commonWidth = commonRight - commonLeft;
    if (commonWidth < MIN_CROP_OVERLAP_WIDTH_PX) {
      return {
        outWidth: maxOffset - minOffset + this.width,
        originBaseX: minOffset,
      };
    }
    return {
      outWidth: commonWidth,
      originBaseX: commonLeft,
    };
  }

  private getSessionActiveXBounds(): HorizontalRange {
    let minStart = this.activeXRange.start;
    let maxEnd = this.activeXRange.end;
    for (let i = 1; i < this.strips.length; i++) {
      const range = this.strips[i]?.prevActiveXRange;
      if (!range) continue;
      if (range.start < minStart) minStart = range.start;
      if (range.end > maxEnd) maxEnd = range.end;
    }
    return {
      start: clamp(minStart, 0, this.width),
      end: clamp(maxEnd, 0, this.width),
    };
  }

  private reconstructLatestViewport(): {
    readonly data: Uint8Array;
    readonly validXRange: HorizontalRange | null;
  } {
    // Always preserve full viewport width and align to current cumulativeDeltaX so next alignScrollFrames stays exact.
    const assembled = this.buildAlignedCanvas(false);
    const rowBytes = this.width * 4;
    const viewport = new Uint8Array(this.height * rowBytes);

    if (this.stickyTopRows > 0 && this.baseFrame !== null) {
      viewport.set(this.baseFrame.subarray(0, this.stickyTopRows * rowBytes), 0);
    }

    const bodyViewportRows = this.committedCutBottom - this.stickyTopRows;
    const bodyStartRow = Math.max(0, this.bodyRows - bodyViewportRows);
    let observedLeftBase = this.cumulativeDeltaX;
    let observedRightBase = this.cumulativeDeltaX + this.width;

    if (bodyViewportRows > 0) {
      viewport.set(
        assembled.data.subarray(
          bodyStartRow * rowBytes,
          (bodyStartRow + bodyViewportRows) * rowBytes,
        ),
        this.stickyTopRows * rowBytes,
      );

      // Track the common horizontally observed column span across all strips contributing to the viewport rows.
      if (bodyStartRow < this.baseCutBottom) {
        if (0 > observedLeftBase) observedLeftBase = 0;
        if (this.width < observedRightBase) observedRightBase = this.width;
      }
      let cursorRow = this.baseCutBottom;
      let stripOffsetX = 0;
      for (let i = 0; i < this.strips.length; i++) {
        const strip = this.strips[i];
        if (!strip) continue;
        stripOffsetX += strip.deltaX;
        const stripEnd = cursorRow + strip.rowCount;
        if (stripEnd > bodyStartRow && cursorRow < this.bodyRows) {
          if (stripOffsetX > observedLeftBase) observedLeftBase = stripOffsetX;
          if (stripOffsetX + this.width < observedRightBase) {
            observedRightBase = stripOffsetX + this.width;
          }
        }
        cursorRow = stripEnd;
      }

      if (this.baseFrame !== null) {
        const activeBounds = this.getSessionActiveXBounds();
        const leftBytes = activeBounds.start * 4;
        const rightByteStart = activeBounds.end * 4;
        if (leftBytes > 0 || rightByteStart < rowBytes) {
          for (let y = this.stickyTopRows; y < this.committedCutBottom; y++) {
            const rowOffset = y * rowBytes;
            if (leftBytes > 0) {
              viewport.set(this.baseFrame.subarray(rowOffset, rowOffset + leftBytes), rowOffset);
            }
            if (rightByteStart < rowBytes) {
              viewport.set(
                this.baseFrame.subarray(rowOffset + rightByteStart, rowOffset + rowBytes),
                rowOffset + rightByteStart,
              );
            }
          }
        }
      }
    }

    if (this.footerTail.byteLength > 0) {
      viewport.set(this.footerTail, this.committedCutBottom * rowBytes);
    }

    const localValidStart = clamp(observedLeftBase - this.cumulativeDeltaX, 0, this.width);
    const localValidEnd = clamp(
      observedRightBase - this.cumulativeDeltaX,
      localValidStart,
      this.width,
    );
    const validXRange =
      localValidStart === 0 && localValidEnd === this.width
        ? null
        : localValidEnd - localValidStart >= MIN_SHIFTED_MATCH_WIDTH_PX
          ? { start: localValidStart, end: localValidEnd }
          : null;

    return { data: viewport, validXRange };
  }

  getStats(): ScrollStitchStats {
    let stripBytes = 0;
    for (let i = 0; i < this.strips.length; i++) {
      const strip = this.strips[i];
      if (!strip) continue;
      stripBytes += strip.data.byteLength + strip.prevFooterTail.byteLength;
    }

    const baseBytes = this.baseFrame?.byteLength ?? 0;
    const latestBytes =
      this.latestFrame !== null && this.latestFrame !== this.baseFrame
        ? this.latestFrame.byteLength
        : 0;
    const prevBytes =
      this.previousFrame !== null &&
      this.previousFrame !== this.baseFrame &&
      this.previousFrame !== this.latestFrame
        ? this.previousFrame.byteLength
        : 0;
    const projectedLayout = this.computeHorizontalLayout(this.options.horizontalAlignMode);

    return {
      width: projectedLayout.outWidth,
      totalHeight: this.getCurrentTotalHeight(),
      frameCount: this.frameCount,
      stripCount: this.strips.length,
      stickyTopRows: this.stickyTopRows,
      stickyBottomRows: this.stickyBottomRows,
      activeXRange: this.activeXRange,
      estimatedMemoryBytes:
        baseBytes + latestBytes + prevBytes + this.footerTail.byteLength + stripBytes,
    };
  }

  /**
   * Returns a pixel-exact bottom tail slice (up to `maxRows` rows) of the stitched canvas
   * without allocating or copying earlier strips (O(tail) memory & time).
   */
  getTailPreviewFrame(maxRows = 160): RgbaFrame | null {
    if (this.frameCount === 0 || this.baseFrame === null) {
      return null;
    }
    const safeMaxRows = Number.isFinite(maxRows) ? Math.max(1, Math.floor(maxRows)) : 160;
    const totalHeight = this.getCurrentTotalHeight();
    const targetRows = Math.min(totalHeight, safeMaxRows);
    const windowStart = totalHeight - targetRows;
    const { outWidth, originBaseX } = this.computeHorizontalLayout(
      this.options.horizontalAlignMode,
    );
    const out = new Uint8ClampedArray(targetRows * outWidth * 4);

    // 1. Copy visible tail portion of base frame
    const baseEnd = Math.min(this.baseCutBottom, totalHeight);
    if (windowStart < baseEnd) {
      blitAlignedRows(
        this.baseFrame,
        this.width,
        windowStart,
        baseEnd - windowStart,
        0,
        out,
        outWidth,
        0,
        originBaseX,
      );
    }

    // 2. Apply only strips overlapping [windowStart, totalHeight) with exact horizontal alignment & feathering
    let cursorRow = this.baseCutBottom;
    let stripOffsetX = 0;
    for (let i = 0; i < this.strips.length; i++) {
      const strip = this.strips[i];
      if (!strip) continue;
      stripOffsetX += strip.deltaX;
      const stripStart = cursorRow;
      const stripEnd = stripStart + strip.rowCount;

      if (stripEnd > windowStart) {
        if (strip.featherLead > 0) {
          const denom = strip.featherLead + 1;
          for (let r = 0; r < strip.featherLead; r++) {
            const globalRow = stripStart - strip.featherLead + r;
            if (globalRow < windowStart || globalRow >= totalHeight) continue;
            featherAlignedRow(
              strip.data,
              this.width,
              r,
              stripOffsetX,
              out,
              outWidth,
              globalRow - windowStart,
              originBaseX,
              (r + 1) / denom,
            );
          }
        }

        const payloadFrom = Math.max(windowStart, stripStart);
        const payloadTo = Math.min(totalHeight, stripEnd);
        if (payloadFrom < payloadTo) {
          blitAlignedRows(
            strip.data,
            this.width,
            strip.featherLead + (payloadFrom - stripStart),
            payloadTo - payloadFrom,
            stripOffsetX,
            out,
            outWidth,
            payloadFrom - windowStart,
            originBaseX,
          );
        }
      }

      cursorRow = stripEnd;
    }

    // 3. Copy visible tail portion of sticky footer
    if (this.footerTail.byteLength > 0) {
      const footerFrom = Math.max(windowStart, cursorRow);
      if (footerFrom < totalHeight) {
        blitAlignedRows(
          this.footerTail,
          this.width,
          footerFrom - cursorRow,
          totalHeight - footerFrom,
          0,
          out,
          outWidth,
          footerFrom - windowStart,
          originBaseX,
        );
      }
    }

    return {
      width: outWidth,
      height: targetRows,
      data: out,
    };
  }

  private buildAlignedCanvas(cropToCommonBounds: boolean): RgbaFrame {
    if (this.frameCount === 0 || this.baseFrame === null) {
      throw new Error("Cannot build scroll stitch result before any frame has been appended.");
    }

    const layoutMode = cropToCommonBounds ? this.options.horizontalAlignMode : "viewport";
    const { outWidth, originBaseX } = this.computeHorizontalLayout(layoutMode);
    const totalHeight = this.getCurrentTotalHeight();
    const out = new Uint8ClampedArray(totalHeight * outWidth * 4);

    // 1. Copy base frame header + initial scrollable body
    blitAlignedRows(
      this.baseFrame,
      this.width,
      0,
      this.baseCutBottom,
      0,
      out,
      outWidth,
      0,
      originBaseX,
    );
    let cursorRow = this.baseCutBottom;

    // 2. Stitch each incremental body strip with exact horizontal alignment and seam feathering
    let stripOffsetX = 0;
    for (let i = 0; i < this.strips.length; i++) {
      const strip = this.strips[i];
      if (!strip) continue;
      stripOffsetX += strip.deltaX;

      if (strip.featherLead > 0) {
        const denom = strip.featherLead + 1;
        for (let r = 0; r < strip.featherLead; r++) {
          featherAlignedRow(
            strip.data,
            this.width,
            r,
            stripOffsetX,
            out,
            outWidth,
            cursorRow - strip.featherLead + r,
            originBaseX,
            (r + 1) / denom,
          );
        }
      }

      blitAlignedRows(
        strip.data,
        this.width,
        strip.featherLead,
        strip.rowCount,
        stripOffsetX,
        out,
        outWidth,
        cursorRow,
        originBaseX,
      );
      cursorRow += strip.rowCount;
    }

    // 3. Append the final sticky footer once at the very bottom
    if (this.footerTail.byteLength > 0) {
      const footerRows = this.footerTail.byteLength / (this.width * 4);
      blitAlignedRows(
        this.footerTail,
        this.width,
        0,
        footerRows,
        0,
        out,
        outWidth,
        cursorRow,
        originBaseX,
      );
    }

    return {
      width: outWidth,
      height: totalHeight,
      data: out,
    };
  }

  buildResult(): RgbaFrame {
    return this.buildAlignedCanvas(true);
  }
}
