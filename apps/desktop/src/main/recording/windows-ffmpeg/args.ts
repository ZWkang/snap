import {
  EMPTY_VIDEO_TELEMETRY,
  FRAME_PRESETS,
  RECORDING_LIMITS,
  computeStageLayout,
  toEvenPhysicalRect,
  type Rect,
  type RedactEffectBlock,
  type VideoClip,
  type VideoEffectBlock,
  type VideoTelemetryData,
} from "@snap/core";
import type { AudioDeviceInfo, AudioDevicesSnapshot } from "../../../shared/ipc";
import type { RecordHelperTarget, TranscodeHelperConfig } from "../backend";
import {
  analyzeWindowsExtendedEffects,
  buildWindowsEffectsOverlayPlan,
  buildWindowsEffectsProjectDoc,
  buildWindowsZoompanFilter,
  type WindowsEffectsOverlayPlan,
} from "./effects-filter";

export const QUICK_TIMEOUT_MS = 10_000;
export const EXTRACT_FRAME_TIMEOUT_MS = 25_000;
export const TIMELINE_PREVIEW_TIMEOUT_MS = 60_000;
export const RECOVER_TIMEOUT_MS = 90_000;
export const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
export const GRACEFUL_STOP_TIMEOUT_MS = 5_000;
export const DEFAULT_STARTUP_TIMEOUT_MS = 8_000;
export const TELEMETRY_POLL_INTERVAL_MS = 33;

export interface ResolvedWindowsCaptureGeometry {
  readonly physicalRect: Rect;
  readonly logicalRect: Rect;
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

export function appendRedactionBlockFilter(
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
    readonly clipLogicalStartsSec: readonly number[];
    readonly clipLogicalEndsSec: readonly number[];
    readonly clipFirstFrameSourceSec: readonly number[];
    readonly totalOutputSec: number;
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
    const ownerLogicalStartSec = outputGrid.clipLogicalStartsSec[ownerIndex] ?? ownerTlStartSec;
    const ownerFirstFrameSec =
      outputGrid.clipFirstFrameSourceSec[ownerIndex] ?? ownerClip.sourceStartMs / 1000;
    const ownerSpeed = ownerClip.speed > 0 ? ownerClip.speed : 1;
    const ownerStartMs = Math.max(ownerClip.sourceStartMs, block.sourceStartMs);
    const ownerEndMs = Math.min(ownerClip.sourceEndMs, block.sourceEndMs);
    if (ownerEndMs <= ownerStartMs) return null;
    const rConcatStartSec =
      ownerTlStartSec + Math.max(0, ownerStartMs / 1000 - ownerFirstFrameSec) / ownerSpeed;
    const rConcatEndSec = Math.max(
      rConcatStartSec + 0.0005,
      ownerTlStartSec + Math.max(0, ownerEndMs / 1000 - ownerFirstFrameSec) / ownerSpeed,
    );
    const rLogicalStartSec =
      ownerLogicalStartSec +
      Math.max(0, ownerStartMs - ownerClip.sourceStartMs) / 1000 / ownerSpeed;
    const rLogicalEndSec = Math.max(
      rLogicalStartSec + 0.0005,
      ownerLogicalStartSec + Math.max(0, ownerEndMs - ownerClip.sourceStartMs) / 1000 / ownerSpeed,
    );
    const outFps = Math.max(1, outputGrid.outputFps);
    const maxRetainedK = Math.max(0, Math.ceil(outputGrid.totalOutputSec * outFps - 1e-5) - 1);
    const concatKFirst = Math.floor(rConcatStartSec * outFps);
    const concatKLast = Math.max(concatKFirst, Math.ceil(rConcatEndSec * outFps - 1e-9) - 1);
    const logicalKFirst = Math.floor(rLogicalStartSec * outFps);
    const logicalKLast = Math.max(logicalKFirst, Math.ceil(rLogicalEndSec * outFps - 1e-9) - 1);
    // Combine actual `concat` PTS projection and logical timeline projection, and clamp `kFirst`
    // to `maxRetainedK` so a trailing redaction quantized onto a frame dropped by `trim=end`
    // (e.g. `[0,299)+[299,300)` at 30/60fps -> 10fps GIF or 15fps PR) still masks the last
    // retained output frame instead of disappearing.
    const kFirst = Math.min(concatKFirst, logicalKFirst, maxRetainedK);
    const kLast = Math.max(concatKLast, logicalKLast);
    // Under downstream `fps=outFps:start_time=0:round=near`, output frame `k` (displayed over
    // `[k/outFps, (k+1)/outFps)`) samples from `[(k-0.5)/outFps, (k+0.5)/outFps)`. Expanding
    // redaction enable-windows across every sampled bin guarantees downsampled GIF/PR frames
    // never drop an enabled redaction (including trailing 1ms clips and non-aligned trims).
    const binStartTlSec = (kFirst - 0.5) / outFps - 0.001;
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
  options?: {
    readonly prTargetBytesOverride?: number;
    readonly telemetry?: VideoTelemetryData;
  },
): {
  readonly args: readonly string[];
  readonly expectedDurationMs: number;
  readonly prPlan?: Pr10MbEncodingPlan;
  readonly overlayPlan?: WindowsEffectsOverlayPlan;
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

  const telemetry = options?.telemetry ?? EMPTY_VIDEO_TELEMETRY;
  const effectsDoc = buildWindowsEffectsProjectDoc(config, source, clips);
  const extendedEffects = analyzeWindowsExtendedEffects(effectsDoc, telemetry);

  const nominalFps = hasActiveRedactions
    ? redactionFps
    : Math.max(1, Math.min(240, Math.round(source.fps > 0 ? source.fps : 30)));
  const clipTimelineStartsSec: number[] = [];
  const clipTimelineEndsSec: number[] = [];
  const clipLogicalStartsSec: number[] = [];
  const clipLogicalEndsSec: number[] = [];
  const clipFirstFrameSourceSec: number[] = [];
  let totalOutputSec = 0;
  let concatCursorSec = 0;
  for (const clip of clips) {
    const startSec = Math.max(0, Math.min(source.durationMs / 1000, clip.sourceStartMs / 1000));
    const endSec = Math.max(startSec, Math.min(source.durationMs / 1000, clip.sourceEndMs / 1000));
    const speed = clip.speed > 0 ? clip.speed : 1;
    const clipLogicalDurSec = Math.max(0.001, (endSec - startSec) / speed);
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
    clipLogicalStartsSec.push(totalOutputSec);
    totalOutputSec += clipLogicalDurSec;
    clipLogicalEndsSec.push(totalOutputSec);
    clipFirstFrameSourceSec.push(firstFrameSrcSec);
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
      : prPlan?.maxFps !== null && prPlan !== undefined
        ? prPlan.maxFps
        : null;
  const effectsFps = outputDownsampleFps !== null ? outputDownsampleFps : Math.min(60, nominalFps);
  const effectiveDownsampleFps =
    outputDownsampleFps ?? (extendedEffects.hasAny && effectsFps < nominalFps ? effectsFps : null);
  const clipOutputGrid =
    effectiveDownsampleFps !== null
      ? {
          clipTimelineStartsSec,
          clipTimelineEndsSec,
          clipLogicalStartsSec,
          clipLogicalEndsSec,
          clipFirstFrameSourceSec,
          totalOutputSec: Number(Math.max(0.001, totalOutputSec).toFixed(6)),
          outputFps: effectiveDownsampleFps,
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
  let overlayPlan: WindowsEffectsOverlayPlan | undefined;

  if (extendedEffects.hasAny) {
    // Normalize timeline output to exact CFR at `effectsFps` AFTER per-clip redactions & concat
    // so camera zoom and RGBA overlays stay 1:1 frame-locked without leaking any redacted pixel.
    const cfrPadSec = (1 / Math.max(1, effectsFps) + 0.05).toFixed(3);
    const cfrEndSec = Math.max(0.001, totalOutputSec).toFixed(6);
    filterParts.push(
      `[${videoLabel}]settb=AVTB,tpad=stop_mode=clone:stop_duration=${cfrPadSec},fps=${effectsFps}:start_time=0:round=near:eof_action=pass,settb=AVTB,trim=start=0:end=${cfrEndSec},setpts=PTS-STARTPTS[vcfr]`,
    );
    videoLabel = "vcfr";

    const layout = computeStageLayout(source.width, source.height, backdrop, aspectRatio);
    if (extendedEffects.hasZoom) {
      const zoompan = buildWindowsZoompanFilter({
        doc: effectsDoc,
        telemetry,
        fps: effectsFps,
        totalOutputSec,
        outWidth: layout.videoFrameRect.width,
        outHeight: layout.videoFrameRect.height,
      });
      filterParts.push(`[${videoLabel}]${zoompan.filter},setsar=1[vzoom]`);
      videoLabel = "vzoom";
    }

    const stageOps: string[] = [];
    if (
      !extendedEffects.hasZoom &&
      (layout.videoFrameRect.width !== source.width ||
        layout.videoFrameRect.height !== source.height)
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
      const color =
        backdrop.preset !== "none" ? normalizeHexColorForFfmpeg(backdrop.background) : "0x000000";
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

    if (extendedEffects.hasOverlay) {
      overlayPlan = buildWindowsEffectsOverlayPlan({
        doc: effectsDoc,
        telemetry,
        fps: effectsFps,
        totalOutputSec,
      });
      filterParts.push(`[${videoLabel}][1:v]overlay=0:0:shortest=1:format=auto[vefx]`);
      videoLabel = "vefx";
    }
  } else if (backdrop.preset !== "none" || aspectRatio !== "auto") {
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

  const overlayInputArgs: string[] = overlayPlan
    ? [
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgba",
        "-s",
        `${overlayPlan.stage.stageWidth}x${overlayPlan.stage.stageHeight}`,
        "-r",
        String(overlayPlan.fps),
        "-i",
        "pipe:0",
      ]
    : [];

  const expectedDurationMs = Math.max(100, Math.round(totalOutputSec * 1000));

  if (config.format === "gif-compact") {
    const gifFps = config.gifFps ?? RECORDING_LIMITS.gifDefaultFps;
    const gifMaxWidth = config.gifMaxWidth ?? RECORDING_LIMITS.gifMaxWidth;
    if (extendedEffects.hasAny) {
      filterParts.push(
        `[${videoLabel}]scale='min(iw,${gifMaxWidth})':-2:flags=lanczos,split[gs0][gs1]`,
        "[gs0]palettegen=stats_mode=full[gpal]",
        "[gs1][gpal]paletteuse=dither=bayer:bayer_scale=3[vout]",
      );
    } else {
      // Pad the final frame past 1/gifFps before downsampling so a valid single-frame / short
      // timeline (e.g. [1, 2) or [1001, 1002)) is never dropped by `fps=${gifFps}`, while trimming
      // back to `totalOutputSec` keeps longer GIFs at their exact intended duration.
      const gifPadSec = (1 / Math.max(1, gifFps) + 0.05).toFixed(3);
      const gifEndSec = Math.max(0.001, totalOutputSec).toFixed(6);
      filterParts.push(
        `[${videoLabel}]settb=AVTB,tpad=stop_mode=clone:stop_duration=${gifPadSec},fps=${gifFps}:start_time=0:round=near:eof_action=pass,settb=AVTB,trim=start=0:end=${gifEndSec},scale='min(iw,${gifMaxWidth})':-2:flags=lanczos,split[gs0][gs1]`,
        "[gs0]palettegen=stats_mode=full[gpal]",
        "[gs1][gpal]paletteuse=dither=bayer:bayer_scale=3[vout]",
      );
    }
    return {
      args: [
        "-hide_banner",
        "-loglevel",
        "warning",
        "-y",
        "-i",
        config.inputPath,
        ...overlayInputArgs,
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
      ...(overlayPlan ? { overlayPlan } : {}),
    };
  }

  if (prPlan) {
    const prFilters: string[] = [];
    if (!extendedEffects.hasAny && prPlan.maxFps !== null) {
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
    ...overlayInputArgs,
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

  return {
    args,
    expectedDurationMs,
    ...(prPlan ? { prPlan } : {}),
    ...(overlayPlan ? { overlayPlan } : {}),
  };
}

export function parseFrameRate(raw: string | undefined): number {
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

export function escapeConcatPath(filePath: string): string {
  return filePath.replace(/\\/g, "/").replace(/'/g, "'\\''");
}

export function computeDecodeTimeoutMs(expectedDurationMs?: number, sizeBytes?: number): number {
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

export function computePacketProbeTimeoutMs(sizeBytes: number): number {
  const extraMs = Math.round((Math.max(0, sizeBytes) / (2 * 1024 * 1024)) * 1_000);
  return Math.max(60_000, Math.min(5 * 60_000, 30_000 + extraMs));
}

export function isDurationSignificantlyShort(actualMs: number, expectedMs: number): boolean {
  if (expectedMs <= 500) return false;
  // Cap tolerated muxer/progress drift at 500ms (or 10% for sub-5s clips) so even a 2s clean
  // moof-boundary truncation on a 22s+ recording is detected instead of hidden inside a 10% band.
  const maxAllowedDriftMs = Math.min(500, Math.floor(expectedMs * 0.1));
  return actualMs < expectedMs - maxAllowedDriftMs;
}
