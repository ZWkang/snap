import type {
  AppPreferencesPatch,
  CaptureMode,
  RecordingPreferences,
  RecordingTarget,
  Rect,
  SettingsTabId,
  SnapDocument,
  VideoProjectDocument,
} from "@snap/core";
import { contextBridge, ipcRenderer } from "electron";
import {
  DEFAULT_HOTKEYS,
  IPC_CHANNELS,
  RECORDING_DYNAMIC_HOTKEYS,
  type BeginRecordingRequest,
  type BridgeFromScreenshotRequest,
  type CaptureCommitRequest,
  type CaptureDelaySeconds,
  type CaptureDelayStateSnapshot,
  type CaptureInitialAction,
  type CaptureItemSummary,
  type CapturePermissions,
  type DesktopApi,
  type ElementHitTestRequest,
  type ExtractVideoFrameOptions,
  type LastStillSelection,
  type OverlayClearSelectionPayload,
  type OverlayPreparePayload,
  type PermissionGuideState,
  type PinActionFeedbackPayload,
  type PinUpdatePatch,
  type PinWindowState,
  type PreviewChipAction,
  type PreviewChipPayload,
  type PruneRecordingsOptions,
  type RecordingClickPayload,
  type RecordingDiscardConfirmContext,
  type RecordingKeystrokePayload,
  type RecordingMeterPayload,
  type RecordingStateSnapshot,
  type RecordingToastPayload,
  type ScrollCaptureCommitAction,
  type ScrollCaptureStartRequest,
  type ScrollCaptureStateSnapshot,
  type SettingsStateSnapshot,
  type StartRecordingSelectionOptions,
  type StudioMediaDragVariant,
  type StudioOpenItemPayload,
  type StudioWindowMode,
  type VideoExportProgressPayload,
  type VideoExportRequest,
  type WindowSnapTarget,
} from "../shared/ipc";

function subscribeIpc<T>(channel: string, listener: (payload: T) => void): () => void {
  const handler = (_event: Electron.IpcRendererEvent, payload: T) => {
    listener(payload);
  };
  ipcRenderer.on(channel, handler);
  return () => {
    ipcRenderer.removeListener(channel, handler);
  };
}

function subscribeIpcVoid(channel: string, listener: () => void): () => void {
  const handler = () => {
    listener();
  };
  ipcRenderer.on(channel, handler);
  return () => {
    ipcRenderer.removeListener(channel, handler);
  };
}

const desktopApi: DesktopApi = {
  platform: process.platform,
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
  },
  hotkeys: DEFAULT_HOTKEYS,
  recordingHotkeys: RECORDING_DYNAMIC_HOTKEYS,
  ping: () => ipcRenderer.invoke(IPC_CHANNELS.ping),
  capture: {
    start: (mode: CaptureMode = "area", initialAction: CaptureInitialAction = "default") =>
      ipcRenderer.invoke(IPC_CHANNELS.captureStart, mode, initialAction),
    startDelayed: (
      delaySeconds: CaptureDelaySeconds,
      mode: CaptureMode = "area",
      initialAction: CaptureInitialAction = "default",
    ) => ipcRenderer.invoke(IPC_CHANNELS.captureStartDelayed, delaySeconds, mode, initialAction),
    cancelDelayed: () => ipcRenderer.invoke(IPC_CHANNELS.captureCancelDelayed),
    getDelayState: () => ipcRenderer.invoke(IPC_CHANNELS.captureGetDelayState),
    repeatLast: () => ipcRenderer.invoke(IPC_CHANNELS.captureRepeatLast),
    getLastSelection: () => ipcRenderer.invoke(IPC_CHANNELS.captureGetLastSelection),
    onLastSelectionChanged: (listener: (selection: LastStillSelection | null) => void) =>
      subscribeIpc(IPC_CHANNELS.captureLastSelectionChanged, listener),
    onDelayStateChanged: (listener: (state: CaptureDelayStateSnapshot) => void) =>
      subscribeIpc(IPC_CHANNELS.captureDelayStateChanged, listener),
    cancel: () => ipcRenderer.invoke(IPC_CHANNELS.captureCancel),
    getPermissions: () => ipcRenderer.invoke(IPC_CHANNELS.captureGetPermissions),
    openPermissionSettings: () => ipcRenderer.invoke(IPC_CHANNELS.captureOpenPermissionSettings),
    requestAndOpenPermissionSettings: () =>
      ipcRenderer.invoke(IPC_CHANNELS.captureRequestPermission),
    setGuidePinned: (pinned: boolean) =>
      ipcRenderer.invoke(IPC_CHANNELS.captureSetGuidePinned, pinned),
    startAppDrag: () => {
      ipcRenderer.send(IPC_CHANNELS.captureStartAppDrag);
    },
    revealAppInFinder: () => ipcRenderer.invoke(IPC_CHANNELS.captureRevealAppInFinder),
    relaunchForPermission: () => ipcRenderer.invoke(IPC_CHANNELS.captureRelaunch),
    commit: (request: CaptureCommitRequest) =>
      ipcRenderer.invoke(IPC_CHANNELS.captureCommit, request),
    onPermissionRequired: (listener: (permissions: CapturePermissions) => void) =>
      subscribeIpc(IPC_CHANNELS.capturePermissionRequired, listener),
  },
  overlay: {
    onPrepare: (listener: (payload: OverlayPreparePayload) => void) =>
      subscribeIpc(IPC_CHANNELS.overlayPrepare, listener),
    onReset: (listener: () => void) => subscribeIpcVoid(IPC_CHANNELS.overlayReset, listener),
    onClearSelection: (listener: (payload: OverlayClearSelectionPayload) => void) =>
      subscribeIpc(IPC_CHANNELS.overlayClearSelection, listener),
    notifyMounted: () => {
      ipcRenderer.send(IPC_CHANNELS.overlayMounted);
    },
    notifyFrameReady: (sessionId: string, displayId: number) => {
      ipcRenderer.send(IPC_CHANNELS.overlayFrameReady, { sessionId, displayId });
    },
    notifyPrepareFailed: (sessionId: string, displayId: number, error: string) => {
      ipcRenderer.send(IPC_CHANNELS.overlayPrepareFailed, { sessionId, displayId, error });
    },
    getSessionFrame: (sessionId: string, displayId: number) =>
      ipcRenderer.invoke(IPC_CHANNELS.overlayGetSessionFrame, sessionId, displayId),
    getHistorySnapshot: (sessionId: string, displayId: number, offset: number) =>
      ipcRenderer.invoke(IPC_CHANNELS.overlayGetHistorySnapshot, sessionId, displayId, offset),
    claimActiveDisplay: (sessionId: string, displayId: number) => {
      ipcRenderer.send(IPC_CHANNELS.overlayClaimActiveDisplay, { sessionId, displayId });
    },
    hitTestElement: (request: ElementHitTestRequest) =>
      ipcRenderer.invoke(IPC_CHANNELS.overlayHitTestElement, request),
  },
  recording: {
    listAudioDevices: () => ipcRenderer.invoke(IPC_CHANNELS.recordingListAudioDevices),
    getPreferences: () => ipcRenderer.invoke(IPC_CHANNELS.recordingGetPreferences),
    updatePreferences: (patch: Partial<RecordingPreferences>) =>
      ipcRenderer.invoke(IPC_CHANNELS.recordingUpdatePreferences, patch),
    onPreferencesChanged: (listener: (prefs: RecordingPreferences) => void) =>
      subscribeIpc(IPC_CHANNELS.recordingPreferencesChanged, listener),
    testMicStart: (deviceId?: string | null) =>
      ipcRenderer.invoke(IPC_CHANNELS.recordingTestMicStart, deviceId),
    testMicStop: () => ipcRenderer.invoke(IPC_CHANNELS.recordingTestMicStop),
    startSelection: (options?: StartRecordingSelectionOptions) =>
      ipcRenderer.invoke(IPC_CHANNELS.recordingStartSelection, options),
    bridgeFromScreenshot: (request: BridgeFromScreenshotRequest) =>
      ipcRenderer.invoke(IPC_CHANNELS.recordingBridgeFromScreenshot, request),
    revertToScreenshot: () => ipcRenderer.invoke(IPC_CHANNELS.recordingRevertToScreenshot),
    enterArranging: (
      pendingSelection?: RecordingTarget | null,
      downgradedFromWindow?: WindowSnapTarget | null,
    ) =>
      ipcRenderer.invoke(
        IPC_CHANNELS.recordingEnterArranging,
        pendingSelection,
        downgradedFromWindow,
      ),
    resumeFromArranging: () => ipcRenderer.invoke(IPC_CHANNELS.recordingResumeFromArranging),
    cancelArranging: () => ipcRenderer.invoke(IPC_CHANNELS.recordingCancelArranging),
    begin: (request: BeginRecordingRequest) =>
      ipcRenderer.invoke(IPC_CHANNELS.recordingBegin, request),
    pause: () => ipcRenderer.invoke(IPC_CHANNELS.recordingPause),
    resume: () => ipcRenderer.invoke(IPC_CHANNELS.recordingResume),
    stop: () => ipcRenderer.invoke(IPC_CHANNELS.recordingStop),
    restart: () => ipcRenderer.invoke(IPC_CHANNELS.recordingRestart),
    retakeLast: (itemId?: string) => ipcRenderer.invoke(IPC_CHANNELS.recordingRetakeLast, itemId),
    discard: (force?: boolean, confirmContext?: RecordingDiscardConfirmContext) =>
      ipcRenderer.invoke(IPC_CHANNELS.recordingDiscard, force, confirmContext),
    clearDiscardConfirm: (context?: {
      readonly sessionId?: string;
      readonly expiresAtMs?: number;
    }) => ipcRenderer.invoke(IPC_CHANNELS.recordingClearDiscardConfirm, context),
    toggleMicMute: (muted?: boolean) =>
      ipcRenderer.invoke(IPC_CHANNELS.recordingToggleMicMute, muted),
    toggleSysAudioMute: (muted?: boolean) =>
      ipcRenderer.invoke(IPC_CHANNELS.recordingToggleSysAudioMute, muted),
    markHighlight: () => ipcRenderer.invoke(IPC_CHANNELS.recordingMarkHighlight),
    getState: () => ipcRenderer.invoke(IPC_CHANNELS.recordingGetState),
    hudMoveBy: (dx: number, dy: number) => {
      ipcRenderer.send(IPC_CHANNELS.recordingHudMoveBy, { dx, dy });
    },
    hudStartDrag: () => {
      ipcRenderer.send(IPC_CHANNELS.recordingHudDragStart);
    },
    hudDragMove: () => {
      ipcRenderer.send(IPC_CHANNELS.recordingHudDragMove);
    },
    hudEndDrag: () => {
      ipcRenderer.send(IPC_CHANNELS.recordingHudDragEnd);
    },
    hudSetCollapsed: (collapsed: boolean) =>
      ipcRenderer.invoke(IPC_CHANNELS.recordingHudSetCollapsed, collapsed),
    hudDismissToast: (id: string, deliverySeq?: number) => {
      ipcRenderer.send(IPC_CHANNELS.recordingHudDismissToast, id, deliverySeq);
    },
    onStateChanged: (listener: (snapshot: RecordingStateSnapshot) => void) =>
      subscribeIpc(IPC_CHANNELS.recordingStateChanged, listener),
    onMeter: (listener: (meter: RecordingMeterPayload) => void) =>
      subscribeIpc(IPC_CHANNELS.recordingMeter, listener),
    onToast: (listener: (toast: RecordingToastPayload) => void) =>
      subscribeIpc(IPC_CHANNELS.recordingToast, listener),
    onKeystroke: (listener: (payload: RecordingKeystrokePayload) => void) =>
      subscribeIpc(IPC_CHANNELS.recordingKeystroke, listener),
    onClick: (listener: (payload: RecordingClickPayload) => void) =>
      subscribeIpc(IPC_CHANNELS.recordingClick, listener),
  },
  studio: {
    listRecent: (query?: string) => ipcRenderer.invoke(IPC_CHANNELS.studioListRecent, query),
    readItemImageBytes: (itemId: string, variant?: "raw" | "rendered") =>
      ipcRenderer.invoke(IPC_CHANNELS.studioReadItemImageBytes, itemId, variant),
    getDocument: (itemId: string) => ipcRenderer.invoke(IPC_CHANNELS.studioGetDocument, itemId),
    saveDocument: (itemId: string, document: SnapDocument, renderedPngBytes: Uint8Array) =>
      ipcRenderer.invoke(IPC_CHANNELS.studioSaveDocument, itemId, document, renderedPngBytes),
    burnInRedactions: (itemId: string, document: SnapDocument, burnedPngBytes: Uint8Array) =>
      ipcRenderer.invoke(IPC_CHANNELS.studioBurnInRedactions, itemId, document, burnedPngBytes),
    toggleStar: (itemId: string) => ipcRenderer.invoke(IPC_CHANNELS.studioToggleStar, itemId),
    deleteItem: (itemId: string) => ipcRenderer.invoke(IPC_CHANNELS.studioDeleteItem, itemId),
    batchDelete: (itemIds: readonly string[]) =>
      ipcRenderer.invoke(IPC_CHANNELS.studioBatchDelete, itemIds),
    batchExport: (itemIds: readonly string[]) =>
      ipcRenderer.invoke(IPC_CHANNELS.studioBatchExport, itemIds),
    importClipboardImage: () => ipcRenderer.invoke(IPC_CHANNELS.studioImportClipboardImage),
    readClipboardImageDataUrl: () =>
      ipcRenderer.invoke(IPC_CHANNELS.studioReadClipboardImageDataUrl),
    copyItem: (itemId: string) => ipcRenderer.invoke(IPC_CHANNELS.studioCopyItem, itemId),
    copyBytes: (pngBytes: Uint8Array) => ipcRenderer.invoke(IPC_CHANNELS.studioCopyBytes, pngBytes),
    copyPath: (
      itemId: string,
      format: "path" | "markdown",
      pngBytes?: Uint8Array,
      variant?: StudioMediaDragVariant,
    ) => ipcRenderer.invoke(IPC_CHANNELS.studioCopyPath, itemId, format, pngBytes, variant),
    saveItem: (itemId: string) => ipcRenderer.invoke(IPC_CHANNELS.studioSaveItem, itemId),
    saveBytes: (pngBytes: Uint8Array, suggestedName?: string, appName?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.studioSaveBytes, pngBytes, suggestedName, appName),
    revealPath: (filePath: string) => ipcRenderer.invoke(IPC_CHANNELS.studioRevealPath, filePath),
    revealItem: (itemId: string, variant?: StudioMediaDragVariant) =>
      ipcRenderer.invoke(IPC_CHANNELS.studioRevealItem, itemId, variant),
    startDrag: (itemId: string, variant?: StudioMediaDragVariant) => {
      ipcRenderer.send(IPC_CHANNELS.studioStartDrag, itemId, variant);
    },
    getWindowState: () => ipcRenderer.invoke(IPC_CHANNELS.studioGetWindowState),
    dismissReview: () => ipcRenderer.invoke(IPC_CHANNELS.studioDismissReview),
    expandStandard: () => ipcRenderer.invoke(IPC_CHANNELS.studioExpandStandard),
    getVideoDocument: (itemId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.studioGetVideoDocument, itemId),
    saveVideoDocument: (itemId: string, document: VideoProjectDocument) =>
      ipcRenderer.invoke(IPC_CHANNELS.studioSaveVideoDocument, itemId, document),
    exportVideo: (request: VideoExportRequest) =>
      ipcRenderer.invoke(IPC_CHANNELS.studioExportVideo, request),
    cancelExport: (jobId: string) => ipcRenderer.invoke(IPC_CHANNELS.studioCancelExport, jobId),
    onExportProgress: (listener: (event: VideoExportProgressPayload) => void) =>
      subscribeIpc(IPC_CHANNELS.studioExportProgress, listener),
    extractVideoFrame: (itemId: string, timeMs: number, options?: ExtractVideoFrameOptions) =>
      ipcRenderer.invoke(IPC_CHANNELS.studioExtractVideoFrame, itemId, timeMs, options),
    getVideoTimelinePreview: (itemId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.studioGetVideoTimelinePreview, itemId),
    getStorageStats: () => ipcRenderer.invoke(IPC_CHANNELS.studioGetStorageStats),
    pruneRecordings: (options?: PruneRecordingsOptions) =>
      ipcRenderer.invoke(IPC_CHANNELS.studioPruneRecordings, options),
    listRecoverableRecordings: () =>
      ipcRenderer.invoke(IPC_CHANNELS.studioListRecoverableRecordings),
    recoverRecording: (recoverableId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.studioRecoverRecording, recoverableId),
    discardRecoverableRecording: (recoverableId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.studioDiscardRecoverableRecording, recoverableId),
    openQuickLook: (itemId: string) => ipcRenderer.invoke(IPC_CHANNELS.studioOpenQuickLook, itemId),
    onCaptureCreated: (listener: (item: CaptureItemSummary) => void) =>
      subscribeIpc(IPC_CHANNELS.studioCaptureCreated, listener),
    onHistoryChanged: (listener: () => void) =>
      subscribeIpcVoid(IPC_CHANNELS.studioHistoryChanged, listener),
    onOpenItem: (listener: (payload: string | StudioOpenItemPayload) => void) =>
      subscribeIpc(IPC_CHANNELS.studioOpenItem, listener),
    onWindowModeChanged: (listener: (mode: StudioWindowMode) => void) =>
      subscribeIpc(IPC_CHANNELS.studioWindowModeChanged, listener),
  },
  pin: {
    create: (itemId: string, pngBytes?: Uint8Array, bounds?: Rect) =>
      ipcRenderer.invoke(IPC_CHANNELS.pinCreate, itemId, pngBytes, bounds),
    update: (pinId: string, patch: PinUpdatePatch) =>
      ipcRenderer.invoke(IPC_CHANNELS.pinUpdate, pinId, patch),
    copyImage: (pinId: string) => ipcRenderer.invoke(IPC_CHANNELS.pinCopyImage, pinId),
    close: (pinId: string) => ipcRenderer.invoke(IPC_CHANNELS.pinClose, pinId),
    closeCurrent: () => ipcRenderer.invoke(IPC_CHANNELS.pinCloseCurrent),
    closeAll: () => ipcRenderer.invoke(IPC_CHANNELS.pinCloseAll),
    reopenLast: () => ipcRenderer.invoke(IPC_CHANNELS.pinReopenLast),
    pinClipboardImage: () => ipcRenderer.invoke(IPC_CHANNELS.pinClipboardImage),
    startFileDrag: (pinId: string) => {
      ipcRenderer.send(IPC_CHANNELS.pinStartFileDrag, pinId);
    },
    getInitState: () => ipcRenderer.invoke(IPC_CHANNELS.pinGetInitState),
    moveBy: (dx: number, dy: number) => {
      ipcRenderer.send(IPC_CHANNELS.pinMoveBy, { dx, dy });
    },
    startDrag: () => {
      ipcRenderer.send(IPC_CHANNELS.pinDragStart);
    },
    dragMove: () => {
      ipcRenderer.send(IPC_CHANNELS.pinDragMove);
    },
    endDrag: () => {
      ipcRenderer.send(IPC_CHANNELS.pinDragEnd);
    },
    showContextMenu: (pinId: string) => ipcRenderer.invoke(IPC_CHANNELS.pinShowContextMenu, pinId),
    saveItem: (pinId: string) => ipcRenderer.invoke(IPC_CHANNELS.pinSaveItem, pinId),
    toggleAll: () => ipcRenderer.invoke(IPC_CHANNELS.pinToggleAll),
    editInStudio: (itemId: string) => ipcRenderer.invoke(IPC_CHANNELS.pinEditInStudio, itemId),
    onInit: (listener: (state: PinWindowState) => void) =>
      subscribeIpc(IPC_CHANNELS.pinInit, listener),
    onStateChanged: (listener: (state: PinWindowState) => void) =>
      subscribeIpc(IPC_CHANNELS.pinStateChanged, listener),
    onActionFeedback: (listener: (payload: PinActionFeedbackPayload) => void) =>
      subscribeIpc(IPC_CHANNELS.pinActionFeedback, listener),
  },
  preview: {
    getPayload: () => ipcRenderer.invoke(IPC_CHANNELS.previewGetPayload),
    dismiss: () => ipcRenderer.invoke(IPC_CHANNELS.previewDismiss),
    startDrag: (itemId: string) => {
      ipcRenderer.send(IPC_CHANNELS.previewStartDrag, itemId);
    },
    performAction: (itemId: string, action: PreviewChipAction) =>
      ipcRenderer.invoke(IPC_CHANNELS.previewAction, itemId, action),
    onShow: (listener: (payload: PreviewChipPayload) => void) =>
      subscribeIpc(IPC_CHANNELS.previewShow, listener),
  },
  guide: {
    open: (initialPhase?: "intro" | "companion") =>
      ipcRenderer.invoke(IPC_CHANNELS.guideOpen, initialPhase),
    close: () => ipcRenderer.invoke(IPC_CHANNELS.guideClose),
    startFlow: () => ipcRenderer.invoke(IPC_CHANNELS.guideStartFlow),
    reopenSettings: () => ipcRenderer.invoke(IPC_CHANNELS.guideReopenSettings),
    skipToStudio: () => ipcRenderer.invoke(IPC_CHANNELS.guideSkipToStudio),
    completeToCapture: () => ipcRenderer.invoke(IPC_CHANNELS.guideCompleteToCapture),
    getState: () => ipcRenderer.invoke(IPC_CHANNELS.guideGetState),
    onStateChanged: (listener: (state: PermissionGuideState) => void) =>
      subscribeIpc(IPC_CHANNELS.guideStateChanged, listener),
  },
  ocr: {
    recognizeItem: (itemId: string, mode?: "smart" | "code", variant?: "raw" | "rendered") =>
      ipcRenderer.invoke(IPC_CHANNELS.ocrRecognizeItem, itemId, mode, variant),
    recognizeBytes: (pngBytes: Uint8Array, mode?: "smart" | "code") =>
      ipcRenderer.invoke(IPC_CHANNELS.ocrRecognizeBytes, pngBytes, mode),
    openQrUrl: (url: string) => ipcRenderer.invoke(IPC_CHANNELS.ocrOpenQrUrl, url),
  },
  clipboard: {
    writeText: (text: string) => ipcRenderer.invoke(IPC_CHANNELS.clipboardWriteText, text),
  },
  settings: {
    open: (tab?: SettingsTabId) => ipcRenderer.invoke(IPC_CHANNELS.settingsOpen, tab),
    getState: () => ipcRenderer.invoke(IPC_CHANNELS.settingsGetState),
    update: (patch: AppPreferencesPatch) => ipcRenderer.invoke(IPC_CHANNELS.settingsUpdate, patch),
    resetHotkeys: () => ipcRenderer.invoke(IPC_CHANNELS.settingsResetHotkeys),
    chooseSaveDir: () => ipcRenderer.invoke(IPC_CHANNELS.settingsChooseSaveDir),
    openSystemPrivacy: (target: "screen" | "microphone" | "input-monitoring" | "accessibility") =>
      ipcRenderer.invoke(IPC_CHANNELS.settingsOpenSystemPrivacy, target),
    revealPath: (target: "library" | "runtime-log" | "save-dir") =>
      ipcRenderer.invoke(IPC_CHANNELS.settingsRevealPath, target),
    setHotkeyCapturePaused: (paused: boolean) =>
      ipcRenderer.invoke(IPC_CHANNELS.settingsSetHotkeyCapturePaused, paused),
    testPostExportHook: () => ipcRenderer.invoke(IPC_CHANNELS.settingsTestPostExportHook),
    onChanged: (listener: (snapshot: SettingsStateSnapshot) => void) =>
      subscribeIpc(IPC_CHANNELS.settingsChanged, listener),
    onNavigate: (listener: (tab: SettingsTabId) => void) =>
      subscribeIpc(IPC_CHANNELS.settingsNavigate, listener),
  },
  scrollCapture: {
    start: (request: ScrollCaptureStartRequest) =>
      ipcRenderer.invoke(IPC_CHANNELS.scrollCaptureStart, request),
    step: () => ipcRenderer.invoke(IPC_CHANNELS.scrollCaptureStep),
    undo: () => ipcRenderer.invoke(IPC_CHANNELS.scrollCaptureUndo),
    finish: (action: ScrollCaptureCommitAction) =>
      ipcRenderer.invoke(IPC_CHANNELS.scrollCaptureFinish, action),
    cancel: () => ipcRenderer.invoke(IPC_CHANNELS.scrollCaptureCancel),
    getState: () => ipcRenderer.invoke(IPC_CHANNELS.scrollCaptureGetState),
    onStateChanged: (listener: (state: ScrollCaptureStateSnapshot) => void) =>
      subscribeIpc(IPC_CHANNELS.scrollCaptureStateChanged, listener),
    startHudDrag: () => {
      ipcRenderer.send(IPC_CHANNELS.scrollCaptureHudDragStart);
    },
    moveHudDrag: () => {
      ipcRenderer.send(IPC_CHANNELS.scrollCaptureHudDragMove);
    },
    endHudDrag: () => {
      ipcRenderer.send(IPC_CHANNELS.scrollCaptureHudDragEnd);
    },
  },
};

contextBridge.exposeInMainWorld("desktop", desktopApi);
