import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  RECORDING_LIMITS,
  type RecordingTarget,
  type Rect,
  type RedactEffectBlock,
  type VideoProjectDocument,
} from "@snap/core";
import type { CaptureItemSummary, WindowSnapTarget } from "../../../shared/ipc";
import { normalizeComparablePath } from "../../../shared/platform";
import type { RecordHelperTarget, RecordingSessionHandle } from "../backend";
import type { RecordingDisplayInfo, RecordingTimerAdapter } from "./types";

export const DISK_CHECK_INTERVAL_MS = 5_000;
export const HELPER_STOP_TIMEOUT_MS = 8_000;
export const COUNTDOWN_TICK_MS = 1_000;

export const DEFAULT_TIMER_ADAPTER: RecordingTimerAdapter = {
  setTimeout: (cb, ms) => setTimeout(cb, ms),
  clearTimeout: (handle) => clearTimeout(handle),
  setInterval: (cb, ms) => setInterval(cb, ms),
  clearInterval: (handle) => clearInterval(handle),
};

export async function isRecordingHandleExited(handle: RecordingSessionHandle): Promise<boolean> {
  let resolved = false;
  await Promise.race([
    handle.waitForExit().then(() => {
      resolved = true;
    }),
    new Promise<void>((resolve) => {
      queueMicrotask(resolve);
    }),
  ]);
  return resolved;
}

export function isChildKillFailedError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error) {
    return (error as { code?: unknown }).code === "SNAP_CHILD_KILL_FAILED";
  }
  return false;
}

export function isPreserveStagingError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "preserveStaging" in error) {
    return (error as { preserveStaging?: unknown }).preserveStaging === true;
  }
  return false;
}

export const SAFE_IDENTIFIER_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

export function isSafeIdentifier(value: unknown): value is string {
  return typeof value === "string" && SAFE_IDENTIFIER_PATTERN.test(value);
}

export function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export function formatDefaultVideoName(extension: "mp4" | "gif", nowMs: number): string {
  const date = new Date(nowMs);
  const stamp = `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}-${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`;
  return `snap-recording-${stamp}.${extension}`;
}

export function mapWindowsToDisplay(
  windows: readonly WindowSnapTarget[],
  display: RecordingDisplayInfo,
): readonly WindowSnapTarget[] {
  const dx = display.bounds.x;
  const dy = display.bounds.y;
  const dw = display.bounds.width;
  const dh = display.bounds.height;
  const mapped: WindowSnapTarget[] = [];

  for (const target of windows) {
    const left = Math.max(target.bounds.x, dx);
    const top = Math.max(target.bounds.y, dy);
    const right = Math.min(target.bounds.x + target.bounds.width, dx + dw);
    const bottom = Math.min(target.bounds.y + target.bounds.height, dy + dh);
    const width = Math.round(right - left);
    const height = Math.round(bottom - top);
    if (width < 40 || height < 40) continue;

    mapped.push({
      windowId: target.windowId,
      appName: target.appName,
      title: target.title,
      bounds: {
        x: Math.round(left - dx),
        y: Math.round(top - dy),
        width,
        height,
      },
      globalBounds: {
        x: Math.round(target.bounds.x),
        y: Math.round(target.bounds.y),
        width: Math.round(target.bounds.width),
        height: Math.round(target.bounds.height),
      },
    });
  }

  return mapped;
}

export function clampLocalRectToDisplay(
  rect: Rect,
  displayWidth: number,
  displayHeight: number,
): Rect | null {
  const maxW = Math.max(0, Math.round(displayWidth));
  const maxH = Math.max(0, Math.round(displayHeight));
  const left = Math.max(0, Math.min(maxW, Math.round(rect.x)));
  const top = Math.max(0, Math.min(maxH, Math.round(rect.y)));
  const right = Math.max(left, Math.min(maxW, Math.round(rect.x + rect.width)));
  const bottom = Math.max(top, Math.min(maxH, Math.round(rect.y + rect.height)));
  const width = right - left;
  const height = bottom - top;
  if (width < RECORDING_LIMITS.minDimensionPx || height < RECORDING_LIMITS.minDimensionPx) {
    return null;
  }
  return { x: left, y: top, width, height };
}

export function collectRedactionsForTime(
  doc: VideoProjectDocument,
  targetMs: number,
  leadMarginMs: number,
  trailMarginMs: number,
): RedactEffectBlock[] {
  const matchingClipIds = new Set(
    doc.clips
      .filter(
        (clip) =>
          clip.sourceStartMs <= targetMs + leadMarginMs &&
          clip.sourceEndMs >= targetMs - trailMarginMs,
      )
      .map((clip) => clip.id),
  );
  const matched: RedactEffectBlock[] = [];
  for (const effect of doc.effects) {
    if (!effect.enabled || effect.kind !== "redact") continue;
    if (matchingClipIds.size > 0 && !matchingClipIds.has(effect.clipId)) continue;
    if (
      effect.sourceStartMs <= targetMs + leadMarginMs &&
      effect.sourceEndMs >= targetMs - trailMarginMs
    ) {
      matched.push(effect);
    }
  }
  return matched;
}

export function isMacOs15PermissionRevokeError(code: string, message: string): boolean {
  const lowerCode = code.toLowerCase();
  const lowerMsg = message.toLowerCase();
  return (
    lowerCode.includes("3801") ||
    lowerCode.includes("permission") ||
    lowerMsg.includes("-3801") ||
    lowerMsg.includes("declined tcc") ||
    lowerMsg.includes("screen recording permission")
  );
}

export function toRecordHelperTarget(target: RecordingTarget): RecordHelperTarget {
  switch (target.kind) {
    case "region":
      return {
        kind: "region",
        displayId: target.displayId,
        localRect: target.localRect,
        scaleFactor: target.scaleFactor,
      };
    case "fullscreen":
      return {
        kind: "fullscreen",
        displayId: target.displayId,
        scaleFactor: target.scaleFactor,
      };
    case "window":
      return {
        kind: "window",
        windowId: target.windowId,
        displayId: target.displayId,
        scaleFactor: target.scaleFactor,
      };
  }
}

export function buildPlaceholderFinalizingItem(
  sessionId: string,
  format: "mp4" | "gif",
  width: number,
  height: number,
  nowMs: number,
): CaptureItemSummary {
  const iso = new Date(nowMs).toISOString();
  return {
    id: sessionId,
    createdAt: iso,
    updatedAt: iso,
    width: Math.max(1, Math.round(width)),
    height: Math.max(1, Math.round(height)),
    scaleFactor: 1,
    byteSize: 0,
    imageUrl: "",
    rawImageUrl: "",
    savedPath: null,
    starred: false,
    hasAnnotations: false,
    burnedInRedactions: false,
    tags: [],
    mediaKind: format === "gif" ? "gif" : "video",
  };
}

export const SNAP_CLIPBOARD_SNAPSHOT_PATTERN =
  /^snap-clip-[a-zA-Z0-9_-]+-[0-9a-f-]{36}\.(mp4|gif|mov|webm)$/i;

export async function isGenuineDirectChildDir(dirPath: string): Promise<boolean> {
  try {
    const st = await lstat(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink()) {
      return false;
    }
    const [resolvedDir, resolvedParent] = await Promise.all([
      realpath(dirPath),
      realpath(dirname(dirPath)),
    ]);
    return (
      normalizeComparablePath(resolvedDir, process.platform) ===
      normalizeComparablePath(join(resolvedParent, basename(dirPath)), process.platform)
    );
  } catch {
    return false;
  }
}

export function hasCaseInsensitiveId(set: ReadonlySet<string>, candidate: string): boolean {
  const lower = candidate.toLowerCase();
  for (const existing of set) {
    if (existing.toLowerCase() === lower) {
      return true;
    }
  }
  return false;
}
