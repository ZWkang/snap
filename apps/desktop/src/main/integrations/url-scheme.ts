import { parseSnapUrl, type SnapUrlAction } from "@snap/core";

export const SNAP_URL_TRIGGER_COOLDOWN_MS = 1_500;
const MAX_PENDING_URLS = 16;

export interface SnapUrlSchemeHandlers {
  onCapture(action: Extract<SnapUrlAction, { kind: "capture" }>): Promise<void> | void;
  onOcr(action: Extract<SnapUrlAction, { kind: "ocr" }>): Promise<void> | void;
  onOpen(action: Extract<SnapUrlAction, { kind: "open" }>): Promise<void> | void;
  onPin(action: Extract<SnapUrlAction, { kind: "pin" }>): Promise<void> | void;
  onSettings(action: Extract<SnapUrlAction, { kind: "settings" }>): Promise<void> | void;
}

export interface SnapUrlHandleResult {
  readonly ok: boolean;
  readonly action?: SnapUrlAction;
  readonly skippedReason?: "disabled" | "cooldown" | "queued";
  readonly error?: string;
}

export interface SnapUrlSchemeControllerOptions {
  readonly isEnabled: () => boolean;
  readonly handlers: SnapUrlSchemeHandlers;
  readonly cooldownMs?: number;
  readonly now?: () => number;
  readonly log?: (level: "info" | "warn" | "error", message: string) => void;
}

export function extractSnapUrlFromArgv(argv: readonly string[]): string | null {
  for (const rawArg of argv) {
    if (typeof rawArg !== "string") continue;
    const trimmed = rawArg.trim();
    if (!trimmed || trimmed.startsWith("-")) continue;
    if (/^snap:/i.test(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

export class SnapUrlSchemeController {
  private readonly isEnabled: () => boolean;
  private readonly handlers: SnapUrlSchemeHandlers;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly log: (level: "info" | "warn" | "error", message: string) => void;
  private ready = false;
  private readonly pendingUrls: string[] = [];
  private lastTriggerAtMs: number | null = null;

  constructor(options: SnapUrlSchemeControllerOptions) {
    this.isEnabled = options.isEnabled;
    this.handlers = options.handlers;
    this.cooldownMs = Math.max(0, options.cooldownMs ?? SNAP_URL_TRIGGER_COOLDOWN_MS);
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? (() => undefined);
  }

  enqueuePendingUrl(rawUrl: string): void {
    if (this.pendingUrls.length >= MAX_PENDING_URLS) {
      this.log("warn", "url-scheme pending queue full; dropping oldest queued URL");
      this.pendingUrls.shift();
    }
    this.pendingUrls.push(rawUrl);
  }

  async flushPendingUrls(): Promise<readonly SnapUrlHandleResult[]> {
    this.ready = true;
    if (this.pendingUrls.length === 0) {
      return [];
    }
    const queued = this.pendingUrls.splice(0, this.pendingUrls.length);
    const results: SnapUrlHandleResult[] = [];
    for (const url of queued) {
      results.push(await this.handleUrl(url));
    }
    return results;
  }

  async handleUrl(rawUrl: string): Promise<SnapUrlHandleResult> {
    if (!this.ready) {
      this.enqueuePendingUrl(rawUrl);
      return { ok: true, skippedReason: "queued" };
    }

    if (!this.isEnabled()) {
      this.log("info", "url-scheme ignored: urlSchemeEnabled is false");
      return {
        ok: false,
        skippedReason: "disabled",
        error: "已关闭 snap:// URL Scheme 唤起",
      };
    }

    const parsed = parseSnapUrl(rawUrl);
    if (!parsed.ok) {
      this.log("warn", `url-scheme rejected invalid URL: ${parsed.error}`);
      return { ok: false, error: parsed.error };
    }

    const { action } = parsed;
    if (action.kind === "capture" || action.kind === "ocr") {
      const nowMs = this.now();
      if (this.lastTriggerAtMs !== null && nowMs - this.lastTriggerAtMs < this.cooldownMs) {
        this.log("warn", `url-scheme rate-limited (${action.kind}) within ${this.cooldownMs}ms`);
        return {
          ok: false,
          action,
          skippedReason: "cooldown",
          error: "请求过于频繁，请稍后重试",
        };
      }
      this.lastTriggerAtMs = nowMs;
    }

    try {
      switch (action.kind) {
        case "capture":
          await this.handlers.onCapture(action);
          break;
        case "ocr":
          await this.handlers.onOcr(action);
          break;
        case "open":
          await this.handlers.onOpen(action);
          break;
        case "pin":
          await this.handlers.onPin(action);
          break;
        case "settings":
          await this.handlers.onSettings(action);
          break;
      }
      return { ok: true, action };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log("error", `url-scheme handler error (${action.kind}): ${message}`);
      return { ok: false, action, error: message };
    }
  }
}
