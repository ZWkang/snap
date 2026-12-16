import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import {
  RECORDING_LIMITS,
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
import { copyWindowsFileToClipboard, type PowerShellRunner } from "../platform/windows-native";
import type {
  ClipboardFileHelperResult,
  ExtractFrameHelperResult,
  RecordHelperCommand,
  RecordHelperConfig,
  RecordHelperEvent,
  RecordHelperTarget,
  RecordingBackend,
  RecordingSessionHandle,
  RecoverHelperResult,
  TranscodeHelperConfig,
  TranscodeHelperEvent,
  TranscodeJobHandle,
} from "./backend";
import { resolveFfmpegBinaryPath, type FfmpegSearchOptions } from "./ffmpeg-path";

const QUICK_TIMEOUT_MS = 10_000;
const EXTRACT_FRAME_TIMEOUT_MS = 25_000;
const TIMELINE_PREVIEW_TIMEOUT_MS = 60_000;
const RECOVER_TIMEOUT_MS = 90_000;
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const GRACEFUL_STOP_TIMEOUT_MS = 5_000;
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
  readonly resolveCaptureGeometry?: (
    target: RecordHelperTarget,
  ) => Promise<ResolvedWindowsCaptureGeometry | null>;
  readonly getCursorScreenPoint?: () => { readonly x: number; readonly y: number };
  readonly runPowerShell?: PowerShellRunner;
  readonly execCommand?: (
    binary: string,
    args: readonly string[],
    timeoutMs: number,
  ) => Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }>;
}

export interface FfmpegProgressUpdate {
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
}

const LOOPBACK_DEVICE_PATTERN =
  /stereo mix|立体声混音|loopback|what u hear|cable output|voicemeeter/i;
const BUILTIN_DEVICE_PATTERN = /microphone array|麦克风阵列|realtek|integrated|internal|built-in/i;

/**
 * Parses `ffmpeg -list_devices true -f dshow -i dummy` stderr output.
 * Supports both legacy sectioned output (`DirectShow audio devices`) and modern ffmpeg 6+/7+
 * inline tagged output (`"Mic Name" (audio)` + `Alternative name "..."`).
 */
export function parseDirectShowDevices(stderr: string): AudioDevicesSnapshot {
  const inputs: AudioDeviceInfo[] = [];
  const seenIds = new Set<string>();

  let section: "none" | "video" | "audio" = "none";
  let lastAddedIndex = -1;

  for (const rawLine of stderr.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (/DirectShow video devices/i.test(line)) {
      section = "video";
      lastAddedIndex = -1;
      continue;
    }
    if (/DirectShow audio devices/i.test(line)) {
      section = "audio";
      lastAddedIndex = -1;
      continue;
    }

    const altMatch = /Alternative name\s+"([^"]+)"/i.exec(line);
    if (altMatch && lastAddedIndex >= 0) {
      const altId = altMatch[1];
      const existing = inputs[lastAddedIndex];
      if (altId && existing && !seenIds.has(altId)) {
        seenIds.delete(existing.id);
        seenIds.add(altId);
        inputs[lastAddedIndex] = { ...existing, id: altId };
      }
      lastAddedIndex = -1;
      continue;
    }

    const modernMatch = /"([^"]+)"\s+\((audio|video|none)\)/i.exec(line);
    if (modernMatch) {
      const name = modernMatch[1];
      const kind = modernMatch[2]?.toLowerCase();
      if (name && kind === "audio" && !seenIds.has(name)) {
        seenIds.add(name);
        inputs.push({
          id: name,
          name,
          isDefault: inputs.length === 0,
          isBuiltIn: BUILTIN_DEVICE_PATTERN.test(name),
        });
        lastAddedIndex = inputs.length - 1;
      } else {
        lastAddedIndex = -1;
      }
      continue;
    }

    if (section === "audio") {
      const legacyMatch = /\]\s+"([^"]+)"\s*$/.exec(line);
      const name = legacyMatch?.[1];
      if (name && !seenIds.has(name)) {
        seenIds.add(name);
        inputs.push({
          id: name,
          name,
          isDefault: inputs.length === 0,
          isBuiltIn: BUILTIN_DEVICE_PATTERN.test(name),
        });
        lastAddedIndex = inputs.length - 1;
      }
    }
  }

  return {
    inputs,
    outputs: [],
    echoRisk: false,
  };
}

export function findLoopbackAudioDevice(snapshot: AudioDevicesSnapshot): AudioDeviceInfo | null {
  return snapshot.inputs.find((device) => LOOPBACK_DEVICE_PATTERN.test(device.name)) ?? null;
}

/**
 * Parses one block (or line batch) from `ffmpeg -progress pipe:1`.
 */
export function parseFfmpegProgressBlock(text: string): FfmpegProgressUpdate {
  let outTimeMs: number | undefined;
  let totalSizeBytes: number | undefined;
  let progress: "continue" | "end" | undefined;

  for (const rawLine of text.split(/\r?\n/)) {
    const eq = rawLine.indexOf("=");
    if (eq <= 0) continue;
    const key = rawLine.slice(0, eq).trim();
    const value = rawLine.slice(eq + 1).trim();

    if (key === "out_time_us" || key === "out_time_ms") {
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

function buildRedactionOverlayFilters(
  baseLabel: string,
  effects: readonly VideoEffectBlock[],
  clipOffsetByClipId: ReadonlyMap<
    string,
    { readonly outputStartSec: number; readonly sourceStartSec: number; readonly speed: number }
  >,
  width: number,
  height: number,
): { readonly filters: readonly string[]; readonly outLabel: string } {
  const redacts = effects.filter(
    (effect): effect is RedactEffectBlock => effect.enabled && effect.kind === "redact",
  );
  if (redacts.length === 0) {
    return { filters: [], outLabel: baseLabel };
  }

  const filters: string[] = [];
  let current = baseLabel;
  let idx = 0;

  for (const block of redacts) {
    const timing = clipOffsetByClipId.get(block.clipId);
    if (!timing) continue;

    const localStartSec =
      Math.max(0, block.sourceStartMs / 1000 - timing.sourceStartSec) / timing.speed;
    const localEndSec = Math.max(
      localStartSec + 0.05,
      (block.sourceEndMs / 1000 - timing.sourceStartSec) / timing.speed,
    );
    const outStart = timing.outputStartSec + localStartSec;
    const outEnd = timing.outputStartSec + localEndSec;

    const rx = Math.max(0, Math.min(width - 2, Math.round(block.rect.x * width)));
    const ry = Math.max(0, Math.min(height - 2, Math.round(block.rect.y * height)));
    const rw = Math.max(2, Math.min(width - rx, Math.round(block.rect.width * width)));
    const rh = Math.max(2, Math.min(height - ry, Math.round(block.rect.height * height)));
    const enable = `between(t,${outStart.toFixed(3)},${outEnd.toFixed(3)})`;
    const nextLabel = `vred${idx}`;

    if (block.mode === "solid") {
      filters.push(
        `[${current}]drawbox=x=${rx}:y=${ry}:w=${rw}:h=${rh}:color=black@1.0:t=fill:enable='${enable}'[${nextLabel}]`,
      );
    } else {
      const blurRadius = Math.max(4, Math.min(24, Math.round(block.intensity || 12)));
      const blurPower = Math.max(1, Math.min(4, Math.round(blurRadius / 4)));
      filters.push(
        `[${current}]split[base${idx}][cropSrc${idx}]`,
        `[cropSrc${idx}]crop=${rw}:${rh}:${rx}:${ry},boxblur=${blurRadius}:${blurPower}[blurred${idx}]`,
        `[base${idx}][blurred${idx}]overlay=${rx}:${ry}:enable='${enable}'[${nextLabel}]`,
      );
    }

    current = nextLabel;
    idx += 1;
  }

  return { filters, outLabel: current };
}

function resolveEffectiveClips(
  config: TranscodeHelperConfig,
  durationMs: number,
): readonly VideoClip[] {
  if (config.clips && config.clips.length > 0) {
    return config.clips;
  }
  const trimStart = Math.max(0, config.trim?.startMs ?? 0);
  const trimEnd = Math.max(trimStart + 100, config.trim?.endMs ?? durationMs);
  const cuts = (config.cutSegments ?? [])
    .filter((seg) => seg.endMs > seg.startMs)
    .toSorted((a, b) => a.startMs - b.startMs);

  const clips: VideoClip[] = [];
  let cursor = trimStart;
  let idx = 0;
  for (const cut of cuts) {
    const cs = Math.max(trimStart, Math.min(trimEnd, cut.startMs));
    const ce = Math.max(cs, Math.min(trimEnd, cut.endMs));
    if (cs > cursor) {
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
  if (cursor < trimEnd) {
    clips.push({
      id: `seg-${idx++}`,
      sourceStartMs: cursor,
      sourceEndMs: trimEnd,
      speed: 1,
      mute: false,
    });
  }
  return clips.length > 0
    ? clips
    : [{ id: "seg-0", sourceStartMs: trimStart, sourceEndMs: trimEnd, speed: 1, mute: false }];
}

export function buildWindowsTranscodeArgs(
  config: TranscodeHelperConfig,
  source: ProbedMediaInfo,
): {
  readonly args: readonly string[];
  readonly expectedDurationMs: number;
} {
  if (config.format === "faststart-remux") {
    return {
      args: [
        "-hide_banner",
        "-loglevel",
        "warning",
        "-y",
        "-i",
        config.inputPath,
        "-c",
        "copy",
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

  const clips = resolveEffectiveClips(config, Math.max(100, source.durationMs));
  const includeAudio = source.hasAudio && !config.muteAudio && config.format !== "gif-compact";

  const filterParts: string[] = [];
  const concatInputs: string[] = [];
  const clipTimingMap = new Map<
    string,
    { readonly outputStartSec: number; readonly sourceStartSec: number; readonly speed: number }
  >();

  let totalOutputSec = 0;
  for (let i = 0; i < clips.length; i += 1) {
    const clip = clips[i]!;
    const startSec = Math.max(0, clip.sourceStartMs / 1000);
    const endSec = Math.max(startSec + 0.05, clip.sourceEndMs / 1000);
    const speed = clip.speed > 0 ? clip.speed : 1;
    const clipOutputSec = (endSec - startSec) / speed;

    clipTimingMap.set(clip.id, {
      outputStartSec: totalOutputSec,
      sourceStartSec: startSec,
      speed,
    });
    totalOutputSec += clipOutputSec;

    const vChain = [
      `trim=start=${startSec.toFixed(3)}:end=${endSec.toFixed(3)}`,
      `setpts=(PTS-STARTPTS)/${speed.toFixed(4)}`,
    ];
    if (clip.transitionIn === "fade") {
      vChain.push(`fade=t=in:st=0:d=${Math.min(0.2, clipOutputSec / 2).toFixed(3)}`);
    }
    filterParts.push(`[0:v]${vChain.join(",")}[v${i}]`);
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

  // shortcut: Windows ffmpeg transcode renders timeline clips, backdrop padding, redactions, PR budget & GIF palette;
  // GPU vector callout / spring auto-zoom / click-ripple compositing (matching Swift VideoEffectsCompositor) is deferred to Phase 2.
  const redactionResult = buildRedactionOverlayFilters(
    videoLabel,
    config.effects ?? [],
    clipTimingMap,
    Math.max(16, source.width),
    Math.max(16, source.height),
  );
  filterParts.push(...redactionResult.filters);
  videoLabel = redactionResult.outLabel;

  const backdrop = config.globalEffects?.backdrop;
  if (backdrop && backdrop.preset !== "none" && backdrop.padding > 0) {
    const padPx = Math.max(2, Math.round(backdrop.padding) * 2);
    const color = normalizeHexColorForFfmpeg(backdrop.background);
    filterParts.push(
      `[${videoLabel}]pad=iw+${padPx * 2}:ih+${padPx * 2}:${padPx}:${padPx}:color=${color}[vpad]`,
    );
    videoLabel = "vpad";
  }

  const expectedDurationMs = Math.max(100, Math.round(totalOutputSec * 1000));

  if (config.format === "gif-compact") {
    const gifFps = config.gifFps ?? RECORDING_LIMITS.gifDefaultFps;
    const gifMaxWidth = config.gifMaxWidth ?? RECORDING_LIMITS.gifMaxWidth;
    filterParts.push(
      `[${videoLabel}]fps=${gifFps},scale='min(iw,${gifMaxWidth})':-2:flags=lanczos,split[gs0][gs1]`,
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

  if (config.format === "mp4-pr-10mb") {
    const budgetBytes = Math.min(
      config.prMaxBytes ?? RECORDING_LIMITS.prTargetBudgetBytes,
      RECORDING_LIMITS.prTargetBudgetBytes,
    );
    const audioBitrateKbps = audioLabel ? 96 : 0;
    const totalKbps = Math.floor((budgetBytes * 8) / Math.max(1, totalOutputSec) / 1000);
    const videoKbps = Math.max(350, Math.min(6_000, totalKbps - audioBitrateKbps));
    args.push(
      "-b:v",
      `${videoKbps}k`,
      "-maxrate",
      `${Math.round(videoKbps * 1.25)}k`,
      "-bufsize",
      `${Math.round(videoKbps * 2)}k`,
    );
  } else {
    args.push("-crf", "20");
  }

  if (audioLabel) {
    args.push("-c:a", "aac", "-b:a", config.format === "mp4-pr-10mb" ? "96k" : "128k");
  }

  args.push("-movflags", "+faststart", "-progress", "pipe:1", "-nostats", config.outputPath);

  return { args, expectedDurationMs };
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
  private readonly execCommand: (
    binary: string,
    args: readonly string[],
    timeoutMs: number,
  ) => Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }>;

  constructor(options: WindowsFfmpegRecordingBackendOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.explicitFfmpegPath = options.ffmpegPath ?? null;
    this.explicitFfprobePath = options.ffprobePath ?? null;
    this.searchOptions = options.searchOptions ?? {};
    this.resolveCaptureGeometry = options.resolveCaptureGeometry;
    this.getCursorScreenPoint = options.getCursorScreenPoint;
    this.runPowerShell = options.runPowerShell;
    this.execCommand = options.execCommand ?? defaultExecCommand;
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
    return this.resolveFfmpegPath() !== null;
  }

  getUnavailableReason(): string {
    if (this.platform !== "win32") {
      return "Windows ffmpeg 录屏后端仅支持 Windows";
    }
    return "未找到 ffmpeg 可执行文件。请安装 ffmpeg 并加入系统 PATH，或设置环境变量 SNAP_FFMPEG_PATH（也可将 ffmpeg.exe 放到 resources/bin 目录）";
  }

  private requireFfmpegPath(): string {
    const ffmpegPath = this.resolveFfmpegPath();
    if (!ffmpegPath) {
      throw new Error(this.getUnavailableReason());
    }
    return ffmpegPath;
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

  async probeMedia(mediaPath: string): Promise<ProbedMediaInfo> {
    let sizeBytes = 0;
    try {
      sizeBytes = (await stat(mediaPath)).size;
    } catch {
      sizeBytes = 0;
    }

    const ffprobePath = this.resolveFfprobePath();
    if (ffprobePath) {
      const { stdout, exitCode } = await this.execCommand(
        ffprobePath,
        ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", mediaPath],
        QUICK_TIMEOUT_MS,
      );
      if (exitCode === 0 && stdout.trim().length > 0) {
        try {
          const parsed = JSON.parse(stdout) as {
            format?: { duration?: string; size?: string };
            streams?: Array<{
              codec_type?: string;
              codec_name?: string;
              width?: number;
              height?: number;
              avg_frame_rate?: string;
              r_frame_rate?: string;
            }>;
          };
          const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
          const video = streams.find((s) => s.codec_type === "video");
          const audio = streams.find((s) => s.codec_type === "audio");
          const durationSec = Number.parseFloat(parsed.format?.duration ?? "0");
          return {
            durationMs:
              Number.isFinite(durationSec) && durationSec > 0 ? Math.round(durationSec * 1000) : 0,
            width: typeof video?.width === "number" ? video.width : 0,
            height: typeof video?.height === "number" ? video.height : 0,
            fps: parseFrameRate(video?.avg_frame_rate ?? video?.r_frame_rate),
            codec: video?.codec_name ?? "h264",
            hasAudio: Boolean(audio),
            sizeBytes: sizeBytes || Number.parseInt(parsed.format?.size ?? "0", 10) || 0,
          };
        } catch {
          // Fall through to defaults
        }
      }
    }

    return {
      durationMs: 0,
      width: 0,
      height: 0,
      fps: 30,
      codec: "h264",
      hasAudio: false,
      sizeBytes,
    };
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

  async startRecording(config: RecordHelperConfig): Promise<RecordingSessionHandle> {
    const ffmpegPath = this.requireFfmpegPath();
    const geometry = await this.resolveTargetGeometry(config.target);

    const devicesSnapshot =
      config.captureMicrophone || config.captureSystemAudio
        ? await this.listAudioDevices().catch((): AudioDevicesSnapshot => ({
            inputs: [],
            outputs: [],
            echoRisk: false,
          }))
        : { inputs: [], outputs: [], echoRisk: false };

    const audioDeviceNames: string[] = [];
    let hasMicAudio = false;
    let hasSystemAudio = false;

    if (config.captureMicrophone) {
      const requested = config.microphoneDeviceId
        ? devicesSnapshot.inputs.find(
            (d) => d.id === config.microphoneDeviceId || d.name === config.microphoneDeviceId,
          )
        : (devicesSnapshot.inputs.find((d) => d.isDefault) ?? devicesSnapshot.inputs[0]);
      if (requested) {
        audioDeviceNames.push(requested.id);
        hasMicAudio = true;
      }
    }

    if (config.captureSystemAudio) {
      const loopback = findLoopbackAudioDevice(devicesSnapshot);
      if (loopback && !audioDeviceNames.includes(loopback.id)) {
        audioDeviceNames.push(loopback.id);
        hasSystemAudio = true;
      }
    }

    const listeners = new Set<(event: RecordHelperEvent) => void>();
    const emit = (event: RecordHelperEvent): void => {
      for (const listener of listeners) {
        try {
          listener(event);
        } catch {
          // Isolate listener errors
        }
      }
    };

    const partsDir = await mkdtemp(join(dirname(config.outputPath), `snap-win-parts-`));
    const segmentPaths: string[] = [];
    let activeChild: ChildProcess | null = null;
    let segmentBaseMs = 0;
    let currentSegmentMs = 0;
    let totalBytesApprox = 0;
    let paused = false;
    let finished = false;
    let startedEmitted = false;
    let resolvedWidth = Math.max(
      RECORDING_LIMITS.minDimensionPx,
      Math.round(geometry.physicalRect.width),
    );
    let resolvedHeight = Math.max(
      RECORDING_LIMITS.minDimensionPx,
      Math.round(geometry.physicalRect.height),
    );

    const cursorSamples: VideoTelemetryCursorSample[] = [];
    const marks: VideoTelemetryMark[] = [];
    let telemetryTimer: ReturnType<typeof setInterval> | null = null;

    const readNormalizedCursor = (): { x: number; y: number; inside: boolean } => {
      const pt = this.getCursorScreenPoint?.();
      if (!pt || geometry.logicalRect.width <= 0 || geometry.logicalRect.height <= 0) {
        return { x: 0.5, y: 0.5, inside: false };
      }
      const nx = (pt.x - geometry.logicalRect.x) / geometry.logicalRect.width;
      const ny = (pt.y - geometry.logicalRect.y) / geometry.logicalRect.height;
      const inside = nx >= 0 && nx <= 1 && ny >= 0 && ny <= 1;
      return {
        x: Math.max(0, Math.min(1, Number(nx.toFixed(4)))),
        y: Math.max(0, Math.min(1, Number(ny.toFixed(4)))),
        inside,
      };
    };

    const startTelemetryPolling = (): void => {
      if (telemetryTimer || !config.telemetryPath || !this.getCursorScreenPoint) return;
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
    const exitPromise = new Promise<{
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }>((resolvePromise) => {
      exitResolve = resolvePromise;
    });

    const spawnSegment = (): Promise<void> => {
      const partPath = join(partsDir, `part-${String(segmentPaths.length).padStart(3, "0")}.mp4`);
      segmentPaths.push(partPath);

      const { args, width, height } = buildWindowsRecordArgs({
        physicalRect: geometry.physicalRect,
        fps: config.fps,
        hideSystemCursor: Boolean(config.hideSystemCursor),
        outputPath: partPath,
        maxWidth: config.maxWidth,
        maxHeight: config.maxHeight,
        audioDeviceNames,
      });
      resolvedWidth = width;
      resolvedHeight = height;

      return new Promise((resolveSpawn, rejectSpawn) => {
        const child = spawn(ffmpegPath, [...args], {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
        activeChild = child;
        currentSegmentMs = 0;

        let stderrTail = "";
        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (chunk: string) => {
          stderrTail = (stderrTail + chunk).slice(-2048);
        });

        let progressBuf = "";
        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => {
          progressBuf += chunk;
          const lines = progressBuf.split(/\r?\n/);
          progressBuf = lines.pop() ?? "";
          const parsed = parseFfmpegProgressBlock(lines.join("\n"));
          if (parsed.outTimeMs !== undefined) {
            currentSegmentMs = parsed.outTimeMs;
          }
          if (parsed.totalSizeBytes !== undefined) {
            totalBytesApprox = parsed.totalSizeBytes;
          }
          if (parsed.progress === "continue") {
            emit({
              type: "meter",
              elapsedMs: segmentBaseMs + currentSegmentMs,
              micRms: 0,
              sysRms: 0,
              bytesWritten: totalBytesApprox,
            });
          }
        });

        child.once("error", (err) => {
          if (!startedEmitted) {
            rejectSpawn(err);
          } else if (!finished && !paused) {
            finished = true;
            stopTelemetryPolling();
            emit({ type: "error", code: "ffmpeg_spawn_error", message: err.message });
            exitResolve({ code: 1, signal: null });
          }
        });

        child.once("spawn", () => {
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
            if (config.captureSystemAudio && !hasSystemAudio) {
              emit({
                type: "audio-warning",
                code: "system_audio_unavailable",
                message: "未检测到 Windows 系统声音回环设备（如 Stereo Mix），本次仅录制画面",
              });
            }
          }
          resolveSpawn();
        });

        child.once("close", (code) => {
          if (activeChild === child) {
            activeChild = null;
          }
          if (!paused && !finished) {
            finished = true;
            stopTelemetryPolling();
            emit({
              type: "error",
              code: "ffmpeg_unexpected_exit",
              message: stderrTail.trim() || `ffmpeg 意外退出 (code=${code ?? -1})`,
            });
            exitResolve({ code: code ?? 1, signal: null });
          }
        });
      });
    };

    const stopActiveSegment = async (): Promise<void> => {
      const child = activeChild;
      if (!child) return;
      await new Promise<void>((resolveStop) => {
        let settled = false;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(killTimer);
          resolveStop();
        };
        const killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore kill failure
          }
          finish();
        }, GRACEFUL_STOP_TIMEOUT_MS);

        child.once("close", () => finish());
        try {
          child.stdin?.write("q\n");
          child.stdin?.end();
        } catch {
          try {
            child.kill("SIGINT");
          } catch {
            finish();
          }
        }
      });
      segmentBaseMs += currentSegmentMs;
      currentSegmentMs = 0;
      activeChild = null;
    };

    await spawnSegment();

    const finalizeOutputs = async (aborted: boolean): Promise<void> => {
      if (finished) return;
      finished = true;
      stopTelemetryPolling();
      await stopActiveSegment();

      try {
        if (aborted) {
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
          exitResolve({ code: 0, signal: null });
          return;
        }

        const existingParts: string[] = [];
        for (const p of segmentPaths) {
          try {
            const st = await stat(p);
            if (st.size > 0) existingParts.push(p);
          } catch {
            // Skip empty/missing segment
          }
        }

        if (existingParts.length === 0) {
          emit({ type: "error", code: "empty_recording", message: "录屏未产生有效视频数据" });
          exitResolve({ code: 1, signal: null });
          return;
        }

        if (existingParts.length === 1) {
          await this.execCommand(
            ffmpegPath,
            [
              "-hide_banner",
              "-loglevel",
              "error",
              "-y",
              "-i",
              existingParts[0]!,
              "-c",
              "copy",
              "-movflags",
              "+faststart",
              config.outputPath,
            ],
            RECOVER_TIMEOUT_MS,
          );
        } else {
          const concatListPath = join(partsDir, "concat.txt");
          const listContent = existingParts
            .map((p) => `file '${p.replace(/'/g, "'\\''")}'`)
            .join("\n");
          await writeFile(concatListPath, listContent, "utf8");
          await this.execCommand(
            ffmpegPath,
            [
              "-hide_banner",
              "-loglevel",
              "error",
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
              config.outputPath,
            ],
            RECOVER_TIMEOUT_MS,
          );
        }

        await this.extractPoster(ffmpegPath, config.outputPath, config.posterPath);
        if (config.telemetryPath) {
          const jsonl = serializeVideoTelemetryJsonl({
            version: 1,
            cursorSamples,
            clicks: [],
            marks,
          });
          await writeFile(config.telemetryPath, jsonl, "utf8").catch(() => undefined);
        }

        const probed = await this.probeMedia(config.outputPath);
        emit({
          type: "stopped",
          sessionId: config.sessionId,
          outputPath: config.outputPath,
          posterPath: config.posterPath,
          ...(config.telemetryPath ? { telemetryPath: config.telemetryPath } : {}),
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
        exitResolve({ code: 0, signal: null });
      } finally {
        await rm(partsDir, { recursive: true, force: true }).catch(() => undefined);
      }
    };

    return {
      sessionId: config.sessionId,
      async sendCommand(command: RecordHelperCommand): Promise<void> {
        if (finished) return;
        if (command.type === "pause") {
          if (paused) return;
          paused = true;
          await stopActiveSegment();
          emit({ type: "paused", elapsedMs: segmentBaseMs });
          return;
        }
        if (command.type === "resume") {
          if (!paused) return;
          paused = false;
          await spawnSegment();
          emit({ type: "resumed", elapsedMs: segmentBaseMs });
          return;
        }
        if (command.type === "mark-highlight") {
          const pos = readNormalizedCursor();
          marks.push({
            tMs: segmentBaseMs + currentSegmentMs,
            x: pos.x,
            y: pos.y,
          });
          return;
        }
        if (command.type === "stop") {
          await finalizeOutputs(false);
          return;
        }
        if (command.type === "abort") {
          await finalizeOutputs(true);
        }
      },
      onEvent(listener: (event: RecordHelperEvent) => void): () => void {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      waitForExit: () => exitPromise,
      kill(): void {
        finished = true;
        stopTelemetryPolling();
        if (activeChild) {
          try {
            activeChild.kill("SIGKILL");
          } catch {
            // Ignore kill error
          }
          activeChild = null;
        }
        void rm(partsDir, { recursive: true, force: true }).catch(() => undefined);
        exitResolve({ code: null, signal: "SIGKILL" });
      },
    };
  }

  private async resolveTargetGeometry(
    target: RecordHelperTarget,
  ): Promise<ResolvedWindowsCaptureGeometry> {
    if (this.resolveCaptureGeometry) {
      const resolved = await this.resolveCaptureGeometry(target);
      if (resolved) {
        return resolved;
      }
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

    const done = (async (): Promise<Extract<TranscodeHelperEvent, { readonly type: "done" }>> => {
      const ffmpegPath = this.requireFfmpegPath();
      const source = await this.probeMedia(config.inputPath);
      const { args, expectedDurationMs } = buildWindowsTranscodeArgs(config, source);

      if (cancelled) {
        throw new Error("导出已取消");
      }

      await new Promise<void>((resolveExec, rejectExec) => {
        const child = spawn(ffmpegPath, [...args], {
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
            const ratio = Math.max(0, Math.min(0.98, parsed.outTimeMs / expectedDurationMs));
            emit({ type: "progress", progress: ratio, stage: "encoding" });
          }
        });

        child.once("error", (err) => {
          activeChild = null;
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

      if (config.posterPath) {
        await this.extractPoster(ffmpegPath, config.outputPath, config.posterPath);
      }

      const outInfo = await this.probeMedia(config.outputPath);
      const doneEvent: Extract<TranscodeHelperEvent, { readonly type: "done" }> = {
        type: "done",
        outputPath: config.outputPath,
        posterPath: config.posterPath ?? null,
        durationMs: outInfo.durationMs || expectedDurationMs,
        width: outInfo.width || source.width,
        height: outInfo.height || source.height,
        sizeBytes: outInfo.sizeBytes,
        format: config.format,
      };
      emit({ type: "progress", progress: 1, stage: "done" });
      emit(doneEvent);
      return doneEvent;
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
    if (!ffmpegPath) {
      return { ok: false, recovered: false, reason: this.getUnavailableReason() };
    }
    const res = await this.execCommand(
      ffmpegPath,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-err_detect",
        "ignore_err",
        "-i",
        damagedPath,
        "-c",
        "copy",
        "-movflags",
        "+faststart",
        outputPath,
      ],
      RECOVER_TIMEOUT_MS,
    );
    if (res.exitCode !== 0) {
      return {
        ok: false,
        recovered: false,
        reason: res.stderr.trim() || "ffmpeg 恢复受损录屏失败",
      };
    }
    await this.extractPoster(ffmpegPath, outputPath, posterPath);
    const info = await this.probeMedia(outputPath);
    return {
      ok: true,
      recovered: true,
      durationMs: info.durationMs,
      width: info.width,
      height: info.height,
      sizeBytes: info.sizeBytes,
    };
  }

  async extractFrame(
    videoPath: string,
    timeMs: number,
    outputPngPath: string,
  ): Promise<ExtractFrameHelperResult> {
    const ffmpegPath = this.resolveFfmpegPath();
    if (!ffmpegPath) {
      return {
        ok: false,
        outputPath: outputPngPath,
        width: 0,
        height: 0,
        error: this.getUnavailableReason(),
      };
    }
    const sec = Math.max(0, timeMs / 1000).toFixed(3);
    const res = await this.execCommand(
      ffmpegPath,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-ss",
        sec,
        "-i",
        videoPath,
        "-frames:v",
        "1",
        outputPngPath,
      ],
      EXTRACT_FRAME_TIMEOUT_MS,
    );
    if (res.exitCode !== 0) {
      return {
        ok: false,
        outputPath: outputPngPath,
        width: 0,
        height: 0,
        error: res.stderr.trim() || "抽取视频帧失败",
      };
    }
    const info = await this.probeMedia(outputPngPath);
    return {
      ok: true,
      outputPath: outputPngPath,
      width: info.width,
      height: info.height,
    };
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
    if (!ffmpegPath) {
      return {
        ok: false,
        durationMs: 0,
        hasAudio: false,
        thumbnails: [],
        waveformPeaks: [],
        error: this.getUnavailableReason(),
      };
    }

    const info = await this.probeMedia(videoPath);
    const frameCount = Math.max(1, Math.min(24, Math.round(options.frameCount ?? 12)));
    const peakCount = Math.max(8, Math.min(240, Math.round(options.peakCount ?? 96)));
    const thumbWidth = Math.max(64, Math.min(320, Math.round(options.thumbWidth ?? 160)));
    const durationSec = Math.max(0.1, info.durationMs / 1000);
    const sampleFps = Math.max(0.05, frameCount / durationSec);

    const workDir = await mkdtemp(join(tmpdir(), "snap-win-preview-"));
    try {
      const thumbPattern = join(workDir, "thumb-%03d.jpg");
      await this.execCommand(
        ffmpegPath,
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-i",
          videoPath,
          "-vf",
          `fps=${sampleFps.toFixed(4)},scale=${thumbWidth}:-2:flags=fast_bilinear`,
          "-vframes",
          String(frameCount),
          "-q:v",
          "6",
          thumbPattern,
        ],
        TIMELINE_PREVIEW_TIMEOUT_MS,
      );

      const files = (await readdir(workDir))
        .filter((f) => f.startsWith("thumb-") && f.endsWith(".jpg"))
        .toSorted();

      const thumbnails: VideoTimelineThumbnail[] = [];
      for (let i = 0; i < files.length; i += 1) {
        const bytes = await readFile(join(workDir, files[i]!));
        const timeMs = Math.round(((i + 0.5) / Math.max(1, files.length)) * info.durationMs);
        thumbnails.push({
          timeMs,
          dataUrl: `data:image/jpeg;base64,${bytes.toString("base64")}`,
        });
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
