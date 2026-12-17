import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { createInterface } from "node:readline";
import {
  EMPTY_VIDEO_TELEMETRY,
  RECORDING_LIMITS,
  parseVideoTelemetryJsonl,
  type VideoTelemetryData,
} from "@snap/core";
import type {
  AudioDevicesSnapshot,
  NativeRecordingPermissions,
  VideoTimelinePreview,
  VideoTimelineThumbnail,
} from "../../shared/ipc";
import { copyWindowsFileToClipboard, type PowerShellRunner } from "../platform/windows-native";
import type {
  ClipboardFileHelperResult,
  ExtractFrameHelperOptions,
  ExtractFrameHelperResult,
  RecordHelperConfig,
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
import {
  DEFAULT_STARTUP_TIMEOUT_MS,
  EXTRACT_FRAME_TIMEOUT_MS,
  GRACEFUL_STOP_TIMEOUT_MS,
  MAX_BUFFER_BYTES,
  QUICK_TIMEOUT_MS,
  TIMELINE_PREVIEW_TIMEOUT_MS,
  alignRedactionRectEvenOutward,
  appendRedactionBlockFilter,
  buildWindowsRecordArgs,
  buildWindowsTranscodeArgs,
  clampBoxBlurParamsForYuv420p,
  computeDecodeTimeoutMs,
  computePacketProbeTimeoutMs,
  computePcm16RmsPeaks,
  computePr10MbEncodingPlan,
  computeRecoverTimeoutMs,
  findLoopbackAudioDevice,
  isLoopbackAudioDevice,
  parseDirectShowDevices,
  parseFfmpegProgressBlock,
  parseFrameRate,
  resolveWindowsTargetLogicalRect,
  type BuildWindowsRecordArgsInput,
  type ClampedBoxBlurParams,
  type FfmpegProgressUpdate,
  type Pr10MbEncodingPlan,
  type ProbedMediaInfo,
  type ResolvedWindowsCaptureGeometry,
} from "./windows-ffmpeg/args";
import {
  FILTER_COMPLEX_SCRIPT_THRESHOLD_CHARS,
  type WindowsEffectsOverlayPlan,
} from "./windows-ffmpeg/effects-filter";
import { streamEffectsOverlayToWritable } from "./windows-ffmpeg/effects-overlay";
import {
  createDefaultWindowsKeystrokeMonitorSpawner,
  type WindowsKeystrokeMonitorSpawner,
} from "./windows-ffmpeg/keystroke-monitor";
import {
  WINDOWS_RECORDING_PARTS_ABNORMAL_FILE,
  WINDOWS_RECORDING_PARTS_DIR,
  WINDOWS_RECORDING_PARTS_META_FILE,
  type WindowsPartsMeta,
} from "./windows-ffmpeg/parts";
import {
  startWindowsRecordingSession,
  type WindowsRecordingSessionRuntime,
} from "./windows-ffmpeg/recording-session";
import { recoverWindowsRecording, type WindowsRecoveryRuntime } from "./windows-ffmpeg/recovery";

export {
  WINDOWS_RECORDING_PARTS_ABNORMAL_FILE,
  WINDOWS_RECORDING_PARTS_DIR,
  WINDOWS_RECORDING_PARTS_META_FILE,
  alignRedactionRectEvenOutward,
  appendRedactionBlockFilter,
  buildWindowsRecordArgs,
  buildWindowsTranscodeArgs,
  clampBoxBlurParamsForYuv420p,
  computePcm16RmsPeaks,
  computePr10MbEncodingPlan,
  computeRecoverTimeoutMs,
  findLoopbackAudioDevice,
  isLoopbackAudioDevice,
  parseDirectShowDevices,
  parseFfmpegProgressBlock,
  resolveWindowsTargetLogicalRect,
  type BuildWindowsRecordArgsInput,
  type ClampedBoxBlurParams,
  type FfmpegProgressUpdate,
  type Pr10MbEncodingPlan,
  type ProbedMediaInfo,
  type ResolvedWindowsCaptureGeometry,
  type WindowsPartsMeta,
};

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
  readonly spawnKeystrokeMonitor?: WindowsKeystrokeMonitorSpawner;
  readonly runPowerShell?: PowerShellRunner;
  readonly spawnProcess?: typeof spawn;
  readonly execCommand?: (
    binary: string,
    args: readonly string[],
    timeoutMs: number,
  ) => Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }>;
  readonly writeMetaFile?: (filePath: string, data: string) => Promise<void>;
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

export class WindowsFfmpegRecordingBackend implements RecordingBackend {
  private readonly platform: NodeJS.Platform;
  private readonly explicitFfmpegPath: string | null;
  private readonly explicitFfprobePath: string | null;
  private readonly searchOptions: FfmpegSearchOptions;
  private readonly resolveCaptureGeometry?: (
    target: RecordHelperTarget,
  ) => Promise<ResolvedWindowsCaptureGeometry | null>;
  private readonly getCursorScreenPoint?: () => { readonly x: number; readonly y: number };
  private readonly spawnKeystrokeMonitor?: WindowsKeystrokeMonitorSpawner;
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
    this.spawnKeystrokeMonitor =
      options.spawnKeystrokeMonitor ??
      (this.platform === "win32" && process.platform === "win32" && !options.spawnProcess
        ? createDefaultWindowsKeystrokeMonitorSpawner(this.spawnProcess)
        : undefined);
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
    return startWindowsRecordingSession(this.createSessionRuntime(), config, options);
  }

  private createSessionRuntime(): WindowsRecordingSessionRuntime {
    return {
      startupTimeoutMs: this.startupTimeoutMs,
      gracefulStopTimeoutMs: this.gracefulStopTimeoutMs,
      lingeringChildren: this.lingeringChildren,
      closedChildren: this.closedChildren,
      stdioClosedChildren: this.stdioClosedChildren,
      spawnProcess: this.spawnProcess,
      execCommand: this.execCommand,
      writeMetaFile: this.writeMetaFile,
      getCursorScreenPoint: this.getCursorScreenPoint,
      spawnKeystrokeMonitor: this.spawnKeystrokeMonitor,
      requireFfmpegPath: () => this.requireFfmpegPath(),
      requireFfprobePath: () => this.requireFfprobePath(),
      resolveTargetGeometry: (target) => this.resolveTargetGeometry(target),
      listAudioDevices: () => this.listAudioDevices(),
      probeMedia: (mediaPath, opts) => this.probeMedia(mediaPath, opts),
      verifyMediaDecode: (ffmpegPath, mediaPath, expectedDurationMs, sizeBytes) =>
        this.verifyMediaDecode(ffmpegPath, mediaPath, expectedDurationMs, sizeBytes),
      extractPoster: (ffmpegPath, mediaPath, posterPath) =>
        this.extractPoster(ffmpegPath, mediaPath, posterPath),
      hasChildExited: (child) => this.hasChildExited(child),
      sendKillSignalToChild: (child, sessionSet) => this.sendKillSignalToChild(child, sessionSet),
      waitForChildProcessExit: (child, timeoutMs, sessionSet) =>
        this.waitForChildProcessExit(child, timeoutMs, sessionSet),
      ensureChildrenExited: (children, timeoutMs, sessionSet) =>
        this.ensureChildrenExited(children, timeoutMs, sessionSet),
      reapLingeringProcesses: (timeoutMs) => this.reapLingeringProcesses(timeoutMs),
    };
  }

  private createRecoveryRuntime(): WindowsRecoveryRuntime {
    return {
      resolveFfmpegPath: () => this.resolveFfmpegPath(),
      resolveFfprobePath: () => this.resolveFfprobePath(),
      getUnavailableReason: () => this.getUnavailableReason(),
      probeMedia: (mediaPath, opts) => this.probeMedia(mediaPath, opts),
      verifyMediaDecode: (ffmpegPath, mediaPath, expectedDurationMs, sizeBytes) =>
        this.verifyMediaDecode(ffmpegPath, mediaPath, expectedDurationMs, sizeBytes),
      extractPoster: (ffmpegPath, mediaPath, posterPath) =>
        this.extractPoster(ffmpegPath, mediaPath, posterPath),
      execCommand: (binary, args, timeoutMs) => this.execCommand(binary, args, timeoutMs),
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
    let activeOverlayAbort: AbortController | null = null;
    let cancelled = false;

    const runFfmpegPass = async (
      ffmpegPath: string,
      rawArgs: readonly string[],
      expectedDurationMs: number,
      progressStart: number,
      progressEnd: number,
      overlayPlan?: WindowsEffectsOverlayPlan,
    ): Promise<void> => {
      if (cancelled) {
        throw new Error("导出已取消");
      }

      const args = [...rawArgs];
      let filterScriptPath: string | null = null;
      const fcIdx = args.indexOf("-filter_complex");
      if (fcIdx >= 0 && fcIdx + 1 < args.length) {
        const fcValue = args[fcIdx + 1]!;
        if (fcValue.length > FILTER_COMPLEX_SCRIPT_THRESHOLD_CHARS) {
          filterScriptPath = join(
            dirname(config.outputPath),
            `.snap-fc-${jobId}-${randomUUID().slice(0, 8)}.txt`,
          );
          await writeFile(filterScriptPath, fcValue, "utf8");
          args[fcIdx] = "-filter_complex_script";
          args[fcIdx + 1] = filterScriptPath;
        }
      }

      try {
        if (cancelled) {
          throw new Error("导出已取消");
        }

        let overlayStreamPromise: Promise<unknown> | null = null;
        await new Promise<void>((resolveExec, rejectExec) => {
          const child = this.spawnProcess(ffmpegPath, args, {
            stdio: [overlayPlan ? "pipe" : "ignore", "pipe", "pipe"],
            windowsHide: true,
          });
          activeChild = child;
          // Keep a permanent error sink on stdin so late async EPIPE WriteWrap completions
          // after ffmpeg exits or overlay streaming resolves can never crash the main process.
          child.stdin?.on("error", () => undefined);

          let overlayAbort: AbortController | null = null;
          if (overlayPlan && child.stdin) {
            overlayAbort = new AbortController();
            activeOverlayAbort = overlayAbort;
            overlayStreamPromise = streamEffectsOverlayToWritable(
              child.stdin,
              overlayPlan,
              overlayAbort.signal,
            ).catch(() => undefined);
          }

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

          const stopOverlayStream = (): void => {
            if (overlayAbort) {
              overlayAbort.abort();
              if (activeOverlayAbort === overlayAbort) {
                activeOverlayAbort = null;
              }
            }
          };

          child.once("error", (err) => {
            activeChild = null;
            stopOverlayStream();
            rl.close();
            rejectExec(err);
          });
          child.once("close", (code) => {
            activeChild = null;
            stopOverlayStream();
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

        if (overlayStreamPromise) {
          await overlayStreamPromise;
        }
      } finally {
        if (filterScriptPath) {
          await rm(filterScriptPath, { force: true }).catch(() => undefined);
        }
      }
    };

    const done = (async (): Promise<Extract<TranscodeHelperEvent, { readonly type: "done" }>> => {
      const ffmpegPath = this.requireFfmpegPath();
      this.requireFfprobePath();
      const source = await this.probeMedia(config.inputPath);
      let telemetry: VideoTelemetryData = EMPTY_VIDEO_TELEMETRY;
      if (config.telemetryPath) {
        try {
          const rawJsonl = await readFile(config.telemetryPath, "utf8");
          telemetry = parseVideoTelemetryJsonl(rawJsonl, source.durationMs);
        } catch {
          telemetry = EMPTY_VIDEO_TELEMETRY;
        }
      }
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
      const pass1 = buildWindowsTranscodeArgs(workingConfig, source, { telemetry });

      try {
        await runFfmpegPass(
          ffmpegPath,
          pass1.args,
          pass1.expectedDurationMs,
          0,
          0.94,
          pass1.overlayPlan,
        );

        let outInfo = await this.probeMedia(workingOutputPath, {
          allowZeroDuration: config.format === "gif-compact",
        });

        if (pass1.prPlan && outInfo.sizeBytes > pass1.prPlan.hardLimitBytes) {
          const tightenedTargetBytes = Math.floor(
            pass1.prPlan.targetBytes * ((pass1.prPlan.hardLimitBytes * 0.8) / outInfo.sizeBytes),
          );
          const pass2 = buildWindowsTranscodeArgs(workingConfig, source, {
            prTargetBytesOverride: tightenedTargetBytes,
            telemetry,
          });
          await runFfmpegPass(
            ffmpegPath,
            pass2.args,
            pass2.expectedDurationMs,
            0.5,
            0.98,
            pass2.overlayPlan,
          );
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
        if (activeOverlayAbort) {
          activeOverlayAbort.abort();
          activeOverlayAbort = null;
        }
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
    return recoverWindowsRecording(
      this.createRecoveryRuntime(),
      damagedPath,
      outputPath,
      posterPath,
    );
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
