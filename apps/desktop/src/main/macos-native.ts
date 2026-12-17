import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, existsSync } from "node:fs";
import { access, mkdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { app } from "electron";
import type { ElementHitTestResult, OcrResult, WindowSnapTarget } from "../shared/ipc";
import type { PlatformNativeBridge } from "./platform/native-bridge";
import {
  buildOcrResult,
  parseElementHitTestResult,
  parseOcrLines,
  parseQrCodes,
  parseWindowTargets,
} from "./platform/ocr-format";
import { resolveSnapHelperPath } from "./recording/helper-path";

const execFileAsync = promisify(execFile);

const HELPER_BINARY_NAME = "snap-macos-helper-v1";
const SWIFTC_PATH = "/usr/bin/swiftc";
const COMPILE_TIMEOUT_MS = 45_000;
const WINDOWS_TIMEOUT_MS = 600;
const AX_HIT_TEST_TIMEOUT_MS = 150;
const AX_UNTRUSTED_CACHE_MS = 10_000;
const OCR_TIMEOUT_MS = 20_000;
const MAX_HELPER_STDOUT_BYTES = 8 * 1024 * 1024;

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
  let ownerPid: Int
  let appName: String
  let title: String
  let bounds: RectPayload
}

struct OcrLinePayload: Encodable {
  let text: String
  let box: RectPayload
  let confidence: Double
}

struct QrCodePayload: Encodable {
  let payload: String
  let symbology: String
  let box: RectPayload
}

struct OcrResponsePayload: Encodable {
  let lines: [OcrLinePayload]
  let qrCodes: [QrCodePayload]?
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

let excludedShellOwners: Set<String> = [
  "window server",
  "wallpaper",
  "墙纸",
  "牆紙",
  "dock",
  "程序坞",
  "windowmanager",
  "control center",
  "控制中心",
  "notification center",
  "通知中心",
  "systemuiserver",
  "spotlight",
  "聚焦",
  "loginwindow",
]

let finderOwnerNames: Set<String> = [
  "finder",
  "访达",
  "訪達",
]

func activeDisplayBounds() -> [CGRect] {
  var displayCount: UInt32 = 0
  guard CGGetActiveDisplayList(0, nil, &displayCount) == .success, displayCount > 0 else {
    return []
  }
  var displays = [CGDirectDisplayID](repeating: 0, count: Int(displayCount))
  guard CGGetActiveDisplayList(displayCount, &displays, &displayCount) == .success else {
    return []
  }
  return displays.prefix(Int(displayCount)).map { CGDisplayBounds($0) }
}

func matchesFullDesktopBounds(_ rect: CGRect, displayBounds: [CGRect]) -> Bool {
  guard !displayBounds.isEmpty else {
    return false
  }
  let tolerance: CGFloat = 2.0
  for display in displayBounds {
    if rect.minX <= display.minX + tolerance &&
      rect.minY <= display.minY + tolerance &&
      rect.maxX >= display.maxX - tolerance &&
      rect.maxY >= display.maxY - tolerance {
      return true
    }
  }
  return false
}

func handleWindows(args: [String]) {
  var excludePid: Int32? = nil
  var targetWindowId: UInt32? = nil
  var hasWindowIdFlag = false
  var idx = 0
  while idx < args.count {
    if args[idx] == "--exclude-pid", idx + 1 < args.count {
      excludePid = Int32(args[idx + 1])
      idx += 2
      continue
    }
    if args[idx] == "--window-id" {
      hasWindowIdFlag = true
      if idx + 1 < args.count {
        targetWindowId = UInt32(args[idx + 1])
        idx += 2
        continue
      }
    }
    idx += 1
  }

  if hasWindowIdFlag {
    guard let wid = targetWindowId, wid > 0 else {
      writeStderr("Invalid --window-id argument")
      exit(1)
    }
    guard let rawList = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(wid)) as? [[String: Any]],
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
    let ownerPid = (info[kCGWindowOwnerPID as String] as? NSNumber)?.intValue ?? 0
    let appName = (info[kCGWindowOwnerName as String] as? String) ?? ""
    let title = (info[kCGWindowName as String] as? String) ?? ""
    emitJson([
      WindowTargetPayload(
        windowId: resolvedId,
        ownerPid: ownerPid,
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

  let displayBounds = activeDisplayBounds()
  var results: [WindowTargetPayload] = []
  results.reserveCapacity(rawList.count)
  for info in rawList {
    let layer = (info[kCGWindowLayer as String] as? NSNumber)?.intValue ?? -1
    if layer != 0 {
      continue
    }
    guard (info[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue == true else {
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

    let normalizedOwner = appName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if excludedShellOwners.contains(normalizedOwner) {
      continue
    }
    if finderOwnerNames.contains(normalizedOwner),
       title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
       matchesFullDesktopBounds(rect, displayBounds: displayBounds) {
      continue
    }

    results.append(
      WindowTargetPayload(
        windowId: windowId,
        ownerPid: Int(ownerPid),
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

  let barcodeRequest = VNDetectBarcodesRequest()
  barcodeRequest.symbologies = [.qr, .aztec, .pdf417, .dataMatrix, .ean13, .code128]

  let handler = VNImageRequestHandler(url: url, options: [:])
  do {
    try handler.perform([request, barcodeRequest])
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

  var qrCodes: [QrCodePayload] = []
  var seenPayloads: Set<String> = []
  for barcode in barcodeRequest.results ?? [] {
    guard let rawPayload = barcode.payloadStringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
          !rawPayload.isEmpty,
          !seenPayloads.contains(rawPayload)
    else {
      continue
    }
    seenPayloads.insert(rawPayload)
    let rect = barcode.boundingBox
    let topLeftY = clamp01(1.0 - Double(rect.origin.y) - Double(rect.size.height))
    let box = RectPayload(
      x: clamp01(Double(rect.origin.x)),
      y: topLeftY,
      width: clamp01(Double(rect.size.width)),
      height: clamp01(Double(rect.size.height))
    )
    qrCodes.append(
      QrCodePayload(payload: rawPayload, symbology: barcode.symbology.rawValue, box: box)
    )
  }

  emitJson(OcrResponsePayload(lines: lines, qrCodes: qrCodes.isEmpty ? nil : qrCodes))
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

function isExecutableFile(filePath: string): Promise<boolean> {
  return access(filePath, fsConstants.X_OK)
    .then(() => true)
    .catch(() => false);
}

function getErrorCode(error: unknown): string | undefined {
  if (isRecord(error) && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

export class MacOsNativeBridge implements PlatformNativeBridge {
  private readonly customBinDir: string | null;
  private readonly explicitPrecompiledHelperPath: string | null;
  private ready = false;
  private compileFailed = false;
  private compilePromise: Promise<boolean> | null = null;
  private lastError: string | null = null;
  private axInFlightAbort: AbortController | null = null;
  private axUntrustedUntilMs = 0;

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

  async hitTestElementAtPoint(
    globalPoint: { readonly x: number; readonly y: number },
    targetPid: number,
  ): Promise<ElementHitTestResult> {
    if (process.platform !== "darwin") {
      return { trusted: false, elements: [] };
    }
    if (Date.now() < this.axUntrustedUntilMs) {
      return { trusted: false, elements: [] };
    }
    const pid = Math.round(targetPid);
    if (
      !Number.isFinite(globalPoint.x) ||
      !Number.isFinite(globalPoint.y) ||
      !Number.isSafeInteger(pid) ||
      pid <= 0
    ) {
      return { trusted: true, elements: [] };
    }

    const binaryPath = this.getPrecompiledBinaryPath();
    if (!binaryPath) {
      return { trusted: false, elements: [] };
    }

    // Single-flight coalescing: abort any superseded in-flight request so rapid cursor movement never queues processes.
    this.axInFlightAbort?.abort();
    const controller = new AbortController();
    this.axInFlightAbort = controller;

    try {
      const { stdout } = await execFileAsync(
        binaryPath,
        [
          "ax-element",
          "--x",
          String(globalPoint.x),
          "--y",
          String(globalPoint.y),
          "--pid",
          String(pid),
        ],
        {
          timeout: AX_HIT_TEST_TIMEOUT_MS,
          maxBuffer: MAX_HELPER_STDOUT_BYTES,
          encoding: "utf8",
          signal: controller.signal,
        },
      );
      if (controller.signal.aborted) {
        return { trusted: true, elements: [] };
      }
      const raw: unknown = JSON.parse(stdout);
      if (
        typeof raw !== "object" ||
        raw === null ||
        Array.isArray(raw) ||
        typeof (raw as Record<string, unknown>).trusted !== "boolean"
      ) {
        return { trusted: true, elements: [] };
      }
      const parsed = parseElementHitTestResult(raw);
      if (!parsed.trusted) {
        this.axUntrustedUntilMs = Date.now() + AX_UNTRUSTED_CACHE_MS;
      } else {
        this.axUntrustedUntilMs = 0;
      }
      return parsed;
    } catch {
      return { trusted: true, elements: [] };
    } finally {
      if (this.axInFlightAbort === controller) {
        this.axInFlightAbort = null;
      }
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
      const qrCodes = parseQrCodes(parsed);

      return buildOcrResult({
        engine: "macos-vision",
        lines: parsedLines,
        mode,
        qrCodes,
      });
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
