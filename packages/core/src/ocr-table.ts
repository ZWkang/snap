import type { Rect } from "./geometry";

export interface OcrTableInputLine {
  readonly text: string;
  /** Normalized 0..1 top-left coordinates within the recognized image */
  readonly box: Rect;
  readonly confidence?: number;
}

export interface OcrTableData {
  readonly rows: readonly (readonly string[])[];
  readonly rowCount: number;
  readonly columnCount: number;
  readonly confidence: number;
  readonly markdown: string;
  readonly tsv: string;
}

interface SanitizedLine {
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly right: number;
  readonly bottom: number;
  readonly centerY: number;
  readonly confidence: number;
}

interface VisualRow {
  centerY: number;
  avgHeight: number;
  readonly items: SanitizedLine[];
}

interface RowSegment {
  readonly text: string;
  readonly x: number;
  readonly right: number;
  readonly width: number;
  readonly y: number;
  readonly bottom: number;
  readonly confidenceSum: number;
  readonly confidenceCount: number;
}

interface ColumnBand {
  start: number;
  end: number;
}

interface CellAccumulator {
  readonly segments: RowSegment[];
}

const MIN_TABLE_ROWS = 2;
const MIN_TABLE_COLS = 2;
const MIN_MULTI_COL_ROW_RATIO = 0.6;
const MIN_CELL_FILL_RATIO = 0.5;
const MIN_TABLE_CONFIDENCE = 0.55;
const MAX_COLUMN_ALIGNMENT_MAD = 0.032;
const MAX_AVG_ALIGNMENT_MAD = 0.025;
const MIN_BAND_SEPARATION = 0.012;
const INTRA_CELL_MAX_GAP = 0.012;
const DIGITS_ONLY_PATTERN = /^\d+$/;

function escapeMarkdownCell(cell: string): string {
  return cell.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

function sanitizeTsvCell(cell: string): string {
  return cell.replace(/[\t\r\n]+/g, " ").trim();
}

export function formatOcrTableMarkdown(rows: readonly (readonly string[])[]): string {
  if (rows.length === 0) return "";
  const colCount = Math.max(0, ...rows.map((row) => row.length));
  if (colCount === 0) return "";
  const padRow = (row: readonly string[]): string =>
    `| ${Array.from({ length: colCount }, (_, i) => escapeMarkdownCell(row[i] ?? "")).join(" | ")} |`;
  const header = padRow(rows[0] ?? []);
  const separator = `| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`;
  const body = rows.slice(1).map(padRow);
  return [header, separator, ...body].join("\n");
}

export function formatOcrTableTsv(rows: readonly (readonly string[])[]): string {
  if (rows.length === 0) return "";
  const colCount = Math.max(0, ...rows.map((row) => row.length));
  if (colCount === 0) return "";
  return rows
    .map((row) =>
      Array.from({ length: colCount }, (_, i) => sanitizeTsvCell(row[i] ?? "")).join("\t"),
    )
    .join("\n");
}

function clamp(value: number, min: number, max: number): number {
  if (value <= min) return min;
  if (value >= max) return max;
  return value;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] ?? 0;
  }
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function meanAbsoluteDeviationFromMedian(values: readonly number[]): number {
  if (values.length <= 1) return 0;
  const med = median(values);
  let sum = 0;
  for (const value of values) {
    sum += Math.abs(value - med);
  }
  return sum / values.length;
}

function sanitizeInputLines(lines: readonly OcrTableInputLine[]): SanitizedLine[] {
  const sanitized: SanitizedLine[] = [];
  for (const line of lines) {
    const text = line.text.trim();
    if (!text) continue;
    const { x, y, width, height } = line.box;
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width <= 0 ||
      height <= 0
    ) {
      continue;
    }
    const confidence =
      typeof line.confidence === "number" && Number.isFinite(line.confidence)
        ? clamp(line.confidence, 0, 1)
        : 0.9;
    sanitized.push({
      text,
      x,
      y,
      width,
      height,
      right: x + width,
      bottom: y + height,
      centerY: y + height / 2,
      confidence,
    });
  }
  return sanitized;
}

function groupIntoVisualRows(items: readonly SanitizedLine[], medianH: number): VisualRow[] {
  const sorted = items.toSorted((a, b) => {
    const dy = a.centerY - b.centerY;
    if (Math.abs(dy) > 1e-6) return dy;
    return a.x - b.x;
  });

  const rows: VisualRow[] = [];
  for (const item of sorted) {
    let matchedRow: VisualRow | null = null;
    let bestDist = Number.POSITIVE_INFINITY;

    for (const row of rows) {
      const rowTop = row.centerY - row.avgHeight / 2;
      const rowBottom = row.centerY + row.avgHeight / 2;
      const overlapY = Math.min(item.bottom, rowBottom) - Math.max(item.y, rowTop);
      const minHeight = Math.min(item.height, row.avgHeight);
      const centerDist = Math.abs(item.centerY - row.centerY);
      const tolerance = Math.max(medianH * 0.55, minHeight * 0.6);

      if ((minHeight > 0 && overlapY / minHeight >= 0.35) || centerDist <= tolerance) {
        if (centerDist < bestDist) {
          bestDist = centerDist;
          matchedRow = row;
        }
      }
    }

    if (matchedRow) {
      matchedRow.items.push(item);
      const count = matchedRow.items.length;
      matchedRow.centerY = (matchedRow.centerY * (count - 1) + item.centerY) / count;
      matchedRow.avgHeight = (matchedRow.avgHeight * (count - 1) + item.height) / count;
    } else {
      rows.push({
        centerY: item.centerY,
        avgHeight: item.height,
        items: [item],
      });
    }
  }

  rows.sort((a, b) => a.centerY - b.centerY);
  for (const row of rows) {
    row.items.sort((a, b) => a.x - b.x);
  }
  return rows;
}

function estimateIntraCellMergeGap(items: readonly SanitizedLine[]): number {
  const charWidths: number[] = [];
  for (const item of items) {
    if (item.text.length >= 3) {
      charWidths.push(item.width / item.text.length);
    }
  }
  if (charWidths.length === 0) {
    return 0.006;
  }
  return clamp(median(charWidths) * 0.9, 0.003, INTRA_CELL_MAX_GAP);
}

function mergeRowIntoSegments(items: readonly SanitizedLine[], mergeGap: number): RowSegment[] {
  const segments: RowSegment[] = [];
  for (const item of items) {
    const prev = segments[segments.length - 1];
    if (prev && item.x - prev.right <= mergeGap) {
      const nextRight = Math.max(prev.right, item.right);
      segments[segments.length - 1] = {
        text: `${prev.text} ${item.text}`,
        x: prev.x,
        right: nextRight,
        width: nextRight - prev.x,
        y: Math.min(prev.y, item.y),
        bottom: Math.max(prev.bottom, item.bottom),
        confidenceSum: prev.confidenceSum + item.confidence,
        confidenceCount: prev.confidenceCount + 1,
      };
    } else {
      segments.push({
        text: item.text,
        x: item.x,
        right: item.right,
        width: item.width,
        y: item.y,
        bottom: item.bottom,
        confidenceSum: item.confidence,
        confidenceCount: 1,
      });
    }
  }
  return segments;
}

function clusterColumnBands(
  multiColRows: readonly (readonly RowSegment[])[],
  bandMergeTolerance: number,
): ColumnBand[] {
  const intervals: { readonly start: number; readonly end: number }[] = [];
  for (const row of multiColRows) {
    for (const seg of row) {
      intervals.push({ start: seg.x, end: seg.right });
    }
  }
  if (intervals.length === 0) return [];

  intervals.sort((a, b) => {
    const dx = a.start - b.start;
    if (Math.abs(dx) > 1e-6) return dx;
    return a.end - b.end;
  });

  const bands: ColumnBand[] = [];
  for (const interval of intervals) {
    const prev = bands[bands.length - 1];
    if (prev && interval.start <= prev.end + bandMergeTolerance) {
      if (interval.end > prev.end) {
        prev.end = interval.end;
      }
    } else {
      bands.push({ start: interval.start, end: interval.end });
    }
  }
  return bands;
}

function findColumnIndexForSegment(segment: RowSegment, bands: readonly ColumnBand[]): number {
  let bestIndex = -1;
  let bestOverlap = 0;

  for (let c = 0; c < bands.length; c++) {
    const band = bands[c];
    if (!band) continue;
    const overlap = Math.min(segment.right, band.end) - Math.max(segment.x, band.start);
    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      bestIndex = c;
    }
  }

  if (bestIndex >= 0) {
    return bestIndex;
  }

  // Fallback to nearest band center if segment fell in a small inter-band margin.
  const segCenter = segment.x + segment.width / 2;
  let nearestIdx = 0;
  let nearestDist = Number.POSITIVE_INFINITY;
  for (let c = 0; c < bands.length; c++) {
    const band = bands[c];
    if (!band) continue;
    const bandCenter = (band.start + band.end) / 2;
    const dist = Math.abs(segCenter - bandCenter);
    if (dist < nearestDist) {
      nearestDist = dist;
      nearestIdx = c;
    }
  }
  return nearestIdx;
}

function segmentSpansMultipleBands(segment: RowSegment, bands: readonly ColumnBand[]): boolean {
  let significantOverlaps = 0;
  for (const band of bands) {
    const bandWidth = Math.max(1e-6, band.end - band.start);
    const overlap = Math.min(segment.right, band.end) - Math.max(segment.x, band.start);
    if (overlap > bandWidth * 0.35) {
      significantOverlaps += 1;
      if (significantOverlaps >= 2) {
        return true;
      }
    }
  }
  return false;
}

function isSequentialLineNumberCodeBlock(rows: readonly (readonly string[])[]): boolean {
  if (rows.length < MIN_TABLE_ROWS) return false;
  const colCount = rows[0]?.length ?? 0;
  if (colCount !== 2) return false;

  const firstColValues: number[] = [];
  for (const row of rows) {
    const firstCell = (row[0] ?? "").trim();
    if (!firstCell) continue;
    if (!DIGITS_ONLY_PATTERN.test(firstCell)) {
      return false;
    }
    firstColValues.push(Number.parseInt(firstCell, 10));
  }

  if (firstColValues.length < MIN_TABLE_ROWS) {
    return false;
  }

  let unitStepCount = 0;
  for (let i = 1; i < firstColValues.length; i++) {
    const prev = firstColValues[i - 1] ?? 0;
    const curr = firstColValues[i] ?? 0;
    const step = curr - prev;
    if (step < 1 || step > 2) {
      return false;
    }
    if (step === 1) {
      unitStepCount += 1;
    }
  }

  const totalSteps = firstColValues.length - 1;
  return totalSteps > 0 && unitStepCount / totalSteps >= 0.75;
}

export function detectOcrTable(lines: readonly OcrTableInputLine[]): OcrTableData | null {
  const sanitized = sanitizeInputLines(lines);
  if (sanitized.length < MIN_TABLE_ROWS * MIN_TABLE_COLS) {
    return null;
  }

  const medianH = median(sanitized.map((item) => item.height));
  if (medianH <= 0) {
    return null;
  }

  const visualRows = groupIntoVisualRows(sanitized, medianH);
  if (visualRows.length < MIN_TABLE_ROWS) {
    return null;
  }

  const intraCellGap = estimateIntraCellMergeGap(sanitized);
  const segmentedRows = visualRows.map((row) => mergeRowIntoSegments(row.items, intraCellGap));

  const multiColRows = segmentedRows.filter((row) => {
    if (row.length < MIN_TABLE_COLS) return false;
    // Require clear horizontal separation between at least one pair of adjacent segments.
    for (let i = 1; i < row.length; i++) {
      const prev = row[i - 1];
      const curr = row[i];
      if (prev && curr && curr.x - prev.right >= MIN_BAND_SEPARATION) {
        return true;
      }
    }
    return false;
  });

  if (multiColRows.length < MIN_TABLE_ROWS) {
    return null;
  }
  if (multiColRows.length / segmentedRows.length < MIN_MULTI_COL_ROW_RATIO) {
    return null;
  }

  // Cluster X-intervals across multi-column rows with tight overlap tolerance so distinct columns stay split.
  const bandMergeTol = Math.min(0.008, intraCellGap * 0.75);
  const bands = clusterColumnBands(multiColRows, bandMergeTol);
  if (bands.length < MIN_TABLE_COLS) {
    return null;
  }

  // Verify adjacent bands have clear horizontal gutter separation.
  for (let c = 1; c < bands.length; c++) {
    const prev = bands[c - 1];
    const curr = bands[c];
    if (prev && curr && curr.start - prev.end < MIN_BAND_SEPARATION * 0.65) {
      return null;
    }
  }

  // Assign every visual row's segments into the clustered column bands.
  const gridAccumulators: CellAccumulator[][] = [];
  let spanningRows = 0;

  for (const row of segmentedRows) {
    if (row.length === 1 && row[0] && segmentSpansMultipleBands(row[0], bands)) {
      spanningRows += 1;
      continue;
    }
    const cells: CellAccumulator[] = Array.from({ length: bands.length }, () => ({
      segments: [],
    }));
    for (const seg of row) {
      const colIdx = findColumnIndexForSegment(seg, bands);
      cells[colIdx]?.segments.push(seg);
    }
    gridAccumulators.push(cells);
  }

  if (gridAccumulators.length < MIN_TABLE_ROWS) {
    return null;
  }
  if (spanningRows / segmentedRows.length > 0.25) {
    return null;
  }

  // Drop columns that ended up empty (defensive) and measure per-column alignment consistency.
  const activeColIndices: number[] = [];
  for (let c = 0; c < bands.length; c++) {
    let populated = 0;
    for (const row of gridAccumulators) {
      if ((row[c]?.segments.length ?? 0) > 0) {
        populated += 1;
      }
    }
    if (populated > 0) {
      activeColIndices.push(c);
    }
  }

  const columnCount = activeColIndices.length;
  const rowCount = gridAccumulators.length;
  if (columnCount < MIN_TABLE_COLS || rowCount < MIN_TABLE_ROWS) {
    return null;
  }

  let multiColAssignedRows = 0;
  let populatedCells = 0;
  let ocrConfSum = 0;
  let ocrConfCount = 0;

  const textRows: string[][] = [];
  for (const row of gridAccumulators) {
    let rowPopulated = 0;
    const textRow: string[] = [];
    for (const colIdx of activeColIndices) {
      const cell = row[colIdx];
      if (!cell || cell.segments.length === 0) {
        textRow.push("");
        continue;
      }
      cell.segments.sort((a, b) => a.x - b.x);
      const joined = cell.segments
        .map((seg) => seg.text.trim())
        .filter((s) => s.length > 0)
        .join(" ");
      textRow.push(joined);
      if (joined.length > 0) {
        rowPopulated += 1;
        populatedCells += 1;
      }
      for (const seg of cell.segments) {
        ocrConfSum += seg.confidenceSum;
        ocrConfCount += seg.confidenceCount;
      }
    }
    if (rowPopulated >= MIN_TABLE_COLS) {
      multiColAssignedRows += 1;
    }
    textRows.push(textRow);
  }

  const multiColRatio = multiColAssignedRows / rowCount;
  if (multiColRatio < MIN_MULTI_COL_ROW_RATIO) {
    return null;
  }

  const fillRatio = populatedCells / (rowCount * columnCount);
  if (fillRatio < MIN_CELL_FILL_RATIO) {
    return null;
  }

  // Per-column alignment consistency check (left, right, or center aligned across rows).
  const columnAlignmentMads: number[] = [];
  for (const colIdx of activeColIndices) {
    const lefts: number[] = [];
    const rights: number[] = [];
    const centers: number[] = [];
    for (const row of gridAccumulators) {
      const segs = row[colIdx]?.segments;
      if (!segs || segs.length === 0) continue;
      let minX = Number.POSITIVE_INFINITY;
      let maxR = Number.NEGATIVE_INFINITY;
      for (const seg of segs) {
        if (seg.x < minX) minX = seg.x;
        if (seg.right > maxR) maxR = seg.right;
      }
      lefts.push(minX);
      rights.push(maxR);
      centers.push((minX + maxR) / 2);
    }
    if (rowCount > MIN_TABLE_ROWS && lefts.length < 2) {
      return null;
    }
    if (lefts.length >= 2) {
      const madLeft = meanAbsoluteDeviationFromMedian(lefts);
      const madRight = meanAbsoluteDeviationFromMedian(rights);
      const madCenter = meanAbsoluteDeviationFromMedian(centers);
      const minMad = Math.min(madLeft, madRight, madCenter);
      if (minMad > MAX_COLUMN_ALIGNMENT_MAD) {
        return null;
      }
      columnAlignmentMads.push(minMad);
    }
  }

  const avgAlignmentMad =
    columnAlignmentMads.length > 0
      ? columnAlignmentMads.reduce((acc, value) => acc + value, 0) / columnAlignmentMads.length
      : 0;
  if (avgAlignmentMad > MAX_AVG_ALIGNMENT_MAD) {
    return null;
  }

  // Reject 2-column code snippets whose left column is purely sequential line numbers (e.g. 1, 2, 3, 4).
  if (isSequentialLineNumberCodeBlock(textRows)) {
    return null;
  }

  const alignmentScore = clamp(1 - avgAlignmentMad / 0.04, 0, 1);
  const avgOcrConf = ocrConfCount > 0 ? ocrConfSum / ocrConfCount : 0.9;
  const rawConfidence =
    0.35 * alignmentScore + 0.3 * multiColRatio + 0.2 * fillRatio + 0.15 * avgOcrConf;
  const confidence = Math.round(clamp(rawConfidence, 0, 1) * 1000) / 1000;

  if (confidence < MIN_TABLE_CONFIDENCE) {
    return null;
  }

  return {
    rows: textRows,
    rowCount,
    columnCount,
    confidence,
    markdown: formatOcrTableMarkdown(textRows),
    tsv: formatOcrTableTsv(textRows),
  };
}
