import type { MediaKind } from "./media-asset";
import type { SettingsTabId } from "./app-preferences";

export const SAFE_CONTROL_ITEM_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export function isSafeControlItemId(value: unknown): value is string {
  return typeof value === "string" && SAFE_CONTROL_ITEM_ID_PATTERN.test(value);
}

export type ControlCaptureMode = "area" | "fullscreen" | "window" | "scroll" | "repeat-last";

export type ControlProtocolCommand =
  | { readonly action: "status" }
  | {
      readonly action: "capture";
      readonly mode?: ControlCaptureMode;
      readonly initialAction?: "default" | "ocr" | "scroll";
    }
  | {
      readonly action: "ocr";
      readonly itemId?: string;
      readonly mode?: "smart" | "code";
    }
  | {
      readonly action: "list";
      readonly query?: string;
      readonly limit?: number;
      readonly kind?: MediaKind | "all";
    }
  | {
      readonly action: "get";
      readonly itemId: string;
    }
  | {
      readonly action: "open";
      readonly itemId: string;
    }
  | {
      readonly action: "pin";
      readonly itemId: string;
    };

export interface ControlProtocolRequest {
  readonly id?: string;
  readonly command: ControlProtocolCommand;
}

export interface ControlItemSummary {
  readonly id: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly mediaKind: MediaKind;
  readonly width: number;
  readonly height: number;
  readonly scaleFactor: number;
  readonly byteSize: number;
  readonly starred: boolean;
  readonly savedPath: string | null;
  readonly filePath: string | null;
  readonly appName?: string;
  readonly windowTitle?: string;
  readonly ocrText?: string;
  readonly tags: readonly string[];
  readonly durationMs?: number;
}

export interface ControlStatusPayload {
  readonly appName: string;
  readonly version: string;
  readonly platform: string;
  readonly pid: number;
  readonly libraryDir: string;
  readonly socketPath: string;
  readonly itemCount: number;
  readonly cliSocketEnabled: boolean;
  readonly urlSchemeEnabled: boolean;
}

export interface ControlProtocolResponse<T = unknown> {
  readonly id?: string;
  readonly ok: boolean;
  readonly data?: T;
  readonly error?: string;
}

export type SnapUrlAction =
  | {
      readonly kind: "capture";
      readonly mode: "area" | "fullscreen" | "window" | "scroll" | "repeat-last";
      readonly initialAction?: "default" | "ocr" | "scroll";
    }
  | {
      readonly kind: "ocr";
      readonly itemId?: string;
      readonly mode?: "smart" | "code";
    }
  | {
      readonly kind: "open";
      readonly itemId: string;
    }
  | {
      readonly kind: "pin";
      readonly itemId: string;
    }
  | {
      readonly kind: "settings";
      readonly tab?: SettingsTabId;
    };

export type SnapUrlParseResult =
  | { readonly ok: true; readonly action: SnapUrlAction }
  | { readonly ok: false; readonly error: string };

const ALLOWED_URL_SETTINGS_TABS = new Set<SettingsTabId>([
  "general",
  "shortcuts",
  "capture",
  "recording",
  "storage",
  "integrations",
]);

const ALLOWED_ACTION_QUERY_PARAMS: Readonly<Record<string, ReadonlySet<string>>> = {
  capture: new Set(["mode", "action"]),
  ocr: new Set(["id", "mode"]),
  open: new Set(["id"]),
  pin: new Set(["id"]),
  settings: new Set(["tab"]),
};

function validateSnapUrlQueryParams(
  searchParams: URLSearchParams,
  allowedKeys: ReadonlySet<string>,
): string | null {
  for (const key of searchParams.keys()) {
    if (!allowedKeys.has(key)) {
      return `不支持的查询参数：${key}`;
    }
    if (searchParams.getAll(key).length > 1) {
      return `不允许重复的查询参数：${key}`;
    }
  }
  return null;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function parseSnapUrl(rawUrl: string): SnapUrlParseResult {
  if (typeof rawUrl !== "string" || hasControlChars(rawUrl)) {
    return { ok: false, error: "URL 包含非法控制字符" };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 1024) {
    return { ok: false, error: "URL 长度无效" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "URL 格式无效" };
  }
  if (parsed.protocol !== "snap:") {
    return { ok: false, error: `不支持的协议：${parsed.protocol}` };
  }
  if (parsed.username || parsed.password || parsed.port) {
    return { ok: false, error: "URL 格式无效" };
  }

  const host = parsed.hostname.toLowerCase();
  const pathSegment = parsed.pathname.replace(/^\/+|\/+$/g, "").toLowerCase();
  const actionName = host || pathSegment;
  if (!actionName || (host && pathSegment)) {
    return { ok: false, error: "不支持的路径结构" };
  }

  const allowedParams = ALLOWED_ACTION_QUERY_PARAMS[actionName];
  if (!allowedParams) {
    return { ok: false, error: `不允许的 snap:// 动作：${actionName}` };
  }
  const queryError = validateSnapUrlQueryParams(parsed.searchParams, allowedParams);
  if (queryError) {
    return { ok: false, error: queryError };
  }

  switch (actionName) {
    case "capture": {
      const rawModeParam = parsed.searchParams.get("mode");
      let mode: ControlCaptureMode = "area";
      if (rawModeParam !== null) {
        const normalizedMode = rawModeParam.trim().toLowerCase();
        if (
          normalizedMode !== "area" &&
          normalizedMode !== "fullscreen" &&
          normalizedMode !== "window" &&
          normalizedMode !== "scroll" &&
          normalizedMode !== "repeat-last"
        ) {
          return { ok: false, error: `不支持的捕获模式：${rawModeParam}` };
        }
        mode = normalizedMode;
      }
      const rawInitialParam = parsed.searchParams.get("action");
      let initialAction: "default" | "ocr" | "scroll" | undefined;
      if (rawInitialParam !== null) {
        const normalizedInitial = rawInitialParam.trim().toLowerCase();
        if (
          normalizedInitial !== "ocr" &&
          normalizedInitial !== "scroll" &&
          normalizedInitial !== "default"
        ) {
          return { ok: false, error: `不支持的捕获动作：${rawInitialParam}` };
        }
        initialAction = normalizedInitial;
      }
      return {
        ok: true,
        action: {
          kind: "capture",
          mode,
          ...(initialAction ? { initialAction } : {}),
        },
      };
    }
    case "ocr": {
      const rawId = parsed.searchParams.get("id");
      if (rawId !== null && !isSafeControlItemId(rawId)) {
        return { ok: false, error: "无效的素材 ID" };
      }
      const rawModeParam = parsed.searchParams.get("mode");
      let mode: "smart" | "code" | undefined;
      if (rawModeParam !== null) {
        const normalizedMode = rawModeParam.trim().toLowerCase();
        if (normalizedMode !== "code" && normalizedMode !== "smart") {
          return { ok: false, error: `不支持的 OCR 模式：${rawModeParam}` };
        }
        mode = normalizedMode;
      }
      return {
        ok: true,
        action: {
          kind: "ocr",
          ...(rawId ? { itemId: rawId } : {}),
          ...(mode ? { mode } : {}),
        },
      };
    }
    case "open": {
      const rawId = parsed.searchParams.get("id");
      if (!isSafeControlItemId(rawId)) {
        return { ok: false, error: "缺少或无效的素材 ID" };
      }
      return { ok: true, action: { kind: "open", itemId: rawId } };
    }
    case "pin": {
      const rawId = parsed.searchParams.get("id");
      if (!isSafeControlItemId(rawId)) {
        return { ok: false, error: "缺少或无效的素材 ID" };
      }
      return { ok: true, action: { kind: "pin", itemId: rawId } };
    }
    case "settings": {
      const rawTabParam = parsed.searchParams.get("tab");
      let tab: SettingsTabId | undefined;
      if (rawTabParam !== null) {
        const normalizedTab = rawTabParam.trim().toLowerCase();
        if (!ALLOWED_URL_SETTINGS_TABS.has(normalizedTab as SettingsTabId)) {
          return { ok: false, error: `未知的设置分组：${rawTabParam}` };
        }
        tab = normalizedTab as SettingsTabId;
      }
      return {
        ok: true,
        action: {
          kind: "settings",
          ...(tab ? { tab } : {}),
        },
      };
    }
    default:
      return { ok: false, error: `不允许的 snap:// 动作：${actionName}` };
  }
}

export interface PostExportHookContext {
  readonly filePath: string;
  readonly itemId: string;
  readonly mediaKind: MediaKind;
  readonly format: string;
  readonly appName?: string;
}

const HOOK_PLACEHOLDER_PATTERN = /\{(path|id|kind|format|app)\}/g;

export function expandPostExportHookArgs(
  args: readonly string[],
  context: PostExportHookContext,
): readonly string[] {
  const values: Readonly<Record<string, string>> = {
    path: context.filePath,
    id: context.itemId,
    kind: context.mediaKind,
    format: context.format,
    app: context.appName ?? "",
  };
  return args.map((arg) =>
    arg.replace(HOOK_PLACEHOLDER_PATTERN, (match, key: string) => values[key] ?? match),
  );
}

export function buildPostExportHookEnv(
  context: PostExportHookContext,
): Readonly<Record<string, string>> {
  return {
    SNAP_EXPORT_PATH: context.filePath,
    SNAP_EXPORT_ITEM_ID: context.itemId,
    SNAP_EXPORT_KIND: context.mediaKind,
    SNAP_EXPORT_FORMAT: context.format,
    SNAP_EXPORT_APP: context.appName ?? "",
  };
}
