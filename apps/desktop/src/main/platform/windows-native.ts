import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Rect } from "@snap/core";
import type { OcrResult, QrCodeDetection, WindowSnapTarget } from "../../shared/ipc";
import type { ClipboardFileHelperResult } from "../recording/backend";
import type { PlatformNativeBridge } from "./native-bridge";
import { buildOcrResult, parseOcrLines, parseWindowTargets } from "./ocr-format";
import { detectQrCodesInPngBuffer } from "./windows-qr";

const execFileAsync = promisify(execFile);

const WINDOWS_TIMEOUT_MS = 2_500;
const OCR_TIMEOUT_MS = 20_000;
const OCR_PROBE_TIMEOUT_MS = 8_000;
const CLIPBOARD_TIMEOUT_MS = 5_000;
const MAX_PS_STDOUT_BYTES = 8 * 1024 * 1024;
const POWERSHELL_EXECUTABLE = "powershell.exe";

export interface PowerShellExecOptions {
  readonly timeoutMs: number;
  readonly sta?: boolean;
  readonly env?: Readonly<Record<string, string>>;
}

export type PowerShellRunner = (script: string, options: PowerShellExecOptions) => Promise<string>;

export type PhysicalRectToDipConverter = (physicalRect: Rect) => Rect;

export interface WindowsNativeBridgeOptions {
  readonly platform?: NodeJS.Platform;
  readonly runPowerShell?: PowerShellRunner;
  readonly convertPhysicalRectToDip?: PhysicalRectToDipConverter;
  readonly tempDir?: string;
}

export function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

function createDefaultPowerShellRunner(): PowerShellRunner {
  return async (script, options) => {
    const args = [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      ...(options.sta ? ["-STA"] : []),
      "-EncodedCommand",
      encodePowerShellCommand(script),
    ];
    const { stdout } = await execFileAsync(POWERSHELL_EXECUTABLE, args, {
      timeout: options.timeoutMs,
      maxBuffer: MAX_PS_STDOUT_BYTES,
      encoding: "utf8",
      windowsHide: true,
      env: {
        ...process.env,
        ...options.env,
      },
    });
    return stdout;
  };
}

function defaultConvertPhysicalRectToDip(physicalRect: Rect): Rect {
  return physicalRect;
}

export interface SimpleDisplayMetrics {
  readonly bounds: Rect;
  readonly scaleFactor: number;
}

/**
 * Pure fallback converter for tests or contexts without Electron's `screen.screenToDipRect`.
 */
export function convertPhysicalRectToDipFallback(
  physicalRect: Rect,
  displays: readonly SimpleDisplayMetrics[],
): Rect {
  if (displays.length === 0) return physicalRect;
  const centerX = physicalRect.x + physicalRect.width / 2;
  const centerY = physicalRect.y + physicalRect.height / 2;
  let matched = displays[0]!;
  for (const display of displays) {
    const scale = display.scaleFactor > 0 ? display.scaleFactor : 1;
    const physX = display.bounds.x * scale;
    const physY = display.bounds.y * scale;
    const physW = display.bounds.width * scale;
    const physH = display.bounds.height * scale;
    if (
      centerX >= physX &&
      centerX <= physX + physW &&
      centerY >= physY &&
      centerY <= physY + physH
    ) {
      matched = display;
      break;
    }
  }
  const scale = matched.scaleFactor > 0 ? matched.scaleFactor : 1;
  return {
    x: Math.round(physicalRect.x / scale),
    y: Math.round(physicalRect.y / scale),
    width: Math.max(1, Math.round(physicalRect.width / scale)),
    height: Math.max(1, Math.round(physicalRect.height / scale)),
  };
}

const SNAP_WIN32_ENUM_CSHARP_SOURCE = String.raw`using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class SnapWin32Enum {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT {
    public int Left;
    public int Top;
    public int Right;
    public int Bottom;
  }

  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")]
  public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

  [DllImport("user32.dll")]
  public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

  [DllImport("user32.dll")]
  public static extern bool IsWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool IsWindowVisible(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool IsIconic(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern IntPtr GetShellWindow();

  [DllImport("user32.dll")]
  public static extern int GetWindowLong(IntPtr hWnd, int nIndex);

  [DllImport("user32.dll")]
  public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

  [DllImport("user32.dll")]
  public static extern int GetWindowTextLength(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

  [DllImport("dwmapi.dll")]
  public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);

  [DllImport("dwmapi.dll")]
  public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);

  private const int GWL_EXSTYLE = -20;
  private const int WS_EX_TOOLWINDOW = 0x00000080;
  private const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;
  private const int DWMWA_CLOAKED = 14;

  public sealed class WindowRecord {
    public long windowId;
    public string appName;
    public string title;
    public int x;
    public int y;
    public int width;
    public int height;
  }

  private static bool TryBuildWindow(IntPtr hWnd, int excludePid, int minSize, bool requireVisible, out WindowRecord record) {
    record = null;
    if (!IsWindow(hWnd)) return false;
    if (requireVisible && (!IsWindowVisible(hWnd) || IsIconic(hWnd))) return false;
    int cloaked = 0;
    if (DwmGetWindowAttribute(hWnd, DWMWA_CLOAKED, out cloaked, Marshal.SizeOf(typeof(int))) == 0 && cloaked != 0) {
      return false;
    }
    int exStyle = GetWindowLong(hWnd, GWL_EXSTYLE);
    if ((exStyle & WS_EX_TOOLWINDOW) != 0) return false;

    uint pid = 0;
    GetWindowThreadProcessId(hWnd, out pid);
    if (excludePid > 0 && pid == (uint)excludePid) return false;

    RECT rect;
    if (DwmGetWindowAttribute(hWnd, DWMWA_EXTENDED_FRAME_BOUNDS, out rect, Marshal.SizeOf(typeof(RECT))) != 0) {
      if (!GetWindowRect(hWnd, out rect)) return false;
    }
    int width = rect.Right - rect.Left;
    int height = rect.Bottom - rect.Top;
    if (width < minSize || height < minSize) return false;

    int titleLen = GetWindowTextLength(hWnd);
    string title = "";
    if (titleLen > 0) {
      var sb = new StringBuilder(titleLen + 1);
      GetWindowText(hWnd, sb, sb.Capacity);
      title = sb.ToString();
    }

    string appName = "";
    try {
      using (var proc = Process.GetProcessById((int)pid)) {
        appName = proc.ProcessName ?? "";
      }
    } catch {}

    record = new WindowRecord {
      windowId = hWnd.ToInt64(),
      appName = appName,
      title = title,
      x = rect.Left,
      y = rect.Top,
      width = width,
      height = height
    };
    return true;
  }

  public static List<WindowRecord> List(int excludePid, long targetWindowId) {
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch {}
    var results = new List<WindowRecord>();
    if (targetWindowId > 0) {
      WindowRecord single;
      if (TryBuildWindow(new IntPtr(targetWindowId), 0, 16, false, out single)) {
        results.Add(single);
      }
      return results;
    }

    IntPtr shellHwnd = GetShellWindow();
    EnumWindows((hWnd, lParam) => {
      if (hWnd == shellHwnd) return true;
      WindowRecord rec;
      if (TryBuildWindow(hWnd, excludePid, 40, true, out rec)) {
        results.Add(rec);
      }
      return true;
    }, IntPtr.Zero);
    return results;
  }
}`;

export function computeWin32EnumSourceHash(source: string = SNAP_WIN32_ENUM_CSHARP_SOURCE): string {
  return createHash("sha256").update(source).digest("hex").slice(0, 12);
}

export function resolveWin32EnumCacheDllPath(
  tempDir: string,
  source: string = SNAP_WIN32_ENUM_CSHARP_SOURCE,
): string {
  return join(tempDir, `snap-win32-enum-${computeWin32EnumSourceHash(source)}.dll`);
}

const WINDOWS_ENUM_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "$OutputEncoding = [System.Text.Encoding]::UTF8",
  "",
  "$snapEnumSource = @'",
  SNAP_WIN32_ENUM_CSHARP_SOURCE,
  "'@",
  "",
  "$dllPath = $env:SNAP_ENUM_CACHE_DLL",
  "$loaded = $false",
  "if ($dllPath -and (Test-Path -LiteralPath $dllPath -PathType Leaf)) {",
  "  try {",
  "    [void][System.Reflection.Assembly]::LoadFrom($dllPath)",
  "    if ($null -ne ('SnapWin32Enum' -as [type])) {",
  "      $loaded = $true",
  "    }",
  "  } catch {",
  "    $loaded = $false",
  "  }",
  "}",
  "",
  "if (-not $loaded -and $dllPath) {",
  "  $tmpDll = $null",
  "  try {",
  "    $cacheDir = [System.IO.Path]::GetDirectoryName($dllPath)",
  "    if ($cacheDir) {",
  "      if (-not (Test-Path -LiteralPath $cacheDir)) {",
  "        [void][System.IO.Directory]::CreateDirectory($cacheDir)",
  "      }",
  "      $tmpDll = Join-Path $cacheDir ('snap-win32-enum-' + [Guid]::NewGuid().ToString('N') + '.tmp.dll')",
  "      Add-Type -TypeDefinition $snapEnumSource -OutputAssembly $tmpDll",
  "      try {",
  "        Move-Item -LiteralPath $tmpDll -Destination $dllPath -Force",
  "      } catch {",
  "        # Another process may have raced or locked $dllPath; try loading $dllPath below",
  "      }",
  "      if (Test-Path -LiteralPath $dllPath -PathType Leaf) {",
  "        [void][System.Reflection.Assembly]::LoadFrom($dllPath)",
  "        if ($null -ne ('SnapWin32Enum' -as [type])) {",
  "          $loaded = $true",
  "        }",
  "      }",
  "    }",
  "  } catch {",
  "    $loaded = $false",
  "  } finally {",
  "    if ($tmpDll -and (Test-Path -LiteralPath $tmpDll -PathType Leaf)) {",
  "      Remove-Item -LiteralPath $tmpDll -Force -ErrorAction SilentlyContinue",
  "    }",
  "  }",
  "}",
  "",
  "if (-not $loaded) {",
  "  Add-Type -TypeDefinition $snapEnumSource",
  "}",
  "",
  "$excludePid = 0",
  "if ($env:SNAP_EXCLUDE_PID) { [void][int]::TryParse($env:SNAP_EXCLUDE_PID, [ref]$excludePid) }",
  "$targetId = 0L",
  "if ($env:SNAP_WINDOW_ID) { [void][long]::TryParse($env:SNAP_WINDOW_ID, [ref]$targetId) }",
  "",
  "$items = [SnapWin32Enum]::List($excludePid, $targetId)",
  "$payload = @{",
  "  windows = @(",
  "    foreach ($w in $items) {",
  "      @{",
  "        windowId = $w.windowId",
  "        appName = $w.appName",
  "        title = $w.title",
  "        bounds = @{",
  "          x = $w.x",
  "          y = $w.y",
  "          width = $w.width",
  "          height = $w.height",
  "        }",
  "      }",
  "    }",
  "  )",
  "}",
  "$payload | ConvertTo-Json -Compress -Depth 6",
].join("\n");

const WINDOWS_OCR_PROBE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
try {
  $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  if ($null -eq $engine) {
    '{"available":false,"error":"No Windows OCR language pack installed"}'
  } else {
    '{"available":true}'
  }
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
`;

const WINDOWS_OCR_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime

  $null = [Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
  $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
  $null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
  $null = [Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType=WindowsRuntime]

  $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq ('IAsyncOperation' + [char]96 + '1')
  })[0]

  function Await-WinRt($WinRtTask, $ResultType) {
    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
    $netTask = $asTask.Invoke($null, @($WinRtTask))
    $netTask.Wait(-1) | Out-Null
    return $netTask.Result
  }

  $imgPath = $env:SNAP_OCR_IMAGE_PATH
  if (-not $imgPath -or -not (Test-Path -LiteralPath $imgPath)) {
    throw "OCR image path does not exist"
  }

  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  if ($null -eq $engine) {
    throw "Windows OCR language pack is not installed"
  }

  $file = Await-WinRt ([Windows.Storage.StorageFile]::GetFileFromPathAsync($imgPath)) ([Windows.Storage.StorageFile])
  $stream = Await-WinRt ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  try {
    $decoder = Await-WinRt ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $bitmap = Await-WinRt ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    try {
      $imgW = [double]$bitmap.PixelWidth
      $imgH = [double]$bitmap.PixelHeight
      $ocrResult = Await-WinRt ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
      $linesOut = New-Object System.Collections.ArrayList
      foreach ($line in $ocrResult.Lines) {
        $text = ($line.Text -as [string]).Trim()
        if (-not $text) { continue }
        $minX = [double]::PositiveInfinity
        $minY = [double]::PositiveInfinity
        $maxX = 0.0
        $maxY = 0.0
        foreach ($word in $line.Words) {
          $r = $word.BoundingRect
          if ($r.X -lt $minX) { $minX = $r.X }
          if ($r.Y -lt $minY) { $minY = $r.Y }
          if (($r.X + $r.Width) -gt $maxX) { $maxX = $r.X + $r.Width }
          if (($r.Y + $r.Height) -gt $maxY) { $maxY = $r.Y + $r.Height }
        }
        if ([double]::IsInfinity($minX) -or $imgW -le 0 -or $imgH -le 0) { continue }
        $x = [Math]::Max(0.0, [Math]::Min(1.0, $minX / $imgW))
        $y = [Math]::Max(0.0, [Math]::Min(1.0, $minY / $imgH))
        $w = [Math]::Max(0.0, [Math]::Min(1.0 - $x, ($maxX - $minX) / $imgW))
        $h = [Math]::Max(0.0, [Math]::Min(1.0 - $y, ($maxY - $minY) / $imgH))
        [void]$linesOut.Add(@{
          text = $text
          box = @{ x = $x; y = $y; width = $w; height = $h }
          confidence = 0.95
        })
      }
      @{ lines = @($linesOut) } | ConvertTo-Json -Compress -Depth 6
    } finally {
      $bitmap.Dispose()
    }
  } finally {
    $stream.Dispose()
  }
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
`;

const WINDOWS_CLIPBOARD_FILE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
try {
  Add-Type -AssemblyName System.Windows.Forms
  $targetPath = $env:SNAP_CLIPBOARD_PATH
  if (-not $targetPath -or -not (Test-Path -LiteralPath $targetPath)) {
    throw "File does not exist"
  }
  $files = New-Object System.Collections.Specialized.StringCollection
  [void]$files.Add((Resolve-Path -LiteralPath $targetPath).ProviderPath)
  [System.Windows.Forms.Clipboard]::SetFileDropList($files)
  '{"ok":true}'
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
`;

function extractWindowArray(parsed: unknown): unknown {
  if (Array.isArray(parsed)) return parsed;
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>;
    if (Array.isArray(record.windows)) return record.windows;
    if (record.windows && typeof record.windows === "object") return [record.windows];
  }
  return [];
}

function extractOcrContainer(parsed: unknown): { readonly lines: readonly unknown[] } | null {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (!("lines" in record)) {
    return null;
  }
  if (Array.isArray(record.lines)) {
    return { lines: record.lines };
  }
  if (record.lines && typeof record.lines === "object") {
    return { lines: [record.lines] };
  }
  return null;
}

export async function copyWindowsFileToClipboard(
  filePath: string,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly runPowerShell?: PowerShellRunner;
  } = {},
): Promise<ClipboardFileHelperResult> {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return { ok: false, error: "Windows file clipboard helper is only available on Windows" };
  }
  if (!filePath || filePath.includes("\0")) {
    return { ok: false, error: "无效的文件路径" };
  }
  const runPowerShell = options.runPowerShell ?? createDefaultPowerShellRunner();
  try {
    const stdout = await runPowerShell(WINDOWS_CLIPBOARD_FILE_SCRIPT, {
      timeoutMs: CLIPBOARD_TIMEOUT_MS,
      sta: true,
      env: { SNAP_CLIPBOARD_PATH: filePath },
    });
    const trimmed = stdout.trim();
    if (!trimmed) {
      return { ok: false, error: "Windows 剪贴板脚本未返回结果" };
    }
    const parsed: unknown = JSON.parse(trimmed);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>).ok === true
    ) {
      return { ok: true };
    }
    const detail =
      typeof parsed === "object" &&
      parsed !== null &&
      typeof (parsed as Record<string, unknown>).error === "string"
        ? ((parsed as Record<string, unknown>).error as string)
        : "写入 Windows 文件剪贴板未返回成功确认";
    return { ok: false, error: detail };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "写入 Windows 文件剪贴板失败",
    };
  }
}

export class WindowsNativeBridge implements PlatformNativeBridge {
  private readonly platform: NodeJS.Platform;
  private readonly runPowerShell: PowerShellRunner;
  private readonly convertPhysicalRectToDip: PhysicalRectToDipConverter;
  private readonly tempDir: string;
  private readonly enumCacheDllPath: string;
  private ocrAvailable: boolean | null = null;
  private lastError: string | null = null;
  private probePromise: Promise<boolean> | null = null;

  constructor(options: WindowsNativeBridgeOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.runPowerShell = options.runPowerShell ?? createDefaultPowerShellRunner();
    this.convertPhysicalRectToDip =
      options.convertPhysicalRectToDip ?? defaultConvertPhysicalRectToDip;
    this.tempDir = options.tempDir ?? tmpdir();
    this.enumCacheDllPath = resolveWin32EnumCacheDllPath(this.tempDir);
  }

  isOcrAvailable(): boolean {
    if (this.platform !== "win32") {
      return false;
    }
    return this.ocrAvailable ?? true;
  }

  async ensureReady(): Promise<boolean> {
    if (this.platform !== "win32") {
      return false;
    }
    if (this.ocrAvailable === true) {
      return true;
    }
    if (this.probePromise) {
      return this.probePromise;
    }

    const promise = this.probeOcrAvailability();
    this.probePromise = promise;
    try {
      return await promise;
    } finally {
      if (this.probePromise === promise) {
        this.probePromise = null;
      }
    }
  }

  private async probeOcrAvailability(): Promise<boolean> {
    try {
      const stdout = await this.runPowerShell(WINDOWS_OCR_PROBE_SCRIPT, {
        timeoutMs: OCR_PROBE_TIMEOUT_MS,
      });
      const parsed: unknown = JSON.parse(stdout.trim());
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        (parsed as Record<string, unknown>).available === true
      ) {
        this.ocrAvailable = true;
        this.lastError = null;
        return true;
      }
      this.ocrAvailable = false;
      const err =
        typeof parsed === "object" &&
        parsed !== null &&
        typeof (parsed as Record<string, unknown>).error === "string"
          ? ((parsed as Record<string, unknown>).error as string)
          : "未安装 Windows OCR 语言包";
      this.lastError = err;
      return false;
    } catch (error) {
      this.ocrAvailable = false;
      this.lastError = error instanceof Error ? error.message : "Windows OCR 检测失败";
      return false;
    }
  }

  async listWindows(excludePid: number): Promise<readonly WindowSnapTarget[]> {
    if (this.platform !== "win32") {
      return [];
    }
    try {
      const stdout = await this.runPowerShell(WINDOWS_ENUM_SCRIPT, {
        timeoutMs: WINDOWS_TIMEOUT_MS,
        env: {
          SNAP_EXCLUDE_PID: String(Math.max(0, Math.round(excludePid))),
          SNAP_WINDOW_ID: "0",
          SNAP_ENUM_CACHE_DLL: this.enumCacheDllPath,
        },
      });
      const trimmed = stdout.trim();
      if (!trimmed) return [];
      const parsed: unknown = JSON.parse(trimmed);
      return parseWindowTargets(extractWindowArray(parsed)).map((target) => ({
        ...target,
        bounds: this.convertPhysicalRectToDip(target.bounds),
      }));
    } catch {
      return [];
    }
  }

  async findWindowById(windowId: number): Promise<WindowSnapTarget | null | undefined> {
    if (this.platform !== "win32") {
      return undefined;
    }
    if (!Number.isSafeInteger(windowId) || windowId <= 0) {
      return null;
    }
    try {
      const stdout = await this.runPowerShell(WINDOWS_ENUM_SCRIPT, {
        timeoutMs: WINDOWS_TIMEOUT_MS,
        env: {
          SNAP_EXCLUDE_PID: "0",
          SNAP_WINDOW_ID: String(Math.round(windowId)),
          SNAP_ENUM_CACHE_DLL: this.enumCacheDllPath,
        },
      });
      const trimmed = stdout.trim();
      if (!trimmed) return null;
      const parsed: unknown = JSON.parse(trimmed);
      const targets = parseWindowTargets(extractWindowArray(parsed));
      const first = targets[0];
      if (!first) return null;
      return {
        ...first,
        bounds: this.convertPhysicalRectToDip(first.bounds),
      };
    } catch {
      return undefined;
    }
  }

  async recognizeImageBuffer(
    pngBuffer: Buffer,
    mode: "smart" | "code" = "smart",
  ): Promise<OcrResult> {
    if (this.platform !== "win32") {
      return {
        ok: false,
        engine: "unavailable",
        fullText: "",
        lines: [],
        error: "Windows OCR is only supported on Windows",
      };
    }

    const ready = await this.ensureReady();
    if (!ready) {
      return {
        ok: false,
        engine: "unavailable",
        fullText: "",
        lines: [],
        error: this.lastError ?? "未检测到可用的 Windows OCR 语言包",
      };
    }

    const tempPngPath = join(this.tempDir, `snap-win-ocr-${randomUUID()}.png`);
    try {
      await writeFile(tempPngPath, pngBuffer);
      const stdout = await this.runPowerShell(WINDOWS_OCR_SCRIPT, {
        timeoutMs: OCR_TIMEOUT_MS,
        env: { SNAP_OCR_IMAGE_PATH: tempPngPath },
      });
      const trimmed = stdout.trim();
      if (!trimmed) {
        return {
          ok: false,
          engine: "windows-ocr",
          fullText: "",
          lines: [],
          error: "Windows OCR 脚本未返回有效结果",
        };
      }
      const parsed: unknown = JSON.parse(trimmed);
      const container = extractOcrContainer(parsed);
      if (!container) {
        const detail =
          typeof parsed === "object" &&
          parsed !== null &&
          typeof (parsed as Record<string, unknown>).error === "string"
            ? ((parsed as Record<string, unknown>).error as string)
            : "Windows OCR 返回了无效的 JSON 结构";
        return {
          ok: false,
          engine: "windows-ocr",
          fullText: "",
          lines: [],
          error: detail,
        };
      }
      const parsedLines = parseOcrLines(container);
      if (container.lines.length > 0 && parsedLines.length !== container.lines.length) {
        return {
          ok: false,
          engine: "windows-ocr",
          fullText: "",
          lines: [],
          error: "Windows OCR 返回了格式无效的识别行数据",
        };
      }
      let qrCodes: readonly QrCodeDetection[] = [];
      try {
        qrCodes = detectQrCodesInPngBuffer(pngBuffer);
      } catch {
        qrCodes = [];
      }
      return buildOcrResult({
        engine: "windows-ocr",
        lines: parsedLines,
        mode,
        qrCodes,
      });
    } catch (error) {
      return {
        ok: false,
        engine: "windows-ocr",
        fullText: "",
        lines: [],
        error: error instanceof Error ? error.message : "Windows OCR 识别失败",
      };
    } finally {
      await unlink(tempPngPath).catch(() => undefined);
    }
  }

  async copyFileToClipboard(filePath: string): Promise<ClipboardFileHelperResult> {
    return copyWindowsFileToClipboard(filePath, {
      platform: this.platform,
      runPowerShell: this.runPowerShell,
    });
  }
}
