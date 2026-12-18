import type { ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { renameSync, statSync, writeFileSync } from "node:fs";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  RECORDING_LIMITS,
  serializeVideoTelemetryJsonl,
  type VideoTelemetryClick,
  type VideoTelemetryCursorSample,
  type VideoTelemetryKeystroke,
  type VideoTelemetryMark,
} from "@snap/core";
import type { AudioDevicesSnapshot } from "../../../shared/ipc";
import type {
  RecordHelperCommand,
  RecordHelperConfig,
  RecordHelperEvent,
  RecordHelperTarget,
  RecordingSessionHandle,
  StartRecordingOptions,
} from "../backend";
import {
  TELEMETRY_POLL_INTERVAL_MS,
  buildWindowsRecordArgs,
  computeDecodeTimeoutMs,
  escapeConcatPath,
  findLoopbackAudioDevice,
  isDurationSignificantlyShort,
  isLoopbackAudioDevice,
  parseFfmpegProgressBlock,
  type ProbedMediaInfo,
  type ResolvedWindowsCaptureGeometry,
} from "./args";
import {
  startWindowsInputMonitor,
  type WindowsInputMonitorHandle,
  type WindowsKeystrokeMonitorSpawner,
} from "./keystroke-monitor";
import {
  WINDOWS_RECORDING_PARTS_ABNORMAL_FILE,
  WINDOWS_RECORDING_PARTS_DIR,
  WINDOWS_RECORDING_PARTS_META_FILE,
  type WindowsPartsMeta,
} from "./parts";

const CHILD_KILL_FAILED_CODE = "SNAP_CHILD_KILL_FAILED";

export function createChildKillFailedError(message: string): Error & { readonly code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = CHILD_KILL_FAILED_CODE;
  return err;
}

export interface WindowsRecordingSessionRuntime {
  readonly startupTimeoutMs: number;
  readonly gracefulStopTimeoutMs: number;
  readonly lingeringChildren: Set<ChildProcess>;
  readonly closedChildren: WeakSet<ChildProcess>;
  readonly stdioClosedChildren: WeakSet<ChildProcess>;
  readonly spawnProcess: typeof spawn;
  readonly execCommand: (
    binary: string,
    args: readonly string[],
    timeoutMs: number,
  ) => Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }>;
  readonly writeMetaFile: (filePath: string, data: string) => Promise<void>;
  readonly getCursorScreenPoint?: () => { readonly x: number; readonly y: number };
  readonly spawnKeystrokeMonitor?: WindowsKeystrokeMonitorSpawner;
  requireFfmpegPath(): string;
  requireFfprobePath(): string;
  resolveTargetGeometry(target: RecordHelperTarget): Promise<ResolvedWindowsCaptureGeometry>;
  listAudioDevices(): Promise<AudioDevicesSnapshot>;
  probeMedia(
    mediaPath: string,
    options?: { readonly allowZeroDuration?: boolean; readonly countPackets?: boolean },
  ): Promise<ProbedMediaInfo>;
  verifyMediaDecode(
    ffmpegPath: string,
    mediaPath: string,
    expectedDurationMs?: number,
    sizeBytes?: number,
  ): Promise<void>;
  extractPoster(ffmpegPath: string, mediaPath: string, posterPath: string): Promise<void>;
  hasChildExited(child: ChildProcess): boolean;
  sendKillSignalToChild(child: ChildProcess, sessionSet?: Set<ChildProcess>): boolean;
  waitForChildProcessExit(
    child: ChildProcess,
    timeoutMs: number,
    sessionSet?: Set<ChildProcess>,
  ): Promise<boolean>;
  ensureChildrenExited(
    children: Set<ChildProcess>,
    timeoutMs: number,
    sessionSet?: Set<ChildProcess>,
  ): Promise<boolean>;
  reapLingeringProcesses(timeoutMs?: number): Promise<boolean>;
}

export async function startWindowsRecordingSession(
  runtime: WindowsRecordingSessionRuntime,
  config: RecordHelperConfig,
  options?: StartRecordingOptions,
): Promise<RecordingSessionHandle> {
  if (config.target.kind === "window") {
    throw new Error("Windows 暂不支持防遮挡单窗口录屏，请选择区域或全屏录屏");
  }
  const escalationWaitMs = Math.min(500, runtime.gracefulStopTimeoutMs);
  if (!(await runtime.reapLingeringProcesses(Math.min(200, escalationWaitMs)))) {
    throw createChildKillFailedError("上一次录屏子进程尚未退出，无法启动新录制");
  }
  const abortSignal = options?.signal;
  const throwIfAborted = (): void => {
    if (abortSignal?.aborted) {
      throw new Error("录屏已取消");
    }
  };
  throwIfAborted();

  const ffmpegPath = runtime.requireFfmpegPath();
  runtime.requireFfprobePath();
  const resolveGeometry = (target: RecordHelperTarget): Promise<ResolvedWindowsCaptureGeometry> =>
    runtime.resolveTargetGeometry(target);
  let activeGeometry = await resolveGeometry(config.target);
  throwIfAborted();

  const devicesSnapshot =
    config.captureMicrophone || config.captureSystemAudio
      ? await runtime.listAudioDevices().catch((): AudioDevicesSnapshot => ({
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
  const hasChildExited = (child: ChildProcess): boolean => runtime.hasChildExited(child);
  const sendKillSignal = (child: ChildProcess): boolean =>
    runtime.sendKillSignalToChild(child, unterminatedChildren);
  const ensureUnterminatedExited = (waitMs = escalationWaitMs): Promise<boolean> =>
    runtime.ensureChildrenExited(unterminatedChildren, waitMs, unterminatedChildren);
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
    readonly getPendingSegmentMs?: () => number;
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
    const activeSegmentMs = override?.getPendingSegmentMs
      ? override.getPendingSegmentMs()
      : currentSegmentMs;
    return {
      expectedSegmentCount: confirmedParts.length,
      expectedDurationMs: Math.max(expectedDurationMs, segmentBaseMs + activeSegmentMs),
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
    readonly getPendingSegmentMs?: () => number;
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
          await runtime.writeMetaFile(abnormalTmp, payload);
          await rename(abnormalTmp, partsAbnormalPath);
        } catch {
          abnormalOk = false;
          await rm(abnormalTmp, { force: true }).catch(() => undefined);
        }
      }
      let metaOk = true;
      const tmpPath = `${partsMetaPath}.${randomUUID()}.tmp`;
      try {
        await runtime.writeMetaFile(tmpPath, payload);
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
  const clicks: VideoTelemetryClick[] = [];
  const marks: VideoTelemetryMark[] = [];
  const keystrokes: VideoTelemetryKeystroke[] = [];
  let telemetryTimer: ReturnType<typeof setInterval> | null = null;
  let inputMonitor: WindowsInputMonitorHandle | null = null;

  const readNormalizedCursor = (): { x: number; y: number; inside: boolean } => {
    const pt = runtime.getCursorScreenPoint?.();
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
    if (telemetryTimer || !config.telemetryPath || !runtime.getCursorScreenPoint) {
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

  const startInputMonitor = (): void => {
    if (inputMonitor || finished || !runtime.spawnKeystrokeMonitor) {
      return;
    }
    const captureKeys = Boolean(config.captureKeystrokes);
    const captureClicks = Boolean(config.telemetryPath);
    if (!captureKeys && !captureClicks) {
      return;
    }
    try {
      const handle = startWindowsInputMonitor(
        runtime.spawnKeystrokeMonitor,
        { captureKeys, captureClicks },
        (event) => {
          if (paused || finished) return;
          const elapsedMs = segmentBaseMs + currentSegmentMs;
          if (event.type === "key") {
            if (!captureKeys) return;
            keystrokes.push({
              tMs: elapsedMs,
              label: event.key,
              isShortcut: event.isShortcut,
            });
            emit({
              type: "keystroke",
              elapsedMs,
              label: event.key,
              isShortcut: event.isShortcut,
            });
            return;
          }
          if (!captureClicks) return;
          const rect = activeGeometry.physicalRect;
          if (rect.width <= 0 || rect.height <= 0) return;
          const nx = (event.x - rect.x) / rect.width;
          const ny = (event.y - rect.y) / rect.height;
          if (nx < 0 || nx > 1 || ny < 0 || ny > 1) return;
          const normX = Number(nx.toFixed(4));
          const normY = Number(ny.toFixed(4));
          clicks.push({
            tMs: elapsedMs,
            x: normX,
            y: normY,
            button: event.button,
          });
          emit({
            type: "click",
            elapsedMs,
            x: normX,
            y: normY,
            button: event.button,
          });
        },
      );
      inputMonitor = handle;
      handle.child.once("exit", () => {
        runtime.closedChildren.add(handle.child);
        unterminatedChildren.delete(handle.child);
        runtime.lingeringChildren.delete(handle.child);
        if (inputMonitor === handle) {
          inputMonitor = null;
        }
      });
      handle.child.once("close", () => {
        runtime.closedChildren.add(handle.child);
        runtime.stdioClosedChildren.add(handle.child);
        unterminatedChildren.delete(handle.child);
        runtime.lingeringChildren.delete(handle.child);
        if (inputMonitor === handle) {
          inputMonitor = null;
        }
      });
      handle.child.once("error", () => {
        runtime.closedChildren.add(handle.child);
        unterminatedChildren.delete(handle.child);
        runtime.lingeringChildren.delete(handle.child);
        if (inputMonitor === handle) {
          inputMonitor = null;
        }
      });
    } catch {
      // Input monitor is best-effort; never fail screen recording if low-level hook fails to start.
    }
  };

  const stopInputMonitorImmediate = (): void => {
    const handle = inputMonitor;
    if (!handle) return;
    inputMonitor = null;
    handle.stop();
    if (!hasChildExited(handle.child)) {
      sendKillSignal(handle.child);
    }
  };

  const stopInputMonitorGracefully = async (): Promise<void> => {
    const handle = inputMonitor;
    if (!handle) return;
    if (!hasChildExited(handle.child)) {
      unterminatedChildren.add(handle.child);
      runtime.lingeringChildren.add(handle.child);
    }
    inputMonitor = null;
    handle.stop();
    if (hasChildExited(handle.child)) {
      unterminatedChildren.delete(handle.child);
      runtime.lingeringChildren.delete(handle.child);
      return;
    }
    const exited = await runtime.waitForChildProcessExit(
      handle.child,
      Math.min(150, escalationWaitMs),
      unterminatedChildren,
    );
    if (!exited && !hasChildExited(handle.child)) {
      sendKillSignal(handle.child);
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
    const candidatePartPath = join(partsDir, `part-${String(nextPartIndex).padStart(3, "0")}.mp4`);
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
        child = runtime.spawnProcess(ffmpegPath, [...args], {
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
      let segmentConfirmed = false;
      let pendingSegmentMs = 0;
      let pendingSegmentBytesApprox: number | undefined;
      activeChildEntry = childEntry;
      currentSegmentMs = 0;
      child.once("exit", () => {
        runtime.closedChildren.add(child);
        unterminatedChildren.delete(child);
        runtime.lingeringChildren.delete(child);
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
        if (runtime.hasChildExited(child)) {
          void finishStartupAbort(true);
          return;
        }
        if (!sent) {
          void finishStartupAbort(false);
          return;
        }
        void runtime
          .waitForChildProcessExit(child, Math.min(200, escalationWaitMs), unterminatedChildren)
          .then((exited) => finishStartupAbort(exited));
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
          runtime.hasChildExited(child) ||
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
          !runtime.hasChildExited(child) &&
          !finished;
        void persistPartsMeta({
          pendingConfirmedPart: partFileName,
          getPendingSegmentMs: () => pendingSegmentMs,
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
            runtime.hasChildExited(child) ||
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
            const exited = await runtime.waitForChildProcessExit(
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
          segmentConfirmed = true;
          currentSegmentMs = pendingSegmentMs;
          expectedDurationMs = Math.max(expectedDurationMs, segmentBaseMs + currentSegmentMs);
          if (pendingSegmentBytesApprox !== undefined) {
            totalBytesApprox = pendingSegmentBytesApprox;
          }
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
            startInputMonitor();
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
          if (segmentConfirmed) {
            currentSegmentMs = parsed.outTimeMs;
            expectedDurationMs = Math.max(expectedDurationMs, segmentBaseMs + currentSegmentMs);
          } else {
            pendingSegmentMs = parsed.outTimeMs;
          }
        }
        if (parsed.totalSizeBytes !== undefined) {
          if (segmentConfirmed) {
            totalBytesApprox = parsed.totalSizeBytes;
          } else {
            pendingSegmentBytesApprox = parsed.totalSizeBytes;
          }
        }
        const hasRealCaptureProgress =
          (parsed.frame !== undefined && parsed.frame > 0) ||
          (parsed.outTimeMs !== undefined && parsed.outTimeMs > 0);
        if (hasRealCaptureProgress && !childEntry.stoppedByUs) {
          confirmSegmentStarted();
        }
        if (
          segmentConfirmed &&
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
          if (segmentConfirmed) {
            currentSegmentMs = parsed.outTimeMs;
            expectedDurationMs = Math.max(expectedDurationMs, segmentBaseMs + currentSegmentMs);
          } else {
            pendingSegmentMs = parsed.outTimeMs;
          }
        }
        if (parsed.totalSizeBytes !== undefined) {
          if (segmentConfirmed) {
            totalBytesApprox = parsed.totalSizeBytes;
          } else {
            pendingSegmentBytesApprox = parsed.totalSizeBytes;
          }
        }
      };
      child.stdout?.once("end", flushTrailingProgress);
      child.stdout?.once("close", flushTrailingProgress);

      const handleUnsettledSegmentFailure = (
        baseError: Error,
        nonEmptyDetail: string,
        statFailDetail: string,
      ): void => {
        spawnSettled = true;
        let preservedMedia = false;
        try {
          const st = statSync(partPath);
          if (st.isFile() && st.size > 0) {
            if (isResumeSegment) {
              // Isolate unconfirmed failed-resume output without poisoning subsequent resumes
              // or final stop of already-confirmed earlier segments.
              preservePartOnLateClose = true;
              isolateUnconfirmedResumePartSync();
            } else {
              preservedMedia = true;
              preservePartOnLateClose = true;
              hadSegmentStopError = true;
              segmentStopErrorDetail = nonEmptyDetail;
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
              preservePartOnLateClose = true;
              isolateUnconfirmedResumePartSync();
            } else {
              preservedMedia = true;
              preservePartOnLateClose = true;
              hadSegmentStopError = true;
              segmentStopErrorDetail = statFailDetail;
              persistPartsMetaSync(true, segmentStopErrorDetail);
            }
          }
        }
        const rejection = preservedMedia
          ? Object.assign(
              Object.isExtensible(baseError) ? baseError : new Error(baseError.message),
              { preserveStaging: true as const },
            )
          : baseError;
        if (confirmingSegment) {
          // Drain and overwrite any in-flight `pendingConfirmedPart` metadata write on the
          // ordered queue BEFORE rejecting so callers never observe a confirmed unready part.
          void persistPartsMeta().finally(() => {
            rejectSpawn(rejection);
          });
          return;
        }
        rejectSpawn(rejection);
      };

      child.once("error", (err) => {
        clearStartupTimer();
        cleanupStartupAbortListener();
        const isCurrentActive = activeChildEntry === childEntry && !childEntry.stoppedByUs;
        if (activeChildEntry === childEntry) {
          activeChildEntry = null;
        }
        if (!spawnSettled) {
          handleUnsettledSegmentFailure(
            err,
            "ffmpeg 启动错误但已写入非空分段，已保留供恢复",
            "ffmpeg 启动错误且无法探测分段状态，已保留供恢复",
          );
          return;
        }
        if (isCurrentActive && !stoppingSegment && !finished && !paused) {
          finished = true;
          hadSegmentStopError = true;
          segmentStopErrorDetail = err.message;
          stopTelemetryPolling();
          stopInputMonitorImmediate();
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
          if (runtime.hasChildExited(child)) {
            finishStartupTimeout(true);
            return;
          }
          if (!sent) {
            finishStartupTimeout(false);
            return;
          }
          void runtime
            .waitForChildProcessExit(child, Math.min(200, escalationWaitMs), unterminatedChildren)
            .then(finishStartupTimeout);
        }, runtime.startupTimeoutMs);
      });

      child.once("close", (code) => {
        runtime.closedChildren.add(child);
        runtime.stdioClosedChildren.add(child);
        unterminatedChildren.delete(child);
        runtime.lingeringChildren.delete(child);
        clearStartupTimer();
        cleanupStartupAbortListener();
        const isCurrentActive = activeChildEntry === childEntry && !childEntry.stoppedByUs;
        if (activeChildEntry === childEntry) {
          activeChildEntry = null;
        }
        if (!spawnSettled) {
          handleUnsettledSegmentFailure(
            new Error(stderrTail.trim() || `ffmpeg 启动失败 (code=${code ?? -1})`),
            "ffmpeg 启动异常退出但已写入非空分段，已保留供恢复",
            "ffmpeg 启动异常退出且无法探测分段状态，已保留供恢复",
          );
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
          stopInputMonitorImmediate();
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
        if (!runtime.stdioClosedChildren.has(child)) {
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
              if (entry.stdoutEnded || runtime.stdioClosedChildren.has(child)) {
                finish(code, signal, forcedKillSent, false, false);
                return;
              }
              if (exitDrainTimer !== null) return;
              const drainWaitMs = Math.min(1_000, Math.max(250, runtime.gracefulStopTimeoutMs));
              exitDrainTimer = setTimeout(() => {
                exitDrainTimer = null;
                const drainTimedOut = !entry.stdoutEnded && !runtime.stdioClosedChildren.has(child);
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

            if (runtime.hasChildExited(child)) {
              onExit(child.exitCode, child.signalCode);
              return;
            }

            const escalationDelayMs = Math.min(500, runtime.gracefulStopTimeoutMs);
            killTimer = setTimeout(() => {
              killTimer = null;
              forcedKillSent = true;
              sendKillSignal(child);
              escalationTimer = setTimeout(() => {
                if (!runtime.hasChildExited(child)) {
                  sendKillSignal(child);
                  if (!runtime.hasChildExited(child)) {
                    // Even if kill() returned true, child has not actually exited (no exit/close,
                    // exitCode===null && signalCode===null); fail closed and keep tracking it.
                    finish(null, null, false, true, false);
                    return;
                  }
                }
                finish(null, "SIGKILL", true, false, false);
              }, escalationDelayMs);
            }, runtime.gracefulStopTimeoutMs);

            const sendFallbackInterrupt = (): void => {
              if (runtime.stdioClosedChildren.has(child)) {
                finish(child.exitCode, child.signalCode, forcedKillSent, false, false);
                return;
              }
              if (runtime.hasChildExited(child)) {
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
              if (!sent && !runtime.hasChildExited(child)) {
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
        } else if ((child.exitCode !== null && child.exitCode !== 0) || child.signalCode !== null) {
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
    if (abortSignal?.aborted && (await ensureUnterminatedExited(Math.min(200, escalationWaitMs)))) {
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
      await stopInputMonitorGracefully();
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
          stopErrorDetail: segmentStopErrorDetail || "录屏分段未正常封尾，已保留全部原始分段供恢复",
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
          const partInfo = await runtime.probeMedia(p, { countPackets: true });
          await runtime.verifyMediaDecode(ffmpegPath, p, partInfo.durationMs, partInfo.sizeBytes);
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
          muxRes = await runtime.execCommand(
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
          const listContent = verifiedParts.map((p) => `file '${escapeConcatPath(p)}'`).join("\n");
          await writeFile(concatListPath, listContent, "utf8");
          muxRes = await runtime.execCommand(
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

        const probed = await runtime.probeMedia(tempFinalPath, { countPackets: true });
        await runtime.verifyMediaDecode(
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
          const detail = "录屏分段拼接后画面帧数或时长异常缺失，已中止清理并保留全部原始分段供恢复";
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
        await runtime.extractPoster(ffmpegPath, config.outputPath, config.posterPath);

        let wroteTelemetry = false;
        if (
          config.telemetryPath &&
          (cursorSamples.length > 0 ||
            clicks.length > 0 ||
            marks.length > 0 ||
            keystrokes.length > 0)
        ) {
          const jsonl = serializeVideoTelemetryJsonl({
            version: 1,
            cursorSamples,
            clicks,
            marks,
            ...(keystrokes.length > 0 ? { keystrokes } : {}),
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
        const detail = error instanceof Error ? error.message : "录屏封装校验失败，已保留原始分段";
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
            stopTelemetryPolling();
            stopInputMonitorImmediate();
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
            stopTelemetryPolling();
            stopInputMonitorImmediate();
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
        stopInputMonitorImmediate();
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
            persistPartsMetaSync(true, allExited ? "录屏进程被强制终止" : "无法强制终止录屏子进程");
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
