import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  INITIAL_CAPTURE_SESSION,
  WORKSPACE_NAME,
  transitionCaptureSession,
  type CaptureMode,
  type CaptureSessionState,
  type Rect,
  type SnapDocument,
} from "@snap/core";
import {
  app,
  BrowserWindow,
  ClipboardItem,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  nativeImage,
  nativeTheme,
  screen,
  shell,
  type Display,
  type Tray,
} from "electron";
import {
  DEFAULT_HOTKEYS,
  IPC_CHANNELS,
  type CaptureCommitRequest,
  type CaptureCommitResult,
  type CaptureItemSummary,
  type OverlayPreparePayload,
  type WindowSnapTarget,
} from "../shared/ipc";
import {
  createCaptureBackend,
  probeScreenRecordingRegistration,
  resolveMacAppBundlePath,
} from "./capture/backend";
import { createAppDragIcon } from "./icons";
import { MacOsNativeBridge } from "./macos-native";
import { OverlayPool } from "./overlay-pool";
import {
  consumeOnboardingPending,
  markOnboardingPending,
  PermissionGuideManager,
} from "./permission-guide";
import { PinManager } from "./pin-manager";
import { PreviewChipManager } from "./preview-chip";
import { installMediaProtocol, registerMediaSchemePrivileges, SessionFrameStore } from "./protocol";
import { CaptureLibraryStore } from "./storage";
import { createAppTray } from "./tray";

registerMediaSchemePrivileges();

const sessionFrameStore = new SessionFrameStore();
const libraryStore = new CaptureLibraryStore();
const captureBackend = createCaptureBackend();
const overlayPool = new OverlayPool();
const pinManager = new PinManager();
const previewChipManager = new PreviewChipManager();
const nativeBridge = new MacOsNativeBridge();
const permissionGuideManager = new PermissionGuideManager({
  getPermissions: () => captureBackend.getPermissions(nativeBridge.isOcrAvailable()),
  nativeBridge,
  onHideStudio: () => {
    if (studioWindow && !studioWindow.isDestroyed() && studioWindow.isVisible()) {
      studioWindow.hide();
    }
  },
  onShowStudio: () => {
    showStudioWindow();
  },
  onGranted: () => {
    notifyStudioHistoryChanged();
  },
  onStartCapture: () => {
    void startCapture("area", "default");
  },
});

let studioWindow: BrowserWindow | null = null;
let appTray: Tray | null = null;
let cachedAppDragIcon: Electron.NativeImage | null = null;
let isQuitting = false;

function getAppDragIcon(): Electron.NativeImage {
  if (!cachedAppDragIcon || cachedAppDragIcon.isEmpty()) {
    cachedAppDragIcon = createAppDragIcon();
  }
  return cachedAppDragIcon;
}
let sessionState: CaptureSessionState = INITIAL_CAPTURE_SESSION;
let restoreStudioAfterCapture = false;
let captureEscapeRegistered = false;

function registerCaptureEscapeShortcut(): void {
  if (captureEscapeRegistered) return;
  try {
    captureEscapeRegistered = globalShortcut.register("Escape", () => {
      cancelActiveCapture(true);
    });
  } catch {
    captureEscapeRegistered = false;
  }
}

function unregisterCaptureEscapeShortcut(): void {
  if (!captureEscapeRegistered) return;
  captureEscapeRegistered = false;
  try {
    globalShortcut.unregister("Escape");
  } catch {
    // Ignore unregister errors during shutdown
  }
}

async function writePngToClipboard(pngBuffer: Buffer): Promise<void> {
  const item = new ClipboardItem({
    "image/png": new Blob([new Uint8Array(pngBuffer)], { type: "image/png" }),
  });
  await clipboard.write([item]);
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatDefaultFileName(): string {
  const now = new Date();
  const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
  return `snap-${stamp}.png`;
}

function hasAnyVisibleAppWindow(): boolean {
  return BrowserWindow.getAllWindows().some((win) => !win.isDestroyed() && win.isVisible());
}

function mapWindowsToDisplay(
  windows: readonly WindowSnapTarget[],
  display: Display,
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
    });
  }

  return mapped;
}

function notifyStudioCaptureCreated(item: CaptureItemSummary): void {
  if (studioWindow && !studioWindow.isDestroyed()) {
    studioWindow.webContents.send(IPC_CHANNELS.studioCaptureCreated, item);
  }
}

function notifyStudioHistoryChanged(): void {
  if (studioWindow && !studioWindow.isDestroyed()) {
    studioWindow.webContents.send(IPC_CHANNELS.studioHistoryChanged);
  }
}

function getOrCreateStudioWindow(): BrowserWindow {
  if (studioWindow && !studioWindow.isDestroyed()) {
    return studioWindow;
  }

  const win = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 780,
    minHeight: 540,
    title: WORKSPACE_NAME,
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#000000" : "#fafafa",
    show: false,
    webPreferences: {
      preload: fileURLToPath(new URL("../preload/index.cjs", import.meta.url)),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.once("ready-to-show", () => {
    win.show();
    if (process.platform === "darwin") {
      app.focus({ steal: true });
    }
    win.focus();
  });

  win.on("close", (event) => {
    win.setAlwaysOnTop(false);
    if (!isQuitting && process.platform === "darwin") {
      event.preventDefault();
      win.hide();
    }
  });

  win.on("closed", () => {
    studioWindow = null;
  });

  const rendererUrl = process.env.ELECTRON_RENDERER_URL;
  const fallbackFile = fileURLToPath(new URL("../renderer/index.html", import.meta.url));
  if (!app.isPackaged && rendererUrl) {
    void win.loadURL(rendererUrl).catch(() => {
      if (!win.isDestroyed()) {
        void win.loadFile(fallbackFile);
      }
    });
  } else {
    void win.loadFile(fallbackFile);
  }

  studioWindow = win;
  return win;
}

function showStudioWindow(): BrowserWindow {
  const win = getOrCreateStudioWindow();
  if (win.isMinimized()) {
    win.restore();
  }
  win.show();
  if (process.platform === "darwin") {
    app.focus({ steal: true });
  }
  win.focus();
  return win;
}

function openItemInStudio(itemId: string): void {
  const win = showStudioWindow();
  if (win.webContents.isLoading()) {
    win.webContents.once("did-finish-load", () => {
      if (!win.isDestroyed()) {
        win.webContents.send(IPC_CHANNELS.studioOpenItem, itemId);
      }
    });
  } else {
    win.webContents.send(IPC_CHANNELS.studioOpenItem, itemId);
  }
}

async function savePngWithDialog(
  pngBuffer: Buffer,
  suggestedName?: string,
): Promise<{ savedPath: string | null; cancelled: boolean }> {
  const targetWindow =
    studioWindow && !studioWindow.isDestroyed() && studioWindow.isVisible()
      ? studioWindow
      : undefined;
  const options: Electron.SaveDialogOptions = {
    title: "保存截屏为 PNG",
    defaultPath: suggestedName || formatDefaultFileName(),
    filters: [{ name: "PNG Image", extensions: ["png"] }],
  };
  const result = targetWindow
    ? await dialog.showSaveDialog(targetWindow, options)
    : await dialog.showSaveDialog(options);

  if (result.canceled || !result.filePath) {
    return { savedPath: null, cancelled: true };
  }

  await writeFile(result.filePath, pngBuffer);
  return { savedPath: result.filePath, cancelled: false };
}

async function runBackgroundOcr(itemId: string, pngBuffer: Buffer): Promise<void> {
  try {
    const result = await nativeBridge.recognizeImageBuffer(pngBuffer, "smart");
    if (result.ok && result.fullText.trim()) {
      await libraryStore.updateOcrText(itemId, result.fullText);
      notifyStudioHistoryChanged();
    }
  } catch {
    // Non-critical background indexing; ignore transient OCR errors
  }
}

async function createPinForItem(
  itemId: string,
  pngBytes?: Uint8Array,
  bounds?: Rect,
): Promise<{ ok: boolean; pinId?: string }> {
  let item = libraryStore.getItem(itemId);
  if (!item) return { ok: false };

  if (pngBytes && pngBytes.byteLength > 0) {
    const existingDoc = await libraryStore.getDocument(itemId);
    if (existingDoc) {
      const saved = await libraryStore.saveDocument(
        itemId,
        existingDoc.document,
        Buffer.from(pngBytes),
      );
      if (saved) {
        item = saved;
        notifyStudioHistoryChanged();
      }
    }
  }

  const state = pinManager.createPin({
    itemId: item.id,
    imageUrl: item.imageUrl,
    width: item.width,
    height: item.height,
    scaleFactor: item.scaleFactor,
    bounds,
  });
  return { ok: true, pinId: state.pinId };
}

function cancelActiveCapture(restoreFocusToPreviousApp: boolean): void {
  unregisterCaptureEscapeShortcut();
  const prevSessionId = sessionState.sessionId;
  overlayPool.hideAll();
  if (prevSessionId) {
    sessionFrameStore.clearSession(prevSessionId);
  }
  sessionState = transitionCaptureSession(sessionState, { type: "CANCEL" });

  if (restoreStudioAfterCapture) {
    restoreStudioAfterCapture = false;
    showStudioWindow();
  } else if (restoreFocusToPreviousApp && process.platform === "darwin") {
    if (!hasAnyVisibleAppWindow()) {
      app.hide();
    }
  }
}

async function startCapture(
  mode: CaptureMode = "area",
  initialAction: "default" | "ocr" = "default",
): Promise<{ ok: boolean; needsPermission?: boolean; error?: string }> {
  if (sessionState.phase === "preparing" || sessionState.phase === "selecting") {
    cancelActiveCapture(false);
  }

  previewChipManager.dismiss();

  const perms = captureBackend.getPermissions(nativeBridge.isOcrAvailable());
  if (process.platform === "darwin" && perms.screen !== "granted") {
    permissionGuideManager.open("intro");
    return {
      ok: false,
      needsPermission: true,
      error: "需要 macOS「屏幕录制」权限才能捕获其他窗口画面",
    };
  }

  const sessionId = randomUUID();
  sessionState = transitionCaptureSession(sessionState, {
    type: "START",
    sessionId,
    mode,
  });

  if (mode !== "fullscreen") {
    registerCaptureEscapeShortcut();
  }

  // Hide transient snap windows briefly so the user can capture content behind them
  let hidOwnWindow = false;
  restoreStudioAfterCapture = false;
  if (permissionGuideManager.isOpen()) {
    permissionGuideManager.close();
    hidOwnWindow = true;
  }
  if (
    studioWindow &&
    !studioWindow.isDestroyed() &&
    studioWindow.isVisible() &&
    studioWindow.isFocused()
  ) {
    restoreStudioAfterCapture = true;
    studioWindow.hide();
    hidOwnWindow = true;
  }
  if (hidOwnWindow) {
    await new Promise((resolve) => setTimeout(resolve, 90));
  }

  try {
    const [frames, allWindows] = await Promise.all([
      captureBackend.captureAllDisplays(),
      mode === "fullscreen"
        ? Promise.resolve<readonly WindowSnapTarget[]>([])
        : nativeBridge.listWindows(process.pid),
    ]);

    if (sessionState.sessionId !== sessionId || sessionState.phase !== "preparing") {
      unregisterCaptureEscapeShortcut();
      return { ok: false, error: "已取消" };
    }

    if (frames.length === 0) {
      throw new Error("未检测到可捕获的显示器画面");
    }

    const cursorPoint = screen.getCursorScreenPoint();
    const focusedDisplay = screen.getDisplayNearestPoint(cursorPoint);

    if (mode === "fullscreen") {
      const targetFrame = frames.find((f) => f.display.id === focusedDisplay.id) ?? frames[0];
      if (!targetFrame) {
        throw new Error("未找到当前显示器帧");
      }
      const img = nativeImage.createFromBuffer(targetFrame.buffer);
      const pngBuffer = targetFrame.mimeType === "image/png" ? targetFrame.buffer : img.toPNG();
      await writePngToClipboard(pngBuffer);
      const item = await libraryStore.createItem({
        pngBuffer,
        width: targetFrame.display.bounds.width,
        height: targetFrame.display.bounds.height,
        scaleFactor: targetFrame.display.scaleFactor,
        savedPath: null,
      });

      sessionState = transitionCaptureSession(sessionState, { type: "COMPLETE" });
      notifyStudioCaptureCreated(item);
      previewChipManager.show({ item, badgeText: "全屏已复制" });
      void runBackgroundOcr(item.id, pngBuffer);

      if (restoreStudioAfterCapture) {
        restoreStudioAfterCapture = false;
        showStudioWindow();
      }
      return { ok: true };
    }

    const payloads: OverlayPreparePayload[] = frames.map((frame) => {
      const imageUrl = sessionFrameStore.registerSessionFrame(
        sessionId,
        frame.display.id,
        frame.buffer,
        frame.mimeType,
      );
      return {
        sessionId,
        displayId: frame.display.id,
        width: frame.display.bounds.width,
        height: frame.display.bounds.height,
        scaleFactor: frame.display.scaleFactor,
        physicalWidth: frame.physicalWidth,
        physicalHeight: frame.physicalHeight,
        imageUrl,
        windows: mapWindowsToDisplay(allWindows, frame.display),
        initialCursor: {
          x: Math.round(cursorPoint.x - frame.display.bounds.x),
          y: Math.round(cursorPoint.y - frame.display.bounds.y),
        },
        safeTopInset: Math.max(0, Math.round(frame.display.workArea.y - frame.display.bounds.y)),
        isFocusedDisplay: frame.display.id === focusedDisplay.id,
        initialAction,
      };
    });

    sessionState = transitionCaptureSession(sessionState, {
      type: "FRAMES_READY",
      displayId: focusedDisplay.id,
    });

    await overlayPool.prepareAndShow(payloads, focusedDisplay.id);
    return { ok: true };
  } catch (error) {
    unregisterCaptureEscapeShortcut();
    const message = error instanceof Error ? error.message : "捕获屏幕失败";
    sessionFrameStore.clearSession(sessionId);
    overlayPool.hideAll();
    sessionState = transitionCaptureSession(sessionState, { type: "FAIL", message });
    if (restoreStudioAfterCapture) {
      restoreStudioAfterCapture = false;
      showStudioWindow();
    }
    return { ok: false, error: message };
  }
}

async function handleCommitCapture(request: CaptureCommitRequest): Promise<CaptureCommitResult> {
  unregisterCaptureEscapeShortcut();
  sessionState = transitionCaptureSession(sessionState, { type: "BEGIN_EXPORT" });
  overlayPool.hideAll();
  sessionFrameStore.clearSession(request.sessionId);

  try {
    const pngBuffer = Buffer.from(request.pngBytes);
    let savedPath: string | null = null;
    let cancelled = false;
    let ocrText: string | undefined;

    let item = await libraryStore.createItem({
      pngBuffer,
      width: request.rect.width,
      height: request.rect.height,
      scaleFactor: request.scaleFactor,
      savedPath: null,
      appName: request.appName,
      windowTitle: request.windowTitle,
    });

    if (request.action === "copy") {
      await writePngToClipboard(pngBuffer);
      previewChipManager.show({ item, badgeText: "已复制" });
      void runBackgroundOcr(item.id, pngBuffer);
    } else if (request.action === "save") {
      const saveResult = await savePngWithDialog(pngBuffer);
      savedPath = saveResult.savedPath;
      cancelled = saveResult.cancelled;
      if (!cancelled && savedPath) {
        item = (await libraryStore.updateSavedPath(item.id, savedPath)) ?? item;
        previewChipManager.show({ item, badgeText: "已保存" });
      }
      void runBackgroundOcr(item.id, pngBuffer);
    } else if (request.action === "pin") {
      const targetDisplay = screen.getAllDisplays().find((d) => d.id === request.displayId);
      const pinBounds: Rect | undefined = targetDisplay
        ? {
            x: targetDisplay.bounds.x + request.rect.x,
            y: targetDisplay.bounds.y + request.rect.y,
            width: request.rect.width,
            height: request.rect.height,
          }
        : undefined;
      pinManager.createPin({
        itemId: item.id,
        imageUrl: item.imageUrl,
        width: item.width,
        height: item.height,
        scaleFactor: item.scaleFactor,
        bounds: pinBounds,
      });
      void runBackgroundOcr(item.id, pngBuffer);
    } else if (request.action === "ocr") {
      const ocrResult = await nativeBridge.recognizeImageBuffer(pngBuffer, "smart");
      if (ocrResult.ok && ocrResult.fullText.trim()) {
        ocrText = ocrResult.fullText;
        await clipboard.writeText(ocrResult.fullText);
        item = (await libraryStore.updateOcrText(item.id, ocrResult.fullText)) ?? item;
        previewChipManager.show({ item, badgeText: "OCR 已复制" });
      } else {
        await writePngToClipboard(pngBuffer);
        previewChipManager.show({ item, badgeText: "未识到文字 · 已复制" });
      }
    } else if (request.action === "studio") {
      void runBackgroundOcr(item.id, pngBuffer);
    }

    notifyStudioCaptureCreated(item);

    sessionState = transitionCaptureSession(sessionState, {
      type: request.action === "studio" ? "OPEN_STUDIO" : "COMPLETE",
    });

    if (request.action === "studio") {
      restoreStudioAfterCapture = false;
      openItemInStudio(item.id);
    } else if (restoreStudioAfterCapture) {
      restoreStudioAfterCapture = false;
      if (request.action !== "pin") {
        showStudioWindow();
      }
    } else if (
      process.platform === "darwin" &&
      request.action !== "pin" &&
      !hasAnyVisibleAppWindow()
    ) {
      app.hide();
    }

    return { ok: true, action: request.action, item, savedPath, ocrText, cancelled };
  } catch (error) {
    const message = error instanceof Error ? error.message : "导出失败";
    sessionState = transitionCaptureSession(sessionState, { type: "FAIL", message });
    return { ok: false, action: request.action, error: message };
  }
}

function registerIpcHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.ping, () => `pong from ${WORKSPACE_NAME} main process`);

  ipcMain.handle(
    IPC_CHANNELS.captureStart,
    (_event, mode: CaptureMode = "area", initialAction: "default" | "ocr" = "default") =>
      startCapture(mode, initialAction),
  );

  ipcMain.handle(IPC_CHANNELS.captureCancel, () => {
    cancelActiveCapture(true);
  });

  ipcMain.handle(IPC_CHANNELS.captureGetPermissions, () =>
    captureBackend.getPermissions(nativeBridge.isOcrAvailable()),
  );

  ipcMain.handle(IPC_CHANNELS.captureOpenPermissionSettings, async () => {
    if (process.platform === "darwin") {
      await shell.openExternal(
        "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
      );
    }
  });

  ipcMain.handle(IPC_CHANNELS.captureRequestPermission, async () => {
    if (process.platform === "darwin") {
      const before = captureBackend.getPermissions(nativeBridge.isOcrAvailable());
      if (before.screen === "not-determined") {
        await probeScreenRecordingRegistration();
      }
      await shell.openExternal(
        "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
      );
    }
    return captureBackend.getPermissions(nativeBridge.isOcrAvailable());
  });

  ipcMain.handle(IPC_CHANNELS.captureSetGuidePinned, (_event, pinned: boolean) => {
    if (studioWindow && !studioWindow.isDestroyed()) {
      studioWindow.setAlwaysOnTop(Boolean(pinned), "floating");
    }
  });

  ipcMain.on(IPC_CHANNELS.captureStartAppDrag, (event) => {
    const bundlePath = resolveMacAppBundlePath();
    if (!bundlePath) return;
    event.sender.startDrag({
      file: bundlePath,
      icon: getAppDragIcon(),
    });
  });

  ipcMain.handle(IPC_CHANNELS.captureRevealAppInFinder, () => {
    const bundlePath = resolveMacAppBundlePath();
    if (bundlePath) {
      shell.showItemInFolder(bundlePath);
    }
  });

  ipcMain.handle(IPC_CHANNELS.captureRelaunch, async () => {
    await markOnboardingPending();
    const rawArgs = process.argv.slice(1).filter((arg) => arg !== "--resume-capture");
    const resolvedArgs = app.isPackaged
      ? rawArgs
      : rawArgs.map((arg, index) => (index === 0 && arg === "." ? app.getAppPath() : arg));
    app.relaunch({ args: [...resolvedArgs, "--resume-capture"] });
    isQuitting = true;
    app.exit(0);
  });

  ipcMain.handle(IPC_CHANNELS.guideOpen, (_event, initialPhase?: "intro" | "companion") => {
    permissionGuideManager.open(initialPhase);
  });

  ipcMain.handle(IPC_CHANNELS.guideClose, () => {
    permissionGuideManager.close();
  });

  ipcMain.handle(IPC_CHANNELS.guideStartFlow, () => permissionGuideManager.startFlow());

  ipcMain.handle(IPC_CHANNELS.guideReopenSettings, () => permissionGuideManager.reopenSettings());

  ipcMain.handle(IPC_CHANNELS.guideSkipToStudio, () => permissionGuideManager.skipToStudio());

  ipcMain.handle(IPC_CHANNELS.guideCompleteToCapture, () =>
    permissionGuideManager.completeToCapture(),
  );

  ipcMain.handle(IPC_CHANNELS.guideGetState, () => permissionGuideManager.getState());

  ipcMain.handle(IPC_CHANNELS.captureCommit, (_event, request: CaptureCommitRequest) =>
    handleCommitCapture(request),
  );

  ipcMain.on(
    IPC_CHANNELS.overlayFrameReady,
    (_event, payload: { sessionId: string; displayId: number }) => {
      overlayPool.notifyFrameReady(payload.sessionId, payload.displayId);
    },
  );

  ipcMain.handle(IPC_CHANNELS.studioListRecent, (_event, query?: string) =>
    libraryStore.listItems(query),
  );

  ipcMain.handle(IPC_CHANNELS.studioGetDocument, (_event, itemId: string) =>
    libraryStore.getDocument(itemId),
  );

  ipcMain.handle(
    IPC_CHANNELS.studioSaveDocument,
    async (_event, itemId: string, document: SnapDocument, renderedPngBytes: Uint8Array) => {
      const updated = await libraryStore.saveDocument(
        itemId,
        document,
        Buffer.from(renderedPngBytes),
      );
      if (!updated) return { ok: false };
      notifyStudioHistoryChanged();
      return { ok: true, item: updated };
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.studioBurnInRedactions,
    async (_event, itemId: string, document: SnapDocument, burnedPngBytes: Uint8Array) => {
      const updated = await libraryStore.burnInRedactions(
        itemId,
        document,
        Buffer.from(burnedPngBytes),
      );
      if (!updated) return { ok: false };
      notifyStudioHistoryChanged();
      return { ok: true, item: updated };
    },
  );

  ipcMain.handle(IPC_CHANNELS.studioToggleStar, async (_event, itemId: string) => {
    const updated = await libraryStore.toggleStar(itemId);
    if (!updated) return { ok: false };
    notifyStudioHistoryChanged();
    return { ok: true, starred: updated.starred };
  });

  ipcMain.handle(IPC_CHANNELS.studioDeleteItem, async (_event, itemId: string) => {
    const ok = await libraryStore.deleteItem(itemId);
    if (ok) {
      notifyStudioHistoryChanged();
    }
    return { ok };
  });

  ipcMain.handle(IPC_CHANNELS.studioCopyItem, async (_event, itemId: string) => {
    const buffer = await libraryStore.readImageBuffer(itemId, "rendered");
    if (!buffer) return { ok: false };
    await writePngToClipboard(buffer);
    return { ok: true };
  });

  ipcMain.handle(IPC_CHANNELS.studioCopyBytes, async (_event, pngBytes: Uint8Array) => {
    await writePngToClipboard(Buffer.from(pngBytes));
    return { ok: true };
  });

  ipcMain.handle(
    IPC_CHANNELS.studioCopyPath,
    async (_event, itemId: string, format: "path" | "markdown", pngBytes?: Uint8Array) => {
      const item = libraryStore.getItem(itemId);
      const renderedPath = libraryStore.getImageFilePath(itemId, "rendered");
      if (!item || !renderedPath) return { ok: false };

      if (pngBytes && pngBytes.byteLength > 0) {
        await writeFile(renderedPath, Buffer.from(pngBytes));
      }

      const targetPath = item.savedPath ?? renderedPath;
      const text = format === "markdown" ? `![snap](${targetPath})` : targetPath;
      await clipboard.writeText(text);
      return { ok: true, text };
    },
  );

  ipcMain.handle(IPC_CHANNELS.studioSaveItem, async (_event, itemId: string) => {
    const buffer = await libraryStore.readImageBuffer(itemId, "rendered");
    if (!buffer) return { ok: false };
    const result = await savePngWithDialog(buffer);
    if (!result.cancelled && result.savedPath) {
      await libraryStore.updateSavedPath(itemId, result.savedPath);
      notifyStudioHistoryChanged();
    }
    return { ok: true, savedPath: result.savedPath, cancelled: result.cancelled };
  });

  ipcMain.handle(
    IPC_CHANNELS.studioSaveBytes,
    async (_event, pngBytes: Uint8Array, suggestedName?: string) => {
      const result = await savePngWithDialog(Buffer.from(pngBytes), suggestedName);
      return { ok: true, savedPath: result.savedPath, cancelled: result.cancelled };
    },
  );

  ipcMain.handle(IPC_CHANNELS.studioRevealPath, (_event, filePath: string) => {
    if (filePath) {
      shell.showItemInFolder(filePath);
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.pinCreate,
    (_event, itemId: string, pngBytes?: Uint8Array, bounds?: Rect) =>
      createPinForItem(itemId, pngBytes, bounds),
  );

  ipcMain.handle(
    IPC_CHANNELS.pinUpdate,
    (_event, pinId: string, patch: { opacity?: number; zoom?: number; clickThrough?: boolean }) => {
      const updated = pinManager.updatePin(pinId, patch);
      return { ok: updated !== null };
    },
  );

  ipcMain.handle(IPC_CHANNELS.pinClose, (_event, pinId: string) => {
    pinManager.closePin(pinId);
  });

  ipcMain.handle(IPC_CHANNELS.pinToggleAll, () => {
    pinManager.toggleAllVisibility();
  });

  ipcMain.handle(IPC_CHANNELS.pinEditInStudio, (_event, itemId: string) => {
    openItemInStudio(itemId);
  });

  ipcMain.handle(IPC_CHANNELS.previewDismiss, () => {
    previewChipManager.dismiss();
  });

  ipcMain.on(IPC_CHANNELS.previewStartDrag, (_event, itemId: string) => {
    const filePath = libraryStore.getImageFilePath(itemId, "rendered");
    if (!filePath) return;
    void libraryStore.readImageBuffer(itemId, "rendered").then((buffer) => {
      if (buffer) {
        previewChipManager.startNativeDrag(filePath, buffer);
      }
    });
  });

  ipcMain.handle(
    IPC_CHANNELS.previewAction,
    async (_event, itemId: string, action: "pin" | "studio" | "copy" | "ocr" | "delete") => {
      previewChipManager.dismiss();
      if (action === "studio") {
        openItemInStudio(itemId);
        return;
      }
      if (action === "pin") {
        await createPinForItem(itemId);
        return;
      }
      if (action === "copy") {
        const buffer = await libraryStore.readImageBuffer(itemId, "rendered");
        if (buffer) {
          await writePngToClipboard(buffer);
        }
        return;
      }
      if (action === "ocr") {
        const buffer =
          (await libraryStore.readImageBuffer(itemId, "raw")) ??
          (await libraryStore.readImageBuffer(itemId, "rendered"));
        if (!buffer) return;
        const result = await nativeBridge.recognizeImageBuffer(buffer, "smart");
        if (result.ok && result.fullText.trim()) {
          await clipboard.writeText(result.fullText);
          await libraryStore.updateOcrText(itemId, result.fullText);
          notifyStudioHistoryChanged();
        }
        return;
      }
      if (action === "delete") {
        const removed = await libraryStore.deleteItem(itemId);
        if (removed) {
          notifyStudioHistoryChanged();
        }
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.ocrRecognizeItem,
    async (_event, itemId: string, mode: "smart" | "code" = "smart") => {
      const buffer =
        (await libraryStore.readImageBuffer(itemId, "raw")) ??
        (await libraryStore.readImageBuffer(itemId, "rendered"));
      if (!buffer) {
        return {
          ok: false,
          engine: "unavailable" as const,
          fullText: "",
          lines: [],
          error: "找不到待识别的图像资源",
        };
      }
      const result = await nativeBridge.recognizeImageBuffer(buffer, mode);
      if (result.ok && result.fullText.trim()) {
        await libraryStore.updateOcrText(itemId, result.fullText);
        notifyStudioHistoryChanged();
      }
      return result;
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.ocrRecognizeBytes,
    (_event, pngBytes: Uint8Array, mode: "smart" | "code" = "smart") =>
      nativeBridge.recognizeImageBuffer(Buffer.from(pngBytes), mode),
  );

  ipcMain.handle(IPC_CHANNELS.clipboardWriteText, async (_event, text: string) => {
    await clipboard.writeText(text);
  });
}

function registerShortcuts(): void {
  globalShortcut.register(DEFAULT_HOTKEYS.area, () => {
    void startCapture("area", "default");
  });
  globalShortcut.register(DEFAULT_HOTKEYS.fullscreen, () => {
    void startCapture("fullscreen", "default");
  });
  globalShortcut.register(DEFAULT_HOTKEYS.ocr, () => {
    void startCapture("area", "ocr");
  });
  globalShortcut.register(DEFAULT_HOTKEYS.togglePins, () => {
    pinManager.toggleAllVisibility();
  });
  globalShortcut.register(DEFAULT_HOTKEYS.togglePinClickThrough, () => {
    pinManager.toggleActiveClickThrough();
  });
  globalShortcut.register(DEFAULT_HOTKEYS.openLibrary, () => {
    showStudioWindow();
  });
}

registerIpcHandlers();

void app.whenReady().then(async () => {
  await libraryStore.init();
  installMediaProtocol(sessionFrameStore, libraryStore);
  overlayPool.init();

  const hadPendingOnboarding = await consumeOnboardingPending();
  const initialPerms = captureBackend.getPermissions(nativeBridge.isOcrAvailable());
  const needsMacPermission = process.platform === "darwin" && initialPerms.screen !== "granted";

  if (needsMacPermission) {
    // Open the sleek standalone onboarding companion instead of a huge empty Studio backdrop
    permissionGuideManager.open(hadPendingOnboarding ? "companion" : "intro");
  } else if (hadPendingOnboarding || process.argv.includes("--resume-capture")) {
    // User just finished granting macOS Screen Recording and relaunched snap:
    // show the crisp "权限已就绪" confirmation card instead of hijacking the screen.
    permissionGuideManager.open("intro");
  } else {
    getOrCreateStudioWindow();
  }

  // Warm macOS Swift native helper in background so first window-snap & Vision OCR are instant
  void nativeBridge.ensureReady().then((ready) => {
    if (ready) {
      notifyStudioHistoryChanged();
    }
  });

  appTray = createAppTray({
    onCapture: (mode, initialAction) => void startCapture(mode, initialAction),
    onTogglePins: () => {
      pinManager.toggleAllVisibility();
    },
    onTogglePinClickThrough: () => {
      pinManager.toggleActiveClickThrough();
    },
    onOpenStudio: () => {
      showStudioWindow();
    },
    onQuit: () => {
      isQuitting = true;
      app.quit();
    },
  });
  registerShortcuts();

  app.on("activate", () => {
    if (permissionGuideManager.isOpen()) {
      permissionGuideManager.focus();
      return;
    }
    showStudioWindow();
  });
});

app.on("before-quit", () => {
  isQuitting = true;
  captureEscapeRegistered = false;
  globalShortcut.unregisterAll();
  overlayPool.destroyAll();
  permissionGuideManager.destroy();
  pinManager.destroyAll();
  previewChipManager.destroy();
  sessionFrameStore.clearAllSessions();
  appTray?.destroy();
  appTray = null;
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
