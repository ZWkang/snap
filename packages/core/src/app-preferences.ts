import type { SensitiveCategory } from "./privacy";
import { FRAME_PRESETS, type FramePresetId } from "./scene";

export type AppThemePreference = "light" | "dark" | "system";
export type SettingsTabId =
  | "general"
  | "shortcuts"
  | "capture"
  | "recording"
  | "storage"
  | "integrations";
export type OcrMode = "smart" | "code";
export type RedactStyle = "solid" | "mosaic" | "blur";
export type PinWheelMode = "zoom" | "opacity";
export type WindowSnapClickBehavior = "select" | "instant-copy";
export type ImageExportFormat = "png" | "jpeg";
export type ImageExportScale = "original" | "1x" | "ai-1568";

export const ALLOWED_IMAGE_RETENTION_DAYS = [7, 30, 90, 0] as const;
export const ALLOWED_IMAGE_RETENTION_MAX_ITEMS = [100, 300, 500, 1000] as const;
export const ALLOWED_EXPORT_QUALITIES = [75, 85, 92] as const;
export const ALLOWED_EXPORT_SCALES: readonly ImageExportScale[] = [
  "original",
  "1x",
  "ai-1568",
] as const;
export const DEFAULT_EXPORT_QUALITY = 92;

export const ALL_SENSITIVE_CATEGORIES: readonly SensitiveCategory[] = [
  "api-key",
  "jwt",
  "private-key",
  "env-secret",
  "email",
  "phone",
  "ipv4",
] as const;

export const DEFAULT_ENABLED_PRIVACY_CATEGORIES: readonly SensitiveCategory[] = [
  "api-key",
  "jwt",
  "private-key",
  "env-secret",
  "email",
  "phone",
] as const;

export const DEFAULT_APP_HOTKEYS = {
  area: "Control+Shift+A",
  fullscreen: "Control+Shift+F",
  ocr: "Control+Shift+O",
  scroll: "Control+Shift+S",
  repeatLast: "Control+Shift+R",
  record: "Control+Shift+V",
  pinClipboard: "Control+Shift+P",
  togglePins: "Control+Shift+H",
  togglePinClickThrough: "Control+Shift+T",
  openLibrary: "Control+Shift+L",
  pauseResume: "Control+Shift+K",
  markHighlight: "Control+Shift+M",
  discard: "Control+Shift+X",
} as const;

export type AppHotkeyId = keyof typeof DEFAULT_APP_HOTKEYS;

export type AppHotkeysConfig = {
  readonly [K in AppHotkeyId]: string;
};

export interface AppPreferences {
  readonly theme: AppThemePreference;
  readonly launchAtLogin: boolean;
  readonly silentMenuBarOnLaunch: boolean;
  readonly showPreviewChip: boolean;
  readonly hotkeys: AppHotkeysConfig;
  readonly windowSnapClickBehavior: WindowSnapClickBehavior;
  readonly autoCopyOnCapture: boolean;
  readonly autoSaveToFolder: boolean;
  readonly saveDirectory: string | null;
  readonly fileNameTemplate: string;
  readonly exportFormat: ImageExportFormat;
  readonly exportQuality: number;
  readonly exportScale: ImageExportScale;
  readonly imageRetentionDays: number;
  readonly imageRetentionMaxItems: number;
  readonly defaultFramePreset: FramePresetId;
  readonly defaultPinOpacity: number;
  readonly pinWheelMode: PinWheelMode;
  readonly defaultOcrMode: OcrMode;
  readonly defaultRedactStyle: RedactStyle;
  readonly remindBurnInRedactions: boolean;
  readonly enabledPrivacyCategories: readonly SensitiveCategory[];
  readonly elementSnapEnabled: boolean;
  readonly cliSocketEnabled: boolean;
  readonly urlSchemeEnabled: boolean;
  readonly postExportHookEnabled: boolean;
  readonly postExportHookCommand: string;
  readonly postExportHookArgs: readonly string[];
  readonly postExportHookTimeoutMs: number;
}

export interface AppPreferencesPatch extends Partial<Omit<AppPreferences, "hotkeys">> {
  readonly hotkeys?: Partial<AppHotkeysConfig>;
}

export const DEFAULT_APP_PREFERENCES: AppPreferences = {
  theme: "system",
  launchAtLogin: false,
  silentMenuBarOnLaunch: false,
  showPreviewChip: true,
  hotkeys: { ...DEFAULT_APP_HOTKEYS },
  windowSnapClickBehavior: "select",
  autoCopyOnCapture: true,
  autoSaveToFolder: false,
  saveDirectory: null,
  fileNameTemplate: "snap-{yyyyMMdd}-{HHmmss}",
  exportFormat: "png",
  exportQuality: DEFAULT_EXPORT_QUALITY,
  exportScale: "original",
  imageRetentionDays: 30,
  imageRetentionMaxItems: 500,
  defaultFramePreset: "none",
  defaultPinOpacity: 1,
  pinWheelMode: "zoom",
  defaultOcrMode: "smart",
  defaultRedactStyle: "solid",
  remindBurnInRedactions: true,
  enabledPrivacyCategories: [...DEFAULT_ENABLED_PRIVACY_CATEGORIES],
  elementSnapEnabled: true,
  cliSocketEnabled: true,
  urlSchemeEnabled: true,
  postExportHookEnabled: false,
  postExportHookCommand: "",
  postExportHookArgs: [],
  postExportHookTimeoutMs: 15_000,
};

const VALID_MODIFIERS = new Set([
  "Command",
  "Cmd",
  "Control",
  "Ctrl",
  "CommandOrControl",
  "CmdOrCtrl",
  "Alt",
  "Option",
  "AltGr",
  "Shift",
  "Super",
  "Meta",
]);

const VALID_KEYS = new Set([
  ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ".split(""),
  ..."0123456789".split(""),
  "F1",
  "F2",
  "F3",
  "F4",
  "F5",
  "F6",
  "F7",
  "F8",
  "F9",
  "F10",
  "F11",
  "F12",
  "Space",
  "Tab",
  "Backspace",
  "Delete",
  "Return",
  "Enter",
  "Up",
  "Down",
  "Left",
  "Right",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "Plus",
  "Minus",
  "Equal",
  "[",
  "]",
  ";",
  "'",
  ",",
  ".",
  "/",
  "\\",
  "`",
]);

const MODIFIER_CANONICAL: Readonly<Record<string, string>> = {
  cmd: "Command",
  command: "Command",
  meta: "Command",
  super: "Command",
  cmdorctrl: "CommandOrControl",
  commandorcontrol: "CommandOrControl",
  ctrl: "Control",
  control: "Control",
  alt: "Alt",
  option: "Alt",
  shift: "Shift",
};

const MODIFIER_ORDER = ["Control", "Alt", "Shift", "Command", "CommandOrControl"] as const;

const MODIFIER_GLYPH: Readonly<Record<string, string>> = {
  Control: "⌃",
  Ctrl: "⌃",
  Alt: "⌥",
  Option: "⌥",
  Shift: "⇧",
  Command: "⌘",
  Cmd: "⌘",
  CommandOrControl: "⌘",
  CmdOrCtrl: "⌘",
  Super: "⌘",
  Meta: "⌘",
};

const KEY_GLYPH: Readonly<Record<string, string>> = {
  Space: "Space",
  Return: "↵",
  Enter: "↵",
  Backspace: "⌫",
  Delete: "⌦",
  Tab: "⇥",
  Up: "↑",
  Down: "↓",
  Left: "←",
  Right: "→",
};

const SENSITIVE_CATEGORY_SET = new Set<string>(ALL_SENSITIVE_CATEGORIES);
const ALLOWED_PIN_OPACITIES = [1, 0.85, 0.7] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates and canonicalizes an Electron globalShortcut accelerator string.
 * Requires at least one modifier key plus one non-modifier key.
 */
export function normalizeAccelerator(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const parts = trimmed
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length < 2) return null;

  const mods = new Set<string>();
  let mainKey: string | null = null;

  for (const part of parts) {
    const lower = part.toLowerCase();
    const mappedMod = MODIFIER_CANONICAL[lower];
    if (mappedMod) {
      mods.add(mappedMod);
      continue;
    }
    if (VALID_MODIFIERS.has(part)) {
      mods.add(part);
      continue;
    }
    if (mainKey !== null) {
      return null;
    }
    const upperSingle = part.length === 1 ? part.toUpperCase() : part;
    const upperFn = /^f([1-9]|1[0-2])$/i.test(part) ? part.toUpperCase() : upperSingle;
    if (VALID_KEYS.has(upperFn)) {
      mainKey = upperFn;
    } else {
      return null;
    }
  }

  if (mods.size === 0 || !mainKey) return null;

  const orderedMods = MODIFIER_ORDER.filter((m) => mods.has(m));
  for (const m of mods) {
    if (!orderedMods.includes(m as (typeof MODIFIER_ORDER)[number])) {
      orderedMods.push(m as (typeof MODIFIER_ORDER)[number]);
    }
  }
  return [...orderedMods, mainKey].join("+");
}

/**
 * Formats an Electron accelerator (e.g. `Control+Shift+A`) as compact macOS glyphs (`⌃⇧A`).
 */
export function formatAcceleratorMac(accelerator: string): string {
  const parts = accelerator
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.map((part) => MODIFIER_GLYPH[part] ?? KEY_GLYPH[part] ?? part).join("");
}

export function normalizeAppHotkeys(
  raw: unknown,
  base: AppHotkeysConfig = DEFAULT_APP_HOTKEYS,
): AppHotkeysConfig {
  if (!isRecord(raw)) return base;
  const next: Record<AppHotkeyId, string> = { ...base };
  for (const key of Object.keys(DEFAULT_APP_HOTKEYS) as AppHotkeyId[]) {
    if (key in raw) {
      const normalized = normalizeAccelerator(raw[key]);
      if (normalized) {
        next[key] = normalized;
      }
    }
  }
  return next;
}

function normalizeTheme(value: unknown, fallback: AppThemePreference): AppThemePreference {
  return value === "light" || value === "dark" || value === "system" ? value : fallback;
}

function normalizeOcrMode(value: unknown, fallback: OcrMode): OcrMode {
  return value === "smart" || value === "code" ? value : fallback;
}

function normalizeRedactStyle(value: unknown, fallback: RedactStyle): RedactStyle {
  return value === "solid" || value === "mosaic" || value === "blur" ? value : fallback;
}

function normalizePinWheelMode(value: unknown, fallback: PinWheelMode): PinWheelMode {
  return value === "zoom" || value === "opacity" ? value : fallback;
}

function normalizeWindowSnapClickBehavior(
  value: unknown,
  fallback: WindowSnapClickBehavior,
): WindowSnapClickBehavior {
  return value === "select" || value === "instant-copy" ? value : fallback;
}

function normalizeImageExportFormat(
  value: unknown,
  fallback: ImageExportFormat,
): ImageExportFormat {
  return value === "png" || value === "jpeg" ? value : fallback;
}

function normalizeImageExportScale(value: unknown, fallback: ImageExportScale): ImageExportScale {
  return value === "original" || value === "1x" || value === "ai-1568" ? value : fallback;
}

function normalizeExportQuality(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(100, Math.max(60, Math.round(value)));
}

function normalizeImageRetentionDays(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const rounded = Math.round(value);
  return (ALLOWED_IMAGE_RETENTION_DAYS as readonly number[]).includes(rounded) ? rounded : fallback;
}

function normalizeImageRetentionMaxItems(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const rounded = Math.round(value);
  return (ALLOWED_IMAGE_RETENTION_MAX_ITEMS as readonly number[]).includes(rounded)
    ? rounded
    : fallback;
}

function normalizePinOpacity(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  let closest: number = ALLOWED_PIN_OPACITIES[0];
  let bestDiff = Math.abs(value - closest);
  for (const candidate of ALLOWED_PIN_OPACITIES) {
    const diff = Math.abs(value - candidate);
    if (diff < bestDiff) {
      closest = candidate;
      bestDiff = diff;
    }
  }
  return closest;
}

function normalizeFramePreset(value: unknown, fallback: FramePresetId): FramePresetId {
  return typeof value === "string" && value in FRAME_PRESETS ? (value as FramePresetId) : fallback;
}

function normalizeSaveDirectory(value: unknown, fallback: string | null): string | null {
  if (value === null) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return fallback;
}

function stripControlChars(input: string): string {
  let out = "";
  for (const ch of input) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x20 && code !== 0x7f) {
      out += ch;
    }
  }
  return out;
}

function normalizeFileNameTemplate(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const cleaned = stripControlChars(value)
    .trim()
    .replace(/[/\\:*?"<>|]/g, "-");
  return cleaned.length > 0 ? Array.from(cleaned).slice(0, 80).join("") : fallback;
}

function normalizePrivacyCategories(
  value: unknown,
  fallback: readonly SensitiveCategory[],
): readonly SensitiveCategory[] {
  if (!Array.isArray(value)) return fallback;
  const seen = new Set<SensitiveCategory>();
  const result: SensitiveCategory[] = [];
  for (const entry of value) {
    if (typeof entry === "string" && SENSITIVE_CATEGORY_SET.has(entry)) {
      const cat = entry as SensitiveCategory;
      if (!seen.has(cat)) {
        seen.add(cat);
        result.push(cat);
      }
    }
  }
  return result;
}

function normalizePostExportHookCommand(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  return Array.from(stripControlChars(value).trim()).slice(0, 512).join("");
}

function normalizePostExportHookArgs(
  value: unknown,
  fallback: readonly string[],
): readonly string[] {
  if (!Array.isArray(value)) return fallback;
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const cleaned = Array.from(stripControlChars(entry)).slice(0, 256).join("");
    out.push(cleaned);
    if (out.length >= 32) break;
  }
  return out;
}

function normalizePostExportHookTimeoutMs(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(1_000, Math.min(60_000, Math.round(value)));
}

export function normalizeAppPreferences(
  raw: unknown,
  base: AppPreferences = DEFAULT_APP_PREFERENCES,
): AppPreferences {
  if (!isRecord(raw)) return base;
  return {
    theme: normalizeTheme(raw.theme, base.theme),
    launchAtLogin: typeof raw.launchAtLogin === "boolean" ? raw.launchAtLogin : base.launchAtLogin,
    silentMenuBarOnLaunch:
      typeof raw.silentMenuBarOnLaunch === "boolean"
        ? raw.silentMenuBarOnLaunch
        : base.silentMenuBarOnLaunch,
    showPreviewChip:
      typeof raw.showPreviewChip === "boolean" ? raw.showPreviewChip : base.showPreviewChip,
    hotkeys: normalizeAppHotkeys(raw.hotkeys, base.hotkeys),
    windowSnapClickBehavior: normalizeWindowSnapClickBehavior(
      raw.windowSnapClickBehavior,
      base.windowSnapClickBehavior,
    ),
    autoCopyOnCapture:
      typeof raw.autoCopyOnCapture === "boolean" ? raw.autoCopyOnCapture : base.autoCopyOnCapture,
    autoSaveToFolder:
      typeof raw.autoSaveToFolder === "boolean" ? raw.autoSaveToFolder : base.autoSaveToFolder,
    saveDirectory:
      "saveDirectory" in raw
        ? normalizeSaveDirectory(raw.saveDirectory, base.saveDirectory)
        : base.saveDirectory,
    fileNameTemplate: normalizeFileNameTemplate(raw.fileNameTemplate, base.fileNameTemplate),
    exportFormat: normalizeImageExportFormat(raw.exportFormat, base.exportFormat),
    exportQuality: normalizeExportQuality(raw.exportQuality, base.exportQuality),
    exportScale: normalizeImageExportScale(raw.exportScale, base.exportScale),
    imageRetentionDays: normalizeImageRetentionDays(
      raw.imageRetentionDays,
      base.imageRetentionDays,
    ),
    imageRetentionMaxItems: normalizeImageRetentionMaxItems(
      raw.imageRetentionMaxItems,
      base.imageRetentionMaxItems,
    ),
    defaultFramePreset: normalizeFramePreset(raw.defaultFramePreset, base.defaultFramePreset),
    defaultPinOpacity: normalizePinOpacity(raw.defaultPinOpacity, base.defaultPinOpacity),
    pinWheelMode: normalizePinWheelMode(raw.pinWheelMode, base.pinWheelMode),
    defaultOcrMode: normalizeOcrMode(raw.defaultOcrMode, base.defaultOcrMode),
    defaultRedactStyle: normalizeRedactStyle(raw.defaultRedactStyle, base.defaultRedactStyle),
    remindBurnInRedactions:
      typeof raw.remindBurnInRedactions === "boolean"
        ? raw.remindBurnInRedactions
        : base.remindBurnInRedactions,
    enabledPrivacyCategories: normalizePrivacyCategories(
      raw.enabledPrivacyCategories,
      base.enabledPrivacyCategories,
    ),
    elementSnapEnabled:
      typeof raw.elementSnapEnabled === "boolean"
        ? raw.elementSnapEnabled
        : base.elementSnapEnabled,
    cliSocketEnabled:
      typeof raw.cliSocketEnabled === "boolean" ? raw.cliSocketEnabled : base.cliSocketEnabled,
    urlSchemeEnabled:
      typeof raw.urlSchemeEnabled === "boolean" ? raw.urlSchemeEnabled : base.urlSchemeEnabled,
    postExportHookEnabled:
      typeof raw.postExportHookEnabled === "boolean"
        ? raw.postExportHookEnabled
        : base.postExportHookEnabled,
    postExportHookCommand: normalizePostExportHookCommand(
      raw.postExportHookCommand,
      base.postExportHookCommand,
    ),
    postExportHookArgs: normalizePostExportHookArgs(
      raw.postExportHookArgs,
      base.postExportHookArgs,
    ),
    postExportHookTimeoutMs: normalizePostExportHookTimeoutMs(
      raw.postExportHookTimeoutMs,
      base.postExportHookTimeoutMs,
    ),
  };
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export interface FormatCaptureFileNameOptions {
  readonly appName?: string | null;
  readonly format?: ImageExportFormat;
}

function sanitizeAppNameToken(appName: string | null | undefined): string {
  if (typeof appName !== "string") return "";
  const sanitized = stripControlChars(appName)
    .trim()
    .replace(/[/\\:*?"<>|\s]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "");
  return Array.from(sanitized)
    .slice(0, 32)
    .join("")
    .replace(/^[-._]+|[-._]+$/g, "");
}

/**
 * Expands `{yyyyMMdd}`, `{HHmmss}`, `{yyyy}`, `{MM}`, `{dd}`, `{HH}`, `{mm}`, `{ss}`, and `{app}`
 * tokens and ensures a safe `.png` / `.jpg` filename without path separators.
 */
export function formatCaptureFileName(
  template: string,
  now: Date = new Date(),
  options: FormatCaptureFileNameOptions = {},
): string {
  const yyyy = String(now.getFullYear());
  const MM = pad2(now.getMonth() + 1);
  const dd = pad2(now.getDate());
  const HH = pad2(now.getHours());
  const mm = pad2(now.getMinutes());
  const ss = pad2(now.getSeconds());
  const appSlug = sanitizeAppNameToken(options.appName);
  const ext = options.format === "jpeg" ? "jpg" : "png";

  const safeTemplate = normalizeFileNameTemplate(
    template,
    DEFAULT_APP_PREFERENCES.fileNameTemplate,
  );
  let expanded = safeTemplate
    .replaceAll("{yyyyMMdd}", `${yyyy}${MM}${dd}`)
    .replaceAll("{HHmmss}", `${HH}${mm}${ss}`)
    .replaceAll("{yyyy}", yyyy)
    .replaceAll("{MM}", MM)
    .replaceAll("{dd}", dd)
    .replaceAll("{HH}", HH)
    .replaceAll("{mm}", mm)
    .replaceAll("{ss}", ss);

  if (appSlug) {
    expanded = expanded.replaceAll("{app}", () => appSlug);
  } else {
    // Collapse dangling separators around an empty `{app}` token so `snap-{app}-{yyyyMMdd}` -> `snap-20261217`
    expanded = expanded
      .replace(/[-_\s]*\{app\}[-_\s]*/g, (match) => {
        const hasLeading = /^[-_\s]/.test(match);
        const hasTrailing = /[-_\s]$/.test(match);
        if (hasLeading && hasTrailing) {
          return match[0] ?? "-";
        }
        return "";
      })
      .replaceAll("{app}", "");
  }

  expanded = expanded.replace(/[/\\:*?"<>|]/g, "-");

  const trimmed = expanded.replace(/\.(png|jpe?g)$/i, "").trim();
  const baseName =
    trimmed && trimmed !== "." && trimmed !== ".."
      ? trimmed
      : `snap-${yyyy}${MM}${dd}-${HH}${mm}${ss}`;
  return `${baseName}.${ext}`;
}
