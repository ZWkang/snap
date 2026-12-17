import { detectOcrTable } from "@snap/core";
import type {
  ElementHitTestResult,
  ElementSnapCandidate,
  OcrResult,
  OcrTextLine,
  QrCodeDetection,
  WindowSnapTarget,
} from "../../shared/ipc";

const CODE_LINE_NUMBER_PATTERN = /^(\s*\d+)(\s{2,})(.*)$/;
const CODE_SINGLE_SPACE_NUMBER_PATTERN = /^(\s*)(\d+)(\s+)(.*)$/;
const BARE_LINE_NUMBER_PATTERN = /^\s*\d+\s*$/;
const DIGITS_ONLY_PATTERN = /^\d+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function parseWindowTargets(raw: unknown): readonly WindowSnapTarget[] {
  if (!Array.isArray(raw)) return [];
  const results: WindowSnapTarget[] = [];
  for (const entry of raw) {
    if (!isRecord(entry) || !isRecord(entry.bounds)) continue;
    if (!isFiniteNumber(entry.windowId)) continue;
    if (typeof entry.appName !== "string" || typeof entry.title !== "string") continue;
    const { x, y, width, height } = entry.bounds;
    if (
      !isFiniteNumber(x) ||
      !isFiniteNumber(y) ||
      !isFiniteNumber(width) ||
      !isFiniteNumber(height)
    ) {
      continue;
    }
    const ownerPid =
      isFiniteNumber(entry.ownerPid) && entry.ownerPid > 0 ? Math.round(entry.ownerPid) : undefined;
    results.push({
      windowId: Math.round(entry.windowId),
      ...(ownerPid !== undefined ? { ownerPid } : {}),
      appName: entry.appName,
      title: entry.title,
      bounds: { x, y, width, height },
    });
  }
  return results;
}

export function parseElementHitTestResult(raw: unknown): ElementHitTestResult {
  if (!isRecord(raw) || typeof raw.trusted !== "boolean") {
    return { trusted: false, elements: [] };
  }
  if (!raw.trusted || !Array.isArray(raw.elements)) {
    return { trusted: raw.trusted, elements: [] };
  }
  const elements: ElementSnapCandidate[] = [];
  for (const entry of raw.elements) {
    if (!isRecord(entry) || !isRecord(entry.bounds)) continue;
    if (typeof entry.role !== "string" || typeof entry.title !== "string") continue;
    const { x, y, width, height } = entry.bounds;
    if (
      !isFiniteNumber(x) ||
      !isFiniteNumber(y) ||
      !isFiniteNumber(width) ||
      !isFiniteNumber(height) ||
      width <= 0 ||
      height <= 0
    ) {
      continue;
    }
    const bounds = { x, y, width, height };
    elements.push({
      role: entry.role,
      title: entry.title,
      bounds,
      globalBounds: bounds,
    });
  }
  return { trusted: true, elements };
}

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function canonicalizeSafeExternalQrUrl(raw: string): string | null {
  if (typeof raw !== "string" || hasAsciiControlChar(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function isSafeExternalQrUrl(raw: string): boolean {
  return canonicalizeSafeExternalQrUrl(raw) !== null;
}

export function parseQrCodes(raw: unknown): readonly QrCodeDetection[] {
  if (!isRecord(raw) || !Array.isArray(raw.qrCodes)) return [];
  const results: QrCodeDetection[] = [];
  const seen = new Set<string>();
  for (const entry of raw.qrCodes) {
    if (!isRecord(entry) || !isRecord(entry.box)) continue;
    if (typeof entry.payload !== "string") continue;
    const payload = entry.payload.trim();
    if (!payload || seen.has(payload)) continue;
    const { x, y, width, height } = entry.box;
    if (
      !isFiniteNumber(x) ||
      !isFiniteNumber(y) ||
      !isFiniteNumber(width) ||
      !isFiniteNumber(height)
    ) {
      continue;
    }
    seen.add(payload);
    results.push({
      payload,
      symbology: typeof entry.symbology === "string" ? entry.symbology : "QR",
      box: { x, y, width, height },
      isUrl: isSafeExternalQrUrl(payload),
    });
  }
  return results;
}

export function parseOcrLines(raw: unknown): readonly OcrTextLine[] {
  if (!isRecord(raw) || !Array.isArray(raw.lines)) return [];
  const results: OcrTextLine[] = [];
  for (const entry of raw.lines) {
    if (!isRecord(entry) || !isRecord(entry.box)) continue;
    if (typeof entry.text !== "string" || !isFiniteNumber(entry.confidence)) continue;
    const { x, y, width, height } = entry.box;
    if (
      !isFiniteNumber(x) ||
      !isFiniteNumber(y) ||
      !isFiniteNumber(width) ||
      !isFiniteNumber(height)
    ) {
      continue;
    }
    results.push({
      text: entry.text,
      box: { x, y, width, height },
      confidence: entry.confidence,
    });
  }
  return results;
}

interface VisualRow {
  centerY: number;
  height: number;
  readonly items: OcrTextLine[];
}

export function groupLinesIntoRows(
  lines: readonly OcrTextLine[],
): readonly (readonly OcrTextLine[])[] {
  if (lines.length === 0) return [];
  const sorted = lines.toSorted((a, b) => {
    const yDiff = a.box.y - b.box.y;
    if (Math.abs(yDiff) > 0.002) return yDiff;
    return a.box.x - b.box.x;
  });

  const rows: VisualRow[] = [];
  for (const line of sorted) {
    const lineCenterY = line.box.y + line.box.height / 2;
    let matchedRow: VisualRow | null = null;

    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const candidate = rows[i];
      if (!candidate) continue;
      const tolerance = Math.max(Math.min(candidate.height, line.box.height) * 0.55, 0.006);
      if (Math.abs(lineCenterY - candidate.centerY) <= tolerance) {
        matchedRow = candidate;
        break;
      }
    }

    if (matchedRow) {
      const prevCount = matchedRow.items.length;
      matchedRow.items.push(line);
      matchedRow.centerY = (matchedRow.centerY * prevCount + lineCenterY) / (prevCount + 1);
      matchedRow.height = (matchedRow.height * prevCount + line.box.height) / (prevCount + 1);
    } else {
      rows.push({
        centerY: lineCenterY,
        height: line.box.height,
        items: [line],
      });
    }
  }

  return rows
    .toSorted((a, b) => a.centerY - b.centerY)
    .map((row) => row.items.toSorted((a, b) => a.box.x - b.box.x));
}

function joinRowText(row: readonly OcrTextLine[], mode: "smart" | "code"): string {
  const first = row[0];
  if (!first) return "";
  if (row.length === 1) return first.text;

  let out = first.text;
  for (let i = 1; i < row.length; i += 1) {
    const prev = row[i - 1];
    const curr = row[i];
    if (!prev || !curr) continue;

    if (mode === "code") {
      const gap = curr.box.x - (prev.box.x + prev.box.width);
      const isGutterNumber = i === 1 && DIGITS_ONLY_PATTERN.test(prev.text.trim());
      const separator = isGutterNumber || gap > 0.015 ? "  " : " ";
      out += separator + curr.text;
    } else {
      out += ` ${curr.text}`;
    }
  }
  return out;
}

function stripLeadingCodeLineNumbers(rawLines: readonly string[]): readonly string[] {
  const nonEmptyLines = rawLines.filter((line) => line.trim().length > 0);
  if (nonEmptyLines.length < 2) {
    return rawLines;
  }

  let numberedWithCodeCount = 0;
  let bareNumberCount = 0;
  let minGapLength = Number.POSITIVE_INFINITY;

  for (const line of nonEmptyLines) {
    const match = CODE_LINE_NUMBER_PATTERN.exec(line);
    if (match) {
      numberedWithCodeCount += 1;
      const gap = match[2];
      if (gap && gap.length < minGapLength) {
        minGapLength = gap.length;
      }
      continue;
    }
    if (BARE_LINE_NUMBER_PATTERN.test(line)) {
      bareNumberCount += 1;
    }
  }

  const totalNumbered = numberedWithCodeCount + bareNumberCount;
  if (
    numberedWithCodeCount > 0 &&
    totalNumbered / nonEmptyLines.length >= 0.6 &&
    Number.isFinite(minGapLength)
  ) {
    return rawLines.map((line) => {
      const match = CODE_LINE_NUMBER_PATTERN.exec(line);
      if (match) {
        const gap = match[2] ?? "";
        const rest = match[3] ?? "";
        return `${gap.slice(minGapLength)}${rest}`;
      }
      if (BARE_LINE_NUMBER_PATTERN.test(line)) {
        return "";
      }
      return line;
    });
  }

  const parsedLeadingNumbers: number[] = [];
  let singleSpaceCodeCount = 0;
  let singleSpaceMinGap = Number.POSITIVE_INFINITY;

  for (const line of nonEmptyLines) {
    const match = CODE_SINGLE_SPACE_NUMBER_PATTERN.exec(line);
    if (match) {
      const digits = match[2];
      const gap = match[3];
      if (digits && gap) {
        parsedLeadingNumbers.push(Number.parseInt(digits, 10));
        singleSpaceCodeCount += 1;
        if (gap.length < singleSpaceMinGap) {
          singleSpaceMinGap = gap.length;
        }
        continue;
      }
    }
    if (BARE_LINE_NUMBER_PATTERN.test(line)) {
      parsedLeadingNumbers.push(Number.parseInt(line.trim(), 10));
    }
  }

  if (
    singleSpaceCodeCount === 0 ||
    parsedLeadingNumbers.length < 2 ||
    parsedLeadingNumbers.length / nonEmptyLines.length < 0.6 ||
    !Number.isFinite(singleSpaceMinGap)
  ) {
    return rawLines;
  }

  let consecutiveSteps = 0;
  for (let i = 1; i < parsedLeadingNumbers.length; i += 1) {
    const prev = parsedLeadingNumbers[i - 1];
    const curr = parsedLeadingNumbers[i];
    if (prev !== undefined && curr !== undefined && curr === prev + 1) {
      consecutiveSteps += 1;
    }
  }

  if (consecutiveSteps < parsedLeadingNumbers.length - 1) {
    return rawLines;
  }

  return rawLines.map((line) => {
    const match = CODE_SINGLE_SPACE_NUMBER_PATTERN.exec(line);
    if (match) {
      const gap = match[3] ?? "";
      const rest = match[4] ?? "";
      return `${gap.slice(singleSpaceMinGap)}${rest}`;
    }
    if (BARE_LINE_NUMBER_PATTERN.test(line)) {
      return "";
    }
    return line;
  });
}

export function formatOcrText(
  rows: readonly (readonly OcrTextLine[])[],
  mode: "smart" | "code",
): string {
  if (rows.length === 0) return "";
  const joinedRows = rows.map((row) => joinRowText(row, mode));

  if (mode === "code") {
    return stripLeadingCodeLineNumbers(joinedRows).join("\n");
  }

  return joinedRows
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

export function buildOcrResult(input: {
  readonly engine: "macos-vision" | "windows-ocr";
  readonly lines: readonly OcrTextLine[];
  readonly mode: "smart" | "code";
  readonly qrCodes?: readonly QrCodeDetection[];
}): OcrResult {
  const rows = groupLinesIntoRows(input.lines);
  const orderedLines = rows.flat();
  const fullText = formatOcrText(rows, input.mode);
  const table = detectOcrTable(orderedLines);
  const qrCodes = input.qrCodes && input.qrCodes.length > 0 ? input.qrCodes : undefined;
  return {
    ok: true,
    engine: input.engine,
    fullText,
    lines: orderedLines,
    ...(qrCodes ? { qrCodes } : {}),
    ...(table ? { table } : {}),
  };
}
