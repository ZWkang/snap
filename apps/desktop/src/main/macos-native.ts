import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, existsSync } from "node:fs";
import { access, mkdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { app } from "electron";
import type { OcrResult, OcrTextLine, WindowSnapTarget } from "../shared/ipc";
import { resolveSnapHelperPath } from "./recording/helper-path";

const execFileAsync = promisify(execFile);

const HELPER_BINARY_NAME = "snap-macos-helper-v1";
const SWIFTC_PATH = "/usr/bin/swiftc";
const COMPILE_TIMEOUT_MS = 45_000;
const WINDOWS_TIMEOUT_MS = 600;
const OCR_TIMEOUT_MS = 20_000;
const MAX_HELPER_STDOUT_BYTES = 8 * 1024 * 1024;
const CODE_LINE_NUMBER_PATTERN = /^(\s*\d+)(\s{2,})(.*)$/;
const CODE_SINGLE_SPACE_NUMBER_PATTERN = /^(\s*)(\d+)(\s+)(.*)$/;
const BARE_LINE_NUMBER_PATTERN = /^\s*\d+\s*$/;
const DIGITS_ONLY_PATTERN = /^\d+$/;

const SWIFT_HELPER_SOURCE = `import AppKit
import CoreGraphics
import Foundation
import Vision

struct RectPayload: Encodable {
  let x: Double
  let y: Double
  let width: Double
  let height: Double
}

struct WindowTargetPayload: Encodable {
  let windowId: Int
  let appName: String
  let title: String
  let bounds: RectPayload
}

struct OcrLinePayload: Encodable {
  let text: String
  let box: RectPayload
  let confidence: Double
}

struct OcrResponsePayload: Encodable {
  let lines: [OcrLinePayload]
}

func clamp01(_ value: Double) -> Double {
  guard value.isFinite else { return 0.0 }
  if value < 0.0 { return 0.0 }
  if value > 1.0 { return 1.0 }
  return value
}

func writeStderr(_ message: String) {
  if let data = (message + "\\n").data(using: .utf8) {
    FileHandle.standardError.write(data)
  }
}

func emitJson<T: Encodable>(_ value: T) {
  let encoder = JSONEncoder()
  do {
    let data = try encoder.encode(value)
    FileHandle.standardOutput.write(data)
  } catch {
    writeStderr("Failed to encode JSON: " + error.localizedDescription)
    exit(1)
  }
}

func handleWindows(args: [String]) {
  var excludePid: Int32? = nil
  var targetWindowId: UInt32? = nil
  var idx = 0
  while idx < args.count {
    if args[idx] == "--exclude-pid", idx + 1 < args.count {
      excludePid = Int32(args[idx + 1])
      idx += 2
      continue
    }
    if args[idx] == "--window-id", idx + 1 < args.count {
      targetWindowId = UInt32(args[idx + 1])
      idx += 2
      continue
    }
    idx += 1
  }

  if let wid = targetWindowId {
    guard wid > 0,
          let rawList = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(wid)) as? [[String: Any]],
          let info = rawList.first
    else {
      emitJson([WindowTargetPayload]())
      return
    }
    let layer = (info[kCGWindowLayer as String] as? NSNumber)?.intValue ?? -1
    guard layer == 0,
          let boundsDict = info[kCGWindowBounds as String] as? NSDictionary,
          let rect = CGRect(dictionaryRepresentation: boundsDict),
          rect.width >= 16.0,
          rect.height >= 16.0
    else {
      emitJson([WindowTargetPayload]())
      return
    }
    let resolvedId = (info[kCGWindowNumber as String] as? NSNumber)?.intValue ?? Int(wid)
    let appName = (info[kCGWindowOwnerName as String] as? String) ?? ""
    let title = (info[kCGWindowName as String] as? String) ?? ""
    emitJson([
      WindowTargetPayload(
        windowId: resolvedId,
        appName: appName,
        title: title,
        bounds: RectPayload(
          x: Double(rect.origin.x),
          y: Double(rect.origin.y),
          width: Double(rect.size.width),
          height: Double(rect.size.height)
        )
      )
    ])
    return
  }

  let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
  guard let rawList = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
    emitJson([WindowTargetPayload]())
    return
  }

  var results: [WindowTargetPayload] = []
  for info in rawList {
    let layer = (info[kCGWindowLayer as String] as? NSNumber)?.intValue ?? -1
    if layer != 0 {
      continue
    }
    let ownerPid = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0
    if let excluded = excludePid, ownerPid == excluded {
      continue
    }
    let alpha = (info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
    if alpha <= 0.01 {
      continue
    }
    guard let boundsDict = info[kCGWindowBounds as String] as? NSDictionary else {
      continue
    }
    guard let rect = CGRect(dictionaryRepresentation: boundsDict) else {
      continue
    }
    if rect.width < 40.0 || rect.height < 40.0 {
      continue
    }

    let windowId = (info[kCGWindowNumber as String] as? NSNumber)?.intValue ?? 0
    let appName = (info[kCGWindowOwnerName as String] as? String) ?? ""
    let title = (info[kCGWindowName as String] as? String) ?? ""

    results.append(
      WindowTargetPayload(
        windowId: windowId,
        appName: appName,
        title: title,
        bounds: RectPayload(
          x: Double(rect.origin.x),
          y: Double(rect.origin.y),
          width: Double(rect.size.width),
          height: Double(rect.size.height)
        )
      )
    )
  }

  emitJson(results)
}

func handleOcr(imagePath: String) {
  let url = URL(fileURLWithPath: imagePath)
  guard FileManager.default.fileExists(atPath: url.path) else {
    writeStderr("Image file not found: " + imagePath)
    exit(1)
  }

  let request = VNRecognizeTextRequest()
  request.recognitionLevel = .accurate
  request.usesLanguageCorrection = true
  if #available(macOS 13.0, *) {
    request.automaticallyDetectsLanguage = true
  }
  request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]

  let handler = VNImageRequestHandler(url: url, options: [:])
  do {
    try handler.perform([request])
  } catch {
    writeStderr("Vision OCR failed: " + error.localizedDescription)
    exit(1)
  }

  let observations = request.results ?? []
  var lines: [OcrLinePayload] = []
  lines.reserveCapacity(observations.count)

  for observation in observations {
    guard let candidate = observation.topCandidates(1).first else {
      continue
    }
    let text = candidate.string
    if text.isEmpty {
      continue
    }
    let rect = observation.boundingBox
    let topLeftY = clamp01(1.0 - Double(rect.origin.y) - Double(rect.size.height))
    let box = RectPayload(
      x: clamp01(Double(rect.origin.x)),
      y: topLeftY,
      width: clamp01(Double(rect.size.width)),
      height: clamp01(Double(rect.size.height))
    )
    lines.append(
      OcrLinePayload(
        text: text,
        box: box,
        confidence: Double(candidate.confidence)
      )
    )
  }

  emitJson(OcrResponsePayload(lines: lines))
}

let cliArgs = Array(CommandLine.arguments.dropFirst())
guard let command = cliArgs.first else {
  writeStderr("Usage: snap-macos-helper-v1 <windows|ocr> ...")
  exit(1)
}

switch command {
case "windows":
  handleWindows(args: Array(cliArgs.dropFirst()))
case "ocr":
  guard cliArgs.count >= 2 else {
    writeStderr("Usage: snap-macos-helper-v1 ocr <imagePath>")
    exit(1)
  }
  handleOcr(imagePath: cliArgs[1])
default:
  writeStderr("Unknown command: " + command)
  exit(1)
}
`;

export interface MacOsNativeBridgeOptions {
  readonly binDir?: string;
  readonly precompiledHelperPath?: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isExecutableFile(filePath: string): Promise<boolean> {
  return access(filePath, fsConstants.X_OK)
    .then(() => true)
    .catch(() => false);
}

function parseWindowTargets(raw: unknown): readonly WindowSnapTarget[] {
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
    results.push({
      windowId: Math.round(entry.windowId),
      appName: entry.appName,
      title: entry.title,
      bounds: { x, y, width, height },
    });
  }
  return results;
}

function parseOcrLines(raw: unknown): readonly OcrTextLine[] {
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

function groupLinesIntoRows(lines: readonly OcrTextLine[]): readonly (readonly OcrTextLine[])[] {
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

  // Vision OCR often collapses multi-space editor gutters to a single space;
  // strip leading single-space numbers only when they form a sequential run (e.g. 1, 2, 3).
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

function formatOcrText(rows: readonly (readonly OcrTextLine[])[], mode: "smart" | "code"): string {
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

function getErrorCode(error: unknown): string | undefined {
  if (isRecord(error) && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

export class MacOsNativeBridge {
  private readonly customBinDir: string | null;
  private readonly explicitPrecompiledHelperPath: string | null;
  private ready = false;
  private compileFailed = false;
  private compilePromise: Promise<boolean> | null = null;
  private lastError: string | null = null;

  constructor(options: MacOsNativeBridgeOptions = {}) {
    this.customBinDir = options.binDir ?? null;
    this.explicitPrecompiledHelperPath = options.precompiledHelperPath ?? null;
  }

  private getBinDir(): string {
    return this.customBinDir ?? join(app.getPath("userData"), "bin");
  }

  private getLegacyBinaryPath(): string {
    const digest = createHash("sha256").update(SWIFT_HELPER_SOURCE).digest("hex").slice(0, 8);
    return join(this.getBinDir(), `${HELPER_BINARY_NAME}-${digest}`);
  }

  private getPrecompiledBinaryPath(): string | null {
    return resolveSnapHelperPath({ explicitPath: this.explicitPrecompiledHelperPath });
  }

  private getActiveBinaryPath(): string {
    return this.getPrecompiledBinaryPath() ?? this.getLegacyBinaryPath();
  }

  isOcrAvailable(): boolean {
    if (process.platform !== "darwin") {
      return false;
    }
    if (this.getPrecompiledBinaryPath() !== null) {
      return true;
    }
    if (this.ready) {
      return true;
    }
    if (this.compileFailed) {
      return false;
    }
    try {
      return existsSync(this.getLegacyBinaryPath());
    } catch {
      return false;
    }
  }

  async ensureReady(): Promise<boolean> {
    if (process.platform !== "darwin") {
      return false;
    }
    if (this.getPrecompiledBinaryPath() !== null) {
      this.ready = true;
      this.compileFailed = false;
      this.lastError = null;
      return true;
    }
    if (this.ready) {
      return true;
    }
    if (this.compileFailed) {
      return false;
    }
    if (this.compilePromise) {
      return this.compilePromise;
    }

    const promise = this.prepareHelperBinary();
    this.compilePromise = promise;
    try {
      return await promise;
    } finally {
      if (this.compilePromise === promise) {
        this.compilePromise = null;
      }
    }
  }

  async listWindows(excludePid: number): Promise<readonly WindowSnapTarget[]> {
    if (process.platform !== "darwin") {
      return [];
    }

    // Prefer precompiled snap-helper immediately; otherwise never block capture waiting for swiftc.
    if (
      this.getPrecompiledBinaryPath() === null &&
      !this.ready &&
      !existsSync(this.getLegacyBinaryPath())
    ) {
      void this.ensureReady();
      return [];
    }

    try {
      const stdout = await this.execHelper(
        ["windows", "--exclude-pid", String(Math.round(excludePid))],
        WINDOWS_TIMEOUT_MS,
      );
      if (stdout === null) return [];
      const parsed: unknown = JSON.parse(stdout);
      return parseWindowTargets(parsed);
    } catch {
      return [];
    }
  }

  /**
   * Probes whether a single window ID still exists across all macOS Spaces.
   * Returns `WindowSnapTarget` when found, `null` when confirmed closed,
   * or `undefined` when the native helper is unavailable or timed out.
   */
  async findWindowById(windowId: number): Promise<WindowSnapTarget | null | undefined> {
    if (process.platform !== "darwin") {
      return undefined;
    }
    if (!Number.isSafeInteger(windowId) || windowId <= 0) {
      return null;
    }
    if (
      this.getPrecompiledBinaryPath() === null &&
      !this.ready &&
      !existsSync(this.getLegacyBinaryPath())
    ) {
      return undefined;
    }
    try {
      const stdout = await this.execHelper(
        ["windows", "--window-id", String(Math.round(windowId))],
        WINDOWS_TIMEOUT_MS,
      );
      if (stdout === null) return undefined;
      const parsed: unknown = JSON.parse(stdout);
      const targets = parseWindowTargets(parsed);
      return targets.find((item) => item.windowId === windowId) ?? null;
    } catch {
      return undefined;
    }
  }

  async recognizeImageBuffer(
    pngBuffer: Buffer,
    mode: "smart" | "code" = "smart",
  ): Promise<OcrResult> {
    if (process.platform !== "darwin") {
      return {
        ok: false,
        engine: "unavailable",
        fullText: "",
        lines: [],
        error: "Native OCR is only supported on macOS",
      };
    }

    const ready = await this.ensureReady();
    if (!ready) {
      return {
        ok: false,
        engine: "unavailable",
        fullText: "",
        lines: [],
        error: this.lastError ?? "macOS Vision OCR helper is unavailable",
      };
    }

    const tempPngPath = join(tmpdir(), `snap-ocr-${randomUUID()}.png`);
    try {
      await writeFile(tempPngPath, pngBuffer);
      const stdout = await this.execHelper(["ocr", tempPngPath], OCR_TIMEOUT_MS);
      if (stdout === null) {
        return {
          ok: false,
          engine: "unavailable",
          fullText: "",
          lines: [],
          error: this.lastError ?? "macOS Vision OCR helper is unavailable",
        };
      }

      const parsed: unknown = JSON.parse(stdout);
      const parsedLines = parseOcrLines(parsed);
      const rows = groupLinesIntoRows(parsedLines);
      const orderedLines = rows.flat();
      const fullText = formatOcrText(rows, mode);

      return {
        ok: true,
        engine: "macos-vision",
        fullText,
        lines: orderedLines,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Vision OCR failed";
      return {
        ok: false,
        engine: "macos-vision",
        fullText: "",
        lines: [],
        error: message,
      };
    } finally {
      await unlink(tempPngPath).catch(() => undefined);
    }
  }

  private async execHelper(args: readonly string[], timeoutMs: number): Promise<string | null> {
    const ready = await this.ensureReady();
    if (!ready) return null;

    const binaryPath = this.getActiveBinaryPath();
    try {
      const { stdout } = await execFileAsync(binaryPath, [...args], {
        timeout: timeoutMs,
        maxBuffer: MAX_HELPER_STDOUT_BYTES,
        encoding: "utf8",
      });
      return stdout;
    } catch (error) {
      if (getErrorCode(error) === "ENOENT") {
        // Cached binary was removed externally — recompile once and retry
        this.ready = false;
        this.compileFailed = false;
        const rebuilt = await this.ensureReady();
        if (!rebuilt) return null;
        const retryBinaryPath = this.getActiveBinaryPath();
        const { stdout } = await execFileAsync(retryBinaryPath, [...args], {
          timeout: timeoutMs,
          maxBuffer: MAX_HELPER_STDOUT_BYTES,
          encoding: "utf8",
        });
        return stdout;
      }
      throw error;
    }
  }

  private async prepareHelperBinary(): Promise<boolean> {
    const precompiled = this.getPrecompiledBinaryPath();
    if (precompiled) {
      this.ready = true;
      this.compileFailed = false;
      this.lastError = null;
      return true;
    }

    const binDir = this.getBinDir();
    const binaryPath = this.getLegacyBinaryPath();

    if (await isExecutableFile(binaryPath)) {
      this.ready = true;
      this.compileFailed = false;
      this.lastError = null;
      return true;
    }

    const runId = randomUUID();
    const tempSwiftPath = join(tmpdir(), `${HELPER_BINARY_NAME}-${runId}.swift`);
    const tempBinPath = join(binDir, `${HELPER_BINARY_NAME}.${runId}.tmp`);

    try {
      await mkdir(binDir, { recursive: true });
      await writeFile(tempSwiftPath, SWIFT_HELPER_SOURCE, "utf8");
      await execFileAsync(SWIFTC_PATH, ["-O", "-o", tempBinPath, tempSwiftPath], {
        timeout: COMPILE_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
      });
      await rename(tempBinPath, binaryPath);
      this.ready = true;
      this.compileFailed = false;
      this.lastError = null;
      return true;
    } catch (error) {
      this.ready = false;
      this.compileFailed = true;
      this.lastError = error instanceof Error ? error.message : "Failed to compile macOS helper";
      return false;
    } finally {
      await unlink(tempSwiftPath).catch(() => undefined);
      await rm(tempBinPath, { force: true }).catch(() => undefined);
    }
  }
}
