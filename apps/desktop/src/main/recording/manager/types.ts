import type { RecordingPreferences, RecordingTarget, Rect, RedactEffectBlock } from "@snap/core";
import type {
  BridgeFromScreenshotRequest,
  CaptureItemSummary,
  OverlayPreparePayload,
  PreviewChipPayload,
  RecordingClickPayload,
  RecordingKeystrokePayload,
  RecordingMeterPayload,
  RecordingStateSnapshot,
  RecordingToastPayload,
  ScreenPermissionState,
  VideoExportProgressPayload,
  WindowSnapTarget,
} from "../../../shared/ipc";
import type { CaptureLibraryStore, StagingSessionPaths } from "../../storage";
import type { RecordHelperEvent, RecordingBackend, RecordingSessionHandle } from "../backend";
import type { RecordingPreferencesStore } from "../preferences";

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
  getRecordHotkey?(): string;
  getDynamicHotkeys?(): {
    readonly pauseResume: string;
    readonly discard: string;
    readonly markHighlight: string;
  };
  broadcastState(snapshot: RecordingStateSnapshot): void;
  broadcastMeter(meter: RecordingMeterPayload): void;
  broadcastKeystroke?(payload: RecordingKeystrokePayload): void;
  broadcastClick?(payload: RecordingClickPayload): void;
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
  onExportSaved?(event: {
    readonly filePath: string;
    readonly itemId: string;
    readonly mediaKind: "video" | "gif";
    readonly format: string;
    readonly appName?: string;
  }): void;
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

export type StoppedRecordEvent = Extract<RecordHelperEvent, { readonly type: "stopped" }>;

export interface LingeringRecordingEntry {
  readonly stagingId: string;
  readonly checkExited: (timeoutMs: number) => Promise<boolean>;
}

export interface ActiveHelperSession {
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
