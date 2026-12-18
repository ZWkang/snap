import {
  DEFAULT_APP_HOTKEYS,
  type AnnotationNode,
  type AppHotkeyId,
  type AppPreferences,
  type AppPreferencesPatch,
  type CaptureMode,
  type ImageExportFormat,
  type MediaKind,
  type OcrTableData,
  type RecordingAudioConfig,
  type RecordingCountdownSeconds,
  type RecordingFormat,
  type RecordingFps,
  type RecordingPreferences,
  type RecordingSessionState,
  type RecordingTarget,
  type Rect,
  type SettingsTabId,
  type SnapDocument,
  type VideoExportPreset,
  type VideoProjectDocument,
  type VideoTelemetryData,
  type WindowSnapClickBehavior,
} from "@snap/core";
import type { PinRotation } from "./pin-transform";

export type { PinRotation, WindowSnapClickBehavior };

export const IPC_CHANNELS = {
  ping: "app:ping",
  captureStart: "capture:start",
  captureStartDelayed: "capture:start-delayed",
  captureCancelDelayed: "capture:cancel-delayed",
  captureGetDelayState: "capture:get-delay-state",
  captureRepeatLast: "capture:repeat-last",
  captureGetLastSelection: "capture:get-last-selection",
  captureLastSelectionChanged: "capture:last-selection-changed",
  captureDelayStateChanged: "capture:delay-state-changed",
  captureCancel: "capture:cancel",
  captureGetPermissions: "capture:get-permissions",
  captureOpenPermissionSettings: "capture:open-permission-settings",
  captureRequestPermission: "capture:request-permission",
  captureSetGuidePinned: "capture:set-guide-pinned",
  capturePermissionRequired: "capture:permission-required",
  captureStartAppDrag: "capture:start-app-drag",
  captureRevealAppInFinder: "capture:reveal-app-in-finder",
  captureRelaunch: "capture:relaunch",
  captureCommit: "capture:commit",
  overlayPrepare: "overlay:prepare",
  overlayReset: "overlay:reset",
  overlayMounted: "overlay:mounted",
  overlayFrameReady: "overlay:frame-ready",
  overlayPrepareFailed: "overlay:prepare-failed",
  overlayGetSessionFrame: "overlay:get-session-frame",
  overlayGetHistorySnapshot: "overlay:get-history-snapshot",
  overlayClaimActiveDisplay: "overlay:claim-active-display",
  overlayClearSelection: "overlay:clear-selection",
  overlayHitTestElement: "overlay:hit-test-element",
  studioListRecent: "studio:list-recent",
  studioReadItemImageBytes: "studio:read-item-image-bytes",
  studioGetDocument: "studio:get-document",
  studioSaveDocument: "studio:save-document",
  studioBurnInRedactions: "studio:burn-in-redactions",
  studioToggleStar: "studio:toggle-star",
  studioDeleteItem: "studio:delete-item",
  studioBatchDelete: "studio:batch-delete",
  studioBatchExport: "studio:batch-export",
  studioImportClipboardImage: "studio:import-clipboard-image",
  studioReadClipboardImageDataUrl: "studio:read-clipboard-image-data-url",
  studioCopyItem: "studio:copy-item",
  studioCopyBytes: "studio:copy-bytes",
  studioCopyPath: "studio:copy-path",
  studioSaveItem: "studio:save-item",
  studioSaveBytes: "studio:save-bytes",
  studioRevealPath: "studio:reveal-path",
  studioOpenItem: "studio:open-item",
  studioCaptureCreated: "studio:capture-created",
  studioHistoryChanged: "studio:history-changed",
  studioGetVideoDocument: "studio:get-video-document",
  studioSaveVideoDocument: "studio:save-video-document",
  studioExportVideo: "studio:export-video",
  studioCancelExport: "studio:cancel-export",
  studioExportProgress: "studio:export-progress",
  studioExtractVideoFrame: "studio:extract-video-frame",
  studioGetVideoTimelinePreview: "studio:get-video-timeline-preview",
  studioStartDrag: "studio:start-drag",
  studioRevealItem: "studio:reveal-item",
  studioGetWindowState: "studio:get-window-state",
  studioDismissReview: "studio:dismiss-review",
  studioExpandStandard: "studio:expand-standard",
  studioWindowModeChanged: "studio:window-mode-changed",
  studioGetStorageStats: "studio:get-storage-stats",
  studioPruneRecordings: "studio:prune-recordings",
  studioListRecoverableRecordings: "studio:list-recoverable-recordings",
  studioRecoverRecording: "studio:recover-recording",
  studioDiscardRecoverableRecording: "studio:discard-recoverable-recording",
  studioOpenQuickLook: "studio:open-quick-look",
  recordingListAudioDevices: "recording:list-audio-devices",
  recordingGetPreferences: "recording:get-preferences",
  recordingUpdatePreferences: "recording:update-preferences",
  recordingPreferencesChanged: "recording:preferences-changed",
  recordingTestMicStart: "recording:test-mic-start",
  recordingTestMicStop: "recording:test-mic-stop",
  recordingStartSelection: "recording:start-selection",
  recordingBridgeFromScreenshot: "recording:bridge-from-screenshot",
  recordingRevertToScreenshot: "recording:revert-to-screenshot",
  recordingEnterArranging: "recording:enter-arranging",
  recordingResumeFromArranging: "recording:resume-from-arranging",
  recordingCancelArranging: "recording:cancel-arranging",
  recordingBegin: "recording:begin",
  recordingPause: "recording:pause",
  recordingResume: "recording:resume",
  recordingStop: "recording:stop",
  recordingRestart: "recording:restart",
  recordingRetakeLast: "recording:retake-last",
  recordingDiscard: "recording:discard",
  recordingClearDiscardConfirm: "recording:clear-discard-confirm",
  recordingToggleMicMute: "recording:toggle-mic-mute",
  recordingToggleSysAudioMute: "recording:toggle-sys-audio-mute",
  recordingMarkHighlight: "recording:mark-highlight",
  recordingGetState: "recording:get-state",
  recordingHudMoveBy: "recording:hud-move-by",
  recordingHudDragStart: "recording:hud-drag-start",
  recordingHudDragMove: "recording:hud-drag-move",
  recordingHudDragEnd: "recording:hud-drag-end",
  recordingHudSetCollapsed: "recording:hud-set-collapsed",
  recordingHudDismissToast: "recording:hud-dismiss-toast",
  recordingStateChanged: "recording:state-changed",
  recordingMeter: "recording:meter",
  recordingToast: "recording:toast",
  recordingKeystroke: "recording:keystroke",
  recordingClick: "recording:click",
  pinCreate: "pin:create",
  pinUpdate: "pin:update",
  pinClose: "pin:close",
  pinCloseCurrent: "pin:close-current",
  pinCloseAll: "pin:close-all",
  pinReopenLast: "pin:reopen-last",
  pinClipboardImage: "pin:clipboard-image",
  pinStartFileDrag: "pin:start-file-drag",
  pinGetInitState: "pin:get-init-state",
  pinMoveBy: "pin:move-by",
  pinDragStart: "pin:drag-start",
  pinDragMove: "pin:drag-move",
  pinDragEnd: "pin:drag-end",
  pinShowContextMenu: "pin:show-context-menu",
  pinCopyImage: "pin:copy-image",
  pinSaveItem: "pin:save-item",
  pinActionFeedback: "pin:action-feedback",
  pinToggleAll: "pin:toggle-all",
  pinEditInStudio: "pin:edit-in-studio",
  pinInit: "pin:init",
  pinStateChanged: "pin:state-changed",
  previewShow: "preview:show",
  previewGetPayload: "preview:get-payload",
  previewDismiss: "preview:dismiss",
  previewStartDrag: "preview:start-drag",
  previewAction: "preview:action",
  guideOpen: "guide:open",
  guideClose: "guide:close",
  guideStartFlow: "guide:start-flow",
  guideReopenSettings: "guide:reopen-settings",
  guideSkipToStudio: "guide:skip-to-studio",
  guideCompleteToCapture: "guide:complete-to-capture",
  guideGetState: "guide:get-state",
  guideStateChanged: "guide:state-changed",
  ocrRecognizeItem: "ocr:recognize-item",
  ocrRecognizeBytes: "ocr:recognize-bytes",
  ocrOpenQrUrl: "ocr:open-qr-url",
  clipboardWriteText: "clipboard:write-text",
  settingsOpen: "settings:open",
  settingsGetState: "settings:get-state",
  settingsUpdate: "settings:update",
  settingsResetHotkeys: "settings:reset-hotkeys",
  settingsChooseSaveDir: "settings:choose-save-dir",
  settingsOpenSystemPrivacy: "settings:open-system-privacy",
  settingsRevealPath: "settings:reveal-path",
  settingsSetHotkeyCapturePaused: "settings:set-hotkey-capture-paused",
  settingsChanged: "settings:changed",
  settingsNavigate: "settings:navigate",
  settingsTestPostExportHook: "settings:test-post-export-hook",
  scrollCaptureStart: "scroll-capture:start",
  scrollCaptureStep: "scroll-capture:step",
  scrollCaptureUndo: "scroll-capture:undo",
  scrollCaptureFinish: "scroll-capture:finish",
  scrollCaptureCancel: "scroll-capture:cancel",
  scrollCaptureGetState: "scroll-capture:get-state",
  scrollCaptureStateChanged: "scroll-capture:state-changed",
  scrollCaptureHudDragStart: "scroll-capture:hud-drag-start",
  scrollCaptureHudDragMove: "scroll-capture:hud-drag-move",
  scrollCaptureHudDragEnd: "scroll-capture:hud-drag-end",
} as const;

export const DEFAULT_HOTKEYS = {
  area: DEFAULT_APP_HOTKEYS.area,
  fullscreen: DEFAULT_APP_HOTKEYS.fullscreen,
  ocr: DEFAULT_APP_HOTKEYS.ocr,
  scroll: DEFAULT_APP_HOTKEYS.scroll,
  repeatLast: DEFAULT_APP_HOTKEYS.repeatLast,
  record: DEFAULT_APP_HOTKEYS.record,
  pinClipboard: DEFAULT_APP_HOTKEYS.pinClipboard,
  togglePins: DEFAULT_APP_HOTKEYS.togglePins,
  togglePinClickThrough: DEFAULT_APP_HOTKEYS.togglePinClickThrough,
  openLibrary: DEFAULT_APP_HOTKEYS.openLibrary,
} as const;

export const RECORDING_DYNAMIC_HOTKEYS = {
  pauseResume: DEFAULT_APP_HOTKEYS.pauseResume,
  discard: DEFAULT_APP_HOTKEYS.discard,
  markHighlight: DEFAULT_APP_HOTKEYS.markHighlight,
} as const;

export interface AppVersions {
  readonly electron: string;
  readonly chrome: string;
  readonly node: string;
}

export type ScreenPermissionState =
  | "granted"
  | "denied"
  | "restricted"
  | "not-determined"
  | "unknown";

export interface CapturePermissions {
  readonly screen: ScreenPermissionState;
  readonly platform: string;
  readonly nativeOcrAvailable: boolean;
  readonly appName: string;
  readonly appBundlePath: string | null;
  readonly isPackaged: boolean;
}

export interface AudioDeviceInfo {
  readonly id: string;
  readonly name: string;
  readonly isDefault: boolean;
  readonly isBuiltIn: boolean;
}

export interface AudioDevicesSnapshot {
  readonly inputs: readonly AudioDeviceInfo[];
  readonly outputs: readonly AudioDeviceInfo[];
  readonly echoRisk: boolean;
}

export interface NativeRecordingPermissions {
  readonly screen: ScreenPermissionState;
  readonly microphone: ScreenPermissionState;
  readonly inputMonitoring?: ScreenPermissionState;
  readonly accessibility?: ScreenPermissionState;
  readonly macOsVersion: string;
  readonly supportsSystemAudio: boolean;
  readonly supportsNativeMicrophone: boolean;
}

export interface WindowSnapTarget {
  readonly windowId: number;
  readonly ownerPid?: number;
  readonly appName: string;
  readonly title: string;
  readonly bounds: Rect;
  readonly globalBounds?: Rect;
}

export interface ElementSnapCandidate {
  readonly role: string;
  readonly title: string;
  /** Display-local logical bounds clamped to the display and window */
  readonly bounds: Rect;
  readonly globalBounds?: Rect;
}

export interface ElementHitTestRequest {
  readonly sessionId: string;
  readonly displayId: number;
  readonly globalPoint: { readonly x: number; readonly y: number };
  readonly targetPid: number;
  readonly windowBounds?: Rect;
}

export interface ElementHitTestResult {
  readonly trusted: boolean;
  readonly elements: readonly ElementSnapCandidate[];
}

export interface ImageBytesPayload {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
}

export interface OverlayHistorySnapshotPayload {
  readonly offset: number;
  readonly totalCount: number;
  readonly capturedAt: number;
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly physicalWidth: number;
  readonly physicalHeight: number;
  readonly committedRect?: Rect | null;
}

export interface OverlayClearSelectionPayload {
  readonly sessionId: string;
  readonly activeDisplayId: number;
}

export type OverlayIntent = "still" | "motion";
export type CaptureDelaySeconds = 3 | 5;
export type CaptureInitialAction = "default" | "ocr" | "scroll";

export interface LastStillSelection {
  readonly displayId: number;
  readonly rect: Rect;
  readonly scaleFactor: number;
  readonly appName?: string;
  readonly windowTitle?: string;
}

export interface CaptureDelayStateSnapshot {
  readonly active: boolean;
  readonly remainingSeconds: number;
  readonly totalSeconds: number;
  readonly mode: CaptureMode;
  readonly initialAction: CaptureInitialAction;
}

export type ScrollCapturePhase = "idle" | "capturing" | "finalizing";
export type ScrollCaptureCommitAction = "copy" | "studio" | "pin" | "save";
export type ScrollCaptureLastFrameStatus =
  | "initialized"
  | "appended"
  | "duplicate-no-movement"
  | "low-confidence-mismatch"
  | "max-height-reached"
  | "error";

export interface ScrollCaptureStartRequest {
  readonly sessionId?: string;
  readonly displayId: number;
  readonly rect: Rect;
  readonly scaleFactor: number;
  readonly appName?: string;
  readonly windowTitle?: string;
}

export interface ScrollCaptureStateSnapshot {
  readonly phase: ScrollCapturePhase;
  readonly sessionId: string | null;
  readonly frameCount: number;
  readonly width: number;
  readonly totalHeight: number;
  readonly scaleFactor: number;
  readonly canUndo: boolean;
  readonly autoCapturing: boolean;
  readonly lastStatus: ScrollCaptureLastFrameStatus | null;
  readonly statusMessage: string;
  readonly previewDataUrl: string | null;
  readonly error?: string;
}

export interface OverlayPreparePayload {
  readonly sessionId: string;
  readonly displayId: number;
  readonly displayOrigin?: { readonly x: number; readonly y: number };
  readonly width: number;
  readonly height: number;
  readonly scaleFactor: number;
  readonly physicalWidth: number;
  readonly physicalHeight: number;
  readonly imageUrl: string;
  readonly windows: readonly WindowSnapTarget[];
  readonly initialCursor: { readonly x: number; readonly y: number };
  readonly safeTopInset: number;
  readonly isFocusedDisplay: boolean;
  readonly initialAction?: CaptureInitialAction;
  readonly intent?: OverlayIntent;
  readonly windowSnapClickBehavior?: WindowSnapClickBehavior;
  readonly lastStillSelection?: LastStillSelection | null;
  readonly initialSelection?: Rect | null;
  readonly initialRecordingPrefs?: RecordingPreferences;
  readonly lastRecordingSelection?: RecordingTarget | null;
  readonly bridgedFromFrozenStill?: boolean;
  readonly initialDowngradedFromWindow?: WindowSnapTarget | null;
  readonly elementSnapEnabled?: boolean;
  readonly accessibilityGranted?: boolean;
  readonly historyCount?: number;
}

export interface OverlayInitialAnnotationsPayload {
  readonly nodes: Readonly<Record<string, AnnotationNode>>;
  readonly nodeOrder: readonly string[];
}

export type CaptureCommitAction = "copy" | "save" | "studio" | "pin" | "ocr";

export interface CaptureCommitRequest {
  readonly sessionId: string;
  readonly displayId: number;
  readonly rect: Rect;
  readonly scaleFactor: number;
  readonly action: CaptureCommitAction;
  readonly pngBytes: Uint8Array;
  readonly renderedPngBytes?: Uint8Array;
  readonly initialAnnotations?: OverlayInitialAnnotationsPayload;
  readonly appName?: string;
  readonly windowTitle?: string;
}

export interface CaptureItemSummary {
  readonly id: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly width: number;
  readonly height: number;
  readonly scaleFactor: number;
  readonly byteSize: number;
  readonly imageUrl: string;
  readonly rawImageUrl: string;
  readonly savedPath: string | null;
  readonly starred: boolean;
  readonly hasAnnotations: boolean;
  readonly burnedInRedactions: boolean;
  readonly appName?: string;
  readonly windowTitle?: string;
  readonly ocrText?: string;
  readonly tags: readonly string[];
  readonly mediaKind?: MediaKind;
  readonly mediaUrl?: string;
  readonly posterUrl?: string;
  readonly durationMs?: number;
  readonly fps?: number;
  readonly codec?: string;
  readonly hasSystemAudio?: boolean;
  readonly hasMicAudio?: boolean;
  readonly hasVideoEdits?: boolean;
  readonly recordingTarget?: RecordingTarget;
}

export interface CaptureCommitResult {
  readonly ok: boolean;
  readonly action: CaptureCommitAction;
  readonly item?: CaptureItemSummary;
  readonly savedPath?: string | null;
  readonly ocrText?: string;
  readonly cancelled?: boolean;
  readonly error?: string;
}

export interface OcrTextLine {
  readonly text: string;
  /** Normalized 0..1 top-left coordinates within the recognized image */
  readonly box: Rect;
  readonly confidence: number;
}

export interface QrCodeDetection {
  readonly payload: string;
  readonly symbology: string;
  readonly box: Rect;
  readonly isUrl: boolean;
}

export interface OcrResult {
  readonly ok: boolean;
  readonly engine: "macos-vision" | "windows-ocr" | "unavailable";
  readonly fullText: string;
  readonly lines: readonly OcrTextLine[];
  readonly qrCodes?: readonly QrCodeDetection[];
  readonly table?: OcrTableData;
  readonly error?: string;
}

export const PIN_MIN_OPACITY = 0.2;
export const PIN_MAX_OPACITY = 1;
export const PIN_MIN_ZOOM = 0.25;
export const PIN_MAX_ZOOM = 4;

export type PinSourceKind = "image" | "text" | "color";

export interface PinUpdatePatch {
  readonly opacity?: number;
  readonly zoom?: number;
  readonly clickThrough?: boolean;
  readonly rotation?: PinRotation;
  readonly flipX?: boolean;
  readonly flipY?: boolean;
  readonly collapsed?: boolean;
}

export interface PinActionFeedbackPayload {
  readonly label: string;
  readonly copied?: boolean;
  readonly swatchHex?: string;
}

export interface PinWindowState {
  readonly pinId: string;
  readonly itemId: string;
  readonly imageUrl: string;
  readonly width: number;
  readonly height: number;
  readonly scaleFactor: number;
  readonly opacity: number;
  readonly zoom: number;
  readonly clickThrough: boolean;
  readonly rotation: PinRotation;
  readonly flipX: boolean;
  readonly flipY: boolean;
  readonly collapsed: boolean;
  readonly sourceKind?: PinSourceKind;
  readonly sourceText?: string;
  readonly colorHex?: string;
  readonly pulseToken?: number;
}

export type PreviewChipAction =
  | "pin"
  | "studio"
  | "copy"
  | "ocr"
  | "delete"
  | "compress-pr"
  | "convert-gif"
  | "copy-path"
  | "reveal";

export interface PreviewChipFinalizingJob {
  readonly jobId: string;
  readonly label: string;
  readonly progress: number | null;
  readonly cancellable?: boolean;
}

export interface PreviewChipPayload {
  readonly item: CaptureItemSummary;
  readonly badgeText: string;
  readonly badgeTone?: "positive" | "warning" | "destructive";
  readonly badgeDetail?: string;
  readonly mediaKind?: MediaKind;
  readonly posterUrl?: string;
  readonly mediaUrl?: string;
  readonly durationMs?: number;
  readonly finalizingJob?: PreviewChipFinalizingJob | null;
}

export interface StartRecordingSelectionOptions {
  readonly initialTarget?: RecordingTarget | null;
  readonly format?: RecordingFormat;
  readonly bridgedFromFrozenStill?: boolean;
}

export interface BridgeFromScreenshotRequest {
  readonly sessionId: string;
  readonly displayId: number;
  readonly selection: Rect;
  readonly scaleFactor: number;
  readonly windowTarget?: WindowSnapTarget | null;
}

export interface BeginRecordingRequest {
  readonly sessionId?: string;
  readonly target: RecordingTarget;
  readonly format: RecordingFormat;
  readonly fps: RecordingFps;
  readonly countdownSeconds: RecordingCountdownSeconds;
  readonly audio: Pick<
    RecordingAudioConfig,
    "captureSystemAudio" | "captureMicrophone" | "microphoneDeviceId"
  >;
}

export interface RecordingStateSnapshot extends RecordingSessionState {
  readonly displayBounds?: Rect;
  readonly targetAppName?: string;
  readonly targetWindowTitle?: string;
  readonly registeredHotkeys?: {
    readonly record: boolean;
    readonly pauseResume: boolean;
    readonly discard: boolean;
  };
  readonly micTestActive?: boolean;
  readonly finalizingProgress?: number | null;
}

export interface RecordingMeterPayload {
  readonly sessionId: string | null;
  readonly elapsedMs: number;
  readonly micRms: number;
  readonly sysRms: number;
  readonly bytesWritten: number;
}

export interface RecordingKeystrokePayload {
  readonly elapsedMs: number;
  readonly label: string;
  readonly isShortcut: boolean;
}

export interface RecordingClickPayload {
  readonly elapsedMs: number;
  readonly x: number;
  readonly y: number;
  readonly button: "left" | "right";
}

export type RecordingToastTone = "info" | "warning" | "error";

export interface RecordingToastAction {
  readonly id: "resume" | "confirm-discard" | "open-settings" | "reveal" | "dismiss";
  readonly label: string;
}

export interface RecordingToastPayload {
  readonly id: string;
  /** Main-process monotonic delivery sequence used to ignore stale dismiss events for refreshed same-ID toasts */
  readonly deliverySeq?: number;
  readonly tone: RecordingToastTone;
  readonly title: string;
  readonly detail?: string;
  readonly durationMs?: number;
  readonly action?: RecordingToastAction;
  /** Optional recording session binding for time-sensitive destructive actions (e.g. discard-confirm) */
  readonly sessionId?: string;
  /** Optional absolute expiration epoch ms; expired toasts are pruned before display */
  readonly expiresAtMs?: number;
  /** When true, clears any stale pre-hide queued toasts before enqueuing this toast */
  readonly resetQueue?: boolean;
}

export interface RecordingDiscardConfirmContext {
  readonly sessionId?: string;
  readonly expiresAtMs?: number;
  /** When true, clicking the normal "放弃" button only arms confirmation (never consumes an armed window). */
  readonly armOnly?: boolean;
}

export interface VideoExportRequest {
  readonly itemId: string;
  readonly preset: VideoExportPreset;
  readonly mode: "save" | "copy" | "library";
  readonly document?: VideoProjectDocument;
  readonly jobId?: string;
}

export interface VideoExportResult {
  readonly ok: boolean;
  readonly jobId?: string;
  readonly item?: CaptureItemSummary;
  readonly outputPath?: string | null;
  readonly byteSize?: number;
  readonly copiedToClipboard?: boolean;
  readonly clipboardError?: string;
  readonly warning?: string;
  readonly cancelled?: boolean;
  readonly staleDocument?: boolean;
  readonly error?: string;
}

export interface VideoExportProgressPayload {
  readonly jobId: string;
  readonly itemId: string;
  readonly preset: VideoExportPreset;
  readonly progress: number;
  readonly stage?: string;
  readonly status: "running" | "done" | "error" | "cancelled";
  readonly outputPath?: string | null;
  readonly error?: string;
}

export interface ExtractVideoFrameOptions {
  readonly action?: "studio" | "pin" | "copy";
  readonly document?: VideoProjectDocument;
}

export type StudioWindowMode = "standard" | "review";
export type StudioMediaDragVariant = "primary" | "exported";

export interface StudioOpenItemPayload {
  readonly itemId: string;
  readonly mode?: StudioWindowMode;
  readonly collapseSidebar?: boolean;
}

export interface StudioWindowState {
  readonly mode: StudioWindowMode;
  readonly pendingOpenItem: StudioOpenItemPayload | null;
}

export interface VideoTimelineThumbnail {
  readonly timeMs: number;
  readonly dataUrl: string;
}

export interface VideoTimelinePreview {
  readonly ok: boolean;
  readonly durationMs: number;
  readonly hasAudio: boolean;
  readonly thumbnails: readonly VideoTimelineThumbnail[];
  readonly waveformPeaks: readonly number[];
  readonly error?: string;
}

export interface StorageQuotaStats {
  readonly imageCount: number;
  readonly imageBytes: number;
  readonly imageRetentionDays: number;
  readonly imageRetentionMaxItems: number;
  readonly recordingCount: number;
  readonly recordingBytes: number;
  readonly recordingQuotaBytes: number;
  readonly recordingRetentionDays: number;
  readonly diskFreeBytes: number | null;
  readonly diskLowWarning: boolean;
}

export interface PruneRecordingsOptions {
  readonly targetBytes?: number;
  readonly maxAgeDays?: number;
}

export interface RecoverableRecordingInfo {
  readonly id: string;
  readonly stagingPath: string;
  readonly createdAt: string;
  readonly byteSize: number;
  readonly estimatedDurationMs?: number;
}

export type PermissionGuidePhase = "intro" | "companion" | "granted";
export type PermissionGuideDockSide = "center" | "right" | "left";

export interface PermissionGuideState {
  readonly phase: PermissionGuidePhase;
  readonly dockSide: PermissionGuideDockSide;
  readonly permissions: CapturePermissions;
}

export type HotkeyRegistrationMap = Readonly<Record<AppHotkeyId, boolean>>;

export interface SettingsSystemPermissions {
  readonly screen: ScreenPermissionState;
  readonly microphone: ScreenPermissionState;
  readonly accessibility?: ScreenPermissionState;
  readonly nativeOcrAvailable: boolean;
  readonly isPackaged: boolean;
  readonly appName: string;
  readonly urlSchemeRegistered?: boolean;
}

export interface SettingsPathsInfo {
  readonly libraryDir: string;
  readonly runtimeLogPath: string;
  readonly defaultSaveDir: string;
  readonly controlSocketPath?: string;
}

export interface PostExportHookTestResult {
  readonly ok: boolean;
  readonly exitCode?: number | null;
  readonly durationMs?: number;
  readonly stderr?: string;
  readonly error?: string;
}

export interface SettingsStateSnapshot {
  readonly preferences: AppPreferences;
  readonly hotkeyStatus: HotkeyRegistrationMap;
  readonly permissions: SettingsSystemPermissions;
  readonly paths: SettingsPathsInfo;
}

export type DesktopPlatform = "darwin" | "win32" | "linux" | (string & {});

export interface DesktopApi {
  readonly platform: DesktopPlatform;
  readonly versions: AppVersions;
  readonly hotkeys: typeof DEFAULT_HOTKEYS;
  readonly recordingHotkeys: typeof RECORDING_DYNAMIC_HOTKEYS;
  ping(): Promise<string>;
  capture: {
    start(
      mode?: CaptureMode,
      initialAction?: CaptureInitialAction,
    ): Promise<{ ok: boolean; needsPermission?: boolean; error?: string }>;
    startDelayed(
      delaySeconds: CaptureDelaySeconds,
      mode?: CaptureMode,
      initialAction?: CaptureInitialAction,
    ): Promise<{ ok: boolean; needsPermission?: boolean; error?: string }>;
    cancelDelayed(): Promise<void>;
    getDelayState(): Promise<CaptureDelayStateSnapshot>;
    repeatLast(): Promise<{ ok: boolean; needsPermission?: boolean; error?: string }>;
    getLastSelection(): Promise<LastStillSelection | null>;
    onLastSelectionChanged(listener: (selection: LastStillSelection | null) => void): () => void;
    onDelayStateChanged(listener: (state: CaptureDelayStateSnapshot) => void): () => void;
    cancel(): Promise<void>;
    getPermissions(): Promise<CapturePermissions>;
    openPermissionSettings(): Promise<void>;
    requestAndOpenPermissionSettings(): Promise<CapturePermissions>;
    setGuidePinned(pinned: boolean): Promise<void>;
    startAppDrag(): void;
    revealAppInFinder(): Promise<void>;
    relaunchForPermission(): Promise<void>;
    commit(request: CaptureCommitRequest): Promise<CaptureCommitResult>;
    onPermissionRequired(listener: (permissions: CapturePermissions) => void): () => void;
  };
  overlay: {
    onPrepare(listener: (payload: OverlayPreparePayload) => void): () => void;
    onReset(listener: () => void): () => void;
    onClearSelection(listener: (payload: OverlayClearSelectionPayload) => void): () => void;
    notifyMounted(): void;
    notifyFrameReady(sessionId: string, displayId: number): void;
    notifyPrepareFailed(sessionId: string, displayId: number, error: string): void;
    getSessionFrame(sessionId: string, displayId: number): Promise<ImageBytesPayload | null>;
    getHistorySnapshot(
      sessionId: string,
      displayId: number,
      offset: number,
    ): Promise<OverlayHistorySnapshotPayload | null>;
    claimActiveDisplay(sessionId: string, displayId: number): void;
    hitTestElement(request: ElementHitTestRequest): Promise<ElementHitTestResult>;
  };
  recording: {
    listAudioDevices(): Promise<AudioDevicesSnapshot>;
    getPreferences(): Promise<RecordingPreferences>;
    updatePreferences(patch: Partial<RecordingPreferences>): Promise<RecordingPreferences>;
    onPreferencesChanged(listener: (prefs: RecordingPreferences) => void): () => void;
    testMicStart(deviceId?: string | null): Promise<{ ok: boolean; error?: string }>;
    testMicStop(): Promise<void>;
    startSelection(
      options?: StartRecordingSelectionOptions,
    ): Promise<{ ok: boolean; needsPermission?: boolean; error?: string }>;
    bridgeFromScreenshot(
      request: BridgeFromScreenshotRequest,
    ): Promise<{ ok: boolean; error?: string }>;
    revertToScreenshot(): Promise<{ ok: boolean; cancelled?: boolean; error?: string }>;
    enterArranging(
      pendingSelection?: RecordingTarget | null,
      downgradedFromWindow?: WindowSnapTarget | null,
    ): Promise<{ ok: boolean }>;
    resumeFromArranging(): Promise<{ ok: boolean }>;
    cancelArranging(): Promise<void>;
    begin(
      request: BeginRecordingRequest,
    ): Promise<{ ok: boolean; needsPermission?: boolean; error?: string }>;
    pause(): Promise<{ ok: boolean }>;
    resume(): Promise<{ ok: boolean }>;
    stop(): Promise<{ ok: boolean; item?: CaptureItemSummary; error?: string }>;
    restart(): Promise<{ ok: boolean; error?: string }>;
    retakeLast(
      itemId?: string,
    ): Promise<{ ok: boolean; needsPermission?: boolean; error?: string }>;
    discard(
      force?: boolean,
      confirmContext?: RecordingDiscardConfirmContext,
    ): Promise<{
      ok: boolean;
      needsConfirm?: boolean;
      confirmExpiresAtMs?: number;
      error?: string;
    }>;
    clearDiscardConfirm(context?: {
      readonly sessionId?: string;
      readonly expiresAtMs?: number;
    }): Promise<void>;
    toggleMicMute(muted?: boolean): Promise<{ ok: boolean; muted: boolean }>;
    toggleSysAudioMute(muted?: boolean): Promise<{ ok: boolean; muted: boolean }>;
    markHighlight(): Promise<{ ok: boolean }>;
    getState(): Promise<RecordingStateSnapshot>;
    hudMoveBy(dx: number, dy: number): void;
    hudStartDrag(): void;
    hudDragMove(): void;
    hudEndDrag(): void;
    hudSetCollapsed(collapsed: boolean): Promise<void>;
    hudDismissToast(id: string, deliverySeq?: number): void;
    onStateChanged(listener: (snapshot: RecordingStateSnapshot) => void): () => void;
    onMeter(listener: (meter: RecordingMeterPayload) => void): () => void;
    onToast(listener: (toast: RecordingToastPayload) => void): () => void;
    onKeystroke(listener: (payload: RecordingKeystrokePayload) => void): () => void;
    onClick?(listener: (payload: RecordingClickPayload) => void): () => void;
  };
  studio: {
    listRecent(query?: string): Promise<readonly CaptureItemSummary[]>;
    readItemImageBytes(
      itemId: string,
      variant?: "raw" | "rendered",
    ): Promise<ImageBytesPayload | null>;
    getDocument(
      itemId: string,
    ): Promise<{ item: CaptureItemSummary; document: SnapDocument } | null>;
    saveDocument(
      itemId: string,
      document: SnapDocument,
      renderedPngBytes: Uint8Array,
    ): Promise<{ ok: boolean; item?: CaptureItemSummary }>;
    burnInRedactions(
      itemId: string,
      document: SnapDocument,
      burnedPngBytes: Uint8Array,
    ): Promise<{ ok: boolean; item?: CaptureItemSummary }>;
    toggleStar(itemId: string): Promise<{ ok: boolean; starred?: boolean }>;
    deleteItem(itemId: string): Promise<{ ok: boolean }>;
    batchDelete(itemIds: readonly string[]): Promise<{
      ok: boolean;
      deletedCount: number;
      deletedIds?: readonly string[];
      failedCount?: number;
    }>;
    batchExport(itemIds: readonly string[]): Promise<{
      ok: boolean;
      exportedCount: number;
      skippedCount?: number;
      directory?: string | null;
      firstExportedPath?: string | null;
      cancelled?: boolean;
      error?: string;
    }>;
    importClipboardImage(): Promise<{
      ok: boolean;
      item?: CaptureItemSummary;
      error?: string;
    }>;
    readClipboardImageDataUrl(): Promise<{
      ok: boolean;
      dataUrl?: string;
      width?: number;
      height?: number;
      error?: string;
    }>;
    copyItem(itemId: string): Promise<{ ok: boolean }>;
    copyBytes(pngBytes: Uint8Array): Promise<{ ok: boolean }>;
    copyPath(
      itemId: string,
      format: "path" | "markdown",
      pngBytes?: Uint8Array,
      variant?: StudioMediaDragVariant,
    ): Promise<{ ok: boolean; text?: string }>;
    saveItem(itemId: string): Promise<{
      ok: boolean;
      savedPath?: string | null;
      cancelled?: boolean;
      format?: ImageExportFormat;
      error?: string;
    }>;
    saveBytes(
      pngBytes: Uint8Array,
      suggestedName?: string,
      appName?: string,
    ): Promise<{
      ok: boolean;
      savedPath?: string | null;
      cancelled?: boolean;
      format?: ImageExportFormat;
      error?: string;
    }>;
    revealPath(filePath: string): Promise<void>;
    revealItem(itemId: string, variant?: StudioMediaDragVariant): Promise<{ ok: boolean }>;
    startDrag(itemId: string, variant?: StudioMediaDragVariant): void;
    getWindowState(): Promise<StudioWindowState>;
    dismissReview(): Promise<void>;
    expandStandard(): Promise<void>;
    getVideoDocument(itemId: string): Promise<{
      item: CaptureItemSummary;
      document: VideoProjectDocument;
      telemetry?: VideoTelemetryData;
      verifiedExportPath?: string;
      verifiedExportPreset?: VideoExportPreset;
      verifiedExportStale?: boolean;
    } | null>;
    saveVideoDocument(
      itemId: string,
      document: VideoProjectDocument,
    ): Promise<{ ok: boolean; item?: CaptureItemSummary }>;
    exportVideo(request: VideoExportRequest): Promise<VideoExportResult>;
    cancelExport(jobId: string): Promise<{ ok: boolean }>;
    onExportProgress(listener: (event: VideoExportProgressPayload) => void): () => void;
    extractVideoFrame(
      itemId: string,
      timeMs: number,
      options?: ExtractVideoFrameOptions,
    ): Promise<{ ok: boolean; item?: CaptureItemSummary; error?: string }>;
    getVideoTimelinePreview(itemId: string): Promise<VideoTimelinePreview>;
    getStorageStats(): Promise<StorageQuotaStats>;
    pruneRecordings(
      options?: PruneRecordingsOptions,
    ): Promise<{ ok: boolean; removedCount: number; freedBytes: number }>;
    listRecoverableRecordings(): Promise<readonly RecoverableRecordingInfo[]>;
    recoverRecording(recoverableId: string): Promise<{
      ok: boolean;
      item?: CaptureItemSummary;
      partial?: boolean;
      quarantinedPath?: string;
      error?: string;
    }>;
    discardRecoverableRecording(recoverableId: string): Promise<{ ok: boolean }>;
    openQuickLook(itemId: string): Promise<{ ok: boolean; error?: string }>;
    onCaptureCreated(listener: (item: CaptureItemSummary) => void): () => void;
    onHistoryChanged(listener: () => void): () => void;
    onOpenItem(listener: (payload: string | StudioOpenItemPayload) => void): () => void;
    onWindowModeChanged(listener: (mode: StudioWindowMode) => void): () => void;
  };
  pin: {
    create(
      itemId: string,
      pngBytes?: Uint8Array,
      bounds?: Rect,
    ): Promise<{ ok: boolean; pinId?: string; deduplicated?: boolean }>;
    update(pinId: string, patch: PinUpdatePatch): Promise<{ ok: boolean }>;
    copyImage(pinId: string): Promise<{ ok: boolean }>;
    close(pinId: string): Promise<void>;
    closeCurrent(): Promise<void>;
    closeAll(): Promise<void>;
    reopenLast(): Promise<{ ok: boolean; pinId?: string; error?: string }>;
    pinClipboardImage(): Promise<{ ok: boolean; pinId?: string; error?: string }>;
    startFileDrag(pinId: string): void;
    getInitState(): Promise<PinWindowState | null>;
    moveBy(dx: number, dy: number): void;
    startDrag(): void;
    dragMove(): void;
    endDrag(): void;
    showContextMenu(pinId: string): Promise<void>;
    saveItem(pinId: string): Promise<{
      ok: boolean;
      savedPath?: string | null;
      cancelled?: boolean;
      format?: ImageExportFormat;
      error?: string;
    }>;
    toggleAll(): Promise<void>;
    editInStudio(itemId: string): Promise<void>;
    onInit(listener: (state: PinWindowState) => void): () => void;
    onStateChanged(listener: (state: PinWindowState) => void): () => void;
    onActionFeedback(listener: (payload: PinActionFeedbackPayload) => void): () => void;
  };
  preview: {
    getPayload(): Promise<PreviewChipPayload | null>;
    dismiss(): Promise<void>;
    startDrag(itemId: string): void;
    performAction(itemId: string, action: PreviewChipAction): Promise<void>;
    onShow(listener: (payload: PreviewChipPayload) => void): () => void;
  };
  guide: {
    open(initialPhase?: "intro" | "companion"): Promise<void>;
    close(): Promise<void>;
    startFlow(): Promise<PermissionGuideState>;
    reopenSettings(): Promise<PermissionGuideState>;
    skipToStudio(): Promise<void>;
    completeToCapture(): Promise<void>;
    getState(): Promise<PermissionGuideState>;
    onStateChanged(listener: (state: PermissionGuideState) => void): () => void;
  };
  ocr: {
    recognizeItem(
      itemId: string,
      mode?: "smart" | "code",
      variant?: "raw" | "rendered",
    ): Promise<OcrResult>;
    recognizeBytes(pngBytes: Uint8Array, mode?: "smart" | "code"): Promise<OcrResult>;
    openQrUrl(url: string): Promise<{ ok: boolean; error?: string }>;
  };
  clipboard: {
    writeText(text: string): Promise<void>;
  };
  settings: {
    open(tab?: SettingsTabId): Promise<void>;
    getState(): Promise<SettingsStateSnapshot>;
    update(patch: AppPreferencesPatch): Promise<SettingsStateSnapshot>;
    resetHotkeys(): Promise<SettingsStateSnapshot>;
    chooseSaveDir(): Promise<{ cancelled: boolean; path: string | null }>;
    openSystemPrivacy(
      target: "screen" | "microphone" | "input-monitoring" | "accessibility",
    ): Promise<void>;
    revealPath(target: "library" | "runtime-log" | "save-dir"): Promise<void>;
    setHotkeyCapturePaused(paused: boolean): Promise<void>;
    testPostExportHook(): Promise<PostExportHookTestResult>;
    onChanged(listener: (snapshot: SettingsStateSnapshot) => void): () => void;
    onNavigate(listener: (tab: SettingsTabId) => void): () => void;
  };
  scrollCapture: {
    start(
      request: ScrollCaptureStartRequest,
    ): Promise<{ ok: boolean; needsPermission?: boolean; error?: string }>;
    step(): Promise<{ ok: boolean; state?: ScrollCaptureStateSnapshot; error?: string }>;
    undo(): Promise<{ ok: boolean; state?: ScrollCaptureStateSnapshot }>;
    finish(action: ScrollCaptureCommitAction): Promise<{
      ok: boolean;
      item?: CaptureItemSummary;
      savedPath?: string;
      cancelled?: boolean;
      error?: string;
    }>;
    cancel(): Promise<void>;
    getState(): Promise<ScrollCaptureStateSnapshot>;
    onStateChanged(listener: (state: ScrollCaptureStateSnapshot) => void): () => void;
    startHudDrag(): void;
    moveHudDrag(): void;
    endHudDrag(): void;
  };
}
