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

/**
 * Contract placeholder frozen in Phase 1; Track 3 replaces this with full
 * multi-row / multi-column bounding-box geometry clustering and false-positive guards.
 */
export function detectOcrTable(_lines: readonly OcrTableInputLine[]): OcrTableData | null {
  return null;
}
