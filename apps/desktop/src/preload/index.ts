import type { CaptureMode, Rect, SnapDocument } from "@snap/core";
import { contextBridge, ipcRenderer } from "electron";
import {
  DEFAULT_HOTKEYS,
  IPC_CHANNELS,
  type CaptureCommitRequest,
  type CaptureItemSummary,
  type CapturePermissions,
  type DesktopApi,
  type OverlayPreparePayload,
  type PermissionGuideState,
  type PinWindowState,
  type PreviewChipPayload,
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
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
  },
  hotkeys: DEFAULT_HOTKEYS,
  ping: () => ipcRenderer.invoke(IPC_CHANNELS.ping),
  capture: {
    start: (mode: CaptureMode = "area", initialAction: "default" | "ocr" = "default") =>
      ipcRenderer.invoke(IPC_CHANNELS.captureStart, mode, initialAction),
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
    notifyFrameReady: (sessionId: string, displayId: number) => {
      ipcRenderer.send(IPC_CHANNELS.overlayFrameReady, { sessionId, displayId });
    },
  },
  studio: {
    listRecent: (query?: string) => ipcRenderer.invoke(IPC_CHANNELS.studioListRecent, query),
    getDocument: (itemId: string) => ipcRenderer.invoke(IPC_CHANNELS.studioGetDocument, itemId),
    saveDocument: (itemId: string, document: SnapDocument, renderedPngBytes: Uint8Array) =>
      ipcRenderer.invoke(IPC_CHANNELS.studioSaveDocument, itemId, document, renderedPngBytes),
    burnInRedactions: (itemId: string, document: SnapDocument, burnedPngBytes: Uint8Array) =>
      ipcRenderer.invoke(IPC_CHANNELS.studioBurnInRedactions, itemId, document, burnedPngBytes),
    toggleStar: (itemId: string) => ipcRenderer.invoke(IPC_CHANNELS.studioToggleStar, itemId),
    deleteItem: (itemId: string) => ipcRenderer.invoke(IPC_CHANNELS.studioDeleteItem, itemId),
    copyItem: (itemId: string) => ipcRenderer.invoke(IPC_CHANNELS.studioCopyItem, itemId),
    copyBytes: (pngBytes: Uint8Array) => ipcRenderer.invoke(IPC_CHANNELS.studioCopyBytes, pngBytes),
    copyPath: (itemId: string, format: "path" | "markdown", pngBytes?: Uint8Array) =>
      ipcRenderer.invoke(IPC_CHANNELS.studioCopyPath, itemId, format, pngBytes),
    saveItem: (itemId: string) => ipcRenderer.invoke(IPC_CHANNELS.studioSaveItem, itemId),
    saveBytes: (pngBytes: Uint8Array, suggestedName?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.studioSaveBytes, pngBytes, suggestedName),
    revealPath: (filePath: string) => ipcRenderer.invoke(IPC_CHANNELS.studioRevealPath, filePath),
    onCaptureCreated: (listener: (item: CaptureItemSummary) => void) =>
      subscribeIpc(IPC_CHANNELS.studioCaptureCreated, listener),
    onHistoryChanged: (listener: () => void) =>
      subscribeIpcVoid(IPC_CHANNELS.studioHistoryChanged, listener),
    onOpenItem: (listener: (itemId: string) => void) =>
      subscribeIpc(IPC_CHANNELS.studioOpenItem, listener),
  },
  pin: {
    create: (itemId: string, pngBytes?: Uint8Array, bounds?: Rect) =>
      ipcRenderer.invoke(IPC_CHANNELS.pinCreate, itemId, pngBytes, bounds),
    update: (pinId: string, patch: { opacity?: number; zoom?: number; clickThrough?: boolean }) =>
      ipcRenderer.invoke(IPC_CHANNELS.pinUpdate, pinId, patch),
    close: (pinId: string) => ipcRenderer.invoke(IPC_CHANNELS.pinClose, pinId),
    toggleAll: () => ipcRenderer.invoke(IPC_CHANNELS.pinToggleAll),
    editInStudio: (itemId: string) => ipcRenderer.invoke(IPC_CHANNELS.pinEditInStudio, itemId),
    onInit: (listener: (state: PinWindowState) => void) =>
      subscribeIpc(IPC_CHANNELS.pinInit, listener),
    onStateChanged: (listener: (state: PinWindowState) => void) =>
      subscribeIpc(IPC_CHANNELS.pinStateChanged, listener),
  },
  preview: {
    dismiss: () => ipcRenderer.invoke(IPC_CHANNELS.previewDismiss),
    startDrag: (itemId: string) => {
      ipcRenderer.send(IPC_CHANNELS.previewStartDrag, itemId);
    },
    performAction: (itemId: string, action: "pin" | "studio" | "copy" | "ocr" | "delete") =>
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
    recognizeItem: (itemId: string, mode: "smart" | "code" = "smart") =>
      ipcRenderer.invoke(IPC_CHANNELS.ocrRecognizeItem, itemId, mode),
    recognizeBytes: (pngBytes: Uint8Array, mode: "smart" | "code" = "smart") =>
      ipcRenderer.invoke(IPC_CHANNELS.ocrRecognizeBytes, pngBytes, mode),
  },
  clipboard: {
    writeText: (text: string) => ipcRenderer.invoke(IPC_CHANNELS.clipboardWriteText, text),
  },
};

contextBridge.exposeInMainWorld("desktop", desktopApi);
