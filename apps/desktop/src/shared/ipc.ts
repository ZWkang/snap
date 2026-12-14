import type { CaptureMode, Rect, SnapDocument } from "@snap/core";

export const IPC_CHANNELS = {
  ping: "app:ping",
  captureStart: "capture:start",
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
  overlayFrameReady: "overlay:frame-ready",
  studioListRecent: "studio:list-recent",
  studioGetDocument: "studio:get-document",
  studioSaveDocument: "studio:save-document",
  studioBurnInRedactions: "studio:burn-in-redactions",
  studioToggleStar: "studio:toggle-star",
  studioDeleteItem: "studio:delete-item",
  studioCopyItem: "studio:copy-item",
  studioCopyBytes: "studio:copy-bytes",
  studioCopyPath: "studio:copy-path",
  studioSaveItem: "studio:save-item",
  studioSaveBytes: "studio:save-bytes",
  studioRevealPath: "studio:reveal-path",
  studioOpenItem: "studio:open-item",
  studioCaptureCreated: "studio:capture-created",
  studioHistoryChanged: "studio:history-changed",
  pinCreate: "pin:create",
  pinUpdate: "pin:update",
  pinClose: "pin:close",
  pinToggleAll: "pin:toggle-all",
  pinEditInStudio: "pin:edit-in-studio",
  pinInit: "pin:init",
  pinStateChanged: "pin:state-changed",
  previewShow: "preview:show",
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
  clipboardWriteText: "clipboard:write-text",
} as const;

export const DEFAULT_HOTKEYS = {
  area: "Control+Shift+A",
  fullscreen: "Control+Shift+F",
  ocr: "Control+Shift+O",
  togglePins: "Control+Shift+H",
  togglePinClickThrough: "Control+Shift+T",
  openLibrary: "Control+Shift+L",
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

export interface WindowSnapTarget {
  readonly windowId: number;
  readonly appName: string;
  readonly title: string;
  readonly bounds: Rect;
}

export interface OverlayPreparePayload {
  readonly sessionId: string;
  readonly displayId: number;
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
  readonly initialAction?: "default" | "ocr";
}

export type CaptureCommitAction = "copy" | "save" | "studio" | "pin" | "ocr";

export interface CaptureCommitRequest {
  readonly sessionId: string;
  readonly displayId: number;
  readonly rect: Rect;
  readonly scaleFactor: number;
  readonly action: CaptureCommitAction;
  readonly pngBytes: Uint8Array;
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

export interface OcrResult {
  readonly ok: boolean;
  readonly engine: "macos-vision" | "unavailable";
  readonly fullText: string;
  readonly lines: readonly OcrTextLine[];
  readonly error?: string;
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
}

export interface PreviewChipPayload {
  readonly item: CaptureItemSummary;
  readonly badgeText: string;
}

export type PermissionGuidePhase = "intro" | "companion" | "granted";
export type PermissionGuideDockSide = "center" | "right" | "left";

export interface PermissionGuideState {
  readonly phase: PermissionGuidePhase;
  readonly dockSide: PermissionGuideDockSide;
  readonly permissions: CapturePermissions;
}

export interface DesktopApi {
  readonly versions: AppVersions;
  readonly hotkeys: typeof DEFAULT_HOTKEYS;
  ping(): Promise<string>;
  capture: {
    start(
      mode?: CaptureMode,
      initialAction?: "default" | "ocr",
    ): Promise<{ ok: boolean; needsPermission?: boolean; error?: string }>;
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
    notifyFrameReady(sessionId: string, displayId: number): void;
  };
  studio: {
    listRecent(query?: string): Promise<readonly CaptureItemSummary[]>;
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
    copyItem(itemId: string): Promise<{ ok: boolean }>;
    copyBytes(pngBytes: Uint8Array): Promise<{ ok: boolean }>;
    copyPath(
      itemId: string,
      format: "path" | "markdown",
      pngBytes?: Uint8Array,
    ): Promise<{ ok: boolean; text?: string }>;
    saveItem(
      itemId: string,
    ): Promise<{ ok: boolean; savedPath?: string | null; cancelled?: boolean }>;
    saveBytes(
      pngBytes: Uint8Array,
      suggestedName?: string,
    ): Promise<{ ok: boolean; savedPath?: string | null; cancelled?: boolean }>;
    revealPath(filePath: string): Promise<void>;
    onCaptureCreated(listener: (item: CaptureItemSummary) => void): () => void;
    onHistoryChanged(listener: () => void): () => void;
    onOpenItem(listener: (itemId: string) => void): () => void;
  };
  pin: {
    create(
      itemId: string,
      pngBytes?: Uint8Array,
      bounds?: Rect,
    ): Promise<{ ok: boolean; pinId?: string }>;
    update(
      pinId: string,
      patch: { opacity?: number; zoom?: number; clickThrough?: boolean },
    ): Promise<{ ok: boolean }>;
    close(pinId: string): Promise<void>;
    toggleAll(): Promise<void>;
    editInStudio(itemId: string): Promise<void>;
    onInit(listener: (state: PinWindowState) => void): () => void;
    onStateChanged(listener: (state: PinWindowState) => void): () => void;
  };
  preview: {
    dismiss(): Promise<void>;
    startDrag(itemId: string): void;
    performAction(
      itemId: string,
      action: "pin" | "studio" | "copy" | "ocr" | "delete",
    ): Promise<void>;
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
    recognizeItem(itemId: string, mode?: "smart" | "code"): Promise<OcrResult>;
    recognizeBytes(pngBytes: Uint8Array, mode?: "smart" | "code"): Promise<OcrResult>;
  };
  clipboard: {
    writeText(text: string): Promise<void>;
  };
}
