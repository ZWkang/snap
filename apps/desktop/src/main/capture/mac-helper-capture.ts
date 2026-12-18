import { spawn } from "node:child_process";
import type { Rect } from "@snap/core";
import type { Display } from "electron";
import { resolveSnapHelperPath } from "../recording/helper-path";

export const SNAPCAP_MAGIC = "SNAPCAP1";
const HELPER_CAPTURE_TIMEOUT_MS = 8_000;
const MAX_CAPTURE_STREAM_BYTES = 256 * 1024 * 1024;

export interface ParsedMacHelperFrame {
  readonly displayId: number;
  readonly physicalWidth: number;
  readonly physicalHeight: number;
  readonly buffer: Buffer;
  readonly mimeType: "image/bmp";
}

/**
 * Strictly parses a `SNAPCAP1` binary stream emitted by `snap-helper capture-displays|capture-region`.
 * Rejects bad magic, zero frames, invalid dimensions, non-BMP payloads, truncation, or trailing garbage.
 */
export function parseSnapCapStream(raw: Buffer): readonly ParsedMacHelperFrame[] {
  if (raw.byteLength < 12) {
    throw new Error("SNAPCAP1 stream too short for header");
  }
  const magic = raw.subarray(0, 8).toString("ascii");
  if (magic !== SNAPCAP_MAGIC) {
    throw new Error(`Invalid SNAPCAP magic: ${magic}`);
  }
  const frameCount = raw.readUInt32LE(8);
  if (frameCount === 0 || frameCount > 16) {
    throw new Error(`Invalid SNAPCAP frameCount: ${frameCount}`);
  }

  const frames: ParsedMacHelperFrame[] = [];
  let offset = 12;
  for (let i = 0; i < frameCount; i += 1) {
    if (offset + 16 > raw.byteLength) {
      throw new Error(`Truncated SNAPCAP frame header at index ${i}`);
    }
    const displayId = raw.readUInt32LE(offset);
    const physicalWidth = raw.readUInt32LE(offset + 4);
    const physicalHeight = raw.readUInt32LE(offset + 8);
    const byteLength = raw.readUInt32LE(offset + 12);
    offset += 16;

    if (physicalWidth === 0 || physicalHeight === 0 || byteLength < 54) {
      throw new Error(`Invalid SNAPCAP frame metadata at index ${i}`);
    }
    if (offset + byteLength > raw.byteLength) {
      throw new Error(`Truncated SNAPCAP frame payload at index ${i}`);
    }
    const bmpBuffer = raw.subarray(offset, offset + byteLength);
    if (bmpBuffer[0] !== 0x42 || bmpBuffer[1] !== 0x4d) {
      throw new Error(`Invalid BMP signature in SNAPCAP frame ${i}`);
    }
    offset += byteLength;

    frames.push({
      displayId,
      physicalWidth,
      physicalHeight,
      buffer: bmpBuffer,
      mimeType: "image/bmp",
    });
  }

  if (offset !== raw.byteLength) {
    throw new Error(`Unexpected trailing bytes in SNAPCAP stream (${raw.byteLength - offset}B)`);
  }
  return frames;
}

function resolveCaptureHelperBinary(isPackaged: boolean): string | null {
  if (process.platform !== "darwin") return null;
  if (isPackaged) {
    // Strictly never fall back to dev cwd paths when packaged ([R-07])
    return resolveSnapHelperPath({
      resourcesPath: process.resourcesPath,
      execPath: process.execPath,
      includeDevPaths: false,
    });
  }
  return resolveSnapHelperPath();
}

function runSnapHelperBinary(helperPath: string, args: readonly string[]): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const child = spawn(helperPath, [...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let settled = false;

    const finishError = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore kill error on exited process
      }
      finishError(new Error(`snap-helper ${args[0] ?? ""} timed out`));
    }, HELPER_CAPTURE_TIMEOUT_MS);

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > MAX_CAPTURE_STREAM_BYTES) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore kill error
        }
        finishError(new Error("snap-helper capture output exceeded size limit"));
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrChunks.length < 32) {
        stderrChunks.push(chunk);
      }
    });

    child.on("error", (err) => {
      finishError(err);
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
        reject(
          new Error(
            stderrText || `snap-helper exited with code=${String(code)} signal=${String(signal)}`,
          ),
        );
        return;
      }
      resolve(Buffer.concat(stdoutChunks, stdoutBytes));
    });
  });
}

export async function captureMacDisplaysViaHelper(
  displays: readonly Display[],
  isPackaged = false,
): Promise<
  | readonly {
      readonly display: Display;
      readonly buffer: Buffer;
      readonly mimeType: "image/bmp";
      readonly physicalWidth: number;
      readonly physicalHeight: number;
    }[]
  | null
> {
  const helperPath = resolveCaptureHelperBinary(isPackaged);
  if (!helperPath || displays.length === 0) return null;

  const idList = displays.map((d) => String(d.id)).join(",");
  const raw = await runSnapHelperBinary(helperPath, ["capture-displays", "--display-ids", idList]);
  const parsed = parseSnapCapStream(raw);
  const byId = new Map<number, ParsedMacHelperFrame>();
  for (const frame of parsed) {
    byId.set(frame.displayId, frame);
  }

  const matched = displays
    .map((display) => {
      const frame = byId.get(display.id);
      if (!frame) return null;
      return {
        display,
        buffer: frame.buffer,
        mimeType: frame.mimeType,
        physicalWidth: frame.physicalWidth,
        physicalHeight: frame.physicalHeight,
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  if (matched.length !== displays.length) {
    throw new Error(
      `snap-helper returned ${matched.length}/${displays.length} requested display frames`,
    );
  }
  return matched;
}

export async function captureMacRegionViaHelper(
  display: Display,
  localRect: Rect,
  isPackaged = false,
): Promise<{
  readonly buffer: Buffer;
  readonly mimeType: "image/bmp";
  readonly physicalWidth: number;
  readonly physicalHeight: number;
} | null> {
  const helperPath = resolveCaptureHelperBinary(isPackaged);
  if (!helperPath) return null;

  const raw = await runSnapHelperBinary(helperPath, [
    "capture-region",
    "--display-id",
    String(display.id),
    "--x",
    String(Math.round(localRect.x)),
    "--y",
    String(Math.round(localRect.y)),
    "--width",
    String(Math.max(1, Math.round(localRect.width))),
    "--height",
    String(Math.max(1, Math.round(localRect.height))),
  ]);
  const parsed = parseSnapCapStream(raw);
  const frame = parsed[0];
  if (!frame) {
    throw new Error("snap-helper capture-region returned empty stream");
  }
  return {
    buffer: frame.buffer,
    mimeType: frame.mimeType,
    physicalWidth: frame.physicalWidth,
    physicalHeight: frame.physicalHeight,
  };
}
