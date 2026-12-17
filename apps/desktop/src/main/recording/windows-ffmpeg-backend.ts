import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { renameSync, statSync, writeFileSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { createInterface } from "node:readline";
import {
  FRAME_PRESETS,
  RECORDING_LIMITS,
  computeStageLayout,
  serializeVideoTelemetryJsonl,
  toEvenPhysicalRect,
  type Rect,
  type RedactEffectBlock,
  type VideoClip,
  type VideoEffectBlock,
  type VideoTelemetryCursorSample,
  type VideoTelemetryMark,
} from "@snap/core";
import type {
  AudioDeviceInfo,
  AudioDevicesSnapshot,
  NativeRecordingPermissions,
  VideoTimelinePreview,
  VideoTimelineThumbnail,
} from "../../shared/ipc";
import { normalizeComparablePath } from "../../shared/platform";
import { copyWindowsFileToClipboard, type PowerShellRunner } from "../platform/windows-native";
import type {
  ClipboardFileHelperResult,
  ExtractFrameHelperOptions,
  ExtractFrameHelperResult,
  RecordHelperCommand,
  RecordHelperConfig,
  RecordHelperEvent,
  RecordHelperTarget,
  RecordingBackend,
  RecordingBackendCapabilities,
  RecordingSessionHandle,
  RecoverHelperResult,
  StartRecordingOptions,
  TranscodeHelperConfig,
  TranscodeHelperEvent,
  TranscodeJobHandle,
} from "./backend";
import { resolveFfmpegBinaryPath, type FfmpegSearchOptions } from "./ffmpeg-path";

export const WINDOWS_RECORDING_PARTS_DIR = "win-parts";
export const WINDOWS_RECORDING_PARTS_META_FILE = "parts-meta.json";
export const WINDOWS_RECORDING_PARTS_ABNORMAL_FILE = "parts-abnormal.json";

const QUICK_TIMEOUT_MS = 10_000;
const EXTRACT_FRAME_TIMEOUT_MS = 25_000;
const TIMELINE_PREVIEW_TIMEOUT_MS = 60_000;
const RECOVER_TIMEOUT_MS = 90_000;
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const GRACEFUL_STOP_TIMEOUT_MS = 5_000;
const DEFAULT_STARTUP_TIMEOUT_MS = 8_000;
const TELEMETRY_POLL_INTERVAL_MS = 33;

export interface ResolvedWindowsCaptureGeometry {
  readonly physicalRect: Rect;
  readonly logicalRect: Rect;
}

export interface WindowsFfmpegRecordingBackendOptions {
  readonly platform?: NodeJS.Platform;
  readonly ffmpegPath?: string | null;
  readonly ffprobePath?: string | null;
  readonly searchOptions?: FfmpegSearchOptions;
  readonly startupTimeoutMs?: number;
  readonly gracefulStopTimeoutMs?: number;
  readonly resolveCaptureGeometry?: (
    target: RecordHelperTarget,
  ) => Promise<ResolvedWindowsCaptureGeometry | null>;
  readonly getCursorScreenPoint?: () => { readonly x: number; readonly y: number };
  readonly runPowerShell?: PowerShellRunner;
  readonly spawnProcess?: typeof spawn;
  readonly execCommand?: (
    binary: string,
    args: readonly string[],
    timeoutMs: number,
  ) => Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }>;
  readonly writeMetaFile?: (filePath: string, data: string) => Promise<void>;
}

export interface FfmpegProgressUpdate {
  readonly frame?: number;
  readonly outTimeMs?: number;
  readonly totalSizeBytes?: number;
  readonly progress?: "continue" | "end";
}

export interface ProbedMediaInfo {
  readonly durationMs: number;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly codec: string;
  readonly hasAudio: boolean;
  readonly sizeBytes: number;
  readonly videoPackets?: number;
}

const LOOPBACK_DEVICE_PATTERN =
  /stereo\s*mix|立体声混音|ステレオ\s*ミキサー|mixage\s*st[eé]r[eé]o|mezcla\s*est[eé]reo|loopback|what\s*(?:u|you)\s+hear|wave[\s-]*out\s*mix|cable(?:-[a-z0-9]+)?\s+output|vb-audio|virtual\s+audio\s+cable|voicemeeter/i;
const BUILTIN_DEVICE_PATTERN = /microphone array|麦克风阵列|realtek|integrated|internal|built-in/i;

export function isLoopbackAudioDevice(device: Pick<AudioDeviceInfo, "name">): boolean {
  return LOOPBACK_DEVICE_PATTERN.test(device.name);
}

/**
 * Resolves a Windows recording target into a global logical rectangle while ensuring
 * region selections still stay strictly within their target display bounds (preventing
 * cross-monitor capture bleed after display resolution or arrangement changes).
 */
export function resolveWindowsTargetLogicalRect(
  target: RecordHelperTarget,
  displayBounds: Rect,
): Rect | null {
  if (target.kind === "window") {
    return null;
  }
  if (target.kind === "fullscreen") {
    return displayBounds;
  }
  const { x, y, width, height } = target.localRect;
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width < RECORDING_LIMITS.minDimensionPx ||
    height < RECORDING_LIMITS.minDimensionPx ||
    x < -1 ||
    y < -1 ||
    x + width > displayBounds.width + 1 ||
    y + height > displayBounds.height + 1
  ) {
    return null;
  }
  return {
    x: displayBounds.x + x,
    y: displayBounds.y + y,
    width,
    height,
  };
}

/**
 * Parses `ffmpeg -list_devices true -f dshow -i dummy` stderr output.
 * Supports both legacy sectioned output (`DirectShow audio devices`) and modern ffmpeg 6+/7+
 * inline tagged output (`"Mic Name" (audio)` + `Alternative name "..."`).
 * Separates loopback capture devices (Stereo Mix, VB-Cable, etc.) into `outputs` so they
 * are never accidentally selected as the default microphone when system audio is disabled.
 */
export function parseDirectShowDevices(stderr: string): AudioDevicesSnapshot {
  const inputs: AudioDeviceInfo[] = [];
  const outputs: AudioDeviceInfo[] = [];
  const seenIds = new Set<string>();

  let section: "none" | "video" | "audio" = "none";
  const lastAddedTarget: { current: { list: AudioDeviceInfo[]; index: number } | null } = {
    current: null,
  };

  const pushAudioDevice = (name: string): void => {
    if (!name || seenIds.has(name)) {
      lastAddedTarget.current = null;
      return;
    }
    seenIds.add(name);
    const loopback = LOOPBACK_DEVICE_PATTERN.test(name);
    const targetList = loopback ? outputs : inputs;
    targetList.push({
      id: name,
      name,
      isDefault: targetList.length === 0,
      isBuiltIn: !loopback && BUILTIN_DEVICE_PATTERN.test(name),
    });
    lastAddedTarget.current = { list: targetList, index: targetList.length - 1 };
  };

  for (const rawLine of stderr.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (/DirectShow video devices/i.test(line)) {
      section = "video";
      lastAddedTarget.current = null;
      continue;
    }
    if (/DirectShow audio devices/i.test(line)) {
      section = "audio";
      lastAddedTarget.current = null;
      continue;
    }

    const altMatch = /Alternative name\s+"([^"]+)"/i.exec(line);
    if (altMatch && lastAddedTarget.current) {
      const target = lastAddedTarget.current;
      const altId = altMatch[1];
      const existing = target.list[target.index];
      if (altId && existing && !seenIds.has(altId)) {
        seenIds.delete(existing.id);
        seenIds.add(altId);
        target.list[target.index] = { ...existing, id: altId };
      }
      lastAddedTarget.current = null;
      continue;
    }

    const modernMatch = /"([^"]+)"\s+\((audio|video|none)\)/i.exec(line);
    if (modernMatch) {
      const name = modernMatch[1];
      const kind = modernMatch[2]?.toLowerCase();
      if (name && kind === "audio") {
        pushAudioDevice(name);
      } else {
        lastAddedTarget.current = null;
      }
      continue;
    }

    if (section === "audio") {
      const legacyMatch = /\]\s+"([^"]+)"\s*$/.exec(line);
      const name = legacyMatch?.[1];
      if (name) {
        pushAudioDevice(name);
      }
    }
  }

  return {
    inputs,
    outputs,
    echoRisk: false,
  };
}

export function findLoopbackAudioDevice(snapshot: AudioDevicesSnapshot): AudioDeviceInfo | null {
  return (
    snapshot.outputs.find((device) => isLoopbackAudioDevice(device)) ??
    snapshot.outputs[0] ??
    snapshot.inputs.find((device) => isLoopbackAudioDevice(device)) ??
    null
  );
}

/**
 * Parses one block (or line batch) from `ffmpeg -progress pipe:1`.
 */
export function parseFfmpegProgressBlock(text: string): FfmpegProgressUpdate {
  let frame: number | undefined;
  let outTimeMs: number | undefined;
  let totalSizeBytes: number | undefined;
  let progress: "continue" | "end" | undefined;

  for (const rawLine of text.split(/\r?\n/)) {
    const eq = rawLine.indexOf("=");
    if (eq <= 0) continue;
    const key = rawLine.slice(0, eq).trim();
    const value = rawLine.slice(eq + 1).trim();

    if (key === "frame") {
      const parsedFrame = Number.parseInt(value, 10);
      if (Number.isFinite(parsedFrame) && parsedFrame >= 0) {
        frame = parsedFrame;
      }
    } else if (key === "out_time_us" || key === "out_time_ms") {
      const num = Number.parseInt(value, 10);
      if (Number.isFinite(num) && num >= 0) {
        // Both `out_time_us` and ffmpeg's quirky `out_time_ms` are reported in microseconds
        outTimeMs = Math.round(num / 1000);
      }
    } else if (key === "total_size") {
      const bytes = Number.parseInt(value, 10);
      if (Number.isFinite(bytes) && bytes >= 0) {
        totalSizeBytes = bytes;
      }
    } else if (key === "progress" && (value === "continue" || value === "end")) {
      progress = value;
    }
  }

  return {
    ...(frame !== undefined ? { frame } : {}),
    ...(outTimeMs !== undefined ? { outTimeMs } : {}),
    ...(totalSizeBytes !== undefined ? { totalSizeBytes } : {}),
    ...(progress !== undefined ? { progress } : {}),
  };
}

/**
 * Computes normalized [0, 1] RMS waveform peaks from 16-bit signed LE mono PCM bytes.
 */
export function computePcm16RmsPeaks(pcmBuffer: Buffer, peakCount: number): readonly number[] {
  const safePeaks = Math.max(1, Math.min(512, Math.round(peakCount)));
  const totalSamples = Math.floor(pcmBuffer.byteLength / 2);
  if (totalSamples <= 0) {
    return Array.from({ length: safePeaks }, () => 0);
  }

  const samplesPerBucket = totalSamples / safePeaks;
  const rawPeaks: number[] = [];
  let maxPeak = 0;

  for (let i = 0; i < safePeaks; i += 1) {
    const start = Math.floor(i * samplesPerBucket);
    const end = Math.max(start + 1, Math.min(totalSamples, Math.floor((i + 1) * samplesPerBucket)));
    let sumSq = 0;
    let count = 0;
    for (let s = start; s < end; s += 1) {
      const sample = pcmBuffer.readInt16LE(s * 2) / 32768;
      sumSq += sample * sample;
      count += 1;
    }
    const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
    rawPeaks.push(rms);
    if (rms > maxPeak) maxPeak = rms;
  }

  if (maxPeak <= 0.0001) {
    return rawPeaks.map(() => 0);
  }
  const norm = Math.max(maxPeak, 0.15);
  return rawPeaks.map((v) => Math.min(1, Number((v / norm).toFixed(3))));
}

function buildAtempoChain(speed: number): string {
  const filters: string[] = [];
  let remaining = Math.max(0.25, Math.min(8, speed));
  while (remaining > 2.0) {
    filters.push("atempo=2.0");
    remaining /= 2.0;
  }
  while (remaining < 0.5) {
    filters.push("atempo=0.5");
    remaining /= 0.5;
  }
  filters.push(`atempo=${remaining.toFixed(4)}`);
  return filters.join(",");
}

function normalizeHexColorForFfmpeg(hex: string | undefined): string {
  if (!hex || hex === "transparent") return "0x141416";
  const cleaned = hex.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{6}$/.test(cleaned)) {
    return `0x${cleaned}`;
  }
  return "0x141416";
}

export interface BuildWindowsRecordArgsInput {
  readonly physicalRect: Rect;
  readonly fps: number;
  readonly hideSystemCursor: boolean;
  readonly outputPath: string;
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly audioDeviceNames?: readonly string[];
}

export function buildWindowsRecordArgs(input: BuildWindowsRecordArgsInput): {
  readonly args: readonly string[];
  readonly width: number;
  readonly height: number;
} {
  const captureW = Math.max(RECORDING_LIMITS.minDimensionPx, Math.round(input.physicalRect.width));
  const captureH = Math.max(RECORDING_LIMITS.minDimensionPx, Math.round(input.physicalRect.height));
  const even = toEvenPhysicalRect({ x: 0, y: 0, width: captureW, height: captureH }, 1, {
    width: input.maxWidth,
    height: input.maxHeight,
  });

  const args: string[] = [
    "-hide_banner",
    "-loglevel",
    "warning",
    "-y",
    "-f",
    "gdigrab",
    "-framerate",
    String(input.fps),
    "-draw_mouse",
    input.hideSystemCursor ? "0" : "1",
    "-offset_x",
    String(Math.round(input.physicalRect.x)),
    "-offset_y",
    String(Math.round(input.physicalRect.y)),
    "-video_size",
    `${captureW}x${captureH}`,
    "-i",
    "desktop",
  ];

  const audioDevices = (input.audioDeviceNames ?? []).filter((d) => d.trim().length > 0);
  for (const device of audioDevices) {
    args.push("-f", "dshow", "-i", `audio=${device}`);
  }

  const videoFilters: string[] = [];
  if (even.width !== captureW || even.height !== captureH) {
    videoFilters.push(`scale=${even.width}:${even.height}:flags=lanczos`);
  }

  if (audioDevices.length > 1) {
    const audioInputs = audioDevices.map((_d, idx) => `[${idx + 1}:a]`).join("");
    const filterParts: string[] = [];
    if (videoFilters.length > 0) {
      filterParts.push(`[0:v]${videoFilters.join(",")}[vout]`);
    }
    filterParts.push(`${audioInputs}amix=inputs=${audioDevices.length}:duration=longest[aout]`);
    args.push("-filter_complex", filterParts.join(";"));
    args.push("-map", videoFilters.length > 0 ? "[vout]" : "0:v", "-map", "[aout]");
  } else {
    if (videoFilters.length > 0) {
      args.push("-vf", videoFilters.join(","));
    }
    args.push("-map", "0:v");
    if (audioDevices.length === 1) {
      args.push("-map", "1:a");
    }
  }

  args.push(
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-tune",
    "zerolatency",
    "-pix_fmt",
    "yuv420p",
    "-g",
    String(Math.max(15, Math.round(input.fps * 2))),
  );

  if (audioDevices.length > 0) {
    args.push("-c:a", "aac", "-b:a", "128k", "-ac", "2", "-ar", "48000");
  }

  args.push(
    "-movflags",
    "+frag_keyframe+empty_moov+default_base_moof",
    "-progress",
    "pipe:1",
    "-nostats",
    input.outputPath,
  );

  return { args, width: even.width, height: even.height };
}

export interface ClampedBoxBlurParams {
  readonly lumaRadius: number;
  readonly lumaPower: number;
  readonly chromaRadius: number;
  readonly chromaPower: number;
}

export function clampBoxBlurParamsForYuv420p(
  cropWidth: number,
  cropHeight: number,
  requestedIntensity: number,
): ClampedBoxBlurParams {
  const requestedRadius = Math.max(2, Math.min(24, Math.round(requestedIntensity || 12)));
  const maxLumaRadius = Math.max(0, Math.floor(Math.min(cropWidth, cropHeight) / 2));
  const chromaWidth = Math.floor(cropWidth / 2);
  const chromaHeight = Math.floor(cropHeight / 2);
  const maxChromaRadius = Math.max(0, Math.floor(Math.min(chromaWidth, chromaHeight) / 2));
  const lumaRadius = Math.min(requestedRadius, maxLumaRadius);
  const chromaRadius = Math.min(lumaRadius, maxChromaRadius);
  const lumaPower = lumaRadius > 0 ? Math.max(1, Math.min(4, Math.round(lumaRadius / 4))) : 1;
  const chromaPower = chromaRadius > 0 ? Math.max(1, Math.min(4, Math.round(chromaRadius / 4))) : 1;
  return { lumaRadius, lumaPower, chromaRadius, chromaPower };
}

export function alignRedactionRectEvenOutward(
  rect: Rect,
  width: number,
  height: number,
): { readonly rx: number; readonly ry: number; readonly rw: number; readonly rh: number } {
  const maxEvenW = Math.max(2, width - (width % 2));
  const maxEvenH = Math.max(2, height - (height % 2));
  const rawLeft = Math.max(0, Math.min(maxEvenW - 2, Math.floor(rect.x * width)));
  const rawTop = Math.max(0, Math.min(maxEvenH - 2, Math.floor(rect.y * height)));
  const rawRight = Math.max(
    rawLeft + 2,
    Math.min(maxEvenW, Math.ceil((rect.x + rect.width) * width)),
  );
  const rawBottom = Math.max(
    rawTop + 2,
    Math.min(maxEvenH, Math.ceil((rect.y + rect.height) * height)),
  );
  const rx = rawLeft - (rawLeft % 2);
  const ry = rawTop - (rawTop % 2);
  const evenRight = Math.min(maxEvenW, Math.max(rx + 2, rawRight + (rawRight % 2)));
  const evenBottom = Math.min(maxEvenH, Math.max(ry + 2, rawBottom + (rawBottom % 2)));
  return { rx, ry, rw: evenRight - rx, rh: evenBottom - ry };
}

function appendRedactionBlockFilter(
  filters: string[],
  currentLabel: string,
  nextLabel: string,
  prefix: string,
  block: RedactEffectBlock,
  width: number,
  height: number,
  enableExpr: string | null,
): void {
  const { rx, ry, rw, rh } = alignRedactionRectEvenOutward(block.rect, width, height);
  const enableSuffix = enableExpr ? `:enable='${enableExpr}'` : "";

  if (block.mode === "solid") {
    filters.push(
      `[${currentLabel}]drawbox=x=${rx}:y=${ry}:w=${rw}:h=${rh}:color=black@1.0:t=fill${enableSuffix}[${nextLabel}]`,
    );
  } else if (block.mode === "mosaic") {
    const blockSize = Math.max(4, Math.min(48, Math.round(block.intensity || 12)));
    let downW = Math.max(1, Math.min(rw, Math.round(rw / blockSize)));
    let downH = Math.max(1, Math.min(rh, Math.round(rh / blockSize)));
    if (rw >= 4 && downW >= rw) downW = Math.max(1, Math.floor(rw / 2));
    if (rh >= 4 && downH >= rh) downH = Math.max(1, Math.floor(rh / 2));
    filters.push(
      `[${currentLabel}]split[${prefix}_mb][${prefix}_mc]`,
      `[${prefix}_mc]crop=${rw}:${rh}:${rx}:${ry},format=rgba,scale=${downW}:${downH}:flags=area,scale=${rw}:${rh}:flags=neighbor[${prefix}_mp]`,
      `[${prefix}_mb][${prefix}_mp]overlay=${rx}:${ry}${enableSuffix}[${nextLabel}]`,
    );
  } else {
    const blur = clampBoxBlurParamsForYuv420p(rw, rh, block.intensity);
    if (blur.lumaRadius <= 0) {
      filters.push(
        `[${currentLabel}]drawbox=x=${rx}:y=${ry}:w=${rw}:h=${rh}:color=black@1.0:t=fill${enableSuffix}[${nextLabel}]`,
      );
    } else {
      filters.push(
        `[${currentLabel}]split[${prefix}_bb][${prefix}_bc]`,
        `[${prefix}_bc]crop=${rw}:${rh}:${rx}:${ry},boxblur=${blur.lumaRadius}:${blur.lumaPower}:${blur.chromaRadius}:${blur.chromaPower}[${prefix}_bp]`,
        `[${prefix}_bb][${prefix}_bp]overlay=${rx}:${ry}${enableSuffix}[${nextLabel}]`,
      );
    }
  }
}

function buildClipRedactionFilters(
  baseLabel: string,
  clip: VideoClip,
  clipIndex: number,
  allClips: readonly VideoClip[],
  effects: readonly VideoEffectBlock[],
  width: number,
  height: number,
  sourceFps: number,
  outputGrid?: {
    readonly clipTimelineStartsSec: readonly number[];
    readonly clipTimelineEndsSec: readonly number[];
    readonly clipFirstFrameSourceSec: readonly number[];
    readonly outputFps: number;
  },
): { readonly filters: readonly string[]; readonly outLabel: string } {
  const frameDurationMs = 1000 / (sourceFps > 0 ? sourceFps : 30);
  const clipSpeed = clip.speed > 0 ? clip.speed : 1;
  const clipTlStartSec = outputGrid?.clipTimelineStartsSec[clipIndex] ?? 0;
  const clipTlEndSec = Math.max(
    outputGrid?.clipTimelineEndsSec[clipIndex] ?? clipTlStartSec,
    clipTlStartSec + 0.001,
  );
  const clipFirstFrameSec =
    outputGrid?.clipFirstFrameSourceSec[clipIndex] ?? clip.sourceStartMs / 1000;
  const activeClipById = new Map<string, { readonly clip: VideoClip; readonly index: number }>(
    allClips.map((c, idx) => [c.id, { clip: c, index: idx }]),
  );

  const computeOutputGridRange = (
    block: RedactEffectBlock,
  ): { readonly gridStartMs: number; readonly gridEndMs: number } | null => {
    if (!outputGrid) return null;
    const owner = activeClipById.get(block.clipId);
    const ownerClip = owner?.clip ?? clip;
    const ownerIndex = owner?.index ?? clipIndex;
    const ownerTlStartSec = outputGrid.clipTimelineStartsSec[ownerIndex] ?? 0;
    const ownerFirstFrameSec =
      outputGrid.clipFirstFrameSourceSec[ownerIndex] ?? ownerClip.sourceStartMs / 1000;
    const ownerSpeed = ownerClip.speed > 0 ? ownerClip.speed : 1;
    const ownerStartMs = Math.max(ownerClip.sourceStartMs, block.sourceStartMs);
    const ownerEndMs = Math.min(ownerClip.sourceEndMs, block.sourceEndMs);
    if (ownerEndMs <= ownerStartMs) return null;
    const rTlStartSec =
      ownerTlStartSec + Math.max(0, ownerStartMs / 1000 - ownerFirstFrameSec) / ownerSpeed;
    const rTlEndSec = Math.max(
      rTlStartSec + 0.0005,
      ownerTlStartSec + Math.max(0, ownerEndMs / 1000 - ownerFirstFrameSec) / ownerSpeed,
    );
    const outFps = Math.max(1, outputGrid.outputFps);
    const kFirst = Math.floor(rTlStartSec * outFps);
    const kLast = Math.max(kFirst, Math.ceil(rTlEndSec * outFps - 1e-9) - 1);
    // Under downstream `fps=outFps:start_time=0:round=near`, output frame `k` (displayed over
    // `[k/outFps, (k+1)/outFps)`) samples from `[(k-0.5)/outFps, (k+0.5)/outFps)`. Expanding
    // redaction enable-windows across every sampled bin guarantees downsampled GIF/PR frames
    // never drop an enabled redaction (including short 1ms clips adjacent to unredacted clips).
    const binStartTlSec = Math.max(0, (kFirst - 0.5) / outFps - 0.001);
    const binEndTlSec = (kLast + 0.5) / outFps + 0.001;
    if (binStartTlSec >= clipTlEndSec || binEndTlSec <= clipTlStartSec) {
      return null;
    }
    return {
      gridStartMs: (clipFirstFrameSec + (binStartTlSec - clipTlStartSec) * clipSpeed) * 1000,
      gridEndMs: (clipFirstFrameSec + (binEndTlSec - clipTlStartSec) * clipSpeed) * 1000,
    };
  };

  // Include redactions owned by this clip, redactions owned by an immediately following split clip
  // whose sub-frame start falls inside a frame emitted by this clip (e.g. split@1001ms at 30fps),
  // AND any redaction whose downsampled output-grid bin overlaps this clip's timeline span.
  const matchedRedacts: Array<{
    readonly block: RedactEffectBlock;
    readonly directOrSourceSeam: boolean;
    readonly gridRange: { readonly gridStartMs: number; readonly gridEndMs: number } | null;
  }> = [];
  for (const effect of effects) {
    if (!effect.enabled || effect.kind !== "redact") continue;
    const gridRange = computeOutputGridRange(effect);
    if (effect.clipId === clip.id) {
      matchedRedacts.push({ block: effect, directOrSourceSeam: true, gridRange });
      continue;
    }
    const owner = activeClipById.get(effect.clipId);
    if (!owner) continue;
    const ownerClip = owner.clip;
    const isContiguousNextSeam =
      ownerClip.sourceStartMs >= clip.sourceEndMs - 1 &&
      ownerClip.sourceStartMs <= clip.sourceEndMs + frameDurationMs &&
      effect.sourceStartMs - frameDurationMs < clip.sourceEndMs;
    if (isContiguousNextSeam || gridRange !== null) {
      matchedRedacts.push({
        block: effect,
        directOrSourceSeam: isContiguousNextSeam,
        gridRange,
      });
    }
  }
  if (matchedRedacts.length === 0) {
    return { filters: [], outLabel: baseLabel };
  }

  const filters: string[] = [];
  let current = baseLabel;
  let idx = 0;

  for (const { block, directOrSourceSeam, gridRange } of matchedRedacts) {
    // A frame at PTS `t` covers `[t, t + frameDurationMs)`. Expand start outward by one
    // frame duration so sub-frame redaction starts (e.g. 1001ms / 1016ms at 30fps) mask
    // the overlapping frame (1000ms) instead of leaking a raw frame, including across clip splits.
    let expandedStartMs = directOrSourceSeam
      ? block.sourceStartMs - frameDurationMs
      : gridRange!.gridStartMs;
    let expandedEndMs = directOrSourceSeam ? block.sourceEndMs : gridRange!.gridEndMs;
    if (directOrSourceSeam && gridRange) {
      expandedStartMs = Math.min(expandedStartMs, gridRange.gridStartMs);
      expandedEndMs = Math.max(expandedEndMs, gridRange.gridEndMs);
    }
    const effectiveStartMs = Math.max(clip.sourceStartMs, expandedStartMs);
    const effectiveEndMs = Math.min(clip.sourceEndMs, expandedEndMs);
    if (effectiveEndMs <= effectiveStartMs) continue;

    const coversStart = expandedStartMs <= clip.sourceStartMs;
    const coversEnd = expandedEndMs >= clip.sourceEndMs;
    const startSecStr = (Math.max(0, expandedStartMs) / 1000).toFixed(4);
    const endSecStr = (effectiveEndMs / 1000 + 0.0005).toFixed(4);
    let enableExpr: string | null = null;
    if (!coversStart && !coversEnd) {
      enableExpr = `between(t,${startSecStr},${endSecStr})`;
    } else if (coversStart && !coversEnd) {
      enableExpr = `lte(t,${endSecStr})`;
    } else if (!coversStart && coversEnd) {
      enableExpr = `gte(t,${startSecStr})`;
    }

    const nextLabel = `v${clipIndex}_red${idx}`;
    appendRedactionBlockFilter(
      filters,
      current,
      nextLabel,
      `v${clipIndex}_r${idx}`,
      block,
      width,
      height,
      enableExpr,
    );

    current = nextLabel;
    idx += 1;
  }

  return { filters, outLabel: current };
}

export interface Pr10MbEncodingPlan {
  readonly hardLimitBytes: number;
  readonly targetBytes: number;
  readonly videoKbps: number;
  readonly maxrateKbps: number;
  readonly bufsizeKbps: number;
  readonly audioKbps: number;
  readonly audioChannels: 1 | null;
  readonly maxWidth: number | null;
  readonly maxFps: number | null;
}

export function computePr10MbEncodingPlan(input: {
  readonly durationSec: number;
  readonly hasAudio: boolean;
  readonly prMaxBytes?: number;
  readonly targetBytesOverride?: number;
}): Pr10MbEncodingPlan {
  const hardLimitBytes = Math.max(256 * 1024, input.prMaxBytes ?? RECORDING_LIMITS.prMaxBytes);
  const defaultTargetBytes = Math.min(
    Math.floor(hardLimitBytes * 0.88),
    RECORDING_LIMITS.prTargetBudgetBytes,
  );
  const targetBytes =
    input.targetBytesOverride !== undefined
      ? Math.max(64 * 1024, Math.min(defaultTargetBytes, Math.floor(input.targetBytesOverride)))
      : defaultTargetBytes;

  const totalKbps = Math.floor((targetBytes * 8) / Math.max(1, input.durationSec) / 1000);
  let audioKbps = 0;
  let audioChannels: 1 | null = null;
  if (input.hasAudio) {
    if (totalKbps >= 600) {
      audioKbps = 96;
    } else if (totalKbps >= 300) {
      audioKbps = 64;
    } else if (totalKbps >= 160) {
      audioKbps = 48;
      audioChannels = 1;
    } else if (totalKbps >= 96) {
      audioKbps = 32;
      audioChannels = 1;
    } else {
      audioKbps = 24;
      audioChannels = 1;
    }
  }

  const rawVideoKbps = totalKbps - audioKbps;
  if (rawVideoKbps < 32) {
    throw new Error("视频时长过长，无法在 PR 大小限制内完成压缩，请先裁剪视频片段或使用原画导出");
  }

  const videoKbps = Math.min(6_000, rawVideoKbps);
  const maxrateKbps = Math.max(videoKbps, Math.round(videoKbps * 1.1));
  const bufsizeKbps = Math.max(videoKbps, Math.round(videoKbps * 1.5));
  const maxWidth =
    videoKbps < 180
      ? 480
      : videoKbps < 320
        ? 640
        : videoKbps < 650
          ? 960
          : videoKbps < 1200
            ? 1280
            : null;
  const maxFps = videoKbps < 140 ? 15 : videoKbps < 240 ? 20 : videoKbps < 400 ? 24 : null;

  return {
    hardLimitBytes,
    targetBytes,
    videoKbps,
    maxrateKbps,
    bufsizeKbps,
    audioKbps,
    audioChannels,
    maxWidth,
    maxFps,
  };
}

function resolveEffectiveClips(
  config: TranscodeHelperConfig,
  durationMs: number,
): readonly VideoClip[] {
  const safeDurationMs = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
  // Never fall back to legacy trim/cut or full uncut raw video when `clips` is explicitly provided
  // (including `clips: []` or out-of-bounds clips): clamp to actual source duration and keep every
  // positive >= 1ms clip so 1ms redacted split clips (e.g. [1001, 1002)) never lose privacy masks.
  if (config.clips !== undefined) {
    const clamped: VideoClip[] = [];
    for (const clip of config.clips) {
      if (!Number.isFinite(clip.sourceStartMs) || !Number.isFinite(clip.sourceEndMs)) {
        continue;
      }
      const startMs = Math.max(0, Math.min(safeDurationMs, clip.sourceStartMs));
      const endMs = Math.max(startMs, Math.min(safeDurationMs, clip.sourceEndMs));
      if (endMs - startMs < 1) {
        continue;
      }
      clamped.push({
        ...clip,
        sourceStartMs: startMs,
        sourceEndMs: endMs,
      });
    }
    return clamped;
  }
  const trimStart = Math.max(0, Math.min(safeDurationMs, config.trim?.startMs ?? 0));
  const trimEnd = Math.max(
    trimStart,
    Math.min(safeDurationMs, config.trim?.endMs ?? safeDurationMs),
  );
  if (trimEnd - trimStart < 1) {
    return [];
  }
  const cuts = (config.cutSegments ?? [])
    .filter((seg) => seg.endMs > seg.startMs)
    .toSorted((a, b) => a.startMs - b.startMs);

  const clips: VideoClip[] = [];
  let cursor = trimStart;
  let idx = 0;
  for (const cut of cuts) {
    const cs = Math.max(trimStart, Math.min(trimEnd, cut.startMs));
    const ce = Math.max(cs, Math.min(trimEnd, cut.endMs));
    if (cs - cursor >= 1) {
      clips.push({
        id: `seg-${idx++}`,
        sourceStartMs: cursor,
        sourceEndMs: cs,
        speed: 1,
        mute: false,
      });
    }
    cursor = Math.max(cursor, ce);
  }
  if (trimEnd - cursor >= 1) {
    clips.push({
      id: `seg-${idx++}`,
      sourceStartMs: cursor,
      sourceEndMs: trimEnd,
      speed: 1,
      mute: false,
    });
  }
  return clips;
}

export function buildWindowsTranscodeArgs(
  config: TranscodeHelperConfig,
  source: ProbedMediaInfo,
  options?: { readonly prTargetBytesOverride?: number },
): {
  readonly args: readonly string[];
  readonly expectedDurationMs: number;
  readonly prPlan?: Pr10MbEncodingPlan;
} {
  if (config.format === "faststart-remux") {
    if (
      config.clips !== undefined ||
      config.trim !== undefined ||
      (config.cutSegments?.length ?? 0) > 0
    ) {
      const remuxDuration =
        Number.isFinite(source.durationMs) && source.durationMs > 0 ? source.durationMs : 0;
      if (resolveEffectiveClips(config, remuxDuration).length === 0) {
        throw new Error("时间线为空，无法导出视频");
      }
    }
    return {
      args: [
        "-hide_banner",
        "-loglevel",
        "warning",
        "-y",
        "-i",
        config.inputPath,
        ...(config.muteAudio ? ["-c:v", "copy", "-an"] : ["-c", "copy"]),
        "-movflags",
        "+faststart",
        "-progress",
        "pipe:1",
        "-nostats",
        config.outputPath,
      ],
      expectedDurationMs: Math.max(100, source.durationMs),
    };
  }

  if (
    !Number.isFinite(source.width) ||
    !Number.isFinite(source.height) ||
    source.width < 2 ||
    source.height < 2 ||
    !Number.isFinite(source.durationMs) ||
    source.durationMs <= 0
  ) {
    throw new Error("无法获取源视频的有效分辨率或时长，已中止转码");
  }

  const clips = resolveEffectiveClips(config, source.durationMs);
  if (clips.length === 0) {
    throw new Error("时间线为空，无法导出视频");
  }
  const includeAudio = source.hasAudio && !config.muteAudio && config.format !== "gif-compact";
  const hasActiveRedactions = (config.effects ?? []).some(
    (effect) => effect.enabled && effect.kind === "redact",
  );
  // Normalize VFR streams to constant frame rate before trimming/redacting so long held
  // VFR frames (e.g. a 500ms static screen frame spanning a redaction start) can never leak.
  const redactionFps = Math.max(30, Math.min(60, Math.round(source.fps > 0 ? source.fps : 30)));

  const filterParts: string[] = [];
  const concatInputs: string[] = [];

  let perClipVideoInputs: string[] | null = null;
  if (hasActiveRedactions) {
    // Apply source-PTS redactions BEFORE per-clip PTS-first trimming and CFR resampling so
    // VFR source frames originating inside a redacted interval (e.g. a 1016.667ms frame carried
    // forward across a split seam) are masked before resampling. Importantly, we do NOT run
    // `fps=...` here before `trim=end=...`, because resampling first can pull a frame at
    // original PTS >= end (e.g. NTSC 30000/1001 frame 60 at 2002ms) backward before `end`.
    const activeClipById = new Map<string, VideoClip>(clips.map((c) => [c.id, c]));
    const enabledRedacts = (config.effects ?? []).filter(
      (effect): effect is RedactEffectBlock => effect.enabled && effect.kind === "redact",
    );
    if (enabledRedacts.some((effect) => !activeClipById.has(effect.clipId))) {
      throw new Error("存在无法匹配到有效时间线片段的隐私遮罩，已中止导出");
    }
    const activeRedacts = enabledRedacts;
    const hasOverlappingSourceClips = clips.some((a, idxA) =>
      clips.some(
        (b, idxB) =>
          idxB > idxA && a.sourceStartMs < b.sourceEndMs && b.sourceStartMs < a.sourceEndMs,
      ),
    );

    const appendPreFpsRedactions = (
      inputLabel: string,
      blocks: readonly RedactEffectBlock[],
      prefix: string,
    ): string => {
      let current = inputLabel;
      let idx = 0;
      for (const block of blocks) {
        const ownerClip = activeClipById.get(block.clipId);
        if (!ownerClip) continue;
        const startMs = Math.max(ownerClip.sourceStartMs, block.sourceStartMs);
        const endMs = Math.min(ownerClip.sourceEndMs, block.sourceEndMs);
        if (endMs <= startMs) continue;

        const coversSourceStart = startMs <= 0;
        const coversSourceEnd = endMs >= source.durationMs;
        const startSecStr = Math.max(0, startMs / 1000 - 0.0005).toFixed(4);
        const endSecStr = (endMs / 1000).toFixed(4);
        let enableExpr: string | null = null;
        if (!coversSourceStart && !coversSourceEnd) {
          enableExpr = `gte(t,${startSecStr})*lt(t,${endSecStr})`;
        } else if (coversSourceStart && !coversSourceEnd) {
          enableExpr = `lt(t,${endSecStr})`;
        } else if (!coversSourceStart && coversSourceEnd) {
          enableExpr = `gte(t,${startSecStr})`;
        }

        const nextLabel = `${prefix}_pr${idx}`;
        appendRedactionBlockFilter(
          filterParts,
          current,
          nextLabel,
          `${prefix}_p${idx}`,
          block,
          source.width,
          source.height,
          enableExpr,
        );
        current = nextLabel;
        idx += 1;
      }
      return current;
    };

    if (!hasOverlappingSourceClips) {
      const preLabel = appendPreFpsRedactions("0:v", activeRedacts, "vpre");
      if (clips.length === 1) {
        perClipVideoInputs = [preLabel];
      } else {
        const splitLabels = clips.map((_, idx) => `[vpre${idx}]`).join("");
        filterParts.push(`[${preLabel}]split=${clips.length}${splitLabels}`);
        perClipVideoInputs = clips.map((_, idx) => `vpre${idx}`);
      }
    } else {
      const rawSplitLabels = clips.map((_, idx) => `[vraw${idx}]`).join("");
      filterParts.push(`[0:v]split=${clips.length}${rawSplitLabels}`);
      perClipVideoInputs = [];
      for (let i = 0; i < clips.length; i += 1) {
        const clip = clips[i]!;
        const clipBlocks = activeRedacts.filter((b) => {
          if (b.clipId === clip.id) return true;
          const ownerClip = activeClipById.get(b.clipId);
          if (!ownerClip) return false;
          // Also include pre-fps redactions from non-overlapping clips so CFR `fps` resampling
          // cannot carry a redacted VFR source frame across a split seam into this clip.
          return (
            ownerClip.sourceEndMs <= clip.sourceStartMs ||
            ownerClip.sourceStartMs >= clip.sourceEndMs
          );
        });
        const preLabel = appendPreFpsRedactions(`vraw${i}`, clipBlocks, `vpre${i}`);
        perClipVideoInputs.push(preLabel);
      }
    }
  }

  // shortcut: Windows ffmpeg transcode renders timeline clips, backdrop padding, per-clip redactions, PR budget & GIF palette;
  // GPU vector callout / spring auto-zoom / click-ripple compositing (matching Swift VideoEffectsCompositor) is deferred to Phase 2.
  const nominalFps = hasActiveRedactions
    ? redactionFps
    : Math.max(1, Math.min(240, Math.round(source.fps > 0 ? source.fps : 30)));
  const clipTimelineStartsSec: number[] = [];
  const clipTimelineEndsSec: number[] = [];
  const clipFirstFrameSourceSec: number[] = [];
  let totalOutputSec = 0;
  let concatCursorSec = 0;
  for (const clip of clips) {
    const startSec = Math.max(0, Math.min(source.durationMs / 1000, clip.sourceStartMs / 1000));
    const endSec = Math.max(startSec, Math.min(source.durationMs / 1000, clip.sourceEndMs / 1000));
    const speed = clip.speed > 0 ? clip.speed : 1;
    const firstGridIdx = Math.ceil(startSec * nominalFps - 1e-6);
    const hasGridFrame = firstGridIdx / nominalFps < endSec - 1e-6;
    const lastGridIdx = hasGridFrame ? Math.floor((endSec - 1e-6) * nominalFps) : firstGridIdx;
    const emittedFrames = hasGridFrame ? Math.max(1, lastGridIdx - firstGridIdx + 1) : 1;
    const firstFrameSrcSec = hasGridFrame ? firstGridIdx / nominalFps : startSec;
    // In FFmpeg `concat`, a single-frame AVTB segment (`emittedFrames <= 1`) advances the next
    // segment's PTS by 0 while multi-frame segments advance by `emittedFrames / nominalFps / speed`.
    const concatAdvanceSec = emittedFrames <= 1 ? 0 : emittedFrames / nominalFps / speed;
    clipTimelineStartsSec.push(concatCursorSec);
    concatCursorSec += concatAdvanceSec;
    clipTimelineEndsSec.push(concatCursorSec);
    clipFirstFrameSourceSec.push(firstFrameSrcSec);
    totalOutputSec += Math.max(0.001, (endSec - startSec) / speed);
  }

  let prPlan: Pr10MbEncodingPlan | undefined;
  if (config.format === "mp4-pr-10mb") {
    prPlan = computePr10MbEncodingPlan({
      durationSec: totalOutputSec,
      hasAudio: includeAudio,
      prMaxBytes: config.prMaxBytes,
      targetBytesOverride: options?.prTargetBytesOverride,
    });
  }
  const outputDownsampleFps =
    config.format === "gif-compact"
      ? (config.gifFps ?? RECORDING_LIMITS.gifDefaultFps)
      : prPlan?.maxFps !== null && prPlan !== undefined && prPlan.maxFps < nominalFps
        ? prPlan.maxFps
        : null;
  const clipOutputGrid =
    outputDownsampleFps !== null
      ? {
          clipTimelineStartsSec,
          clipTimelineEndsSec,
          clipFirstFrameSourceSec,
          outputFps: outputDownsampleFps,
        }
      : undefined;

  for (let i = 0; i < clips.length; i += 1) {
    const clip = clips[i]!;
    const startSec = Math.max(0, Math.min(source.durationMs / 1000, clip.sourceStartMs / 1000));
    // Strictly respect the user's trimmed clip end (never expand to a 50ms floor that would
    // expose frames after clip.sourceEndMs).
    const endSec = Math.max(startSec, Math.min(source.durationMs / 1000, clip.sourceEndMs / 1000));
    const clipSourceDurSec = Math.max(0.001, endSec - startSec);
    const speed = clip.speed > 0 ? clip.speed : 1;
    const clipOutputSec = Math.max(0.001, (endSec - startSec) / speed);
    const firstGridIdx = Math.ceil(startSec * nominalFps - 1e-6);
    const hasGridFrame = firstGridIdx / nominalFps < endSec - 1e-6;
    const effectivePadSec = Math.max(0.15, endSec + 2 / nominalFps).toFixed(3);

    // Strict PTS-first trim & CFR resampling:
    // 1. Cut original frames at `endSec` BEFORE any `fps` filter so non-integer framerates
    //    (e.g. 30000/1001 NTSC) can NEVER pull a frame with original PTS >= endSec backward.
    // 2. Clone the last surviving covering frame past `endSec` so VFR held frames and sub-frame
    //    clips never collapse to 0 frames.
    // 3. When `[startSec, endSec)` contains at least one `k/nominalFps` grid point, resample on
    //    the shared `start_time=0` grid (`round=near`) so contiguous split clips (e.g. split@1001ms)
    //    never pull the preceding clip's 1000ms frame into the right clip and CFR 30/60/24fps
    //    streams never suffer periodic `AVTB` truncation frame drops. Only sub-frame clips with
    //    no `k/nominalFps` grid point shift `startSec -> 0` to emit their covering frame.
    const trimChain = hasGridFrame
      ? [
          "settb=AVTB",
          `trim=end=${endSec.toFixed(6)}`,
          `tpad=stop_mode=clone:stop_duration=${effectivePadSec}`,
          `fps=${nominalFps}:start_time=0:round=near:eof_action=pass`,
          "settb=AVTB",
          `trim=start=${startSec.toFixed(6)}:end=${endSec.toFixed(6)}`,
        ].join(",")
      : [
          "settb=AVTB",
          `trim=end=${endSec.toFixed(6)}`,
          `tpad=stop_mode=clone:stop_duration=${effectivePadSec}`,
          `setpts=PTS-${startSec.toFixed(6)}/TB`,
          `fps=${nominalFps}:start_time=0:round=near:eof_action=pass`,
          "settb=AVTB",
          `trim=start=0:end=${clipSourceDurSec.toFixed(6)}`,
          `setpts=PTS+${startSec.toFixed(6)}/TB`,
        ].join(",");

    const clipVideoInput = perClipVideoInputs ? perClipVideoInputs[i]! : "0:v";
    const clipRedactions = buildClipRedactionFilters(
      `vtrim${i}`,
      clip,
      i,
      clips,
      config.effects ?? [],
      source.width,
      source.height,
      nominalFps,
      clipOutputGrid,
    );

    const postTrimOps = [`setpts=(PTS-STARTPTS)/${speed.toFixed(4)}`];
    if (clip.transitionIn === "fade") {
      postTrimOps.push(`fade=t=in:st=0:d=${Math.min(0.2, clipOutputSec / 2).toFixed(3)}`);
    }

    if (clipRedactions.filters.length > 0) {
      filterParts.push(`[${clipVideoInput}]${trimChain}[vtrim${i}]`);
      filterParts.push(...clipRedactions.filters);
      filterParts.push(`[${clipRedactions.outLabel}]${postTrimOps.join(",")}[v${i}]`);
    } else {
      filterParts.push(`[${clipVideoInput}]${trimChain},${postTrimOps.join(",")}[v${i}]`);
    }
    concatInputs.push(`[v${i}]`);

    if (includeAudio) {
      const aChain = [
        `atrim=start=${startSec.toFixed(3)}:end=${endSec.toFixed(3)}`,
        "asetpts=PTS-STARTPTS",
        buildAtempoChain(speed),
      ];
      if (clip.mute) {
        aChain.push("volume=0");
      }
      filterParts.push(`[0:a]${aChain.join(",")}[a${i}]`);
      concatInputs.push(`[a${i}]`);
    }
  }

  let videoLabel = "vcat";
  if (clips.length === 1) {
    videoLabel = "v0";
  } else {
    const outStreams = includeAudio ? "[vcat][acat]" : "[vcat]";
    filterParts.push(
      `${concatInputs.join("")}concat=n=${clips.length}:v=1:a=${includeAudio ? 1 : 0}${outStreams}`,
    );
  }
  const audioLabel = includeAudio ? (clips.length === 1 ? "a0" : "acat") : null;

  const backdrop = config.globalEffects?.backdrop ?? FRAME_PRESETS.none;
  const aspectRatio = config.globalEffects?.aspectRatio ?? "auto";
  if (backdrop.preset !== "none" || aspectRatio !== "auto") {
    const layout = computeStageLayout(source.width, source.height, backdrop, aspectRatio);
    const color =
      backdrop.preset !== "none" ? normalizeHexColorForFfmpeg(backdrop.background) : "0x000000";
    const stageOps: string[] = [];
    if (
      layout.videoFrameRect.width !== source.width ||
      layout.videoFrameRect.height !== source.height
    ) {
      stageOps.push(
        `scale=${layout.videoFrameRect.width}:${layout.videoFrameRect.height}:flags=lanczos`,
        "setsar=1",
      );
    }
    if (
      layout.stageWidth !== layout.videoFrameRect.width ||
      layout.stageHeight !== layout.videoFrameRect.height
    ) {
      stageOps.push(
        `pad=${layout.stageWidth}:${layout.stageHeight}:${layout.videoFrameRect.x}:${layout.videoFrameRect.y}:color=${color}`,
      );
    }
    if (stageOps.length > 0) {
      if (!stageOps.includes("setsar=1")) {
        stageOps.push("setsar=1");
      }
      filterParts.push(`[${videoLabel}]${stageOps.join(",")}[vstage]`);
      videoLabel = "vstage";
    }
  }

  const expectedDurationMs = Math.max(100, Math.round(totalOutputSec * 1000));

  if (config.format === "gif-compact") {
    const gifFps = config.gifFps ?? RECORDING_LIMITS.gifDefaultFps;
    const gifMaxWidth = config.gifMaxWidth ?? RECORDING_LIMITS.gifMaxWidth;
    // Pad the final frame past 1/gifFps before downsampling so a valid single-frame / short
    // timeline (e.g. [1, 2) or [1001, 1002)) is never dropped by `fps=${gifFps}`, while trimming
    // back to `totalOutputSec` keeps longer GIFs at their exact intended duration.
    const gifPadSec = (1 / Math.max(1, gifFps) + 0.05).toFixed(3);
    const gifEndSec = Math.max(0.001, totalOutputSec).toFixed(6);
    filterParts.push(
      `[${videoLabel}]settb=AVTB,tpad=stop_mode=clone:stop_duration=${gifPadSec},fps=${gifFps}:start_time=0:round=near:eof_action=pass,settb=AVTB,trim=start=0:end=${gifEndSec},scale='min(iw,${gifMaxWidth})':-2:flags=lanczos,split[gs0][gs1]`,
      "[gs0]palettegen=stats_mode=diff[gpal]",
      "[gs1][gpal]paletteuse=dither=bayer:bayer_scale=3[vout]",
    );
    return {
      args: [
        "-hide_banner",
        "-loglevel",
        "warning",
        "-y",
        "-i",
        config.inputPath,
        "-filter_complex",
        filterParts.join(";"),
        "-map",
        "[vout]",
        "-progress",
        "pipe:1",
        "-nostats",
        config.outputPath,
      ],
      expectedDurationMs,
    };
  }

  if (prPlan) {
    const prFilters: string[] = [];
    if (prPlan.maxFps !== null) {
      const prPadSec = (1 / Math.max(1, prPlan.maxFps) + 0.05).toFixed(3);
      const prEndSec = Math.max(0.001, totalOutputSec).toFixed(6);
      prFilters.push(
        "settb=AVTB",
        `tpad=stop_mode=clone:stop_duration=${prPadSec}`,
        `fps=${prPlan.maxFps}:start_time=0:round=near:eof_action=pass`,
        "settb=AVTB",
        `trim=start=0:end=${prEndSec}`,
      );
    }
    if (prPlan.maxWidth !== null) {
      prFilters.push(`scale='min(iw,${prPlan.maxWidth})':-2:flags=lanczos`, "setsar=1");
    }
    if (prFilters.length > 0) {
      filterParts.push(`[${videoLabel}]${prFilters.join(",")}[vpr]`);
      videoLabel = "vpr";
    }
  }

  const args: string[] = [
    "-hide_banner",
    "-loglevel",
    "warning",
    "-y",
    "-i",
    config.inputPath,
    "-filter_complex",
    filterParts.join(";"),
    "-map",
    `[${videoLabel}]`,
  ];

  if (audioLabel) {
    args.push("-map", `[${audioLabel}]`);
  }

  args.push("-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "medium");

  if (prPlan) {
    args.push(
      "-b:v",
      `${prPlan.videoKbps}k`,
      "-maxrate",
      `${prPlan.maxrateKbps}k`,
      "-bufsize",
      `${prPlan.bufsizeKbps}k`,
    );
  } else {
    args.push("-crf", "20");
  }

  if (audioLabel) {
    args.push("-c:a", "aac", "-b:a", `${prPlan ? prPlan.audioKbps : 128}k`);
    if (prPlan?.audioChannels) {
      args.push("-ac", String(prPlan.audioChannels));
    }
  }

  args.push("-movflags", "+faststart", "-progress", "pipe:1", "-nostats", config.outputPath);

  return { args, expectedDurationMs, ...(prPlan ? { prPlan } : {}) };
}

function defaultExecCommand(
  binary: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }> {
  return new Promise((resolvePromise) => {
    execFile(
      binary,
      [...args],
      {
        timeout: timeoutMs,
        maxBuffer: MAX_BUFFER_BYTES,
        encoding: "utf8",
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const exitCode =
          error && typeof (error as { code?: unknown }).code === "number"
            ? (error as { code: number }).code
            : error
              ? 1
              : 0;
        resolvePromise({ stdout: stdout ?? "", stderr: stderr ?? "", exitCode });
      },
    );
  });
}

function parseFrameRate(raw: string | undefined): number {
  if (!raw) return 30;
  const parts = raw.split("/");
  if (parts.length === 2) {
    const num = Number.parseFloat(parts[0] ?? "");
    const den = Number.parseFloat(parts[1] ?? "");
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return Math.max(1, Math.round(num / den));
    }
  }
  const single = Number.parseFloat(raw);
  return Number.isFinite(single) && single > 0 ? Math.max(1, Math.round(single)) : 30;
}

function escapeConcatPath(filePath: string): string {
  return filePath.replace(/\\/g, "/").replace(/'/g, "'\\''");
}

function computeDecodeTimeoutMs(expectedDurationMs?: number, sizeBytes?: number): number {
  const durationExtraMs =
    expectedDurationMs && expectedDurationMs > 0 ? Math.round(expectedDurationMs * 0.25) : 0;
  const sizeExtraMs =
    sizeBytes && sizeBytes > 0 ? Math.round((sizeBytes / (4 * 1024 * 1024)) * 1_000) : 0;
  return Math.max(
    RECOVER_TIMEOUT_MS,
    Math.min(30 * 60_000, RECOVER_TIMEOUT_MS + Math.max(durationExtraMs, sizeExtraMs)),
  );
}

export function computeRecoverTimeoutMs(expectedDurationMs?: number, sizeBytes?: number): number {
  const durationExtraMs =
    expectedDurationMs && expectedDurationMs > 0 ? Math.round(expectedDurationMs * 0.5) : 0;
  const sizeExtraMs =
    sizeBytes && sizeBytes > 0 ? Math.round((sizeBytes / (2 * 1024 * 1024)) * 1_000) : 0;
  return Math.max(
    RECOVER_TIMEOUT_MS,
    Math.min(30 * 60_000, RECOVER_TIMEOUT_MS + Math.max(durationExtraMs, sizeExtraMs)),
  );
}

function computePacketProbeTimeoutMs(sizeBytes: number): number {
  const extraMs = Math.round((Math.max(0, sizeBytes) / (2 * 1024 * 1024)) * 1_000);
  return Math.max(60_000, Math.min(5 * 60_000, 30_000 + extraMs));
}

function isDurationSignificantlyShort(actualMs: number, expectedMs: number): boolean {
  if (expectedMs <= 500) return false;
  // Cap tolerated muxer/progress drift at 500ms (or 10% for sub-5s clips) so even a 2s clean
  // moof-boundary truncation on a 22s+ recording is detected instead of hidden inside a 10% band.
  const maxAllowedDriftMs = Math.min(500, Math.floor(expectedMs * 0.1));
  return actualMs < expectedMs - maxAllowedDriftMs;
}

export interface WindowsPartsMeta {
  readonly expectedSegmentCount: number;
  readonly expectedDurationMs: number;
  readonly abnormalStop?: boolean;
  readonly stopErrorDetail?: string;
  readonly confirmedParts?: readonly string[];
  readonly unconfirmedParts?: readonly string[];
}

function parsePartNameList(value: unknown): readonly string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || !/^part-\d+\.mp4$/i.test(entry)) {
      return null;
    }
    out.push(entry);
  }
  return out;
}

function parsePartsMetaJson(raw: string): WindowsPartsMeta | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (
      typeof rec.expectedSegmentCount !== "number" ||
      !Number.isInteger(rec.expectedSegmentCount) ||
      rec.expectedSegmentCount < 0
    ) {
      return null;
    }
    if (
      typeof rec.expectedDurationMs !== "number" ||
      !Number.isFinite(rec.expectedDurationMs) ||
      rec.expectedDurationMs < 0
    ) {
      return null;
    }
    if (rec.abnormalStop !== undefined && typeof rec.abnormalStop !== "boolean") {
      return null;
    }
    if (rec.stopErrorDetail !== undefined && typeof rec.stopErrorDetail !== "string") {
      return null;
    }
    const confirmedParts = parsePartNameList(rec.confirmedParts);
    const unconfirmedParts = parsePartNameList(rec.unconfirmedParts);
    if (confirmedParts === null || unconfirmedParts === null) {
      return null;
    }
    return {
      expectedSegmentCount: rec.expectedSegmentCount,
      expectedDurationMs: Math.round(rec.expectedDurationMs),
      ...(rec.abnormalStop === true ? { abnormalStop: true } : {}),
      ...(typeof rec.stopErrorDetail === "string" && rec.stopErrorDetail.length > 0
        ? { stopErrorDetail: rec.stopErrorDetail }
        : {}),
      ...(rec.confirmedParts !== undefined ? { confirmedParts } : {}),
      ...(rec.unconfirmedParts !== undefined ? { unconfirmedParts } : {}),
    };
  } catch {
    return null;
  }
}

async function readOptionalMetaFile(
  filePath: string,
): Promise<
  | { readonly status: "ok"; readonly raw: string }
  | { readonly status: "missing" }
  | { readonly status: "error" }
> {
  try {
    const raw = await readFile(filePath, "utf8");
    return { status: "ok", raw };
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code === "ENOENT") {
      return { status: "missing" };
    }
    return { status: "error" };
  }
}

async function readWindowsPartsMeta(partsDir: string): Promise<WindowsPartsMeta | null> {
  const [progressRes, abnormalRes] = await Promise.all([
    readOptionalMetaFile(join(partsDir, WINDOWS_RECORDING_PARTS_META_FILE)),
    readOptionalMetaFile(join(partsDir, WINDOWS_RECORDING_PARTS_ABNORMAL_FILE)),
  ]);
  const progressMeta = progressRes.status === "ok" ? parsePartsMetaJson(progressRes.raw) : null;
  const abnormalMeta = abnormalRes.status === "ok" ? parsePartsMetaJson(abnormalRes.raw) : null;
  // Fail closed on any non-ENOENT read error OR corrupt/empty parts-meta.json (e.g. truncated
  // JSON `{` or `{}` missing expectedSegmentCount >= 1) so recovery never misclassifies an
  // abnormal/corrupt session as complete and deletes original segments.
  const hasAbnormalFile = abnormalRes.status === "ok" || abnormalRes.status === "error";
  const progressCorruptOrUnreadable =
    progressRes.status === "error" ||
    (progressRes.status === "ok" &&
      (progressMeta === null ||
        (!progressMeta.abnormalStop &&
          (progressMeta.expectedSegmentCount <= 0 || progressMeta.expectedDurationMs <= 0))));
  if (!progressMeta && !abnormalMeta && !hasAbnormalFile && !progressCorruptOrUnreadable) {
    return null;
  }
  const expectedSegmentCount = Math.max(
    progressMeta?.expectedSegmentCount ?? 0,
    abnormalMeta?.expectedSegmentCount ?? 0,
  );
  const expectedDurationMs = Math.max(
    progressMeta?.expectedDurationMs ?? 0,
    abnormalMeta?.expectedDurationMs ?? 0,
  );
  const abnormalStop = Boolean(
    hasAbnormalFile ||
    progressCorruptOrUnreadable ||
    progressMeta?.abnormalStop ||
    abnormalMeta?.abnormalStop,
  );
  const stopErrorDetail = abnormalMeta?.stopErrorDetail ?? progressMeta?.stopErrorDetail;
  const confirmedMerged = new Set<string>();
  for (const name of progressMeta?.confirmedParts ?? []) confirmedMerged.add(name);
  for (const name of abnormalMeta?.confirmedParts ?? []) confirmedMerged.add(name);
  const unconfirmedMerged = new Set<string>();
  for (const name of progressMeta?.unconfirmedParts ?? []) unconfirmedMerged.add(name);
  for (const name of abnormalMeta?.unconfirmedParts ?? []) unconfirmedMerged.add(name);
  for (const confirmedName of confirmedMerged) {
    unconfirmedMerged.delete(confirmedName);
  }
  const hasConfirmedField =
    progressMeta?.confirmedParts !== undefined || abnormalMeta?.confirmedParts !== undefined;
  return {
    expectedSegmentCount,
    expectedDurationMs,
    ...(abnormalStop ? { abnormalStop: true } : {}),
    ...(stopErrorDetail ? { stopErrorDetail } : {}),
    ...(hasConfirmedField ? { confirmedParts: Array.from(confirmedMerged).toSorted() } : {}),
    ...(unconfirmedMerged.size > 0
      ? { unconfirmedParts: Array.from(unconfirmedMerged).toSorted() }
      : {}),
  };
}

async function isGenuineRegularFileUnderParent(targetPath: string): Promise<boolean> {
  try {
    const st = await lstat(targetPath);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    const [resolvedTarget, resolvedParent] = await Promise.all([
      realpath(targetPath),
      realpath(dirname(targetPath)),
    ]);
    return (
      normalizeComparablePath(resolvedTarget, process.platform) ===
      normalizeComparablePath(join(resolvedParent, basename(targetPath)), process.platform)
    );
  } catch {
    return false;
  }
}

async function isGenuineDirUnderParent(targetPath: string): Promise<boolean> {
  try {
    const st = await lstat(targetPath);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    const [resolvedTarget, resolvedParent] = await Promise.all([
      realpath(targetPath),
      realpath(dirname(targetPath)),
    ]);
    return (
      normalizeComparablePath(resolvedTarget, process.platform) ===
      normalizeComparablePath(join(resolvedParent, basename(targetPath)), process.platform)
    );
  } catch {
    return false;
  }
}

async function scanWinPartFiles(partsDir: string): Promise<{
  readonly files: string[];
  readonly hasMissingOrEmptySegments: boolean;
  readonly meta: WindowsPartsMeta | null;
}> {
  if (!(await isGenuineDirUnderParent(partsDir))) {
    return { files: [], hasMissingOrEmptySegments: false, meta: null };
  }
  const meta = await readWindowsPartsMeta(partsDir);
  let entries: string[];
  try {
    entries = await readdir(partsDir);
  } catch {
    return { files: [], hasMissingOrEmptySegments: false, meta };
  }
  const unconfirmedLower = new Set(
    (meta?.unconfirmedParts ?? []).map((name) => name.toLowerCase()),
  );
  const unconfirmedIndices = new Set<number>();
  for (const name of meta?.unconfirmedParts ?? []) {
    const m = /^part-(\d+)\.mp4$/i.exec(name);
    if (m?.[1]) {
      const idx = Number.parseInt(m[1], 10);
      if (Number.isFinite(idx) && idx >= 0) {
        unconfirmedIndices.add(idx);
      }
    }
  }
  for (const name of entries) {
    const isoMatch = /^unconfirmed-resume-part-(\d+)\.mp4$/i.exec(name);
    if (isoMatch?.[1]) {
      const idx = Number.parseInt(isoMatch[1], 10);
      if (Number.isFinite(idx) && idx >= 0) {
        unconfirmedIndices.add(idx);
      }
    }
  }

  const confirmedLower = new Set((meta?.confirmedParts ?? []).map((name) => name.toLowerCase()));
  const parsedParts: Array<{ readonly index: number; readonly name: string }> = [];
  let hasMissingOrEmptySegments = false;
  for (const name of entries) {
    const match = /^part-(\d+)\.mp4$/i.exec(name);
    if (!match?.[1]) continue;
    const index = Number.parseInt(match[1], 10);
    if (!Number.isFinite(index) || index < 0) continue;
    const nameLower = name.toLowerCase();
    if (unconfirmedLower.has(nameLower)) {
      // Unrenamed `part-NNN.mp4` still sitting on disk (not isolated as `unconfirmed-resume-part-`):
      // exclude from auto-merge so unconfirmed frames never leak, and if non-empty or unreadable,
      // flag `hasMissingOrEmptySegments` so recovery preserves staging as `partial: true`.
      const fullPath = join(partsDir, name);
      const st = await lstat(fullPath).catch(() => null);
      if (!st || !st.isFile() || st.isSymbolicLink() || st.size > 0) {
        hasMissingOrEmptySegments = true;
      }
      unconfirmedIndices.add(index);
      continue;
    }
    if (confirmedLower.size > 0 && !confirmedLower.has(nameLower)) {
      // Unlisted segment when `confirmedParts` metadata is present: exclude it from auto-merge so
      // unconfirmed frames never silently leak, AND if the file is non-empty or unreadable, mark
      // `hasMissingOrEmptySegments = true` so recovery reports `partial: true` and preserves the
      // staging directory instead of deleting unexplained recorded material.
      const fullPath = join(partsDir, name);
      const st = await lstat(fullPath).catch(() => null);
      if (!st || !st.isFile() || st.isSymbolicLink() || st.size > 0) {
        hasMissingOrEmptySegments = true;
      }
      unconfirmedIndices.add(index);
      continue;
    }
    parsedParts.push({ index, name });
  }
  parsedParts.sort((a, b) => a.index - b.index || a.name.localeCompare(b.name));

  const valid: Array<{ readonly index: number; readonly name: string; readonly path: string }> = [];

  for (const entry of parsedParts) {
    const fullPath = join(partsDir, entry.name);
    if (!(await isGenuineRegularFileUnderParent(fullPath))) {
      hasMissingOrEmptySegments = true;
      continue;
    }
    try {
      const st = await lstat(fullPath);
      if (st.isFile() && !st.isSymbolicLink() && st.size > 0) {
        valid.push({ index: entry.index, name: entry.name, path: fullPath });
      } else {
        hasMissingOrEmptySegments = true;
      }
    } catch {
      hasMissingOrEmptySegments = true;
    }
  }

  // Detect real missing segment gaps while tolerating index gaps explicitly accounted for by
  // isolated/unconfirmed failed-resume attempts.
  const validIndices = new Set(valid.map((entry) => entry.index));
  const maxValidIndex = valid.length > 0 ? valid.at(-1)!.index : -1;
  for (let idx = 0; idx <= maxValidIndex; idx += 1) {
    if (!validIndices.has(idx) && !unconfirmedIndices.has(idx)) {
      hasMissingOrEmptySegments = true;
      break;
    }
  }
  if (meta?.confirmedParts) {
    const validLower = new Set(valid.map((entry) => entry.name.toLowerCase()));
    for (const confirmedName of meta.confirmedParts) {
      if (!validLower.has(confirmedName.toLowerCase())) {
        hasMissingOrEmptySegments = true;
        break;
      }
    }
  }
  if (meta && meta.expectedSegmentCount > valid.length) {
    hasMissingOrEmptySegments = true;
  }

  return {
    files: valid.map((entry) => entry.path),
    hasMissingOrEmptySegments,
    meta,
  };
}

const CHILD_KILL_FAILED_CODE = "SNAP_CHILD_KILL_FAILED";

function createChildKillFailedError(message: string): Error & { readonly code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = CHILD_KILL_FAILED_CODE;
  return err;
}

export class WindowsFfmpegRecordingBackend implements RecordingBackend {
  private readonly platform: NodeJS.Platform;
  private readonly explicitFfmpegPath: string | null;
  private readonly explicitFfprobePath: string | null;
  private readonly searchOptions: FfmpegSearchOptions;
  private readonly resolveCaptureGeometry?: (
    target: RecordHelperTarget,
  ) => Promise<ResolvedWindowsCaptureGeometry | null>;
  private readonly getCursorScreenPoint?: () => { readonly x: number; readonly y: number };
  private readonly runPowerShell?: PowerShellRunner;
  private readonly startupTimeoutMs: number;
  private readonly gracefulStopTimeoutMs: number;
  private readonly lingeringChildren = new Set<ChildProcess>();
  private readonly closedChildren = new WeakSet<ChildProcess>();
  private readonly stdioClosedChildren = new WeakSet<ChildProcess>();
  private readonly spawnProcess: typeof spawn;
  private readonly execCommand: (
    binary: string,
    args: readonly string[],
    timeoutMs: number,
  ) => Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }>;
  private readonly writeMetaFile: (filePath: string, data: string) => Promise<void>;

  constructor(options: WindowsFfmpegRecordingBackendOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.explicitFfmpegPath = options.ffmpegPath ?? null;
    this.explicitFfprobePath = options.ffprobePath ?? null;
    this.searchOptions = options.searchOptions ?? {};
    this.startupTimeoutMs = Math.max(50, options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS);
    this.gracefulStopTimeoutMs = Math.max(
      20,
      options.gracefulStopTimeoutMs ?? GRACEFUL_STOP_TIMEOUT_MS,
    );
    this.resolveCaptureGeometry = options.resolveCaptureGeometry;
    this.getCursorScreenPoint = options.getCursorScreenPoint;
    this.runPowerShell = options.runPowerShell;
    this.spawnProcess = options.spawnProcess ?? spawn;
    this.execCommand = options.execCommand ?? defaultExecCommand;
    this.writeMetaFile =
      options.writeMetaFile ?? ((filePath, data) => writeFile(filePath, data, "utf8"));
  }

  getCapabilities(): RecordingBackendCapabilities {
    return {
      supportsWindowCapture: false,
      supportsLiveMute: false,
      hidesCursorInRaw: false,
    };
  }

  resolveFfmpegPath(): string | null {
    return resolveFfmpegBinaryPath("ffmpeg", {
      ...this.searchOptions,
      platform: this.platform,
      explicitPath: this.explicitFfmpegPath,
    });
  }

  resolveFfprobePath(): string | null {
    return resolveFfmpegBinaryPath("ffprobe", {
      ...this.searchOptions,
      platform: this.platform,
      explicitPath: this.explicitFfprobePath,
    });
  }

  isAvailable(): boolean {
    if (this.platform !== "win32") {
      return false;
    }
    return this.resolveFfmpegPath() !== null && this.resolveFfprobePath() !== null;
  }

  getUnavailableReason(): string {
    if (this.platform !== "win32") {
      return "Windows ffmpeg 录屏后端仅支持 Windows";
    }
    const hasFfmpeg = this.resolveFfmpegPath() !== null;
    const hasFfprobe = this.resolveFfprobePath() !== null;
    if (!hasFfmpeg && !hasFfprobe) {
      return "未找到 ffmpeg / ffprobe 可执行文件。请安装完整 ffmpeg（含 ffprobe）并加入系统 PATH，或设置环境变量 SNAP_FFMPEG_PATH / SNAP_FFPROBE_PATH（也可放入 resources/bin 目录）";
    }
    if (!hasFfmpeg) {
      return "未找到 ffmpeg 可执行文件。请安装 ffmpeg 并加入系统 PATH，或设置环境变量 SNAP_FFMPEG_PATH（也可将 ffmpeg.exe 放到 resources/bin 目录）";
    }
    return "未找到 ffprobe 可执行文件。请确保 ffprobe.exe 与 ffmpeg.exe 一同安装并位于系统 PATH，或设置环境变量 SNAP_FFPROBE_PATH（也可将 ffprobe.exe 放到 resources/bin 目录）";
  }

  private requireFfmpegPath(): string {
    const ffmpegPath = this.resolveFfmpegPath();
    if (!ffmpegPath) {
      throw new Error(this.getUnavailableReason());
    }
    return ffmpegPath;
  }

  private requireFfprobePath(): string {
    const ffprobePath = this.resolveFfprobePath();
    if (!ffprobePath) {
      throw new Error(this.getUnavailableReason());
    }
    return ffprobePath;
  }

  async getPermissions(): Promise<NativeRecordingPermissions> {
    const devices = await this.listAudioDevices().catch((): AudioDevicesSnapshot => ({
      inputs: [],
      outputs: [],
      echoRisk: false,
    }));
    return {
      screen: "granted",
      microphone: "granted",
      macOsVersion: "",
      supportsSystemAudio: findLoopbackAudioDevice(devices) !== null,
      supportsNativeMicrophone: devices.inputs.length > 0,
    };
  }

  async listAudioDevices(): Promise<AudioDevicesSnapshot> {
    const ffmpegPath = this.resolveFfmpegPath();
    if (!ffmpegPath || this.platform !== "win32") {
      return { inputs: [], outputs: [], echoRisk: false };
    }
    const { stderr } = await this.execCommand(
      ffmpegPath,
      ["-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"],
      QUICK_TIMEOUT_MS,
    );
    return parseDirectShowDevices(stderr);
  }

  async probeMedia(
    mediaPath: string,
    options?: { readonly allowZeroDuration?: boolean; readonly countPackets?: boolean },
  ): Promise<ProbedMediaInfo> {
    const ffprobePath = this.requireFfprobePath();

    let sizeBytes = 0;
    try {
      const st = await stat(mediaPath);
      if (!st.isFile() || st.size <= 0) {
        throw new Error("媒体文件不存在或为空");
      }
      sizeBytes = st.size;
    } catch (error) {
      throw new Error(
        error instanceof Error && error.message === "媒体文件不存在或为空"
          ? error.message
          : `无法读取媒体文件: ${mediaPath}`,
        { cause: error },
      );
    }

    const probeArgs = [
      "-v",
      "error",
      ...(options?.countPackets ? ["-count_packets"] : []),
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      mediaPath,
    ];
    const { stdout, stderr, exitCode } = await this.execCommand(
      ffprobePath,
      probeArgs,
      options?.countPackets ? computePacketProbeTimeoutMs(sizeBytes) : QUICK_TIMEOUT_MS,
    );
    if (exitCode !== 0 || stdout.trim().length === 0) {
      throw new Error(stderr.trim() || `ffprobe 解析媒体信息失败 (code=${exitCode})`);
    }

    let parsed: {
      format?: { duration?: string; size?: string };
      streams?: Array<{
        codec_type?: string;
        codec_name?: string;
        width?: number;
        height?: number;
        duration?: string;
        avg_frame_rate?: string;
        r_frame_rate?: string;
        nb_read_packets?: string;
      }>;
    };
    try {
      parsed = JSON.parse(stdout) as typeof parsed;
    } catch {
      throw new Error("ffprobe 返回了无效的 JSON 元数据");
    }

    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const video = streams.find((s) => s.codec_type === "video");
    const audio = streams.find((s) => s.codec_type === "audio");
    const width = typeof video?.width === "number" ? video.width : 0;
    const height = typeof video?.height === "number" ? video.height : 0;
    if (!video || width <= 0 || height <= 0) {
      throw new Error("媒体文件缺少有效的视频流或分辨率");
    }

    const formatDurationSec = Number.parseFloat(parsed.format?.duration ?? "");
    const streamDurationSec = Number.parseFloat(video.duration ?? "");
    const durationSec =
      Number.isFinite(formatDurationSec) && formatDurationSec > 0
        ? formatDurationSec
        : Number.isFinite(streamDurationSec) && streamDurationSec > 0
          ? streamDurationSec
          : 0;
    const durationMs = durationSec > 0 ? Math.round(durationSec * 1000) : 0;

    if (!options?.allowZeroDuration && durationMs <= 0) {
      throw new Error("无法解析有效的视频时长");
    }

    const parsedVideoPackets =
      typeof video.nb_read_packets === "string"
        ? Number.parseInt(video.nb_read_packets, 10)
        : Number.NaN;
    const videoPackets =
      Number.isFinite(parsedVideoPackets) && parsedVideoPackets > 0
        ? parsedVideoPackets
        : undefined;

    return {
      durationMs,
      width,
      height,
      fps: parseFrameRate(video.avg_frame_rate ?? video.r_frame_rate),
      codec: video.codec_name ?? "h264",
      hasAudio: Boolean(audio),
      sizeBytes: sizeBytes || Number.parseInt(parsed.format?.size ?? "0", 10) || 0,
      ...(videoPackets !== undefined ? { videoPackets } : {}),
    };
  }

  private async verifyMediaDecode(
    ffmpegPath: string,
    mediaPath: string,
    expectedDurationMs?: number,
    sizeBytes?: number,
  ): Promise<void> {
    const res = await this.execCommand(
      ffmpegPath,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-xerror",
        "-i",
        mediaPath,
        "-map",
        "0:v:0",
        "-map",
        "0:a?",
        "-f",
        "null",
        "-",
      ],
      computeDecodeTimeoutMs(expectedDurationMs, sizeBytes),
    );
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || `视频流解码校验失败 (code=${res.exitCode})`);
    }
  }

  private async extractPoster(
    ffmpegPath: string,
    videoPath: string,
    posterPath: string,
  ): Promise<void> {
    await this.execCommand(
      ffmpegPath,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        videoPath,
        "-frames:v",
        "1",
        "-q:v",
        "3",
        posterPath,
      ],
      QUICK_TIMEOUT_MS,
    ).catch(() => undefined);
  }

  private hasChildExited(child: ChildProcess): boolean {
    return this.closedChildren.has(child) || child.exitCode !== null || child.signalCode !== null;
  }

  private sendKillSignalToChild(child: ChildProcess, sessionSet?: Set<ChildProcess>): boolean {
    if (this.hasChildExited(child)) {
      sessionSet?.delete(child);
      this.lingeringChildren.delete(child);
      return true;
    }
    let sent = false;
    try {
      sent = child.kill("SIGKILL");
    } catch {
      sent = false;
    }
    if (!sent && !this.hasChildExited(child)) {
      try {
        sent = child.kill();
      } catch {
        sent = false;
      }
    }
    if (this.hasChildExited(child)) {
      sessionSet?.delete(child);
      this.lingeringChildren.delete(child);
      return true;
    }
    // Even if kill() returned true, keep tracking until exit/close confirms actual process exit.
    sessionSet?.add(child);
    this.lingeringChildren.add(child);
    return sent;
  }

  private waitForChildProcessExit(
    child: ChildProcess,
    timeoutMs: number,
    sessionSet?: Set<ChildProcess>,
  ): Promise<boolean> {
    if (this.hasChildExited(child)) {
      sessionSet?.delete(child);
      this.lingeringChildren.delete(child);
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.removeListener("close", onExit);
        child.removeListener("exit", onExit);
        const exited = this.hasChildExited(child);
        if (exited) {
          sessionSet?.delete(child);
          this.lingeringChildren.delete(child);
        }
        resolve(exited);
      };
      const onExit = (): void => {
        this.closedChildren.add(child);
        finish();
      };
      const timer = setTimeout(finish, timeoutMs);
      child.once("close", onExit);
      child.once("exit", onExit);
    });
  }

  private async ensureChildrenExited(
    children: Set<ChildProcess>,
    waitMs: number,
    sessionSet?: Set<ChildProcess>,
  ): Promise<boolean> {
    const pending: Promise<boolean>[] = [];
    let allExited = true;
    for (const child of Array.from(children)) {
      if (this.hasChildExited(child)) {
        children.delete(child);
        sessionSet?.delete(child);
        this.lingeringChildren.delete(child);
        continue;
      }
      const sent = this.sendKillSignalToChild(child, sessionSet);
      if (this.hasChildExited(child)) {
        children.delete(child);
        sessionSet?.delete(child);
        this.lingeringChildren.delete(child);
        continue;
      }
      if (!sent || waitMs <= 0) {
        allExited = false;
      } else {
        pending.push(this.waitForChildProcessExit(child, waitMs, sessionSet));
      }
    }
    if (pending.length > 0) {
      const results = await Promise.all(pending);
      if (results.some((ok) => !ok)) {
        allExited = false;
      }
    }
    for (const child of Array.from(children)) {
      if (this.hasChildExited(child)) {
        children.delete(child);
        sessionSet?.delete(child);
        this.lingeringChildren.delete(child);
      } else {
        allExited = false;
      }
    }
    return allExited && children.size === 0;
  }

  async reapLingeringProcesses(timeoutMs = 200): Promise<boolean> {
    if (this.lingeringChildren.size === 0) {
      return true;
    }
    return this.ensureChildrenExited(
      this.lingeringChildren,
      Math.max(0, Math.min(timeoutMs, this.gracefulStopTimeoutMs)),
    );
  }

  async startRecording(
    config: RecordHelperConfig,
    options?: StartRecordingOptions,
  ): Promise<RecordingSessionHandle> {
    if (config.target.kind === "window") {
      throw new Error("Windows 暂不支持防遮挡单窗口录屏，请选择区域或全屏录屏");
    }
    const escalationWaitMs = Math.min(500, this.gracefulStopTimeoutMs);
    if (!(await this.reapLingeringProcesses(Math.min(200, escalationWaitMs)))) {
      throw createChildKillFailedError("上一次录屏子进程尚未退出，无法启动新录制");
    }
    const abortSignal = options?.signal;
    const throwIfAborted = (): void => {
      if (abortSignal?.aborted) {
        throw new Error("录屏已取消");
      }
    };
    throwIfAborted();

    const ffmpegPath = this.requireFfmpegPath();
    this.requireFfprobePath();
    const resolveGeometry = (target: RecordHelperTarget): Promise<ResolvedWindowsCaptureGeometry> =>
      this.resolveTargetGeometry(target);
    let activeGeometry = await resolveGeometry(config.target);
    throwIfAborted();

    const devicesSnapshot =
      config.captureMicrophone || config.captureSystemAudio
        ? await this.listAudioDevices().catch((): AudioDevicesSnapshot => ({
            inputs: [],
            outputs: [],
            echoRisk: false,
          }))
        : { inputs: [], outputs: [], echoRisk: false };
    throwIfAborted();

    const audioDeviceNames: string[] = [];
    const startupAudioWarnings: Array<{ readonly code: string; readonly message: string }> = [];
    let hasMicAudio = false;
    let hasSystemAudio = false;

    if (config.captureMicrophone) {
      const micCandidates = devicesSnapshot.inputs.filter((d) => !isLoopbackAudioDevice(d));
      const requested = config.microphoneDeviceId
        ? micCandidates.find(
            (d) => d.id === config.microphoneDeviceId || d.name === config.microphoneDeviceId,
          )
        : (micCandidates.find((d) => d.isDefault) ?? micCandidates[0]);
      if (requested) {
        audioDeviceNames.push(requested.id);
        hasMicAudio = true;
      } else {
        startupAudioWarnings.push(
          config.microphoneDeviceId
            ? {
                code: "microphone_device_not_found",
                message: "未找到指定的麦克风设备，本次录屏未包含麦克风声音",
              }
            : {
                code: "microphone_unavailable",
                message: "未检测到可用麦克风设备，本次录屏未包含麦克风声音",
              },
        );
      }
    }

    if (config.captureSystemAudio) {
      const loopback = findLoopbackAudioDevice(devicesSnapshot);
      if (loopback && !audioDeviceNames.includes(loopback.id)) {
        audioDeviceNames.push(loopback.id);
        hasSystemAudio = true;
      } else if (!loopback) {
        startupAudioWarnings.push({
          code: "system_audio_unavailable",
          message: hasMicAudio
            ? "未检测到 Windows 系统声音回环设备（如 Stereo Mix），本次将仅录制画面与麦克风声音"
            : "未检测到 Windows 系统声音回环设备（如 Stereo Mix），本次仅录制画面",
        });
      }
    }

    const listeners = new Set<(event: RecordHelperEvent) => void>();
    const bufferedEvents: RecordHelperEvent[] = [];
    const emit = (event: RecordHelperEvent): void => {
      if (listeners.size === 0) {
        bufferedEvents.push(event);
        return;
      }
      for (const listener of listeners) {
        try {
          listener(event);
        } catch {
          // Isolate listener errors
        }
      }
    };

    const outputDir = dirname(config.outputPath);
    const partsDir = join(outputDir, WINDOWS_RECORDING_PARTS_DIR);
    await mkdir(partsDir, { recursive: true });
    if (abortSignal?.aborted) {
      await rm(partsDir, { recursive: true, force: true }).catch(() => undefined);
      throw new Error("录屏已取消");
    }

    const segmentPaths: string[] = [];
    let nextPartIndex = 0;
    let activeChildEntry: {
      readonly child: ChildProcess;
      stoppedByUs: boolean;
      stdoutEnded: boolean;
    } | null = null;
    const unterminatedChildren = new Set<ChildProcess>();
    let pendingResumeAbortController: AbortController | null = null;
    const hasChildExited = (child: ChildProcess): boolean => this.hasChildExited(child);
    const sendKillSignal = (child: ChildProcess): boolean =>
      this.sendKillSignalToChild(child, unterminatedChildren);
    const ensureUnterminatedExited = (waitMs = escalationWaitMs): Promise<boolean> =>
      this.ensureChildrenExited(unterminatedChildren, waitMs, unterminatedChildren);
    let segmentBaseMs = 0;
    let currentSegmentMs = 0;
    let expectedDurationMs = 0;
    let lastPersistedMetaMs = -1;
    let metaPersistChain: Promise<void> = Promise.resolve();
    let totalBytesApprox = 0;
    let paused = false;
    let stoppingSegment = false;
    let finished = false;
    let killed = false;
    let killInProgress = false;
    let killEventEmitted = false;
    let startedEmitted = false;
    let activeStopPromise: Promise<void> | null = null;
    let finalizePromise: Promise<void> | null = null;
    let hadSegmentStopError = false;
    let segmentStopErrorDetail = "";
    let transitionChain: Promise<void> = Promise.resolve();

    const unconfirmedPartNames = new Set<string>();
    const partsMetaPath = join(partsDir, WINDOWS_RECORDING_PARTS_META_FILE);
    const partsAbnormalPath = join(partsDir, WINDOWS_RECORDING_PARTS_ABNORMAL_FILE);
    const buildPartsMeta = (override?: {
      readonly abnormalStop?: boolean;
      readonly stopErrorDetail?: string;
      readonly pendingConfirmedPart?: string;
    }): WindowsPartsMeta => {
      const abnormalStop = Boolean(override?.abnormalStop || hadSegmentStopError);
      const detail = override?.stopErrorDetail ?? segmentStopErrorDetail;
      const confirmedParts = segmentPaths.map((p) => basename(p));
      const unconfirmedSet = new Set(unconfirmedPartNames);
      if (override?.pendingConfirmedPart) {
        if (!confirmedParts.includes(override.pendingConfirmedPart)) {
          confirmedParts.push(override.pendingConfirmedPart);
        }
        unconfirmedSet.delete(override.pendingConfirmedPart);
      }
      return {
        expectedSegmentCount: confirmedParts.length,
        expectedDurationMs: Math.max(expectedDurationMs, segmentBaseMs + currentSegmentMs),
        confirmedParts,
        ...(unconfirmedSet.size > 0
          ? { unconfirmedParts: Array.from(unconfirmedSet).toSorted() }
          : {}),
        ...(abnormalStop ? { abnormalStop: true } : {}),
        ...(detail ? { stopErrorDetail: detail } : {}),
      };
    };

    const persistPartsMeta = (override?: {
      readonly abnormalStop?: boolean;
      readonly stopErrorDetail?: string;
      readonly pendingConfirmedPart?: string;
      readonly shouldCommit?: () => boolean;
    }): Promise<boolean> => {
      if (override?.abnormalStop) {
        hadSegmentStopError = true;
        if (override.stopErrorDetail) {
          segmentStopErrorDetail = override.stopErrorDetail;
        }
      }
      const writeOp = async (): Promise<boolean> => {
        if (override?.shouldCommit && !override.shouldCommit()) {
          return false;
        }
        const snapshot = buildPartsMeta(override);
        const payload = JSON.stringify(snapshot);
        let abnormalOk = true;
        if (snapshot.abnormalStop) {
          // Monotonic separate file: periodic progress writes to parts-meta.json can NEVER
          // overwrite or clobber an abnormal-stop marker even under async filesystem races.
          const abnormalTmp = `${partsAbnormalPath}.${randomUUID()}.tmp`;
          try {
            await this.writeMetaFile(abnormalTmp, payload);
            await rename(abnormalTmp, partsAbnormalPath);
          } catch {
            abnormalOk = false;
            await rm(abnormalTmp, { force: true }).catch(() => undefined);
          }
        }
        let metaOk = true;
        const tmpPath = `${partsMetaPath}.${randomUUID()}.tmp`;
        try {
          await this.writeMetaFile(tmpPath, payload);
          if (override?.shouldCommit && !override.shouldCommit()) {
            await rm(tmpPath, { force: true }).catch(() => undefined);
            return false;
          }
          await rename(tmpPath, partsMetaPath);
        } catch {
          metaOk = false;
          await rm(tmpPath, { force: true }).catch(() => undefined);
        }
        return snapshot.abnormalStop ? abnormalOk || metaOk : metaOk;
      };
      const next = metaPersistChain.then(writeOp, writeOp);
      metaPersistChain = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    };

    const persistPartsMetaSync = (abnormalStop: boolean, stopErrorDetail?: string): boolean => {
      if (abnormalStop) {
        hadSegmentStopError = true;
        if (stopErrorDetail) {
          segmentStopErrorDetail = stopErrorDetail;
        }
      }
      const payload = JSON.stringify(buildPartsMeta({ abnormalStop, stopErrorDetail }));
      let abnormalOk = true;
      if (abnormalStop) {
        try {
          writeFileSync(partsAbnormalPath, payload, "utf8");
        } catch {
          abnormalOk = false;
        }
      }
      let metaOk = true;
      try {
        writeFileSync(partsMetaPath, payload, "utf8");
      } catch {
        metaOk = false;
      }
      return abnormalStop ? abnormalOk || metaOk : metaOk;
    };
    let resolvedWidth = Math.max(
      RECORDING_LIMITS.minDimensionPx,
      Math.round(activeGeometry.physicalRect.width),
    );
    let resolvedHeight = Math.max(
      RECORDING_LIMITS.minDimensionPx,
      Math.round(activeGeometry.physicalRect.height),
    );
    let lockedOutputSize: { readonly width: number; readonly height: number } | null = null;

    const cursorSamples: VideoTelemetryCursorSample[] = [];
    const marks: VideoTelemetryMark[] = [];
    let telemetryTimer: ReturnType<typeof setInterval> | null = null;

    const readNormalizedCursor = (): { x: number; y: number; inside: boolean } => {
      const pt = this.getCursorScreenPoint?.();
      if (!pt || activeGeometry.logicalRect.width <= 0 || activeGeometry.logicalRect.height <= 0) {
        return { x: 0.5, y: 0.5, inside: false };
      }
      const nx = (pt.x - activeGeometry.logicalRect.x) / activeGeometry.logicalRect.width;
      const ny = (pt.y - activeGeometry.logicalRect.y) / activeGeometry.logicalRect.height;
      const inside = nx >= 0 && nx <= 1 && ny >= 0 && ny <= 1;
      return {
        x: Math.max(0, Math.min(1, Number(nx.toFixed(4)))),
        y: Math.max(0, Math.min(1, Number(ny.toFixed(4)))),
        inside,
      };
    };

    const startTelemetryPolling = (): void => {
      if (
        !config.hideSystemCursor ||
        telemetryTimer ||
        !config.telemetryPath ||
        !this.getCursorScreenPoint
      ) {
        return;
      }
      telemetryTimer = setInterval(() => {
        if (paused || finished) return;
        const pos = readNormalizedCursor();
        cursorSamples.push({
          tMs: segmentBaseMs + currentSegmentMs,
          x: pos.x,
          y: pos.y,
          shape: "arrow",
          inside: pos.inside,
        });
      }, TELEMETRY_POLL_INTERVAL_MS);
    };

    const stopTelemetryPolling = (): void => {
      if (telemetryTimer) {
        clearInterval(telemetryTimer);
        telemetryTimer = null;
      }
    };

    let exitResolve!: (result: {
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }) => void;
    let exitResolved = false;
    const resolveExitOnce = (result: {
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }): void => {
      if (exitResolved) return;
      exitResolved = true;
      exitResolve(result);
    };
    const exitPromise = new Promise<{
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }>((resolvePromise) => {
      exitResolve = resolvePromise;
    });

    const enqueueTransition = <T>(work: () => Promise<T>): Promise<T> => {
      const next = transitionChain.then(work, work);
      transitionChain = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    };

    const spawnSegment = async (
      segmentGeometry: ResolvedWindowsCaptureGeometry,
      startupSignal?: AbortSignal,
      spawnOptions?: { readonly cleanupPartsDirOnAbort?: boolean },
    ): Promise<void> => {
      const cleanupPartsDirOnAbort = spawnOptions?.cleanupPartsDirOnAbort ?? true;
      if (startupSignal?.aborted) {
        throw new Error("录屏已取消");
      }
      const candidatePartPath = join(
        partsDir,
        `part-${String(nextPartIndex).padStart(3, "0")}.mp4`,
      );
      const { args, width, height } = buildWindowsRecordArgs({
        physicalRect: segmentGeometry.physicalRect,
        fps: config.fps,
        hideSystemCursor: Boolean(config.hideSystemCursor),
        outputPath: candidatePartPath,
        maxWidth: config.maxWidth,
        maxHeight: config.maxHeight,
        audioDeviceNames,
      });

      if (
        lockedOutputSize &&
        (width !== lockedOutputSize.width || height !== lockedOutputSize.height)
      ) {
        throw new Error("目标显示器分辨率或缩放已变化，无法恢复同一录屏会话，请先结束保存当前录屏");
      }

      nextPartIndex += 1;
      const partPath = candidatePartPath;
      const partFileName = basename(partPath);
      const isResumeSegment = !cleanupPartsDirOnAbort || segmentPaths.length > 0;
      const isolatedResumePartPath = join(partsDir, `unconfirmed-resume-${partFileName}`);
      if (isResumeSegment) {
        // Durably persist pending unconfirmed status on the ordered `metaPersistChain` BEFORE
        // spawning ffmpeg so no earlier async write can race/clobber later confirmation and
        // ffmpeg is never launched without durable pre-registration.
        unconfirmedPartNames.add(partFileName);
        const prePersisted = await persistPartsMeta();
        if (!prePersisted) {
          unconfirmedPartNames.delete(partFileName);
          nextPartIndex -= 1;
          throw new Error("无法持久化录屏分段元数据，已中止恢复录制");
        }
        if (startupSignal?.aborted) {
          unconfirmedPartNames.delete(partFileName);
          nextPartIndex -= 1;
          await persistPartsMeta();
          throw new Error("录屏已取消");
        }
      }
      const isolateUnconfirmedResumePartSync = (): void => {
        unconfirmedPartNames.add(partFileName);
        let renamedOrMissing = false;
        try {
          renameSync(partPath, isolatedResumePartPath);
          renamedOrMissing = true;
        } catch (renameErr) {
          const code =
            renameErr && typeof renameErr === "object" && "code" in renameErr
              ? (renameErr as { code?: unknown }).code
              : undefined;
          renamedOrMissing = code === "ENOENT";
        }
        const metaWritten = persistPartsMetaSync(false);
        // Also queue an async chain write so any already-in-flight `persistPartsMeta()` from an
        // earlier segment cannot overwrite `parts-meta.json` with a stale snapshot lacking this entry.
        void persistPartsMeta();
        if (!renamedOrMissing && !metaWritten) {
          // Neither rename isolation nor durable unconfirmedParts metadata succeeded: fail closed
          // so crash recovery never mistakes this unconfirmed file for a confirmed segment.
          persistPartsMetaSync(true, "恢复分段隔离失败且无法持久化分段状态，已保留原始分段供恢复");
        }
      };
      const isolateUnconfirmedResumePartAsync = async (): Promise<void> => {
        unconfirmedPartNames.add(partFileName);
        let renamedOrMissing = false;
        try {
          await rename(partPath, isolatedResumePartPath);
          renamedOrMissing = true;
        } catch (renameErr) {
          const code =
            renameErr && typeof renameErr === "object" && "code" in renameErr
              ? (renameErr as { code?: unknown }).code
              : undefined;
          renamedOrMissing = code === "ENOENT";
        }
        const metaWritten = (await persistPartsMeta()) || persistPartsMetaSync(false);
        if (!renamedOrMissing && !metaWritten) {
          persistPartsMetaSync(true, "恢复分段隔离失败且无法持久化分段状态，已保留原始分段供恢复");
        }
      };

      return new Promise((resolveSpawn, rejectSpawn) => {
        if (startupSignal?.aborted) {
          rejectSpawn(new Error("录屏已取消"));
          return;
        }
        let spawnSettled = false;
        let child: ChildProcess;
        try {
          child = this.spawnProcess(ffmpegPath, [...args], {
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
          });
        } catch (error) {
          rejectSpawn(error);
          return;
        }
        const childEntry = {
          child,
          stoppedByUs: false,
          stdoutEnded: !child.stdout || child.stdout.readableEnded || child.stdout.destroyed,
        };
        let preservePartOnLateClose = false;
        let startupAbortedByUser = false;
        activeChildEntry = childEntry;
        currentSegmentMs = 0;
        child.once("exit", () => {
          this.closedChildren.add(child);
          unterminatedChildren.delete(child);
          this.lingeringChildren.delete(child);
        });

        child.stdin?.on("error", () => {
          // Swallow async EPIPE/write-after-end on graceful stop
        });

        let stderrTail = "";
        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (chunk: string) => {
          stderrTail = (stderrTail + chunk).slice(-2048);
        });

        let progressBuf = "";
        let startupTimer: ReturnType<typeof setTimeout> | null = null;
        const clearStartupTimer = (): void => {
          if (startupTimer !== null) {
            clearTimeout(startupTimer);
            startupTimer = null;
          }
        };
        let confirmingSegment = false;
        const finishStartupAbort = async (exited: boolean): Promise<void> => {
          if (cleanupPartsDirOnAbort) {
            killed = true;
            finished = true;
            if (exited) {
              await rm(partsDir, { recursive: true, force: true }).catch(() => undefined);
            }
          } else {
            // Resume startup aborted before confirmation completed: ensure part is marked
            // unconfirmed, remove/isolate it, and persist corrected metadata strictly AFTER any
            // in-flight `pendingConfirmedPart` write before rejecting `resume()`.
            unconfirmedPartNames.add(partFileName);
            const idx = segmentPaths.lastIndexOf(partPath);
            if (idx >= 0) {
              segmentPaths.splice(idx, 1);
            }
            paused = true;
            if (exited) {
              let removed = false;
              try {
                await rm(partPath, { force: true });
                removed = true;
              } catch {
                await isolateUnconfirmedResumePartAsync();
              }
              if (removed) {
                await persistPartsMeta();
              }
            } else {
              await persistPartsMeta();
            }
          }
          rejectSpawn(
            exited
              ? new Error("录屏已取消")
              : createChildKillFailedError("无法终止已取消的录屏子进程"),
          );
        };
        const finishStartupTimeout = (exited: boolean): void => {
          let preservedMedia = false;
          if (exited) {
            try {
              const st = statSync(partPath);
              if (st.isFile() && st.size > 0) {
                if (isResumeSegment) {
                  // A failed resume attempt before first frame must isolate its unconfirmed part
                  // without poisoning `hadSegmentStopError` for already-healthy segments or a
                  // subsequent successful resume.
                  isolateUnconfirmedResumePartSync();
                } else {
                  preservedMedia = true;
                  persistPartsMetaSync(true, "ffmpeg 启动超时但已写入非空分段，已保留供恢复");
                }
              } else {
                void rm(partPath, { force: true }).catch(() => undefined);
              }
            } catch (statError) {
              const code =
                statError && typeof statError === "object" && "code" in statError
                  ? (statError as { code?: unknown }).code
                  : undefined;
              if (code !== "ENOENT") {
                if (isResumeSegment) {
                  isolateUnconfirmedResumePartSync();
                } else {
                  // Fail closed when statSync hits EBUSY/EPERM/EACCES: preserve the segment instead
                  // of deleting media whose non-zero size cannot be disproven.
                  preservePartOnLateClose = true;
                  preservedMedia = true;
                  persistPartsMetaSync(
                    true,
                    `ffmpeg 启动超时且无法探测分段状态 (${typeof code === "string" ? code : "unknown"})，已保留供恢复`,
                  );
                }
              }
            }
          } else {
            preservePartOnLateClose = true;
            preservedMedia = true;
            persistPartsMetaSync(true, "ffmpeg 启动超时且无法强制终止录屏子进程");
          }
          const timeoutError = exited
            ? Object.assign(
                new Error(stderrTail.trim() || "ffmpeg 启动超时，未收到录屏画面进度"),
                preservedMedia ? { preserveStaging: true as const } : {},
              )
            : createChildKillFailedError("ffmpeg 启动超时且无法强制终止录屏子进程");
          rejectSpawn(timeoutError);
        };
        const onStartupAbort = (): void => {
          if (spawnSettled) return;
          startupAbortedByUser = true;
          clearStartupTimer();
          spawnSettled = true;
          childEntry.stoppedByUs = true;
          if (activeChildEntry === childEntry) {
            activeChildEntry = null;
          }
          const sent = sendKillSignal(child);
          if (this.hasChildExited(child)) {
            void finishStartupAbort(true);
            return;
          }
          if (!sent) {
            void finishStartupAbort(false);
            return;
          }
          void this.waitForChildProcessExit(
            child,
            Math.min(200, escalationWaitMs),
            unterminatedChildren,
          ).then((exited) => finishStartupAbort(exited));
        };
        const cleanupStartupAbortListener = (): void => {
          startupSignal?.removeEventListener("abort", onStartupAbort);
        };
        if (startupSignal) {
          if (startupSignal.aborted) {
            onStartupAbort();
            return;
          }
          startupSignal.addEventListener("abort", onStartupAbort, { once: true });
        }

        const confirmSegmentStarted = (): void => {
          if (
            spawnSettled ||
            confirmingSegment ||
            startupSignal?.aborted ||
            childEntry.stoppedByUs ||
            activeChildEntry !== childEntry ||
            this.hasChildExited(child) ||
            finished
          ) {
            return;
          }
          confirmingSegment = true;
          clearStartupTimer();
          // Keep `spawnSettled = false`, keep `startupSignal` abort listener active, and do NOT
          // mutate `paused` / `segmentPaths` until ordered metadata persistence finishes AND
          // child identity, liveness, and cancellation state are re-verified.
          const canCommitSegment = (): boolean =>
            !spawnSettled &&
            !startupAbortedByUser &&
            !startupSignal?.aborted &&
            !childEntry.stoppedByUs &&
            activeChildEntry === childEntry &&
            !this.hasChildExited(child) &&
            !finished;
          void persistPartsMeta({
            pendingConfirmedPart: partFileName,
            shouldCommit: canCommitSegment,
          }).then(async (confirmedPersisted) => {
            if (spawnSettled) {
              return;
            }
            if (startupSignal?.aborted) {
              onStartupAbort();
              return;
            }
            if (
              childEntry.stoppedByUs ||
              activeChildEntry !== childEntry ||
              this.hasChildExited(child) ||
              finished
            ) {
              cleanupStartupAbortListener();
              spawnSettled = true;
              if (isResumeSegment) {
                paused = true;
                await isolateUnconfirmedResumePartAsync();
              } else {
                await persistPartsMeta();
              }
              rejectSpawn(new Error(segmentStopErrorDetail || "录屏分段在确认期间意外退出"));
              return;
            }
            if (!confirmedPersisted) {
              cleanupStartupAbortListener();
              spawnSettled = true;
              preservePartOnLateClose = !isResumeSegment;
              childEntry.stoppedByUs = true;
              if (activeChildEntry === childEntry) {
                activeChildEntry = null;
              }
              sendKillSignal(child);
              const exited = await this.waitForChildProcessExit(
                child,
                Math.min(200, escalationWaitMs),
                unterminatedChildren,
              );
              if (isResumeSegment) {
                paused = true;
                await isolateUnconfirmedResumePartAsync();
                rejectSpawn(
                  exited
                    ? new Error("无法持久化已确认录屏分段元数据，已中止恢复录制")
                    : createChildKillFailedError(
                        "无法持久化已确认录屏分段元数据且无法强制终止录屏子进程",
                      ),
                );
                return;
              }
              let preservedMedia = !exited;
              if (exited) {
                try {
                  const st = statSync(partPath);
                  if (st.isFile() && st.size > 0) {
                    preservedMedia = true;
                  } else {
                    void rm(partPath, { force: true }).catch(() => undefined);
                  }
                } catch (statError) {
                  const errCode =
                    statError && typeof statError === "object" && "code" in statError
                      ? (statError as { code?: unknown }).code
                      : undefined;
                  if (errCode !== "ENOENT") {
                    preservedMedia = true;
                  }
                }
              }
              hadSegmentStopError = true;
              segmentStopErrorDetail = "无法持久化已确认录屏分段元数据";
              persistPartsMetaSync(true, segmentStopErrorDetail);
              rejectSpawn(
                exited
                  ? Object.assign(
                      new Error("无法持久化已确认录屏分段元数据，已中止启动录屏"),
                      preservedMedia ? { preserveStaging: true as const } : {},
                    )
                  : createChildKillFailedError(
                      "无法持久化已确认录屏分段元数据且无法强制终止录屏子进程",
                    ),
              );
              return;
            }
            cleanupStartupAbortListener();
            spawnSettled = true;
            paused = false;
            activeGeometry = segmentGeometry;
            resolvedWidth = width;
            resolvedHeight = height;
            lockedOutputSize = { width, height };
            unconfirmedPartNames.delete(partFileName);
            segmentPaths.push(partPath);
            if (!startedEmitted) {
              startedEmitted = true;
              startTelemetryPolling();
              emit({
                type: "started",
                sessionId: config.sessionId,
                width: resolvedWidth,
                height: resolvedHeight,
                fps: config.fps,
                codec: "h264",
                hasSystemAudio,
                hasMicAudio,
              });
              if (startupAudioWarnings.length === 1) {
                emit({
                  type: "audio-warning",
                  code: startupAudioWarnings[0]!.code,
                  message: startupAudioWarnings[0]!.message,
                });
              } else if (startupAudioWarnings.length > 1) {
                emit({
                  type: "audio-warning",
                  code: "audio_inputs_unavailable",
                  message: startupAudioWarnings.map((w) => w.message).join("；"),
                });
              }
            }
            resolveSpawn();
          });
        };

        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => {
          // Isolate by active process identity (not stoppedByUs) so the current segment's
          // final `progress=end` / `out_time_us` flush during graceful pause/stop still updates
          // `currentSegmentMs` and `expectedDurationMs`, while old replaced segments are ignored.
          if (activeChildEntry !== childEntry) return;
          progressBuf += chunk;
          const lines = progressBuf.split(/\r?\n/);
          progressBuf = lines.pop() ?? "";
          const parsed = parseFfmpegProgressBlock(lines.join("\n"));
          if (parsed.outTimeMs !== undefined) {
            currentSegmentMs = parsed.outTimeMs;
            expectedDurationMs = Math.max(expectedDurationMs, segmentBaseMs + currentSegmentMs);
          }
          if (parsed.totalSizeBytes !== undefined) {
            totalBytesApprox = parsed.totalSizeBytes;
          }
          const hasRealCaptureProgress =
            (parsed.frame !== undefined && parsed.frame > 0) ||
            (parsed.outTimeMs !== undefined && parsed.outTimeMs > 0);
          if (hasRealCaptureProgress && !childEntry.stoppedByUs) {
            confirmSegmentStarted();
          }
          if (
            parsed.progress === "continue" &&
            !childEntry.stoppedByUs &&
            !stoppingSegment &&
            !finished
          ) {
            const elapsedMs = segmentBaseMs + currentSegmentMs;
            if (startedEmitted && spawnSettled && elapsedMs - lastPersistedMetaMs >= 1_000) {
              lastPersistedMetaMs = elapsedMs;
              void persistPartsMeta();
            }
            if (startedEmitted) {
              emit({
                type: "meter",
                elapsedMs,
                micRms: 0,
                sysRms: 0,
                bytesWritten: totalBytesApprox,
              });
            }
          }
        });
        const flushTrailingProgress = (): void => {
          childEntry.stdoutEnded = true;
          if (activeChildEntry !== childEntry || !progressBuf) return;
          const trailing = progressBuf;
          progressBuf = "";
          const parsed = parseFfmpegProgressBlock(trailing);
          if (parsed.outTimeMs !== undefined) {
            currentSegmentMs = parsed.outTimeMs;
            expectedDurationMs = Math.max(expectedDurationMs, segmentBaseMs + currentSegmentMs);
          }
          if (parsed.totalSizeBytes !== undefined) {
            totalBytesApprox = parsed.totalSizeBytes;
          }
        };
        child.stdout?.once("end", flushTrailingProgress);
        child.stdout?.once("close", flushTrailingProgress);

        child.once("error", (err) => {
          clearStartupTimer();
          cleanupStartupAbortListener();
          const isCurrentActive = activeChildEntry === childEntry && !childEntry.stoppedByUs;
          if (activeChildEntry === childEntry) {
            activeChildEntry = null;
          }
          if (!spawnSettled) {
            spawnSettled = true;
            void rm(partPath, { force: true }).catch(() => undefined);
            if (confirmingSegment) {
              void persistPartsMeta().finally(() => {
                rejectSpawn(err);
              });
              return;
            }
            rejectSpawn(err);
            return;
          }
          if (isCurrentActive && !stoppingSegment && !finished && !paused) {
            finished = true;
            hadSegmentStopError = true;
            segmentStopErrorDetail = err.message;
            stopTelemetryPolling();
            persistPartsMetaSync(true, err.message);
            resolveExitOnce({ code: 1, signal: null });
            emit({ type: "error", code: "ffmpeg_spawn_error", message: err.message });
          }
        });

        child.once("spawn", () => {
          if (spawnSettled) return;
          // Confirm startup ONLY on real FFmpeg capture progress; fail cleanly if FFmpeg
          // hangs opening gdigrab/DirectShow without emitting any progress output.
          startupTimer = setTimeout(() => {
            if (spawnSettled) return;
            cleanupStartupAbortListener();
            spawnSettled = true;
            childEntry.stoppedByUs = true;
            if (activeChildEntry === childEntry) {
              activeChildEntry = null;
            }
            const sent = sendKillSignal(child);
            if (this.hasChildExited(child)) {
              finishStartupTimeout(true);
              return;
            }
            if (!sent) {
              finishStartupTimeout(false);
              return;
            }
            void this.waitForChildProcessExit(
              child,
              Math.min(200, escalationWaitMs),
              unterminatedChildren,
            ).then(finishStartupTimeout);
          }, this.startupTimeoutMs);
        });

        child.once("close", (code) => {
          this.closedChildren.add(child);
          this.stdioClosedChildren.add(child);
          unterminatedChildren.delete(child);
          this.lingeringChildren.delete(child);
          clearStartupTimer();
          cleanupStartupAbortListener();
          const isCurrentActive = activeChildEntry === childEntry && !childEntry.stoppedByUs;
          if (activeChildEntry === childEntry) {
            activeChildEntry = null;
          }
          if (!spawnSettled) {
            spawnSettled = true;
            let preservedMedia = false;
            try {
              const st = statSync(partPath);
              if (st.isFile() && st.size > 0) {
                if (isResumeSegment) {
                  // Isolate unconfirmed failed-resume output without poisoning subsequent resumes
                  // or final stop of already-confirmed earlier segments.
                  isolateUnconfirmedResumePartSync();
                } else {
                  preservedMedia = true;
                  hadSegmentStopError = true;
                  segmentStopErrorDetail = "ffmpeg 启动异常退出但已写入非空分段，已保留供恢复";
                  persistPartsMetaSync(true, segmentStopErrorDetail);
                }
              } else {
                void rm(partPath, { force: true }).catch(() => undefined);
              }
            } catch (statError) {
              const errCode =
                statError && typeof statError === "object" && "code" in statError
                  ? (statError as { code?: unknown }).code
                  : undefined;
              if (errCode !== "ENOENT") {
                if (isResumeSegment) {
                  isolateUnconfirmedResumePartSync();
                } else {
                  preservedMedia = true;
                  hadSegmentStopError = true;
                  segmentStopErrorDetail = "ffmpeg 启动异常退出且无法探测分段状态，已保留供恢复";
                  persistPartsMetaSync(true, segmentStopErrorDetail);
                }
              }
            }
            const closeRejection = Object.assign(
              new Error(stderrTail.trim() || `ffmpeg 启动失败 (code=${code ?? -1})`),
              preservedMedia ? { preserveStaging: true as const } : {},
            );
            if (confirmingSegment) {
              // Drain and overwrite any in-flight `pendingConfirmedPart` metadata write on the
              // ordered queue BEFORE rejecting so callers never observe a confirmed unready part.
              void persistPartsMeta().finally(() => {
                rejectSpawn(closeRejection);
              });
              return;
            }
            rejectSpawn(closeRejection);
            return;
          }
          if (!segmentPaths.includes(partPath)) {
            if (startupAbortedByUser) {
              void rm(partPath, { force: true }).catch(() => undefined);
            } else if (!preservePartOnLateClose) {
              void stat(partPath)
                .then((st) => {
                  if (!st.isFile() || st.size === 0) {
                    return rm(partPath, { force: true });
                  }
                  if (isResumeSegment) {
                    return isolateUnconfirmedResumePartAsync();
                  }
                  persistPartsMetaSync(true, "录屏分段迟到退出但已写入非空内容，已保留供恢复");
                  return undefined;
                })
                .catch((statError) => {
                  const errCode =
                    statError && typeof statError === "object" && "code" in statError
                      ? (statError as { code?: unknown }).code
                      : undefined;
                  if (errCode !== "ENOENT") {
                    if (isResumeSegment) {
                      void isolateUnconfirmedResumePartAsync();
                    } else {
                      persistPartsMetaSync(
                        true,
                        `录屏分段迟到退出且无法探测分段状态 (${typeof errCode === "string" ? errCode : "unknown"})，已保留供恢复`,
                      );
                    }
                  }
                });
            }
          }
          if (isCurrentActive && !stoppingSegment && !paused && !finished) {
            finished = true;
            hadSegmentStopError = true;
            const detail = stderrTail.trim() || `ffmpeg 意外退出 (code=${code ?? -1})`;
            segmentStopErrorDetail = detail;
            stopTelemetryPolling();
            persistPartsMetaSync(true, detail);
            resolveExitOnce({ code: code ?? 1, signal: null });
            emit({
              type: "error",
              code: "ffmpeg_unexpected_exit",
              message: detail,
            });
          }
        });
      });
    };

    const stopActiveSegment = async (): Promise<void> => {
      if (activeStopPromise) {
        return activeStopPromise;
      }
      const entry = activeChildEntry;
      if (!entry) return;
      const { child } = entry;
      entry.stoppedByUs = true;

      const work = (async () => {
        stoppingSegment = true;
        try {
          if (!this.stdioClosedChildren.has(child)) {
            await new Promise<void>((resolveStop) => {
              let settled = false;
              let forcedKillSent = false;
              let fallbackInterruptSent = false;
              let exitState: {
                readonly code: number | null;
                readonly signal: NodeJS.Signals | null;
              } | null = null;
              let escalationTimer: ReturnType<typeof setTimeout> | null = null;
              let exitDrainTimer: ReturnType<typeof setTimeout> | null = null;
              const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
                finish(code, signal, forcedKillSent, false, false);
              };
              const onStdoutEnd = (): void => {
                if (settled || exitState === null) return;
                const { code, signal } = exitState;
                queueMicrotask(() => {
                  finish(code, signal, forcedKillSent, false, false);
                });
              };
              const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
                if (settled) return;
                exitState = { code, signal };
                if (killTimer !== null) {
                  clearTimeout(killTimer);
                  killTimer = null;
                }
                if (escalationTimer) {
                  clearTimeout(escalationTimer);
                  escalationTimer = null;
                }
                if (entry.stdoutEnded || this.stdioClosedChildren.has(child)) {
                  finish(code, signal, forcedKillSent, false, false);
                  return;
                }
                if (exitDrainTimer !== null) return;
                const drainWaitMs = Math.min(1_000, Math.max(250, this.gracefulStopTimeoutMs));
                exitDrainTimer = setTimeout(() => {
                  exitDrainTimer = null;
                  const drainTimedOut = !entry.stdoutEnded && !this.stdioClosedChildren.has(child);
                  finish(code, signal, forcedKillSent, false, drainTimedOut);
                }, drainWaitMs);
              };
              const onError = (): void => {
                finish(1, null, false, false, false);
              };
              const finish = (
                code: number | null,
                signal: NodeJS.Signals | null,
                forceKilled = false,
                killFailed = false,
                drainTimedOut = false,
              ): void => {
                if (settled) return;
                settled = true;
                if (killTimer !== null) {
                  clearTimeout(killTimer);
                  killTimer = null;
                }
                if (escalationTimer) {
                  clearTimeout(escalationTimer);
                  escalationTimer = null;
                }
                if (exitDrainTimer) {
                  clearTimeout(exitDrainTimer);
                  exitDrainTimer = null;
                }
                child.removeListener("close", onClose);
                child.removeListener("exit", onExit);
                child.removeListener("error", onError);
                child.stdout?.removeListener("end", onStdoutEnd);
                child.stdout?.removeListener("close", onStdoutEnd);
                if (
                  killFailed ||
                  forceKilled ||
                  drainTimedOut ||
                  fallbackInterruptSent ||
                  (code !== null && code !== 0) ||
                  signal !== null
                ) {
                  hadSegmentStopError = true;
                  segmentStopErrorDetail = killFailed
                    ? "无法强制终止录屏子进程，已保留全部原始分段供恢复"
                    : forceKilled
                      ? "录屏分段封尾超时被强制中止，已保留全部原始分段供恢复"
                      : drainTimedOut
                        ? "录屏分段输出流排空超时，无法确认分段完整性，已保留全部原始分段供恢复"
                        : fallbackInterruptSent
                          ? "录屏控制管道不可写，已通过中断信号结束分段并保留全部原始分段供恢复"
                          : `录屏分段封尾异常退出 (code=${code ?? -1}, signal=${signal ?? "none"})，已保留全部原始分段供恢复`;
                }
                resolveStop();
              };
              let killTimer: ReturnType<typeof setTimeout> | null = null;
              // Wait for `close` or stdout `end` (not just `exit`) so trailing `out_time_us` /
              // `progress=end` chunks finish draining before `activeChildEntry` is cleared. If the
              // drain timeout expires before stdout closes, fail closed and preserve raw segments.
              child.once("close", onClose);
              child.once("exit", onExit);
              child.once("error", onError);
              child.stdout?.once("end", onStdoutEnd);
              child.stdout?.once("close", onStdoutEnd);

              if (this.hasChildExited(child)) {
                onExit(child.exitCode, child.signalCode);
                return;
              }

              const escalationDelayMs = Math.min(500, this.gracefulStopTimeoutMs);
              killTimer = setTimeout(() => {
                killTimer = null;
                forcedKillSent = true;
                sendKillSignal(child);
                escalationTimer = setTimeout(() => {
                  if (!this.hasChildExited(child)) {
                    sendKillSignal(child);
                    if (!this.hasChildExited(child)) {
                      // Even if kill() returned true, child has not actually exited (no exit/close,
                      // exitCode===null && signalCode===null); fail closed and keep tracking it.
                      finish(null, null, false, true, false);
                      return;
                    }
                  }
                  finish(null, "SIGKILL", true, false, false);
                }, escalationDelayMs);
              }, this.gracefulStopTimeoutMs);

              const sendFallbackInterrupt = (): void => {
                if (this.stdioClosedChildren.has(child)) {
                  finish(child.exitCode, child.signalCode, forcedKillSent, false, false);
                  return;
                }
                if (this.hasChildExited(child)) {
                  onExit(child.exitCode, child.signalCode);
                  return;
                }
                fallbackInterruptSent = true;
                let sent = false;
                try {
                  sent = child.kill("SIGINT");
                } catch {
                  sent = false;
                }
                if (!sent && !this.hasChildExited(child)) {
                  if (!sendKillSignal(child)) {
                    finish(null, null, false, true, false);
                  }
                }
              };

              const stdin = child.stdin;
              if (stdin && !stdin.destroyed && !stdin.writableEnded) {
                try {
                  stdin.write("q\n", "utf8", () => {
                    try {
                      if (!stdin.destroyed && !stdin.writableEnded) {
                        stdin.end();
                      }
                    } catch {
                      // Ignore end error
                    }
                  });
                } catch {
                  sendFallbackInterrupt();
                }
              } else {
                sendFallbackInterrupt();
              }
            });
          } else if (
            (child.exitCode !== null && child.exitCode !== 0) ||
            child.signalCode !== null
          ) {
            hadSegmentStopError = true;
            segmentStopErrorDetail = `录屏分段异常退出 (code=${child.exitCode ?? -1}, signal=${child.signalCode ?? "none"})，已保留全部原始分段供恢复`;
          }
        } finally {
          stoppingSegment = false;
          segmentBaseMs += currentSegmentMs;
          expectedDurationMs = Math.max(expectedDurationMs, segmentBaseMs);
          currentSegmentMs = 0;
          if (activeChildEntry === entry) {
            activeChildEntry = null;
          }
          await persistPartsMeta();
        }
      })();

      activeStopPromise = work;
      try {
        await work;
      } finally {
        if (activeStopPromise === work) {
          activeStopPromise = null;
        }
      }
    };

    try {
      await spawnSegment(activeGeometry, abortSignal, { cleanupPartsDirOnAbort: true });
    } catch (error) {
      if (
        abortSignal?.aborted &&
        (await ensureUnterminatedExited(Math.min(200, escalationWaitMs)))
      ) {
        await rm(partsDir, { recursive: true, force: true }).catch(() => undefined);
      }
      throw error;
    }

    const finalizeOutputs = async (aborted: boolean): Promise<void> => {
      if (finalizePromise) {
        return finalizePromise;
      }
      finalizePromise = (async () => {
        if (finished) return;
        finished = true;
        stopTelemetryPolling();
        await stopActiveSegment();

        if (killed) {
          return;
        }

        if (!(await ensureUnterminatedExited())) {
          const detail = aborted
            ? "无法终止录屏子进程，已保留暂存目录"
            : "无法终止录屏子进程，已中止封装并保留原始分段供恢复";
          await persistPartsMeta({ abnormalStop: true, stopErrorDetail: detail });
          resolveExitOnce({ code: 1, signal: null });
          emit({ type: "error", code: "segment_kill_failed", message: detail });
          throw createChildKillFailedError(detail);
        }

        const tempFinalPath = join(outputDir, "raw.finalizing.mp4");

        if (aborted) {
          await rm(tempFinalPath, { force: true }).catch(() => undefined);
          await rm(partsDir, { recursive: true, force: true }).catch(() => undefined);
          emit({
            type: "stopped",
            sessionId: config.sessionId,
            outputPath: config.outputPath,
            posterPath: config.posterPath,
            durationMs: 0,
            width: resolvedWidth,
            height: resolvedHeight,
            fps: config.fps,
            codec: "h264",
            sizeBytes: 0,
            hasSystemAudio,
            hasMicAudio,
            aborted: true,
          });
          resolveExitOnce({ code: 0, signal: null });
          return;
        }

        if (segmentPaths.length === 0) {
          resolveExitOnce({ code: 1, signal: null });
          emit({ type: "error", code: "empty_recording", message: "录屏未产生有效视频数据" });
          return;
        }

        if (hadSegmentStopError) {
          await persistPartsMeta({
            abnormalStop: true,
            stopErrorDetail:
              segmentStopErrorDetail || "录屏分段未正常封尾，已保留全部原始分段供恢复",
          });
          resolveExitOnce({ code: 1, signal: null });
          emit({
            type: "error",
            code: "segment_incomplete",
            message: segmentStopErrorDetail || "录屏分段未正常封尾，已保留全部原始分段供恢复",
          });
          return;
        }

        const verifiedParts: string[] = [];
        let expectedTotalDurationMs = 0;
        let expectedTotalVideoPackets = 0;
        let allPartsHavePacketCounts = true;
        for (const p of segmentPaths) {
          try {
            const st = await stat(p);
            if (!st.isFile() || st.size <= 0) {
              await persistPartsMeta({
                abnormalStop: true,
                stopErrorDetail: "检测到空录屏分段，已保留原始素材供恢复",
              });
              resolveExitOnce({ code: 1, signal: null });
              emit({
                type: "error",
                code: "segment_incomplete",
                message: "检测到空录屏分段，已保留原始素材供恢复",
              });
              return;
            }
          } catch {
            await persistPartsMeta({
              abnormalStop: true,
              stopErrorDetail: "录屏分段文件缺失，已保留其余素材供恢复",
            });
            resolveExitOnce({ code: 1, signal: null });
            emit({
              type: "error",
              code: "segment_missing",
              message: "录屏分段文件缺失，已保留其余素材供恢复",
            });
            return;
          }
          try {
            const partInfo = await this.probeMedia(p, { countPackets: true });
            await this.verifyMediaDecode(ffmpegPath, p, partInfo.durationMs, partInfo.sizeBytes);
            expectedTotalDurationMs += partInfo.durationMs;
            if (partInfo.videoPackets !== undefined) {
              expectedTotalVideoPackets += partInfo.videoPackets;
            } else {
              allPartsHavePacketCounts = false;
            }
            verifiedParts.push(p);
          } catch (error) {
            const detail =
              error instanceof Error
                ? `检测到损坏的录屏分段，已保留原始素材供恢复：${error.message}`
                : "检测到损坏的录屏分段，已保留原始素材供恢复";
            await persistPartsMeta({ abnormalStop: true, stopErrorDetail: detail });
            resolveExitOnce({ code: 1, signal: null });
            emit({
              type: "error",
              code: "segment_corrupt",
              message: detail,
            });
            return;
          }
        }

        if (isDurationSignificantlyShort(expectedTotalDurationMs, expectedDurationMs)) {
          const detail =
            "检测到录屏分段时长明显短于已录制进度（可能被截断），已中止清理并保留原始素材供恢复";
          await persistPartsMeta({ abnormalStop: true, stopErrorDetail: detail });
          resolveExitOnce({ code: 1, signal: null });
          emit({
            type: "error",
            code: "segment_incomplete",
            message: detail,
          });
          return;
        }

        try {
          let muxRes: {
            readonly stdout: string;
            readonly stderr: string;
            readonly exitCode: number;
          };
          const muxTimeoutMs = computeDecodeTimeoutMs(expectedTotalDurationMs);
          if (verifiedParts.length === 1) {
            muxRes = await this.execCommand(
              ffmpegPath,
              [
                "-hide_banner",
                "-loglevel",
                "error",
                "-xerror",
                "-y",
                "-i",
                verifiedParts[0]!,
                "-c",
                "copy",
                "-movflags",
                "+faststart",
                tempFinalPath,
              ],
              muxTimeoutMs,
            );
          } else {
            const concatListPath = join(partsDir, "concat.txt");
            const listContent = verifiedParts
              .map((p) => `file '${escapeConcatPath(p)}'`)
              .join("\n");
            await writeFile(concatListPath, listContent, "utf8");
            muxRes = await this.execCommand(
              ffmpegPath,
              [
                "-hide_banner",
                "-loglevel",
                "error",
                "-xerror",
                "-y",
                "-f",
                "concat",
                "-safe",
                "0",
                "-i",
                concatListPath,
                "-c",
                "copy",
                "-movflags",
                "+faststart",
                tempFinalPath,
              ],
              muxTimeoutMs,
            );
          }

          if (killed) {
            await rm(tempFinalPath, { force: true }).catch(() => undefined);
            return;
          }

          if (muxRes.exitCode !== 0) {
            await rm(tempFinalPath, { force: true }).catch(() => undefined);
            const detail = muxRes.stderr.trim() || `录屏封装失败 (code=${muxRes.exitCode})`;
            await persistPartsMeta({ abnormalStop: true, stopErrorDetail: detail });
            resolveExitOnce({ code: 1, signal: null });
            emit({
              type: "error",
              code: "finalize_failed",
              message: detail,
            });
            return;
          }

          const probed = await this.probeMedia(tempFinalPath, { countPackets: true });
          await this.verifyMediaDecode(
            ffmpegPath,
            tempFinalPath,
            probed.durationMs,
            probed.sizeBytes,
          );

          const durationShortened = isDurationSignificantlyShort(
            probed.durationMs,
            Math.max(expectedTotalDurationMs, expectedDurationMs),
          );
          const packetsDropped =
            !allPartsHavePacketCounts ||
            expectedTotalVideoPackets <= 0 ||
            probed.videoPackets === undefined ||
            probed.videoPackets < expectedTotalVideoPackets;

          if (durationShortened || packetsDropped) {
            await rm(tempFinalPath, { force: true }).catch(() => undefined);
            const detail =
              "录屏分段拼接后画面帧数或时长异常缺失，已中止清理并保留全部原始分段供恢复";
            await persistPartsMeta({ abnormalStop: true, stopErrorDetail: detail });
            resolveExitOnce({ code: 1, signal: null });
            emit({
              type: "error",
              code: "finalize_truncated",
              message: detail,
            });
            return;
          }

          if (killed) {
            await rm(tempFinalPath, { force: true }).catch(() => undefined);
            return;
          }

          await rename(tempFinalPath, config.outputPath);
          await this.extractPoster(ffmpegPath, config.outputPath, config.posterPath);

          let wroteTelemetry = false;
          if (config.telemetryPath && (cursorSamples.length > 0 || marks.length > 0)) {
            const jsonl = serializeVideoTelemetryJsonl({
              version: 1,
              cursorSamples,
              clicks: [],
              marks,
            });
            await writeFile(config.telemetryPath, jsonl, "utf8")
              .then(() => {
                wroteTelemetry = true;
              })
              .catch(() => undefined);
          }

          // Delete raw segments ONLY after final raw.mp4 is verified and atomically placed.
          await rm(partsDir, { recursive: true, force: true }).catch(() => undefined);

          emit({
            type: "stopped",
            sessionId: config.sessionId,
            outputPath: config.outputPath,
            posterPath: config.posterPath,
            ...(wroteTelemetry && config.telemetryPath
              ? { telemetryPath: config.telemetryPath }
              : {}),
            durationMs: probed.durationMs || segmentBaseMs,
            width: probed.width || resolvedWidth,
            height: probed.height || resolvedHeight,
            fps: probed.fps || config.fps,
            codec: probed.codec || "h264",
            sizeBytes: probed.sizeBytes,
            hasSystemAudio,
            hasMicAudio,
            aborted: false,
          });
          resolveExitOnce({ code: 0, signal: null });
        } catch (error) {
          await rm(tempFinalPath, { force: true }).catch(() => undefined);
          const detail =
            error instanceof Error ? error.message : "录屏封装校验失败，已保留原始分段";
          await persistPartsMeta({ abnormalStop: true, stopErrorDetail: detail });
          resolveExitOnce({ code: 1, signal: null });
          emit({
            type: "error",
            code: "finalize_verify_failed",
            message: detail,
          });
        }
      })();

      return finalizePromise;
    };

    return {
      sessionId: config.sessionId,
      async sendCommand(command: RecordHelperCommand): Promise<void> {
        if (command.type === "set-mic-muted" || command.type === "set-sys-audio-muted") {
          throw new Error("Windows 暂不支持录制中动态静音，请在开始录制前调整音频开关");
        }
        if (command.type === "update-exclusions") {
          return;
        }
        if (command.type === "mark-highlight") {
          if (finished) return;
          const pos = readNormalizedCursor();
          marks.push({
            tMs: segmentBaseMs + currentSegmentMs,
            x: pos.x,
            y: pos.y,
          });
          return;
        }
        if (command.type === "stop") {
          pendingResumeAbortController?.abort();
          for (const child of Array.from(unterminatedChildren)) {
            sendKillSignal(child);
          }
          if (finalizePromise) return finalizePromise;
          return enqueueTransition(async () => {
            if (!(await ensureUnterminatedExited())) {
              finished = true;
              const detail = "无法终止旧坐标录屏子进程，已中止封装并保留原始分段供恢复";
              await persistPartsMeta({ abnormalStop: true, stopErrorDetail: detail });
              resolveExitOnce({ code: 1, signal: null });
              emit({ type: "error", code: "segment_kill_failed", message: detail });
              throw createChildKillFailedError(detail);
            }
            await finalizeOutputs(false);
          });
        }
        if (command.type === "abort") {
          pendingResumeAbortController?.abort();
          for (const child of Array.from(unterminatedChildren)) {
            sendKillSignal(child);
          }
          if (finalizePromise) return finalizePromise;
          return enqueueTransition(async () => {
            if (!(await ensureUnterminatedExited())) {
              finished = true;
              const detail = "无法终止旧坐标录屏子进程";
              await persistPartsMeta({ abnormalStop: true, stopErrorDetail: detail });
              resolveExitOnce({ code: 1, signal: null });
              emit({ type: "error", code: "segment_kill_failed", message: detail });
              throw createChildKillFailedError(detail);
            }
            await finalizeOutputs(true);
          });
        }
        if (command.type === "pause") {
          pendingResumeAbortController?.abort();
          for (const child of Array.from(unterminatedChildren)) {
            sendKillSignal(child);
          }
          return enqueueTransition(async () => {
            if (!(await ensureUnterminatedExited())) {
              throw createChildKillFailedError("无法中止旧坐标录屏子进程");
            }
            if (finished || paused) return;
            await stopActiveSegment();
            if (!(await ensureUnterminatedExited())) {
              const detail = "无法终止当前录屏分段子进程，请停止或放弃录屏";
              await persistPartsMeta({ abnormalStop: true, stopErrorDetail: detail });
              throw createChildKillFailedError(detail);
            }
            if (finished) return;
            paused = true;
            emit({ type: "paused", elapsedMs: segmentBaseMs });
          });
        }
        if (command.type === "resume") {
          const resumeAbort = new AbortController();
          pendingResumeAbortController = resumeAbort;
          return enqueueTransition(async () => {
            try {
              if (finished || !paused || resumeAbort.signal.aborted) {
                if (resumeAbort.signal.aborted) {
                  throw new Error("录屏已取消");
                }
                return;
              }
              if (!(await ensureUnterminatedExited())) {
                throw createChildKillFailedError("无法终止旧录屏子进程，无法继续录制");
              }
              const nextGeometry = await resolveGeometry(config.target);
              if (resumeAbort.signal.aborted || finished) {
                throw new Error("录屏已取消");
              }
              await spawnSegment(nextGeometry, resumeAbort.signal, {
                cleanupPartsDirOnAbort: false,
              });
              if (finished || !activeChildEntry || hasChildExited(activeChildEntry.child)) {
                paused = false;
                throw new Error(segmentStopErrorDetail || "恢复录屏失败，采集进程已意外退出");
              }
              paused = false;
              emit({ type: "resumed", elapsedMs: segmentBaseMs });
            } finally {
              if (pendingResumeAbortController === resumeAbort) {
                pendingResumeAbortController = null;
              }
            }
          });
        }
      },
      onEvent(listener: (event: RecordHelperEvent) => void): () => void {
        listeners.add(listener);
        if (bufferedEvents.length > 0) {
          const queued = bufferedEvents.splice(0, bufferedEvents.length);
          for (const event of queued) {
            try {
              listener(event);
            } catch {
              // Isolate listener errors
            }
          }
        }
        return () => {
          listeners.delete(listener);
        };
      },
      waitForExit: () => exitPromise,
      kill(): void {
        if (killInProgress) {
          return;
        }
        killInProgress = true;
        try {
          const alreadyExited = exitResolved;
          killed = true;
          finished = true;
          pendingResumeAbortController?.abort();
          stopTelemetryPolling();
          if (activeChildEntry) {
            activeChildEntry.stoppedByUs = true;
            sendKillSignal(activeChildEntry.child);
            activeChildEntry = null;
          }
          let allSignalsAccepted = true;
          for (const child of Array.from(unterminatedChildren)) {
            const sent = sendKillSignal(child);
            if (!hasChildExited(child) && !sent) {
              allSignalsAccepted = false;
            }
          }
          const finishKill = (allExited: boolean): void => {
            if (!alreadyExited) {
              persistPartsMetaSync(
                true,
                allExited ? "录屏进程被强制终止" : "无法强制终止录屏子进程",
              );
            }
            if (killEventEmitted) {
              return;
            }
            killEventEmitted = true;
            if (allExited) {
              // Preserve win-parts/ on force kill so crash recovery can salvage recorded segments.
              resolveExitOnce({ code: null, signal: "SIGKILL" });
              if (!alreadyExited) {
                emit({ type: "error", code: "killed", message: "录屏进程被强制终止" });
              }
            } else {
              resolveExitOnce({ code: 1, signal: null });
              emit({ type: "error", code: "kill_failed", message: "无法强制终止录屏子进程" });
            }
          };

          if (unterminatedChildren.size === 0) {
            finishKill(true);
            return;
          }
          if (!allSignalsAccepted) {
            finishKill(false);
            return;
          }
          // Signal was accepted but OS exit/close has not arrived yet: verify actual exit before
          // reporting SIGKILL so zombie/unkillable processes cannot masquerade as terminated.
          void ensureUnterminatedExited(escalationWaitMs).then(finishKill);
        } finally {
          killInProgress = false;
        }
      },
    };
  }

  private async resolveTargetGeometry(
    target: RecordHelperTarget,
  ): Promise<ResolvedWindowsCaptureGeometry> {
    if (target.kind === "window") {
      throw new Error("Windows 暂不支持防遮挡单窗口录屏，请选择区域或全屏录屏");
    }
    if (this.resolveCaptureGeometry) {
      const resolved = await this.resolveCaptureGeometry(target);
      if (!resolved) {
        throw new Error("无法解析录制目标的屏幕区域");
      }
      return resolved;
    }
    if (target.kind === "region") {
      const scale = target.scaleFactor > 0 ? target.scaleFactor : 1;
      return {
        logicalRect: target.localRect,
        physicalRect: {
          x: Math.round(target.localRect.x * scale),
          y: Math.round(target.localRect.y * scale),
          width: Math.max(
            RECORDING_LIMITS.minDimensionPx,
            Math.round(target.localRect.width * scale),
          ),
          height: Math.max(
            RECORDING_LIMITS.minDimensionPx,
            Math.round(target.localRect.height * scale),
          ),
        },
      };
    }
    return {
      logicalRect: { x: 0, y: 0, width: 1920, height: 1080 },
      physicalRect: { x: 0, y: 0, width: 1920, height: 1080 },
    };
  }

  startTranscode(config: TranscodeHelperConfig, jobId = randomUUID()): TranscodeJobHandle {
    const listeners = new Set<(event: TranscodeHelperEvent) => void>();
    const emit = (event: TranscodeHelperEvent): void => {
      for (const listener of listeners) {
        try {
          listener(event);
        } catch {
          // Isolate listener errors
        }
      }
    };

    let activeChild: ChildProcess | null = null;
    let cancelled = false;

    const runFfmpegPass = async (
      ffmpegPath: string,
      args: readonly string[],
      expectedDurationMs: number,
      progressStart: number,
      progressEnd: number,
    ): Promise<void> => {
      if (cancelled) {
        throw new Error("导出已取消");
      }

      await new Promise<void>((resolveExec, rejectExec) => {
        const child = this.spawnProcess(ffmpegPath, [...args], {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
        activeChild = child;

        let stderrTail = "";
        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (chunk: string) => {
          stderrTail = (stderrTail + chunk).slice(-2048);
        });

        const rl = createInterface({ input: child.stdout! });
        rl.on("line", (line) => {
          const parsed = parseFfmpegProgressBlock(line);
          if (parsed.outTimeMs !== undefined && expectedDurationMs > 0) {
            const rawRatio = Math.max(0, Math.min(1, parsed.outTimeMs / expectedDurationMs));
            const scaled = progressStart + rawRatio * (progressEnd - progressStart);
            emit({ type: "progress", progress: Math.min(0.98, scaled), stage: "encoding" });
          }
        });

        child.once("error", (err) => {
          activeChild = null;
          rl.close();
          rejectExec(err);
        });
        child.once("close", (code) => {
          activeChild = null;
          rl.close();
          if (cancelled) {
            rejectExec(new Error("导出已取消"));
          } else if (code === 0) {
            resolveExec();
          } else {
            rejectExec(new Error(stderrTail.trim() || `ffmpeg 转码失败 (code=${code ?? -1})`));
          }
        });
      });
    };

    const done = (async (): Promise<Extract<TranscodeHelperEvent, { readonly type: "done" }>> => {
      const ffmpegPath = this.requireFfmpegPath();
      this.requireFfprobePath();
      const source = await this.probeMedia(config.inputPath);
      const outputExt =
        extname(config.outputPath) || (config.format === "gif-compact" ? ".gif" : ".mp4");
      const workingOutputPath = join(
        dirname(config.outputPath),
        `.snap-transcode-${jobId}.tmp${outputExt}`,
      );
      const workingConfig: TranscodeHelperConfig = {
        ...config,
        outputPath: workingOutputPath,
      };
      const pass1 = buildWindowsTranscodeArgs(workingConfig, source);

      try {
        await runFfmpegPass(ffmpegPath, pass1.args, pass1.expectedDurationMs, 0, 0.94);

        let outInfo = await this.probeMedia(workingOutputPath, {
          allowZeroDuration: config.format === "gif-compact",
        });

        if (pass1.prPlan && outInfo.sizeBytes > pass1.prPlan.hardLimitBytes) {
          const tightenedTargetBytes = Math.floor(
            pass1.prPlan.targetBytes * ((pass1.prPlan.hardLimitBytes * 0.8) / outInfo.sizeBytes),
          );
          const pass2 = buildWindowsTranscodeArgs(workingConfig, source, {
            prTargetBytesOverride: tightenedTargetBytes,
          });
          await runFfmpegPass(ffmpegPath, pass2.args, pass2.expectedDurationMs, 0.5, 0.98);
          outInfo = await this.probeMedia(workingOutputPath);

          if (outInfo.sizeBytes > pass1.prPlan.hardLimitBytes) {
            const actualMb = (outInfo.sizeBytes / (1024 * 1024)).toFixed(1);
            const limitMb = (pass1.prPlan.hardLimitBytes / (1024 * 1024)).toFixed(1);
            throw new Error(
              `导出文件 (${actualMb} MB) 仍超过 PR 大小限制 (${limitMb} MB)，请先裁剪视频时长后再导出`,
            );
          }
        }

        if (cancelled) {
          throw new Error("导出已取消");
        }

        await rename(workingOutputPath, config.outputPath);

        if (cancelled) {
          await rm(config.outputPath, { force: true }).catch(() => undefined);
          throw new Error("导出已取消");
        }

        if (config.posterPath) {
          await this.extractPoster(ffmpegPath, config.outputPath, config.posterPath);
        }

        if (cancelled) {
          await rm(config.outputPath, { force: true }).catch(() => undefined);
          if (config.posterPath) {
            await rm(config.posterPath, { force: true }).catch(() => undefined);
          }
          throw new Error("导出已取消");
        }

        const doneEvent: Extract<TranscodeHelperEvent, { readonly type: "done" }> = {
          type: "done",
          outputPath: config.outputPath,
          posterPath: config.posterPath ?? null,
          durationMs: outInfo.durationMs || pass1.expectedDurationMs,
          width: outInfo.width,
          height: outInfo.height,
          sizeBytes: outInfo.sizeBytes,
          format: config.format,
        };
        emit({ type: "progress", progress: 1, stage: "done" });
        emit(doneEvent);
        return doneEvent;
      } catch (error) {
        await rm(workingOutputPath, { force: true }).catch(() => undefined);
        throw error;
      }
    })();

    done.catch((error: unknown) => {
      emit({
        type: "error",
        code: cancelled ? "cancelled" : "transcode_failed",
        message: error instanceof Error ? error.message : "视频转码失败",
      });
    });

    return {
      jobId,
      onEvent(listener: (event: TranscodeHelperEvent) => void): () => void {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      cancel(): void {
        cancelled = true;
        if (activeChild) {
          try {
            activeChild.kill("SIGKILL");
          } catch {
            // Ignore
          }
          activeChild = null;
        }
      },
      done,
    };
  }

  async recoverRecording(
    damagedPath: string,
    outputPath: string,
    posterPath: string,
  ): Promise<RecoverHelperResult> {
    const ffmpegPath = this.resolveFfmpegPath();
    const ffprobePath = this.resolveFfprobePath();
    if (!ffmpegPath || !ffprobePath) {
      return { ok: false, recovered: false, reason: this.getUnavailableReason() };
    }

    let sourceFiles: string[] = [];
    let hasMissingOrEmptySegments = false;
    let partsMeta: WindowsPartsMeta | null = null;
    try {
      const st = await lstat(damagedPath);
      if (
        st.isFile() &&
        !st.isSymbolicLink() &&
        st.size > 0 &&
        (await isGenuineRegularFileUnderParent(damagedPath))
      ) {
        sourceFiles = [damagedPath];
        const siblingPartsDir = join(dirname(damagedPath), WINDOWS_RECORDING_PARTS_DIR);
        const siblingScan = await scanWinPartFiles(siblingPartsDir);
        partsMeta = siblingScan.meta;
        if (siblingScan.hasMissingOrEmptySegments) {
          hasMissingOrEmptySegments = true;
        }
      } else if (
        st.isDirectory() &&
        !st.isSymbolicLink() &&
        (await isGenuineDirUnderParent(damagedPath))
      ) {
        const scanned = await scanWinPartFiles(damagedPath);
        sourceFiles = scanned.files;
        hasMissingOrEmptySegments = scanned.hasMissingOrEmptySegments;
        partsMeta = scanned.meta;
      }
    } catch {
      // Fall back to win-parts inside the same staging directory
    }

    if (sourceFiles.length === 0) {
      const winPartsDir = join(dirname(damagedPath), WINDOWS_RECORDING_PARTS_DIR);
      if (
        normalizeComparablePath(winPartsDir, process.platform) !==
        normalizeComparablePath(damagedPath, process.platform)
      ) {
        const scanned = await scanWinPartFiles(winPartsDir);
        sourceFiles = scanned.files;
        hasMissingOrEmptySegments = scanned.hasMissingOrEmptySegments;
        partsMeta = scanned.meta;
      }
    }

    if (sourceFiles.length === 0) {
      return { ok: false, recovered: false, reason: "未找到可恢复的录屏分段文件" };
    }

    const workDir = await mkdtemp(join(tmpdir(), "snap-win-recover-"));
    try {
      let recoverOk = false;
      let partial = hasMissingOrEmptySegments || Boolean(partsMeta?.abnormalStop);
      let lastError = "";

      const inspected: Array<{
        readonly path: string;
        readonly sizeBytes: number;
        readonly durationMs?: number;
        readonly videoPackets?: number;
        readonly healthy: boolean;
        readonly info: ProbedMediaInfo | null;
      }> = [];
      let healthyDurationMs = 0;
      let healthyBytes = 0;
      let healthyVideoPackets = 0;
      let allHealthyHavePacketCounts = true;

      for (const file of sourceFiles) {
        const fileSizeBytes = await stat(file)
          .then((st) => (st.isFile() ? st.size : 0))
          .catch(() => 0);
        let probedInfo: ProbedMediaInfo | null = null;
        try {
          // Allow zero/N/A duration during initial probe so damaged segments still preserve
          // their counted source `videoPackets` even if duration metadata is missing/corrupt.
          probedInfo = await this.probeMedia(file, { countPackets: true, allowZeroDuration: true });
          if (probedInfo.durationMs <= 0) {
            throw new Error("无法解析有效的视频时长");
          }
          await this.verifyMediaDecode(
            ffmpegPath,
            file,
            probedInfo.durationMs,
            probedInfo.sizeBytes || fileSizeBytes,
          );
          inspected.push({
            path: file,
            sizeBytes: probedInfo.sizeBytes || fileSizeBytes,
            durationMs: probedInfo.durationMs,
            healthy: true,
            info: probedInfo,
          });
          healthyDurationMs += probedInfo.durationMs;
          healthyBytes += probedInfo.sizeBytes || fileSizeBytes;
          if (probedInfo.videoPackets !== undefined) {
            healthyVideoPackets += probedInfo.videoPackets;
          } else {
            allHealthyHavePacketCounts = false;
          }
        } catch (error) {
          inspected.push({
            path: file,
            sizeBytes: probedInfo?.sizeBytes || fileSizeBytes,
            ...(probedInfo && probedInfo.durationMs > 0
              ? { durationMs: probedInfo.durationMs }
              : {}),
            ...(probedInfo?.videoPackets !== undefined && probedInfo.videoPackets > 0
              ? { videoPackets: probedInfo.videoPackets }
              : {}),
            healthy: false,
            info: null,
          });
          if (!lastError && error instanceof Error) {
            lastError = error.message;
          }
        }
      }

      const allHealthy =
        inspected.length === sourceFiles.length && inspected.every((s) => s.healthy);
      let directCopyAttemptedAndFailed = false;

      if (allHealthy) {
        const directTimeoutMs = computeRecoverTimeoutMs(healthyDurationMs, healthyBytes);
        let directRes: {
          readonly stdout: string;
          readonly stderr: string;
          readonly exitCode: number;
        };
        if (sourceFiles.length === 1) {
          directRes = await this.execCommand(
            ffmpegPath,
            [
              "-hide_banner",
              "-loglevel",
              "error",
              "-xerror",
              "-y",
              "-i",
              sourceFiles[0]!,
              "-c",
              "copy",
              "-movflags",
              "+faststart",
              outputPath,
            ],
            directTimeoutMs,
          );
        } else {
          const concatListPath = join(workDir, "concat.txt");
          const directContent = sourceFiles.map((p) => `file '${escapeConcatPath(p)}'`).join("\n");
          await writeFile(concatListPath, directContent, "utf8");
          directRes = await this.execCommand(
            ffmpegPath,
            [
              "-hide_banner",
              "-loglevel",
              "error",
              "-xerror",
              "-y",
              "-f",
              "concat",
              "-safe",
              "0",
              "-i",
              concatListPath,
              "-c",
              "copy",
              "-movflags",
              "+faststart",
              outputPath,
            ],
            directTimeoutMs,
          );
        }

        if (directRes.exitCode === 0) {
          try {
            const directInfo = await this.probeMedia(outputPath, { countPackets: true });
            await this.verifyMediaDecode(
              ffmpegPath,
              outputPath,
              directInfo.durationMs,
              directInfo.sizeBytes,
            );
            const durationOk = !isDurationSignificantlyShort(
              directInfo.durationMs,
              healthyDurationMs,
            );
            const packetsOk =
              allHealthyHavePacketCounts &&
              healthyVideoPackets > 0 &&
              directInfo.videoPackets !== undefined &&
              directInfo.videoPackets >= healthyVideoPackets;
            if (durationOk && packetsOk) {
              recoverOk = true;
            } else {
              lastError = "直接拼接后帧数或时长异常缺失，正在尝试逐段恢复";
              await rm(outputPath, { force: true }).catch(() => undefined);
            }
          } catch {
            lastError = "直接拼接结果解码校验失败，正在尝试逐段恢复";
            await rm(outputPath, { force: true }).catch(() => undefined);
          }
        } else {
          lastError = directRes.stderr.trim() || lastError;
        }
        if (!recoverOk) {
          directCopyAttemptedAndFailed = true;
        }
      }

      if (!recoverOk) {
        // Salvage each segment individually so a corrupted or truncated fragment never loses intact segments.
        const salvaged: Array<{
          readonly path: string;
          readonly isTemp: boolean;
          readonly reencoded: boolean;
          readonly info: ProbedMediaInfo;
        }> = [];
        let salvagedDurationMs = 0;
        let salvagedBytes = 0;
        let salvagedVideoPackets = 0;
        let allSalvagedHavePacketCounts = true;
        let hadSegmentDamage = !allHealthy;

        for (let i = 0; i < inspected.length; i += 1) {
          const entry = inspected[i]!;
          if (entry.healthy && entry.info) {
            salvaged.push({
              path: entry.path,
              isTemp: false,
              reencoded: false,
              info: entry.info,
            });
            salvagedDurationMs += entry.info.durationMs;
            salvagedBytes += entry.info.sizeBytes || entry.sizeBytes;
            if (entry.info.videoPackets !== undefined) {
              salvagedVideoPackets += entry.info.videoPackets;
            } else {
              allSalvagedHavePacketCounts = false;
            }
            continue;
          }

          hadSegmentDamage = true;
          const segmentRecoverTimeoutMs = computeRecoverTimeoutMs(
            entry.durationMs,
            entry.sizeBytes,
          );
          const fixedCopyPath = join(workDir, `salvaged-copy-${String(i).padStart(3, "0")}.mp4`);
          const copyRes = await this.execCommand(
            ffmpegPath,
            [
              "-hide_banner",
              "-loglevel",
              "error",
              "-y",
              "-err_detect",
              "ignore_err",
              "-i",
              entry.path,
              "-c",
              "copy",
              "-movflags",
              "+faststart",
              fixedCopyPath,
            ],
            segmentRecoverTimeoutMs,
          );
          let segSaved = false;
          if (copyRes.exitCode === 0) {
            try {
              const segProbed = await this.probeMedia(fixedCopyPath, { countPackets: true });
              await this.verifyMediaDecode(
                ffmpegPath,
                fixedCopyPath,
                segProbed.durationMs,
                segProbed.sizeBytes,
              );
              const salvageDurationOk =
                entry.durationMs === undefined ||
                !isDurationSignificantlyShort(segProbed.durationMs, entry.durationMs);
              const salvagePacketsOk =
                entry.videoPackets !== undefined &&
                entry.videoPackets > 0 &&
                segProbed.videoPackets !== undefined &&
                segProbed.videoPackets >= entry.videoPackets;
              if (!salvageDurationOk || !salvagePacketsOk) {
                throw new Error("受损分段直拷修复后帧数或时长异常缺失");
              }
              salvaged.push({
                path: fixedCopyPath,
                isTemp: true,
                reencoded: false,
                info: segProbed,
              });
              salvagedDurationMs += segProbed.durationMs;
              salvagedBytes += segProbed.sizeBytes;
              salvagedVideoPackets += segProbed.videoPackets;
              segSaved = true;
            } catch {
              await rm(fixedCopyPath, { force: true }).catch(() => undefined);
            }
          }

          if (!segSaved) {
            const fixedReencPath = join(
              workDir,
              `salvaged-reenc-${String(i).padStart(3, "0")}.mp4`,
            );
            const reencRes = await this.execCommand(
              ffmpegPath,
              [
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-err_detect",
                "ignore_err",
                "-i",
                entry.path,
                "-c:v",
                "libx264",
                "-preset",
                "ultrafast",
                "-crf",
                "20",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-b:a",
                "128k",
                "-movflags",
                "+faststart",
                fixedReencPath,
              ],
              segmentRecoverTimeoutMs,
            );
            if (reencRes.exitCode === 0) {
              try {
                const segProbed = await this.probeMedia(fixedReencPath, { countPackets: true });
                await this.verifyMediaDecode(
                  ffmpegPath,
                  fixedReencPath,
                  segProbed.durationMs,
                  segProbed.sizeBytes,
                );
                const salvageDurationOk =
                  entry.durationMs === undefined ||
                  !isDurationSignificantlyShort(segProbed.durationMs, entry.durationMs);
                const salvagePacketsOk =
                  entry.videoPackets !== undefined &&
                  entry.videoPackets > 0 &&
                  segProbed.videoPackets !== undefined &&
                  segProbed.videoPackets >= entry.videoPackets;
                if (!salvageDurationOk || !salvagePacketsOk) {
                  throw new Error("受损分段重编码修复后帧数或时长异常缺失");
                }
                salvaged.push({
                  path: fixedReencPath,
                  isTemp: true,
                  reencoded: true,
                  info: segProbed,
                });
                salvagedDurationMs += segProbed.durationMs;
                salvagedBytes += segProbed.sizeBytes;
                salvagedVideoPackets += segProbed.videoPackets;
              } catch {
                await rm(fixedReencPath, { force: true }).catch(() => undefined);
              }
            }
          }
        }

        partial =
          hasMissingOrEmptySegments ||
          hadSegmentDamage ||
          directCopyAttemptedAndFailed ||
          Boolean(partsMeta?.abnormalStop) ||
          salvaged.length < sourceFiles.length;

        if (salvaged.length === 1) {
          const single = salvaged[0]!;
          if (single.isTemp) {
            await rename(single.path, outputPath);
            recoverOk = true;
          } else {
            const singleTimeoutMs = computeRecoverTimeoutMs(
              single.info.durationMs,
              single.info.sizeBytes,
            );
            // If direct stream-copy wasn't already attempted on this single segment (e.g.
            // multi-segment recording where only one healthy segment remained), try verified
            // stream-copy first before falling back to re-encoding.
            if (!(directCopyAttemptedAndFailed && sourceFiles.length === 1)) {
              const remuxRes = await this.execCommand(
                ffmpegPath,
                [
                  "-hide_banner",
                  "-loglevel",
                  "error",
                  "-xerror",
                  "-y",
                  "-i",
                  single.path,
                  "-c",
                  "copy",
                  "-movflags",
                  "+faststart",
                  outputPath,
                ],
                singleTimeoutMs,
              );
              if (remuxRes.exitCode === 0) {
                try {
                  const remuxInfo = await this.probeMedia(outputPath, { countPackets: true });
                  await this.verifyMediaDecode(
                    ffmpegPath,
                    outputPath,
                    remuxInfo.durationMs,
                    remuxInfo.sizeBytes,
                  );
                  const durationOk = !isDurationSignificantlyShort(
                    remuxInfo.durationMs,
                    single.info.durationMs,
                  );
                  const packetsOk =
                    single.info.videoPackets !== undefined &&
                    single.info.videoPackets > 0 &&
                    remuxInfo.videoPackets !== undefined &&
                    remuxInfo.videoPackets >= single.info.videoPackets;
                  if (durationOk && packetsOk) {
                    recoverOk = true;
                  } else {
                    lastError = "单段直接封装后帧数或时长异常缺失，正在尝试重编码恢复";
                    await rm(outputPath, { force: true }).catch(() => undefined);
                  }
                } catch {
                  lastError = "单段直接封装解码校验失败，正在尝试重编码恢复";
                  await rm(outputPath, { force: true }).catch(() => undefined);
                }
              } else {
                lastError = remuxRes.stderr.trim() || lastError;
              }
            }

            if (!recoverOk) {
              const singleReencRes = await this.execCommand(
                ffmpegPath,
                [
                  "-hide_banner",
                  "-loglevel",
                  "error",
                  "-y",
                  "-i",
                  single.path,
                  "-c:v",
                  "libx264",
                  "-preset",
                  "fast",
                  "-crf",
                  "20",
                  "-pix_fmt",
                  "yuv420p",
                  ...(single.info.hasAudio ? ["-c:a", "aac", "-b:a", "128k"] : ["-an"]),
                  "-movflags",
                  "+faststart",
                  outputPath,
                ],
                singleTimeoutMs,
              );
              if (singleReencRes.exitCode === 0) {
                try {
                  const reencInfo = await this.probeMedia(outputPath, { countPackets: true });
                  await this.verifyMediaDecode(
                    ffmpegPath,
                    outputPath,
                    reencInfo.durationMs,
                    reencInfo.sizeBytes,
                  );
                  const durationOk = !isDurationSignificantlyShort(
                    reencInfo.durationMs,
                    single.info.durationMs,
                  );
                  const packetsOk =
                    single.info.videoPackets !== undefined &&
                    single.info.videoPackets > 0 &&
                    reencInfo.videoPackets !== undefined &&
                    reencInfo.videoPackets >= single.info.videoPackets;
                  if (durationOk && packetsOk) {
                    recoverOk = true;
                  } else {
                    lastError = "单段重编码恢复后帧数或时长异常缺失";
                    await rm(outputPath, { force: true }).catch(() => undefined);
                  }
                } catch {
                  lastError = "单段重编码恢复解码校验失败";
                  await rm(outputPath, { force: true }).catch(() => undefined);
                }
              } else {
                lastError = singleReencRes.stderr.trim() || lastError;
              }
            }
          }
        } else if (salvaged.length > 1) {
          const multiTimeoutMs = computeRecoverTimeoutMs(salvagedDurationMs, salvagedBytes);
          const canStreamCopyConcat = salvaged.every((s) => !s.reencoded);
          if (canStreamCopyConcat) {
            const salvagedListPath = join(workDir, "salvaged-concat.txt");
            await writeFile(
              salvagedListPath,
              salvaged.map((s) => `file '${escapeConcatPath(s.path)}'`).join("\n"),
              "utf8",
            );
            const concatRes = await this.execCommand(
              ffmpegPath,
              [
                "-hide_banner",
                "-loglevel",
                "error",
                "-xerror",
                "-y",
                "-f",
                "concat",
                "-safe",
                "0",
                "-i",
                salvagedListPath,
                "-c",
                "copy",
                "-movflags",
                "+faststart",
                outputPath,
              ],
              multiTimeoutMs,
            );
            if (concatRes.exitCode === 0) {
              try {
                const concatInfo = await this.probeMedia(outputPath, { countPackets: true });
                await this.verifyMediaDecode(
                  ffmpegPath,
                  outputPath,
                  concatInfo.durationMs,
                  concatInfo.sizeBytes,
                );
                const durationOk = !isDurationSignificantlyShort(
                  concatInfo.durationMs,
                  salvagedDurationMs,
                );
                const packetsOk =
                  allSalvagedHavePacketCounts &&
                  salvagedVideoPackets > 0 &&
                  concatInfo.videoPackets !== undefined &&
                  concatInfo.videoPackets >= salvagedVideoPackets;
                if (durationOk && packetsOk) {
                  recoverOk = true;
                } else {
                  lastError = "逐段恢复拼接后帧数或时长异常缺失";
                  await rm(outputPath, { force: true }).catch(() => undefined);
                }
              } catch {
                lastError = "逐段恢复拼接解码校验失败";
                await rm(outputPath, { force: true }).catch(() => undefined);
              }
            } else {
              lastError = concatRes.stderr.trim() || lastError;
            }
          }

          if (!recoverOk) {
            const baseWidth = salvaged[0]!.info.width;
            const baseHeight = salvaged[0]!.info.height;
            const anyHasAudio = salvaged.some((s) => s.info.hasAudio);
            const inputArgs: string[] = [];
            const filterParts: string[] = [];
            const concatInputs: string[] = [];

            for (let i = 0; i < salvaged.length; i += 1) {
              const seg = salvaged[i]!;
              inputArgs.push("-i", seg.path);
              const needsScale = seg.info.width !== baseWidth || seg.info.height !== baseHeight;
              const vOps = needsScale
                ? `scale=${baseWidth}:${baseHeight}:flags=lanczos,setsar=1,setpts=PTS-STARTPTS`
                : "setsar=1,setpts=PTS-STARTPTS";
              filterParts.push(`[${i}:v]${vOps}[rv${i}]`);
              concatInputs.push(`[rv${i}]`);
              if (anyHasAudio) {
                if (seg.info.hasAudio) {
                  filterParts.push(
                    `[${i}:a]aresample=48000,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS[ra${i}]`,
                  );
                } else {
                  const durSec = Math.max(0.05, seg.info.durationMs / 1000).toFixed(3);
                  filterParts.push(
                    `anullsrc=r=48000:cl=stereo,atrim=0:${durSec},asetpts=PTS-STARTPTS[ra${i}]`,
                  );
                }
                concatInputs.push(`[ra${i}]`);
              }
            }

            const concatOut = anyHasAudio ? "[rvout][raout]" : "[rvout]";
            filterParts.push(
              `${concatInputs.join("")}concat=n=${salvaged.length}:v=1:a=${anyHasAudio ? 1 : 0}${concatOut}`,
            );

            const reencConcatArgs: string[] = [
              "-hide_banner",
              "-loglevel",
              "error",
              "-y",
              ...inputArgs,
              "-filter_complex",
              filterParts.join(";"),
              "-map",
              "[rvout]",
              ...(anyHasAudio ? ["-map", "[raout]"] : []),
              "-c:v",
              "libx264",
              "-preset",
              "fast",
              "-crf",
              "20",
              "-pix_fmt",
              "yuv420p",
              ...(anyHasAudio ? ["-c:a", "aac", "-b:a", "128k"] : []),
              "-movflags",
              "+faststart",
              outputPath,
            ];
            const reencConcatRes = await this.execCommand(
              ffmpegPath,
              reencConcatArgs,
              multiTimeoutMs,
            );
            if (reencConcatRes.exitCode === 0) {
              try {
                const reencInfo = await this.probeMedia(outputPath, { countPackets: true });
                await this.verifyMediaDecode(
                  ffmpegPath,
                  outputPath,
                  reencInfo.durationMs,
                  reencInfo.sizeBytes,
                );
                const durationOk = !isDurationSignificantlyShort(
                  reencInfo.durationMs,
                  salvagedDurationMs,
                );
                const packetsOk =
                  allSalvagedHavePacketCounts &&
                  salvagedVideoPackets > 0 &&
                  reencInfo.videoPackets !== undefined &&
                  reencInfo.videoPackets >= salvagedVideoPackets;
                if (durationOk && packetsOk) {
                  recoverOk = true;
                } else {
                  lastError = "逐段重编码拼接后帧数或时长异常缺失";
                  await rm(outputPath, { force: true }).catch(() => undefined);
                }
              } catch {
                lastError = "逐段重编码拼接解码校验失败";
                await rm(outputPath, { force: true }).catch(() => undefined);
              }
            } else {
              lastError = reencConcatRes.stderr.trim() || lastError;
            }
          }
        }
      }

      if (!recoverOk) {
        await rm(outputPath, { force: true }).catch(() => undefined);
        return {
          ok: false,
          recovered: false,
          reason: lastError || "ffmpeg 恢复受损录屏失败",
        };
      }

      let info: ProbedMediaInfo;
      try {
        info = await this.probeMedia(outputPath);
        await this.verifyMediaDecode(ffmpegPath, outputPath, info.durationMs, info.sizeBytes);
      } catch (error) {
        await rm(outputPath, { force: true }).catch(() => undefined);
        return {
          ok: false,
          recovered: false,
          reason: error instanceof Error ? error.message : "恢复后的视频文件校验失败",
        };
      }

      if (
        partsMeta &&
        (partsMeta.abnormalStop ||
          isDurationSignificantlyShort(info.durationMs, partsMeta.expectedDurationMs))
      ) {
        partial = true;
      }

      await this.extractPoster(ffmpegPath, outputPath, posterPath);
      return {
        ok: true,
        recovered: true,
        partial,
        hasAudio: info.hasAudio,
        fps: info.fps,
        codec: info.codec,
        durationMs: info.durationMs,
        width: info.width,
        height: info.height,
        sizeBytes: info.sizeBytes,
      };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async extractFrame(
    videoPath: string,
    timeMs: number,
    outputPngPath: string,
    options?: ExtractFrameHelperOptions,
  ): Promise<ExtractFrameHelperResult> {
    const ffmpegPath = this.resolveFfmpegPath();
    const ffprobePath = this.resolveFfprobePath();
    if (!ffmpegPath || !ffprobePath) {
      return {
        ok: false,
        outputPath: outputPngPath,
        width: 0,
        height: 0,
        error: this.getUnavailableReason(),
      };
    }
    const sec = Math.max(0, timeMs / 1000).toFixed(3);
    const activeRedactions = (options?.redactions ?? []).filter(
      (block) => block.enabled && block.kind === "redact",
    );

    let ffmpegArgs: string[];
    if (activeRedactions.length > 0) {
      let srcInfo: ProbedMediaInfo;
      try {
        srcInfo = await this.probeMedia(videoPath);
      } catch (error) {
        return {
          ok: false,
          outputPath: outputPngPath,
          width: 0,
          height: 0,
          error: error instanceof Error ? error.message : "无法读取源视频分辨率以应用隐私遮罩",
        };
      }
      const filters: string[] = ["[0:v]showinfo[ef_src]"];
      let currentLabel = "ef_src";
      for (let i = 0; i < activeRedactions.length; i += 1) {
        const nextLabel = `ef_red${i}`;
        appendRedactionBlockFilter(
          filters,
          currentLabel,
          nextLabel,
          `ef_r${i}`,
          activeRedactions[i]!,
          srcInfo.width,
          srcInfo.height,
          null,
        );
        currentLabel = nextLabel;
      }
      ffmpegArgs = [
        "-hide_banner",
        "-loglevel",
        "info",
        "-y",
        "-ss",
        sec,
        "-copyts",
        "-i",
        videoPath,
        "-filter_complex",
        filters.join(";"),
        "-map",
        `[${currentLabel}]`,
        "-frames:v",
        "1",
        outputPngPath,
      ];
    } else {
      ffmpegArgs = [
        "-hide_banner",
        "-loglevel",
        "info",
        "-y",
        "-ss",
        sec,
        "-copyts",
        "-i",
        videoPath,
        "-vf",
        "showinfo",
        "-frames:v",
        "1",
        outputPngPath,
      ];
    }

    const res = await this.execCommand(ffmpegPath, ffmpegArgs, EXTRACT_FRAME_TIMEOUT_MS);
    if (res.exitCode !== 0) {
      const errorTail = res.stderr
        .trim()
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .slice(-4)
        .join("\n");
      return {
        ok: false,
        outputPath: outputPngPath,
        width: 0,
        height: 0,
        error: errorTail || "抽取视频帧失败",
      };
    }

    const ptsMatch = /\bn:\s*0\b[^\r\n]*\bpts_time:\s*([0-9]+(?:\.[0-9]+)?)/i.exec(res.stderr);
    const parsedPtsSec = ptsMatch?.[1] ? Number.parseFloat(ptsMatch[1]) : Number.NaN;
    const actualTimeMs =
      Number.isFinite(parsedPtsSec) && parsedPtsSec >= 0
        ? Math.round(parsedPtsSec * 1000)
        : undefined;

    const durMatch = /\bn:\s*0\b[^\r\n]*\bduration_time:\s*([0-9]+(?:\.[0-9]+)?)/i.exec(res.stderr);
    const parsedDurSec = durMatch?.[1] ? Number.parseFloat(durMatch[1]) : Number.NaN;
    let actualFrameDurationMs =
      Number.isFinite(parsedDurSec) && parsedDurSec > 0
        ? Math.round(parsedDurSec * 1000)
        : undefined;
    if (actualFrameDurationMs === undefined && actualTimeMs !== undefined) {
      const nextPtsMatch = /\bn:\s*1\b[^\r\n]*\bpts_time:\s*([0-9]+(?:\.[0-9]+)?)/i.exec(
        res.stderr,
      );
      const nextPtsSec = nextPtsMatch?.[1] ? Number.parseFloat(nextPtsMatch[1]) : Number.NaN;
      if (Number.isFinite(nextPtsSec) && nextPtsSec * 1000 > actualTimeMs) {
        actualFrameDurationMs = Math.round(nextPtsSec * 1000 - actualTimeMs);
      }
    }

    try {
      const info = await this.probeMedia(outputPngPath, { allowZeroDuration: true });
      return {
        ok: true,
        outputPath: outputPngPath,
        width: info.width,
        height: info.height,
        ...(actualTimeMs !== undefined ? { actualTimeMs } : {}),
        ...(actualFrameDurationMs !== undefined ? { actualFrameDurationMs } : {}),
        redactionsApplied: true,
      };
    } catch (error) {
      return {
        ok: false,
        outputPath: outputPngPath,
        width: 0,
        height: 0,
        error: error instanceof Error ? error.message : "校验抽取的视频帧失败",
      };
    }
  }

  async getTimelinePreview(
    videoPath: string,
    options: {
      readonly frameCount?: number;
      readonly peakCount?: number;
      readonly thumbWidth?: number;
    } = {},
  ): Promise<VideoTimelinePreview> {
    const ffmpegPath = this.resolveFfmpegPath();
    const ffprobePath = this.resolveFfprobePath();
    if (!ffmpegPath || !ffprobePath) {
      return {
        ok: false,
        durationMs: 0,
        hasAudio: false,
        thumbnails: [],
        waveformPeaks: [],
        error: this.getUnavailableReason(),
      };
    }

    let info: ProbedMediaInfo;
    try {
      info = await this.probeMedia(videoPath);
    } catch (error) {
      return {
        ok: false,
        durationMs: 0,
        hasAudio: false,
        thumbnails: [],
        waveformPeaks: [],
        error: error instanceof Error ? error.message : "解析视频信息失败",
      };
    }

    const frameCount = Math.max(1, Math.min(24, Math.round(options.frameCount ?? 12)));
    const peakCount = Math.max(8, Math.min(240, Math.round(options.peakCount ?? 96)));
    const thumbWidth = Math.max(64, Math.min(320, Math.round(options.thumbWidth ?? 160)));
    const durationSec = Math.max(0.1, info.durationMs / 1000);
    const fpsExpr = `${frameCount}/${durationSec.toFixed(3)}`;

    const workDir = await mkdtemp(join(tmpdir(), "snap-win-preview-"));
    try {
      const thumbPattern = join(workDir, "thumb-%03d.jpg");
      const thumbRes = await this.execCommand(
        ffmpegPath,
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-i",
          videoPath,
          "-vf",
          `fps=${fpsExpr},scale=${thumbWidth}:-2:flags=fast_bilinear`,
          "-frames:v",
          String(frameCount),
          "-q:v",
          "6",
          thumbPattern,
        ],
        TIMELINE_PREVIEW_TIMEOUT_MS,
      );

      if (thumbRes.exitCode !== 0) {
        return {
          ok: false,
          durationMs: info.durationMs,
          hasAudio: info.hasAudio,
          thumbnails: [],
          waveformPeaks: [],
          error: thumbRes.stderr.trim() || `生成时间轴缩略图失败 (code=${thumbRes.exitCode})`,
        };
      }

      const files = (await readdir(workDir))
        .filter((f) => f.startsWith("thumb-") && f.endsWith(".jpg"))
        .toSorted();

      const thumbnails: VideoTimelineThumbnail[] = [];
      for (let i = 0; i < files.length; i += 1) {
        const bytes = await readFile(join(workDir, files[i]!));
        if (bytes.length === 0) continue;
        const timeMs = Math.round(((i + 0.5) / Math.max(1, files.length)) * info.durationMs);
        thumbnails.push({
          timeMs,
          dataUrl: `data:image/jpeg;base64,${bytes.toString("base64")}`,
        });
      }

      if (thumbnails.length === 0) {
        return {
          ok: false,
          durationMs: info.durationMs,
          hasAudio: info.hasAudio,
          thumbnails: [],
          waveformPeaks: [],
          error: "未生成有效的时间轴缩略图",
        };
      }

      let waveformPeaks: readonly number[] = [];
      if (info.hasAudio) {
        const pcmPath = join(workDir, "audio.pcm");
        const pcmRes = await this.execCommand(
          ffmpegPath,
          [
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-i",
            videoPath,
            "-vn",
            "-ac",
            "1",
            "-ar",
            "8000",
            "-f",
            "s16le",
            pcmPath,
          ],
          TIMELINE_PREVIEW_TIMEOUT_MS,
        );
        if (pcmRes.exitCode === 0) {
          const pcmBytes = await readFile(pcmPath).catch(() => Buffer.alloc(0));
          waveformPeaks = computePcm16RmsPeaks(pcmBytes, peakCount);
        }
      }

      return {
        ok: true,
        durationMs: info.durationMs,
        hasAudio: info.hasAudio,
        thumbnails,
        waveformPeaks,
      };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async copyFileToClipboard(filePath: string): Promise<ClipboardFileHelperResult> {
    return copyWindowsFileToClipboard(filePath, {
      platform: this.platform,
      runPowerShell: this.runPowerShell,
    });
  }
}
