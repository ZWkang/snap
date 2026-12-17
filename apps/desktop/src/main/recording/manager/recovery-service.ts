import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  EMPTY_VIDEO_TELEMETRY,
  parseVideoTelemetryJsonl,
  serializeVideoTelemetryJsonl,
  synthesizeInitialVideoDocument,
  truncateVideoTelemetry,
  type VideoProjectSource,
  type VideoTelemetryData,
} from "@snap/core";
import type { CaptureItemSummary, RecoverableRecordingInfo } from "../../../shared/ipc";
import type { CaptureLibraryStore } from "../../storage";
import type { RecordingBackend, RecordingSessionHandle } from "../backend";
import type { RecordingPreferencesStore } from "../preferences";
import { hasCaseInsensitiveId, isRecordingHandleExited } from "./helpers";
import type { LingeringRecordingEntry, RecordingHost } from "./types";

export interface RecordingRecoveryServiceContext {
  readonly backend: RecordingBackend;
  readonly libraryStore: CaptureLibraryStore;
  readonly preferencesStore: RecordingPreferencesStore;
  readonly host: RecordingHost;
  readonly activeStagingIds: Set<string>;
  readonly quarantinedStagingIds: Set<string>;
  readonly lingeringSessions: Set<LingeringRecordingEntry>;
  readonly pendingStagingCleanups: Map<
    string,
    Promise<"deleted" | "missing" | "persisted" | "failed">
  >;
  readonly failedStagingCleanups: Set<string>;
  getActiveSessionStagingId(): string | null;
  getBackendUnavailableMessage(fallback?: string): string;
  raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null>;
}

export class RecordingRecoveryService {
  constructor(private readonly ctx: RecordingRecoveryServiceContext) {}

  async listRecoverableRecordings(): Promise<readonly RecoverableRecordingInfo[]> {
    const noLingering = await this.reapLingeringSessions();
    if (!noLingering) {
      return [];
    }
    const excluded = new Set<string>([
      ...this.ctx.activeStagingIds,
      ...this.ctx.quarantinedStagingIds,
    ]);
    return this.ctx.libraryStore.listRecoverableStagingDirs(excluded);
  }

  async recoverRecording(recoverableId: string): Promise<{
    ok: boolean;
    item?: CaptureItemSummary;
    partial?: boolean;
    quarantinedPath?: string;
    error?: string;
  }> {
    if (hasCaseInsensitiveId(this.ctx.activeStagingIds, recoverableId)) {
      return { ok: false, error: "该录屏会话仍在运行或处理中" };
    }
    if (hasCaseInsensitiveId(this.ctx.quarantinedStagingIds, recoverableId)) {
      return { ok: false, error: "该受损录屏已完成部分恢复，原始素材已隔离保留" };
    }
    if (!this.ctx.backend.isAvailable()) {
      return { ok: false, error: this.ctx.getBackendUnavailableMessage("录屏恢复组件不可用") };
    }

    const stagingDir = this.ctx.libraryStore.getStagingDir(recoverableId);
    if (!stagingDir) {
      return { ok: false, error: "无效的待恢复会话 ID" };
    }

    // Claim the staging directory synchronously BEFORE any async check so a concurrent
    // discardRecoverableRecording() / recoverRecording() can never interleave.
    this.ctx.activeStagingIds.add(recoverableId);
    try {
      const noLingering = await this.reapLingeringSessions();
      if (!noLingering) {
        return { ok: false, error: "上一次录屏子进程尚未退出，暂无法恢复暂存录屏" };
      }
      if (this.ctx.libraryStore.isStagingQuarantined(recoverableId)) {
        this.ctx.quarantinedStagingIds.add(recoverableId);
        return { ok: false, error: "该受损录屏已完成部分恢复，原始素材已隔离保留" };
      }

      const validatedSource =
        await this.ctx.libraryStore.resolveRecoverableStagingSource(recoverableId);
      if (!validatedSource) {
        return { ok: false, error: "录屏片段无效或已损坏，无法恢复" };
      }

      const recoveredMp4Path = join(validatedSource.stagingDir, "recovered.mp4");
      const recoveredPosterPath = join(validatedSource.stagingDir, "recovered-poster.jpg");
      const res = await this.ctx.backend.recoverRecording(
        validatedSource.sourcePath,
        recoveredMp4Path,
        recoveredPosterPath,
      );
      if (!res.ok || !res.recovered) {
        return { ok: false, error: res.reason ?? "录屏片段已损坏，无法恢复" };
      }

      let recoveredTelemetryPath: string | null = null;
      let recoveredTelemetry: VideoTelemetryData = EMPTY_VIDEO_TELEMETRY;
      if (validatedSource.telemetryPath) {
        try {
          const rawTelemetry = await readFile(validatedSource.telemetryPath, "utf8");
          recoveredTelemetry = truncateVideoTelemetry(
            parseVideoTelemetryJsonl(rawTelemetry, res.durationMs ?? 0),
            res.durationMs ?? 0,
          );
          const truncatedPath = join(validatedSource.stagingDir, "recovered-telemetry.jsonl");
          await writeFile(truncatedPath, serializeVideoTelemetryJsonl(recoveredTelemetry), "utf8");
          recoveredTelemetryPath = truncatedPath;
        } catch {
          recoveredTelemetryPath = null;
        }
      }

      const hidesCursorInRaw = this.ctx.backend.getCapabilities?.().hidesCursorInRaw ?? true;
      const recoveredHasAudio = res.hasAudio === true;
      const recoveredFps = res.fps && res.fps > 0 ? res.fps : 30;
      const recoveredCodec = res.codec || "h264";
      const recoveredSource: VideoProjectSource = {
        durationMs: res.durationMs ?? 0,
        width: res.width ?? 1280,
        height: res.height ?? 720,
        fps: recoveredFps,
        codec: recoveredCodec,
        hasSystemAudio: recoveredHasAudio,
        hasMicAudio: false,
        byteSize: res.sizeBytes,
        cursorHiddenInRaw: hidesCursorInRaw && Boolean(recoveredTelemetryPath),
      };
      const recoveredInitialDoc = recoveredTelemetryPath
        ? synthesizeInitialVideoDocument(
            recoveredSource,
            recoveredTelemetry,
            this.ctx.preferencesStore.get().defaultEffects,
            {
              exportPreset: "mp4-original",
              telemetryRef: "telemetry.jsonl",
            },
          )
        : undefined;

      const item = await this.ctx.libraryStore.createVideoItem({
        mediaKind: "video",
        sourceVideoPath: recoveredMp4Path,
        sourcePosterPath: recoveredPosterPath,
        sourceTelemetryPath: recoveredTelemetryPath,
        ...(recoveredInitialDoc ? { initialDocument: recoveredInitialDoc } : {}),
        moveSource: true,
        width: res.width ?? 1280,
        height: res.height ?? 720,
        durationMs: res.durationMs ?? 0,
        fps: recoveredFps,
        codec: recoveredCodec,
        hasSystemAudio: recoveredHasAudio,
        hasMicAudio: false,
        byteSize: res.sizeBytes,
        autoStarIfOverQuota: true,
      });

      if (!this.ctx.libraryStore.getItem(item.id)) {
        return { ok: false, error: "恢复后的视频入库校验失败，已保留原始暂存素材" };
      }

      let quarantinedPath: string | null = null;
      if (res.partial) {
        this.ctx.quarantinedStagingIds.add(recoverableId);
        quarantinedPath = await this.ctx.libraryStore
          .quarantineStagingSession(recoverableId)
          .catch(() => null);
      } else {
        await this.trackStagingDiscardCleanup(recoverableId);
      }
      this.ctx.host.notifyCaptureCreated(item);
      return {
        ok: true,
        item,
        partial: Boolean(res.partial),
        ...(quarantinedPath ? { quarantinedPath } : {}),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "恢复录屏失败";
      return { ok: false, error: message };
    } finally {
      this.ctx.activeStagingIds.delete(recoverableId);
    }
  }

  async discardRecoverableRecording(recoverableId: string): Promise<{ ok: boolean }> {
    if (!this.ctx.libraryStore.getStagingDir(recoverableId)) {
      return { ok: false };
    }
    if (hasCaseInsensitiveId(this.ctx.activeStagingIds, recoverableId)) {
      return { ok: false };
    }
    if (hasCaseInsensitiveId(this.ctx.quarantinedStagingIds, recoverableId)) {
      return { ok: false };
    }
    // Claim the staging directory synchronously BEFORE any async check so a concurrent
    // recoverRecording() cannot start reading files while discard is waiting on checks.
    this.ctx.activeStagingIds.add(recoverableId);
    try {
      const noLingering = await this.reapLingeringSessions();
      if (!noLingering) {
        return { ok: false };
      }
      if (this.ctx.libraryStore.isStagingQuarantined(recoverableId)) {
        this.ctx.quarantinedStagingIds.add(recoverableId);
        return { ok: false };
      }
      const status = await this.trackStagingDiscardCleanup(recoverableId);
      return { ok: status === "deleted" || status === "missing" };
    } finally {
      this.ctx.activeStagingIds.delete(recoverableId);
    }
  }

  releaseStagingAfterForceKill(
    stagingId: string,
    handle: RecordingSessionHandle,
    initialKillFailed: boolean,
  ): void {
    let killFailed = initialKillFailed;
    const unsubErrKill = handle.onEvent((ev) => {
      if (ev.type === "error" && (ev.code === "segment_kill_failed" || ev.code === "kill_failed")) {
        killFailed = true;
      }
    });
    handle.kill();
    if (killFailed) {
      unsubErrKill();
      this.registerLingeringSession(stagingId, handle, {
        autoReapOnExit: Boolean(this.ctx.backend.reapLingeringProcesses),
      });
      return;
    }
    this.ctx.activeStagingIds.add(stagingId);
    const hasBackendReaper = Boolean(this.ctx.backend.reapLingeringProcesses);
    const entry: LingeringRecordingEntry = {
      stagingId,
      checkExited: async (timeoutMs: number): Promise<boolean> => {
        const waitMs = Math.max(0, timeoutMs);
        let handleExited = await isRecordingHandleExited(handle);
        let probeKillFailed = false;
        if (!handleExited || (!hasBackendReaper && killFailed)) {
          const unsubProbe = handle.onEvent((ev) => {
            if (
              ev.type === "error" &&
              (ev.code === "segment_kill_failed" || ev.code === "kill_failed")
            ) {
              probeKillFailed = true;
            }
          });
          try {
            handle.kill();
            handleExited =
              waitMs > 0
                ? Boolean(await this.ctx.raceWithTimeout(handle.waitForExit(), waitMs))
                : await isRecordingHandleExited(handle);
          } finally {
            unsubProbe();
          }
        }
        const backendReaped = this.ctx.backend.reapLingeringProcesses
          ? await this.ctx.backend.reapLingeringProcesses(handleExited ? 0 : waitMs)
          : true;
        // Once the process actually exits AND the backend confirms no live children remain,
        // an earlier historical kill_failed (e.g. delayed SIGKILL EPERM) MUST NOT block forever.
        return handleExited && backendReaped && (hasBackendReaper || !probeKillFailed);
      },
    };
    this.ctx.lingeringSessions.add(entry);
    void handle.waitForExit().then(async () => {
      unsubErrKill();
      const backendReaped = this.ctx.backend.reapLingeringProcesses
        ? await this.ctx.backend.reapLingeringProcesses(0).catch(() => false)
        : true;
      if (backendReaped && (hasBackendReaper || !killFailed)) {
        this.ctx.lingeringSessions.delete(entry);
        if (this.ctx.getActiveSessionStagingId() !== stagingId) {
          this.ctx.activeStagingIds.delete(stagingId);
        }
      }
    });
  }

  async runTrackedStagingDiscard(
    stagingId: string,
  ): Promise<"deleted" | "missing" | "persisted" | "failed"> {
    const seqBefore = this.ctx.libraryStore.getLastStagingDiscardSeq(stagingId);
    try {
      const removed = await this.ctx.libraryStore.discardStagingSession(stagingId);
      if (removed) {
        this.ctx.failedStagingCleanups.delete(stagingId);
        return "deleted";
      }
      const status = this.ctx.libraryStore.getLastStagingDiscardStatus(stagingId, seqBefore);
      if (status === "deleted" || status === "missing" || status === "persisted") {
        this.ctx.failedStagingCleanups.delete(stagingId);
        return status;
      }
      const persisted = await this.ctx.libraryStore
        .markStagingDiscarded(stagingId)
        .catch(() => false);
      if (persisted) {
        this.ctx.failedStagingCleanups.delete(stagingId);
        return "persisted";
      }
      this.ctx.failedStagingCleanups.add(stagingId);
      return "failed";
    } catch {
      const persisted = await this.ctx.libraryStore
        .markStagingDiscarded(stagingId)
        .catch(() => false);
      if (persisted) {
        this.ctx.failedStagingCleanups.delete(stagingId);
        return "persisted";
      }
      this.ctx.failedStagingCleanups.add(stagingId);
      return "failed";
    }
  }

  trackStagingDiscardCleanup(
    stagingId: string,
  ): Promise<"deleted" | "missing" | "persisted" | "failed"> {
    if (!this.ctx.libraryStore.getStagingDir(stagingId)) {
      return Promise.resolve("missing");
    }
    const existing = this.ctx.pendingStagingCleanups.get(stagingId);
    if (existing) {
      return existing;
    }
    const ownedActive = !this.ctx.activeStagingIds.has(stagingId);
    if (ownedActive) {
      this.ctx.activeStagingIds.add(stagingId);
    }
    const work = this.runTrackedStagingDiscard(stagingId).finally(() => {
      if (this.ctx.pendingStagingCleanups.get(stagingId) === work) {
        this.ctx.pendingStagingCleanups.delete(stagingId);
      }
      if (ownedActive && this.ctx.getActiveSessionStagingId() !== stagingId) {
        this.ctx.activeStagingIds.delete(stagingId);
      }
    });
    this.ctx.pendingStagingCleanups.set(stagingId, work);
    return work;
  }

  registerLingeringSession(
    stagingId: string,
    handle?: RecordingSessionHandle,
    options?: {
      readonly discardStagingOnExit?: boolean;
      readonly autoReapOnExit?: boolean;
    },
  ): void {
    this.ctx.activeStagingIds.add(stagingId);
    const hasBackendReaper = Boolean(this.ctx.backend.reapLingeringProcesses);
    const entry: LingeringRecordingEntry = {
      stagingId,
      checkExited: async (timeoutMs: number): Promise<boolean> => {
        const waitMs = Math.max(0, timeoutMs);
        let handleExited = true;
        // Start backend process reaping in parallel with handle.kill() / waitForExit() so a
        // lingering process terminated by backend.reapLingeringProcesses() resolves immediately
        // instead of burning the entire waitMs on waitForExit() before reaping even starts.
        const backendReapPromise = this.ctx.backend.reapLingeringProcesses
          ? this.ctx.backend.reapLingeringProcesses(waitMs).catch(() => false)
          : Promise.resolve(true);
        if (handle) {
          const alreadyExited = await isRecordingHandleExited(handle);
          if (alreadyExited && hasBackendReaper) {
            handleExited = true;
          } else {
            let failed = false;
            const unsub = handle.onEvent((ev) => {
              if (
                ev.type === "error" &&
                (ev.code === "segment_kill_failed" || ev.code === "kill_failed")
              ) {
                failed = true;
              }
            });
            try {
              handle.kill();
              const exited =
                waitMs > 0
                  ? await this.ctx.raceWithTimeout(handle.waitForExit(), waitMs)
                  : (await isRecordingHandleExited(handle))
                    ? { code: 0, signal: null }
                    : null;
              handleExited = Boolean(exited) && (hasBackendReaper || !failed);
            } finally {
              unsub();
            }
          }
        }
        const backendReaped = await backendReapPromise;
        const done = handleExited && backendReaped;
        if (done && options?.discardStagingOnExit) {
          // Register pending disk cleanup immediately WITHOUT consuming the short process-reap
          // budget; `flushForQuit()` awaits `pendingStagingCleanups` with its full remaining budget.
          void this.trackStagingDiscardCleanup(stagingId);
        }
        return done;
      },
    };
    this.ctx.lingeringSessions.add(entry);
    if (handle && (options?.autoReapOnExit || hasBackendReaper)) {
      let failed = false;
      const unsub = handle.onEvent((ev) => {
        if (
          ev.type === "error" &&
          (ev.code === "segment_kill_failed" || ev.code === "kill_failed")
        ) {
          failed = true;
        }
      });
      void handle.waitForExit().then(async () => {
        unsub();
        const backendReaped = this.ctx.backend.reapLingeringProcesses
          ? await this.ctx.backend.reapLingeringProcesses(0).catch(() => false)
          : true;
        if (
          backendReaped &&
          (hasBackendReaper || !failed) &&
          this.ctx.lingeringSessions.has(entry)
        ) {
          // Register pending staging cleanup BEFORE deleting the lingering entry so `isBusy()`
          // and `flushForQuit()` never observe a window where both are empty while disk cleanup runs.
          const cleanup = options?.discardStagingOnExit
            ? this.trackStagingDiscardCleanup(stagingId)
            : null;
          this.ctx.lingeringSessions.delete(entry);
          if (cleanup) {
            await cleanup;
          } else if (this.ctx.getActiveSessionStagingId() !== stagingId) {
            this.ctx.activeStagingIds.delete(stagingId);
          }
        }
      });
    }
  }

  async reapLingeringSessions(timeoutMs = 200): Promise<boolean> {
    const waitBudget = Math.max(0, timeoutMs);
    if (this.ctx.lingeringSessions.size > 0) {
      const deadlineMs = Date.now() + waitBudget;
      for (const entry of Array.from(this.ctx.lingeringSessions)) {
        const left = Math.max(0, deadlineMs - Date.now());
        const exited = await entry.checkExited(left).catch(() => false);
        if (exited) {
          this.ctx.lingeringSessions.delete(entry);
          if (
            this.ctx.getActiveSessionStagingId() !== entry.stagingId &&
            !this.ctx.pendingStagingCleanups.has(entry.stagingId)
          ) {
            this.ctx.activeStagingIds.delete(entry.stagingId);
          }
        }
      }
    }
    if (this.ctx.lingeringSessions.size > 0) {
      return false;
    }
    if (this.ctx.backend.reapLingeringProcesses) {
      return this.ctx.backend.reapLingeringProcesses(waitBudget);
    }
    return true;
  }

  async ensureNoLingeringProcesses(): Promise<{
    readonly ok: boolean;
    readonly error?: string;
  }> {
    if (await this.reapLingeringSessions()) {
      return { ok: true };
    }
    return {
      ok: false,
      error: "上一次录屏子进程尚未退出，暂无法开始新的录制，请稍后重试",
    };
  }
}
