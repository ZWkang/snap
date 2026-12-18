import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import type {
  AudioDeviceInfo,
  AudioDevicesSnapshot,
  NativeRecordingPermissions,
  OcrResult,
  OcrTextLine,
  ScreenPermissionState,
  VideoTimelinePreview,
  VideoTimelineThumbnail,
  WindowSnapTarget,
} from "../../shared/ipc";
import type {
  ClipboardFileHelperResult,
  ExtractFrameHelperResult,
  RecordHelperCommand,
  RecordHelperConfig,
  RecordHelperEvent,
  RecordingBackend,
  RecordingSessionHandle,
  RecoverHelperResult,
  StartRecordingOptions,
  TranscodeHelperConfig,
  TranscodeHelperEvent,
  TranscodeHelperFormat,
  TranscodeJobHandle,
} from "./backend";
import { listSnapHelperSearchPaths, resolveSnapHelperPath } from "./helper-path";

const execFileAsync = promisify(execFile);

const QUICK_CMD_TIMEOUT_MS = 8_000;
const EXTRACT_FRAME_TIMEOUT_MS = 20_000;
const TIMELINE_PREVIEW_TIMEOUT_MS = 45_000;
const RECOVER_TIMEOUT_MS = 90_000;
const OCR_TIMEOUT_MS = 20_000;
const WINDOWS_TIMEOUT_MS = 1_500;
const MAX_HELPER_STDOUT_BYTES = 16 * 1024 * 1024;
const FORCE_KILL_DELAY_MS = 1_500;

export interface MacOsSckRecordingBackendOptions {
  readonly helperPath?: string | null;
  readonly spawnProcess?: typeof spawn;
  readonly forceKillDelayMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function parsePermissionState(value: unknown): ScreenPermissionState {
  if (
    value === "granted" ||
    value === "denied" ||
    value === "restricted" ||
    value === "not-determined" ||
    value === "unknown"
  ) {
    return value;
  }
  return "unknown";
}

function parseAudioDeviceList(raw: unknown): readonly AudioDeviceInfo[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const devices: AudioDeviceInfo[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    if (typeof item.id !== "string" || item.id.length === 0) continue;
    if (typeof item.name !== "string") continue;
    devices.push({
      id: item.id,
      name: item.name,
      isDefault: item.isDefault === true,
      isBuiltIn: item.isBuiltIn === true,
    });
  }
  return devices;
}

function parseTranscodeFormat(
  value: unknown,
  fallback: TranscodeHelperFormat,
): TranscodeHelperFormat {
  if (
    value === "faststart-remux" ||
    value === "mp4-original" ||
    value === "mp4-pr-10mb" ||
    value === "gif-compact"
  ) {
    return value;
  }
  return fallback;
}

export function normalizeTimelinePreviewOptions(
  options: {
    readonly frameCount?: number;
    readonly peakCount?: number;
    readonly thumbWidth?: number;
  } = {},
): {
  readonly frameCount: number;
  readonly peakCount: number;
  readonly thumbWidth: number;
} {
  const safeFrame = isFiniteNumber(options.frameCount) ? options.frameCount : 12;
  const safePeak = isFiniteNumber(options.peakCount) ? options.peakCount : 80;
  const safeWidth = isFiniteNumber(options.thumbWidth) ? options.thumbWidth : 180;
  return {
    frameCount: Math.max(1, Math.min(24, Math.round(safeFrame))),
    peakCount: Math.max(8, Math.min(200, Math.round(safePeak))),
    thumbWidth: Math.max(64, Math.min(360, Math.round(safeWidth))),
  };
}

export function parseTimelinePreviewPayload(raw: unknown): VideoTimelinePreview {
  if (!isRecord(raw)) {
    return {
      ok: false,
      durationMs: 0,
      hasAudio: false,
      thumbnails: [],
      waveformPeaks: [],
      error: "snap-helper timeline-preview returned malformed payload",
    };
  }
  const thumbnails: VideoTimelineThumbnail[] = [];
  if (Array.isArray(raw.thumbnails)) {
    for (const entry of raw.thumbnails) {
      if (!isRecord(entry)) continue;
      if (
        !isFiniteNumber(entry.timeMs) ||
        typeof entry.dataUrl !== "string" ||
        entry.dataUrl.length === 0
      ) {
        continue;
      }
      thumbnails.push({
        timeMs: Math.max(0, Math.round(entry.timeMs)),
        dataUrl: entry.dataUrl,
      });
    }
  }
  const waveformPeaks: number[] = [];
  if (Array.isArray(raw.waveformPeaks)) {
    for (const value of raw.waveformPeaks) {
      if (!isFiniteNumber(value)) continue;
      waveformPeaks.push(Math.min(1, Math.max(0, value)));
    }
  }
  return {
    ok: raw.ok === true,
    durationMs: isFiniteNumber(raw.durationMs) ? Math.max(0, Math.round(raw.durationMs)) : 0,
    hasAudio: raw.hasAudio === true,
    thumbnails,
    waveformPeaks,
    ...(typeof raw.error === "string" ? { error: raw.error } : {}),
  };
}

export function parseRecordHelperEvent(raw: unknown): RecordHelperEvent | null {
  if (!isRecord(raw) || typeof raw.type !== "string") {
    return null;
  }

  switch (raw.type) {
    case "started": {
      if (
        typeof raw.sessionId !== "string" ||
        !isFiniteNumber(raw.width) ||
        !isFiniteNumber(raw.height) ||
        !isFiniteNumber(raw.fps) ||
        typeof raw.codec !== "string"
      ) {
        return null;
      }
      return {
        type: "started",
        sessionId: raw.sessionId,
        width: raw.width,
        height: raw.height,
        fps: raw.fps,
        codec: raw.codec,
        hasSystemAudio: raw.hasSystemAudio === true,
        hasMicAudio: raw.hasMicAudio === true,
      };
    }

    case "meter": {
      if (
        !isFiniteNumber(raw.elapsedMs) ||
        !isFiniteNumber(raw.micRms) ||
        !isFiniteNumber(raw.sysRms) ||
        !isFiniteNumber(raw.bytesWritten)
      ) {
        return null;
      }
      return {
        type: "meter",
        elapsedMs: raw.elapsedMs,
        micRms: raw.micRms,
        sysRms: raw.sysRms,
        bytesWritten: raw.bytesWritten,
      };
    }

    case "paused": {
      if (!isFiniteNumber(raw.elapsedMs)) return null;
      return { type: "paused", elapsedMs: raw.elapsedMs };
    }

    case "resumed": {
      if (!isFiniteNumber(raw.elapsedMs)) return null;
      return { type: "resumed", elapsedMs: raw.elapsedMs };
    }

    case "space-changed":
      return { type: "space-changed" };

    case "audio-warning": {
      if (typeof raw.code !== "string" || typeof raw.message !== "string") return null;
      return { type: "audio-warning", code: raw.code, message: raw.message };
    }

    case "target-closed": {
      if (!isFiniteNumber(raw.windowId)) return null;
      return { type: "target-closed", windowId: raw.windowId };
    }

    case "permission-revoked": {
      if (typeof raw.message !== "string") return null;
      return { type: "permission-revoked", message: raw.message };
    }

    case "stopped": {
      if (
        typeof raw.sessionId !== "string" ||
        typeof raw.outputPath !== "string" ||
        typeof raw.posterPath !== "string" ||
        !isFiniteNumber(raw.durationMs) ||
        !isFiniteNumber(raw.width) ||
        !isFiniteNumber(raw.height) ||
        !isFiniteNumber(raw.fps) ||
        typeof raw.codec !== "string" ||
        !isFiniteNumber(raw.sizeBytes)
      ) {
        return null;
      }
      return {
        type: "stopped",
        sessionId: raw.sessionId,
        outputPath: raw.outputPath,
        posterPath: raw.posterPath,
        ...(typeof raw.telemetryPath === "string" && raw.telemetryPath.length > 0
          ? { telemetryPath: raw.telemetryPath }
          : {}),
        durationMs: raw.durationMs,
        width: raw.width,
        height: raw.height,
        fps: raw.fps,
        codec: raw.codec,
        sizeBytes: raw.sizeBytes,
        hasSystemAudio: raw.hasSystemAudio === true,
        hasMicAudio: raw.hasMicAudio === true,
        aborted: raw.aborted === true,
      };
    }

    case "keystroke": {
      if (
        !isFiniteNumber(raw.elapsedMs) ||
        typeof raw.label !== "string" ||
        raw.label.trim().length === 0
      ) {
        return null;
      }
      return {
        type: "keystroke",
        elapsedMs: raw.elapsedMs,
        label: raw.label.trim().slice(0, 24),
        isShortcut: raw.isShortcut === true,
      };
    }

    case "click": {
      if (!isFiniteNumber(raw.elapsedMs) || !isFiniteNumber(raw.x) || !isFiniteNumber(raw.y)) {
        return null;
      }
      return {
        type: "click",
        elapsedMs: Math.max(0, raw.elapsedMs),
        x: Math.min(1, Math.max(0, raw.x)),
        y: Math.min(1, Math.max(0, raw.y)),
        button: raw.button === "right" ? "right" : "left",
      };
    }

    case "error": {
      if (typeof raw.code !== "string" || typeof raw.message !== "string") return null;
      return { type: "error", code: raw.code, message: raw.message };
    }

    default:
      return null;
  }
}

export function parseTranscodeHelperEvent(
  raw: unknown,
  fallbackFormat: TranscodeHelperFormat,
): TranscodeHelperEvent | null {
  if (!isRecord(raw) || typeof raw.type !== "string") {
    return null;
  }

  switch (raw.type) {
    case "progress": {
      if (!isFiniteNumber(raw.progress)) return null;
      return {
        type: "progress",
        progress: Math.min(1, Math.max(0, raw.progress)),
        ...(typeof raw.stage === "string" ? { stage: raw.stage } : {}),
      };
    }

    case "done": {
      if (
        typeof raw.outputPath !== "string" ||
        !isFiniteNumber(raw.durationMs) ||
        !isFiniteNumber(raw.width) ||
        !isFiniteNumber(raw.height) ||
        !isFiniteNumber(raw.sizeBytes)
      ) {
        return null;
      }
      return {
        type: "done",
        outputPath: raw.outputPath,
        ...(raw.posterPath === null || typeof raw.posterPath === "string"
          ? { posterPath: raw.posterPath }
          : {}),
        durationMs: raw.durationMs,
        width: raw.width,
        height: raw.height,
        sizeBytes: raw.sizeBytes,
        format: parseTranscodeFormat(raw.format, fallbackFormat),
      };
    }

    case "error": {
      if (typeof raw.code !== "string" || typeof raw.message !== "string") return null;
      return { type: "error", code: raw.code, message: raw.message };
    }

    default:
      return null;
  }
}

const sigtermSentChildren = new WeakSet<ChildProcess>();
const closedChildren = new WeakSet<ChildProcess>();
const pendingEscalationTimers = new WeakMap<ChildProcess, ReturnType<typeof setTimeout>>();

function hasChildExited(child: ChildProcess): boolean {
  return (
    closedChildren.has(child) ||
    (typeof child.exitCode === "number" && Number.isFinite(child.exitCode)) ||
    typeof child.signalCode === "string"
  );
}

function isProcessMissingError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === "ESRCH"
  );
}

function clearPendingEscalationTimer(child: ChildProcess): void {
  const existing = pendingEscalationTimers.get(child);
  if (existing !== undefined) {
    clearTimeout(existing);
    pendingEscalationTimers.delete(child);
  }
}

function killChildWithEscalation(
  child: ChildProcess,
  options?: { readonly immediateSigkill?: boolean; readonly delayMs?: number },
): void {
  if (hasChildExited(child)) {
    clearPendingEscalationTimer(child);
    return;
  }
  const escalateImmediately = Boolean(options?.immediateSigkill) || sigtermSentChildren.has(child);
  if (escalateImmediately) {
    clearPendingEscalationTimer(child);
    try {
      child.kill("SIGKILL");
    } catch {
      // Keep child tracked in lingeringChildren until actual exit/close event fires
    }
    return;
  }
  sigtermSentChildren.add(child);
  try {
    child.kill("SIGTERM");
  } catch (error) {
    if (isProcessMissingError(error) || hasChildExited(child)) {
      return;
    }
    // Non-ESRCH error (e.g. EPERM): process may still be alive — still schedule SIGKILL escalation.
  }
  const delayMs = Math.max(20, options?.delayMs ?? FORCE_KILL_DELAY_MS);
  clearPendingEscalationTimer(child);
  const timer = setTimeout(() => {
    pendingEscalationTimers.delete(child);
    if (!hasChildExited(child)) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Keep child tracked until exit/close
      }
    }
  }, delayMs);
  timer.unref();
  pendingEscalationTimers.set(child, timer);
}

function formatChildError(error: unknown, fallback: string): string {
  if (isRecord(error)) {
    const stderr = typeof error.stderr === "string" ? error.stderr.trim() : "";
    if (stderr.length > 0) {
      return stderr;
    }
  }
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return fallback;
}

export class MacOsSckRecordingBackend implements RecordingBackend {
  private readonly explicitHelperPath: string | null;
  private readonly spawnProcess: typeof spawn;
  private readonly forceKillDelayMs: number;
  private readonly lingeringChildren = new Set<ChildProcess>();

  constructor(options: MacOsSckRecordingBackendOptions = {}) {
    this.explicitHelperPath = options.helperPath ?? null;
    this.spawnProcess = options.spawnProcess ?? spawn;
    this.forceKillDelayMs = Math.max(20, options.forceKillDelayMs ?? FORCE_KILL_DELAY_MS);
  }

  async reapLingeringProcesses(timeoutMs = 200): Promise<boolean> {
    const prune = (): void => {
      for (const child of Array.from(this.lingeringChildren)) {
        if (hasChildExited(child)) {
          clearPendingEscalationTimer(child);
          this.lingeringChildren.delete(child);
        }
      }
    };
    prune();
    if (this.lingeringChildren.size === 0) {
      return true;
    }
    for (const child of Array.from(this.lingeringChildren)) {
      killChildWithEscalation(child, { immediateSigkill: true });
    }
    prune();
    if (this.lingeringChildren.size === 0 || timeoutMs <= 0) {
      return this.lingeringChildren.size === 0;
    }
    await new Promise<void>((resolveWait) => {
      let done = false;
      const watched = Array.from(this.lingeringChildren);
      const cleanup = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        for (const child of watched) {
          child.removeListener("exit", onExitOrClose);
          child.removeListener("close", onExitOrClose);
        }
        resolveWait();
      };
      const onExitOrClose = (): void => {
        prune();
        if (this.lingeringChildren.size === 0) {
          cleanup();
        }
      };
      const timer = setTimeout(cleanup, timeoutMs);
      timer.unref();
      for (const child of watched) {
        child.once("exit", onExitOrClose);
        child.once("close", onExitOrClose);
      }
      onExitOrClose();
    });
    prune();
    return this.lingeringChildren.size === 0;
  }

  resolveBinaryPath(): string | null {
    return resolveSnapHelperPath({ explicitPath: this.explicitHelperPath });
  }

  private requireBinaryPath(): string {
    if (process.platform !== "darwin") {
      throw new Error("macOS ScreenCaptureKit recording helper is only available on macOS");
    }
    const binaryPath = this.resolveBinaryPath();
    if (!binaryPath) {
      const searched = listSnapHelperSearchPaths({ explicitPath: this.explicitHelperPath });
      throw new Error(
        `Precompiled snap-helper binary not found. Run \`bun run helper:build\` first. Searched: ${searched.join(", ")}`,
      );
    }
    return binaryPath;
  }

  isAvailable(): boolean {
    if (process.platform !== "darwin") {
      return false;
    }
    return this.resolveBinaryPath() !== null;
  }

  getUnavailableReason(): string {
    if (process.platform !== "darwin") {
      return "macOS ScreenCaptureKit 录屏组件仅支持 macOS";
    }
    return "原生录屏组件 snap-helper 不可用，请先执行 bun run helper:build";
  }

  private async runJsonCommand(args: readonly string[], timeoutMs: number): Promise<unknown> {
    const binaryPath = this.requireBinaryPath();
    try {
      const { stdout } = await execFileAsync(binaryPath, [...args], {
        timeout: timeoutMs,
        maxBuffer: MAX_HELPER_STDOUT_BYTES,
        encoding: "utf8",
      });
      const trimmed = stdout.trim();
      if (trimmed.length === 0) {
        throw new Error(`snap-helper ${args[0] ?? ""} returned empty stdout`);
      }
      return JSON.parse(trimmed) as unknown;
    } catch (error) {
      throw new Error(
        `snap-helper ${args[0] ?? ""} failed: ${formatChildError(error, "unknown error")}`,
        { cause: error },
      );
    }
  }

  async getPermissions(): Promise<NativeRecordingPermissions> {
    const raw = await this.runJsonCommand(["permissions"], QUICK_CMD_TIMEOUT_MS);
    if (!isRecord(raw)) {
      throw new Error("snap-helper permissions returned malformed payload");
    }
    return {
      screen: parsePermissionState(raw.screen),
      microphone: parsePermissionState(raw.microphone),
      ...(raw.inputMonitoring !== undefined
        ? { inputMonitoring: parsePermissionState(raw.inputMonitoring) }
        : {}),
      macOsVersion: typeof raw.macOsVersion === "string" ? raw.macOsVersion : "",
      supportsSystemAudio: raw.supportsSystemAudio === true,
      supportsNativeMicrophone: raw.supportsNativeMicrophone === true,
    };
  }

  async listAudioDevices(): Promise<AudioDevicesSnapshot> {
    const raw = await this.runJsonCommand(["devices"], QUICK_CMD_TIMEOUT_MS);
    if (!isRecord(raw)) {
      throw new Error("snap-helper devices returned malformed payload");
    }
    return {
      inputs: parseAudioDeviceList(raw.inputs),
      outputs: parseAudioDeviceList(raw.outputs),
      echoRisk: raw.echoRisk === true,
    };
  }

  async startRecording(
    config: RecordHelperConfig,
    options?: StartRecordingOptions,
  ): Promise<RecordingSessionHandle> {
    if (options?.signal?.aborted) {
      throw new Error("录屏已取消");
    }
    const binaryPath = this.requireBinaryPath();
    const configPath = join(tmpdir(), `snap-record-config-${randomUUID()}.json`);
    await writeFile(configPath, JSON.stringify(config), { encoding: "utf8", mode: 0o600 });
    if (options?.signal?.aborted) {
      await rm(configPath, { force: true }).catch(() => undefined);
      throw new Error("录屏已取消");
    }

    const spawnRecordingChild = () => {
      try {
        return this.spawnProcess(binaryPath, ["record", "--config-file", configPath], {
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch (error) {
        void rm(configPath, { force: true }).catch(() => undefined);
        throw error;
      }
    };
    const child = spawnRecordingChild();
    let spawned = typeof child.pid === "number" && child.pid > 0;
    let killRequested = false;
    child.once("spawn", () => {
      spawned = true;
    });
    child.once("exit", () => {
      closedChildren.add(child);
      clearPendingEscalationTimer(child);
      this.lingeringChildren.delete(child);
    });

    const listeners = new Set<(event: RecordHelperEvent) => void>();
    const bufferedEvents: RecordHelperEvent[] = [];
    const stderrChunks: string[] = [];
    let sawTerminalEvent = false;
    let exited = false;

    const emitEvent = (event: RecordHelperEvent): void => {
      if (event.type === "stopped" || event.type === "error") {
        sawTerminalEvent = true;
      }
      if (listeners.size === 0) {
        bufferedEvents.push(event);
        return;
      }
      for (const listener of listeners) {
        listener(event);
      }
    };

    child.stdin.on("error", () => {
      // Handled via command write error or process exit
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderrChunks.length < 32) {
        stderrChunks.push(chunk);
      }
    });

    const stdoutReader = createInterface({
      input: child.stdout,
      crlfDelay: Number.POSITIVE_INFINITY,
    });
    stdoutReader.on("line", (line) => {
      const trimmed = line.trim();
      if (trimmed.length === 0) return;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        const event = parseRecordHelperEvent(parsed);
        if (event) {
          emitEvent(event);
        } else {
          emitEvent({
            type: "error",
            code: "malformed-event",
            message: `Unrecognized snap-helper record event: ${trimmed.slice(0, 200)}`,
          });
        }
      } catch {
        emitEvent({
          type: "error",
          code: "invalid-json",
          message: `Invalid JSON from snap-helper record: ${trimmed.slice(0, 200)}`,
        });
      }
    });

    const exitPromise = new Promise<{
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }>((resolveExit) => {
      const finalizeExit = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (exited) return;
        exited = true;
        clearPendingEscalationTimer(child);
        this.lingeringChildren.delete(child);
        stdoutReader.close();
        void rm(configPath, { force: true }).catch(() => undefined);
        if (!sawTerminalEvent) {
          const detail = stderrChunks.join("").trim();
          emitEvent({
            type: "error",
            code: "helper-exited",
            message:
              detail ||
              `snap-helper record exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
          });
        }
        resolveExit({ code, signal });
      };

      child.on("error", (error) => {
        if (spawned || killRequested) {
          // Post-spawn / post-kill errors (e.g. kill() EPERM) do NOT mean the OS process exited:
          // keep waitForExit() pending and keep the child tracked in lingeringChildren until an
          // actual exit/close event fires.
          if (!exited && !hasChildExited(child)) {
            this.lingeringChildren.add(child);
          }
          emitEvent({
            type: "error",
            code: killRequested ? "kill_failed" : "helper-error",
            message: error.message,
          });
          return;
        }
        emitEvent({
          type: "error",
          code: "spawn-failed",
          message: error.message,
        });
        finalizeExit(null, null);
      });

      child.once("close", (code, signal) => {
        closedChildren.add(child);
        finalizeExit(code, signal);
      });
    });

    return {
      sessionId: config.sessionId,
      sendCommand(command: RecordHelperCommand): Promise<void> {
        return new Promise<void>((resolveWrite, rejectWrite) => {
          if (exited || child.stdin.destroyed || child.stdin.writableEnded) {
            rejectWrite(new Error(`Cannot send "${command.type}": snap-helper stdin is closed`));
            return;
          }
          const line = `${JSON.stringify(command)}\n`;
          child.stdin.write(line, "utf8", (error) => {
            if (error) {
              rejectWrite(error);
            } else {
              resolveWrite();
            }
          });
        });
      },
      onEvent(listener: (event: RecordHelperEvent) => void): () => void {
        listeners.add(listener);
        if (bufferedEvents.length > 0) {
          const queued = bufferedEvents.splice(0, bufferedEvents.length);
          for (const event of queued) {
            listener(event);
          }
        }
        return () => {
          listeners.delete(listener);
        };
      },
      waitForExit(): Promise<{
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
      }> {
        return exitPromise;
      },
      kill: (): void => {
        killRequested = true;
        if (!exited && !hasChildExited(child)) {
          this.lingeringChildren.add(child);
        }
        killChildWithEscalation(child, { delayMs: this.forceKillDelayMs });
        if (hasChildExited(child)) {
          this.lingeringChildren.delete(child);
        }
      },
    };
  }

  startTranscode(config: TranscodeHelperConfig, requestedJobId?: string): TranscodeJobHandle {
    const jobId = requestedJobId ?? randomUUID();
    const listeners = new Set<(event: TranscodeHelperEvent) => void>();
    const bufferedEvents: TranscodeHelperEvent[] = [];
    let child: ChildProcess | null = null;
    let cancelled = false;
    let settled = false;

    const emitEvent = (event: TranscodeHelperEvent): void => {
      if (listeners.size === 0) {
        bufferedEvents.push(event);
        return;
      }
      for (const listener of listeners) {
        listener(event);
      }
    };

    const done = new Promise<Extract<TranscodeHelperEvent, { readonly type: "done" }>>(
      (resolveDone, rejectDone) => {
        const settleResolve = (
          event: Extract<TranscodeHelperEvent, { readonly type: "done" }>,
        ): void => {
          if (settled) return;
          settled = true;
          resolveDone(event);
        };
        const settleReject = (error: Error): void => {
          if (settled) return;
          settled = true;
          rejectDone(error);
        };

        void (async () => {
          let binaryPath: string;
          try {
            binaryPath = this.requireBinaryPath();
          } catch (error) {
            const message = error instanceof Error ? error.message : "snap-helper unavailable";
            emitEvent({ type: "error", code: "helper-unavailable", message });
            settleReject(new Error(message));
            return;
          }

          if (cancelled) {
            settleReject(new Error("Transcode cancelled"));
            return;
          }

          const configPath = join(tmpdir(), `snap-transcode-config-${randomUUID()}.json`);
          try {
            await writeFile(configPath, JSON.stringify(config), { encoding: "utf8", mode: 0o600 });
          } catch (error) {
            const message =
              error instanceof Error ? error.message : "Failed to write transcode config";
            emitEvent({ type: "error", code: "config-write-failed", message });
            settleReject(new Error(message));
            return;
          }

          if (cancelled) {
            await rm(configPath, { force: true }).catch(() => undefined);
            settleReject(new Error("Transcode cancelled"));
            return;
          }

          let spawned: ReturnType<typeof spawn>;
          try {
            spawned = spawn(binaryPath, ["transcode", "--config-file", configPath], {
              stdio: ["ignore", "pipe", "pipe"],
            });
          } catch (error) {
            await rm(configPath, { force: true }).catch(() => undefined);
            const message = error instanceof Error ? error.message : "Failed to spawn snap-helper";
            emitEvent({ type: "error", code: "spawn-failed", message });
            settleReject(error instanceof Error ? error : new Error(message));
            return;
          }
          child = spawned;

          const stderrChunks: string[] = [];
          spawned.stderr?.setEncoding("utf8");
          spawned.stderr?.on("data", (chunk: string) => {
            if (stderrChunks.length < 32) {
              stderrChunks.push(chunk);
            }
          });

          if (!spawned.stdout) {
            killChildWithEscalation(spawned);
            await rm(configPath, { force: true }).catch(() => undefined);
            const message = "snap-helper transcode stdout pipe unavailable";
            emitEvent({ type: "error", code: "spawn-failed", message });
            settleReject(new Error(message));
            return;
          }
          const stdoutReader = createInterface({
            input: spawned.stdout,
            crlfDelay: Number.POSITIVE_INFINITY,
          });
          stdoutReader.on("line", (line) => {
            if (cancelled || settled) return;
            const trimmed = line.trim();
            if (trimmed.length === 0) return;
            try {
              const parsed: unknown = JSON.parse(trimmed);
              const event = parseTranscodeHelperEvent(parsed, config.format);
              if (!event) {
                return;
              }
              emitEvent(event);
              if (event.type === "done") {
                settleResolve(event);
              } else if (event.type === "error") {
                killChildWithEscalation(spawned);
                settleReject(new Error(`${event.code}: ${event.message}`));
              }
            } catch {
              const errEvent: TranscodeHelperEvent = {
                type: "error",
                code: "invalid-json",
                message: `Invalid JSON from snap-helper transcode: ${trimmed.slice(0, 200)}`,
              };
              emitEvent(errEvent);
              killChildWithEscalation(spawned);
              settleReject(new Error(errEvent.message));
            }
          });

          spawned.once("error", (error) => {
            stdoutReader.close();
            void rm(configPath, { force: true }).catch(() => undefined);
            if (!cancelled) {
              emitEvent({ type: "error", code: "spawn-failed", message: error.message });
            }
            settleReject(error);
          });

          spawned.once("close", (code, signal) => {
            stdoutReader.close();
            void rm(configPath, { force: true }).catch(() => undefined);
            if (settled) return;
            if (cancelled) {
              settleReject(new Error("Transcode cancelled"));
              return;
            }
            const detail = stderrChunks.join("").trim();
            const message =
              detail ||
              `snap-helper transcode exited without done event (code=${String(code)}, signal=${String(signal)})`;
            emitEvent({ type: "error", code: "transcode-failed", message });
            settleReject(new Error(message));
          });
        })();
      },
    );

    return {
      jobId,
      onEvent(listener: (event: TranscodeHelperEvent) => void): () => void {
        listeners.add(listener);
        if (bufferedEvents.length > 0) {
          const queued = bufferedEvents.splice(0, bufferedEvents.length);
          for (const event of queued) {
            listener(event);
          }
        }
        return () => {
          listeners.delete(listener);
        };
      },
      cancel(): void {
        if (cancelled || settled) return;
        cancelled = true;
        emitEvent({ type: "error", code: "cancelled", message: "导出已取消" });
        if (child) {
          killChildWithEscalation(child);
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
    const raw = await this.runJsonCommand(
      ["recover", damagedPath, outputPath, posterPath],
      RECOVER_TIMEOUT_MS,
    );
    if (!isRecord(raw)) {
      throw new Error("snap-helper recover returned malformed payload");
    }
    return {
      ok: raw.ok === true,
      recovered: raw.recovered === true,
      ...(isFiniteNumber(raw.durationMs) ? { durationMs: raw.durationMs } : {}),
      ...(isFiniteNumber(raw.width) ? { width: raw.width } : {}),
      ...(isFiniteNumber(raw.height) ? { height: raw.height } : {}),
      ...(isFiniteNumber(raw.sizeBytes) ? { sizeBytes: raw.sizeBytes } : {}),
      ...(typeof raw.reason === "string" ? { reason: raw.reason } : {}),
    };
  }

  async extractFrame(
    videoPath: string,
    timeMs: number,
    outputPngPath: string,
  ): Promise<ExtractFrameHelperResult> {
    const safeTimeMs = Math.max(0, Math.round(isFiniteNumber(timeMs) ? timeMs : 0));
    const raw = await this.runJsonCommand(
      ["extract-frame", videoPath, String(safeTimeMs), outputPngPath],
      EXTRACT_FRAME_TIMEOUT_MS,
    );
    if (!isRecord(raw)) {
      throw new Error("snap-helper extract-frame returned malformed payload");
    }
    return {
      ok: raw.ok === true,
      outputPath: typeof raw.outputPath === "string" ? raw.outputPath : outputPngPath,
      width: isFiniteNumber(raw.width) ? raw.width : 0,
      height: isFiniteNumber(raw.height) ? raw.height : 0,
      ...(isFiniteNumber(raw.actualTimeMs) && raw.actualTimeMs >= 0
        ? { actualTimeMs: Math.round(raw.actualTimeMs) }
        : {}),
      ...(isFiniteNumber(raw.actualFrameDurationMs) && raw.actualFrameDurationMs > 0
        ? { actualFrameDurationMs: Math.round(raw.actualFrameDurationMs) }
        : {}),
      ...(typeof raw.error === "string" ? { error: raw.error } : {}),
    };
  }

  async copyFileToClipboard(filePath: string): Promise<ClipboardFileHelperResult> {
    const raw = await this.runJsonCommand(["clipboard-file", filePath], QUICK_CMD_TIMEOUT_MS);
    if (!isRecord(raw)) {
      throw new Error("snap-helper clipboard-file returned malformed payload");
    }
    return {
      ok: raw.ok === true,
      ...(typeof raw.error === "string" ? { error: raw.error } : {}),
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
    const { frameCount, peakCount, thumbWidth } = normalizeTimelinePreviewOptions(options);
    const raw = await this.runJsonCommand(
      [
        "timeline-preview",
        videoPath,
        "--frames",
        String(frameCount),
        "--peaks",
        String(peakCount),
        "--thumb-width",
        String(thumbWidth),
      ],
      TIMELINE_PREVIEW_TIMEOUT_MS,
    );
    return parseTimelinePreviewPayload(raw);
  }

  async listWindows(excludePid?: number): Promise<readonly WindowSnapTarget[]> {
    const args =
      excludePid !== undefined
        ? ["windows", "--exclude-pid", String(Math.round(excludePid))]
        : ["windows"];
    const raw = await this.runJsonCommand(args, WINDOWS_TIMEOUT_MS);
    if (!Array.isArray(raw)) {
      return [];
    }
    const targets: WindowSnapTarget[] = [];
    for (const item of raw) {
      if (!isRecord(item) || !isRecord(item.bounds)) continue;
      if (
        !isFiniteNumber(item.windowId) ||
        !isFiniteNumber(item.bounds.x) ||
        !isFiniteNumber(item.bounds.y) ||
        !isFiniteNumber(item.bounds.width) ||
        !isFiniteNumber(item.bounds.height)
      ) {
        continue;
      }
      targets.push({
        windowId: Math.round(item.windowId),
        appName: typeof item.appName === "string" ? item.appName : "",
        title: typeof item.title === "string" ? item.title : "",
        bounds: {
          x: Math.round(item.bounds.x),
          y: Math.round(item.bounds.y),
          width: Math.round(item.bounds.width),
          height: Math.round(item.bounds.height),
        },
      });
    }
    return targets;
  }

  async recognizeOcr(imagePath: string): Promise<OcrResult> {
    const raw = await this.runJsonCommand(["ocr", imagePath], OCR_TIMEOUT_MS);
    if (!isRecord(raw) || !Array.isArray(raw.lines)) {
      return {
        ok: false,
        engine: "macos-vision",
        fullText: "",
        lines: [],
        error: "snap-helper ocr returned malformed payload",
      };
    }
    const lines: OcrTextLine[] = [];
    for (const entry of raw.lines) {
      if (!isRecord(entry) || !isRecord(entry.box)) continue;
      if (typeof entry.text !== "string") continue;
      if (
        !isFiniteNumber(entry.box.x) ||
        !isFiniteNumber(entry.box.y) ||
        !isFiniteNumber(entry.box.width) ||
        !isFiniteNumber(entry.box.height)
      ) {
        continue;
      }
      lines.push({
        text: entry.text,
        box: {
          x: entry.box.x,
          y: entry.box.y,
          width: entry.box.width,
          height: entry.box.height,
        },
        confidence: isFiniteNumber(entry.confidence) ? entry.confidence : 0,
      });
    }
    return {
      ok: true,
      engine: "macos-vision",
      fullText: lines.map((line) => line.text).join("\n"),
      lines,
    };
  }
}
