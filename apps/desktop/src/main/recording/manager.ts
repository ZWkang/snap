import { randomUUID } from "node:crypto";
import {
  access,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve as resolvePath } from "node:path";
import {
  EMPTY_VIDEO_TELEMETRY,
  INITIAL_RECORDING_SESSION,
  RECORDING_LIMITS,
  computeEffectiveDurationMs,
  hasVideoEdits,
  isDiscardConfirmationActive,
  isVideoAsset,
  migrateVideoDocumentToV2,
  needsVideoCompositeExport,
  parseVideoTelemetryJsonl,
  requiresDiscardConfirmation,
  serializeVideoTelemetryJsonl,
  shouldDebounceStopHotkey,
  synthesizeInitialVideoDocument,
  transitionRecordingSession,
  truncateVideoTelemetry,
  type RecordingPreferences,
  type RecordingSessionEvent,
  type RecordingSessionState,
  type RecordingTarget,
  type Rect,
  type RedactEffectBlock,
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
  type PreviewChipPayload,
  type RecordingDiscardConfirmContext,
  type RecordingMeterPayload,
  type RecordingStateSnapshot,
  type RecordingToastPayload,
  type RecoverableRecordingInfo,
  type ScreenPermissionState,
  type StartRecordingSelectionOptions,
  type StudioMediaDragVariant,
  type VideoExportProgressPayload,
  type VideoExportRequest,
  type VideoExportResult,
  type VideoTimelinePreview,
  type WindowSnapTarget,
} from "../../shared/ipc";
import {
  formatShortcutLabel,
  getPlatformLabels,
  normalizeComparablePath,
} from "../../shared/platform";
import {
  computeFileSha256,
  computeVideoDocumentDigest,
  isValidVideoProjectDocument,
  type CaptureLibraryStore,
  type StagingSessionPaths,
} from "../storage";
import { resolveVideoMediaVariantPath } from "../studio-window-helpers";
import type {
  RecordHelperConfig,
  RecordHelperEvent,
  RecordHelperTarget,
  RecordingBackend,
  RecordingSessionHandle,
  TranscodeHelperConfig,
  TranscodeHelperFormat,
  TranscodeJobHandle,
} from "./backend";
import type { RecordingPreferencesStore } from "./preferences";

const DISK_CHECK_INTERVAL_MS = 5_000;
const HELPER_STOP_TIMEOUT_MS = 8_000;
const COUNTDOWN_TICK_MS = 1_000;

export interface RecordingDisplayInfo {
  readonly id: number;
  readonly bounds: Rect;
  readonly workArea: Rect;
  readonly scaleFactor: number;
  readonly isFocused?: boolean;
}

export interface RecordingTimerAdapter {
  setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
  setInterval(callback: () => void, ms: number): ReturnType<typeof setInterval>;
  clearInterval(handle: ReturnType<typeof setInterval>): void;
}

const DEFAULT_TIMER_ADAPTER: RecordingTimerAdapter = {
  setTimeout: (cb, ms) => setTimeout(cb, ms),
  clearTimeout: (handle) => clearTimeout(handle),
  setInterval: (cb, ms) => setInterval(cb, ms),
  clearInterval: (handle) => clearInterval(handle),
};

export interface RecordingHost {
  getDisplays(): readonly RecordingDisplayInfo[];
  getCursorScreenPoint(): { readonly x: number; readonly y: number };
  listWindows(): Promise<readonly WindowSnapTarget[]>;
  findWindowById?(windowId: number): Promise<WindowSnapTarget | null | undefined>;
  cancelActiveStillCapture?(): void;
  getScreenPermission(): ScreenPermissionState;
  openScreenPermissionGuide(): void;
  requestMicrophoneAccess(): Promise<ScreenPermissionState>;
  showMotionOverlay(
    payloads: readonly OverlayPreparePayload[],
    focusedDisplayId: number,
  ): Promise<void>;
  hideOverlay(expectedSessionId?: string): void;
  bridgeOverlayFromScreenshot(
    request: BridgeFromScreenshotRequest,
    prefs: RecordingPreferences,
    lastSelection: RecordingTarget | null,
    downgradedFromWindow?: WindowSnapTarget | null,
  ): Promise<boolean>;
  revertOverlayToScreenshot(): Promise<boolean>;
  releaseBridgedScreenshotFrames(): void;
  showBorderWindow(globalRect: Rect, snapshot: RecordingStateSnapshot): void;
  hideBorderWindow(): void;
  showHudForArranging(snapshot: RecordingStateSnapshot, displayWorkArea: Rect): void;
  showHudForRecording(
    snapshot: RecordingStateSnapshot,
    targetGlobalRect: Rect | null,
    displayWorkArea: Rect,
    resetPosition?: boolean,
  ): void;
  updateHudCollapsed(
    collapsed: boolean,
    snapshot: RecordingStateSnapshot,
    targetGlobalRect: Rect | null,
    displayWorkArea: Rect,
  ): void;
  moveHudBy(dx: number, dy: number): void;
  hideHud(): void;
  collectExclusionWindowIds(excludePins: boolean): readonly number[];
  showPreviewChip(payload: PreviewChipPayload): void;
  dismissPreviewChip(): void;
  registerShortcut(accelerator: string, callback: () => void): boolean;
  unregisterShortcut(accelerator: string): void;
  broadcastState(snapshot: RecordingStateSnapshot): void;
  broadcastMeter(meter: RecordingMeterPayload): void;
  broadcastToast(toast: RecordingToastPayload): void;
  broadcastExportProgress(event: VideoExportProgressPayload): void;
  notifyCaptureCreated(item: CaptureItemSummary): void;
  notifyHistoryChanged(): void;
  openItemInStudio(itemId: string): void;
  openRecordingReview?(itemId: string, preferredDisplayId?: number): void;
  hideRecordingReview?(): void | Promise<void>;
  createPinForImageItem(itemId: string): Promise<{ ok: boolean; pinId?: string }>;
  writePngToClipboard(pngBuffer: Buffer): Promise<void>;
  applyImageRedactions?(
    pngBuffer: Buffer,
    redactions: readonly RedactEffectBlock[],
  ): Promise<Buffer>;
  showSaveVideoDialog(defaultFileName: string, extension: "mp4" | "gif"): Promise<string | null>;
  openQuickLook(filePath: string): Promise<{ ok: boolean; error?: string }>;
  startMicTestMeter?(deviceId: string | null, onRms: (rms: number) => void): Promise<() => void>;
}

export interface RecordingManagerDeps {
  readonly backend: RecordingBackend;
  readonly libraryStore: CaptureLibraryStore;
  readonly preferencesStore: RecordingPreferencesStore;
  readonly host: RecordingHost;
  readonly now?: () => number;
  readonly timers?: RecordingTimerAdapter;
  readonly diskCheckIntervalMs?: number;
}

type StoppedRecordEvent = Extract<RecordHelperEvent, { readonly type: "stopped" }>;

async function isRecordingHandleExited(handle: RecordingSessionHandle): Promise<boolean> {
  let resolved = false;
  await Promise.race([
    handle.waitForExit().then(() => {
      resolved = true;
    }),
    new Promise<void>((resolve) => {
      queueMicrotask(resolve);
    }),
  ]);
  return resolved;
}

function isChildKillFailedError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error) {
    return (error as { code?: unknown }).code === "SNAP_CHILD_KILL_FAILED";
  }
  return false;
}

function isPreserveStagingError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "preserveStaging" in error) {
    return (error as { preserveStaging?: unknown }).preserveStaging === true;
  }
  return false;
}

interface LingeringRecordingEntry {
  readonly stagingId: string;
  readonly checkExited: (timeoutMs: number) => Promise<boolean>;
}

interface ActiveHelperSession {
  readonly sessionId: string;
  readonly staging: StagingSessionPaths;
  readonly target: RecordingTarget;
  readonly format: "mp4" | "gif";
  readonly handle: RecordingSessionHandle;
  targetDisplaySnapshot: {
    readonly id: number;
    readonly bounds: Rect;
    readonly scaleFactor: number;
  } | null;
  topologyRevision: number;
  unsubscribe: () => void;
  stopping: boolean;
  aborting: boolean;
  resolvedStop: boolean;
  pauseResumeInFlight: boolean;
  pendingPauseReason: "user" | "space-changed" | null;
  stopWaiters: Array<(event: StoppedRecordEvent | null) => void>;
}

const SAFE_IDENTIFIER_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

function isSafeIdentifier(value: unknown): value is string {
  return typeof value === "string" && SAFE_IDENTIFIER_PATTERN.test(value);
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function formatDefaultVideoName(extension: "mp4" | "gif", nowMs: number): string {
  const date = new Date(nowMs);
  const stamp = `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}-${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`;
  return `snap-recording-${stamp}.${extension}`;
}

function mapWindowsToDisplay(
  windows: readonly WindowSnapTarget[],
  display: RecordingDisplayInfo,
): readonly WindowSnapTarget[] {
  const dx = display.bounds.x;
  const dy = display.bounds.y;
  const dw = display.bounds.width;
  const dh = display.bounds.height;
  const mapped: WindowSnapTarget[] = [];

  for (const target of windows) {
    const left = Math.max(target.bounds.x, dx);
    const top = Math.max(target.bounds.y, dy);
    const right = Math.min(target.bounds.x + target.bounds.width, dx + dw);
    const bottom = Math.min(target.bounds.y + target.bounds.height, dy + dh);
    const width = Math.round(right - left);
    const height = Math.round(bottom - top);
    if (width < 40 || height < 40) continue;

    mapped.push({
      windowId: target.windowId,
      appName: target.appName,
      title: target.title,
      bounds: {
        x: Math.round(left - dx),
        y: Math.round(top - dy),
        width,
        height,
      },
      globalBounds: {
        x: Math.round(target.bounds.x),
        y: Math.round(target.bounds.y),
        width: Math.round(target.bounds.width),
        height: Math.round(target.bounds.height),
      },
    });
  }

  return mapped;
}

function clampLocalRectToDisplay(
  rect: Rect,
  displayWidth: number,
  displayHeight: number,
): Rect | null {
  const maxW = Math.max(0, Math.round(displayWidth));
  const maxH = Math.max(0, Math.round(displayHeight));
  const left = Math.max(0, Math.min(maxW, Math.round(rect.x)));
  const top = Math.max(0, Math.min(maxH, Math.round(rect.y)));
  const right = Math.max(left, Math.min(maxW, Math.round(rect.x + rect.width)));
  const bottom = Math.max(top, Math.min(maxH, Math.round(rect.y + rect.height)));
  const width = right - left;
  const height = bottom - top;
  if (width < RECORDING_LIMITS.minDimensionPx || height < RECORDING_LIMITS.minDimensionPx) {
    return null;
  }
  return { x: left, y: top, width, height };
}

function collectRedactionsForTime(
  doc: VideoProjectDocument,
  targetMs: number,
  leadMarginMs: number,
  trailMarginMs: number,
): RedactEffectBlock[] {
  const matchingClipIds = new Set(
    doc.clips
      .filter(
        (clip) =>
          clip.sourceStartMs <= targetMs + leadMarginMs &&
          clip.sourceEndMs >= targetMs - trailMarginMs,
      )
      .map((clip) => clip.id),
  );
  const matched: RedactEffectBlock[] = [];
  for (const effect of doc.effects) {
    if (!effect.enabled || effect.kind !== "redact") continue;
    if (matchingClipIds.size > 0 && !matchingClipIds.has(effect.clipId)) continue;
    if (
      effect.sourceStartMs <= targetMs + leadMarginMs &&
      effect.sourceEndMs >= targetMs - trailMarginMs
    ) {
      matched.push(effect);
    }
  }
  return matched;
}

function isMacOs15PermissionRevokeError(code: string, message: string): boolean {
  const lowerCode = code.toLowerCase();
  const lowerMsg = message.toLowerCase();
  return (
    lowerCode.includes("3801") ||
    lowerCode.includes("permission") ||
    lowerMsg.includes("-3801") ||
    lowerMsg.includes("declined tcc") ||
    lowerMsg.includes("screen recording permission")
  );
}

function toRecordHelperTarget(target: RecordingTarget): RecordHelperTarget {
  switch (target.kind) {
    case "region":
      return {
        kind: "region",
        displayId: target.displayId,
        localRect: target.localRect,
        scaleFactor: target.scaleFactor,
      };
    case "fullscreen":
      return {
        kind: "fullscreen",
        displayId: target.displayId,
        scaleFactor: target.scaleFactor,
      };
    case "window":
      return {
        kind: "window",
        windowId: target.windowId,
        displayId: target.displayId,
        scaleFactor: target.scaleFactor,
      };
  }
}

function buildPlaceholderFinalizingItem(
  sessionId: string,
  format: "mp4" | "gif",
  width: number,
  height: number,
  nowMs: number,
): CaptureItemSummary {
  const iso = new Date(nowMs).toISOString();
  return {
    id: sessionId,
    createdAt: iso,
    updatedAt: iso,
    width: Math.max(1, Math.round(width)),
    height: Math.max(1, Math.round(height)),
    scaleFactor: 1,
    byteSize: 0,
    imageUrl: "",
    rawImageUrl: "",
    savedPath: null,
    starred: false,
    hasAnnotations: false,
    burnedInRedactions: false,
    tags: [],
    mediaKind: format === "gif" ? "gif" : "video",
  };
}

const SNAP_CLIPBOARD_SNAPSHOT_PATTERN =
  /^snap-clip-[a-zA-Z0-9_-]+-[0-9a-f-]{36}\.(mp4|gif|mov|webm)$/i;

async function isGenuineDirectChildDir(dirPath: string): Promise<boolean> {
  try {
    const st = await lstat(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink()) {
      return false;
    }
    const [resolvedDir, resolvedParent] = await Promise.all([
      realpath(dirPath),
      realpath(dirname(dirPath)),
    ]);
    return (
      normalizeComparablePath(resolvedDir, process.platform) ===
      normalizeComparablePath(join(resolvedParent, basename(dirPath)), process.platform)
    );
  } catch {
    return false;
  }
}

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
  private readonly activeExportJobs = new Map<string, TranscodeJobHandle>();
  private readonly cancelledExportJobIds = new Set<string>();
  private nextExportSeq = 0;
  private readonly itemLatestExportSeq = new Map<string, number>();
  private readonly itemCommittedExportSeq = new Map<string, number>();
  private readonly itemDocSaveSeq = new Map<string, number>();
  private readonly itemLatestSaveDigest = new Map<string, string>();
  private readonly itemExportCommitChains = new Map<string, Promise<void>>();
  private readonly externalPathLockChains = new Map<string, Promise<void>>();
  private readonly caseInsensitiveDeviceCache = new Map<number | bigint, boolean>();
  private readonly activeItemExportJobIds = new Map<string, string>();
  private readonly timelinePreviewCache = new Map<string, VideoTimelinePreview>();
  private readonly timelinePreviewInFlight = new Map<string, Promise<VideoTimelinePreview>>();
  private readonly latestExportedPaths = new Map<string, string>();
  private readonly latestExportedDigests = new Map<string, string>();
  private readonly latestExportedFileHashes = new Map<string, string>();
  private readonly latestExportedPresets = new Map<string, VideoExportPreset>();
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
  private countdownEscapeRegistered = false;

  constructor(deps: RecordingManagerDeps) {
    this.backend = deps.backend;
    this.libraryStore = deps.libraryStore;
    this.preferencesStore = deps.preferencesStore;
    this.host = deps.host;
    this.now = deps.now ?? (() => Date.now());
    this.timers = deps.timers ?? DEFAULT_TIMER_ADAPTER;
    this.diskCheckIntervalMs = deps.diskCheckIntervalMs ?? DISK_CHECK_INTERVAL_MS;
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
    const stopKey = formatShortcutLabel(DEFAULT_HOTKEYS.record, process.platform);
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
      if (session.target.kind === "region") {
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
      this.emitToast({
        id: "discard-confirm",
        tone: "warning",
        title: "确认放弃本次录屏？",
        detail: `不会保存本次内容 · 点击确认或再按 ${formatShortcutLabel(RECORDING_DYNAMIC_HOTKEYS.discard, process.platform)}`,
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
        if (target.kind === "region") {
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
    return this.libraryStore.withItemLock(itemId, async (lockToken) => {
      const loaded = await this.libraryStore.getVideoDocument(itemId, {
        ...options,
        lockToken,
      });
      if (!loaded) {
        return null;
      }
      const verifiedExport = await this.resolveVerifiedVideoExportLocked(itemId, lockToken, {
        allowPresetMismatchForHydration: true,
      }).catch(() => null);
      let hasStaleExportArtifact = Boolean(verifiedExport?.staleLegacyDigest);
      if (!verifiedExport && !hasStaleExportArtifact) {
        const [exportedLibraryPath, trustedSavedPath] = await Promise.all([
          this.libraryStore.resolveExportedFilePath(itemId, lockToken),
          this.libraryStore.getTrustedSavedPath(itemId, lockToken),
        ]);
        if (
          Boolean(exportedLibraryPath) ||
          Boolean(trustedSavedPath) ||
          Boolean(this.getLatestExportedPath(itemId))
        ) {
          hasStaleExportArtifact = true;
        }
      }
      return {
        ...loaded,
        ...(verifiedExport && !verifiedExport.staleLegacyDigest
          ? { verifiedExportPath: verifiedExport.path }
          : {}),
        ...(verifiedExport?.preset && !verifiedExport.staleLegacyDigest
          ? { verifiedExportPreset: verifiedExport.preset }
          : {}),
        ...(hasStaleExportArtifact ? { verifiedExportStale: true } : {}),
      };
    });
  }

  async saveVideoDocument(
    itemId: string,
    document: VideoProjectDocument,
  ): Promise<{ ok: boolean; item?: CaptureItemSummary }> {
    if (isValidVideoProjectDocument(document)) {
      const nextDigest = computeVideoDocumentDigest(migrateVideoDocumentToV2(document));
      this.itemDocSaveSeq.set(itemId, (this.itemDocSaveSeq.get(itemId) ?? 0) + 1);
      this.itemLatestSaveDigest.set(itemId, nextDigest);
    }
    const item = await this.libraryStore.saveVideoDocument(itemId, document);
    if (!item) {
      return { ok: false };
    }
    this.host.notifyHistoryChanged();
    return { ok: true, item };
  }

  private runItemExportCommit<T>(itemId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.itemExportCommitChains.get(itemId) ?? Promise.resolve();
    const resultPromise = prev.then(fn, fn);
    const tail = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    this.itemExportCommitChains.set(itemId, tail);
    void tail.finally(() => {
      if (this.itemExportCommitChains.get(itemId) === tail) {
        this.itemExportCommitChains.delete(itemId);
      }
    });
    return resultPromise;
  }

  private async isDirCaseInsensitive(dirPath: string): Promise<boolean> {
    if (process.platform === "win32") return true;
    if (process.platform !== "darwin") return false;
    let probeDir = await realpath(dirPath).catch(() => resolvePath(dirPath));
    let dirStat: Awaited<ReturnType<typeof stat>> | null = null;
    for (;;) {
      try {
        dirStat = await stat(probeDir);
        break;
      } catch {
        const parent = dirname(probeDir);
        if (parent === probeDir) return true;
        probeDir = parent;
      }
    }
    const cached = this.caseInsensitiveDeviceCache.get(dirStat.dev);
    if (cached !== undefined) {
      return cached;
    }
    let cur = probeDir;
    let curStat = dirStat;
    for (;;) {
      const base = basename(cur);
      const parent = dirname(cur);
      if (parent === cur) {
        this.caseInsensitiveDeviceCache.set(dirStat.dev, true);
        return true;
      }
      const parentStat = await stat(parent).catch(() => null);
      if (parentStat && parentStat.dev === curStat.dev && /[a-zA-Z]/.test(base)) {
        const flipped = base.replace(/[a-zA-Z]/, (ch) =>
          ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase(),
        );
        const result = await stat(join(parent, flipped))
          .then((flipSt) => flipSt.dev === curStat.dev && flipSt.ino === curStat.ino)
          .catch(() => false);
        this.caseInsensitiveDeviceCache.set(dirStat.dev, result);
        return result;
      }
      if (!parentStat || parentStat.dev !== curStat.dev) {
        // Reached a mount boundary on macOS: probe any entry with an ASCII letter inside `cur`.
        const entries = await readdir(cur).catch(() => [] as string[]);
        const sample = entries.find((name) => /[a-zA-Z]/.test(name));
        if (sample) {
          const flipped = sample.replace(/[a-zA-Z]/, (ch) =>
            ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase(),
          );
          const result = await Promise.all([lstat(join(cur, sample)), lstat(join(cur, flipped))])
            .then(([a, b]) => a.dev === b.dev && a.ino === b.ino)
            .catch(() => false);
          this.caseInsensitiveDeviceCache.set(dirStat.dev, result);
          return result;
        }
        this.caseInsensitiveDeviceCache.set(dirStat.dev, true);
        return true;
      }
      cur = parent;
      curStat = parentStat;
    }
  }

  private async normalizeDirEntryPathKey(filePath: string): Promise<string> {
    const absPath = resolvePath(filePath);
    const parentReal = await realpath(dirname(absPath)).catch(() => dirname(absPath));
    const entryPath = join(parentReal, basename(absPath));
    let normalized = normalizeComparablePath(entryPath, process.platform);
    if (process.platform === "darwin") {
      normalized = normalized.normalize("NFC");
    }
    return (await this.isDirCaseInsensitive(parentReal)) ? normalized.toLowerCase() : normalized;
  }

  private async normalizeExternalPathLockKey(filePath: string): Promise<string> {
    const absPath = resolvePath(filePath);
    const resolved = await realpath(absPath).catch(async () => {
      const parentReal = await realpath(dirname(absPath)).catch(() => dirname(absPath));
      return join(parentReal, basename(absPath));
    });
    const resolvedAbs = resolvePath(resolved);
    let normalized = normalizeComparablePath(resolvedAbs, process.platform);
    if (process.platform === "darwin") {
      normalized = normalized.normalize("NFC");
    }
    return (await this.isDirCaseInsensitive(dirname(resolvedAbs)))
      ? normalized.toLowerCase()
      : normalized;
  }

  private async isGenuineRawVideoFile(
    candidatePath: string,
    rawVideoPath: string | null,
  ): Promise<boolean> {
    if (!rawVideoPath) return false;
    try {
      const candidateStat = await lstat(candidatePath);
      if (!candidateStat.isFile() || candidateStat.isSymbolicLink()) {
        return false;
      }
      const rawStat = await lstat(rawVideoPath);
      if (!rawStat.isFile() || rawStat.isSymbolicLink()) {
        return false;
      }
      const [candidateEntryKey, rawEntryKey] = await Promise.all([
        this.normalizeDirEntryPathKey(candidatePath),
        this.normalizeDirEntryPathKey(rawVideoPath),
      ]);
      return candidateEntryKey === rawEntryKey;
    } catch {
      return false;
    }
  }

  private withExternalLockKey<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.externalPathLockChains.get(key) ?? Promise.resolve();
    const resultPromise = prev.then(fn, fn);
    const tail = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    this.externalPathLockChains.set(key, tail);
    void tail.finally(() => {
      if (this.externalPathLockChains.get(key) === tail) {
        this.externalPathLockChains.delete(key);
      }
    });
    return resultPromise;
  }

  private async withExternalPathLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
    // Always lock the stable directory-entry key (`realpath(dirname) + basename`) so replacing a
    // symlink target via `rename()` NEVER changes the lock key mid-flight. If `filePath` currently
    // resolves to a different symlink target, lock both keys in sorted lexicographical order.
    const [entryKey, realKey] = await Promise.all([
      this.normalizeDirEntryPathKey(filePath),
      this.normalizeExternalPathLockKey(filePath),
    ]);
    const keys = realKey !== entryKey ? [entryKey, realKey].toSorted() : [entryKey];
    const acquireAt = (index: number): Promise<T> => {
      const currentKey = keys[index];
      if (currentKey === undefined) {
        return fn();
      }
      return this.withExternalLockKey(currentKey, () => acquireAt(index + 1));
    };
    return acquireAt(0);
  }

  async exportVideo(request: VideoExportRequest): Promise<VideoExportResult> {
    const item = this.libraryStore.getItem(request.itemId);
    if (!item || !isVideoAsset(item)) {
      return { ok: false, error: "找不到可导出的视频资产" };
    }
    if (!this.backend.isAvailable()) {
      return { ok: false, error: this.getBackendUnavailableMessage("视频转码组件不可用") };
    }

    const videoPath = this.libraryStore.getVideoFilePath(request.itemId);
    if (!videoPath) {
      return { ok: false, error: "视频源文件不存在" };
    }

    if (request.jobId !== undefined && !isSafeIdentifier(request.jobId)) {
      return { ok: false, error: "无效的导出任务 ID" };
    }
    const plannedJobId = request.jobId ?? randomUUID();
    if (this.activeExportJobs.has(plannedJobId)) {
      return { ok: false, jobId: plannedJobId, error: "该导出任务已在进行中" };
    }
    if (request.document !== undefined && !isValidVideoProjectDocument(request.document)) {
      return {
        ok: false,
        error: "视频编辑工程数据无效，已中止导出以避免泄露未脱敏内容",
      };
    }

    const exportSeq = ++this.nextExportSeq;
    const docSaveSeqAtStart = this.itemDocSaveSeq.get(request.itemId) ?? 0;
    const requestDocDigest =
      request.document !== undefined
        ? computeVideoDocumentDigest(migrateVideoDocumentToV2(request.document))
        : undefined;
    const isStaleRequestDocument = (): boolean => {
      if (requestDocDigest === undefined) {
        return false;
      }
      if ((this.itemDocSaveSeq.get(request.itemId) ?? 0) === docSaveSeqAtStart) {
        return false;
      }
      // Same-content autosaves that raced while waiting on `itemLock` MUST NOT spuriously cancel
      // the export; only reject when a newer save actually changed the document content.
      return this.itemLatestSaveDigest.get(request.itemId) !== requestDocDigest;
    };
    const isSuperseded = (): boolean =>
      (this.itemLatestExportSeq.get(request.itemId) ?? 0) > exportSeq;

    // For dialog-free `copy` exports, record superseding sequence BEFORE awaiting `getVideoDocument`
    // (which waits on `withItemLock`) so an older export paused inside atomic `copyFileToClipboard`
    // sees `isSuperseded() === true` immediately instead of deadlocking or emitting a late `done`.
    if (request.mode === "copy") {
      this.itemLatestExportSeq.set(request.itemId, exportSeq);
    }

    this.libraryStore.acquireItemRef(request.itemId);
    let userSavePath: string | null = null;
    let tempOutputPath = "";
    let jobId = "";
    let unsub: (() => void) | null = null;
    let cancelled = false;

    try {
      type InitialDocOutcome =
        | { readonly ok: true; readonly document: VideoProjectDocument }
        | {
            readonly ok: false;
            readonly cancelled?: true;
            readonly staleDocument?: true;
            readonly error?: string;
          };

      const initialDocOutcome = await this.libraryStore.withItemLock<InitialDocOutcome>(
        request.itemId,
        async (lockToken) => {
          if (isSuperseded()) {
            return { ok: false, cancelled: true };
          }
          if (isStaleRequestDocument()) {
            return { ok: false, staleDocument: true, error: "工程已更新，请重新导出" };
          }
          const onDiskDoc = await this.libraryStore.getVideoDocument(request.itemId, {
            strict: true,
            lockToken,
          });
          if (!onDiskDoc) {
            return {
              ok: false,
              error: "无法读取视频编辑工程文件，已中止导出以避免泄露未脱敏内容",
            };
          }
          let resolvedDoc = onDiskDoc.document;
          if (request.document !== undefined) {
            if (isSuperseded()) {
              return { ok: false, cancelled: true };
            }
            if (isStaleRequestDocument()) {
              return { ok: false, staleDocument: true, error: "工程已更新，请重新导出" };
            }
            const saved = await this.libraryStore.saveVideoDocument(
              request.itemId,
              request.document,
              { lockToken },
            );
            if (!saved) {
              return {
                ok: false,
                error: "保存视频编辑工程失败，已中止导出",
              };
            }
            resolvedDoc = migrateVideoDocumentToV2(request.document);
          }
          return { ok: true, document: resolvedDoc };
        },
      );
      if (!initialDocOutcome.ok) {
        if (initialDocOutcome.cancelled) {
          return { ok: false, cancelled: true };
        }
        return {
          ok: false,
          ...(initialDocOutcome.staleDocument ? { staleDocument: true } : {}),
          error: initialDocOutcome.error ?? "视频导出失败",
        };
      }
      const document = initialDocOutcome.document;
      const docDigest = computeVideoDocumentDigest(document);
      const exportedDocDigest = computeVideoDocumentDigest({
        ...document,
        exportPreset: request.preset,
      });

      if (request.preset === "gif-compact" && document) {
        const effectiveMs = computeEffectiveDurationMs(document);
        if (effectiveMs > RECORDING_LIMITS.gifHardDurationMs) {
          return {
            ok: false,
            error: "GIF 导出上限为 30 秒，请先在时间轴裁短后再导出",
          };
        }
      }

      const extension: "mp4" | "gif" = request.preset === "gif-compact" ? "gif" : "mp4";
      if (request.mode === "save") {
        userSavePath = await this.host.showSaveVideoDialog(
          formatDefaultVideoName(extension, this.now()),
          extension,
        );
        if (!userSavePath) {
          return { ok: false, cancelled: true };
        }
      }

      jobId = plannedJobId;
      if (this.activeExportJobs.has(jobId)) {
        return { ok: false, jobId, error: "该导出任务已在进行中" };
      }
      // If a newer export for this item already started while we awaited saveVideoDocument or
      // the Save-As dialog, abort immediately so stale pre-edit snapshots can never overwrite it.
      if (isSuperseded()) {
        return { ok: false, jobId, cancelled: true };
      }
      // Supersede any older in-flight export on the same item so an older unredacted export
      // finishing late can never overwrite latestExportedPaths or library exported.* variants.
      this.itemLatestExportSeq.set(request.itemId, exportSeq);
      const previousItemJobId = this.activeItemExportJobIds.get(request.itemId);
      if (previousItemJobId && previousItemJobId !== jobId) {
        this.cancelExport(previousItemJobId);
      }
      this.activeItemExportJobIds.set(request.itemId, jobId);

      tempOutputPath = userSavePath
        ? join(dirname(userSavePath), `.${basename(userSavePath)}.snap-tmp-${jobId}.${extension}`)
        : join(tmpdir(), `snap-export-${item.id}-${jobId}.${extension}`);

      const edited = document ? hasVideoEdits(document) : false;
      const needsComposite = document ? needsVideoCompositeExport(document) : false;
      const explicitlyMuted = Boolean(
        document && (document.audio.mute || document.clips.some((clip) => clip.mute)),
      );
      const format: TranscodeHelperFormat =
        request.preset === "mp4-original" && !edited && !needsComposite && !explicitlyMuted
          ? "faststart-remux"
          : request.preset;

      const candidateTelemetryPath = this.libraryStore.getTelemetryFilePath(request.itemId);
      let existingTelemetryPath: string | undefined;
      if (candidateTelemetryPath) {
        try {
          await access(candidateTelemetryPath);
          existingTelemetryPath = candidateTelemetryPath;
        } catch {
          existingTelemetryPath = undefined;
        }
      }

      const config: TranscodeHelperConfig = {
        inputPath: videoPath,
        outputPath: tempOutputPath,
        format,
        ...(document &&
        (edited || needsComposite || explicitlyMuted || request.preset !== "mp4-original")
          ? {
              clips: document.clips,
              globalEffects: document.globalEffects,
              effects: document.effects,
              muteAudio: document.audio.mute,
              ...(existingTelemetryPath ? { telemetryPath: existingTelemetryPath } : {}),
            }
          : {}),
        ...(request.preset === "gif-compact"
          ? {
              gifMaxWidth: RECORDING_LIMITS.gifMaxWidth,
              gifFps: RECORDING_LIMITS.gifDefaultFps,
            }
          : {}),
        ...(request.preset === "mp4-pr-10mb"
          ? {
              prMaxBytes: RECORDING_LIMITS.prMaxBytes,
            }
          : {}),
      };

      const job = this.backend.startTranscode(config, jobId);
      this.activeExportJobs.set(jobId, job);

      unsub = job.onEvent((event) => {
        if (event.type === "progress") {
          this.host.broadcastExportProgress({
            jobId,
            itemId: request.itemId,
            preset: request.preset,
            progress: event.progress,
            ...(event.stage ? { stage: event.stage } : {}),
            status: "running",
          });
        } else if (event.type === "error" && event.code === "cancelled") {
          cancelled = true;
        }
      });

      const doneEvent = await job.done;
      if (cancelled || this.cancelledExportJobIds.has(jobId) || isSuperseded()) {
        cancelled = true;
        throw new Error("导出已取消");
      }

      // Serialize per-item commit (rename + library update + latestExportedPaths) so concurrent
      // exports for the same item can never interleave or overwrite a newer export's share path
      // or library variant with an older unredacted output.
      const commitOutcome = await this.runItemExportCommit(request.itemId, async () => {
        if (cancelled || this.cancelledExportJobIds.has(jobId) || isSuperseded()) {
          cancelled = true;
          throw new Error("导出已取消");
        }
        // Once atomic commit begins (renaming to userSavePath or moving into the library),
        // unregister the job so concurrent cancelExport() honestly returns { ok: false }.
        this.activeExportJobs.delete(jobId);
        const diskCommit = await this.libraryStore.withItemLock(
          request.itemId,
          async (lockToken) => {
            // Re-validate video.json strictly inside itemLock before committing any external file
            // or library variant so concurrent edits saved during transcode (e.g. adding redaction C
            // while B was transcoding) can NEVER be overwritten or delivered with stale B output.
            const latestDiskDoc = await this.libraryStore.getVideoDocument(request.itemId, {
              strict: true,
              lockToken,
            });
            if (
              !latestDiskDoc ||
              computeVideoDocumentDigest(latestDiskDoc.document) !== docDigest
            ) {
              await rm(doneEvent.outputPath, { force: true }).catch(() => undefined);
              throw Object.assign(new Error("工程已更新，请重新导出"), { staleDocument: true });
            }

            const exportedFileHash = await computeFileSha256(doneEvent.outputPath);
            if (!exportedFileHash) {
              await rm(doneEvent.outputPath, { force: true }).catch(() => undefined);
              throw new Error("无法校验导出文件完整性，已中止导出");
            }

            let renamedToUserSavePath = false;
            let recorded: Awaited<ReturnType<typeof this.libraryStore.recordExportedVariant>> =
              null;
            let refreshedItem: CaptureItemSummary | undefined;
            let exportWarning: string | undefined;

            if (userSavePath !== null) {
              const targetUserSavePath = userSavePath;
              // Hold the external path lock across BOTH the external rename/eviction AND copying
              // into the library so another video's concurrent Save-As to the same external path
              // can never swap bytes before recordExportedVariant stages & hashes them.
              await this.withExternalPathLock(targetUserSavePath, async () => {
                if (isSuperseded()) {
                  await rm(doneEvent.outputPath, { force: true }).catch(() => undefined);
                  cancelled = true;
                  throw new Error("导出已被更新的导出任务替代");
                }
                await this.libraryStore.prepareExportTargetForOverwrite(
                  request.itemId,
                  targetUserSavePath,
                  lockToken,
                );
                await rename(doneEvent.outputPath, targetUserSavePath);
                renamedToUserSavePath = true;
                // Evict any OTHER item whose latestExportedPaths pointed to this external Save-As
                // path, since its bytes now belong to this item (not the previous item).
                const [writtenEntryKey, writtenRealKey] = await Promise.all([
                  this.normalizeDirEntryPathKey(targetUserSavePath),
                  this.normalizeExternalPathLockKey(targetUserSavePath),
                ]);
                for (const [otherItemId, otherPath] of Array.from(
                  this.latestExportedPaths.entries(),
                )) {
                  if (otherItemId === request.itemId) continue;
                  const [otherEntryKey, otherRealKey] = await Promise.all([
                    this.normalizeDirEntryPathKey(otherPath),
                    this.normalizeExternalPathLockKey(otherPath),
                  ]);
                  if (
                    otherEntryKey === writtenEntryKey ||
                    otherRealKey === writtenRealKey ||
                    otherEntryKey === writtenRealKey ||
                    otherRealKey === writtenEntryKey
                  ) {
                    this.latestExportedPaths.delete(otherItemId);
                    this.latestExportedDigests.delete(otherItemId);
                    this.latestExportedFileHashes.delete(otherItemId);
                    this.latestExportedPresets.delete(otherItemId);
                  }
                }

                if (isSuperseded()) {
                  if ((this.itemCommittedExportSeq.get(request.itemId) ?? 0) < exportSeq) {
                    this.latestExportedPaths.set(request.itemId, targetUserSavePath);
                    this.latestExportedDigests.set(request.itemId, exportedDocDigest);
                    this.latestExportedFileHashes.set(request.itemId, exportedFileHash);
                    this.latestExportedPresets.set(request.itemId, request.preset);
                    this.itemCommittedExportSeq.set(request.itemId, exportSeq);
                  }
                  cancelled = true;
                  throw new Error("导出已被更新的导出任务替代");
                }

                try {
                  recorded = await this.libraryStore.recordExportedVariant(
                    request.itemId,
                    targetUserSavePath,
                    {
                      mediaKind: extension === "gif" ? "gif" : "video",
                      exportPreset: request.preset,
                      savedPath: targetUserSavePath,
                      moveSource: false,
                      documentDigest: exportedDocDigest,
                      fileHash: exportedFileHash,
                      lockToken,
                    },
                  );
                } catch (recordError) {
                  const newerAlreadyCommitted =
                    (this.itemCommittedExportSeq.get(request.itemId) ?? 0) > exportSeq;
                  let invalidateDetail = "";
                  if (!newerAlreadyCommitted) {
                    try {
                      await this.libraryStore.invalidateExportedVariant(request.itemId, {
                        preservePaths: [targetUserSavePath],
                        exportPreset: request.preset,
                        documentDigest: exportedDocDigest,
                        fileHash: exportedFileHash,
                        lockToken,
                      });
                    } catch (invalidateError) {
                      invalidateDetail =
                        invalidateError instanceof Error
                          ? `（清理旧成片缓存也失败：${invalidateError.message}）`
                          : "（清理旧成片缓存也失败）";
                    }
                    refreshedItem = this.libraryStore.getItem(request.itemId) ?? undefined;
                  }
                  const detail =
                    recordError instanceof Error
                      ? recordError.message
                      : "请前往目标目录查看导出文件";
                  exportWarning = `文件已保存，但更新历史库记录失败：${detail}${invalidateDetail}`;
                }
              });
            } else {
              if (isSuperseded()) {
                await rm(doneEvent.outputPath, { force: true }).catch(() => undefined);
                cancelled = true;
                throw new Error("导出已被更新的导出任务替代");
              }
              recorded = await this.libraryStore.recordExportedVariant(
                request.itemId,
                doneEvent.outputPath,
                {
                  mediaKind: extension === "gif" ? "gif" : "video",
                  exportPreset: request.preset,
                  savedPath: null,
                  moveSource: true,
                  documentDigest: exportedDocDigest,
                  fileHash: exportedFileHash,
                  lockToken,
                },
              );
            }

            // Immediately sync latestExportedPaths / latestExportedDigests / latestExportedFileHashes
            // once disk commit succeeds (BEFORE async clipboard writes or post-commit supersede checks)
            // so a later failed export can never fall back to an older unredacted external Save-As file.
            const committedOutputPath = userSavePath ?? recorded?.exportedPath ?? null;
            if (
              committedOutputPath &&
              (recorded || renamedToUserSavePath) &&
              (this.itemCommittedExportSeq.get(request.itemId) ?? 0) < exportSeq
            ) {
              this.latestExportedPaths.set(request.itemId, committedOutputPath);
              this.latestExportedDigests.set(request.itemId, exportedDocDigest);
              this.latestExportedFileHashes.set(request.itemId, exportedFileHash);
              this.latestExportedPresets.set(request.itemId, request.preset);
              this.itemCommittedExportSeq.set(request.itemId, exportSeq);
            }

            // Execute clipboard snapshot materialization and delivery INSIDE `withItemLock` so
            // `saveVideoDocument()` cannot commit a newer redaction mid-clipboard-write, and delayed
            // OS file-URL pastes always read an immutable snapshot instead of mutable `exported.mp4`.
            let copiedToClipboard: boolean | undefined;
            let clipboardError: string | undefined;
            if (request.mode === "copy" && recorded && !isSuperseded()) {
              const isolatedCopyPath = await this.materializeClipboardCopyPath(
                request.itemId,
                recorded.exportedPath,
                exportedFileHash,
              );
              if (!isolatedCopyPath) {
                copiedToClipboard = false;
                clipboardError = "无法创建安全的剪贴板快照文件";
                this.emitToast({
                  tone: "warning",
                  title: "文件已导出，但写入剪贴板失败",
                  detail: clipboardError,
                });
              } else {
                const clip = await this.backend
                  .copyFileToClipboard(isolatedCopyPath)
                  .catch((clipError: unknown) => ({
                    ok: false as const,
                    error: clipError instanceof Error ? clipError.message : "写入剪贴板失败",
                  }));
                copiedToClipboard = clip.ok;
                if (!clip.ok && !isSuperseded()) {
                  clipboardError =
                    clip.error ?? getPlatformLabels(process.platform).fallbackRevealHint;
                  this.emitToast({
                    tone: "warning",
                    title: "文件已导出，但写入剪贴板失败",
                    detail: clipboardError,
                  });
                }
              }
            }

            return {
              recorded,
              refreshedItem,
              exportWarning,
              renamedToUserSavePath,
              copiedToClipboard,
              clipboardError,
            };
          },
        );

        const { recorded, refreshedItem, exportWarning, copiedToClipboard, clipboardError } =
          diskCommit;

        if (!recorded && userSavePath === null) {
          await rm(tempOutputPath, { force: true }).catch(() => undefined);
          const errorMessage = "原视频已被删除，无法保存导出文件";
          this.host.broadcastExportProgress({
            jobId,
            itemId: request.itemId,
            preset: request.preset,
            progress: 0,
            status: "error",
            error: errorMessage,
          });
          return {
            kind: "error" as const,
            result: { ok: false, jobId, error: errorMessage } as VideoExportResult,
          };
        }

        if (isSuperseded()) {
          cancelled = true;
          throw new Error("导出已被更新的导出任务替代");
        }

        const finalOutputPath = userSavePath ?? recorded?.exportedPath ?? doneEvent.outputPath;

        this.host.broadcastExportProgress({
          jobId,
          itemId: request.itemId,
          preset: request.preset,
          progress: 1,
          status: "done",
          outputPath: finalOutputPath,
        });
        this.host.notifyHistoryChanged();

        const returnedItem = recorded?.item ?? refreshedItem;
        return {
          kind: "ok" as const,
          result: {
            ok: true,
            jobId,
            ...(returnedItem ? { item: returnedItem } : {}),
            outputPath: finalOutputPath,
            byteSize: doneEvent.sizeBytes,
            ...(copiedToClipboard !== undefined ? { copiedToClipboard } : {}),
            ...(clipboardError ? { clipboardError } : {}),
            ...(exportWarning ? { warning: exportWarning } : {}),
          } as VideoExportResult,
        };
      });

      return commitOutcome.result;
    } catch (error) {
      if (tempOutputPath) {
        await rm(tempOutputPath, { force: true }).catch(() => undefined);
      }
      const message = error instanceof Error ? error.message : "视频导出失败";
      const isCancelled =
        cancelled ||
        (jobId !== null && this.cancelledExportJobIds.has(jobId)) ||
        message.toLowerCase().includes("cancel") ||
        message.includes("取消");
      if (jobId) {
        this.host.broadcastExportProgress({
          jobId,
          itemId: request.itemId,
          preset: request.preset,
          progress: 0,
          status: isCancelled ? "cancelled" : "error",
          ...(isCancelled ? {} : { error: message }),
        });
      }
      const isStaleDocument = Boolean(
        error &&
        typeof error === "object" &&
        "staleDocument" in error &&
        (error as { staleDocument?: unknown }).staleDocument === true,
      );
      if (isCancelled) {
        return { ok: false, ...(jobId ? { jobId } : {}), cancelled: true };
      }
      return {
        ok: false,
        ...(jobId ? { jobId } : {}),
        ...(isStaleDocument ? { staleDocument: true } : {}),
        error: message,
      };
    } finally {
      unsub?.();
      if (jobId) {
        this.activeExportJobs.delete(jobId);
        this.cancelledExportJobIds.delete(jobId);
        if (this.activeItemExportJobIds.get(request.itemId) === jobId) {
          this.activeItemExportJobIds.delete(request.itemId);
        }
      }
      this.libraryStore.releaseItemRef(request.itemId);
    }
  }

  cancelExport(jobId: string): { ok: boolean } {
    const activeJob = this.activeExportJobs.get(jobId);
    if (activeJob) {
      this.cancelledExportJobIds.add(jobId);
      activeJob.cancel();
      return { ok: true };
    }
    if (this.activeFinalizingJob && this.activeFinalizingJob.jobId === jobId) {
      this.activeFinalizingJob.cancel();
      return { ok: true };
    }
    return { ok: false };
  }

  async runPreviewQuickExport(
    itemId: string,
    preset: Extract<VideoExportPreset, "mp4-pr-10mb" | "gif-compact">,
  ): Promise<void> {
    const item = this.libraryStore.getItem(itemId);
    if (!item || !isVideoAsset(item)) return;

    const jobId = randomUUID();
    const label = preset === "gif-compact" ? "正在转换 GIF…" : "正在压缩至 <10MB…";
    this.host.showPreviewChip({
      item,
      badgeText: label,
      mediaKind: item.mediaKind ?? "video",
      posterUrl: item.posterUrl,
      mediaUrl: item.mediaUrl,
      durationMs: item.durationMs,
      finalizingJob: {
        jobId,
        label,
        progress: 0,
        cancellable: true,
      },
    });

    const result = await this.exportVideo({
      itemId,
      preset,
      mode: "copy",
      jobId,
    });

    if (result.ok && result.item) {
      this.host.showPreviewChip({
        item: result.item,
        badgeText:
          preset === "gif-compact" ? "GIF 已存 · 可粘贴/拖出" : "已压缩 <10MB · 可粘贴/拖出",
        mediaKind: result.item.mediaKind ?? (preset === "gif-compact" ? "gif" : "video"),
        posterUrl: result.item.posterUrl,
        mediaUrl: result.item.mediaUrl,
        durationMs: result.item.durationMs,
        finalizingJob: null,
      });
      return;
    }

    this.host.dismissPreviewChip();
    if (!result.cancelled && result.error) {
      this.emitToast({
        tone: "error",
        title: preset === "gif-compact" ? "转换 GIF 失败" : "压缩失败",
        detail: result.error,
      });
    }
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
    const item = this.libraryStore.getItem(itemId);
    if (!item || !isVideoAsset(item)) {
      return { ok: false, error: "找不到待抽帧的视频资产" };
    }
    if (!this.backend.isAvailable()) {
      return { ok: false, error: this.getBackendUnavailableMessage("视频抽帧组件不可用") };
    }
    const videoPath = this.libraryStore.getVideoFilePath(itemId);
    if (!videoPath) {
      return { ok: false, error: "视频源文件不存在" };
    }

    const tempPngPath = join(tmpdir(), `snap-frame-${itemId}-${randomUUID()}.png`);
    this.libraryStore.acquireItemRef(itemId);
    try {
      const loadedDoc = await this.libraryStore.getVideoDocument(itemId, { strict: true });
      if (!loadedDoc) {
        return { ok: false, error: "无法读取视频编辑工程文件，已中止抽帧以避免泄露未脱敏画面" };
      }
      let activeDoc = loadedDoc.document;
      if (options.document !== undefined) {
        if (!isValidVideoProjectDocument(options.document)) {
          return { ok: false, error: "视频编辑工程数据无效，已中止抽帧以避免泄露未脱敏画面" };
        }
        activeDoc = migrateVideoDocumentToV2(options.document);
      }

      const fps = activeDoc && activeDoc.source.fps > 0 ? activeDoc.source.fps : 30;
      const frameDurationMs = 1000 / fps;
      // Input-seeking decoders (e.g. FFmpeg `-ss`) may advance to the next frame (+1 frame)
      // whose display interval spans another +1 frame, while macOS EOF fallback steps back up
      // to 34ms even at 60fps+, so widen both lead (2 frames) and trail (max(40ms, 1 frame)).
      const trailMarginMs = Math.max(40, frameDurationMs + 1);
      const initialRedactions = activeDoc
        ? collectRedactionsForTime(activeDoc, timeMs, frameDurationMs * 2 + 1, trailMarginMs)
        : [];

      const extracted = await this.backend.extractFrame(
        videoPath,
        timeMs,
        tempPngPath,
        initialRedactions.length > 0 ? { redactions: initialRedactions } : undefined,
      );
      if (!extracted.ok) {
        return { ok: false, error: extracted.error ?? "视频抽帧失败" };
      }

      // Deduplicate by exact RedactEffectBlock reference (never by block.id alone) so distinct
      // redaction regions are never silently dropped even if a legacy document shared an ID.
      const appliedBlocks = new Set<RedactEffectBlock>(
        extracted.redactionsApplied ? initialRedactions : [],
      );
      const pendingRedactions: RedactEffectBlock[] = [];
      const pendingBlockSet = new Set<RedactEffectBlock>();
      const pushPending = (blocks: readonly RedactEffectBlock[]): void => {
        for (const block of blocks) {
          if (appliedBlocks.has(block) || pendingBlockSet.has(block)) continue;
          pendingBlockSet.add(block);
          pendingRedactions.push(block);
        }
      };

      if (!extracted.redactionsApplied) {
        pushPending(initialRedactions);
      }
      if (extracted.actualTimeMs !== undefined && activeDoc) {
        // Also verify against the ACTUAL decoded frame display interval
        // `[actualTimeMs, actualTimeMs + actualFrameDurationMs)` so both VFR gaps and
        // long held VFR frames can never leak a redaction starting mid-frame.
        const actualLeadMs =
          extracted.actualFrameDurationMs !== undefined && extracted.actualFrameDurationMs > 0
            ? Math.max(frameDurationMs, extracted.actualFrameDurationMs) + 1
            : frameDurationMs + 1;
        pushPending(collectRedactionsForTime(activeDoc, extracted.actualTimeMs, actualLeadMs, 1));
      }

      // Fail closed if the backend could not determine the actual display duration of this
      // decoded frame (e.g. AVAssetReader demux failure on a VFR clip) while uncovered active
      // redactions still exist at or after the decoded frame's timestamp.
      const anchorFrameMs = extracted.actualTimeMs ?? timeMs;
      const hasUncoveredFutureRedaction =
        activeDoc !== null &&
        (extracted.actualFrameDurationMs === undefined || extracted.actualFrameDurationMs <= 0) &&
        activeDoc.effects.some(
          (effect) =>
            effect.enabled &&
            effect.kind === "redact" &&
            !appliedBlocks.has(effect) &&
            !pendingBlockSet.has(effect) &&
            (extracted.actualTimeMs === undefined || effect.sourceEndMs >= anchorFrameMs),
        );
      if (hasUncoveredFutureRedaction) {
        return {
          ok: false,
          error: "无法确认当前视频帧的精确持续时长，为防止隐私遮罩遗漏，请先导出成片后再抽帧",
        };
      }

      let pngBuffer: Buffer = await readFile(extracted.outputPath);
      if (pendingRedactions.length > 0) {
        if (!this.host.applyImageRedactions) {
          return {
            ok: false,
            error: "当前帧包含隐私遮罩，无法直接抽取未脱敏原帧，请先导出成片",
          };
        }
        pngBuffer = await this.host.applyImageRedactions(pngBuffer, pendingRedactions);
      }
      const safeScale = item.scaleFactor > 0 ? item.scaleFactor : 1;
      const physicalWidth = extracted.width || item.width;
      const physicalHeight = extracted.height || item.height;
      const logicalWidth = Math.max(1, Math.round(physicalWidth / safeScale));
      const logicalHeight = Math.max(1, Math.round(physicalHeight / safeScale));
      const frameItem = await this.libraryStore.createItem({
        pngBuffer,
        width: logicalWidth,
        height: logicalHeight,
        scaleFactor: safeScale,
        savedPath: null,
        appName: item.appName,
        windowTitle: item.windowTitle,
      });
      this.host.notifyCaptureCreated(frameItem);

      const action = options.action ?? "studio";
      if (action === "studio") {
        this.host.openItemInStudio(frameItem.id);
      } else if (action === "pin") {
        await this.host.createPinForImageItem(frameItem.id);
      } else if (action === "copy") {
        await this.host.writePngToClipboard(pngBuffer);
        this.host.showPreviewChip({
          item: frameItem,
          badgeText: "视频帧已复制",
          mediaKind: "image",
        });
      }

      return { ok: true, item: frameItem };
    } catch (error) {
      const message = error instanceof Error ? error.message : "视频抽帧失败";
      return { ok: false, error: message };
    } finally {
      this.libraryStore.releaseItemRef(itemId);
      await rm(tempPngPath, { force: true }).catch(() => undefined);
    }
  }

  async openQuickLook(itemId: string): Promise<{ ok: boolean; error?: string }> {
    const filePath = await this.libraryStore.getPrimaryMediaFilePath(itemId);
    if (!filePath) {
      return { ok: false, error: "找不到可预览的媒体文件" };
    }
    return this.host.openQuickLook(filePath);
  }

  getLatestExportedPath(itemId: string): string | null {
    if (this.libraryStore.getItem(itemId) === null) {
      this.latestExportedPaths.delete(itemId);
      this.latestExportedDigests.delete(itemId);
      this.latestExportedFileHashes.delete(itemId);
      this.latestExportedPresets.delete(itemId);
      return null;
    }
    return this.latestExportedPaths.get(itemId) ?? null;
  }

  getLatestExportedDigest(itemId: string): string | undefined {
    if (this.libraryStore.getItem(itemId) === null) {
      this.latestExportedPaths.delete(itemId);
      this.latestExportedDigests.delete(itemId);
      this.latestExportedFileHashes.delete(itemId);
      this.latestExportedPresets.delete(itemId);
      return undefined;
    }
    return this.latestExportedDigests.get(itemId);
  }

  getLatestExportedFileHash(itemId: string): string | undefined {
    if (this.libraryStore.getItem(itemId) === null) {
      this.latestExportedPaths.delete(itemId);
      this.latestExportedDigests.delete(itemId);
      this.latestExportedFileHashes.delete(itemId);
      this.latestExportedPresets.delete(itemId);
      return undefined;
    }
    return this.latestExportedFileHashes.get(itemId);
  }

  getLatestExportedPreset(itemId: string): VideoExportPreset | undefined {
    if (this.libraryStore.getItem(itemId) === null) {
      this.latestExportedPaths.delete(itemId);
      this.latestExportedDigests.delete(itemId);
      this.latestExportedFileHashes.delete(itemId);
      this.latestExportedPresets.delete(itemId);
      return undefined;
    }
    return this.latestExportedPresets.get(itemId);
  }

  private resolveExportPresetCompatibility(
    candidatePath: string,
    recordedPreset: VideoExportPreset | undefined,
    targetPreset: VideoExportPreset,
  ): {
    readonly effectivePreset: VideoExportPreset | undefined;
    readonly matchesTarget: boolean;
  } | null {
    const isGifPath = candidatePath.toLowerCase().endsWith(".gif");
    const effectivePreset: VideoExportPreset | undefined =
      recordedPreset ?? (isGifPath ? "gif-compact" : undefined);
    if (effectivePreset !== undefined) {
      if (
        (isGifPath && effectivePreset !== "gif-compact") ||
        (!isGifPath && effectivePreset === "gif-compact")
      ) {
        return null;
      }
      return { effectivePreset, matchesTarget: effectivePreset === targetPreset };
    }
    return {
      effectivePreset: undefined,
      matchesTarget: !isGifPath && targetPreset !== "gif-compact",
    };
  }

  private async verifyExportedMediaCandidate(
    candidatePath: string | null | undefined,
    expectedDigest: string | undefined,
    expectedHash: string | undefined,
    currentDigest: string,
    itemHasVideoEdits: boolean,
    docHasEdits: boolean,
    rawVideoPath: string | null,
    expectedExportPreset: VideoExportPreset,
  ): Promise<{ readonly path: string; readonly expectedHash: string } | null> {
    if (!candidatePath || expectedHash === undefined) return null;
    const resolved = await resolveVideoMediaVariantPath({
      variant: "exported",
      latestExportedPath: candidatePath,
      rawVideoPath,
    });
    if (!resolved) return null;
    const digestMatches =
      expectedDigest === currentDigest ||
      (expectedDigest === undefined &&
        !itemHasVideoEdits &&
        !docHasEdits &&
        expectedExportPreset === "mp4-original");
    if (!digestMatches) return null;
    const actualHash = await computeFileSha256(resolved);
    return actualHash === expectedHash ? { path: resolved, expectedHash } : null;
  }

  /**
   * Resolves a verified share/drag/reveal media path for a video/GIF item:
   * - Validates `video.json` strictly and verifies digest + SHA-256 hash on every exported file.
   * - Always prefers the item-locked library `exported.*` copy over external Save-As paths.
   * - Never falls back to unredacted `raw.mp4` when edits exist, GIF mode is active, or an
   *   exported/saved variant fails verification.
   */
  async resolveVerifiedVideoMediaPath(
    itemId: string,
    variant?: StudioMediaDragVariant,
  ): Promise<string | null> {
    const item = this.libraryStore.getItem(itemId);
    if (!item || !isVideoAsset(item)) {
      return null;
    }
    return this.libraryStore.withItemLock(itemId, (lockToken) =>
      this.resolveVerifiedVideoMediaPathLocked(itemId, variant, lockToken),
    );
  }

  private async resolveVerifiedVideoExportLocked(
    itemId: string,
    lockToken: symbol,
    options?: { readonly allowPresetMismatchForHydration?: boolean },
  ): Promise<{
    readonly path: string;
    readonly preset?: VideoExportPreset;
    readonly staleLegacyDigest?: boolean;
  } | null> {
    const currentItem = this.libraryStore.getItem(itemId);
    if (!currentItem || !isVideoAsset(currentItem)) {
      return null;
    }
    const loadedDoc = await this.libraryStore.getVideoDocument(itemId, {
      strict: true,
      lockToken,
    });
    if (!loadedDoc) {
      return null;
    }
    const currentDigest = computeVideoDocumentDigest(loadedDoc.document);
    const docHasEdits = hasVideoEdits(loadedDoc.document);
    const allowPresetMismatchForHydration = options?.allowPresetMismatchForHydration === true;
    const [exportedLibraryPath, trustedSavedPath, rawVideoPath] = await Promise.all([
      this.libraryStore.resolveExportedFilePath(itemId, lockToken),
      this.libraryStore.getTrustedSavedPath(itemId, lockToken),
      this.libraryStore.resolveMediaFilePath(itemId, "raw"),
    ]);
    const latestExportedPath = this.getLatestExportedPath(itemId);
    const latestDigest = this.getLatestExportedDigest(itemId);
    const latestHash = this.getLatestExportedFileHash(itemId);
    const latestPreset = this.getLatestExportedPreset(itemId);
    const libraryDigest = this.libraryStore.getExportedDocumentDigest(itemId);
    const libraryHash = this.libraryStore.getExportedFileHash(itemId);
    const libraryPreset = this.libraryStore.getExportedPreset(itemId);

    const verifyCandidateForExport = async (
      candidatePath: string,
      recordedDigest: string | undefined,
      recordedHash: string | undefined,
      recordedPreset: VideoExportPreset | undefined,
    ): Promise<{
      readonly path: string;
      readonly preset?: VideoExportPreset;
      readonly staleLegacyDigest?: boolean;
    } | null> => {
      const compat = this.resolveExportPresetCompatibility(
        candidatePath,
        recordedPreset,
        loadedDoc.document.exportPreset,
      );
      if (!compat) {
        return null;
      }
      const { effectivePreset, matchesTarget } = compat;
      if (matchesTarget) {
        const verifiedExact = await this.verifyExportedMediaCandidate(
          candidatePath,
          recordedDigest,
          recordedHash,
          currentDigest,
          currentItem.hasVideoEdits === true,
          docHasEdits,
          rawVideoPath,
          loadedDoc.document.exportPreset,
        );
        if (verifiedExact) {
          return {
            path: verifiedExact.path,
            ...(effectivePreset ? { preset: effectivePreset } : {}),
          };
        }
      }
      if (
        allowPresetMismatchForHydration &&
        effectivePreset !== undefined &&
        effectivePreset !== loadedDoc.document.exportPreset
      ) {
        const presetDigest = computeVideoDocumentDigest({
          ...loadedDoc.document,
          exportPreset: effectivePreset,
        });
        const verifiedOtherPreset = await this.verifyExportedMediaCandidate(
          candidatePath,
          recordedDigest,
          recordedHash,
          presetDigest,
          currentItem.hasVideoEdits === true,
          docHasEdits,
          rawVideoPath,
          effectivePreset,
        );
        if (verifiedOtherPreset) {
          return { path: verifiedOtherPreset.path, preset: effectivePreset };
        }
        // Legacy cross-preset exports recorded `recordedDigest` with the document's original
        // preset while setting `exportedPresets` to the exported preset: flag stale so Studio
        // forces re-export consistently with drag & copy instead of leaving `needsExportSync=false`.
        const verifiedLegacyCrossPreset = await this.verifyExportedMediaCandidate(
          candidatePath,
          recordedDigest,
          recordedHash,
          currentDigest,
          currentItem.hasVideoEdits === true,
          docHasEdits,
          rawVideoPath,
          loadedDoc.document.exportPreset,
        );
        if (verifiedLegacyCrossPreset) {
          return {
            path: verifiedLegacyCrossPreset.path,
            preset: effectivePreset,
            staleLegacyDigest: true,
          };
        }
      }
      return null;
    };

    if (
      exportedLibraryPath &&
      (!latestExportedPath || (latestHash !== undefined && libraryHash === latestHash))
    ) {
      const libCandidatePreset =
        libraryPreset ??
        (latestHash !== undefined && libraryHash === latestHash ? latestPreset : undefined);
      const verifiedLib = await verifyCandidateForExport(
        exportedLibraryPath,
        libraryDigest,
        libraryHash,
        libCandidatePreset,
      );
      if (verifiedLib) {
        return verifiedLib;
      }
    }
    if (latestExportedPath) {
      return this.withExternalPathLock(latestExportedPath, async () => {
        if (this.getLatestExportedPath(itemId) !== latestExportedPath) {
          return null;
        }
        return verifyCandidateForExport(latestExportedPath, latestDigest, latestHash, latestPreset);
      });
    }
    if (trustedSavedPath) {
      return this.withExternalPathLock(trustedSavedPath, async () => {
        return verifyCandidateForExport(
          trustedSavedPath,
          libraryDigest,
          libraryHash,
          libraryPreset,
        );
      });
    }
    return null;
  }

  private async resolveVerifiedVideoMediaPathLocked(
    itemId: string,
    variant: StudioMediaDragVariant | undefined,
    lockToken: symbol,
  ): Promise<string | null> {
    if (variant === "exported") {
      const verified = await this.resolveVerifiedVideoExportLocked(itemId, lockToken);
      return verified?.path ?? null;
    }

    const currentItem = this.libraryStore.getItem(itemId);
    if (!currentItem || !isVideoAsset(currentItem)) {
      return null;
    }
    const loadedDoc = await this.libraryStore.getVideoDocument(itemId, {
      strict: true,
      lockToken,
    });
    if (!loadedDoc) {
      return null;
    }
    const currentDigest = computeVideoDocumentDigest(loadedDoc.document);
    const docHasEdits = hasVideoEdits(loadedDoc.document);
    const [exportedLibraryPath, trustedSavedPath, primaryPath, rawVideoPath] = await Promise.all([
      this.libraryStore.resolveExportedFilePath(itemId, lockToken),
      this.libraryStore.getTrustedSavedPath(itemId, lockToken),
      this.libraryStore.getPrimaryMediaFilePath(itemId, lockToken),
      this.libraryStore.resolveMediaFilePath(itemId, "raw"),
    ]);
    const latestExportedPath = this.getLatestExportedPath(itemId);
    const libraryDigest = this.libraryStore.getExportedDocumentDigest(itemId);
    const libraryHash = this.libraryStore.getExportedFileHash(itemId);

    if (variant === "primary") {
      if (currentItem.mediaKind === "gif") {
        const verified = await this.resolveVerifiedVideoExportLocked(itemId, lockToken);
        return verified?.path ?? null;
      }
      if (currentItem.hasVideoEdits || docHasEdits) {
        return null;
      }
      if (!primaryPath) {
        return null;
      }
      // When `.exported-invalidated` pins or preserves an exported file (`pin:` / `preserve:`),
      // `getPrimaryMediaFilePath()` returns that exported file rather than `raw.mp4`. Any
      // non-raw target (including a symlink `exported.mp4 -> raw.mp4`) MUST undergo digest + SHA-256
      // verification instead of receiving raw-file exemption.
      if (!(await this.isGenuineRawVideoFile(primaryPath, rawVideoPath))) {
        const verifiedPinned = await this.verifyExportedMediaCandidate(
          primaryPath,
          libraryDigest,
          libraryHash,
          currentDigest,
          false,
          docHasEdits,
          rawVideoPath,
          loadedDoc.document.exportPreset,
        );
        return verifiedPinned?.path ?? null;
      }
      return resolveVideoMediaVariantPath({
        variant: "primary",
        primaryPath,
      });
    }

    const verifiedExport = await this.resolveVerifiedVideoExportLocked(itemId, lockToken);
    if (verifiedExport) {
      return verifiedExport.path;
    }
    if (
      currentItem.hasVideoEdits ||
      docHasEdits ||
      currentItem.mediaKind === "gif" ||
      Boolean(exportedLibraryPath) ||
      Boolean(trustedSavedPath) ||
      Boolean(latestExportedPath)
    ) {
      return null;
    }
    if (!primaryPath) {
      return null;
    }
    if (!(await this.isGenuineRawVideoFile(primaryPath, rawVideoPath))) {
      return null;
    }
    return resolveVideoMediaVariantPath({
      variant: "primary",
      primaryPath,
    });
  }

  /**
   * Copies a verified media file into an immutable Snap-owned per-copy snapshot so OS file-URL
   * clipboards (macOS NSURL / Windows FileDropList) remain safe for delayed paste even if a later
   * export or Save-As overwrites either an external path or the in-library `exported.mp4`.
   */
  private async materializeClipboardCopyPath(
    itemId: string,
    sourcePath: string,
    expectedHash: string,
  ): Promise<string | null> {
    const rawExt = extname(sourcePath).toLowerCase();
    const ext =
      rawExt === ".gif" || rawExt === ".mov" || rawExt === ".webm" || rawExt === ".mp4"
        ? rawExt
        : ".mp4";
    const candidateDirs = [
      join(this.libraryStore.getBaseDir(), ".clipboard-cache"),
      join(tmpdir(), "snap-clipboard-cache"),
    ];
    for (const cacheDir of candidateDirs) {
      try {
        let existingStat: Awaited<ReturnType<typeof lstat>> | null = null;
        try {
          existingStat = await lstat(cacheDir);
        } catch (error) {
          const code =
            error && typeof error === "object" && "code" in error
              ? (error as { code?: unknown }).code
              : undefined;
          if (code !== "ENOENT") {
            continue;
          }
        }
        if (existingStat && (!existingStat.isDirectory() || existingStat.isSymbolicLink())) {
          continue;
        }
        if (!existingStat) {
          await mkdir(cacheDir, { recursive: true });
        }
        if (!(await isGenuineDirectChildDir(cacheDir))) {
          continue;
        }
        const safeItemId = itemId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "item";
        const targetPath = join(cacheDir, `snap-clip-${safeItemId}-${randomUUID()}${ext}`);
        await copyFile(sourcePath, targetPath);
        const copiedStat = await lstat(targetPath).catch(() => null);
        if (!copiedStat || !copiedStat.isFile() || copiedStat.isSymbolicLink()) {
          await rm(targetPath, { force: true }).catch(() => undefined);
          return null;
        }
        const actualHash = await computeFileSha256(targetPath);
        if (actualHash !== expectedHash) {
          await rm(targetPath, { force: true }).catch(() => undefined);
          return null;
        }
        // Best-effort cap Snap-owned snapshot count at 16 most recent files — NEVER prune
        // unrelated files, symlinks, or non-owned entries inside cacheDir.
        void (async () => {
          if (!(await isGenuineDirectChildDir(cacheDir))) return;
          const entries = await readdir(cacheDir);
          const ownedNames = entries.filter((name) => SNAP_CLIPBOARD_SNAPSHOT_PATTERN.test(name));
          if (ownedNames.length <= 16) return;
          const stamped: Array<{ readonly full: string; readonly mtimeMs: number }> = [];
          for (const name of ownedNames) {
            const full = join(cacheDir, name);
            const st = await lstat(full).catch(() => null);
            if (!st || !st.isFile() || st.isSymbolicLink()) continue;
            stamped.push({ full, mtimeMs: st.mtimeMs });
          }
          if (stamped.length <= 16) return;
          stamped.sort((a, b) => b.mtimeMs - a.mtimeMs);
          for (const stale of stamped.slice(16)) {
            if (stale.full === targetPath) continue;
            await rm(stale.full, { force: true }).catch(() => undefined);
          }
        })().catch(() => undefined);
        return targetPath;
      } catch {
        // Try fallback cache directory
      }
    }
    return null;
  }

  async copyVideoItem(itemId: string): Promise<{ ok: boolean }> {
    const item = this.libraryStore.getItem(itemId);
    if (!item || !isVideoAsset(item)) {
      return { ok: false };
    }
    // Phase 1 (unlocked pre-check): validate video.json strictly and inspect candidate files so
    // any concurrent document save or external-path replacement settles before locked delivery.
    const initialLoadedDoc = await this.libraryStore.getVideoDocument(itemId, { strict: true });
    if (!initialLoadedDoc) {
      return { ok: false };
    }
    const initialDigest = computeVideoDocumentDigest(initialLoadedDoc.document);
    const initialDocHasEdits = hasVideoEdits(initialLoadedDoc.document);
    const [initialExportedLibraryPath, initialTrustedSavedPath, initialRawVideoPath] =
      await Promise.all([
        this.libraryStore.resolveMediaFilePath(itemId, "exported"),
        this.libraryStore.getTrustedSavedPath(itemId),
        this.libraryStore.resolveMediaFilePath(itemId, "raw"),
      ]);
    const initialLatestExportedPath = this.getLatestExportedPath(itemId);
    const initialLatestDigest = this.getLatestExportedDigest(itemId);
    const initialLatestHash = this.getLatestExportedFileHash(itemId);
    const initialLatestPreset = this.getLatestExportedPreset(itemId);
    const initialLibraryDigest = this.libraryStore.getExportedDocumentDigest(itemId);
    const initialLibraryHash = this.libraryStore.getExportedFileHash(itemId);
    const initialLibraryPreset = this.libraryStore.getExportedPreset(itemId);

    let preCheckedCandidate: {
      readonly source: "library" | "latest" | "saved";
      readonly path: string;
      readonly expectedHash: string;
    } | null = null;
    if (
      initialExportedLibraryPath &&
      (!initialLatestExportedPath ||
        (initialLatestHash !== undefined && initialLibraryHash === initialLatestHash))
    ) {
      const libPreset =
        initialLibraryPreset ??
        (initialLatestHash !== undefined && initialLibraryHash === initialLatestHash
          ? initialLatestPreset
          : undefined);
      const compat = this.resolveExportPresetCompatibility(
        initialExportedLibraryPath,
        libPreset,
        initialLoadedDoc.document.exportPreset,
      );
      if (compat?.matchesTarget) {
        const verified = await this.verifyExportedMediaCandidate(
          initialExportedLibraryPath,
          initialLibraryDigest,
          initialLibraryHash,
          initialDigest,
          item.hasVideoEdits === true,
          initialDocHasEdits,
          initialRawVideoPath,
          initialLoadedDoc.document.exportPreset,
        );
        if (verified) {
          preCheckedCandidate = { source: "library", ...verified };
        }
      }
    }
    if (!preCheckedCandidate && initialLatestExportedPath) {
      const compat = this.resolveExportPresetCompatibility(
        initialLatestExportedPath,
        initialLatestPreset,
        initialLoadedDoc.document.exportPreset,
      );
      if (compat?.matchesTarget) {
        const verified = await this.verifyExportedMediaCandidate(
          initialLatestExportedPath,
          initialLatestDigest,
          initialLatestHash,
          initialDigest,
          item.hasVideoEdits === true,
          initialDocHasEdits,
          initialRawVideoPath,
          initialLoadedDoc.document.exportPreset,
        );
        if (verified) {
          preCheckedCandidate = { source: "latest", ...verified };
        }
      }
    }
    if (!preCheckedCandidate && !initialLatestExportedPath && initialTrustedSavedPath) {
      const compat = this.resolveExportPresetCompatibility(
        initialTrustedSavedPath,
        initialLibraryPreset,
        initialLoadedDoc.document.exportPreset,
      );
      if (compat?.matchesTarget) {
        const verified = await this.verifyExportedMediaCandidate(
          initialTrustedSavedPath,
          initialLibraryDigest,
          initialLibraryHash,
          initialDigest,
          item.hasVideoEdits === true,
          initialDocHasEdits,
          initialRawVideoPath,
          initialLoadedDoc.document.exportPreset,
        );
        if (verified) {
          preCheckedCandidate = { source: "saved", ...verified };
        }
      }
    }

    // Phase 2 (serialized commit + itemLock + externalPathLock): re-read strict video.json,
    // re-verify digest and SHA-256 hash, and execute clipboard delivery atomically against
    // concurrent saveVideoDocument() saves and external exportVideo() renames.
    type LockedCopyOutcome =
      | { readonly status: "done"; readonly ok: boolean }
      | { readonly status: "re-export"; readonly preset: VideoExportPreset };

    const outcome: LockedCopyOutcome = await this.runItemExportCommit(itemId, async () =>
      this.libraryStore.withItemLock(itemId, async (lockToken): Promise<LockedCopyOutcome> => {
        const latestItem = this.libraryStore.getItem(itemId);
        if (!latestItem || !isVideoAsset(latestItem)) {
          return { status: "done", ok: false };
        }
        const loadedDoc = await this.libraryStore.getVideoDocument(itemId, {
          strict: true,
          lockToken,
        });
        if (!loadedDoc) {
          return { status: "done", ok: false };
        }
        const currentDigest = computeVideoDocumentDigest(loadedDoc.document);
        const docHasEdits = hasVideoEdits(loadedDoc.document);
        const preset =
          loadedDoc.document.exportPreset ??
          (latestItem.mediaKind === "gif" ? "gif-compact" : "mp4-original");

        const [exportedLibraryPath, trustedSavedPath, primaryPath, rawVideoPath] =
          await Promise.all([
            this.libraryStore.resolveExportedFilePath(itemId, lockToken),
            this.libraryStore.getTrustedSavedPath(itemId, lockToken),
            this.libraryStore.getPrimaryMediaFilePath(itemId, lockToken),
            this.libraryStore.resolveMediaFilePath(itemId, "raw"),
          ]);
        const latestExportedPath = this.getLatestExportedPath(itemId);
        const latestDigest = this.getLatestExportedDigest(itemId);
        const latestHash = this.getLatestExportedFileHash(itemId);
        const latestPreset = this.getLatestExportedPreset(itemId);
        const libraryDigest = this.libraryStore.getExportedDocumentDigest(itemId);
        const libraryHash = this.libraryStore.getExportedFileHash(itemId);
        const libraryPreset = this.libraryStore.getExportedPreset(itemId);

        if (
          exportedLibraryPath &&
          (!latestExportedPath || (latestHash !== undefined && libraryHash === latestHash))
        ) {
          const libPreset =
            libraryPreset ??
            (latestHash !== undefined && libraryHash === latestHash ? latestPreset : undefined);
          const libCompat = this.resolveExportPresetCompatibility(
            exportedLibraryPath,
            libPreset,
            loadedDoc.document.exportPreset,
          );
          const verifiedLib = libCompat?.matchesTarget
            ? await this.verifyExportedMediaCandidate(
                exportedLibraryPath,
                libraryDigest,
                libraryHash,
                currentDigest,
                latestItem.hasVideoEdits === true,
                docHasEdits,
                rawVideoPath,
                loadedDoc.document.exportPreset,
              )
            : null;
          if (verifiedLib) {
            const isolatedLibPath = await this.materializeClipboardCopyPath(
              itemId,
              verifiedLib.path,
              verifiedLib.expectedHash,
            );
            if (!isolatedLibPath) {
              return { status: "done", ok: false };
            }
            try {
              const res = await this.backend.copyFileToClipboard(isolatedLibPath);
              return { status: "done", ok: res.ok };
            } catch {
              return { status: "done", ok: false };
            }
          }
        }

        const externalCandidate = latestExportedPath
          ? {
              source: "latest" as const,
              path: latestExportedPath,
              expectedDigest: latestDigest,
              expectedHash: latestHash,
              recordedPreset: latestPreset,
            }
          : trustedSavedPath
            ? {
                source: "saved" as const,
                path: trustedSavedPath,
                expectedDigest: libraryDigest,
                expectedHash: libraryHash,
                recordedPreset: libraryPreset,
              }
            : null;

        if (externalCandidate && externalCandidate.expectedHash !== undefined) {
          const extCompat = this.resolveExportPresetCompatibility(
            externalCandidate.path,
            externalCandidate.recordedPreset,
            loadedDoc.document.exportPreset,
          );
          const externalCopied = extCompat?.matchesTarget
            ? await this.withExternalPathLock(
                externalCandidate.path,
                async (): Promise<{ readonly ok: boolean } | null> => {
                  if (
                    externalCandidate.source === "latest" &&
                    this.getLatestExportedPath(itemId) !== externalCandidate.path
                  ) {
                    return null;
                  }
                  const verifiedExt = await this.verifyExportedMediaCandidate(
                    externalCandidate.path,
                    externalCandidate.expectedDigest,
                    externalCandidate.expectedHash,
                    currentDigest,
                    latestItem.hasVideoEdits === true,
                    docHasEdits,
                    rawVideoPath,
                    loadedDoc.document.exportPreset,
                  );
                  if (!verifiedExt) {
                    return null;
                  }
                  // Materialize an immutable private snapshot while holding the external path lock so
                  // delayed OS clipboard pastes are never affected if another video later overwrites
                  // the shared external Save-As path.
                  const isolatedCopyPath = await this.materializeClipboardCopyPath(
                    itemId,
                    verifiedExt.path,
                    verifiedExt.expectedHash,
                  );
                  if (!isolatedCopyPath) {
                    return null;
                  }
                  try {
                    const res = await this.backend.copyFileToClipboard(isolatedCopyPath);
                    return { ok: res.ok };
                  } catch {
                    return { ok: false };
                  }
                },
              )
            : null;
          if (externalCopied !== null) {
            return { status: "done", ok: externalCopied.ok };
          }
        }

        if (
          latestItem.hasVideoEdits ||
          docHasEdits ||
          latestItem.mediaKind === "gif" ||
          Boolean(exportedLibraryPath) ||
          Boolean(trustedSavedPath) ||
          Boolean(latestExportedPath) ||
          preCheckedCandidate !== null ||
          currentDigest !== initialDigest
        ) {
          return { status: "re-export", preset };
        }

        if (!primaryPath) {
          return { status: "done", ok: false };
        }
        if (!(await this.isGenuineRawVideoFile(primaryPath, rawVideoPath))) {
          return { status: "re-export", preset };
        }
        const rawHash = await computeFileSha256(primaryPath);
        if (!rawHash) {
          return { status: "done", ok: false };
        }
        const isolatedPrimaryPath = await this.materializeClipboardCopyPath(
          itemId,
          primaryPath,
          rawHash,
        );
        if (!isolatedPrimaryPath) {
          return { status: "done", ok: false };
        }
        try {
          const res = await this.backend.copyFileToClipboard(isolatedPrimaryPath);
          return { status: "done", ok: res.ok };
        } catch {
          return { status: "done", ok: false };
        }
      }),
    );

    if (outcome.status === "done") {
      return { ok: outcome.ok };
    }

    // Never pass the pre-await document snapshot back into exportVideo(): exportVideo() strictly
    // reloads the latest video.json from disk and will not overwrite concurrent redacted saves.
    // Retry automatically if video.json was edited concurrently during transcode (`staleDocument`).
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const latestDoc = await this.libraryStore.getVideoDocument(itemId, { strict: true });
      const latestItem = this.libraryStore.getItem(itemId);
      if (!latestDoc || !latestItem || !isVideoAsset(latestItem)) {
        return { ok: false };
      }
      const preset =
        latestDoc.document.exportPreset ??
        (latestItem.mediaKind === "gif" ? "gif-compact" : "mp4-original");
      const exported = await this.exportVideo({
        itemId,
        preset,
        mode: "copy",
      });
      if (exported.ok) {
        return { ok: exported.copiedToClipboard !== false };
      }
      if (!exported.staleDocument) {
        return { ok: false };
      }
    }
    return { ok: false };
  }

  getTrackedExportPaths(): readonly string[] {
    const paths: string[] = [];
    for (const [itemId, filePath] of this.latestExportedPaths.entries()) {
      if (this.libraryStore.getItem(itemId) !== null) {
        paths.push(filePath);
      }
    }
    return paths;
  }

  invalidateTimelinePreview(itemId: string): void {
    this.timelinePreviewCache.delete(itemId);
    this.timelinePreviewInFlight.delete(itemId);
  }

  pruneStaleCaches(): void {
    for (const key of Array.from(this.timelinePreviewCache.keys())) {
      if (this.libraryStore.getItem(key) === null) {
        this.timelinePreviewCache.delete(key);
      }
    }
    for (const key of Array.from(this.latestExportedPaths.keys())) {
      if (this.libraryStore.getItem(key) === null) {
        this.latestExportedPaths.delete(key);
        this.latestExportedDigests.delete(key);
        this.latestExportedFileHashes.delete(key);
      }
    }
    for (const key of Array.from(this.latestExportedDigests.keys())) {
      if (this.libraryStore.getItem(key) === null) {
        this.latestExportedDigests.delete(key);
      }
    }
    for (const key of Array.from(this.latestExportedFileHashes.keys())) {
      if (this.libraryStore.getItem(key) === null) {
        this.latestExportedFileHashes.delete(key);
      }
    }
  }

  async getVideoTimelinePreview(itemId: string): Promise<VideoTimelinePreview> {
    const cached = this.timelinePreviewCache.get(itemId);
    if (cached) {
      if (this.libraryStore.getItem(itemId) === null) {
        this.timelinePreviewCache.delete(itemId);
      } else {
        // Refresh true LRU recency
        this.timelinePreviewCache.delete(itemId);
        this.timelinePreviewCache.set(itemId, cached);
        return cached;
      }
    }

    const inFlight = this.timelinePreviewInFlight.get(itemId);
    if (inFlight) {
      return inFlight;
    }

    const item = this.libraryStore.getItem(itemId);
    if (!item || !isVideoAsset(item)) {
      return {
        ok: false,
        durationMs: 0,
        hasAudio: false,
        thumbnails: [],
        waveformPeaks: [],
        error: "找不到视频资产",
      };
    }
    if (!this.backend.isAvailable() || !this.backend.getTimelinePreview) {
      return {
        ok: false,
        durationMs: item.durationMs ?? 0,
        hasAudio: Boolean(item.hasSystemAudio || item.hasMicAudio),
        thumbnails: [],
        waveformPeaks: [],
        error: "原生胶片与波形预览不可用",
      };
    }
    const videoPath = this.libraryStore.getVideoFilePath(itemId);
    if (!videoPath) {
      return {
        ok: false,
        durationMs: item.durationMs ?? 0,
        hasAudio: Boolean(item.hasSystemAudio || item.hasMicAudio),
        thumbnails: [],
        waveformPeaks: [],
        error: "视频源文件不存在",
      };
    }

    const getTimelinePreviewFn = this.backend.getTimelinePreview.bind(this.backend);
    let loadPromise!: Promise<VideoTimelinePreview>;
    loadPromise = (async (): Promise<VideoTimelinePreview> => {
      this.libraryStore.acquireItemRef(itemId);
      try {
        const preview = await getTimelinePreviewFn(videoPath, {
          frameCount: 12,
          peakCount: 80,
          thumbWidth: 180,
        });
        const isCurrentFlight = this.timelinePreviewInFlight.get(itemId) === loadPromise;
        const isCacheable =
          isCurrentFlight &&
          preview.ok &&
          (preview.thumbnails.length > 0 || preview.durationMs === 0) &&
          this.libraryStore.getItem(itemId) !== null;
        if (isCacheable) {
          if (this.timelinePreviewCache.has(itemId)) {
            this.timelinePreviewCache.delete(itemId);
          } else if (this.timelinePreviewCache.size >= 32) {
            const oldestKey = this.timelinePreviewCache.keys().next().value;
            if (oldestKey) {
              this.timelinePreviewCache.delete(oldestKey);
            }
          }
          this.timelinePreviewCache.set(itemId, preview);
        }
        return preview;
      } catch (error) {
        return {
          ok: false,
          durationMs: item.durationMs ?? 0,
          hasAudio: Boolean(item.hasSystemAudio || item.hasMicAudio),
          thumbnails: [],
          waveformPeaks: [],
          error: error instanceof Error ? error.message : "生成时间轴缩略图失败",
        };
      } finally {
        this.libraryStore.releaseItemRef(itemId);
        if (this.timelinePreviewInFlight.get(itemId) === loadPromise) {
          this.timelinePreviewInFlight.delete(itemId);
        }
      }
    })();

    this.timelinePreviewInFlight.set(itemId, loadPromise);
    return loadPromise;
  }

  async listRecoverableRecordings(): Promise<readonly RecoverableRecordingInfo[]> {
    const noLingering = await this.reapLingeringSessions();
    if (!noLingering) {
      return [];
    }
    const excluded = new Set<string>([...this.activeStagingIds, ...this.quarantinedStagingIds]);
    return this.libraryStore.listRecoverableStagingDirs(excluded);
  }

  async recoverRecording(recoverableId: string): Promise<{
    ok: boolean;
    item?: CaptureItemSummary;
    partial?: boolean;
    quarantinedPath?: string;
    error?: string;
  }> {
    if (this.hasCaseInsensitiveId(this.activeStagingIds, recoverableId)) {
      return { ok: false, error: "该录屏会话仍在运行或处理中" };
    }
    if (this.hasCaseInsensitiveId(this.quarantinedStagingIds, recoverableId)) {
      return { ok: false, error: "该受损录屏已完成部分恢复，原始素材已隔离保留" };
    }
    if (!this.backend.isAvailable()) {
      return { ok: false, error: this.getBackendUnavailableMessage("录屏恢复组件不可用") };
    }

    const stagingDir = this.libraryStore.getStagingDir(recoverableId);
    if (!stagingDir) {
      return { ok: false, error: "无效的待恢复会话 ID" };
    }

    // Claim the staging directory synchronously BEFORE any async check so a concurrent
    // discardRecoverableRecording() / recoverRecording() can never interleave.
    this.activeStagingIds.add(recoverableId);
    try {
      const noLingering = await this.reapLingeringSessions();
      if (!noLingering) {
        return { ok: false, error: "上一次录屏子进程尚未退出，暂无法恢复暂存录屏" };
      }
      if (this.libraryStore.isStagingQuarantined(recoverableId)) {
        this.quarantinedStagingIds.add(recoverableId);
        return { ok: false, error: "该受损录屏已完成部分恢复，原始素材已隔离保留" };
      }

      const validatedSource =
        await this.libraryStore.resolveRecoverableStagingSource(recoverableId);
      if (!validatedSource) {
        return { ok: false, error: "录屏片段无效或已损坏，无法恢复" };
      }

      const recoveredMp4Path = join(validatedSource.stagingDir, "recovered.mp4");
      const recoveredPosterPath = join(validatedSource.stagingDir, "recovered-poster.jpg");
      const res = await this.backend.recoverRecording(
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

      const hidesCursorInRaw = this.backend.getCapabilities?.().hidesCursorInRaw ?? true;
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
            this.preferencesStore.get().defaultEffects,
            {
              exportPreset: "mp4-original",
              telemetryRef: "telemetry.jsonl",
            },
          )
        : undefined;

      const item = await this.libraryStore.createVideoItem({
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

      if (!this.libraryStore.getItem(item.id)) {
        return { ok: false, error: "恢复后的视频入库校验失败，已保留原始暂存素材" };
      }

      let quarantinedPath: string | null = null;
      if (res.partial) {
        this.quarantinedStagingIds.add(recoverableId);
        quarantinedPath = await this.libraryStore
          .quarantineStagingSession(recoverableId)
          .catch(() => null);
      } else {
        await this.trackStagingDiscardCleanup(recoverableId);
      }
      this.host.notifyCaptureCreated(item);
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
      this.activeStagingIds.delete(recoverableId);
    }
  }

  async discardRecoverableRecording(recoverableId: string): Promise<{ ok: boolean }> {
    if (!this.libraryStore.getStagingDir(recoverableId)) {
      return { ok: false };
    }
    if (this.hasCaseInsensitiveId(this.activeStagingIds, recoverableId)) {
      return { ok: false };
    }
    if (this.hasCaseInsensitiveId(this.quarantinedStagingIds, recoverableId)) {
      return { ok: false };
    }
    // Claim the staging directory synchronously BEFORE any async check so a concurrent
    // recoverRecording() cannot start reading files while discard is waiting on checks.
    this.activeStagingIds.add(recoverableId);
    try {
      const noLingering = await this.reapLingeringSessions();
      if (!noLingering) {
        return { ok: false };
      }
      if (this.libraryStore.isStagingQuarantined(recoverableId)) {
        this.quarantinedStagingIds.add(recoverableId);
        return { ok: false };
      }
      const status = await this.trackStagingDiscardCleanup(recoverableId);
      return { ok: status === "deleted" || status === "missing" };
    } finally {
      this.activeStagingIds.delete(recoverableId);
    }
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

    for (const job of this.activeExportJobs.values()) {
      job.cancel();
    }
    this.activeExportJobs.clear();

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
    for (const job of this.activeExportJobs.values()) {
      job.cancel();
    }
    this.activeExportJobs.clear();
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
    if (effectiveTarget.kind === "region" && targetGlobalRect) {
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
        const helperConfig: RecordHelperConfig = {
          sessionId,
          outputPath: staging.rawVideoPath,
          posterPath: staging.posterPath,
          telemetryPath: staging.telemetryPath,
          hideSystemCursor: hidesCursorInRaw,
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
        await this.runItemExportCommit(item.id, async () => {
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
            const verified = await this.verifyExportedMediaCandidate(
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
            const isolatedGifPath = await this.materializeClipboardCopyPath(
              item.id,
              verified.path,
              verified.expectedHash,
            );
            if (isolatedGifPath && !this.quitting && !this.disposed) {
              await this.backend.copyFileToClipboard(isolatedGifPath).catch(() => undefined);
            }
          });
        }).catch(() => undefined);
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

  private hasCaseInsensitiveId(set: ReadonlySet<string>, candidate: string): boolean {
    const lower = candidate.toLowerCase();
    for (const existing of set) {
      if (existing.toLowerCase() === lower) {
        return true;
      }
    }
    return false;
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
        autoReapOnExit: Boolean(this.backend.reapLingeringProcesses),
      });
      return;
    }
    this.activeStagingIds.add(stagingId);
    const hasBackendReaper = Boolean(this.backend.reapLingeringProcesses);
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
                ? Boolean(await this.raceWithTimeout(handle.waitForExit(), waitMs))
                : await isRecordingHandleExited(handle);
          } finally {
            unsubProbe();
          }
        }
        const backendReaped = this.backend.reapLingeringProcesses
          ? await this.backend.reapLingeringProcesses(handleExited ? 0 : waitMs)
          : true;
        // Once the process actually exits AND the backend confirms no live children remain,
        // an earlier historical kill_failed (e.g. delayed SIGKILL EPERM) MUST NOT block forever.
        return handleExited && backendReaped && (hasBackendReaper || !probeKillFailed);
      },
    };
    this.lingeringSessions.add(entry);
    void handle.waitForExit().then(async () => {
      unsubErrKill();
      const backendReaped = this.backend.reapLingeringProcesses
        ? await this.backend.reapLingeringProcesses(0).catch(() => false)
        : true;
      if (backendReaped && (hasBackendReaper || !killFailed)) {
        this.lingeringSessions.delete(entry);
        if (this.activeSession?.staging.stagingId !== stagingId) {
          this.activeStagingIds.delete(stagingId);
        }
      }
    });
  }

  private async runTrackedStagingDiscard(
    stagingId: string,
  ): Promise<"deleted" | "missing" | "persisted" | "failed"> {
    const seqBefore = this.libraryStore.getLastStagingDiscardSeq(stagingId);
    try {
      const removed = await this.libraryStore.discardStagingSession(stagingId);
      if (removed) {
        this.failedStagingCleanups.delete(stagingId);
        return "deleted";
      }
      const status = this.libraryStore.getLastStagingDiscardStatus(stagingId, seqBefore);
      if (status === "deleted" || status === "missing" || status === "persisted") {
        this.failedStagingCleanups.delete(stagingId);
        return status;
      }
      const persisted = await this.libraryStore.markStagingDiscarded(stagingId).catch(() => false);
      if (persisted) {
        this.failedStagingCleanups.delete(stagingId);
        return "persisted";
      }
      this.failedStagingCleanups.add(stagingId);
      return "failed";
    } catch {
      const persisted = await this.libraryStore.markStagingDiscarded(stagingId).catch(() => false);
      if (persisted) {
        this.failedStagingCleanups.delete(stagingId);
        return "persisted";
      }
      this.failedStagingCleanups.add(stagingId);
      return "failed";
    }
  }

  private trackStagingDiscardCleanup(
    stagingId: string,
  ): Promise<"deleted" | "missing" | "persisted" | "failed"> {
    if (!this.libraryStore.getStagingDir(stagingId)) {
      return Promise.resolve("missing");
    }
    const existing = this.pendingStagingCleanups.get(stagingId);
    if (existing) {
      return existing;
    }
    const ownedActive = !this.activeStagingIds.has(stagingId);
    if (ownedActive) {
      this.activeStagingIds.add(stagingId);
    }
    const work = this.runTrackedStagingDiscard(stagingId).finally(() => {
      if (this.pendingStagingCleanups.get(stagingId) === work) {
        this.pendingStagingCleanups.delete(stagingId);
      }
      if (ownedActive && this.activeSession?.staging.stagingId !== stagingId) {
        this.activeStagingIds.delete(stagingId);
      }
    });
    this.pendingStagingCleanups.set(stagingId, work);
    return work;
  }

  private registerLingeringSession(
    stagingId: string,
    handle?: RecordingSessionHandle,
    options?: {
      readonly discardStagingOnExit?: boolean;
      readonly autoReapOnExit?: boolean;
    },
  ): void {
    this.activeStagingIds.add(stagingId);
    const hasBackendReaper = Boolean(this.backend.reapLingeringProcesses);
    const entry: LingeringRecordingEntry = {
      stagingId,
      checkExited: async (timeoutMs: number): Promise<boolean> => {
        const waitMs = Math.max(0, timeoutMs);
        let handleExited = true;
        // Start backend process reaping in parallel with handle.kill() / waitForExit() so a
        // lingering process terminated by backend.reapLingeringProcesses() resolves immediately
        // instead of burning the entire waitMs on waitForExit() before reaping even starts.
        const backendReapPromise = this.backend.reapLingeringProcesses
          ? this.backend.reapLingeringProcesses(waitMs).catch(() => false)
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
                  ? await this.raceWithTimeout(handle.waitForExit(), waitMs)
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
    this.lingeringSessions.add(entry);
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
        const backendReaped = this.backend.reapLingeringProcesses
          ? await this.backend.reapLingeringProcesses(0).catch(() => false)
          : true;
        if (backendReaped && (hasBackendReaper || !failed) && this.lingeringSessions.has(entry)) {
          // Register pending staging cleanup BEFORE deleting the lingering entry so `isBusy()`
          // and `flushForQuit()` never observe a window where both are empty while disk cleanup runs.
          const cleanup = options?.discardStagingOnExit
            ? this.trackStagingDiscardCleanup(stagingId)
            : null;
          this.lingeringSessions.delete(entry);
          if (cleanup) {
            await cleanup;
          } else if (this.activeSession?.staging.stagingId !== stagingId) {
            this.activeStagingIds.delete(stagingId);
          }
        }
      });
    }
  }

  private async reapLingeringSessions(timeoutMs = 200): Promise<boolean> {
    const waitBudget = Math.max(0, timeoutMs);
    if (this.lingeringSessions.size > 0) {
      const deadlineMs = Date.now() + waitBudget;
      for (const entry of Array.from(this.lingeringSessions)) {
        const left = Math.max(0, deadlineMs - Date.now());
        const exited = await entry.checkExited(left).catch(() => false);
        if (exited) {
          this.lingeringSessions.delete(entry);
          if (
            this.activeSession?.staging.stagingId !== entry.stagingId &&
            !this.pendingStagingCleanups.has(entry.stagingId)
          ) {
            this.activeStagingIds.delete(entry.stagingId);
          }
        }
      }
    }
    if (this.lingeringSessions.size > 0) {
      return false;
    }
    if (this.backend.reapLingeringProcesses) {
      return this.backend.reapLingeringProcesses(waitBudget);
    }
    return true;
  }

  private async ensureNoLingeringProcesses(): Promise<{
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

    this.dynamicPauseRegistered = this.host.registerShortcut(
      RECORDING_DYNAMIC_HOTKEYS.pauseResume,
      () => {
        if (this.state.phase === "recording") {
          void this.pause("user");
        } else if (this.state.phase === "paused") {
          void this.resume();
        }
      },
    );

    this.dynamicDiscardRegistered = this.host.registerShortcut(
      RECORDING_DYNAMIC_HOTKEYS.discard,
      () => {
        void this.discard(false);
      },
    );

    this.dynamicMarkRegistered = this.host.registerShortcut(
      RECORDING_DYNAMIC_HOTKEYS.markHighlight,
      () => {
        void this.markHighlight();
      },
    );

    const failedKeys: string[] = [];
    if (!this.dynamicPauseRegistered) {
      failedKeys.push(formatShortcutLabel(RECORDING_DYNAMIC_HOTKEYS.pauseResume, process.platform));
    }
    if (!this.dynamicDiscardRegistered) {
      failedKeys.push(formatShortcutLabel(RECORDING_DYNAMIC_HOTKEYS.discard, process.platform));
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
    if (this.dynamicPauseRegistered) {
      this.dynamicPauseRegistered = false;
      this.host.unregisterShortcut(RECORDING_DYNAMIC_HOTKEYS.pauseResume);
    }
    if (this.dynamicDiscardRegistered) {
      this.dynamicDiscardRegistered = false;
      this.host.unregisterShortcut(RECORDING_DYNAMIC_HOTKEYS.discard);
    }
    if (this.dynamicMarkRegistered) {
      this.dynamicMarkRegistered = false;
      this.host.unregisterShortcut(RECORDING_DYNAMIC_HOTKEYS.markHighlight);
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
