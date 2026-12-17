import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TelemetryMouseButton } from "@snap/core";
import { encodePowerShellCommand } from "../../platform/windows-native";

const POWERSHELL_EXECUTABLE = "powershell.exe";
const MAX_KEY_LABEL_LENGTH = 24;

export type WindowsInputMonitorEvent =
  | {
      readonly type: "key";
      readonly key: string;
      readonly isShortcut: boolean;
    }
  | {
      readonly type: "click";
      readonly x: number;
      readonly y: number;
      readonly button: TelemetryMouseButton;
    };

export interface WindowsKeystrokeMonitorSpawnOptions {
  readonly captureKeys: boolean;
  readonly captureClicks: boolean;
  readonly tempDir?: string;
}

export type WindowsKeystrokeMonitorSpawner = (
  options: WindowsKeystrokeMonitorSpawnOptions,
) => ChildProcess;

export interface WindowsKeyEventFormatInput {
  readonly vkCode: number;
  readonly ctrl?: boolean;
  readonly alt?: boolean;
  readonly shift?: boolean;
  readonly win?: boolean;
  readonly char?: string;
}

const BARE_MODIFIER_VK_CODES = new Set<number>([
  0x10, // VK_SHIFT
  0x11, // VK_CONTROL
  0x12, // VK_MENU (Alt)
  0x14, // VK_CAPITAL (CapsLock)
  0x5b, // VK_LWIN
  0x5c, // VK_RWIN
  0x90, // VK_NUMLOCK
  0x91, // VK_SCROLL
  0xa0, // VK_LSHIFT
  0xa1, // VK_RSHIFT
  0xa2, // VK_LCONTROL
  0xa3, // VK_RCONTROL
  0xa4, // VK_LMENU
  0xa5, // VK_RMENU
]);

const SPECIAL_VK_LABELS: Readonly<Record<number, string>> = {
  0x08: "Backspace",
  0x09: "Tab",
  0x0d: "Enter",
  0x1b: "Esc",
  0x20: "Space",
  0x21: "PgUp",
  0x22: "PgDn",
  0x23: "End",
  0x24: "Home",
  0x25: "←",
  0x26: "↑",
  0x27: "→",
  0x28: "↓",
  0x2d: "Ins",
  0x2e: "Del",
  0x70: "F1",
  0x71: "F2",
  0x72: "F3",
  0x73: "F4",
  0x74: "F5",
  0x75: "F6",
  0x76: "F7",
  0x77: "F8",
  0x78: "F9",
  0x79: "F10",
  0x7a: "F11",
  0x7b: "F12",
};

const OEM_VK_LABELS: Readonly<Record<number, string>> = {
  0xba: ";",
  0xbb: "=",
  0xbc: ",",
  0xbd: "-",
  0xbe: ".",
  0xbf: "/",
  0xc0: "`",
  0xdb: "[",
  0xdc: "\\",
  0xdd: "]",
  0xde: "'",
};

function sanitizePrintableChar(raw: string | undefined): string | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  let cleaned = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0x21 && code !== 0x7f) {
      cleaned += raw[i]!;
    }
  }
  return cleaned.length > 0 ? cleaned.toUpperCase() : null;
}

/**
 * Formats a Win32 virtual key + modifier state into a concise Windows-style label
 * (`Ctrl+C`, `Alt+Tab`, `Win+Shift+S`, `Enter`, `↑`, `F5`, etc.).
 * Returns `null` for bare modifier presses or unmapped keys.
 */
export function formatWindowsKeyEvent(
  input: WindowsKeyEventFormatInput,
): { readonly key: string; readonly isShortcut: boolean } | null {
  const vk = Math.trunc(input.vkCode);
  if (!Number.isFinite(vk) || vk <= 0 || BARE_MODIFIER_VK_CODES.has(vk)) {
    return null;
  }

  const ctrl = Boolean(input.ctrl);
  const alt = Boolean(input.alt);
  const shift = Boolean(input.shift);
  const win = Boolean(input.win);
  const hasPrimaryModifier = ctrl || alt || win;

  const special = SPECIAL_VK_LABELS[vk] ?? null;
  let baseKey: string | null = special;

  if (baseKey === null) {
    const mappedVk =
      vk >= 0x41 && vk <= 0x5a
        ? String.fromCharCode(vk)
        : vk >= 0x30 && vk <= 0x39
          ? String.fromCharCode(vk)
          : (OEM_VK_LABELS[vk] ?? null);

    if (hasPrimaryModifier && mappedVk !== null) {
      baseKey = mappedVk;
    } else {
      baseKey = sanitizePrintableChar(input.char) ?? mappedVk;
    }
  }

  if (!baseKey) {
    return null;
  }

  const parts: string[] = [];
  if (ctrl) parts.push("Ctrl");
  if (alt) parts.push("Alt");
  if (shift && (hasPrimaryModifier || special !== null)) parts.push("Shift");
  if (win) parts.push("Win");
  parts.push(baseKey);

  const key = parts.join("+").slice(0, MAX_KEY_LABEL_LENGTH);
  const isShortcut = hasPrimaryModifier || special !== null;
  return { key, isShortcut };
}

/**
 * Parses a single NDJSON line emitted by `SnapWin32InputMonitor`.
 */
export function parseWindowsInputMonitorLine(rawLine: string): WindowsInputMonitorEvent | null {
  const trimmed = rawLine.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const rec = parsed as Record<string, unknown>;
  if (rec.type === "key") {
    if (typeof rec.key !== "string") return null;
    const key = rec.key.trim().slice(0, MAX_KEY_LABEL_LENGTH);
    if (!key) return null;
    return {
      type: "key",
      key,
      isShortcut: Boolean(rec.isShortcut),
    };
  }
  if (rec.type === "click") {
    if (
      typeof rec.x !== "number" ||
      typeof rec.y !== "number" ||
      !Number.isFinite(rec.x) ||
      !Number.isFinite(rec.y)
    ) {
      return null;
    }
    const button: TelemetryMouseButton = rec.button === "right" ? "right" : "left";
    return {
      type: "click",
      x: rec.x,
      y: rec.y,
      button,
    };
  }
  return null;
}

export const SNAP_WIN32_INPUT_MONITOR_CSHARP_SOURCE = String.raw`using System;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

public static class SnapWin32InputMonitor {
  private const int WH_KEYBOARD_LL = 13;
  private const int WH_MOUSE_LL = 14;
  private const int WM_KEYDOWN = 0x0100;
  private const int WM_SYSKEYDOWN = 0x0104;
  private const int WM_LBUTTONDOWN = 0x0201;
  private const int WM_RBUTTONDOWN = 0x0204;
  private const uint WM_QUIT = 0x0012;
  private const uint EM_GETPASSWORDCHAR = 0x00D2;
  private const uint SMTO_ABORTIFHUNG = 0x0002;
  private const int GWL_STYLE = -16;
  private const int ES_PASSWORD = 0x0020;

  private delegate IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam);

  [StructLayout(LayoutKind.Sequential)]
  private struct KBDLLHOOKSTRUCT {
    public uint vkCode;
    public uint scanCode;
    public uint flags;
    public uint time;
    public IntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct POINT {
    public int x;
    public int y;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct MSLLHOOKSTRUCT {
    public POINT pt;
    public uint mouseData;
    public uint flags;
    public uint time;
    public IntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct RECT {
    public int Left;
    public int Top;
    public int Right;
    public int Bottom;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct GUITHREADINFO {
    public int cbSize;
    public int flags;
    public IntPtr hwndActive;
    public IntPtr hwndFocus;
    public IntPtr hwndCapture;
    public IntPtr hwndMenuOwner;
    public IntPtr hwndMoveSize;
    public IntPtr hwndCaret;
    public RECT rcCaret;
  }

  private struct RawInputItem {
    public bool IsClick;
    public int X;
    public int Y;
    public bool IsRightButton;
    public int VkCode;
    public uint ScanCode;
    public bool Ctrl;
    public bool Alt;
    public bool Shift;
    public bool Win;
  }

  [DllImport("user32.dll", SetLastError = true)]
  private static extern IntPtr SetWindowsHookEx(int idHook, HookProc lpfn, IntPtr hMod, uint dwThreadId);

  [DllImport("user32.dll", SetLastError = true)]
  private static extern bool UnhookWindowsHookEx(IntPtr hhk);

  [DllImport("user32.dll")]
  private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  private static extern IntPtr GetModuleHandle(string lpModuleName);

  [DllImport("kernel32.dll")]
  private static extern uint GetCurrentThreadId();

  [DllImport("user32.dll")]
  private static extern bool PostThreadMessage(uint idThread, uint Msg, IntPtr wParam, IntPtr lParam);

  [DllImport("user32.dll")]
  private static extern short GetAsyncKeyState(int vKey);

  [DllImport("user32.dll")]
  private static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

  [DllImport("user32.dll")]
  private static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO lpgui);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern IntPtr SendMessageTimeout(
    IntPtr hWnd,
    uint Msg,
    IntPtr wParam,
    IntPtr lParam,
    uint fuFlags,
    uint uTimeout,
    out IntPtr lpdwResult
  );

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

  [DllImport("user32.dll")]
  private static extern int GetWindowLong(IntPtr hWnd, int nIndex);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int ToUnicode(
    uint wVirtKey,
    uint wScanCode,
    byte[] lpKeyState,
    [Out] StringBuilder pwszBuff,
    int cchBuff,
    uint wFlags
  );

  [DllImport("user32.dll")]
  private static extern bool SetProcessDPIAware();

  [DllImport("user32.dll")]
  private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

  private static IntPtr _kbHook = IntPtr.Zero;
  private static IntPtr _mouseHook = IntPtr.Zero;
  private static HookProc _kbProc;
  private static HookProc _mouseProc;
  private static readonly ConcurrentQueue<RawInputItem> _queue = new ConcurrentQueue<RawInputItem>();
  private static readonly AutoResetEvent _signal = new AutoResetEvent(false);
  private static volatile bool _stopping = false;
  private static PropertyInfo _uiaFocusedProp;
  private static PropertyInfo _uiaCurrentProp;
  private static PropertyInfo _uiaIsPasswordProp;

  private static void InitDpiAwareness() {
    try {
      SetProcessDpiAwarenessContext(new IntPtr(-4));
    } catch {
      try {
        SetProcessDPIAware();
      } catch {
      }
    }
  }

  private static void InitUiaReflection() {
    try {
      Assembly asm = Assembly.Load("UIAutomationClient, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35");
      if (asm == null) return;
      Type elemType = asm.GetType("System.Windows.Automation.AutomationElement");
      if (elemType == null) return;
      _uiaFocusedProp = elemType.GetProperty("FocusedElement", BindingFlags.Public | BindingFlags.Static);
      _uiaCurrentProp = elemType.GetProperty("Current", BindingFlags.Public | BindingFlags.Instance);
      if (_uiaCurrentProp != null) {
        _uiaIsPasswordProp = _uiaCurrentProp.PropertyType.GetProperty("IsPassword", BindingFlags.Public | BindingFlags.Instance);
      }
    } catch {
    }
  }

  private static bool IsKeyDown(int vk) {
    return (GetAsyncKeyState(vk) & 0x8000) != 0;
  }

  private static bool IsBareModifier(int vk) {
    switch (vk) {
      case 0x10: case 0x11: case 0x12: case 0x14:
      case 0x5B: case 0x5C: case 0x90: case 0x91:
      case 0xA0: case 0xA1: case 0xA2: case 0xA3: case 0xA4: case 0xA5:
        return true;
      default:
        return false;
    }
  }

  private static string SpecialKeyLabel(int vk) {
    switch (vk) {
      case 0x08: return "Backspace";
      case 0x09: return "Tab";
      case 0x0D: return "Enter";
      case 0x1B: return "Esc";
      case 0x20: return "Space";
      case 0x21: return "PgUp";
      case 0x22: return "PgDn";
      case 0x23: return "End";
      case 0x24: return "Home";
      case 0x25: return "\u2190";
      case 0x26: return "\u2191";
      case 0x27: return "\u2192";
      case 0x28: return "\u2193";
      case 0x2D: return "Ins";
      case 0x2E: return "Del";
      case 0x70: return "F1";
      case 0x71: return "F2";
      case 0x72: return "F3";
      case 0x73: return "F4";
      case 0x74: return "F5";
      case 0x75: return "F6";
      case 0x76: return "F7";
      case 0x77: return "F8";
      case 0x78: return "F9";
      case 0x79: return "F10";
      case 0x7A: return "F11";
      case 0x7B: return "F12";
      default: return null;
    }
  }

  private static string OemKeyLabel(int vk) {
    switch (vk) {
      case 0xBA: return ";";
      case 0xBB: return "=";
      case 0xBC: return ",";
      case 0xBD: return "-";
      case 0xBE: return ".";
      case 0xBF: return "/";
      case 0xC0: return "\u0060";
      case 0xDB: return "[";
      case 0xDC: return "\\";
      case 0xDD: return "]";
      case 0xDE: return "'";
      default: return null;
    }
  }

  private static bool IsFocusedControlPassword() {
    try {
      IntPtr fg = GetForegroundWindow();
      if (fg != IntPtr.Zero) {
        uint pid;
        uint tid = GetWindowThreadProcessId(fg, out pid);
        IntPtr focusHwnd = fg;
        if (tid != 0) {
          GUITHREADINFO info = new GUITHREADINFO();
          info.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
          if (GetGUIThreadInfo(tid, ref info) && info.hwndFocus != IntPtr.Zero) {
            focusHwnd = info.hwndFocus;
          }
        }
        IntPtr pwRes;
        if (SendMessageTimeout(focusHwnd, EM_GETPASSWORDCHAR, IntPtr.Zero, IntPtr.Zero, SMTO_ABORTIFHUNG, 25, out pwRes) != IntPtr.Zero) {
          if (pwRes != IntPtr.Zero) return true;
        }
        int style = GetWindowLong(focusHwnd, GWL_STYLE);
        if ((style & ES_PASSWORD) != 0) {
          StringBuilder cls = new StringBuilder(64);
          if (GetClassName(focusHwnd, cls, cls.Capacity) > 0 &&
              string.Equals(cls.ToString(), "Edit", StringComparison.OrdinalIgnoreCase)) {
            return true;
          }
        }
      }
    } catch {
    }

    try {
      if (_uiaFocusedProp != null && _uiaCurrentProp != null && _uiaIsPasswordProp != null) {
        object focused = _uiaFocusedProp.GetValue(null, null);
        if (focused != null) {
          object current = _uiaCurrentProp.GetValue(focused, null);
          if (current != null) {
            object isPw = _uiaIsPasswordProp.GetValue(current, null);
            if (isPw is bool && (bool)isPw) return true;
          }
        }
      }
    } catch {
    }
    return false;
  }

  private static string ResolveUnicodeChar(int vk, uint scanCode, bool shift) {
    try {
      byte[] state = new byte[256];
      if (shift) state[0x10] = 0x80;
      StringBuilder sb = new StringBuilder(4);
      int count = ToUnicode((uint)vk, scanCode, state, sb, sb.Capacity, 0);
      if (count > 0) {
        StringBuilder clean = new StringBuilder();
        for (int i = 0; i < sb.Length; i++) {
          char ch = sb[i];
          if (ch >= 0x21 && ch != 0x7F) clean.Append(char.ToUpperInvariant(ch));
        }
        if (clean.Length > 0) return clean.ToString();
      }
    } catch {
    }
    return null;
  }

  private static string EscapeJson(string value) {
    StringBuilder sb = new StringBuilder(value.Length + 4);
    for (int i = 0; i < value.Length; i++) {
      char c = value[i];
      if (c == '\\') sb.Append("\\\\");
      else if (c == '"') sb.Append("\\\"");
      else if (c >= 0x20) sb.Append(c);
    }
    return sb.ToString();
  }

  private static IntPtr KeyboardCallback(int nCode, IntPtr wParam, IntPtr lParam) {
    if (nCode >= 0 && !_stopping) {
      int msg = wParam.ToInt32();
      if (msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN) {
        KBDLLHOOKSTRUCT data = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
        int vk = (int)data.vkCode;
        if (!IsBareModifier(vk)) {
          _queue.Enqueue(new RawInputItem {
            IsClick = false,
            VkCode = vk,
            ScanCode = data.scanCode,
            Ctrl = IsKeyDown(0x11),
            Alt = IsKeyDown(0x12),
            Shift = IsKeyDown(0x10),
            Win = IsKeyDown(0x5B) || IsKeyDown(0x5C)
          });
          _signal.Set();
        }
      }
    }
    return CallNextHookEx(_kbHook, nCode, wParam, lParam);
  }

  private static IntPtr MouseCallback(int nCode, IntPtr wParam, IntPtr lParam) {
    if (nCode >= 0 && !_stopping) {
      int msg = wParam.ToInt32();
      if (msg == WM_LBUTTONDOWN || msg == WM_RBUTTONDOWN) {
        MSLLHOOKSTRUCT data = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
        _queue.Enqueue(new RawInputItem {
          IsClick = true,
          X = data.pt.x,
          Y = data.pt.y,
          IsRightButton = msg == WM_RBUTTONDOWN
        });
        _signal.Set();
      }
    }
    return CallNextHookEx(_mouseHook, nCode, wParam, lParam);
  }

  private static void WorkerLoop() {
    InitUiaReflection();
    while (!_stopping) {
      RawInputItem item;
      while (_queue.TryDequeue(out item)) {
        if (_stopping) break;
        if (item.IsClick) {
          string btn = item.IsRightButton ? "right" : "left";
          Console.Out.WriteLine("{\"type\":\"click\",\"x\":" + item.X + ",\"y\":" + item.Y + ",\"button\":\"" + btn + "\"}");
          Console.Out.Flush();
          continue;
        }

        bool hasPrimary = item.Ctrl || item.Alt || item.Win;
        string special = SpecialKeyLabel(item.VkCode);
        bool isShortcut = hasPrimary || special != null;
        if (!isShortcut && IsFocusedControlPassword()) {
          continue;
        }

        string baseKey = special;
        if (baseKey == null) {
          string mapped = null;
          if ((item.VkCode >= 0x41 && item.VkCode <= 0x5A) || (item.VkCode >= 0x30 && item.VkCode <= 0x39)) {
            mapped = ((char)item.VkCode).ToString();
          } else {
            mapped = OemKeyLabel(item.VkCode);
          }
          if (hasPrimary && mapped != null) {
            baseKey = mapped;
          } else {
            baseKey = ResolveUnicodeChar(item.VkCode, item.ScanCode, item.Shift) ?? mapped;
          }
        }
        if (string.IsNullOrEmpty(baseKey)) continue;

        StringBuilder label = new StringBuilder();
        if (item.Ctrl) label.Append("Ctrl+");
        if (item.Alt) label.Append("Alt+");
        if (item.Shift && (hasPrimary || special != null)) label.Append("Shift+");
        if (item.Win) label.Append("Win+");
        label.Append(baseKey);
        string finalLabel = label.ToString();
        if (finalLabel.Length > 24) finalLabel = finalLabel.Substring(0, 24);
        Console.Out.WriteLine("{\"type\":\"key\",\"key\":\"" + EscapeJson(finalLabel) + "\",\"isShortcut\":" + (isShortcut ? "true" : "false") + "}");
        Console.Out.Flush();
      }
      _signal.WaitOne(100);
    }
  }

  public static void Run(bool captureKeys, bool captureClicks) {
    if (!captureKeys && !captureClicks) return;
    InitDpiAwareness();
    uint mainThreadId = GetCurrentThreadId();
    IntPtr mod = IntPtr.Zero;
    using (Process curProc = Process.GetCurrentProcess()) {
      using (ProcessModule curMod = curProc.MainModule) {
        mod = GetModuleHandle(curMod != null ? curMod.ModuleName : null);
      }
    }

    Thread worker = new Thread(WorkerLoop);
    worker.IsBackground = true;
    worker.Start();

    // Orphan guard: exit immediately when parent closes stdin or terminates unexpectedly.
    Thread stdinGuard = new Thread(() => {
      try {
        while (Console.In.Read() != -1) {
        }
      } catch {
      }
      _stopping = true;
      _signal.Set();
      try {
        Application.ExitThread();
      } catch {
      }
      PostThreadMessage(mainThreadId, WM_QUIT, IntPtr.Zero, IntPtr.Zero);
      Thread.Sleep(400);
      Environment.Exit(0);
    });
    stdinGuard.IsBackground = true;
    stdinGuard.Start();

    try {
      if (captureKeys) {
        _kbProc = KeyboardCallback;
        _kbHook = SetWindowsHookEx(WH_KEYBOARD_LL, _kbProc, mod, 0);
      }
      if (captureClicks) {
        _mouseProc = MouseCallback;
        _mouseHook = SetWindowsHookEx(WH_MOUSE_LL, _mouseProc, mod, 0);
      }
      Application.Run();
    } finally {
      _stopping = true;
      _signal.Set();
      if (_kbHook != IntPtr.Zero) {
        UnhookWindowsHookEx(_kbHook);
        _kbHook = IntPtr.Zero;
      }
      if (_mouseHook != IntPtr.Zero) {
        UnhookWindowsHookEx(_mouseHook);
        _mouseHook = IntPtr.Zero;
      }
    }
  }
}`;

export function computeWin32InputMonitorSourceHash(
  source: string = SNAP_WIN32_INPUT_MONITOR_CSHARP_SOURCE,
): string {
  return createHash("sha256").update(source).digest("hex").slice(0, 12);
}

export function resolveWin32InputMonitorCacheDllPath(
  tempDir: string,
  source: string = SNAP_WIN32_INPUT_MONITOR_CSHARP_SOURCE,
): string {
  return join(tempDir, `snap-win32-input-${computeWin32InputMonitorSourceHash(source)}.dll`);
}

export const WINDOWS_INPUT_MONITOR_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "$OutputEncoding = [System.Text.Encoding]::UTF8",
  "Add-Type -AssemblyName System.Windows.Forms",
  "",
  "$snapInputSource = @'",
  SNAP_WIN32_INPUT_MONITOR_CSHARP_SOURCE,
  "'@",
  "",
  "$dllPath = $env:SNAP_INPUT_CACHE_DLL",
  "$loaded = $false",
  "if ($dllPath -and (Test-Path -LiteralPath $dllPath -PathType Leaf)) {",
  "  try {",
  "    [void][System.Reflection.Assembly]::LoadFrom($dllPath)",
  "    if ($null -ne ('SnapWin32InputMonitor' -as [type])) {",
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
  "      $tmpDll = Join-Path $cacheDir ('snap-win32-input-' + [Guid]::NewGuid().ToString('N') + '.tmp.dll')",
  "      Add-Type -TypeDefinition $snapInputSource -ReferencedAssemblies @('System.Windows.Forms') -OutputAssembly $tmpDll",
  "      try {",
  "        Move-Item -LiteralPath $tmpDll -Destination $dllPath -Force",
  "      } catch {",
  "        # Another process may have raced or locked $dllPath; try loading $dllPath below",
  "      }",
  "      if (Test-Path -LiteralPath $dllPath -PathType Leaf) {",
  "        [void][System.Reflection.Assembly]::LoadFrom($dllPath)",
  "        if ($null -ne ('SnapWin32InputMonitor' -as [type])) {",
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
  "  Add-Type -TypeDefinition $snapInputSource -ReferencedAssemblies @('System.Windows.Forms')",
  "}",
  "",
  "$captureKeys = $env:SNAP_CAPTURE_KEYS -eq '1'",
  "$captureClicks = $env:SNAP_CAPTURE_CLICKS -eq '1'",
  "[SnapWin32InputMonitor]::Run($captureKeys, $captureClicks)",
].join("\n");

export function createDefaultWindowsKeystrokeMonitorSpawner(
  spawnFn: typeof spawn = spawn,
  defaultTempDir: string = tmpdir(),
): WindowsKeystrokeMonitorSpawner {
  return (options) => {
    const cacheDllPath = resolveWin32InputMonitorCacheDllPath(options.tempDir ?? defaultTempDir);
    return spawnFn(
      POWERSHELL_EXECUTABLE,
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-STA",
        "-EncodedCommand",
        encodePowerShellCommand(WINDOWS_INPUT_MONITOR_SCRIPT),
      ],
      {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: {
          ...process.env,
          SNAP_INPUT_CACHE_DLL: cacheDllPath,
          SNAP_CAPTURE_KEYS: options.captureKeys ? "1" : "0",
          SNAP_CAPTURE_CLICKS: options.captureClicks ? "1" : "0",
        },
      },
    );
  };
}

export interface WindowsInputMonitorHandle {
  readonly child: ChildProcess;
  stop(): void;
}

export function startWindowsInputMonitor(
  spawner: WindowsKeystrokeMonitorSpawner,
  options: WindowsKeystrokeMonitorSpawnOptions,
  onEvent: (event: WindowsInputMonitorEvent) => void,
): WindowsInputMonitorHandle {
  const child = spawner(options);
  let stopped = false;
  let lineBuf = "";

  // Absorb EPIPE / broken pipe errors on stdin if monitor exits early
  child.stdin?.on("error", () => undefined);
  child.on("error", () => undefined);

  const handleChunk = (chunk: string | Buffer): void => {
    if (stopped) return;
    lineBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    const lines = lineBuf.split(/\r?\n/);
    lineBuf = lines.pop() ?? "";
    for (const line of lines) {
      const event = parseWindowsInputMonitorLine(line);
      if (event) {
        try {
          onEvent(event);
        } catch {
          // Isolate listener errors
        }
      }
    }
  };

  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", handleChunk);

  return {
    child,
    stop(): void {
      if (stopped) return;
      stopped = true;
      child.stdout?.off("data", handleChunk);
      const stdin = child.stdin;
      if (stdin && !stdin.destroyed && !stdin.writableEnded) {
        try {
          stdin.end();
        } catch {
          // Ignore close failure
        }
      }
    },
  };
}
