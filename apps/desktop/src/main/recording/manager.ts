import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  EMPTY_VIDEO_TELEMETRY,
  INITIAL_RECORDING_SESSION,
  RECORDING_LIMITS,
  hasVideoEdits,
  isDiscardConfirmationActive,
  parseVideoTelemetryJsonl,
  requiresDiscardConfirmation,
  shouldDebounceStopHotkey,
  synthesizeInitialVideoDocument,
  transitionRecordingSession,
  type RecordingPreferences,
  type RecordingSessionEvent,
  type RecordingSessionState,
  type RecordingTarget,
  type Rect,
  type VideoExportPreset,
  type VideoProjectDocument,
  type VideoProjectSource,
  type VideoTelemetryData,
} from "@snap/core";
import {
  DEFAULT_HOTKEYS,
  RECORDING_DYNAMIC_HOTKEYS,
  type AudioDevicesSnapshot,
  type BeginRecordingRequest,
  type BridgeFromScreenshotRequest,
  type CaptureItemSummary,
  type ExtractVideoFrameOptions,
  type OverlayPreparePayload,
  type RecordingDiscardConfirmContext,
  type RecordingStateSnapshot,
  type RecordingToastPayload,
  type RecoverableRecordingInfo,
  type StartRecordingSelectionOptions,
  type StudioMediaDragVariant,
  type VideoExportRequest,
  type VideoExportResult,
  type VideoTimelinePreview,
  type WindowSnapTarget,
} from "../../shared/ipc";
import { formatShortcutLabel } from "../../shared/platform";
import { computeVideoDocumentDigest, type CaptureLibraryStore } from "../storage";
import type {
  RecordHelperConfig,
  RecordHelperEvent,
  RecordingBackend,
  RecordingSessionHandle,
  TranscodeJobHandle,
} from "./backend";
import { VideoExportService } from "./manager/export-service";
import {
  COUNTDOWN_TICK_MS,
  DEFAULT_TIMER_ADAPTER,
  DISK_CHECK_INTERVAL_MS,
  HELPER_STOP_TIMEOUT_MS,
  buildPlaceholderFinalizingItem,
  clampLocalRectToDisplay,
  isChildKillFailedError,
  isMacOs15PermissionRevokeError,
  isPreserveStagingError,
  isRecordingHandleExited,
  isSafeIdentifier,
  mapWindowsToDisplay,
  toRecordHelperTarget,
} from "./manager/helpers";
import { RecordingRecoveryService } from "./manager/recovery-service";
import type {
  ActiveHelperSession,
  LingeringRecordingEntry,
  RecordingDisplayInfo,
  RecordingHost,
  RecordingManagerDeps,
  RecordingTimerAdapter,
  StoppedRecordEvent,
} from "./manager/types";
import type { RecordingPreferencesStore } from "./preferences";

export type { RecordingDisplayInfo, RecordingHost, RecordingManagerDeps, RecordingTimerAdapter };

export class RecordingManager {
  private readonly backend: RecordingBackend;
  private readonly libraryStore: CaptureLibraryStore;
  private readonly preferencesStore: RecordingPreferencesStore;
  private readonly host: RecordingHost;
  private readonly now: () => number;
  private readonly timers: RecordingTimerAdapter;
  private readonly diskCheckIntervalMs: number;

  private state: RecordingSessionState = INITIAL_RECORDING_SESSION;
  private activeSession: ActiveHelperSession | null = null;
  private readonly activeStagingIds = new Set<string>();
  private readonly quarantinedStagingIds = new Set<string>();
  private readonly exportService: VideoExportService;
  private readonly recoveryService: RecordingRecoveryService;
  private pendingDowngradedWindow: WindowSnapTarget | null = null;
  private beginInFlight = false;
  private selectionInFlight = false;
  private revertInFlight = false;
  private restartInFlight = false;
  private teardownInFlight = false;
  private pendingAbortPromise: Promise<{
    readonly ok: boolean;
    readonly cleanupFailed?: boolean;
    readonly error?: string;
  }> | null = null;
  private pendingAbortSession: ActiveHelperSession | null = null;
  private pendingLaunchWork: Promise<{
    readonly ok: boolean;
    readonly killFailed?: boolean;
    readonly cleanupFailed?: boolean;
    readonly error?: string;
  }> | null = null;
  private pendingLaunchStartSettled: Promise<void> | null = null;
  private readonly lingeringSessions = new Set<LingeringRecordingEntry>();
  private readonly pendingStagingCleanups = new Map<
    string,
    Promise<"deleted" | "missing" | "persisted" | "failed">
  >();
  private readonly failedStagingCleanups = new Set<string>();
  private launchGeneration = 0;
  private launchingGeneration: number | null = null;
  private launchAbortController: AbortController | null = null;
  private disposed = false;
  private quitting = false;
  private retakeInFlight = false;
  private activeFinalizingJob: TranscodeJobHandle | null = null;
  private finalizingPromise: Promise<CaptureItemSummary | null> | null = null;

  private countdownTimer: ReturnType<typeof setTimeout> | null = null;
  private diskCheckTimer: ReturnType<typeof setInterval> | null = null;
  private pauseRemindTimer: ReturnType<typeof setTimeout> | null = null;
  private pauseAutoStopTimer: ReturnType<typeof setTimeout> | null = null;
  private finalizingChipTimer: ReturnType<typeof setTimeout> | null = null;

  private micTestActive = false;
  private micTestGeneration = 0;
  private micTestStopFn: (() => void) | null = null;
  private lowDiskWarnedThisSession = false;
  private gifDurationWarnedThisSession = false;
  private finalizingProgress: number | null = null;

  private recordHotkeyRegistered = false;
  private dynamicPauseRegistered = false;
  private dynamicDiscardRegistered = false;
  private dynamicMarkRegistered = false;
  private dynamicRegisteredKeys: {
    pauseResume: string | null;
    discard: string | null;
    markHighlight: string | null;
  } = {
    pauseResume: null,
    discard: null,
    markHighlight: null,
  };
  private countdownEscapeRegistered = false;

  constructor(deps: RecordingManagerDeps) {
    this.backend = deps.backend;
    this.libraryStore = deps.libraryStore;
    this.preferencesStore = deps.preferencesStore;
    this.host = deps.host;
    this.now = deps.now ?? (() => Date.now());
    this.timers = deps.timers ?? DEFAULT_TIMER_ADAPTER;
    this.diskCheckIntervalMs = deps.diskCheckIntervalMs ?? DISK_CHECK_INTERVAL_MS;
    this.exportService = new VideoExportService({
      backend: this.backend,
      libraryStore: this.libraryStore,
      preferencesStore: this.preferencesStore,
      host: this.host,
      now: this.now,
      emitToast: (toast) => this.emitToast(toast),
      getBackendUnavailableMessage: (fallback) => this.getBackendUnavailableMessage(fallback),
      cancelFinalizingJobIfMatching: (jobId) => {
        if (this.activeFinalizingJob && this.activeFinalizingJob.jobId === jobId) {
          this.activeFinalizingJob.cancel();
          return true;
        }
        return false;
      },
    });
    this.recoveryService = new RecordingRecoveryService({
      backend: this.backend,
      libraryStore: this.libraryStore,
      preferencesStore: this.preferencesStore,
      host: this.host,
      activeStagingIds: this.activeStagingIds,
      quarantinedStagingIds: this.quarantinedStagingIds,
      lingeringSessions: this.lingeringSessions,
      pendingStagingCleanups: this.pendingStagingCleanups,
      failedStagingCleanups: this.failedStagingCleanups,
      getActiveSessionStagingId: () => this.activeSession?.staging.stagingId ?? null,
      getBackendUnavailableMessage: (fallback) => this.getBackendUnavailableMessage(fallback),
      raceWithTimeout: (promise, timeoutMs) => this.raceWithTimeout(promise, timeoutMs),
    });
  }

  async init(): Promise<void> {
    const prefs = await this.preferencesStore.load();
    this.state = {
      ...this.state,
      format: prefs.format,
      fps: prefs.fps,
      countdownSeconds: prefs.countdownSeconds,
      audio: {
        captureSystemAudio: prefs.captureSystemAudio,
        captureMicrophone: prefs.captureMicrophone,
        microphoneDeviceId: prefs.microphoneDeviceId,
        micMuted: false,
        sysAudioMuted: false,
      },
      hudCollapsed: prefs.hudCollapsedByDefault,
    };
  }

  setRecordHotkeyRegistered(registered: boolean): void {
    this.recordHotkeyRegistered = registered;
  }

  isMicTestActive(): boolean {
    return this.micTestActive;
  }

  isBlockingScreenshotHotkeys(): boolean {
    return (
      this.state.phase === "countdown" ||
      this.state.phase === "recording" ||
      this.state.phase === "paused" ||
      this.state.phase === "finalizing"
    );
  }

  isBusy(): boolean {
    return (
      (this.state.phase !== "idle" && this.state.phase !== "failed") ||
      this.finalizingPromise !== null ||
      this.pendingAbortPromise !== null ||
      this.pendingLaunchWork !== null ||
      this.teardownInFlight ||
      this.lingeringSessions.size > 0 ||
      this.pendingStagingCleanups.size > 0 ||
      this.failedStagingCleanups.size > 0
    );
  }

  private getBackendUnavailableMessage(fallback?: string): string {
    const reason = this.backend.getUnavailableReason?.();
    if (reason && reason.trim().length > 0) {
      return reason;
    }
    return fallback ?? "录屏后端组件不可用";
  }

  notifyScreenshotBlockedDuringRecording(): void {
    const recordAccel = this.host.getRecordHotkey?.() ?? DEFAULT_HOTKEYS.record;
    const stopKey = formatShortcutLabel(recordAccel, process.platform);
    this.emitToast({
      tone: "info",
      title: "录屏进行中，已暂停截屏快捷键",
      detail: `请先按 ${stopKey} 停止录屏，或在 Studio 中使用抽帧截图`,
      durationMs: 3_000,
    });
  }

  getStateSnapshot(): RecordingStateSnapshot {
    const target = this.state.target ?? this.state.pendingSelection;
    const display = this.findDisplayForTarget(target);
    return {
      ...this.state,
      ...(display ? { displayBounds: display.bounds } : {}),
      ...(target?.kind === "window" && target.appName ? { targetAppName: target.appName } : {}),
      ...(target?.kind === "window" && target.windowTitle
        ? { targetWindowTitle: target.windowTitle }
        : {}),
      registeredHotkeys: {
        record: this.recordHotkeyRegistered,
        pauseResume: this.dynamicPauseRegistered,
        discard: this.dynamicDiscardRegistered,
      },
      micTestActive: this.micTestActive,
      finalizingProgress: this.finalizingProgress,
    };
  }

  async getPreferences(): Promise<RecordingPreferences> {
    return this.preferencesStore.load();
  }

  async updatePreferences(patch: Partial<RecordingPreferences>): Promise<RecordingPreferences> {
    const updated = await this.preferencesStore.update(patch);
    if (this.state.phase === "selecting" || this.state.phase === "arranging") {
      this.dispatch({
        type: "UPDATE_CONFIG",
        format: updated.format,
        fps: updated.fps,
        countdownSeconds: updated.countdownSeconds,
        audio: {
          captureSystemAudio: updated.captureSystemAudio,
          captureMicrophone: updated.captureMicrophone,
          microphoneDeviceId: updated.microphoneDeviceId,
        },
      });
    }
    if (patch.hudCollapsedByDefault !== undefined && this.state.phase === "idle") {
      this.dispatch({ type: "SET_HUD_COLLAPSED", collapsed: updated.hudCollapsedByDefault });
    }
    if (
      patch.excludePins !== undefined &&
      this.activeSession &&
      (this.state.phase === "recording" || this.state.phase === "paused")
    ) {
      const exclusions = this.host.collectExclusionWindowIds(updated.excludePins);
      void this.activeSession.handle
        .sendCommand({ type: "update-exclusions", windowIds: exclusions })
        .catch(() => undefined);
    }
    this.broadcastState();
    return updated;
  }

  async listAudioDevices(): Promise<AudioDevicesSnapshot> {
    if (!this.backend.isAvailable()) {
      return { inputs: [], outputs: [], echoRisk: false };
    }
    try {
      return await this.backend.listAudioDevices();
    } catch {
      return { inputs: [], outputs: [], echoRisk: false };
    }
  }

  async testMicStart(deviceId?: string | null): Promise<{ ok: boolean; error?: string }> {
    await this.testMicStop();

    if (
      this.state.phase === "recording" ||
      this.state.phase === "paused" ||
      this.state.phase === "finalizing"
    ) {
      return { ok: false, error: "录屏进行中无法启动独立麦克风测试" };
    }

    const generation = ++this.micTestGeneration;
    const isMicTestCancelled = (): boolean =>
      this.disposed ||
      this.micTestGeneration !== generation ||
      this.state.phase === "recording" ||
      this.state.phase === "paused" ||
      this.state.phase === "finalizing";

    const micPermission = await this.host.requestMicrophoneAccess();
    if (isMicTestCancelled()) {
      return { ok: false, error: "麦克风测试已取消" };
    }
    if (micPermission !== "granted") {
      this.emitToast({
        tone: "warning",
        title: "麦克风权限未授予",
        detail: "请在「系统设置 → 隐私与安全性 → 麦克风」允许 snap 访问",
        action: { id: "open-settings", label: "前往设置" },
      });
      return { ok: false, error: "需要麦克风权限才能测试麦克风" };
    }

    const resolvedDeviceId = deviceId ?? this.preferencesStore.get().microphoneDeviceId ?? null;
    if (this.host.startMicTestMeter) {
      try {
        const stopFn = await this.host.startMicTestMeter(resolvedDeviceId, (rms) => {
          if (!this.micTestActive || this.micTestGeneration !== generation) return;
          this.host.broadcastMeter({
            sessionId: this.state.sessionId,
            elapsedMs: 0,
            micRms: Math.max(0, Math.min(1, rms)),
            sysRms: 0,
            bytesWritten: 0,
          });
        });
        if (isMicTestCancelled()) {
          try {
            stopFn();
          } catch {
            // Best-effort teardown when cancelled mid-start
          }
          return { ok: false, error: "麦克风测试已取消" };
        }
        this.micTestStopFn = stopFn;
      } catch (error) {
        const message = error instanceof Error ? error.message : "启动麦克风测试失败";
        return { ok: false, error: message };
      }
    }

    this.micTestActive = true;
    this.broadcastState();
    this.host.broadcastMeter({
      sessionId: this.state.sessionId,
      elapsedMs: 0,
      micRms: 0,
      sysRms: 0,
      bytesWritten: 0,
    });
    return { ok: true };
  }

  async testMicStop(): Promise<void> {
    this.micTestGeneration += 1;
    const stopFn = this.micTestStopFn;
    this.micTestStopFn = null;
    if (stopFn) {
      try {
        stopFn();
      } catch {
        // Best-effort mic test teardown
      }
    }
    if (this.micTestActive) {
      this.micTestActive = false;
      this.broadcastState();
    }
  }

  async handleRecordHotkey(): Promise<{ ok: boolean; needsPermission?: boolean; error?: string }> {
    if (this.state.phase === "recording" || this.state.phase === "paused") {
      if (shouldDebounceStopHotkey(this.state.startedAtMs, this.now())) {
        return { ok: true };
      }
      const stopped = await this.stop();
      return { ok: stopped.ok, ...(stopped.error ? { error: stopped.error } : {}) };
    }

    if (this.state.phase === "countdown") {
      await this.skipCountdownAndLaunch();
      return { ok: true };
    }

    if (this.state.phase === "arranging") {
      return this.resumeFromArranging();
    }

    if (this.state.phase === "selecting") {
      // Overlay owns the live selection geometry until the user confirms via Enter / Record button
      return { ok: true };
    }

    if (this.state.phase === "finalizing") {
      return { ok: false, error: "正在封装上一段录屏，请稍候" };
    }

    return this.startSelection();
  }

  async startSelection(
    options: StartRecordingSelectionOptions = {},
  ): Promise<{ ok: boolean; needsPermission?: boolean; error?: string }> {
    if (this.state.phase === "recording" || this.state.phase === "paused") {
      return { ok: false, error: "当前已有录屏正在进行" };
    }
    if (this.state.phase === "finalizing") {
      return { ok: false, error: "正在封装录屏，请稍候" };
    }
    if (this.state.phase === "arranging") {
      return this.resumeFromArranging();
    }
    if (this.state.phase !== "idle" && this.state.phase !== "failed") {
      return { ok: false, error: "当前已有录屏选区或倒计时正在进行" };
    }
    if (this.selectionInFlight) {
      return { ok: false, error: "正在打开录屏选区，请稍候" };
    }

    this.selectionInFlight = true;
    try {
      const lingeringCheck = await this.ensureNoLingeringProcesses();
      if (!lingeringCheck.ok) {
        this.emitToast({
          tone: "error",
          title: "无法开始新录屏",
          detail: lingeringCheck.error ?? "上一次录屏子进程尚未退出",
          durationMs: 5_000,
        });
        return { ok: false, error: lingeringCheck.error };
      }

      const screenPermission = this.host.getScreenPermission();
      if (screenPermission !== "granted") {
        this.host.openScreenPermissionGuide();
        return {
          ok: false,
          needsPermission: true,
          error: "需要 macOS「屏幕录制」权限才能录屏",
        };
      }

      if (!this.backend.isAvailable()) {
        const error = this.getBackendUnavailableMessage(
          "原生录屏组件 snap-helper 不可用，请先执行 bun run helper:build",
        );
        this.emitToast({ tone: "error", title: "录屏组件未就绪", detail: error });
        return { ok: false, error };
      }

      this.lowDiskWarnedThisSession = false;
      const diskCheck = await this.checkDiskBeforeStart();
      if (!diskCheck.ok) {
        return diskCheck;
      }

      this.host.cancelActiveStillCapture?.();
      this.host.dismissPreviewChip();
      await this.host.hideRecordingReview?.();
      await this.testMicStop();

      const prefs = await this.preferencesStore.load();
      if (this.disposed || (this.state.phase !== "idle" && this.state.phase !== "failed")) {
        return { ok: false, error: "当前已有录屏任务正在运行" };
      }

      const sessionId = randomUUID();
      this.pendingDowngradedWindow = null;
      this.dispatch({
        type: "START_SELECTION",
        sessionId,
        bridgedFromFrozenStill: options.bridgedFromFrozenStill ?? false,
        initialTarget: options.initialTarget ?? null,
        format: options.format ?? prefs.format,
        fps: prefs.fps,
        countdownSeconds: prefs.countdownSeconds,
        audio: {
          captureSystemAudio: prefs.captureSystemAudio,
          captureMicrophone: prefs.captureMicrophone,
          microphoneDeviceId: prefs.microphoneDeviceId,
        },
        hudCollapsed: prefs.hudCollapsedByDefault,
      });
      this.broadcastState();

      try {
        const shown = await this.presentMotionOverlay(
          sessionId,
          options.initialTarget ?? null,
          prefs,
          false,
        );
        const phase = this.currentPhase();
        if (this.disposed || phase !== "selecting" || this.state.sessionId !== sessionId) {
          if (shown && phase !== "selecting" && phase !== "countdown") {
            this.host.hideOverlay(sessionId);
          }
          return { ok: false, error: "录屏选区已取消" };
        }
        return { ok: true };
      } catch (error) {
        const message = error instanceof Error ? error.message : "初始化录屏选区覆盖层失败";
        if (this.state.sessionId === sessionId && this.currentPhase() === "selecting") {
          this.host.hideOverlay(sessionId);
          this.dispatch({ type: "DISCARD" });
          this.broadcastState();
        }
        this.emitToast({ tone: "error", title: "无法打开录屏选区", detail: message });
        return { ok: false, error: message };
      }
    } finally {
      this.selectionInFlight = false;
    }
  }

  async bridgeFromScreenshot(
    request: BridgeFromScreenshotRequest,
  ): Promise<{ ok: boolean; error?: string }> {
    if (this.state.phase !== "idle" && this.state.phase !== "failed") {
      return { ok: false, error: "当前已有录屏会话在进行中" };
    }
    if (this.selectionInFlight) {
      return { ok: false, error: "正在准备录屏选区，请稍候" };
    }
    if (!isSafeIdentifier(request.sessionId)) {
      return { ok: false, error: "无效的截屏会话 ID" };
    }

    this.selectionInFlight = true;
    try {
      const lingeringCheck = await this.ensureNoLingeringProcesses();
      if (!lingeringCheck.ok) {
        this.emitToast({
          tone: "error",
          title: "无法切换录屏",
          detail: lingeringCheck.error ?? "上一次录屏子进程尚未退出",
          durationMs: 5_000,
        });
        return { ok: false, error: lingeringCheck.error };
      }

      if (!this.backend.isAvailable()) {
        const error = this.getBackendUnavailableMessage("录屏组件不可用");
        this.emitToast({ tone: "error", title: "无法切换录屏", detail: error });
        return { ok: false, error };
      }

      this.lowDiskWarnedThisSession = false;
      const diskCheck = await this.checkDiskBeforeStart();
      if (!diskCheck.ok) {
        return { ok: false, error: diskCheck.error };
      }

      await this.testMicStop();
      const prefs = await this.preferencesStore.load();
      if (this.disposed || (this.state.phase !== "idle" && this.state.phase !== "failed")) {
        return { ok: false, error: "当前已有录屏会话在进行中" };
      }

      const sourceDisplay = this.host.getDisplays().find((d) => d.id === request.displayId);
      const allowWindowTarget = this.backend.getCapabilities?.().supportsWindowCapture !== false;
      const initialTarget: RecordingTarget =
        allowWindowTarget && request.windowTarget
          ? {
              kind: "window",
              windowId: request.windowTarget.windowId,
              displayId: request.displayId,
              scaleFactor: request.scaleFactor,
              bounds:
                request.windowTarget.globalBounds ??
                (sourceDisplay
                  ? {
                      x: Math.round(sourceDisplay.bounds.x + request.windowTarget.bounds.x),
                      y: Math.round(sourceDisplay.bounds.y + request.windowTarget.bounds.y),
                      width: Math.round(request.windowTarget.bounds.width),
                      height: Math.round(request.windowTarget.bounds.height),
                    }
                  : request.windowTarget.bounds),
              appName: request.windowTarget.appName,
              windowTitle: request.windowTarget.title,
            }
          : {
              kind: "region",
              displayId: request.displayId,
              localRect: request.selection,
              scaleFactor: request.scaleFactor,
            };

      const downgradedFromWindow: WindowSnapTarget | null =
        !allowWindowTarget && request.windowTarget ? request.windowTarget : null;
      this.pendingDowngradedWindow = downgradedFromWindow;

      this.dispatch({
        type: "START_SELECTION",
        sessionId: request.sessionId,
        bridgedFromFrozenStill: true,
        initialTarget,
        format: prefs.format,
        fps: prefs.fps,
        countdownSeconds: prefs.countdownSeconds,
        audio: {
          captureSystemAudio: prefs.captureSystemAudio,
          captureMicrophone: prefs.captureMicrophone,
          microphoneDeviceId: prefs.microphoneDeviceId,
        },
        hudCollapsed: prefs.hudCollapsedByDefault,
      });

      const bridged = await this.host.bridgeOverlayFromScreenshot(
        request,
        prefs,
        this.state.lastSelection,
        downgradedFromWindow,
      );
      if (!bridged) {
        this.pendingDowngradedWindow = null;
        if (this.currentPhase() === "selecting" && this.state.sessionId === request.sessionId) {
          this.dispatch({ type: "DISCARD" });
          this.broadcastState();
        }
        return { ok: false, error: "当前没有可桥接的截屏选区" };
      }

      this.broadcastState();
      return { ok: true };
    } finally {
      this.selectionInFlight = false;
    }
  }

  async revertToScreenshot(): Promise<{ ok: boolean; cancelled?: boolean; error?: string }> {
    if (this.revertInFlight) {
      return { ok: false, cancelled: true, error: "正在退回截屏，请稍候" };
    }
    if (this.beginInFlight) {
      return { ok: false, cancelled: true, error: "正在启动录屏，已取消退回截屏" };
    }
    if (this.state.phase !== "selecting") {
      return { ok: false, cancelled: true, error: "当前不在录屏选区阶段" };
    }
    if (!this.state.bridgedFromFrozenStill) {
      return { ok: false, error: "当前录屏选区并非从冻屏截屏桥接而来" };
    }
    const sessionId = this.state.sessionId;
    const generation = this.launchGeneration;
    this.revertInFlight = true;
    try {
      await this.testMicStop();
      if (
        this.disposed ||
        this.launchGeneration !== generation ||
        this.state.phase !== "selecting" ||
        this.state.sessionId !== sessionId ||
        !this.state.bridgedFromFrozenStill
      ) {
        return { ok: false, cancelled: true, error: "已取消退回截屏" };
      }
      const restored = await this.host.revertOverlayToScreenshot();
      if (
        this.disposed ||
        this.launchGeneration !== generation ||
        this.state.phase !== "selecting" ||
        this.state.sessionId !== sessionId
      ) {
        return { ok: false, cancelled: true, error: "已取消退回截屏" };
      }
      if (!restored) {
        return { ok: false, error: "无法恢复原冻屏截屏帧" };
      }
      this.pendingDowngradedWindow = null;
      this.dispatch({ type: "REVERT_TO_STILL" });
      this.broadcastState();
      return { ok: true };
    } finally {
      this.revertInFlight = false;
    }
  }

  async cancelSelection(): Promise<void> {
    this.launchGeneration += 1;
    this.abortPendingLaunch();
    this.pendingDowngradedWindow = null;
    if (this.state.phase === "countdown") {
      this.cancelCountdown();
      return;
    }
    if (this.state.phase === "arranging") {
      await this.cancelArranging();
      return;
    }
    if (this.state.phase !== "selecting") {
      return;
    }
    await this.testMicStop();
    const selectionSessionId = this.state.sessionId ?? undefined;
    this.pendingDowngradedWindow = null;
    this.host.hideOverlay(selectionSessionId);
    this.host.releaseBridgedScreenshotFrames();
    this.dispatch({ type: "DISCARD" });
    this.broadcastState();
  }

  async enterArranging(
    pendingSelection?: RecordingTarget | null,
    downgradedFromWindow?: WindowSnapTarget | null,
  ): Promise<{ ok: boolean }> {
    if (this.state.phase !== "selecting" || this.revertInFlight || this.beginInFlight) {
      return { ok: false };
    }
    await this.testMicStop();
    if (pendingSelection !== undefined) {
      this.dispatch({ type: "UPDATE_TARGET", target: pendingSelection });
    }
    if (downgradedFromWindow !== undefined) {
      this.pendingDowngradedWindow = downgradedFromWindow;
    }
    const arrangingSessionId = this.state.sessionId ?? undefined;
    this.dispatch({ type: "ENTER_ARRANGING" });
    this.host.hideOverlay(arrangingSessionId);

    const snapshot = this.getStateSnapshot();
    const display = this.findDisplayForTarget(this.state.pendingSelection ?? this.state.target);
    const workArea = display?.workArea ?? { x: 0, y: 0, width: 1440, height: 900 };
    this.host.showHudForArranging(snapshot, workArea);
    this.broadcastState();
    return { ok: true };
  }

  async resumeFromArranging(): Promise<{ ok: boolean }> {
    if (this.state.phase !== "arranging") {
      return { ok: false };
    }
    const restoredTarget = this.state.pendingSelection ?? this.state.target;
    const bridged = this.state.bridgedFromFrozenStill;
    const sessionId = this.state.sessionId ?? randomUUID();

    this.dispatch({ type: "RESUME_FROM_ARRANGING" });
    this.host.hideHud();
    this.broadcastState();

    const prefs = this.preferencesStore.get();
    try {
      await this.presentMotionOverlay(sessionId, restoredTarget, prefs, bridged);
      return { ok: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : "恢复录屏选区失败";
      const current = this.getStateSnapshot();
      if (current.sessionId === sessionId && current.phase === "selecting") {
        this.host.hideOverlay(sessionId);
        this.host.releaseBridgedScreenshotFrames();
        this.dispatch({ type: "DISCARD" });
        this.broadcastState();
      }
      this.emitToast({ tone: "error", title: "恢复录屏选区失败", detail: message });
      return { ok: false };
    }
  }

  async cancelArranging(): Promise<void> {
    this.launchGeneration += 1;
    this.abortPendingLaunch();
    if (this.state.phase !== "arranging") {
      return;
    }
    this.pendingDowngradedWindow = null;
    await this.testMicStop();
    this.host.hideHud();
    this.host.releaseBridgedScreenshotFrames();
    this.dispatch({ type: "CANCEL_ARRANGING" });
    this.broadcastState();
  }

  async begin(
    request: BeginRecordingRequest,
  ): Promise<{ ok: boolean; needsPermission?: boolean; error?: string }> {
    if (this.beginInFlight) {
      return { ok: false, error: "正在启动录屏，请稍候" };
    }
    if (this.revertInFlight) {
      return { ok: false, error: "正在退回截屏，请稍候" };
    }
    if (this.state.phase !== "selecting") {
      return { ok: false, error: "当前不在录屏选区阶段" };
    }
    if (request.sessionId && this.state.sessionId && request.sessionId !== this.state.sessionId) {
      return { ok: false, error: "当前选区会话已失效" };
    }

    const startSessionId = this.state.sessionId;
    const generation = ++this.launchGeneration;
    const isBeginCancelled = (): boolean =>
      this.disposed ||
      this.launchGeneration !== generation ||
      this.state.phase !== "selecting" ||
      this.state.sessionId !== startSessionId;

    this.beginInFlight = true;
    try {
      const lingeringCheck = await this.ensureNoLingeringProcesses();
      if (!lingeringCheck.ok) {
        this.emitToast({
          tone: "error",
          title: "无法开始录屏",
          detail: lingeringCheck.error ?? "上一次录屏子进程尚未退出",
          durationMs: 5_000,
        });
        return { ok: false, error: lingeringCheck.error };
      }
      if (isBeginCancelled()) {
        return { ok: false, error: "录屏启动已取消" };
      }
      const screenPermission = this.host.getScreenPermission();
      if (screenPermission !== "granted") {
        this.host.openScreenPermissionGuide();
        return {
          ok: false,
          needsPermission: true,
          error: "需要 macOS「屏幕录制」权限才能开始录屏",
        };
      }

      if (!this.backend.isAvailable()) {
        const error = this.getBackendUnavailableMessage("录屏组件不可用");
        this.emitToast({ tone: "error", title: "无法开始录屏", detail: error });
        return { ok: false, error };
      }

      if (
        request.target.kind === "window" &&
        this.backend.getCapabilities?.().supportsWindowCapture === false
      ) {
        const error = "当前平台暂不支持防遮挡单窗口录屏，请选择区域或全屏录屏";
        this.emitToast({ tone: "warning", title: "不支持单窗口录屏", detail: error });
        return { ok: false, error };
      }

      const diskCheck = await this.checkDiskBeforeStart();
      if (!diskCheck.ok) {
        return diskCheck;
      }
      if (isBeginCancelled()) {
        return { ok: false, error: "录屏启动已取消" };
      }

      await this.testMicStop();
      if (isBeginCancelled()) {
        return { ok: false, error: "录屏启动已取消" };
      }

      if (request.audio.captureMicrophone) {
        const micPermission = await this.host.requestMicrophoneAccess();
        if (isBeginCancelled()) {
          return { ok: false, error: "录屏启动已取消" };
        }
        if (micPermission !== "granted") {
          this.emitToast({
            tone: "warning",
            title: "麦克风权限未授予",
            detail: "请在系统设置允许麦克风访问，或关闭麦克风后重试",
            action: { id: "open-settings", label: "前往设置" },
          });
          return {
            ok: false,
            needsPermission: true,
            error: "需要麦克风权限才能采集人声",
          };
        }
      }

      await this.preferencesStore.update({
        format: request.format,
        fps: request.fps,
        countdownSeconds: request.countdownSeconds,
        captureSystemAudio: request.audio.captureSystemAudio,
        captureMicrophone: request.audio.captureMicrophone,
        microphoneDeviceId: request.audio.microphoneDeviceId,
      });
      if (isBeginCancelled()) {
        return { ok: false, error: "录屏启动已取消" };
      }

      this.dispatch({
        type: "UPDATE_CONFIG",
        format: request.format,
        fps: request.fps,
        countdownSeconds: request.countdownSeconds,
        audio: {
          captureSystemAudio: request.audio.captureSystemAudio,
          captureMicrophone: request.audio.captureMicrophone,
          microphoneDeviceId: request.audio.microphoneDeviceId,
          micMuted: false,
          sysAudioMuted: false,
        },
      });
      const nextState = this.dispatch({
        type: "BEGIN_RECORDING",
        target: request.target,
        nowMs: this.now(),
      });

      this.lowDiskWarnedThisSession = false;
      this.gifDurationWarnedThisSession = false;

      if (nextState.phase === "countdown") {
        this.broadcastState();
        this.startCountdownLoop();
        return { ok: true };
      }

      return await this.launchHelperRecording();
    } finally {
      this.beginInFlight = false;
    }
  }

  async pause(reason: "user" | "space-changed" = "user"): Promise<{ ok: boolean }> {
    const session = this.activeSession;
    if (this.state.phase !== "recording" || !session || session.pauseResumeInFlight) {
      return { ok: false };
    }
    session.pauseResumeInFlight = true;
    session.pendingPauseReason = reason;
    try {
      await session.handle.sendCommand({ type: "pause" });
    } catch (error) {
      session.pendingPauseReason = null;
      session.pauseResumeInFlight = false;
      await this.handleCommandKillFailure(session, "暂停录屏失败", error);
      return { ok: false };
    }
    session.pauseResumeInFlight = false;
    if (this.disposed || this.activeSession !== session) {
      session.pendingPauseReason = null;
      return { ok: false };
    }
    const phaseAfterSend = this.currentPhase();
    if (phaseAfterSend === "paused") {
      session.pendingPauseReason = null;
      return { ok: true };
    }
    if (phaseAfterSend !== "recording") {
      session.pendingPauseReason = null;
      return { ok: false };
    }
    session.pendingPauseReason = null;
    this.dispatch({ type: "PAUSE", reason, nowMs: this.now() });
    this.startPauseGuardTimers();
    this.broadcastState();
    return { ok: true };
  }

  async resume(): Promise<{ ok: boolean }> {
    const session = this.activeSession;
    if (this.state.phase !== "paused" || !session || session.pauseResumeInFlight) {
      return { ok: false };
    }
    const revBeforeResume = session.topologyRevision;
    session.pauseResumeInFlight = true;
    try {
      await session.handle.sendCommand({ type: "resume" });
    } catch (error) {
      session.pauseResumeInFlight = false;
      await this.handleCommandKillFailure(session, "恢复录屏失败", error);
      return { ok: false };
    }
    session.pauseResumeInFlight = false;
    if (this.disposed || this.activeSession !== session) {
      return { ok: false };
    }

    const usesVirtualDesktopCapture =
      this.backend.getCapabilities?.().supportsWindowCapture === false;
    // If display topology changed while resume() was spawning the new capture segment,
    // immediately abort/pause the newly spawned segment so stale virtual-desktop coordinates
    // can never keep capturing across displays.
    if (session.topologyRevision !== revBeforeResume) {
      const target = session.target;
      const liveDisplay =
        target.kind === "region" || target.kind === "fullscreen"
          ? (this.host.getDisplays().find((d) => d.id === target.displayId) ?? null)
          : null;
      const outOfBounds =
        target.kind === "region" &&
        liveDisplay !== null &&
        (target.localRect.x < -1 ||
          target.localRect.y < -1 ||
          target.localRect.x + target.localRect.width > liveDisplay.bounds.width + 1 ||
          target.localRect.y + target.localRect.height > liveDisplay.bounds.height + 1);
      if (
        (target.kind === "region" || target.kind === "fullscreen") &&
        (!liveDisplay || outOfBounds)
      ) {
        const stopRes = await this.stop();
        this.emitToast({
          id: "recording-display-topology-changed",
          tone: stopRes.ok ? "warning" : "error",
          title: !liveDisplay
            ? "目标显示器已断开，已自动停止录屏"
            : "屏幕分辨率变化导致选区越界，已自动停止录屏",
          detail: stopRes.ok
            ? "已避免跨屏误录并保存当前内容"
            : (stopRes.error ?? "录屏封装未完成，原始分段已保留供恢复"),
          durationMs: 4_500,
        });
        return { ok: false };
      }
      if (usesVirtualDesktopCapture) {
        session.pauseResumeInFlight = true;
        try {
          await session.handle.sendCommand({ type: "pause" });
          session.pauseResumeInFlight = false;
          if (this.currentPhase() === "recording") {
            this.dispatch({ type: "PAUSE", reason: "user", nowMs: this.now() });
            this.startPauseGuardTimers();
            this.broadcastState();
          }
          this.emitToast({
            id: "recording-display-topology-changed",
            tone: "warning",
            title: "检测到显示器排列变化，已自动暂停录屏",
            detail: "已停止旧坐标采集以避免跨屏误录，确认位置后可继续录制",
            durationMs: 4_500,
          });
        } catch (pauseErr) {
          session.pauseResumeInFlight = false;
          await this.handleCommandKillFailure(
            session,
            "显示器配置变更，无法终止旧坐标录屏进程",
            pauseErr,
          );
          if (this.activeSession !== session) {
            return { ok: false };
          }
          const stopRes = await this.stop();
          this.emitToast({
            id: "recording-display-topology-changed",
            tone: stopRes.ok ? "warning" : "error",
            title: "检测到显示器排列变化，已自动停止录屏",
            detail: stopRes.ok
              ? "已避免跨屏误录并保存当前内容"
              : (stopRes.error ?? "录屏封装未完成，原始分段已保留供恢复"),
            durationMs: 4_500,
          });
        }
        return { ok: false };
      }
    }

    const phaseAfterSend = this.currentPhase();
    const refreshActiveBorder = (): void => {
      if (session.target.kind === "region" || session.target.kind === "fullscreen") {
        const liveDisplay = this.findDisplayForTarget(session.target);
        if (liveDisplay) {
          session.targetDisplaySnapshot = {
            id: liveDisplay.id,
            bounds: { ...liveDisplay.bounds },
            scaleFactor: liveDisplay.scaleFactor,
          };
        }
        const rect = this.resolveTargetGlobalRect(session.target, liveDisplay);
        if (rect) {
          this.host.showBorderWindow(rect, this.getStateSnapshot());
        }
      }
    };
    if (phaseAfterSend === "recording") {
      refreshActiveBorder();
      return { ok: true };
    }
    if (phaseAfterSend !== "paused") {
      return { ok: false };
    }
    this.clearPauseGuardTimers();
    this.dispatch({ type: "RESUME" });
    refreshActiveBorder();
    this.broadcastState();
    return { ok: true };
  }

  async toggleMicMute(muted?: boolean): Promise<{ ok: boolean; muted: boolean }> {
    const nextMuted = muted ?? !this.state.audio.micMuted;
    if (this.activeSession && (this.state.phase === "recording" || this.state.phase === "paused")) {
      try {
        await this.activeSession.handle.sendCommand({
          type: "set-mic-muted",
          muted: nextMuted,
        });
      } catch (error) {
        this.emitToast({
          tone: "warning",
          title: "无法切换麦克风静音",
          detail: error instanceof Error ? error.message : "当前平台不支持录制中动态静音",
        });
        return { ok: false, muted: this.state.audio.micMuted };
      }
    }
    this.dispatch({ type: "TOGGLE_MIC_MUTE", muted: nextMuted });
    this.broadcastState();
    return { ok: true, muted: this.state.audio.micMuted };
  }

  async toggleSysAudioMute(muted?: boolean): Promise<{ ok: boolean; muted: boolean }> {
    const nextMuted = muted ?? !this.state.audio.sysAudioMuted;
    if (this.activeSession && (this.state.phase === "recording" || this.state.phase === "paused")) {
      try {
        await this.activeSession.handle.sendCommand({
          type: "set-sys-audio-muted",
          muted: nextMuted,
        });
      } catch (error) {
        this.emitToast({
          tone: "warning",
          title: "无法切换系统声音静音",
          detail: error instanceof Error ? error.message : "当前平台不支持录制中动态静音",
        });
        return { ok: false, muted: this.state.audio.sysAudioMuted };
      }
    }
    this.dispatch({ type: "TOGGLE_SYS_AUDIO_MUTE", muted: nextMuted });
    this.broadcastState();
    return { ok: true, muted: this.state.audio.sysAudioMuted };
  }

  async stop(): Promise<{ ok: boolean; item?: CaptureItemSummary; error?: string }> {
    if (this.state.phase !== "recording" && this.state.phase !== "paused") {
      return { ok: false, error: "当前没有进行中的录屏" };
    }
    const session = this.activeSession;
    if (!session) {
      if (
        this.restartInFlight ||
        (this.launchingGeneration !== null && this.launchingGeneration === this.launchGeneration)
      ) {
        const generation = ++this.launchGeneration;
        this.launchingGeneration = null;
        const inFlightAbort = this.pendingAbortPromise;
        const inFlightLaunch = this.pendingLaunchWork;
        this.abortPendingLaunch();
        this.clearActiveRecordingTimers();
        this.unregisterDynamicShortcuts();
        this.host.hideBorderWindow();
        this.host.hideHud();
        let killFailedError: string | null = null;
        if (inFlightAbort) {
          const abortRes = await inFlightAbort.catch(() => ({
            ok: false as const,
            error: "无法终止当前录屏进程，已保留暂存目录",
          }));
          if (!abortRes.ok) {
            killFailedError = abortRes.error ?? "无法终止当前录屏进程，已保留暂存目录";
          }
        }
        if (inFlightLaunch && this.backend.reapLingeringProcesses) {
          const launchRes = await inFlightLaunch;
          if (launchRes.killFailed) {
            killFailedError = launchRes.error ?? "无法终止启动中的录屏子进程，已保留暂存目录";
          }
        }
        if (!killFailedError) {
          const lingeringCheck = await this.ensureNoLingeringProcesses();
          if (!lingeringCheck.ok) {
            killFailedError = lingeringCheck.error ?? "无法终止启动中的录屏子进程，已保留暂存目录";
          }
        }
        if (this.disposed || this.launchGeneration !== generation) {
          return { ok: false, error: killFailedError ?? "录屏尚未完成启动，已取消录制" };
        }
        if (killFailedError) {
          this.dispatch({ type: "FAIL", message: killFailedError });
          this.broadcastState();
          this.emitToast({
            tone: "error",
            title: "停止录屏失败",
            detail: killFailedError,
            durationMs: 5_000,
          });
          return { ok: false, error: killFailedError };
        }
        this.dispatch({ type: "DISCARD" });
        this.broadcastState();
        return { ok: false, error: "录屏尚未完成启动，已取消录制" };
      }
      return { ok: false, error: "录屏正在停止中" };
    }
    if (session.stopping) {
      return { ok: false, error: "录屏正在停止中" };
    }

    session.stopping = true;
    this.clearActiveRecordingTimers();
    this.unregisterDynamicShortcuts();
    this.host.hideBorderWindow();
    this.host.hideHud();
    this.dispatch({ type: "STOP" });
    this.finalizingProgress = null;
    this.broadcastState();

    const finalizeWork = this.stopAndFinalizeSession(session);
    this.finalizingPromise = finalizeWork;

    try {
      const item = await finalizeWork;
      if (!item) {
        return { ok: false, error: this.state.lastError ?? "录屏封装失败" };
      }
      return { ok: true, item };
    } finally {
      if (this.finalizingPromise === finalizeWork) {
        this.finalizingPromise = null;
      }
    }
  }

  async restart(): Promise<{ ok: boolean; error?: string }> {
    if (this.state.phase !== "recording" && this.state.phase !== "paused") {
      return { ok: false, error: "当前没有进行中的录屏" };
    }
    if (this.teardownInFlight || this.restartInFlight) {
      return { ok: false, error: "正在重置录屏会话，请稍候" };
    }
    this.restartInFlight = true;
    try {
      const generation = ++this.launchGeneration;
      const inFlightLaunch = this.pendingLaunchWork;
      this.abortPendingLaunch();
      const existing = this.activeSession;
      this.clearActiveRecordingTimers();
      this.unregisterDynamicShortcuts();
      this.host.hideBorderWindow();
      this.host.hideHud();

      let abortResult: { readonly ok: boolean; readonly error?: string } = { ok: true };
      if (existing) {
        this.teardownInFlight = true;
        this.pendingAbortSession = existing;
        const abortWork = this.abortHelperSession(existing);
        this.pendingAbortPromise = abortWork;
        try {
          abortResult = await abortWork;
        } finally {
          if (this.pendingAbortPromise === abortWork) {
            this.pendingAbortPromise = null;
          }
          if (this.pendingAbortSession === existing) {
            this.pendingAbortSession = null;
          }
          this.teardownInFlight = false;
        }
      } else if (inFlightLaunch) {
        this.teardownInFlight = true;
        try {
          if (this.backend.reapLingeringProcesses) {
            const launchRes = await inFlightLaunch;
            if (launchRes.killFailed) {
              abortResult = {
                ok: false,
                error: launchRes.error ?? "无法终止启动中的录屏子进程，已取消重新录制",
              };
            }
          } else {
            const launchRes = await this.raceWithTimeout(inFlightLaunch, 1_200);
            if (!launchRes || launchRes.killFailed) {
              abortResult = {
                ok: false,
                error: launchRes?.error ?? "无法终止启动中的录屏子进程，已取消重新录制",
              };
            }
          }
        } finally {
          this.teardownInFlight = false;
        }
      }
      if (abortResult.ok) {
        abortResult = await this.ensureNoLingeringProcesses();
      }

      if (!abortResult.ok) {
        const error = abortResult.error ?? "无法终止当前录屏进程，已取消重新录制";
        if (!this.disposed && this.launchGeneration === generation) {
          this.dispatch({ type: "FAIL", message: error });
          this.broadcastState();
          this.emitToast({
            tone: "error",
            title: "无法重新录制",
            detail: error,
            durationMs: 5_000,
          });
        }
        return { ok: false, error };
      }

      if (
        this.disposed ||
        this.launchGeneration !== generation ||
        (this.state.phase !== "recording" && this.state.phase !== "paused")
      ) {
        return { ok: false, error: "重新录制已取消" };
      }

      const nextSessionId = randomUUID();
      const nextState = this.dispatch({
        type: "RESTART",
        sessionId: nextSessionId,
        nowMs: this.now(),
      });
      this.lowDiskWarnedThisSession = false;
      this.gifDurationWarnedThisSession = false;

      if (nextState.phase === "countdown") {
        this.broadcastState();
        let shownCountdownOverlay = false;
        try {
          shownCountdownOverlay = await this.presentMotionOverlay(
            nextSessionId,
            nextState.target,
            this.preferencesStore.get(),
            false,
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : "重录倒计时覆盖层准备失败";
          if (this.state.sessionId === nextSessionId) {
            this.host.hideOverlay(nextSessionId);
            this.dispatch({ type: "FAIL", message });
            this.broadcastState();
          }
          this.emitToast({ tone: "error", title: "重新录制失败", detail: message });
          return { ok: false, error: message };
        }
        const current = this.getStateSnapshot();
        if (
          this.disposed ||
          this.launchGeneration !== generation ||
          current.phase !== "countdown" ||
          current.sessionId !== nextSessionId
        ) {
          if (
            shownCountdownOverlay &&
            current.phase !== "selecting" &&
            current.phase !== "countdown"
          ) {
            this.host.hideOverlay(nextSessionId);
          }
          return { ok: true };
        }
        this.broadcastState();
        this.startCountdownLoop();
        return { ok: true };
      }

      const launched = await this.launchHelperRecording();
      return { ok: launched.ok, ...(launched.error ? { error: launched.error } : {}) };
    } finally {
      this.restartInFlight = false;
    }
  }

  async discard(
    force = false,
    confirmContext?: RecordingDiscardConfirmContext,
  ): Promise<{
    ok: boolean;
    needsConfirm?: boolean;
    confirmExpiresAtMs?: number;
    error?: string;
  }> {
    const isExplicitConfirm = confirmContext !== undefined && confirmContext.armOnly !== true;
    const isArmOnly = confirmContext?.armOnly === true;
    const currentNow = this.now();

    // P2-1: Validate explicit confirmation context BEFORE handling selecting/arranging/countdown
    // so an expired or cross-session confirmation click can NEVER cancel a new session's setup.
    let confirmedByContext = false;
    if (isExplicitConfirm) {
      if (this.state.phase !== "recording" && this.state.phase !== "paused") {
        return { ok: false, error: "放弃录屏确认已过期或会话已切换" };
      }
      const expectedSessionId = confirmContext.sessionId;
      const expectedExpiresAtMs = confirmContext.expiresAtMs;
      const activeExpiresAtMs = this.state.discardConfirmExpiresAtMs;
      const sessionMatches =
        typeof expectedSessionId === "string" &&
        expectedSessionId.length > 0 &&
        this.state.sessionId === expectedSessionId;
      const windowStillValid =
        typeof expectedExpiresAtMs === "number" &&
        Number.isFinite(expectedExpiresAtMs) &&
        activeExpiresAtMs !== null &&
        isDiscardConfirmationActive(activeExpiresAtMs, currentNow) &&
        currentNow <= expectedExpiresAtMs &&
        expectedExpiresAtMs === activeExpiresAtMs;
      if (!sessionMatches || !windowStillValid) {
        return { ok: false, error: "放弃录屏确认已过期或会话已切换" };
      }
      confirmedByContext = true;
    }

    if (this.state.phase === "selecting") {
      await this.cancelSelection();
      return { ok: true };
    }
    if (this.state.phase === "arranging") {
      await this.cancelArranging();
      return { ok: true };
    }
    if (this.state.phase === "countdown") {
      this.cancelCountdown();
      return { ok: true };
    }
    if (this.state.phase !== "recording" && this.state.phase !== "paused") {
      return { ok: false };
    }

    if (
      !force &&
      !confirmedByContext &&
      requiresDiscardConfirmation(this.state.elapsedMs) &&
      (isArmOnly || !isDiscardConfirmationActive(this.state.discardConfirmExpiresAtMs, currentNow))
    ) {
      const confirmExpiresAtMs = currentNow + RECORDING_LIMITS.discardConfirmWindowMs;
      this.dispatch({ type: "ARM_DISCARD_CONFIRM", expiresAtMs: confirmExpiresAtMs });
      this.broadcastState();
      const discardAccel =
        this.host.getDynamicHotkeys?.().discard ?? RECORDING_DYNAMIC_HOTKEYS.discard;
      this.emitToast({
        id: "discard-confirm",
        tone: "warning",
        title: "确认放弃本次录屏？",
        detail: `不会保存本次内容 · 点击确认或再按 ${formatShortcutLabel(discardAccel, process.platform)}`,
        action: { id: "confirm-discard", label: "确认放弃" },
        durationMs: RECORDING_LIMITS.discardConfirmWindowMs,
        ...(this.state.sessionId ? { sessionId: this.state.sessionId } : {}),
        expiresAtMs: confirmExpiresAtMs,
      });
      return { ok: false, needsConfirm: true, confirmExpiresAtMs };
    }

    const generation = ++this.launchGeneration;
    const inFlightLaunch = this.pendingLaunchWork;
    const inFlightLaunchStart = this.pendingLaunchStartSettled;
    this.abortPendingLaunch();
    const session = this.activeSession;
    this.clearActiveRecordingTimers();
    this.unregisterDynamicShortcuts();
    this.host.hideBorderWindow();
    this.host.hideHud();

    let abortResult: {
      readonly ok: boolean;
      readonly cleanupFailed?: boolean;
      readonly error?: string;
    } = { ok: true };
    if (session) {
      this.teardownInFlight = true;
      this.pendingAbortSession = session;
      const abortWork = this.abortHelperSession(session);
      this.pendingAbortPromise = abortWork;
      try {
        abortResult = await abortWork;
      } finally {
        if (this.pendingAbortPromise === abortWork) {
          this.pendingAbortPromise = null;
        }
        if (this.pendingAbortSession === session) {
          this.pendingAbortSession = null;
        }
        this.teardownInFlight = false;
      }
    } else if (this.pendingAbortPromise) {
      abortResult = await this.pendingAbortPromise;
    } else if (inFlightLaunch) {
      let shouldAwaitLaunch =
        Boolean(this.backend.reapLingeringProcesses) || inFlightLaunchStart === null;
      if (!shouldAwaitLaunch && inFlightLaunchStart) {
        let settleTimer: ReturnType<typeof setTimeout> | null = null;
        shouldAwaitLaunch = await Promise.race([
          inFlightLaunchStart.then(() => true),
          new Promise<boolean>((resolve) => {
            settleTimer = globalThis.setTimeout(() => resolve(false), 25);
          }),
        ]);
        if (settleTimer !== null) {
          globalThis.clearTimeout(settleTimer);
        }
      }
      if (shouldAwaitLaunch) {
        this.teardownInFlight = true;
        try {
          const launchRes = await inFlightLaunch;
          if (launchRes.killFailed) {
            abortResult = {
              ok: false,
              error: launchRes.error ?? "无法终止启动中的录屏子进程，已保留暂存目录",
            };
          } else if (launchRes.cleanupFailed) {
            abortResult = {
              ok: true,
              cleanupFailed: true,
              error: launchRes.error ?? "录屏已放弃，但暂存目录仍被占用，已标记清理并将自动重试",
            };
          }
        } finally {
          this.teardownInFlight = false;
        }
      }
    }
    if (abortResult.ok) {
      const lingeringRes = await this.ensureNoLingeringProcesses();
      if (!lingeringRes.ok) {
        abortResult = lingeringRes;
      }
    }

    if (!abortResult.ok) {
      const error = abortResult.error ?? "无法终止当前录屏进程，已保留暂存目录";
      if (!this.disposed && this.launchGeneration === generation) {
        this.dispatch({ type: "FAIL", message: error });
        this.broadcastState();
        this.emitToast({
          tone: "error",
          title: "放弃录屏失败",
          detail: error,
          durationMs: 5_000,
        });
      }
      return { ok: false, error };
    }

    if (this.disposed || this.launchGeneration !== generation) {
      return abortResult.cleanupFailed
        ? { ok: false, error: abortResult.error ?? "暂存目录清理失败" }
        : { ok: true };
    }
    if (this.state.phase === "recording" || this.state.phase === "paused") {
      this.dispatch({ type: "DISCARD" });
      this.broadcastState();
    }
    if (abortResult.cleanupFailed) {
      const cleanupError =
        abortResult.error ?? "录屏已放弃，但暂存目录仍被占用，已标记清理并将自动重试";
      this.emitToast({
        tone: "warning",
        title: "录屏已放弃，暂存文件清理失败",
        detail: cleanupError,
        durationMs: 4_500,
      });
      return { ok: false, error: cleanupError };
    }
    return { ok: true };
  }

  clearDiscardConfirm(context?: {
    readonly sessionId?: string;
    readonly expiresAtMs?: number;
  }): void {
    if (this.state.discardConfirmExpiresAtMs === null) {
      return;
    }
    if (context !== undefined) {
      if (
        this.state.sessionId !== null &&
        (typeof context.sessionId !== "string" || context.sessionId !== this.state.sessionId)
      ) {
        return;
      }
      if (
        typeof context.expiresAtMs !== "number" ||
        !Number.isFinite(context.expiresAtMs) ||
        context.expiresAtMs !== this.state.discardConfirmExpiresAtMs
      ) {
        return;
      }
    }
    this.dispatch({ type: "CLEAR_DISCARD_CONFIRM" });
    this.broadcastState();
  }

  async handleDisplayTopologyChanged(): Promise<void> {
    if (this.state.phase === "selecting") {
      await this.cancelSelection();
    } else if (this.state.phase === "countdown") {
      const countdownSessionId = this.state.sessionId ?? undefined;
      this.cancelCountdown();
      this.host.hideOverlay(countdownSessionId);
      this.host.releaseBridgedScreenshotFrames();
      this.dispatch({ type: "DISCARD" });
      this.broadcastState();
    } else if (this.state.phase === "arranging") {
      await this.cancelArranging();
    } else if (this.state.phase === "recording" || this.state.phase === "paused") {
      const session = this.activeSession;
      if (!session) {
        if (
          this.restartInFlight ||
          (this.launchingGeneration !== null && this.launchingGeneration === this.launchGeneration)
        ) {
          const generation = ++this.launchGeneration;
          this.launchingGeneration = null;
          const inFlightAbort = this.pendingAbortPromise;
          const inFlightLaunch = this.pendingLaunchWork;
          this.abortPendingLaunch();
          this.clearActiveRecordingTimers();
          this.unregisterDynamicShortcuts();
          this.host.hideBorderWindow();
          this.host.hideHud();
          let killFailedError: string | null = null;
          if (inFlightAbort) {
            const abortRes = await inFlightAbort.catch(() => ({
              ok: false as const,
              error: "无法终止当前录屏进程，已保留暂存目录",
            }));
            if (!abortRes.ok) {
              killFailedError = abortRes.error ?? "无法终止当前录屏进程，已保留暂存目录";
            }
          }
          if (inFlightLaunch && this.backend.reapLingeringProcesses) {
            const launchRes = await inFlightLaunch;
            if (launchRes.killFailed) {
              killFailedError = launchRes.error ?? "无法终止启动中的录屏子进程，已保留暂存目录";
            }
          }
          if (!killFailedError) {
            const lingeringCheck = await this.ensureNoLingeringProcesses();
            if (!lingeringCheck.ok) {
              killFailedError =
                lingeringCheck.error ?? "无法终止启动中的录屏子进程，已保留暂存目录";
            }
          }
          if (this.disposed || this.launchGeneration !== generation) {
            return;
          }
          if (killFailedError) {
            this.dispatch({ type: "FAIL", message: killFailedError });
            this.broadcastState();
            this.emitToast({
              id: "recording-display-topology-changed",
              tone: "error",
              title: "显示器配置变更，无法终止录屏进程",
              detail: killFailedError,
              durationMs: 5_000,
            });
            return;
          }
          this.dispatch({ type: "DISCARD" });
          this.broadcastState();
          this.emitToast({
            id: "recording-display-topology-changed",
            tone: "warning",
            title: "检测到显示器配置变更",
            detail: "已取消启动中的录屏，请重新开始",
            durationMs: 4_000,
          });
        }
        return;
      }
      if (session.stopping || session.aborting) {
        return;
      }
      const target = session.target;
      if (target.kind !== "region" && target.kind !== "fullscreen") {
        return;
      }

      const nextDisplay = this.host.getDisplays().find((d) => d.id === target.displayId) ?? null;
      const prevDisplay = session.targetDisplaySnapshot;

      if (!nextDisplay) {
        session.topologyRevision += 1;
        const stopRes = await this.stop();
        this.emitToast({
          id: "recording-display-topology-changed",
          tone: stopRes.ok ? "warning" : "error",
          title: "目标显示器已断开，已自动停止录屏",
          detail: stopRes.ok
            ? "已保存当前已录制内容"
            : (stopRes.error ?? "录屏封装未完成，原始分段已保留供恢复"),
          durationMs: 4_500,
        });
        return;
      }

      if (target.kind === "region") {
        const { x, y, width, height } = target.localRect;
        const outOfBounds =
          x < -1 ||
          y < -1 ||
          x + width > nextDisplay.bounds.width + 1 ||
          y + height > nextDisplay.bounds.height + 1;
        if (outOfBounds) {
          session.topologyRevision += 1;
          const stopRes = await this.stop();
          this.emitToast({
            id: "recording-display-topology-changed",
            tone: stopRes.ok ? "warning" : "error",
            title: "屏幕分辨率变化导致选区越界，已自动停止录屏",
            detail: stopRes.ok
              ? "已避免跨屏误录并保存当前内容"
              : (stopRes.error ?? "录屏封装未完成，原始分段已保留供恢复"),
            durationMs: 4_500,
          });
          return;
        }
      }

      const scaleChanged =
        prevDisplay !== null && nextDisplay.scaleFactor !== prevDisplay.scaleFactor;
      const fullscreenSizeChanged =
        target.kind === "fullscreen" &&
        prevDisplay !== null &&
        (nextDisplay.bounds.width !== prevDisplay.bounds.width ||
          nextDisplay.bounds.height !== prevDisplay.bounds.height);
      const originChanged =
        prevDisplay !== null &&
        (nextDisplay.bounds.x !== prevDisplay.bounds.x ||
          nextDisplay.bounds.y !== prevDisplay.bounds.y);
      const usesVirtualDesktopCapture =
        this.backend.getCapabilities?.().supportsWindowCapture === false;

      if (usesVirtualDesktopCapture && (scaleChanged || fullscreenSizeChanged)) {
        session.topologyRevision += 1;
        const stopRes = await this.stop();
        this.emitToast({
          id: "recording-display-topology-changed",
          tone: stopRes.ok ? "warning" : "error",
          title: "目标显示器分辨率或缩放变化，已自动停止录屏",
          detail: stopRes.ok
            ? "已避免画面错位并保存当前内容"
            : (stopRes.error ?? "录屏封装未完成，原始分段已保留供恢复"),
          durationMs: 4_500,
        });
        return;
      }

      if (originChanged) {
        session.topologyRevision += 1;
        session.targetDisplaySnapshot = {
          id: nextDisplay.id,
          bounds: { ...nextDisplay.bounds },
          scaleFactor: nextDisplay.scaleFactor,
        };
        if (target.kind === "region" || target.kind === "fullscreen") {
          const updatedRect = this.resolveTargetGlobalRect(target, nextDisplay);
          if (updatedRect) {
            this.host.showBorderWindow(updatedRect, this.getStateSnapshot());
          }
        }
        if (usesVirtualDesktopCapture) {
          if (this.state.phase === "paused" && session.pauseResumeInFlight) {
            // Abort any in-flight resume() segment spawn started with stale pre-shift coordinates.
            try {
              await session.handle.sendCommand({ type: "pause" });
              this.emitToast({
                id: "recording-display-topology-changed",
                tone: "warning",
                title: "检测到显示器排列变化，已保持暂停状态",
                detail: "已中止旧坐标恢复以避免跨屏误录，确认位置后可重新继续",
                durationMs: 4_500,
              });
            } catch (pauseErr) {
              await this.handleCommandKillFailure(
                session,
                "检测到显示器排列变化，中止旧坐标恢复失败",
                pauseErr,
              );
              if (this.activeSession !== session) {
                return;
              }
              session.handle.kill();
              const stopRes = await this.stop();
              const errDetail =
                pauseErr instanceof Error
                  ? pauseErr.message
                  : (stopRes.error ?? "旧坐标录屏子进程中止失败，已强制终止会话");
              this.emitToast({
                id: "recording-display-topology-changed",
                tone: "error",
                title: "检测到显示器排列变化，中止旧坐标恢复失败",
                detail: errDetail,
                durationMs: 5_000,
              });
            }
          } else if (this.state.phase === "recording") {
            const paused = await this.pause("user");
            if (paused.ok) {
              this.emitToast({
                id: "recording-display-topology-changed",
                tone: "warning",
                title: "检测到显示器排列变化，已自动暂停录屏",
                detail: "已停止旧坐标采集以避免跨屏误录，确认位置后可继续录制",
                durationMs: 4_500,
              });
            } else if (this.activeSession === session && this.state.phase === "recording") {
              const stopRes = await this.stop();
              this.emitToast({
                id: "recording-display-topology-changed",
                tone: stopRes.ok ? "warning" : "error",
                title: "检测到显示器排列变化，已自动停止录屏",
                detail: stopRes.ok
                  ? "已避免跨屏误录并保存当前内容"
                  : (stopRes.error ?? "录屏封装未完成，原始分段已保留供恢复"),
                durationMs: 4_500,
              });
            }
          }
        }
      }
      return;
    } else {
      return;
    }
    this.emitToast({
      id: "recording-display-topology-changed",
      tone: "info",
      title: "检测到显示器配置变更",
      detail: "已取消当前选区，请重新框选录屏区域",
      durationMs: 3_500,
    });
  }

  async retakeLastTarget(
    itemId?: string,
  ): Promise<{ ok: boolean; needsPermission?: boolean; error?: string }> {
    if (this.retakeInFlight) {
      return { ok: false, error: "正在准备同选区重录，请稍候" };
    }
    if (this.state.phase !== "idle" && this.state.phase !== "failed") {
      return { ok: false, error: "当前已有录屏任务正在运行" };
    }

    this.retakeInFlight = true;
    let fallbackToSelection = false;
    let sessionId: string | null = null;
    let retakeResult: { ok: boolean; needsPermission?: boolean; error?: string } | null = null;
    try {
      const lingeringCheck = await this.ensureNoLingeringProcesses();
      if (!lingeringCheck.ok) {
        this.emitToast({
          tone: "error",
          title: "无法开始同选区重录",
          detail: lingeringCheck.error ?? "上一次录屏子进程尚未退出",
          durationMs: 5_000,
        });
        return { ok: false, error: lingeringCheck.error };
      }

      let rawTarget: RecordingTarget | null = null;
      if (typeof itemId === "string" && itemId.length > 0) {
        const item = this.libraryStore.getItem(itemId);
        rawTarget = item?.recordingTarget ?? null;
        if (!rawTarget) {
          this.emitToast({
            tone: "info",
            title: "该录屏未记录原始选区",
            detail: "已切换为重新框选录制区域",
            durationMs: 3_500,
          });
          fallbackToSelection = true;
        }
      } else {
        rawTarget = this.state.lastSelection;
        if (!rawTarget) {
          fallbackToSelection = true;
        }
      }

      if (!fallbackToSelection && rawTarget) {
        // Run all preflight checks BEFORE hiding review/studio window or presenting motion overlay
        const screenPermission = this.host.getScreenPermission();
        if (screenPermission !== "granted") {
          this.host.openScreenPermissionGuide();
          return {
            ok: false,
            needsPermission: true,
            error: "需要 macOS「屏幕录制」权限才能开始录屏",
          };
        }

        if (!this.backend.isAvailable()) {
          const error = this.getBackendUnavailableMessage("录屏组件不可用");
          this.emitToast({ tone: "error", title: "无法开始录屏", detail: error });
          return { ok: false, error };
        }

        if (
          rawTarget.kind === "window" &&
          this.backend.getCapabilities?.().supportsWindowCapture === false
        ) {
          const error = "当前平台暂不支持防遮挡单窗口录屏，请选择区域或全屏录屏";
          this.emitToast({ tone: "warning", title: "不支持单窗口录屏", detail: error });
          return { ok: false, error };
        }

        this.lowDiskWarnedThisSession = false;
        const diskCheck = await this.checkDiskBeforeStart();
        if (!diskCheck.ok) {
          return diskCheck;
        }

        const displays = this.host.getDisplays();
        let resolvedTarget: RecordingTarget = rawTarget;

        if (rawTarget.kind === "window") {
          let windowsListFailed = false;
          const windows = await this.host.listWindows().catch(() => {
            windowsListFailed = true;
            return [] as readonly WindowSnapTarget[];
          });
          let matchedWindow = windows.find((win) => win.windowId === rawTarget.windowId);
          let foundOnOtherSpace = false;

          if (!matchedWindow && this.host.findWindowById) {
            const probed = await this.host
              .findWindowById(rawTarget.windowId)
              .catch(() => undefined);
            if (probed) {
              matchedWindow = probed;
              foundOnOtherSpace = true;
            } else if (probed === undefined) {
              windowsListFailed = true;
            }
          }

          if (!matchedWindow) {
            this.emitToast({
              tone: "info",
              title: windowsListFailed ? "暂时无法检测目标窗口状态" : "上次录制的目标窗口已关闭",
              detail: "已切换为重新框选录制区域",
              durationMs: 4_000,
            });
            fallbackToSelection = true;
          } else {
            if (foundOnOtherSpace) {
              this.emitToast({
                tone: "info",
                title: "目标窗口位于其他桌面",
                detail: "已直接复用该窗口开始重录",
                durationMs: 3_500,
              });
            }
            const centerX = matchedWindow.bounds.x + matchedWindow.bounds.width / 2;
            const centerY = matchedWindow.bounds.y + matchedWindow.bounds.height / 2;
            const matchedDisplay =
              displays.find(
                (d) =>
                  centerX >= d.bounds.x &&
                  centerX < d.bounds.x + d.bounds.width &&
                  centerY >= d.bounds.y &&
                  centerY < d.bounds.y + d.bounds.height,
              ) ??
              displays.find((d) => d.id === rawTarget.displayId) ??
              displays[0];
            resolvedTarget = {
              ...rawTarget,
              displayId: matchedDisplay?.id ?? rawTarget.displayId,
              scaleFactor: matchedDisplay?.scaleFactor ?? rawTarget.scaleFactor,
              bounds: matchedWindow.bounds,
              appName: matchedWindow.appName || rawTarget.appName,
              windowTitle: matchedWindow.title || rawTarget.windowTitle,
            };
          }
        } else {
          const matchedDisplay = displays.find((d) => d.id === rawTarget.displayId);
          if (!matchedDisplay) {
            this.emitToast({
              tone: "info",
              title: "上次录制的显示器已断开连接",
              detail: "已切换为重新选择录制区域",
              durationMs: 4_000,
            });
            fallbackToSelection = true;
          } else if (rawTarget.kind === "fullscreen") {
            resolvedTarget = {
              ...rawTarget,
              scaleFactor: matchedDisplay.scaleFactor,
              bounds: matchedDisplay.bounds,
            };
          } else {
            const clampedRect = clampLocalRectToDisplay(
              rawTarget.localRect,
              matchedDisplay.bounds.width,
              matchedDisplay.bounds.height,
            );
            if (!clampedRect) {
              this.emitToast({
                tone: "info",
                title: "上次选区已超出当前屏幕范围",
                detail: "已切换为重新框选录制区域",
                durationMs: 4_000,
              });
              fallbackToSelection = true;
            } else {
              resolvedTarget = {
                ...rawTarget,
                localRect: clampedRect,
                scaleFactor: matchedDisplay.scaleFactor,
              };
            }
          }
        }

        if (fallbackToSelection) {
          retakeResult = null;
        } else {
          const prefs = await this.preferencesStore.load();
          await this.testMicStop();

          if (prefs.captureMicrophone) {
            const micPermission = await this.host.requestMicrophoneAccess();
            if (micPermission !== "granted") {
              this.emitToast({
                tone: "warning",
                title: "麦克风权限未授予",
                detail: "请在系统设置允许麦克风访问，或关闭麦克风后重试",
                action: { id: "open-settings", label: "前往设置" },
              });
              return {
                ok: false,
                needsPermission: true,
                error: "需要麦克风权限才能采集人声",
              };
            }
          }

          if (this.state.phase !== "idle" && this.state.phase !== "failed") {
            return { ok: false, error: "当前已有录屏任务正在运行" };
          }

          this.host.cancelActiveStillCapture?.();
          this.host.dismissPreviewChip();
          await this.host.hideRecordingReview?.();

          sessionId = randomUUID();
          this.dispatch({
            type: "START_SELECTION",
            sessionId,
            bridgedFromFrozenStill: false,
            initialTarget: resolvedTarget,
            format: prefs.format,
            fps: prefs.fps,
            countdownSeconds: prefs.countdownSeconds,
            audio: {
              captureSystemAudio: prefs.captureSystemAudio,
              captureMicrophone: prefs.captureMicrophone,
              microphoneDeviceId: prefs.microphoneDeviceId,
            },
            hudCollapsed: prefs.hudCollapsedByDefault,
          });
          this.broadcastState();

          if (prefs.countdownSeconds > 0) {
            const shown = await this.presentMotionOverlay(sessionId, resolvedTarget, prefs, false);
            const currentState = this.getStateSnapshot();
            if (currentState.sessionId !== sessionId || currentState.phase !== "selecting") {
              if (
                shown &&
                currentState.phase !== "selecting" &&
                currentState.phase !== "countdown"
              ) {
                this.host.hideOverlay(sessionId);
              }
              return { ok: false, error: "重录已取消" };
            }
          }

          const result = await this.begin({
            sessionId,
            target: resolvedTarget,
            format: prefs.format,
            fps: prefs.fps,
            countdownSeconds: prefs.countdownSeconds,
            audio: {
              captureSystemAudio: prefs.captureSystemAudio,
              captureMicrophone: prefs.captureMicrophone,
              microphoneDeviceId: prefs.microphoneDeviceId,
            },
          });
          if (!result.ok) {
            const supersededByActiveTransition = this.restartInFlight || this.teardownInFlight;
            if (!supersededByActiveTransition) {
              const hasLingering =
                this.lingeringSessions.size > 0 ||
                (this.backend.reapLingeringProcesses
                  ? !(await this.backend.reapLingeringProcesses(0).catch(() => false))
                  : false);
              const latestState = this.getStateSnapshot();
              if (
                !this.restartInFlight &&
                !this.teardownInFlight &&
                (latestState.sessionId === sessionId ||
                  (latestState.phase === "failed" && latestState.sessionId === null))
              ) {
                this.host.hideOverlay(sessionId);
                if (
                  latestState.phase !== "idle" &&
                  !(latestState.phase === "failed" && hasLingering)
                ) {
                  this.dispatch({ type: "RESET" });
                  this.broadcastState();
                }
              }
            }
          }
          retakeResult = result;
        }
      }
    } catch (error) {
      if (
        !this.restartInFlight &&
        !this.teardownInFlight &&
        sessionId !== null &&
        this.getStateSnapshot().sessionId === sessionId
      ) {
        this.host.hideOverlay(sessionId);
        const curPhase = this.getStateSnapshot().phase;
        if (curPhase !== "idle" && !(curPhase === "failed" && this.lingeringSessions.size > 0)) {
          this.dispatch({ type: "RESET" });
          this.broadcastState();
        }
      }
      const message = error instanceof Error ? error.message : "同选区重录失败";
      return { ok: false, error: message };
    } finally {
      this.retakeInFlight = false;
    }

    if (fallbackToSelection) {
      return this.startSelection();
    }
    return retakeResult ?? { ok: false, error: "同选区重录失败" };
  }

  hudMoveBy(dx: number, dy: number): void {
    this.host.moveHudBy(dx, dy);
  }

  async hudSetCollapsed(collapsed: boolean): Promise<void> {
    this.dispatch({ type: "SET_HUD_COLLAPSED", collapsed });
    const snapshot = this.getStateSnapshot();
    if (this.state.phase === "recording" || this.state.phase === "paused") {
      const target = this.state.target;
      const display = this.findDisplayForTarget(target);
      const workArea = display?.workArea ?? { x: 0, y: 0, width: 1440, height: 900 };
      const targetRect = this.resolveTargetGlobalRect(target, display);
      this.host.updateHudCollapsed(collapsed, snapshot, targetRect, workArea);
    }
    this.broadcastState();
  }

  async markHighlight(): Promise<{ ok: boolean }> {
    if (this.state.phase !== "recording" || !this.activeSession) {
      return { ok: false };
    }
    try {
      await this.activeSession.handle.sendCommand({ type: "mark-highlight" });
      this.emitToast({
        tone: "info",
        title: "已标记重点镜头",
        detail: "停录后将自动生成聚焦缩放段",
        durationMs: 1_800,
      });
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  async getVideoDocument(
    itemId: string,
    options?: { readonly strict?: boolean },
  ): Promise<{
    item: CaptureItemSummary;
    document: VideoProjectDocument;
    telemetry?: VideoTelemetryData;
    verifiedExportPath?: string;
    verifiedExportPreset?: VideoExportPreset;
    verifiedExportStale?: boolean;
  } | null> {
    return this.exportService.getVideoDocument(itemId, options);
  }

  async saveVideoDocument(
    itemId: string,
    document: VideoProjectDocument,
  ): Promise<{ ok: boolean; item?: CaptureItemSummary }> {
    return this.exportService.saveVideoDocument(itemId, document);
  }

  withExternalPathLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
    return this.exportService.withExternalPathLock(filePath, fn);
  }

  async exportVideo(request: VideoExportRequest): Promise<VideoExportResult> {
    return this.exportService.exportVideo(request);
  }

  cancelExport(jobId: string): { ok: boolean } {
    return this.exportService.cancelExport(jobId);
  }

  async runPreviewQuickExport(
    itemId: string,
    preset: "mp4-pr-10mb" | "gif-compact",
  ): Promise<void> {
    return this.exportService.runPreviewQuickExport(itemId, preset);
  }

  refreshExclusions(): void {
    if (
      !this.activeSession ||
      (this.state.phase !== "recording" && this.state.phase !== "paused")
    ) {
      return;
    }
    const exclusions = this.host.collectExclusionWindowIds(this.preferencesStore.get().excludePins);
    void this.activeSession.handle
      .sendCommand({ type: "update-exclusions", windowIds: exclusions })
      .catch(() => undefined);
  }

  async extractVideoFrame(
    itemId: string,
    timeMs: number,
    options: ExtractVideoFrameOptions = {},
  ): Promise<{ ok: boolean; item?: CaptureItemSummary; error?: string }> {
    return this.exportService.extractVideoFrame(itemId, timeMs, options);
  }

  async openQuickLook(itemId: string): Promise<{ ok: boolean; error?: string }> {
    return this.exportService.openQuickLook(itemId);
  }

  getLatestExportedPath(itemId: string): string | null {
    return this.exportService.getLatestExportedPath(itemId);
  }

  getLatestExportedDigest(itemId: string): string | undefined {
    return this.exportService.getLatestExportedDigest(itemId);
  }

  getLatestExportedFileHash(itemId: string): string | undefined {
    return this.exportService.getLatestExportedFileHash(itemId);
  }

  getLatestExportedPreset(itemId: string): VideoExportPreset | undefined {
    return this.exportService.getLatestExportedPreset(itemId);
  }

  async resolveVerifiedVideoMediaPath(
    itemId: string,
    variant?: StudioMediaDragVariant,
  ): Promise<string | null> {
    return this.exportService.resolveVerifiedVideoMediaPath(itemId, variant);
  }

  async copyVideoItem(itemId: string): Promise<{ ok: boolean }> {
    return this.exportService.copyVideoItem(itemId);
  }

  getTrackedExportPaths(): readonly string[] {
    return this.exportService.getTrackedExportPaths();
  }

  invalidateTimelinePreview(itemId: string): void {
    this.exportService.invalidateTimelinePreview(itemId);
  }

  pruneStaleCaches(): void {
    this.exportService.pruneStaleCaches();
  }

  async getVideoTimelinePreview(itemId: string): Promise<VideoTimelinePreview> {
    return this.exportService.getVideoTimelinePreview(itemId);
  }

  async listRecoverableRecordings(): Promise<readonly RecoverableRecordingInfo[]> {
    return this.recoveryService.listRecoverableRecordings();
  }

  async recoverRecording(recoverableId: string): Promise<{
    ok: boolean;
    item?: CaptureItemSummary;
    partial?: boolean;
    quarantinedPath?: string;
    error?: string;
  }> {
    return this.recoveryService.recoverRecording(recoverableId);
  }

  async discardRecoverableRecording(recoverableId: string): Promise<{ ok: boolean }> {
    return this.recoveryService.discardRecoverableRecording(recoverableId);
  }

  async flushForQuit(
    timeoutMs = 3_000,
  ): Promise<{ readonly ok: boolean; readonly remainingProcesses: boolean }> {
    const effectiveTimeoutMs = Math.max(1, Math.floor(timeoutMs));
    const hardDeadlineMs = Date.now() + effectiveTimeoutMs;
    const softMarginMs =
      effectiveTimeoutMs <= 100
        ? Math.min(20, Math.floor(effectiveTimeoutMs * 0.25))
        : Math.min(55, Math.floor(effectiveTimeoutMs * 0.12));
    const softDeadlineMs = Date.now() + Math.max(1, effectiveTimeoutMs - softMarginMs);
    const remainingMs = (): number => Math.max(0, softDeadlineMs - Date.now());
    const hardRemainingMs = (): number => Math.max(0, hardDeadlineMs - Date.now());
    const boundedWait = (capMs: number, reserveMs = 0): number =>
      Math.max(0, Math.min(capMs, remainingMs() - reserveMs));

    this.quitting = true;
    this.clearCountdownTimer();
    this.unregisterCountdownEscape();
    await this.testMicStop();

    this.exportService.cancelAllExports();

    if (this.activeFinalizingJob) {
      this.activeFinalizingJob.cancel();
      this.activeFinalizingJob = null;
    }

    const trackedHandles = new Map<RecordingSessionHandle, string>();
    const trackSession = (session: ActiveHelperSession | null): void => {
      if (session) {
        trackedHandles.set(session.handle, session.staging.stagingId);
      }
    };
    trackSession(this.activeSession);
    trackSession(this.pendingAbortSession);

    const killReserveMs = Math.min(Math.floor(effectiveTimeoutMs * 0.45), 900);
    const gracefulBudgetMs = boundedWait(Math.floor(effectiveTimeoutMs * 0.5), killReserveMs);
    let awaitedPendingAbort: Promise<{
      readonly ok: boolean;
      readonly cleanupFailed?: boolean;
      readonly error?: string;
    }> | null = null;

    if (
      this.state.phase === "selecting" ||
      this.state.phase === "arranging" ||
      this.state.phase === "countdown"
    ) {
      this.host.hideOverlay(this.state.sessionId ?? undefined);
      this.host.hideHud();
      this.host.hideBorderWindow();
      this.host.releaseBridgedScreenshotFrames();
      this.dispatch({ type: "RESET" });
      this.broadcastState();
    } else if (this.state.phase === "recording" || this.state.phase === "paused") {
      if (this.pendingAbortPromise) {
        const abortPromise = this.pendingAbortPromise;
        trackSession(this.pendingAbortSession);
        awaitedPendingAbort = abortPromise;
        if (gracefulBudgetMs > 0) {
          await this.raceWithTimeout(abortPromise, gracefulBudgetMs);
        }
      } else if (this.activeSession) {
        const stopPromise = this.stop().catch(() => ({ ok: false }));
        if (gracefulBudgetMs > 0) {
          await this.raceWithTimeout(stopPromise, gracefulBudgetMs);
        }
      } else if (this.pendingLaunchWork) {
        this.launchGeneration += 1;
        this.abortPendingLaunch();
        if (gracefulBudgetMs > 0) {
          await this.raceWithTimeout(this.pendingLaunchWork, gracefulBudgetMs);
        }
      }
    } else if (this.finalizingPromise) {
      if (gracefulBudgetMs > 0) {
        await this.raceWithTimeout(this.finalizingPromise, gracefulBudgetMs);
      }
    }

    trackSession(this.activeSession);
    trackSession(this.pendingAbortSession);

    if (this.pendingAbortPromise && this.pendingAbortPromise !== awaitedPendingAbort) {
      const abortPromise = this.pendingAbortPromise;
      const waitMs = boundedWait(250, Math.min(250, killReserveMs));
      if (waitMs > 0) {
        await this.raceWithTimeout(abortPromise, waitMs);
      }
      trackSession(this.pendingAbortSession);
    }
    let launchStillRunning = false;
    if (this.pendingLaunchWork) {
      this.launchGeneration += 1;
      this.abortPendingLaunch();
      const waitMs = boundedWait(250, Math.min(250, killReserveMs));
      const launchRes =
        waitMs > 0 ? await this.raceWithTimeout(this.pendingLaunchWork, waitMs) : null;
      if (launchRes === null || launchRes.killFailed) {
        launchStillRunning = true;
      }
    }

    let allHandlesExited = true;
    for (const [handle, stagingId] of trackedHandles.entries()) {
      if (await isRecordingHandleExited(handle)) {
        continue;
      }
      // Step 1: initial kill (SIGTERM on macOS / SIGKILL on Windows)
      handle.kill();
      const firstWaitMs = boundedWait(
        Math.min(250, Math.max(1, Math.floor(killReserveMs * 0.4))),
        Math.min(250, Math.floor(killReserveMs * 0.5)),
      );
      let exited =
        firstWaitMs > 0
          ? await this.raceWithTimeout(handle.waitForExit(), firstWaitMs)
          : (await isRecordingHandleExited(handle))
            ? { code: 0, signal: null }
            : null;
      if (!exited) {
        // Step 2: immediate escalation (SIGKILL on macOS / retry kill on Windows) within budget
        handle.kill();
        const secondWaitMs = boundedWait(
          Math.min(400, Math.max(1, Math.floor(killReserveMs * 0.6))),
          Math.min(120, Math.floor(effectiveTimeoutMs * 0.12)),
        );
        if (this.backend.reapLingeringProcesses) {
          const reapPromise = this.backend.reapLingeringProcesses(secondWaitMs).catch(() => false);
          exited =
            secondWaitMs > 0
              ? await this.raceWithTimeout(handle.waitForExit(), secondWaitMs)
              : (await isRecordingHandleExited(handle))
                ? { code: 0, signal: null }
                : null;
          if (!exited) {
            const settleWaitMs = boundedWait(
              60,
              Math.min(40, Math.floor(effectiveTimeoutMs * 0.08)),
            );
            if (settleWaitMs > 0) {
              await this.raceWithTimeout(reapPromise, settleWaitMs);
            }
          }
        } else if (secondWaitMs > 0) {
          exited = await this.raceWithTimeout(handle.waitForExit(), secondWaitMs);
        }
      }
      if (!exited) {
        allHandlesExited = false;
        this.registerLingeringSession(stagingId, handle);
      }
    }

    // If helper processes have already exited cleanly, spend the remaining quit budget letting
    // in-flight library finalization (`video.json` / `index.json` commit) or discard cleanup
    // finish instead of truncating it via `dispose()` / `app.exit(0)`.
    const reapReserveMs =
      this.lingeringSessions.size > 0 || this.backend.reapLingeringProcesses
        ? Math.min(40, Math.floor(effectiveTimeoutMs * 0.05))
        : 0;
    if (allHandlesExited && this.finalizingPromise) {
      const finalizeWaitMs = boundedWait(remainingMs(), reapReserveMs);
      if (finalizeWaitMs > 0) {
        await this.raceWithTimeout(this.finalizingPromise, finalizeWaitMs);
      }
    }
    if (allHandlesExited && this.pendingAbortPromise) {
      const abortWaitMs = boundedWait(remainingMs(), reapReserveMs);
      if (abortWaitMs > 0) {
        await this.raceWithTimeout(this.pendingAbortPromise, abortWaitMs);
      }
    }

    let allLingeringReaped = true;
    const finalReapBudgetMs = boundedWait(250, 0);
    const computeSafeReapWaitMs = (): number => {
      const hardCap = Math.max(0, hardRemainingMs() - 6);
      return finalReapBudgetMs > 0
        ? Math.min(finalReapBudgetMs, hardCap)
        : Math.max(0, hardCap - 2);
    };
    if (this.lingeringSessions.size > 0) {
      const reapWaitMs = computeSafeReapWaitMs();
      const reaped =
        reapWaitMs > 0
          ? await this.raceWithTimeout(this.reapLingeringSessions(reapWaitMs), reapWaitMs)
          : hardRemainingMs() > 6
            ? await this.raceWithTimeout(this.reapLingeringSessions(0), 1)
            : false;
      allLingeringReaped = reaped === true && this.lingeringSessions.size === 0;
    } else if (this.backend.reapLingeringProcesses) {
      const reapWaitMs = computeSafeReapWaitMs();
      const reaped =
        reapWaitMs > 0
          ? await this.raceWithTimeout(this.backend.reapLingeringProcesses(reapWaitMs), reapWaitMs)
          : hardRemainingMs() > 6
            ? await this.raceWithTimeout(this.backend.reapLingeringProcesses(0), 1)
            : false;
      allLingeringReaped = reaped === true;
    }

    if (allHandlesExited && allLingeringReaped && this.pendingStagingCleanups.size > 0) {
      const cleanupWaitMs = Math.min(remainingMs(), Math.max(0, hardRemainingMs() - 6));
      if (cleanupWaitMs > 0) {
        await this.raceWithTimeout(
          Promise.all(Array.from(this.pendingStagingCleanups.values())),
          cleanupWaitMs,
        );
      }
    }

    if (
      allHandlesExited &&
      allLingeringReaped &&
      this.pendingStagingCleanups.size === 0 &&
      this.failedStagingCleanups.size > 0
    ) {
      const retryWaitMs = Math.min(remainingMs(), Math.max(0, hardRemainingMs() - 6));
      if (retryWaitMs > 0) {
        const retryWork = Promise.all(
          Array.from(this.failedStagingCleanups, (stagingId) =>
            this.trackStagingDiscardCleanup(stagingId),
          ),
        );
        await this.raceWithTimeout(retryWork, retryWaitMs);
      }
    }

    const finalizationInFlight = this.finalizingPromise !== null;
    const abortInFlight = this.pendingAbortPromise !== null;
    const stagingCleanupInFlight = this.pendingStagingCleanups.size > 0;
    const stagingCleanupFailed = this.failedStagingCleanups.size > 0;
    const processesRemaining = !allHandlesExited || !allLingeringReaped || launchStillRunning;
    const allClean =
      !processesRemaining &&
      !finalizationInFlight &&
      !abortInFlight &&
      !stagingCleanupInFlight &&
      !stagingCleanupFailed;
    if (allClean) {
      if (this.state.phase !== "idle" && this.state.phase !== "failed") {
        this.dispatch({ type: "RESET" });
        this.broadcastState();
      }
      this.pendingAbortPromise = null;
      this.pendingAbortSession = null;
      this.pendingLaunchWork = null;
      this.teardownInFlight = false;
      this.dispose();
      return { ok: true, remainingProcesses: false };
    }

    // Either recording child processes are still alive OR library finalization / abort cleanup is
    // still writing to disk: cancel quit safely instead of stranding orphan processes or losing
    // an in-progress recording commit.
    this.quitting = false;
    if (
      processesRemaining &&
      this.lingeringSessions.size === 0 &&
      this.backend.reapLingeringProcesses
    ) {
      const backend = this.backend;
      this.lingeringSessions.add({
        stagingId: "backend-lingering",
        checkExited: (waitMs) => backend.reapLingeringProcesses?.(waitMs) ?? Promise.resolve(true),
      });
    }
    this.emitToast(
      processesRemaining
        ? {
            id: "quit-blocked-lingering",
            tone: "error",
            title: "仍有录屏子进程未能退出",
            detail: "为避免后台进程残留，已取消本次退出，请稍后重试",
            durationMs: 5_000,
          }
        : {
            id: "quit-blocked-finalizing",
            tone: "warning",
            title: "录屏保存或清理尚未完成",
            detail: "为避免录像丢失，已取消本次退出，请稍候重试",
            durationMs: 5_000,
          },
    );
    return { ok: false, remainingProcesses: true };
  }

  dispose(): void {
    this.disposed = true;
    this.launchGeneration += 1;
    this.abortPendingLaunch();
    this.pendingDowngradedWindow = null;
    this.clearCountdownTimer();
    this.clearActiveRecordingTimers();
    this.clearFinalizingChipTimer();
    this.unregisterDynamicShortcuts();
    this.unregisterCountdownEscape();
    void this.testMicStop();
    if (this.activeSession) {
      this.activeSession.unsubscribe();
      this.activeSession.handle.kill();
      this.activeSession = null;
    }
    this.exportService.cancelAllExports();
    if (this.activeFinalizingJob) {
      this.activeFinalizingJob.cancel();
      this.activeFinalizingJob = null;
    }
    this.host.hideBorderWindow();
    this.host.hideHud();
  }

  private currentPhase(): RecordingSessionState["phase"] {
    return this.state.phase;
  }

  private dispatch(event: RecordingSessionEvent): RecordingSessionState {
    this.state = transitionRecordingSession(this.state, event);
    return this.state;
  }

  private broadcastState(): void {
    this.host.broadcastState(this.getStateSnapshot());
  }

  private emitToast(toast: Omit<RecordingToastPayload, "id"> & { readonly id?: string }): void {
    this.host.broadcastToast({
      id: toast.id ?? randomUUID(),
      tone: toast.tone,
      title: toast.title,
      ...(toast.detail ? { detail: toast.detail } : {}),
      ...(toast.durationMs !== undefined ? { durationMs: toast.durationMs } : {}),
      ...(toast.action ? { action: toast.action } : {}),
      ...(toast.sessionId !== undefined ? { sessionId: toast.sessionId } : {}),
      ...(toast.expiresAtMs !== undefined ? { expiresAtMs: toast.expiresAtMs } : {}),
    });
  }

  private async checkDiskBeforeStart(): Promise<{ ok: boolean; error?: string }> {
    const disk = await this.libraryStore.checkDiskSpace();
    if (!disk.canStartRecording) {
      const error = "磁盘剩余空间不足 500MB，已拒绝开始录屏，请先清理磁盘空间";
      this.emitToast({
        tone: "error",
        title: "磁盘空间不足（<500MB）",
        detail: error,
        durationMs: 5_000,
      });
      return { ok: false, error };
    }
    if (disk.lowSpaceWarning && !this.lowDiskWarnedThisSession) {
      this.lowDiskWarnedThisSession = true;
      this.emitToast({
        tone: "warning",
        title: "磁盘空间偏低（剩余 <2GB）",
        detail: "录屏将正常开始，剩余低于 300MB 时会自动安全停录",
        durationMs: 4_500,
      });
    }
    return { ok: true };
  }

  private async presentMotionOverlay(
    sessionId: string,
    initialTarget: RecordingTarget | null,
    prefs: RecordingPreferences,
    bridgedFromFrozenStill: boolean,
  ): Promise<boolean> {
    const displays = this.host.getDisplays();
    if (displays.length === 0) return false;

    const cursorPoint = this.host.getCursorScreenPoint();
    const focusedDisplay =
      (initialTarget ? displays.find((d) => d.id === initialTarget.displayId) : undefined) ??
      displays.find((d) => d.isFocused) ??
      displays.find(
        (d) =>
          cursorPoint.x >= d.bounds.x &&
          cursorPoint.x < d.bounds.x + d.bounds.width &&
          cursorPoint.y >= d.bounds.y &&
          cursorPoint.y < d.bounds.y + d.bounds.height,
      ) ??
      displays[0]!;

    const allWindows = await this.host.listWindows();
    const livePhase = this.currentPhase();
    if (
      this.disposed ||
      (livePhase !== "selecting" && livePhase !== "countdown") ||
      this.state.sessionId !== sessionId
    ) {
      return false;
    }
    const initialSelection = this.extractOverlayInitialSelection(initialTarget);

    const payloads: OverlayPreparePayload[] = displays.map((display) => ({
      sessionId,
      displayId: display.id,
      displayOrigin: {
        x: display.bounds.x,
        y: display.bounds.y,
      },
      width: display.bounds.width,
      height: display.bounds.height,
      scaleFactor: display.scaleFactor,
      physicalWidth: Math.round(display.bounds.width * display.scaleFactor),
      physicalHeight: Math.round(display.bounds.height * display.scaleFactor),
      imageUrl: "",
      windows: mapWindowsToDisplay(allWindows, display),
      initialCursor: {
        x: Math.round(cursorPoint.x - display.bounds.x),
        y: Math.round(cursorPoint.y - display.bounds.y),
      },
      safeTopInset: Math.max(0, Math.round(display.workArea.y - display.bounds.y)),
      isFocusedDisplay: display.id === focusedDisplay.id,
      intent: "motion",
      initialSelection:
        initialTarget && initialTarget.displayId === display.id ? initialSelection : null,
      initialRecordingPrefs: prefs,
      lastRecordingSelection: this.state.lastSelection,
      bridgedFromFrozenStill,
      ...(this.pendingDowngradedWindow && initialTarget && initialTarget.displayId === display.id
        ? { initialDowngradedFromWindow: this.pendingDowngradedWindow }
        : {}),
    }));

    await this.host.showMotionOverlay(payloads, focusedDisplay.id);
    return true;
  }

  private extractOverlayInitialSelection(target: RecordingTarget | null): Rect | null {
    if (!target) return null;
    if (target.kind === "region") {
      return target.localRect;
    }
    if (target.kind === "window" && target.bounds) {
      const display = this.findDisplayForTarget(target);
      if (display) {
        return {
          x: Math.round(target.bounds.x - display.bounds.x),
          y: Math.round(target.bounds.y - display.bounds.y),
          width: Math.round(target.bounds.width),
          height: Math.round(target.bounds.height),
        };
      }
      return target.bounds;
    }
    if (target.kind === "fullscreen") {
      const display = this.findDisplayForTarget(target);
      if (display) {
        return { x: 0, y: 0, width: display.bounds.width, height: display.bounds.height };
      }
    }
    return null;
  }

  private startCountdownLoop(): void {
    this.clearCountdownTimer();
    this.registerCountdownEscape();

    const scheduleTick = (): void => {
      this.countdownTimer = this.timers.setTimeout(() => {
        this.countdownTimer = null;
        if (this.state.phase !== "countdown") {
          this.unregisterCountdownEscape();
          return;
        }
        const nextRemaining = this.state.countdownRemaining - 1;
        const nextState = this.dispatch({
          type: "COUNTDOWN_TICK",
          remaining: nextRemaining,
          nowMs: this.now(),
        });
        if (nextState.phase === "countdown") {
          this.broadcastState();
          scheduleTick();
        } else {
          this.unregisterCountdownEscape();
          void this.launchHelperRecording();
        }
      }, COUNTDOWN_TICK_MS);
    };

    scheduleTick();
  }

  private async skipCountdownAndLaunch(): Promise<void> {
    if (this.state.phase !== "countdown") return;
    this.clearCountdownTimer();
    this.unregisterCountdownEscape();
    this.dispatch({ type: "SKIP_COUNTDOWN", nowMs: this.now() });
    await this.launchHelperRecording();
  }

  private cancelCountdown(): void {
    this.launchGeneration += 1;
    if (this.state.phase !== "countdown") return;
    this.clearCountdownTimer();
    this.unregisterCountdownEscape();
    this.dispatch({ type: "CANCEL_COUNTDOWN" });
    this.broadcastState();
  }

  private clearCountdownTimer(): void {
    if (this.countdownTimer !== null) {
      this.timers.clearTimeout(this.countdownTimer);
      this.countdownTimer = null;
    }
  }

  private registerCountdownEscape(): void {
    if (this.countdownEscapeRegistered) return;
    this.countdownEscapeRegistered = this.host.registerShortcut("Escape", () => {
      this.cancelCountdown();
    });
  }

  private unregisterCountdownEscape(): void {
    if (!this.countdownEscapeRegistered) return;
    this.countdownEscapeRegistered = false;
    this.host.unregisterShortcut("Escape");
  }

  private async launchHelperRecording(): Promise<{ ok: boolean; error?: string }> {
    const target = this.state.target;
    const sessionId = this.state.sessionId ?? randomUUID();
    const generation = ++this.launchGeneration;
    const isLaunchCancelled = (): boolean =>
      this.disposed ||
      this.launchGeneration !== generation ||
      this.state.phase !== "recording" ||
      this.state.sessionId !== sessionId;

    if (!target) {
      this.dispatch({ type: "FAIL", message: "未指定录屏目标" });
      this.broadcastState();
      return { ok: false, error: "未指定录屏目标" };
    }

    this.pendingDowngradedWindow = null;
    this.host.hideOverlay(sessionId);
    this.host.releaseBridgedScreenshotFrames();

    const prefs = this.preferencesStore.get();
    const liveDisplays = this.host.getDisplays();
    const matchedDisplay = liveDisplays.find((d) => d.id === target.displayId) ?? null;
    let effectiveTarget: RecordingTarget = target;
    let display = matchedDisplay;

    if (target.kind === "region") {
      if (!matchedDisplay) {
        const message = "目标显示器已断开连接，请重新选择录制区域";
        this.dispatch({ type: "FAIL", message });
        this.broadcastState();
        this.emitToast({ tone: "error", title: "无法开始录屏", detail: message });
        return { ok: false, error: message };
      }
      const clampedRect = clampLocalRectToDisplay(
        target.localRect,
        matchedDisplay.bounds.width,
        matchedDisplay.bounds.height,
      );
      if (!clampedRect) {
        const message = "录制选区已超出当前屏幕范围，请重新框选";
        this.dispatch({ type: "FAIL", message });
        this.broadcastState();
        this.emitToast({ tone: "error", title: "无法开始录屏", detail: message });
        return { ok: false, error: message };
      }
      effectiveTarget = {
        ...target,
        localRect: clampedRect,
        scaleFactor: matchedDisplay.scaleFactor,
      };
    } else if (target.kind === "fullscreen") {
      if (!matchedDisplay) {
        const message = "目标显示器已断开连接，请重新选择录制屏幕";
        this.dispatch({ type: "FAIL", message });
        this.broadcastState();
        this.emitToast({ tone: "error", title: "无法开始录屏", detail: message });
        return { ok: false, error: message };
      }
      effectiveTarget = {
        ...target,
        scaleFactor: matchedDisplay.scaleFactor,
        bounds: matchedDisplay.bounds,
      };
    } else {
      display = matchedDisplay ?? this.findDisplayForTarget(target);
    }

    const workArea = display?.workArea ?? { x: 0, y: 0, width: 1440, height: 900 };
    const targetGlobalRect = this.resolveTargetGlobalRect(effectiveTarget, display);

    const snapshotBeforeStart = this.getStateSnapshot();
    if (
      (effectiveTarget.kind === "region" || effectiveTarget.kind === "fullscreen") &&
      targetGlobalRect
    ) {
      this.host.showBorderWindow(targetGlobalRect, snapshotBeforeStart);
    } else {
      this.host.hideBorderWindow();
    }
    this.host.showHudForRecording(snapshotBeforeStart, targetGlobalRect, workArea, true);
    this.launchingGeneration = generation;
    this.abortPendingLaunch();
    const launchController = new AbortController();
    this.launchAbortController = launchController;

    const excludeWindowIds = this.host.collectExclusionWindowIds(prefs.excludePins);
    const launchWork = (async (): Promise<{
      ok: boolean;
      killFailed?: boolean;
      cleanupFailed?: boolean;
      error?: string;
    }> => {
      let staging: Awaited<ReturnType<typeof this.libraryStore.createStagingSession>> | null = null;
      try {
        staging = await this.libraryStore.createStagingSession(sessionId);
        if (isLaunchCancelled()) {
          const discardStatus = await this.trackStagingDiscardCleanup(staging.stagingId);
          const cleanupFailed = discardStatus === "failed";
          this.hideActiveRecordingUiIfUnowned();
          return {
            ok: false,
            ...(cleanupFailed ? { cleanupFailed: true } : {}),
            error: cleanupFailed ? "录屏已取消，但清理暂存目录失败" : "录屏已取消",
          };
        }
        this.activeStagingIds.add(staging.stagingId);

        const hidesCursorInRaw = this.backend.getCapabilities?.().hidesCursorInRaw ?? true;
        const captureKeystrokes = this.preferencesStore.get().keystrokeOverlay === true;
        const helperConfig: RecordHelperConfig = {
          sessionId,
          outputPath: staging.rawVideoPath,
          posterPath: staging.posterPath,
          telemetryPath: staging.telemetryPath,
          hideSystemCursor: hidesCursorInRaw,
          ...(captureKeystrokes ? { captureKeystrokes: true } : {}),
          target: toRecordHelperTarget(effectiveTarget),
          excludeWindowIds,
          fps: this.state.fps,
          captureSystemAudio: this.state.audio.captureSystemAudio,
          captureMicrophone: this.state.audio.captureMicrophone,
          microphoneDeviceId: this.state.audio.microphoneDeviceId,
          maxWidth: RECORDING_LIMITS.maxVideoWidth,
          maxHeight: RECORDING_LIMITS.maxVideoHeight,
        };

        let resolveStartSettled!: () => void;
        const startSettledPromise = new Promise<void>((resolve) => {
          resolveStartSettled = resolve;
        });
        this.pendingLaunchStartSettled = startSettledPromise;
        let handle: RecordingSessionHandle;
        try {
          handle = await this.backend.startRecording(helperConfig, {
            signal: launchController.signal,
          });
        } finally {
          resolveStartSettled();
          if (this.pendingLaunchStartSettled === startSettledPromise) {
            this.pendingLaunchStartSettled = null;
          }
        }
        if (this.launchAbortController === launchController) {
          this.launchAbortController = null;
        }
        if (isLaunchCancelled()) {
          let abortErr = false;
          let killFailedEvent = false;
          const unsubCancelWatch = handle.onEvent((ev) => {
            if (
              ev.type === "error" &&
              (ev.code === "segment_kill_failed" || ev.code === "kill_failed")
            ) {
              killFailedEvent = true;
            }
          });
          try {
            await handle.sendCommand({ type: "abort" });
          } catch {
            abortErr = true;
          }
          handle.kill();
          const exited = await this.raceWithTimeout(handle.waitForExit(), 1_200);
          unsubCancelWatch();
          const backendReaped = this.backend.reapLingeringProcesses
            ? await this.backend.reapLingeringProcesses(200)
            : true;
          const killFailed =
            !exited ||
            killFailedEvent ||
            !backendReaped ||
            (abortErr && exited.code !== null && exited.code !== 0 && exited.signal === null);
          let cleanupFailed = false;
          if (killFailed) {
            this.registerLingeringSession(staging.stagingId, handle);
          } else {
            this.activeStagingIds.delete(staging.stagingId);
            const discardStatus = await this.trackStagingDiscardCleanup(staging.stagingId);
            cleanupFailed = discardStatus === "failed";
          }
          this.hideActiveRecordingUiIfUnowned();
          return {
            ok: false,
            ...(killFailed ? { killFailed: true } : {}),
            ...(cleanupFailed ? { cleanupFailed: true } : {}),
            error: killFailed
              ? "无法终止已取消的录屏子进程"
              : cleanupFailed
                ? "录屏已取消，但清理暂存目录失败"
                : "录屏已取消",
          };
        }

        const session: ActiveHelperSession = {
          sessionId,
          staging,
          target: effectiveTarget,
          format: this.state.format,
          handle,
          targetDisplaySnapshot: display
            ? {
                id: display.id,
                bounds: { ...display.bounds },
                scaleFactor: display.scaleFactor,
              }
            : null,
          topologyRevision: 0,
          unsubscribe: () => undefined,
          stopping: false,
          aborting: false,
          resolvedStop: false,
          pauseResumeInFlight: false,
          pendingPauseReason: null,
          stopWaiters: [],
        };

        this.activeSession = session;
        session.unsubscribe = handle.onEvent((event) => {
          this.handleHelperEvent(session, event);
        });
        if (this.activeSession !== session) {
          session.unsubscribe();
          return {
            ok: false,
            error: this.state.lastError ?? "启动原生录屏失败",
          };
        }
        if (this.state.phase !== "recording" && this.state.phase !== "paused") {
          return { ok: true };
        }

        this.registerDynamicShortcuts();
        this.startDiskGuardMonitor();
        this.broadcastState();
        if (captureKeystrokes && process.platform === "darwin") {
          void this.backend
            .getPermissions()
            .then((permissions) => {
              if (
                this.disposed ||
                this.activeSession !== session ||
                permissions.inputMonitoring === "granted"
              ) {
                return;
              }
              this.emitToast({
                id: "input-monitoring-required",
                tone: "warning",
                title: "按键显示需要「输入监控」权限",
                detail: "请在系统设置 → 隐私与安全性 → 输入监控 中允许 Snap 后生效",
                durationMs: 6_000,
                action: { id: "open-settings", label: "前往设置" },
              });
            })
            .catch(() => undefined);
        }
        return { ok: true };
      } catch (error) {
        const backendReaped = this.backend.reapLingeringProcesses
          ? await this.backend.reapLingeringProcesses(200)
          : true;
        const killFailed = isChildKillFailedError(error) || !backendReaped;
        const message = error instanceof Error ? error.message : "启动原生录屏失败";
        let cleanupFailed = false;
        if (staging) {
          if (killFailed) {
            this.registerLingeringSession(staging.stagingId);
          } else {
            const shouldPreserve =
              !isLaunchCancelled() &&
              (isPreserveStagingError(error) ||
                (await this.libraryStore
                  .hasRecoverableStagingMedia(staging.stagingId)
                  .catch(() => false)));
            this.activeStagingIds.delete(staging.stagingId);
            if (!shouldPreserve) {
              const discardStatus = await this.trackStagingDiscardCleanup(staging.stagingId);
              cleanupFailed = discardStatus === "failed";
            }
          }
        }
        if (isLaunchCancelled()) {
          this.hideActiveRecordingUiIfUnowned();
          return {
            ok: false,
            ...(killFailed ? { killFailed: true } : {}),
            ...(cleanupFailed ? { cleanupFailed: true } : {}),
            error: killFailed
              ? message
              : cleanupFailed
                ? "录屏已取消，但清理暂存目录失败"
                : "录屏已取消",
          };
        }
        this.dispatch({ type: "FAIL", message });
        this.hideActiveRecordingUiIfUnowned();
        this.broadcastState();
        this.emitToast({
          tone: "error",
          title: "启动录屏失败",
          detail: message,
        });
        return {
          ok: false,
          ...(killFailed ? { killFailed: true } : {}),
          ...(cleanupFailed ? { cleanupFailed: true } : {}),
          error: message,
        };
      } finally {
        if (this.launchAbortController === launchController) {
          this.launchAbortController = null;
        }
        if (this.launchingGeneration === generation) {
          this.launchingGeneration = null;
        }
      }
    })();

    this.pendingLaunchWork = launchWork;
    try {
      return await launchWork;
    } finally {
      if (this.pendingLaunchWork === launchWork) {
        this.pendingLaunchWork = null;
      }
    }
  }

  private abortPendingLaunch(): void {
    const controller = this.launchAbortController;
    this.launchAbortController = null;
    if (controller && !controller.signal.aborted) {
      controller.abort();
    }
  }

  private hideActiveRecordingUiIfUnowned(): void {
    if (
      this.state.phase !== "recording" &&
      this.state.phase !== "paused" &&
      this.state.phase !== "arranging"
    ) {
      this.host.hideBorderWindow();
      this.host.hideHud();
    }
  }

  private handleHelperEvent(session: ActiveHelperSession, event: RecordHelperEvent): void {
    if (this.activeSession?.sessionId !== session.sessionId) {
      return;
    }

    switch (event.type) {
      case "started": {
        this.dispatch({ type: "RECORDING_STARTED", startedAtMs: this.now() });
        const exclusions = this.host.collectExclusionWindowIds(
          this.preferencesStore.get().excludePins,
        );
        if (exclusions.length > 0) {
          void session.handle
            .sendCommand({ type: "update-exclusions", windowIds: exclusions })
            .catch(() => undefined);
        }
        this.broadcastState();
        break;
      }

      case "meter": {
        this.dispatch({ type: "TICK_METER", elapsedMs: event.elapsedMs });
        this.host.broadcastMeter({
          sessionId: session.sessionId,
          elapsedMs: event.elapsedMs,
          micRms: event.micRms,
          sysRms: event.sysRms,
          bytesWritten: event.bytesWritten,
        });
        if (session.format === "gif" && !session.stopping) {
          if (
            !this.gifDurationWarnedThisSession &&
            event.elapsedMs >= RECORDING_LIMITS.gifWarnDurationMs
          ) {
            this.gifDurationWarnedThisSession = true;
            this.emitToast({
              tone: "warning",
              title: "GIF 录制已达 15 秒",
              detail: "超过 30 秒将自动停止并封装 GIF",
            });
          }
          if (event.elapsedMs >= RECORDING_LIMITS.gifHardDurationMs) {
            this.emitToast({
              tone: "info",
              title: "GIF 已达 30 秒上限 · 自动停止封装",
            });
            void this.stop();
          }
        }
        break;
      }

      case "keystroke": {
        if (event.isShortcut) {
          this.host.broadcastKeystroke?.({
            elapsedMs: event.elapsedMs,
            label: event.label,
            isShortcut: true,
          });
        }
        break;
      }

      case "click": {
        const effects = this.preferencesStore.get().defaultEffects;
        if (
          this.state.phase === "recording" &&
          effects.preset !== "raw" &&
          (effects.clickRipple || effects.autoZoom)
        ) {
          this.host.broadcastClick?.({
            elapsedMs: event.elapsedMs,
            x: event.x,
            y: event.y,
            button: event.button,
          });
        }
        break;
      }

      case "paused": {
        if (this.state.phase === "recording") {
          const reason = session.pendingPauseReason ?? "user";
          session.pendingPauseReason = null;
          this.dispatch({ type: "PAUSE", reason, nowMs: this.now() });
          this.startPauseGuardTimers();
          this.broadcastState();
        }
        break;
      }

      case "resumed": {
        if (this.state.phase === "paused") {
          this.clearPauseGuardTimers();
          this.dispatch({ type: "RESUME" });
          this.broadcastState();
        }
        break;
      }

      case "space-changed": {
        if (this.state.phase !== "recording" || session.stopping) {
          break;
        }
        // Single-window recording follows/continues cleanly without space auto-pause
        if (session.target.kind === "window") {
          break;
        }
        if (!this.preferencesStore.get().autoPauseOnSpaceChange) {
          break;
        }
        void this.pause("space-changed").then((res) => {
          if (res.ok) {
            this.emitToast({
              tone: "info",
              title: "检测到桌面切换 · 录制已暂停",
              detail: "点击「继续」即可恢复录制",
              durationMs: 6_000,
              action: { id: "resume", label: "继续" },
            });
          }
        });
        break;
      }

      case "audio-warning": {
        this.emitToast({
          tone: "warning",
          title: "音频采集提示",
          detail: event.message,
          durationMs: 4_500,
        });
        break;
      }

      case "target-closed": {
        if (!session.stopping && !session.aborting) {
          this.emitToast({
            tone: "info",
            title: "目标窗口已关闭 · 正在保存已录内容",
            durationMs: 4_000,
          });
          void this.stop();
        }
        break;
      }

      case "permission-revoked": {
        this.handleGentlePermissionRevoked(session, event.message);
        break;
      }

      case "stopped": {
        session.resolvedStop = true;
        if (session.stopWaiters.length > 0) {
          const waiters = session.stopWaiters.splice(0, session.stopWaiters.length);
          for (const waiter of waiters) {
            waiter(event);
          }
        } else if (!session.aborting && !session.stopping) {
          session.stopping = true;
          this.clearActiveRecordingTimers();
          this.unregisterDynamicShortcuts();
          this.host.hideBorderWindow();
          this.host.hideHud();
          this.dispatch({ type: "STOP" });
          this.broadcastState();
          const finalizeWork = this.finalizeFromStoppedEvent(session, event);
          this.finalizingPromise = finalizeWork;
          void finalizeWork.finally(() => {
            if (this.finalizingPromise === finalizeWork) {
              this.finalizingPromise = null;
            }
          });
        }
        break;
      }

      case "error": {
        if (session.aborting) {
          this.resolveStopWaiters(session, null);
          break;
        }
        if (isMacOs15PermissionRevokeError(event.code, event.message)) {
          this.handleGentlePermissionRevoked(session, event.message);
          break;
        }
        if (
          event.code === "stream-stopped" &&
          (session.stopping || this.state.phase === "finalizing")
        ) {
          break;
        }
        // When ScreenCaptureKit stops mid-recording (`stream-stopped`), Swift immediately runs
        // `finalizeRecording(aborted: false, emitStoppedEvent: true)`. Wait for its `stopped`
        // event so already-recorded footage is preserved cleanly instead of orphaned in staging.
        if (
          event.code === "stream-stopped" &&
          !session.stopping &&
          (this.state.phase === "recording" || this.state.phase === "paused")
        ) {
          session.stopping = true;
          this.clearActiveRecordingTimers();
          this.unregisterDynamicShortcuts();
          this.host.hideBorderWindow();
          this.host.hideHud();
          this.dispatch({ type: "STOP" });
          this.finalizingProgress = null;
          this.broadcastState();
          this.emitToast({
            tone: "warning",
            title: "录屏流已中断 · 正在保存已录内容",
            detail: event.message,
            durationMs: 4_500,
          });
          const finalizeWork = this.waitForNativeFinalizeAfterInterrupt(session, event.message);
          this.finalizingPromise = finalizeWork;
          void finalizeWork.finally(() => {
            if (this.finalizingPromise === finalizeWork) {
              this.finalizingPromise = null;
            }
          });
          break;
        }
        session.aborting = true;
        if (this.activeSession?.sessionId === session.sessionId) {
          this.activeSession = null;
        }
        this.resolveStopWaiters(session, null);
        this.clearActiveRecordingTimers();
        this.clearFinalizingChipTimer();
        this.unregisterDynamicShortcuts();
        this.host.hideBorderWindow();
        this.host.hideHud();
        this.host.dismissPreviewChip();
        session.unsubscribe();
        this.releaseStagingAfterForceKill(
          session.staging.stagingId,
          session.handle,
          event.code === "segment_kill_failed" || event.code === "kill_failed",
        );
        this.dispatch({ type: "FAIL", message: event.message });
        this.broadcastState();
        this.emitToast({
          tone: "error",
          title: "录屏异常中断",
          detail: event.message,
          durationMs: 5_000,
        });
        break;
      }
    }
  }

  private handleGentlePermissionRevoked(session: ActiveHelperSession, message: string): void {
    // Gentle macOS 15 (-3801) permission fallback: never open PermissionGuide over system modals
    if (session.aborting) {
      return;
    }
    session.aborting = true;
    if (this.activeSession?.sessionId === session.sessionId) {
      this.activeSession = null;
    }
    this.resolveStopWaiters(session, null);
    this.clearActiveRecordingTimers();
    this.clearFinalizingChipTimer();
    this.unregisterDynamicShortcuts();
    this.host.hideBorderWindow();
    this.host.hideHud();
    this.host.dismissPreviewChip();
    session.unsubscribe();
    this.releaseStagingAfterForceKill(session.staging.stagingId, session.handle, false);
    this.dispatch({ type: "FAIL", message });
    this.broadcastState();
    this.emitToast({
      tone: "warning",
      title: "屏幕录制权限需要系统复核",
      detail: message || "macOS 暂停了屏幕共享授权，确认系统授权后可重新开始录屏",
      durationMs: 6_000,
      action: { id: "open-settings", label: "打开设置" },
    });
  }

  private async waitForNativeFinalizeAfterInterrupt(
    session: ActiveHelperSession,
    interruptMessage: string,
  ): Promise<CaptureItemSummary | null> {
    const placeholder = buildPlaceholderFinalizingItem(
      session.sessionId,
      session.format,
      1280,
      720,
      this.now(),
    );
    this.scheduleFinalizingChipCapsule(
      session.sessionId,
      placeholder,
      session.format === "gif" ? "正在保存中断前的 GIF…" : "正在保存中断前的录屏…",
      false,
    );

    const stopEventPromise = new Promise<StoppedRecordEvent | null>((resolve) => {
      if (session.resolvedStop) {
        resolve(null);
        return;
      }
      session.stopWaiters.push(resolve);
    });

    const stoppedEvent = await this.raceWithTimeout(stopEventPromise, HELPER_STOP_TIMEOUT_MS);
    if (!stoppedEvent) {
      let killFailedOnStopTimeout = false;
      const unsubStopKillWatch = session.handle.onEvent((ev) => {
        if (
          ev.type === "error" &&
          (ev.code === "segment_kill_failed" || ev.code === "kill_failed")
        ) {
          killFailedOnStopTimeout = true;
        }
      });
      session.handle.kill();
      const exitedAfterKill = await this.raceWithTimeout(session.handle.waitForExit(), 1_500);
      unsubStopKillWatch();
      const backendReaped = this.backend.reapLingeringProcesses
        ? await this.backend.reapLingeringProcesses(200)
        : true;
      this.clearFinalizingChipTimer();
      this.host.dismissPreviewChip();
      session.unsubscribe();
      if (this.activeSession?.sessionId === session.sessionId) {
        this.activeSession = null;
      }
      if (!exitedAfterKill || killFailedOnStopTimeout || !backendReaped) {
        this.registerLingeringSession(session.staging.stagingId, session.handle);
      } else {
        this.activeStagingIds.delete(session.staging.stagingId);
      }
      if (this.state.phase !== "failed") {
        this.dispatch({
          type: "FAIL",
          message: interruptMessage || "录屏流异常中断，可在历史库尝试恢复暂存片段",
        });
        this.broadcastState();
      }
      return null;
    }

    return this.finalizeFromStoppedEvent(session, stoppedEvent);
  }

  private async stopAndFinalizeSession(
    session: ActiveHelperSession,
  ): Promise<CaptureItemSummary | null> {
    const placeholder = buildPlaceholderFinalizingItem(
      session.sessionId,
      session.format,
      1280,
      720,
      this.now(),
    );
    this.scheduleFinalizingChipCapsule(
      session.sessionId,
      placeholder,
      session.format === "gif" ? "正在封装并生成 GIF…" : "正在封装录屏…",
      false,
    );

    let helperExitedEarly = false;
    const stopEventPromise = new Promise<StoppedRecordEvent | null>((resolve) => {
      if (session.resolvedStop) {
        resolve(null);
        return;
      }
      let settled = false;
      const finish = (ev: StoppedRecordEvent | null): void => {
        if (settled) return;
        settled = true;
        resolve(ev);
      };
      session.stopWaiters.push(finish);
      // If the helper process already exited (e.g. after force kill on pause failure) without
      // emitting a `stopped` event, wake immediately instead of hanging for the full 8s timeout.
      void session.handle.waitForExit().then(() => {
        queueMicrotask(() => {
          if (!settled) {
            helperExitedEarly = true;
            finish(null);
          }
        });
      });
    });

    try {
      await session.handle.sendCommand({ type: "stop" });
    } catch {
      // Helper may already be stopping or closing
    }

    const stoppedEvent = await this.raceWithTimeout(stopEventPromise, HELPER_STOP_TIMEOUT_MS);
    if (!stoppedEvent) {
      let killFailedOnStopTimeout = false;
      const unsubStopKillWatch = session.handle.onEvent((ev) => {
        if (
          ev.type === "error" &&
          (ev.code === "segment_kill_failed" || ev.code === "kill_failed")
        ) {
          killFailedOnStopTimeout = true;
        }
      });
      session.handle.kill();
      const exitedAfterKill = await this.raceWithTimeout(session.handle.waitForExit(), 1_500);
      unsubStopKillWatch();
      const backendReaped = this.backend.reapLingeringProcesses
        ? await this.backend.reapLingeringProcesses(200)
        : true;
      this.clearFinalizingChipTimer();
      this.host.dismissPreviewChip();
      session.unsubscribe();
      if (this.activeSession?.sessionId === session.sessionId) {
        this.activeSession = null;
      }
      if (!exitedAfterKill || killFailedOnStopTimeout || !backendReaped) {
        this.registerLingeringSession(session.staging.stagingId, session.handle);
      } else {
        this.activeStagingIds.delete(session.staging.stagingId);
      }
      if (this.state.phase !== "failed") {
        this.dispatch({
          type: "FAIL",
          message: helperExitedEarly
            ? "录屏进程已异常结束，可在历史库尝试恢复暂存片段"
            : "等待录屏封装超时，可在历史库尝试恢复暂存片段",
        });
        this.broadcastState();
      }
      return null;
    }

    return this.finalizeFromStoppedEvent(session, stoppedEvent);
  }

  private async finalizeFromStoppedEvent(
    session: ActiveHelperSession,
    stopped: StoppedRecordEvent,
  ): Promise<CaptureItemSummary | null> {
    let processStillAlive = false;
    try {
      let exited = await this.raceWithTimeout(session.handle.waitForExit(), 1_500);
      if (!exited) {
        session.handle.kill();
        exited = await this.raceWithTimeout(session.handle.waitForExit(), 300);
      }
      const backendReaped =
        !exited && this.backend.reapLingeringProcesses
          ? await this.backend.reapLingeringProcesses(200).catch(() => false)
          : true;
      processStillAlive = !exited || !backendReaped;
      session.unsubscribe();
      if (this.activeSession?.sessionId === session.sessionId) {
        this.activeSession = null;
      }

      if (stopped.aborted) {
        this.clearFinalizingChipTimer();
        this.host.dismissPreviewChip();
        if (processStillAlive) {
          this.registerLingeringSession(session.staging.stagingId, session.handle, {
            discardStagingOnExit: true,
            autoReapOnExit: !exited,
          });
        } else {
          this.activeStagingIds.delete(session.staging.stagingId);
          await this.trackStagingDiscardCleanup(session.staging.stagingId);
        }
        this.dispatch({ type: "FINALIZED" });
        this.broadcastState();
        return null;
      }

      let mediaKind: "video" | "gif" = "video";
      let sourceExportedPath: string | null = null;

      // Load recording telemetry (if emitted) and synthesize default v2 project document (<200ms)
      const candidateTelemetryPath = stopped.telemetryPath ?? session.staging.telemetryPath;
      let telemetrySourcePath: string | null = null;
      let parsedTelemetry: VideoTelemetryData = EMPTY_VIDEO_TELEMETRY;
      try {
        const rawJsonl = await readFile(candidateTelemetryPath, "utf8");
        parsedTelemetry = parseVideoTelemetryJsonl(rawJsonl, stopped.durationMs);
        telemetrySourcePath = candidateTelemetryPath;
      } catch {
        telemetrySourcePath = null;
      }

      const targetMeta =
        session.target.kind === "window"
          ? {
              appName: session.target.appName,
              windowTitle: session.target.windowTitle,
            }
          : {};

      const hidesCursorInRaw = this.backend.getCapabilities?.().hidesCursorInRaw ?? true;
      const docSource: VideoProjectSource = {
        durationMs: stopped.durationMs,
        width: stopped.width,
        height: stopped.height,
        fps: stopped.fps,
        codec: stopped.codec,
        hasSystemAudio: stopped.hasSystemAudio,
        hasMicAudio: stopped.hasMicAudio,
        byteSize: stopped.sizeBytes,
        cursorHiddenInRaw: hidesCursorInRaw,
        ...targetMeta,
      };
      const prefs = this.preferencesStore.get();
      const initialDocument = synthesizeInitialVideoDocument(
        docSource,
        parsedTelemetry,
        prefs.defaultEffects,
        {
          exportPreset: session.format === "gif" ? "gif-compact" : "mp4-original",
          telemetryRef: telemetrySourcePath ? "telemetry.jsonl" : undefined,
        },
      );

      if (session.format === "gif" && !this.quitting && !this.disposed) {
        this.clearFinalizingChipTimer();
        const gifJobId = `final-gif-${session.sessionId}`;
        const gifJob = this.backend.startTranscode(
          {
            inputPath: stopped.outputPath,
            outputPath: session.staging.exportedGifPath,
            format: "gif-compact",
            gifMaxWidth: RECORDING_LIMITS.gifMaxWidth,
            gifFps: RECORDING_LIMITS.gifDefaultFps,
            clips: initialDocument.clips,
            globalEffects: initialDocument.globalEffects,
            effects: initialDocument.effects,
            ...(telemetrySourcePath ? { telemetryPath: telemetrySourcePath } : {}),
          },
          gifJobId,
        );
        this.activeFinalizingJob = gifJob;

        const gifPlaceholder = buildPlaceholderFinalizingItem(
          session.sessionId,
          "gif",
          stopped.width,
          stopped.height,
          this.now(),
        );
        this.host.showPreviewChip({
          item: gifPlaceholder,
          badgeText: "正在生成 GIF…",
          mediaKind: "gif",
          durationMs: stopped.durationMs,
          finalizingJob: {
            jobId: gifJobId,
            label: "正在生成 GIF…",
            progress: 0,
            cancellable: true,
          },
        });

        const unsubGif = gifJob.onEvent((event) => {
          if (event.type === "progress") {
            this.finalizingProgress = event.progress;
            this.host.broadcastExportProgress({
              jobId: gifJobId,
              itemId: session.sessionId,
              preset: "gif-compact",
              progress: event.progress,
              ...(event.stage ? { stage: event.stage } : {}),
              status: "running",
            });
          }
        });

        try {
          const gifDone = await gifJob.done;
          mediaKind = "gif";
          sourceExportedPath = gifDone.outputPath;
        } catch {
          // If GIF transcode was cancelled or failed, still preserve the recorded MP4 cleanly
          mediaKind = "video";
          sourceExportedPath = null;
          this.emitToast({
            tone: "warning",
            title: "GIF 生成已取消或失败 · 已保留 MP4 原片",
          });
        } finally {
          unsubGif();
          if (this.activeFinalizingJob?.jobId === gifJobId) {
            this.activeFinalizingJob = null;
          }
        }
      }

      const item = await this.libraryStore.createVideoItem({
        mediaKind,
        sourceVideoPath: stopped.outputPath,
        sourcePosterPath: stopped.posterPath,
        sourceExportedPath,
        sourceTelemetryPath: telemetrySourcePath,
        initialDocument,
        moveSource: !processStillAlive,
        width: stopped.width,
        height: stopped.height,
        scaleFactor: session.target.scaleFactor,
        durationMs: stopped.durationMs,
        fps: stopped.fps,
        codec: stopped.codec,
        hasSystemAudio: stopped.hasSystemAudio,
        hasMicAudio: stopped.hasMicAudio,
        byteSize: stopped.sizeBytes,
        recordingTarget: session.target,
        ...targetMeta,
      });

      if (processStillAlive) {
        this.registerLingeringSession(session.staging.stagingId, session.handle, {
          discardStagingOnExit: true,
          autoReapOnExit: !exited,
        });
      } else {
        this.activeStagingIds.delete(session.staging.stagingId);
        await this.trackStagingDiscardCleanup(session.staging.stagingId);
      }

      this.clearFinalizingChipTimer();
      this.finalizingProgress = null;
      this.dispatch({ type: "FINALIZED" });
      this.broadcastState();
      this.host.notifyCaptureCreated(item);

      if (this.quitting || this.disposed) {
        return item;
      }

      // Decision #4 (on-demand-export): never copy un-composited cursorless raw.mp4 on stop.
      // GIF recordings are already composited above, so copying the final GIF is safe ONLY after
      // verifying inside `itemLock` that `video.json` was not concurrently modified (e.g. redaction).
      if (mediaKind === "gif" && sourceExportedPath) {
        await this.exportService
          .runItemExportCommit(item.id, async () => {
            await this.libraryStore.withItemLock(item.id, async (lockToken) => {
              if (this.quitting || this.disposed) {
                return;
              }
              const currentItem = this.libraryStore.getItem(item.id);
              if (!currentItem || currentItem.mediaKind !== "gif") {
                return;
              }
              const latestDoc = await this.libraryStore.getVideoDocument(item.id, {
                strict: true,
                lockToken,
              });
              if (!latestDoc) {
                return;
              }
              const currentDigest = computeVideoDocumentDigest(latestDoc.document);
              const [exportedLibraryPath, rawVideoPath] = await Promise.all([
                this.libraryStore.resolveExportedFilePath(item.id, lockToken),
                this.libraryStore.resolveMediaFilePath(item.id, "raw"),
              ]);
              const verified = await this.exportService.verifyExportedMediaCandidate(
                exportedLibraryPath,
                this.libraryStore.getExportedDocumentDigest(item.id),
                this.libraryStore.getExportedFileHash(item.id),
                currentDigest,
                currentItem.hasVideoEdits === true,
                hasVideoEdits(latestDoc.document),
                rawVideoPath,
                latestDoc.document.exportPreset,
              );
              if (!verified) {
                return;
              }
              const isolatedGifPath = await this.exportService.materializeClipboardCopyPath(
                item.id,
                verified.path,
                verified.expectedHash,
              );
              if (isolatedGifPath && !this.quitting && !this.disposed) {
                await this.backend.copyFileToClipboard(isolatedGifPath).catch(() => undefined);
              }
            });
          })
          .catch(() => undefined);
      }

      if (this.host.openRecordingReview) {
        this.host.dismissPreviewChip();
        this.host.openRecordingReview(item.id, session.target.displayId);
      } else {
        this.host.showPreviewChip({
          item,
          badgeText:
            mediaKind === "gif"
              ? "已存 · 可粘贴/拖出"
              : `已存 · 打开编辑或 ${formatShortcutLabel("CommandOrControl+C", process.platform)} 导出`,
          mediaKind: item.mediaKind ?? mediaKind,
          posterUrl: item.posterUrl,
          mediaUrl: item.mediaUrl,
          durationMs: item.durationMs,
          finalizingJob: null,
        });
      }

      return item;
    } catch (error) {
      this.clearFinalizingChipTimer();
      this.finalizingProgress = null;
      this.host.dismissPreviewChip();
      if (processStillAlive) {
        this.registerLingeringSession(session.staging.stagingId, session.handle);
      } else {
        this.activeStagingIds.delete(session.staging.stagingId);
      }
      const message = error instanceof Error ? error.message : "录屏入库失败";
      this.dispatch({ type: "FAIL", message });
      this.broadcastState();
      this.emitToast({
        tone: "error",
        title: "录屏保存失败",
        detail: message,
      });
      return null;
    }
  }

  private async handleCommandKillFailure(
    session: ActiveHelperSession,
    title: string,
    error: unknown,
  ): Promise<void> {
    if (session.aborting) {
      return;
    }
    let shouldHandle = isChildKillFailedError(error);
    if (!shouldHandle && this.backend.reapLingeringProcesses) {
      shouldHandle = !(await this.backend.reapLingeringProcesses(0).catch(() => false));
    }
    if (session.aborting || !shouldHandle) {
      return;
    }
    session.aborting = true;
    if (this.activeSession?.sessionId === session.sessionId) {
      this.activeSession = null;
    }
    this.resolveStopWaiters(session, null);
    this.clearActiveRecordingTimers();
    this.clearFinalizingChipTimer();
    this.unregisterDynamicShortcuts();
    this.host.hideBorderWindow();
    this.host.hideHud();
    this.host.dismissPreviewChip();
    session.unsubscribe();
    this.registerLingeringSession(session.staging.stagingId, session.handle);
    const message = error instanceof Error ? error.message : "录屏子进程尚未退出";
    this.dispatch({ type: "FAIL", message });
    this.broadcastState();
    this.emitToast({
      tone: "error",
      title,
      detail: message,
      durationMs: 5_000,
    });
  }

  private releaseStagingAfterForceKill(
    stagingId: string,
    handle: RecordingSessionHandle,
    initialKillFailed: boolean,
  ): void {
    this.recoveryService.releaseStagingAfterForceKill(stagingId, handle, initialKillFailed);
  }

  private trackStagingDiscardCleanup(
    stagingId: string,
  ): Promise<"deleted" | "missing" | "persisted" | "failed"> {
    return this.recoveryService.trackStagingDiscardCleanup(stagingId);
  }

  private registerLingeringSession(
    stagingId: string,
    handle?: RecordingSessionHandle,
    options?: {
      readonly discardStagingOnExit?: boolean;
      readonly autoReapOnExit?: boolean;
    },
  ): void {
    this.recoveryService.registerLingeringSession(stagingId, handle, options);
  }

  private async reapLingeringSessions(timeoutMs = 200): Promise<boolean> {
    return this.recoveryService.reapLingeringSessions(timeoutMs);
  }

  private async ensureNoLingeringProcesses(): Promise<{ ok: boolean; error?: string }> {
    return this.recoveryService.ensureNoLingeringProcesses();
  }

  private async abortHelperSession(session: ActiveHelperSession): Promise<{
    readonly ok: boolean;
    readonly cleanupFailed?: boolean;
    readonly error?: string;
  }> {
    session.aborting = true;
    session.unsubscribe();
    if (this.activeSession?.sessionId === session.sessionId) {
      this.activeSession = null;
    }
    let killFailedError: string | null = null;
    const unsubKillWatch = session.handle.onEvent((event) => {
      if (
        event.type === "error" &&
        (event.code === "segment_kill_failed" || event.code === "kill_failed")
      ) {
        killFailedError = event.message || "无法强制终止录屏子进程";
      }
    });
    let abortError: string | null = null;
    try {
      await session.handle.sendCommand({ type: "abort" });
    } catch (error) {
      abortError = error instanceof Error ? error.message : "终止录屏子进程失败";
    }
    let exited = await this.raceWithTimeout(session.handle.waitForExit(), 1_200);
    if (!exited || abortError !== null || killFailedError !== null) {
      session.handle.kill();
      if (!exited) {
        exited = await this.raceWithTimeout(session.handle.waitForExit(), 1_200);
      }
    }
    unsubKillWatch();
    const backendReaped = this.backend.reapLingeringProcesses
      ? await this.backend.reapLingeringProcesses(200)
      : true;
    const killFailed =
      !exited ||
      killFailedError !== null ||
      !backendReaped ||
      (abortError !== null && exited.code !== null && exited.code !== 0 && exited.signal === null);
    if (killFailed) {
      this.registerLingeringSession(session.staging.stagingId, session.handle);
      return {
        ok: false,
        error: killFailedError ?? abortError ?? "无法强制终止录屏子进程，已保留暂存目录",
      };
    }
    this.activeStagingIds.delete(session.staging.stagingId);
    const seqBefore = this.libraryStore.getLastStagingDiscardSeq(session.staging.stagingId);
    let cleanupFailed = false;
    try {
      const removed = await this.libraryStore.discardStagingSession(session.staging.stagingId);
      if (removed) {
        this.failedStagingCleanups.delete(session.staging.stagingId);
      } else {
        const status = this.libraryStore.getLastStagingDiscardStatus(
          session.staging.stagingId,
          seqBefore,
        );
        if (status === "failed") {
          this.failedStagingCleanups.add(session.staging.stagingId);
          cleanupFailed = true;
        } else if (status === "persisted") {
          this.failedStagingCleanups.delete(session.staging.stagingId);
          if (await this.libraryStore.stagingSessionExists(session.staging.stagingId)) {
            cleanupFailed = true;
          }
        } else if (status === "missing") {
          this.failedStagingCleanups.delete(session.staging.stagingId);
        } else if (await this.libraryStore.stagingSessionExists(session.staging.stagingId)) {
          cleanupFailed = true;
          const persisted = await this.libraryStore
            .markStagingDiscarded(session.staging.stagingId)
            .catch(() => false);
          if (!persisted) {
            this.failedStagingCleanups.add(session.staging.stagingId);
          } else {
            this.failedStagingCleanups.delete(session.staging.stagingId);
          }
        }
      }
    } catch {
      cleanupFailed = true;
      const persisted = await this.libraryStore
        .markStagingDiscarded(session.staging.stagingId)
        .catch(() => false);
      if (!persisted) {
        this.failedStagingCleanups.add(session.staging.stagingId);
      } else {
        this.failedStagingCleanups.delete(session.staging.stagingId);
      }
    }
    if (cleanupFailed) {
      return {
        ok: true,
        cleanupFailed: true,
        error: "录屏已放弃，但暂存目录仍被占用，已标记清理并将自动重试",
      };
    }
    return { ok: true };
  }

  private scheduleFinalizingChipCapsule(
    jobId: string,
    placeholder: CaptureItemSummary,
    label: string,
    cancellable: boolean,
  ): void {
    this.clearFinalizingChipTimer();
    this.finalizingChipTimer = this.timers.setTimeout(() => {
      this.finalizingChipTimer = null;
      if (this.state.phase !== "finalizing") return;
      this.host.showPreviewChip({
        item: placeholder,
        badgeText: label,
        mediaKind: placeholder.mediaKind ?? "video",
        finalizingJob: {
          jobId,
          label,
          progress: this.finalizingProgress,
          cancellable,
        },
      });
    }, RECORDING_LIMITS.finalizingChipDelayMs);
  }

  private clearFinalizingChipTimer(): void {
    if (this.finalizingChipTimer !== null) {
      this.timers.clearTimeout(this.finalizingChipTimer);
      this.finalizingChipTimer = null;
    }
  }

  private registerDynamicShortcuts(): void {
    this.unregisterDynamicShortcuts();

    const keys = this.host.getDynamicHotkeys?.() ?? RECORDING_DYNAMIC_HOTKEYS;

    this.dynamicPauseRegistered = this.host.registerShortcut(keys.pauseResume, () => {
      if (this.state.phase === "recording") {
        void this.pause("user");
      } else if (this.state.phase === "paused") {
        void this.resume();
      }
    });
    this.dynamicRegisteredKeys.pauseResume = this.dynamicPauseRegistered ? keys.pauseResume : null;

    this.dynamicDiscardRegistered = this.host.registerShortcut(keys.discard, () => {
      void this.discard(false);
    });
    this.dynamicRegisteredKeys.discard = this.dynamicDiscardRegistered ? keys.discard : null;

    this.dynamicMarkRegistered = this.host.registerShortcut(keys.markHighlight, () => {
      void this.markHighlight();
    });
    this.dynamicRegisteredKeys.markHighlight = this.dynamicMarkRegistered
      ? keys.markHighlight
      : null;

    const failedKeys: string[] = [];
    if (!this.dynamicPauseRegistered) {
      failedKeys.push(formatShortcutLabel(keys.pauseResume, process.platform));
    }
    if (!this.dynamicDiscardRegistered) {
      failedKeys.push(formatShortcutLabel(keys.discard, process.platform));
    }
    if (failedKeys.length > 0) {
      this.emitToast({
        tone: "warning",
        title: `快捷键 ${failedKeys.join(" / ")} 注册冲突`,
        detail: "已被其他应用占用，可直接使用浮岛或菜单栏控制",
        durationMs: 4_000,
      });
    }
  }

  private unregisterDynamicShortcuts(): void {
    if (this.dynamicPauseRegistered && this.dynamicRegisteredKeys.pauseResume) {
      this.dynamicPauseRegistered = false;
      this.host.unregisterShortcut(this.dynamicRegisteredKeys.pauseResume);
      this.dynamicRegisteredKeys.pauseResume = null;
    }
    if (this.dynamicDiscardRegistered && this.dynamicRegisteredKeys.discard) {
      this.dynamicDiscardRegistered = false;
      this.host.unregisterShortcut(this.dynamicRegisteredKeys.discard);
      this.dynamicRegisteredKeys.discard = null;
    }
    if (this.dynamicMarkRegistered && this.dynamicRegisteredKeys.markHighlight) {
      this.dynamicMarkRegistered = false;
      this.host.unregisterShortcut(this.dynamicRegisteredKeys.markHighlight);
      this.dynamicRegisteredKeys.markHighlight = null;
    }
  }

  private startDiskGuardMonitor(): void {
    this.clearDiskGuardMonitor();
    this.diskCheckTimer = this.timers.setInterval(() => {
      if (this.state.phase !== "recording" && this.state.phase !== "paused") {
        return;
      }
      void this.libraryStore.checkDiskSpace().then((disk) => {
        if (this.state.phase !== "recording" && this.state.phase !== "paused") {
          return;
        }
        if (disk.mustForceStop) {
          this.emitToast({
            tone: "error",
            title: "磁盘空间不足 300MB · 已强制安全停录",
            detail: "已立即封装保存当前录屏以防损坏",
            durationMs: 6_000,
          });
          void this.stop();
          return;
        }
        if (disk.lowSpaceWarning && !this.lowDiskWarnedThisSession) {
          this.lowDiskWarnedThisSession = true;
          this.emitToast({
            tone: "warning",
            title: "磁盘剩余空间低于 2GB",
            detail: "低于 300MB 时将自动停止并封装录屏",
            durationMs: 4_500,
          });
        }
      });
    }, this.diskCheckIntervalMs);
  }

  private clearDiskGuardMonitor(): void {
    if (this.diskCheckTimer !== null) {
      this.timers.clearInterval(this.diskCheckTimer);
      this.diskCheckTimer = null;
    }
  }

  private startPauseGuardTimers(): void {
    this.clearPauseGuardTimers();

    this.pauseRemindTimer = this.timers.setTimeout(() => {
      this.pauseRemindTimer = null;
      if (this.state.phase !== "paused") return;
      this.emitToast({
        tone: "warning",
        title: "录屏已暂停 30 分钟",
        detail: "暂停满 60 分钟将自动停止并封装保存",
        durationMs: 6_000,
        action: { id: "resume", label: "继续录制" },
      });
    }, RECORDING_LIMITS.pauseRemindMs);

    this.pauseAutoStopTimer = this.timers.setTimeout(() => {
      this.pauseAutoStopTimer = null;
      if (this.state.phase !== "paused") return;
      this.emitToast({
        tone: "info",
        title: "暂停满 60 分钟 · 已自动安全封装保存",
        durationMs: 5_000,
      });
      void this.stop();
    }, RECORDING_LIMITS.pauseAutoStopMs);
  }

  private clearPauseGuardTimers(): void {
    if (this.pauseRemindTimer !== null) {
      this.timers.clearTimeout(this.pauseRemindTimer);
      this.pauseRemindTimer = null;
    }
    if (this.pauseAutoStopTimer !== null) {
      this.timers.clearTimeout(this.pauseAutoStopTimer);
      this.pauseAutoStopTimer = null;
    }
  }

  private clearActiveRecordingTimers(): void {
    this.clearDiskGuardMonitor();
    this.clearPauseGuardTimers();
  }

  private resolveStopWaiters(session: ActiveHelperSession, event: StoppedRecordEvent | null): void {
    const waiters = session.stopWaiters.splice(0, session.stopWaiters.length);
    for (const waiter of waiters) {
      waiter(event);
    }
  }

  private findDisplayForTarget(target: RecordingTarget | null): RecordingDisplayInfo | null {
    const displays = this.host.getDisplays();
    if (displays.length === 0) return null;
    if (target) {
      const matched = displays.find((d) => d.id === target.displayId);
      if (matched) return matched;
    }
    return displays.find((d) => d.isFocused) ?? displays[0] ?? null;
  }

  private resolveTargetGlobalRect(
    target: RecordingTarget | null,
    display: RecordingDisplayInfo | null,
  ): Rect | null {
    if (!target) return null;
    if (target.kind === "region") {
      const originX = display?.bounds.x ?? 0;
      const originY = display?.bounds.y ?? 0;
      return {
        x: Math.round(originX + target.localRect.x),
        y: Math.round(originY + target.localRect.y),
        width: Math.round(target.localRect.width),
        height: Math.round(target.localRect.height),
      };
    }
    if (target.kind === "window") {
      return target.bounds ?? null;
    }
    return target.bounds ?? display?.bounds ?? null;
  }

  private raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
    return new Promise<T | null>((resolve) => {
      let settled = false;
      const timer = this.timers.setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(null);
      }, timeoutMs);

      void promise
        .then((value) => {
          if (settled) return;
          settled = true;
          this.timers.clearTimeout(timer);
          resolve(value);
        })
        .catch(() => {
          if (settled) return;
          settled = true;
          this.timers.clearTimeout(timer);
          resolve(null);
        });
    });
  }
}
