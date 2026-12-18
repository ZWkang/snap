import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import type { Rect } from "@snap/core";
import { app, desktopCapturer, screen, systemPreferences, type Display } from "electron";
import type { CapturePermissions, ScreenPermissionState } from "../../shared/ipc";
import { captureMacDisplaysViaHelper, captureMacRegionViaHelper } from "./mac-helper-capture";

const execFileAsync = promisify(execFile);

export interface CapturedDisplayFrame {
  readonly display: Display;
  readonly buffer: Buffer;
  readonly mimeType: "image/bmp" | "image/png";
  readonly physicalWidth: number;
  readonly physicalHeight: number;
}

export interface CapturedRegionFrame {
  readonly buffer: Buffer;
  readonly mimeType: "image/bmp" | "image/png";
  readonly physicalWidth: number;
  readonly physicalHeight: number;
}

export interface CaptureBackend {
  captureAllDisplays(): Promise<readonly CapturedDisplayFrame[]>;
  captureRegion(display: Display, localRect: Rect): Promise<CapturedRegionFrame | null>;
  getPermissions(nativeOcrAvailable?: boolean): CapturePermissions;
}

const MAC_APP_BUNDLE_PATTERN = /^(.*?\.app)(?:\/|$)/;

export function resolveMacAppBundlePath(): string | null {
  if (process.platform !== "darwin") return null;
  const match = MAC_APP_BUNDLE_PATTERN.exec(process.execPath);
  return match?.[1] ?? null;
}

function readPermissionStatus(nativeOcrAvailable = false): CapturePermissions {
  const isPackaged = app.isPackaged;
  const appBundlePath = resolveMacAppBundlePath();
  const bundleAppName = appBundlePath ? basename(appBundlePath, ".app") : null;
  const appName = isPackaged ? "snap" : bundleAppName || "Electron";
  if (process.platform !== "darwin") {
    return {
      screen: "granted",
      platform: process.platform,
      nativeOcrAvailable,
      appName,
      appBundlePath,
      isPackaged,
    };
  }
  const raw = systemPreferences.getMediaAccessStatus("screen");
  const status: ScreenPermissionState =
    raw === "granted" || raw === "denied" || raw === "restricted" || raw === "not-determined"
      ? raw
      : "unknown";
  return {
    screen: status,
    platform: process.platform,
    nativeOcrAvailable,
    appName,
    appBundlePath,
    isPackaged,
  };
}

/**
 * Triggers a lightweight 1x1 capture query so macOS registers this app in
 * System Settings -> Privacy & Security -> Screen & System Audio Recording.
 */
export async function probeScreenRecordingRegistration(): Promise<void> {
  if (process.platform !== "darwin") return;
  try {
    await desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: { width: 1, height: 1 },
    });
  } catch {
    // Expected when TCC denies access; registration entry is still created
  }
}

function readBmpDimensions(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.byteLength < 26 || buffer[0] !== 0x42 || buffer[1] !== 0x4d) {
    return null;
  }
  const width = Math.abs(buffer.readInt32LE(18));
  const height = Math.abs(buffer.readInt32LE(22));
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

const SCREENCAPTURE_TIMEOUT_MS = 10_000;

async function captureMacDisplayBmp(
  display: Display,
  displayIndex1Based: number,
  useRectBounds: boolean,
): Promise<CapturedDisplayFrame> {
  const tmpFile = join(tmpdir(), `snap-cap-${randomUUID()}-d${displayIndex1Based}.bmp`);
  const rectArg = `${Math.round(display.bounds.x)},${Math.round(display.bounds.y)},${Math.max(1, Math.round(display.bounds.width))},${Math.max(1, Math.round(display.bounds.height))}`;
  const args = useRectBounds
    ? ["-x", "-t", "bmp", `-R${rectArg}`, tmpFile]
    : ["-x", "-t", "bmp", "-D", String(displayIndex1Based), tmpFile];
  try {
    await execFileAsync("/usr/sbin/screencapture", args, {
      timeout: SCREENCAPTURE_TIMEOUT_MS,
    });
    const buffer = await readFile(tmpFile);
    const parsed = readBmpDimensions(buffer);
    return {
      display,
      buffer,
      mimeType: "image/bmp",
      physicalWidth: parsed?.width ?? Math.round(display.bounds.width * display.scaleFactor),
      physicalHeight: parsed?.height ?? Math.round(display.bounds.height * display.scaleFactor),
    };
  } finally {
    await unlink(tmpFile).catch(() => undefined);
  }
}

async function captureViaDesktopCapturer(
  displays: readonly Display[],
): Promise<readonly CapturedDisplayFrame[]> {
  const maxWidth = Math.max(
    ...displays.map((d) => Math.round(d.bounds.width * d.scaleFactor)),
    1920,
  );
  const maxHeight = Math.max(
    ...displays.map((d) => Math.round(d.bounds.height * d.scaleFactor)),
    1080,
  );

  const sources = await desktopCapturer.getSources({
    types: ["screen"],
    thumbnailSize: { width: maxWidth, height: maxHeight },
  });

  const frames: CapturedDisplayFrame[] = [];
  for (let i = 0; i < displays.length; i++) {
    const display = displays[i];
    if (!display) continue;
    const match = sources.find((s) => s.display_id === String(display.id)) ?? sources[i];
    if (!match) continue;
    const png = match.thumbnail.toPNG();
    const size = match.thumbnail.getSize();
    frames.push({
      display,
      buffer: png,
      mimeType: "image/png",
      physicalWidth: size.width || Math.round(display.bounds.width * display.scaleFactor),
      physicalHeight: size.height || Math.round(display.bounds.height * display.scaleFactor),
    });
  }
  return frames;
}

function getOrderedDisplays(): readonly Display[] {
  const all = screen.getAllDisplays();
  if (all.length <= 1) return all;
  const primaryId = screen.getPrimaryDisplay().id;
  const primary = all.find((d) => d.id === primaryId);
  if (!primary) return all;
  return [primary, ...all.filter((d) => d.id !== primaryId)];
}

async function captureMacRegionBmp(
  display: Display,
  localRect: Rect,
): Promise<CapturedRegionFrame> {
  const globalX = Math.round(display.bounds.x + localRect.x);
  const globalY = Math.round(display.bounds.y + localRect.y);
  const width = Math.max(1, Math.round(localRect.width));
  const height = Math.max(1, Math.round(localRect.height));
  const tmpFile = join(tmpdir(), `snap-region-${randomUUID()}.bmp`);
  const rectArg = `${globalX},${globalY},${width},${height}`;
  try {
    await execFileAsync("/usr/sbin/screencapture", ["-x", "-t", "bmp", `-R${rectArg}`, tmpFile], {
      timeout: SCREENCAPTURE_TIMEOUT_MS,
    });
    const buffer = await readFile(tmpFile);
    const parsed = readBmpDimensions(buffer);
    return {
      buffer,
      mimeType: "image/bmp",
      physicalWidth: parsed?.width ?? Math.round(width * display.scaleFactor),
      physicalHeight: parsed?.height ?? Math.round(height * display.scaleFactor),
    };
  } finally {
    await unlink(tmpFile).catch(() => undefined);
  }
}

async function captureRegionViaDesktopCapturer(
  display: Display,
  localRect: Rect,
): Promise<CapturedRegionFrame | null> {
  const fullW = Math.max(1, Math.round(display.bounds.width * display.scaleFactor));
  const fullH = Math.max(1, Math.round(display.bounds.height * display.scaleFactor));
  const sources = await desktopCapturer.getSources({
    types: ["screen"],
    thumbnailSize: { width: fullW, height: fullH },
  });
  const match =
    sources.find((s) => s.display_id === String(display.id)) ??
    (sources.length === 1 ? sources[0] : undefined);
  if (!match || match.thumbnail.isEmpty()) return null;
  const imgSize = match.thumbnail.getSize();
  if (imgSize.width <= 0 || imgSize.height <= 0) return null;
  const scaleX = imgSize.width / Math.max(1, display.bounds.width);
  const scaleY = imgSize.height / Math.max(1, display.bounds.height);
  const cropX = Math.max(0, Math.min(imgSize.width - 1, Math.round(localRect.x * scaleX)));
  const cropY = Math.max(0, Math.min(imgSize.height - 1, Math.round(localRect.y * scaleY)));
  const cropW = Math.max(1, Math.min(imgSize.width - cropX, Math.round(localRect.width * scaleX)));
  const cropH = Math.max(
    1,
    Math.min(imgSize.height - cropY, Math.round(localRect.height * scaleY)),
  );
  const cropped = match.thumbnail.crop({
    x: cropX,
    y: cropY,
    width: cropW,
    height: cropH,
  });
  if (cropped.isEmpty()) return null;
  const size = cropped.getSize();
  const buffer = cropped.toPNG();
  if (buffer.byteLength === 0) return null;
  return {
    buffer,
    mimeType: "image/png",
    physicalWidth: size.width || cropW,
    physicalHeight: size.height || cropH,
  };
}

export function createCaptureBackend(): CaptureBackend {
  return {
    getPermissions: readPermissionStatus,
    async captureAllDisplays(): Promise<readonly CapturedDisplayFrame[]> {
      const displays = getOrderedDisplays();
      if (process.platform === "darwin") {
        try {
          const helperFrames = await captureMacDisplaysViaHelper(displays, app.isPackaged);
          if (helperFrames && helperFrames.length === displays.length) {
            return helperFrames;
          }
        } catch {
          // Fall back cleanly to screencapture CLI when helper is unavailable or fails
        }
        try {
          const useRectBounds = displays.length > 1;
          return await Promise.all(
            displays.map((display, idx) => captureMacDisplayBmp(display, idx + 1, useRectBounds)),
          );
        } catch {
          return captureViaDesktopCapturer(displays);
        }
      }
      return captureViaDesktopCapturer(displays);
    },
    async captureRegion(display: Display, localRect: Rect): Promise<CapturedRegionFrame | null> {
      if (process.platform === "darwin") {
        try {
          const helperRegion = await captureMacRegionViaHelper(display, localRect, app.isPackaged);
          if (helperRegion) {
            return helperRegion;
          }
        } catch {
          // Fall back cleanly to screencapture CLI
        }
        try {
          return await captureMacRegionBmp(display, localRect);
        } catch {
          return captureRegionViaDesktopCapturer(display, localRect);
        }
      }
      return captureRegionViaDesktopCapturer(display, localRect);
    },
  };
}
