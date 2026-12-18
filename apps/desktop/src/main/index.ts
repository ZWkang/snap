import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { basename, join, resolve as resolvePath, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_APP_HOTKEYS,
  formatCaptureFileName,
  INITIAL_CAPTURE_SESSION,
  isVideoAsset,
  normalizeMediaKind,
  parseColorText,
  transitionCaptureSession,
  WORKSPACE_NAME,
  type AppHotkeyId,
  type AppPreferences,
  type AppPreferencesPatch,
  type CaptureMode,
  type CaptureSessionState,
  type ControlCaptureMode,
  type ControlItemSummary,
  type MediaKind,
  type RecordingPreferences,
  type RecordingTarget,
  type Rect,
  type RedactEffectBlock,
  type RgbaFrame,
  type SettingsTabId,
  type SnapDocument,
  type VideoProjectDocument,
} from "@snap/core";
import {
  app,
  BrowserWindow,
  clipboard,
  ClipboardItem,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  screen,
  session,
  shell,
  systemPreferences,
  type Display,
} from "electron";
import {
  IPC_CHANNELS,
  type BeginRecordingRequest,
  type BridgeFromScreenshotRequest,
  type CaptureCommitRequest,
  type CaptureCommitResult,
  type CaptureDelaySeconds,
  type CaptureDelayStateSnapshot,
  type CaptureInitialAction,
  type CaptureItemSummary,
  type ElementHitTestRequest,
  type ElementHitTestResult,
  type ElementSnapCandidate,
  type ExtractVideoFrameOptions,
  type HotkeyRegistrationMap,
  type ImageBytesPayload,
  type LastStillSelection,
  type OverlayHistorySnapshotPayload,
  type OverlayPreparePayload,
  type PinUpdatePatch,
  type PinWindowState,
  type PreviewChipAction,
  type PruneRecordingsOptions,
  type RecordingDiscardConfirmContext,
  type RecordingMeterPayload,
  type RecordingStateSnapshot,
  type RecordingToastPayload,
  type ScreenPermissionState,
  type ScrollCaptureCommitAction,
  type ScrollCaptureStartRequest,
  type ScrollCaptureStateSnapshot,
  type SettingsStateSnapshot,
  type StartRecordingSelectionOptions,
  type StudioMediaDragVariant,
  type StudioOpenItemPayload,
  type StudioWindowMode,
  type StudioWindowState,
  type VideoExportProgressPayload,
  type VideoExportRequest,
  type WindowSnapTarget,
} from "../shared/ipc";
import { stepPinRotation, transformRgbaOrBgraBuffer } from "../shared/pin-transform";
import { normalizeComparablePath } from "../shared/platform";
import {
  createIntegrationsController,
  extractSnapUrlFromArgv,
  type IntegrationsController,
} from "./integrations";
import { FileAppPreferencesStore } from "./app-preferences";
import {
  createCaptureBackend,
  probeScreenRecordingRegistration,
  resolveMacAppBundlePath,
} from "./capture/backend";
import { decodeBmpToBgra } from "./capture/bmp-decode";
import { CaptureDelayController } from "./capture/delay-countdown";
import { CaptureHistoryRing } from "./capture/history-ring";
import { createAppDragIcon } from "./icons";
import {
  buildCollisionCandidateFileName,
  buildImageSaveDialogFilters,
  computeScaledExportDimensions,
  encodeImageForExport,
  ensureImageFileExtension,
  flattenPremultipliedBgraToWhite,
  resolveExportFormatFromPath,
} from "./image-export";
import { canonicalizeSafeExternalQrUrl } from "./platform/ocr-format";
import {
  BackgroundOcrQueue,
  isActiveRecordingPhase,
  selectOcrBackfillCandidates,
} from "./ocr-queue";
import { OverlayPool } from "./overlay-pool";
import {
  consumeOnboardingPending,
  markOnboardingPending,
  PermissionGuideManager,
} from "./permission-guide";
import { PinManager } from "./pin-manager";
import {
  PIN_COLOR_CARD_SIZE,
  computeTextPinInitialSize,
  resolvePinLogicalDimensions,
} from "./pin-bounds";
import { createPlatformNativeBridge } from "./platform/native-bridge";
import { PreviewChipManager } from "./preview-chip";
import { installMediaProtocol, registerMediaSchemePrivileges, SessionFrameStore } from "./protocol";
import { RecordingBorderWindow } from "./recording/border-window";
import { applyRedactionsToBgraBitmap } from "./recording/image-redaction";
import { createRecordingBackend } from "./recording/create-backend";
import { resolveWindowsTargetLogicalRect } from "./recording/windows-ffmpeg-backend";
import { RecordingHudWindow } from "./recording/hud-window";
import {
  RecordingManager,
  type RecordingDisplayInfo,
  type RecordingHost,
} from "./recording/manager";
import { FileRecordingPreferencesStore } from "./recording/preferences";
import { appendRuntimeLog, installRuntimeDiagnostics } from "./runtime-log";
import { clampRectToDisplayBounds } from "./scroll-capture/geometry";
import { ScrollCaptureHudController } from "./scroll-capture/hud-window";
import { bgraToRgba, rgbaToBgra } from "./scroll-capture/pixel-format";
import { ScrollCaptureController } from "./scroll-capture/session-controller";
import { SettingsWindowManager } from "./settings-window";
import { CaptureLibraryStore } from "./storage";
import {
  canDecodeAsDragIconBuffer,
  clampBoundsToWorkArea,
  computeDefaultStandardBounds,
  computeFloatingReviewBounds,
  deferStandardBoundsRestoreState,
  enterReviewBoundsState,
  INITIAL_STUDIO_WINDOW_BOUNDS_STATE,
  isSafeRevealCandidatePath,
  normalizeStudioMediaVariant,
  resolveExistingRegularFile,
  restoreStandardBoundsState,
  type StudioWindowBoundsState,
} from "./studio-window-helpers";
import { createAppTray, type AppTrayController } from "./tray";

registerMediaSchemePrivileges();

const sessionFrameStore = new SessionFrameStore();
const captureHistoryRing = new CaptureHistoryRing();
const libraryStore = new CaptureLibraryStore({
  baseDir: () => join(app.getPath("userData"), "library"),
});
const captureBackend = createCaptureBackend();
const recordingPreferencesStore = new FileRecordingPreferencesStore(() =>
  join(app.getPath("userData"), "recording-preferences.json"),
);
const appPreferencesStore = new FileAppPreferencesStore(() =>
  join(app.getPath("userData"), "app-preferences.json"),
);
const overlayPool = new OverlayPool();
const pinManager = new PinManager();
const previewChipManager = new PreviewChipManager();
const recordingBorderWindow = new RecordingBorderWindow();
const recordingHudWindow = new RecordingHudWindow();
const nativeBridge = createPlatformNativeBridge(process.platform, {
  convertPhysicalRectToDip: (physicalRect) => {
    try {
      const converted = screen.screenToDipRect(null, {
        x: Math.round(physicalRect.x),
        y: Math.round(physicalRect.y),
        width: Math.max(1, Math.round(physicalRect.width)),
        height: Math.max(1, Math.round(physicalRect.height)),
      });
      return {
        x: converted.x,
        y: converted.y,
        width: converted.width,
        height: converted.height,
      };
    } catch {
      return physicalRect;
    }
  },
});
const recordingBackend = createRecordingBackend(process.platform, {
  searchOptions: { isPackaged: app.isPackaged },
  getCursorScreenPoint: () => screen.getCursorScreenPoint(),
  resolveCaptureGeometry: async (target) => {
    if (target.kind === "window") {
      return null;
    }
    const displays = screen.getAllDisplays();
    const display = displays.find((d) => d.id === target.displayId);
    if (!display) {
      return null;
    }
    const logicalRect = resolveWindowsTargetLogicalRect(target, display.bounds);
    if (!logicalRect) {
      return null;
    }
    try {
      const physical = screen.dipToScreenRect(null, {
        x: Math.round(logicalRect.x),
        y: Math.round(logicalRect.y),
        width: Math.max(16, Math.round(logicalRect.width)),
        height: Math.max(16, Math.round(logicalRect.height)),
      });
      return {
        logicalRect,
        physicalRect: {
          x: physical.x,
          y: physical.y,
          width: physical.width,
          height: physical.height,
        },
      };
    } catch {
      const scale = display.scaleFactor > 0 ? display.scaleFactor : 1;
      return {
        logicalRect,
        physicalRect: {
          x: Math.round(logicalRect.x * scale),
          y: Math.round(logicalRect.y * scale),
          width: Math.max(16, Math.round(logicalRect.width * scale)),
          height: Math.max(16, Math.round(logicalRect.height * scale)),
        },
      };
    }
  },
});

let hotkeyCapturePaused = false;

const settingsWindowManager = new SettingsWindowManager({
  onBeforeClose: () => {
    void recordingManager.testMicStop();
    if (hotkeyCapturePaused) {
      hotkeyCapturePaused = false;
      registerShortcuts();
      syncCaptureEscapeShortcut();
      broadcastSettingsChanged();
    }
  },
  onBlur: () => {
    if (hotkeyCapturePaused) {
      hotkeyCapturePaused = false;
      registerShortcuts();
      syncCaptureEscapeShortcut();
      broadcastSettingsChanged();
    }
  },
});

const registeredGlobalShortcutSet = new Set<string>();
let hotkeyRegistrationStatus: HotkeyRegistrationMap = {
  area: true,
  fullscreen: true,
  ocr: true,
  scroll: true,
  repeatLast: true,
  record: true,
  pinClipboard: true,
  togglePins: true,
  togglePinClickThrough: true,
  openLibrary: true,
  pauseResume: true,
  markHighlight: true,
  discard: true,
};

let studioWindow: BrowserWindow | null = null;
let studioWindowBoundsState: StudioWindowBoundsState = INITIAL_STUDIO_WINDOW_BOUNDS_STATE;
let studioWindowReady = false;
let studioShouldShow = false;
let studioRendererHydrated = false;
let pendingStudioOpenItem: StudioOpenItemPayload | null = null;
const trustedExternalSavedPaths = new Set<string>();
let appTray: AppTrayController | null = null;
let cachedAppDragIcon: Electron.NativeImage | null = null;
let isQuitting = false;
let quitFlushInProgress = false;
let quitFlushCompleted = false;
let sessionState: CaptureSessionState = INITIAL_CAPTURE_SESSION;
let restoreStudioAfterCapture = false;
let captureEscapeRegistered = false;
let lastStillSelection: LastStillSelection | null = null;
let scrollStartGeneration = 0;
let repeatCaptureInFlight = false;

function setLastStillSelection(next: LastStillSelection | null): void {
  lastStillSelection = next;
  appTray?.updateLastStillSelectionAvailable(Boolean(next));
  if (studioWindow && !studioWindow.isDestroyed()) {
    studioWindow.webContents.send(IPC_CHANNELS.captureLastSelectionChanged, next);
  }
}

function notifyScrollCaptureFailure(message: string): void {
  appendRuntimeLog("error", `[scroll-capture] ${message}`);
  try {
    if (Notification.isSupported()) {
      new Notification({ title: "snap 滚动长截图", body: message }).show();
    }
  } catch {
    // Ignore notification errors on headless environments
  }
}

function resolveDisplayAndClampedRect(
  displayId: number,
  rect: Rect,
): {
  readonly display: Display;
  readonly localRect: Rect;
  readonly globalRect: Rect;
} | null {
  if (!Number.isFinite(displayId)) {
    return null;
  }
  const display = screen.getAllDisplays().find((d) => d.id === displayId);
  if (!display) {
    return null;
  }
  const clamped = clampRectToDisplayBounds(display.bounds, rect);
  if (!clamped) {
    return null;
  }
  return { display, ...clamped };
}

function broadcastDelayState(state: CaptureDelayStateSnapshot): void {
  if (studioWindow && !studioWindow.isDestroyed()) {
    studioWindow.webContents.send(IPC_CHANNELS.captureDelayStateChanged, state);
  }
  appTray?.updateDelayCountdown(state.active ? state.remainingSeconds : 0);
}

const captureDelayController = new CaptureDelayController({
  onStateChanged: (state) => {
    broadcastDelayState(state);
  },
  onFireError: (error) => {
    const message = error instanceof Error ? error.message : String(error);
    appendRuntimeLog("error", `[delay-capture] failed to launch delayed capture: ${message}`);
  },
});

const scrollCaptureHud = new ScrollCaptureHudController({
  onHudTerminated: () => {
    cancelActiveScrollCapture();
  },
});

function decodeCapturedBufferToNativeImage(
  buffer: Buffer,
  mimeType: "image/bmp" | "image/png",
): Electron.NativeImage {
  if (mimeType === "image/bmp") {
    const decoded = decodeBmpToBgra(buffer);
    if (decoded) {
      return nativeImage.createFromBitmap(decoded.bgra, {
        width: decoded.width,
        height: decoded.height,
      });
    }
  }
  return nativeImage.createFromBuffer(buffer);
}

const scrollCaptureController = new ScrollCaptureController({
  grabRegionFrame: async (target: ScrollCaptureStartRequest): Promise<RgbaFrame | null> => {
    const resolved = resolveDisplayAndClampedRect(target.displayId, target.rect);
    if (!resolved) {
      return null;
    }
    const captured = await captureBackend.captureRegion(resolved.display, resolved.localRect);
    if (!captured) {
      return null;
    }
    if (captured.mimeType === "image/bmp") {
      const decoded = decodeBmpToBgra(captured.buffer);
      if (!decoded) {
        return null;
      }
      return bgraToRgba(decoded.bgra, decoded.width, decoded.height);
    }
    const image = nativeImage.createFromBuffer(captured.buffer);
    if (image.isEmpty()) {
      return null;
    }
    const size = image.getSize();
    if (size.width <= 0 || size.height <= 0) {
      return null;
    }
    const bitmap = image.toBitmap();
    if (bitmap.byteLength !== size.width * size.height * 4) {
      return null;
    }
    return bgraToRgba(bitmap, size.width, size.height);
  },
  encodePng: (frame: RgbaFrame): Buffer => {
    const bgra = rgbaToBgra(frame);
    return nativeImage.createFromBitmap(bgra, { width: frame.width, height: frame.height }).toPNG();
  },
  encodePreviewDataUrl: (previewFrame: RgbaFrame): string | null => {
    const bgra = rgbaToBgra(previewFrame);
    return nativeImage
      .createFromBitmap(bgra, { width: previewFrame.width, height: previewFrame.height })
      .toDataURL();
  },
  onStateChanged: (snapshot: ScrollCaptureStateSnapshot) => {
    scrollCaptureHud.pushState(snapshot);
    if (snapshot.phase === "idle") {
      scrollCaptureHud.hide();
      syncCaptureEscapeShortcut();
    }
  },
});

function cancelActiveScrollCapture(): void {
  scrollStartGeneration += 1;
  scrollCaptureController.cancel();
  scrollCaptureHud.hide();
  syncCaptureEscapeShortcut();
}

const permissionGuideManager = new PermissionGuideManager({
  getPermissions: () => captureBackend.getPermissions(nativeBridge.isOcrAvailable()),
  nativeBridge,
  onHideStudio: () => {
    studioShouldShow = false;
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

const RENDERER_ROOT_DIR = resolvePath(fileURLToPath(new URL("../renderer/", import.meta.url)));

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isByteArray(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array;
}

function isAllowedRendererNavigation(targetUrl: string): boolean {
  try {
    const parsed = new URL(targetUrl);
    if (parsed.protocol === "file:") {
      const targetPath = normalizeComparablePath(
        resolvePath(fileURLToPath(parsed)),
        process.platform,
      );
      const rootPath = normalizeComparablePath(RENDERER_ROOT_DIR, process.platform);
      return targetPath === rootPath || targetPath.startsWith(`${rootPath}${sep}`);
    }
    const devRendererUrl = process.env.ELECTRON_RENDERER_URL;
    if (!app.isPackaged && devRendererUrl) {
      return parsed.origin === new URL(devRendererUrl).origin;
    }
    return false;
  } catch {
    return false;
  }
}

function toRecordingDisplays(): readonly RecordingDisplayInfo[] {
  const cursor = screen.getCursorScreenPoint();
  const focusedId = screen.getDisplayNearestPoint(cursor).id;
  return screen.getAllDisplays().map((display) => ({
    id: display.id,
    bounds: display.bounds,
    workArea: display.workArea,
    scaleFactor: display.scaleFactor,
    isFocused: display.id === focusedId,
  }));
}

async function requestMacMicrophoneAccess(): Promise<ScreenPermissionState> {
  if (process.platform !== "darwin") {
    return "granted";
  }
  const current = systemPreferences.getMediaAccessStatus("microphone");
  if (current === "granted") {
    return "granted";
  }
  if (current === "not-determined") {
    const granted = await systemPreferences.askForMediaAccess("microphone");
    return granted ? "granted" : "denied";
  }
  if (current === "denied" || current === "restricted") {
    return current;
  }
  return "unknown";
}

async function openFileInQuickLook(filePath: string): Promise<{ ok: boolean; error?: string }> {
  if (process.platform === "darwin") {
    const qlStarted = await new Promise<boolean>((resolve) => {
      try {
        const child = spawn("/usr/bin/qlmanage", ["-p", filePath], {
          detached: true,
          stdio: "ignore",
        });
        child.once("error", () => resolve(false));
        child.once("spawn", () => {
          child.unref();
          resolve(true);
        });
      } catch {
        resolve(false);
      }
    });
    if (qlStarted) {
      return { ok: true };
    }
  }

  const openError = await shell.openPath(filePath);
  if (openError) {
    return { ok: false, error: openError };
  }
  return { ok: true };
}

function broadcastToRecordingConsumers(channel: string, payload: unknown): void {
  overlayPool.broadcastToAll(channel, payload);
  if (studioWindow && !studioWindow.isDestroyed()) {
    studioWindow.webContents.send(channel, payload);
  }
  settingsWindowManager.send(channel, payload);
}

function getMacMicrophonePermission(): ScreenPermissionState {
  if (process.platform !== "darwin") return "granted";
  const status = systemPreferences.getMediaAccessStatus("microphone");
  if (
    status === "granted" ||
    status === "denied" ||
    status === "restricted" ||
    status === "not-determined"
  ) {
    return status;
  }
  return "unknown";
}

function resolveDefaultSaveDirectory(): string {
  try {
    return join(app.getPath("pictures"), WORKSPACE_NAME);
  } catch {
    return join(app.getPath("userData"), "exports");
  }
}

function resolveActiveSaveDirectory(): string {
  return appPreferencesStore.get().saveDirectory ?? resolveDefaultSaveDirectory();
}

function getMacAccessibilityPermission(): ScreenPermissionState {
  if (process.platform !== "darwin") return "granted";
  try {
    return systemPreferences.isTrustedAccessibilityClient(false) ? "granted" : "denied";
  } catch {
    return "unknown";
  }
}

function getSettingsStateSnapshot(): SettingsStateSnapshot {
  const capturePerms = captureBackend.getPermissions(nativeBridge.isOcrAvailable());
  let urlSchemeRegistered = false;
  try {
    urlSchemeRegistered = app.isDefaultProtocolClient("snap");
  } catch {
    urlSchemeRegistered = false;
  }
  return {
    preferences: appPreferencesStore.get(),
    hotkeyStatus: hotkeyRegistrationStatus,
    permissions: {
      screen: capturePerms.screen,
      microphone: getMacMicrophonePermission(),
      accessibility: getMacAccessibilityPermission(),
      nativeOcrAvailable: capturePerms.nativeOcrAvailable,
      isPackaged: capturePerms.isPackaged,
      appName: capturePerms.appName,
      urlSchemeRegistered,
    },
    paths: {
      libraryDir: join(app.getPath("userData"), "library"),
      runtimeLogPath: join(app.getPath("userData"), "runtime.log"),
      defaultSaveDir: resolveDefaultSaveDirectory(),
      controlSocketPath: integrationsController.getControlSocketPath(),
    },
  };
}

function broadcastSettingsChanged(): SettingsStateSnapshot {
  const snapshot = getSettingsStateSnapshot();
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(IPC_CHANNELS.settingsChanged, snapshot);
    }
  }
  return snapshot;
}

function applyThemePreference(theme: AppPreferences["theme"]): void {
  nativeTheme.themeSource = theme;
}

function applyLoginItemPreference(launchAtLogin: boolean): void {
  if (process.platform !== "darwin" && process.platform !== "win32") return;
  try {
    app.setLoginItemSettings({ openAtLogin: launchAtLogin });
  } catch {
    // Unsigned local dev builds may disallow modifying Login Items; fail quietly
  }
}

function maybeShowPreviewChip(payload: Parameters<typeof previewChipManager.show>[0]): void {
  if (!appPreferencesStore.get().showPreviewChip) return;
  previewChipManager.show(payload);
}

function encodePngBufferToJpeg(pngBuffer: Buffer, quality: number): Buffer {
  const image = nativeImage.createFromBuffer(pngBuffer);
  if (image.isEmpty()) {
    throw new Error("无法解码待导出的图像");
  }
  const size = image.getSize();
  const bitmap = image.toBitmap();
  const flattened = flattenPremultipliedBgraToWhite(bitmap);
  if (flattened && size.width > 0 && size.height > 0) {
    return nativeImage.createFromBitmap(flattened, size).toJPEG(quality);
  }
  return image.toJPEG(quality);
}

const MAX_AUTO_SAVE_COLLISION_ATTEMPTS = 100;
const MAX_CLIPBOARD_OVERLAY_EDGE = 2048;
const MAX_CLIPBOARD_OVERLAY_DATA_URL_BYTES = 12 * 1024 * 1024;

function scalePngBufferForExport(pngBuffer: Buffer, scaleFactor: number): Buffer {
  const exportScale = appPreferencesStore.get().exportScale;
  if (exportScale === "original") {
    return pngBuffer;
  }
  const img = nativeImage.createFromBuffer(pngBuffer);
  if (img.isEmpty()) {
    return pngBuffer;
  }
  const size = img.getSize();
  const target = computeScaledExportDimensions(size.width, size.height, scaleFactor, exportScale);
  if (!target) {
    return pngBuffer;
  }
  const resized = img.resize({ width: target.width, height: target.height, quality: "best" });
  const encoded = resized.toPNG();
  return encoded.byteLength > 0 ? encoded : pngBuffer;
}

async function writeUniqueFileBuffer(
  dir: string,
  baseFileName: string,
  buffer: Buffer,
): Promise<string> {
  for (let attempt = 1; attempt <= MAX_AUTO_SAVE_COLLISION_ATTEMPTS; attempt += 1) {
    const candidateName = buildCollisionCandidateFileName(baseFileName, attempt);
    const targetPath = join(dir, candidateName);
    try {
      await writeFile(targetPath, buffer, { flag: "wx" });
      return targetPath;
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? (error as { code?: unknown }).code
          : undefined;
      if (code === "EEXIST") {
        continue;
      }
      throw error;
    }
  }
  const fallbackName = buildCollisionCandidateFileName(baseFileName, Date.now() % 100_000).replace(
    /(\.[^.]+)$/,
    `-${randomUUID().slice(0, 6)}$1`,
  );
  const fallbackPath = join(dir, fallbackName);
  await writeFile(fallbackPath, buffer, { flag: "wx" });
  return fallbackPath;
}

async function autoSavePngIfEnabled(
  pngBuffer: Buffer,
  appName?: string | null,
  scaleFactor = 1,
  itemId?: string,
): Promise<string | null> {
  const prefs = appPreferencesStore.get();
  if (!prefs.autoSaveToFolder) return null;
  try {
    const dir = resolveActiveSaveDirectory();
    await mkdir(dir, { recursive: true });
    const baseFileName = formatDefaultFileName(appName);
    const scaledBuffer = scalePngBufferForExport(pngBuffer, scaleFactor);
    const outputBuffer = encodeImageForExport(
      scaledBuffer,
      prefs.exportFormat,
      prefs.exportQuality,
      encodePngBufferToJpeg,
    );
    const targetPath = await writeUniqueFileBuffer(dir, baseFileName, outputBuffer);
    trustedExternalSavedPaths.add(targetPath);
    if (itemId !== undefined) {
      integrationsController.onExportSaved({
        filePath: targetPath,
        itemId,
        mediaKind: "image",
        format: prefs.exportFormat,
        ...(appName ? { appName } : {}),
      });
    }
    return targetPath;
  } catch {
    return null;
  }
}

const recordingHost: RecordingHost = {
  getDisplays: toRecordingDisplays,
  getCursorScreenPoint: () => screen.getCursorScreenPoint(),
  listWindows: () => nativeBridge.listWindows(process.pid),
  findWindowById: (windowId) => nativeBridge.findWindowById(windowId),
  cancelActiveStillCapture: () => {
    captureDelayController.cancel();
    cancelActiveScrollCapture();
    if (sessionState.phase !== "idle") {
      cancelActiveCapture(false);
    }
  },
  getScreenPermission: () => captureBackend.getPermissions(nativeBridge.isOcrAvailable()).screen,
  openScreenPermissionGuide: () => {
    permissionGuideManager.open("intro");
  },
  requestMicrophoneAccess: requestMacMicrophoneAccess,
  showMotionOverlay: (payloads, focusedDisplayId) =>
    overlayPool.prepareAndShow(payloads, focusedDisplayId),
  hideOverlay: (expectedSessionId?: string) => {
    const ownerSessionId = expectedSessionId ?? recordingManager.getStateSnapshot().sessionId;
    overlayPool.hideMotionOverlay(ownerSessionId);
  },
  bridgeOverlayFromScreenshot: async (
    request: BridgeFromScreenshotRequest,
    prefs: RecordingPreferences,
    lastSelection: RecordingTarget | null,
    downgradedFromWindow?: WindowSnapTarget | null,
  ) => {
    const ok = await overlayPool.bridgeToMotion(
      request,
      prefs,
      lastSelection,
      downgradedFromWindow,
    );
    if (ok && sessionState.sessionId === request.sessionId) {
      unregisterCaptureEscapeShortcut();
    }
    return ok;
  },
  revertOverlayToScreenshot: async () => {
    const ok = await overlayPool.revertToStill();
    if (ok) {
      registerCaptureEscapeShortcut();
    }
    return ok;
  },
  releaseBridgedScreenshotFrames: () => {
    const bridgedSessionId = overlayPool.consumeSavedStillSessionId();
    if (bridgedSessionId) {
      sessionFrameStore.clearSession(bridgedSessionId);
      if (overlayPool.getActiveSessionId() === bridgedSessionId) {
        overlayPool.hideAll();
      }
      if (sessionState.phase !== "idle" && sessionState.sessionId === bridgedSessionId) {
        unregisterCaptureEscapeShortcut();
        sessionState = transitionCaptureSession(sessionState, { type: "CANCEL" });
      }
    }
  },
  showBorderWindow: (globalRect, snapshot) => {
    recordingBorderWindow.showForRegion(globalRect, snapshot);
  },
  hideBorderWindow: () => {
    recordingBorderWindow.hide();
  },
  showHudForArranging: (snapshot, displayWorkArea) => {
    recordingHudWindow.showForArranging(snapshot, displayWorkArea);
  },
  showHudForRecording: (snapshot, targetGlobalRect, displayWorkArea, resetPosition) => {
    recordingHudWindow.showForRecording(snapshot, targetGlobalRect, displayWorkArea, resetPosition);
  },
  updateHudCollapsed: (collapsed, snapshot, targetGlobalRect, displayWorkArea) => {
    recordingHudWindow.updateCollapsed(collapsed, snapshot, targetGlobalRect, displayWorkArea);
  },
  moveHudBy: (dx, dy) => {
    recordingHudWindow.moveBy(dx, dy);
  },
  hideHud: () => {
    recordingHudWindow.hide();
  },
  collectExclusionWindowIds: (excludePins) => {
    pinManager.setCaptureExcluded(excludePins);
    const ids = new Set<number>();
    for (const id of overlayPool.getWindowIds()) {
      ids.add(id);
    }
    const borderId = recordingBorderWindow.getWindowId();
    if (borderId !== null) ids.add(borderId);
    const hudId = recordingHudWindow.getWindowId();
    if (hudId !== null) ids.add(hudId);
    const previewId = previewChipManager.getWindowId();
    if (previewId !== null) ids.add(previewId);
    for (const id of scrollCaptureHud.getExcludedWindowIds()) {
      ids.add(id);
    }
    if (excludePins) {
      for (const id of pinManager.getWindowIds()) {
        ids.add(id);
      }
    }
    return Array.from(ids);
  },
  showPreviewChip: (payload) => {
    maybeShowPreviewChip(payload);
  },
  dismissPreviewChip: () => {
    previewChipManager.dismiss();
  },
  registerShortcut: (accelerator, callback) => {
    try {
      return globalShortcut.register(accelerator, callback);
    } catch {
      return false;
    }
  },
  unregisterShortcut: (accelerator) => {
    try {
      globalShortcut.unregister(accelerator);
    } catch {
      // Ignore unregister errors during teardown
    }
  },
  getRecordHotkey: () => appPreferencesStore.get().hotkeys.record,
  getDynamicHotkeys: () => {
    const hk = appPreferencesStore.get().hotkeys;
    return {
      pauseResume: hk.pauseResume,
      discard: hk.discard,
      markHighlight: hk.markHighlight,
    };
  },
  broadcastState: (snapshot: RecordingStateSnapshot) => {
    backgroundOcrQueue.setRecordingPhase(snapshot.phase);
    if (snapshot.phase === "idle" || snapshot.phase === "failed") {
      pinManager.setCaptureExcluded(false);
      if (sessionState.phase === "idle" && overlayPool.getActiveSessionId() === null) {
        overlayPool.consumeSavedStillSessionId();
        sessionFrameStore.clearAllSessions();
      }
    }
    recordingBorderWindow.pushState(snapshot);
    recordingHudWindow.pushState(snapshot);
    broadcastToRecordingConsumers(IPC_CHANNELS.recordingStateChanged, snapshot);
    appTray?.updateRecordingStatus({
      phase: snapshot.phase,
      elapsedMs: snapshot.elapsedMs,
    });
  },
  broadcastMeter: (meter: RecordingMeterPayload) => {
    recordingHudWindow.pushMeter(meter);
    broadcastToRecordingConsumers(IPC_CHANNELS.recordingMeter, meter);
    const phase = recordingManager.getStateSnapshot().phase;
    if (phase === "recording" || phase === "paused") {
      appTray?.updateRecordingStatus({ phase, elapsedMs: meter.elapsedMs });
    }
  },
  broadcastKeystroke: (payload) => {
    recordingBorderWindow.pushKeystroke(payload);
    broadcastToRecordingConsumers(IPC_CHANNELS.recordingKeystroke, payload);
  },
  broadcastClick: (payload) => {
    recordingBorderWindow.pushClick(payload);
    broadcastToRecordingConsumers(IPC_CHANNELS.recordingClick, payload);
  },
  broadcastToast: (toast: RecordingToastPayload) => {
    recordingHudWindow.pushToast(toast);
    broadcastToRecordingConsumers(IPC_CHANNELS.recordingToast, toast);
  },
  broadcastExportProgress: (event: VideoExportProgressPayload) => {
    previewChipManager.pushExportProgress(event);
    if (studioWindow && !studioWindow.isDestroyed()) {
      studioWindow.webContents.send(IPC_CHANNELS.studioExportProgress, event);
    }
  },
  notifyCaptureCreated: (item) => {
    notifyStudioCaptureCreated(item);
  },
  notifyHistoryChanged: () => {
    notifyStudioHistoryChanged();
  },
  openItemInStudio: (itemId) => {
    openItemInStudio(itemId);
  },
  openRecordingReview: (itemId, preferredDisplayId) => {
    openRecordingReviewInStudio(itemId, preferredDisplayId);
  },
  hideRecordingReview: () => hideStudioForRecording(),
  createPinForImageItem: (itemId) => createPinForItem(itemId),
  writePngToClipboard: (pngBuffer) => writePngToClipboard(pngBuffer),
  applyImageRedactions: async (pngBuffer, redactions) =>
    applyRedactionsToPngBuffer(pngBuffer, redactions),
  showSaveVideoDialog: async (defaultFileName, extension) => {
    const targetWindow =
      studioWindow && !studioWindow.isDestroyed() && studioWindow.isVisible()
        ? studioWindow
        : undefined;
    const options: Electron.SaveDialogOptions = {
      title: extension === "gif" ? "导出 GIF 动图" : "导出 MP4 录屏",
      defaultPath: defaultFileName,
      filters: [
        extension === "gif"
          ? { name: "GIF Image", extensions: ["gif"] }
          : { name: "MP4 Video", extensions: ["mp4"] },
      ],
    };
    const result = targetWindow
      ? await dialog.showSaveDialog(targetWindow, options)
      : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) {
      return null;
    }
    return result.filePath;
  },
  onExportSaved: (event) => {
    integrationsController.onExportSaved(event);
  },
  openQuickLook: openFileInQuickLook,
};

async function toControlItemSummary(item: CaptureItemSummary): Promise<ControlItemSummary> {
  const mediaKind = normalizeMediaKind(item.mediaKind);
  const filePath = isVideoAsset(item)
    ? ((await libraryStore.resolveMediaFilePath(item.id, "exported")) ??
      (await libraryStore.resolveMediaFilePath(item.id, "video")))
    : ((await libraryStore.resolveMediaFilePath(item.id, "rendered")) ??
      (await libraryStore.resolveMediaFilePath(item.id, "raw")));
  return {
    id: item.id,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    mediaKind,
    width: item.width,
    height: item.height,
    scaleFactor: item.scaleFactor,
    byteSize: item.byteSize,
    starred: item.starred,
    savedPath: item.savedPath,
    filePath: filePath ?? item.savedPath ?? null,
    ...(item.appName ? { appName: item.appName } : {}),
    ...(item.windowTitle ? { windowTitle: item.windowTitle } : {}),
    ...(item.ocrText ? { ocrText: item.ocrText } : {}),
    tags: item.tags,
    ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
  };
}

async function dispatchExternalCapture(
  mode?: ControlCaptureMode,
  initialAction?: "default" | "ocr" | "scroll",
): Promise<{ ok: boolean; needsPermission?: boolean; error?: string }> {
  if (mode === "repeat-last") {
    return repeatLastCapture();
  }
  if (mode === "scroll") {
    return startCapture("area", "scroll");
  }
  if (mode === "fullscreen") {
    return startCapture("fullscreen", initialAction ?? "default");
  }
  return startCapture("area", initialAction ?? "default");
}

async function recognizeItemForExternal(options: {
  readonly itemId?: string;
  readonly mode?: "smart" | "code";
}): Promise<{
  ok: boolean;
  itemId?: string;
  text?: string;
  lineCount?: number;
  error?: string;
}> {
  if (!options.itemId) {
    const cap = await startCapture("area", "ocr");
    return { ok: cap.ok, ...(cap.error ? { error: cap.error } : {}) };
  }
  const item = libraryStore.getItem(options.itemId);
  if (!item) {
    return { ok: false, itemId: options.itemId, error: "找不到指定素材" };
  }
  if (isVideoAsset(item)) {
    return { ok: false, itemId: options.itemId, error: "视频资产请先抽帧后再执行 OCR" };
  }
  const buffer =
    (await libraryStore.readImageBuffer(options.itemId, "raw")) ??
    (await libraryStore.readImageBuffer(options.itemId, "rendered"));
  if (!buffer) {
    return { ok: false, itemId: options.itemId, error: "找不到待识别的图像资源" };
  }
  const resolvedMode = options.mode ?? appPreferencesStore.get().defaultOcrMode;
  const result = await nativeBridge.recognizeImageBuffer(buffer, resolvedMode);
  if (result.ok && result.fullText.trim()) {
    backgroundOcrQueue.cancel(options.itemId);
    await libraryStore.updateOcrText(options.itemId, result.fullText);
    notifyStudioHistoryChanged();
  }
  return {
    ok: result.ok,
    itemId: options.itemId,
    text: result.fullText,
    lineCount: result.lines.length,
    ...(result.error ? { error: result.error } : {}),
  };
}

const integrationsController: IntegrationsController = createIntegrationsController({
  userDataDir: () => app.getPath("userData"),
  getPreferences: () => appPreferencesStore.get(),
  controlHandlers: {
    getStatus: (socketPath) => {
      const prefs = appPreferencesStore.get();
      return {
        appName: app.getName(),
        version: app.getVersion(),
        platform: process.platform,
        pid: process.pid,
        libraryDir: join(app.getPath("userData"), "library"),
        socketPath,
        itemCount: libraryStore.listItems().length,
        cliSocketEnabled: prefs.cliSocketEnabled,
        urlSchemeEnabled: prefs.urlSchemeEnabled,
      };
    },
    capture: ({ mode, initialAction }) => dispatchExternalCapture(mode, initialAction),
    ocr: ({ itemId, mode }) => recognizeItemForExternal({ itemId, mode }),
    list: async ({ query, limit, kind }) => {
      const raw = libraryStore.listItems(query);
      const filtered =
        kind && kind !== "all"
          ? raw.filter((entry) => normalizeMediaKind(entry.mediaKind) === (kind as MediaKind))
          : raw;
      const capped = filtered.slice(0, Math.max(1, Math.min(200, limit ?? 50)));
      return Promise.all(capped.map((entry) => toControlItemSummary(entry)));
    },
    get: async (itemId) => {
      const item = libraryStore.getItem(itemId);
      return item ? toControlItemSummary(item) : null;
    },
    open: async (itemId) => {
      const item = libraryStore.getItem(itemId);
      if (!item) {
        return { ok: false, itemId, error: "找不到指定素材" };
      }
      openItemInStudio(item.id);
      return { ok: true, itemId: item.id };
    },
    pin: async (itemId) => {
      const item = libraryStore.getItem(itemId);
      if (!item) {
        return { ok: false, itemId, error: "找不到指定素材" };
      }
      if (isVideoAsset(item)) {
        return { ok: false, itemId, error: "视频素材不支持直接贴图置顶" };
      }
      const res = await createPinForItem(item.id);
      return res.ok
        ? { ok: true, itemId: item.id, ...(res.pinId ? { pinId: res.pinId } : {}) }
        : { ok: false, itemId: item.id, error: "创建贴图失败" };
    },
  },
  urlHandlers: {
    onCapture: async (action) => {
      await dispatchExternalCapture(action.mode, action.initialAction);
    },
    onOcr: async (action) => {
      const res = await recognizeItemForExternal({ itemId: action.itemId, mode: action.mode });
      if (res.ok && action.itemId && res.text?.trim()) {
        clipboard.writeText(res.text);
      }
    },
    onOpen: (action) => {
      if (libraryStore.getItem(action.itemId)) {
        openItemInStudio(action.itemId);
      }
    },
    onPin: async (action) => {
      if (libraryStore.getItem(action.itemId)) {
        await createPinForItem(action.itemId);
      }
    },
    onSettings: (action) => {
      settingsWindowManager.open(action.tab);
    },
  },
  log: appendRuntimeLog,
});

const recordingManager = new RecordingManager({
  backend: recordingBackend,
  libraryStore,
  preferencesStore: recordingPreferencesStore,
  host: recordingHost,
});

const backgroundOcrQueue = new BackgroundOcrQueue({
  recognize: (pngBuffer) =>
    nativeBridge.recognizeImageBuffer(pngBuffer, appPreferencesStore.get().defaultOcrMode),
  readPngBytes: async (itemId) =>
    (await libraryStore.readImageBuffer(itemId, "raw")) ??
    (await libraryStore.readImageBuffer(itemId, "rendered")),
  onIndexed: async (itemId, fullText) => {
    const updated = await libraryStore.updateOcrText(itemId, fullText);
    if (updated) {
      notifyStudioHistoryChanged();
    }
  },
  isPaused: () => isActiveRecordingPhase(recordingManager.getStateSnapshot().phase),
  logger: {
    warn: (message) => appendRuntimeLog("warn", message),
    error: (message) => appendRuntimeLog("error", message),
  },
});

function getAppDragIcon(): Electron.NativeImage {
  if (!cachedAppDragIcon || cachedAppDragIcon.isEmpty()) {
    cachedAppDragIcon = createAppDragIcon();
  }
  return cachedAppDragIcon;
}

function registerCaptureEscapeShortcut(): void {
  if (captureEscapeRegistered) return;
  try {
    captureEscapeRegistered = globalShortcut.register("Escape", () => {
      if (scrollCaptureController.isActive()) {
        cancelActiveScrollCapture();
        return;
      }
      const recPhase = recordingManager.getStateSnapshot().phase;
      if (recPhase === "selecting" || recPhase === "arranging" || recPhase === "countdown") {
        return;
      }
      if (sessionState.phase !== "preparing" && sessionState.phase !== "selecting") {
        unregisterCaptureEscapeShortcut();
        return;
      }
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

function syncCaptureEscapeShortcut(): void {
  const recPhase = recordingManager.getStateSnapshot().phase;
  const recordingOwnsEscape =
    recPhase === "selecting" || recPhase === "arranging" || recPhase === "countdown";
  const shouldBeRegistered =
    !hotkeyCapturePaused &&
    !recordingOwnsEscape &&
    (scrollCaptureController.isActive() ||
      sessionState.phase === "preparing" ||
      sessionState.phase === "selecting");
  if (shouldBeRegistered) {
    registerCaptureEscapeShortcut();
  } else {
    unregisterCaptureEscapeShortcut();
  }
}

async function writePngToClipboard(pngBuffer: Buffer): Promise<void> {
  const item = new ClipboardItem({
    "image/png": new Blob([new Uint8Array(pngBuffer)], { type: "image/png" }),
  });
  await clipboard.write([item]);
}

function applyRedactionsToPngBuffer(
  pngBuffer: Buffer,
  redactions: readonly RedactEffectBlock[],
): Buffer {
  if (redactions.length === 0) return pngBuffer;
  const img = nativeImage.createFromBuffer(pngBuffer);
  const { width, height } = img.getSize();
  if (width <= 0 || height <= 0) {
    throw new Error("无法解码待脱敏的视频帧图像");
  }
  const bitmap = Buffer.from(img.toBitmap());
  applyRedactionsToBgraBitmap(bitmap, width, height, redactions);
  return nativeImage.createFromBitmap(bitmap, { width, height }).toPNG();
}
function formatDefaultFileName(appName?: string | null): string {
  const prefs = appPreferencesStore.get();
  return formatCaptureFileName(prefs.fileNameTemplate, new Date(), {
    appName,
    format: prefs.exportFormat,
  });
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
      ...(target.ownerPid !== undefined ? { ownerPid: target.ownerPid } : {}),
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

function notifyStudioCaptureCreated(item: CaptureItemSummary): void {
  if (studioWindow && !studioWindow.isDestroyed()) {
    studioWindow.webContents.send(IPC_CHANNELS.studioCaptureCreated, item);
  }
  settingsWindowManager.send(IPC_CHANNELS.studioHistoryChanged, undefined);
}

function notifyStudioHistoryChanged(): void {
  if (studioWindow && !studioWindow.isDestroyed()) {
    studioWindow.webContents.send(IPC_CHANNELS.studioHistoryChanged);
  }
  settingsWindowManager.send(IPC_CHANNELS.studioHistoryChanged, undefined);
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
    autoHideMenuBar: process.platform !== "darwin",
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#000000" : "#fafafa",
    show: false,
    webPreferences: {
      preload: fileURLToPath(new URL("../preload/index.cjs", import.meta.url)),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  if (process.platform !== "darwin") {
    win.setMenuBarVisibility(false);
  }

  studioWindowReady = false;
  studioRendererHydrated = false;

  win.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) {
      studioRendererHydrated = false;
    }
  });

  win.once("ready-to-show", () => {
    if (win.isDestroyed()) return;
    studioWindowReady = true;
    if (!studioShouldShow) return;
    if (win.isMinimized()) {
      win.restore();
    }
    win.show();
    if (process.platform === "darwin") {
      app.focus({ steal: true });
    }
    win.focus();
  });

  win.on("close", (event) => {
    studioShouldShow = false;
    studioWindowBoundsState = deferStandardBoundsRestoreState(studioWindowBoundsState);
    win.setAlwaysOnTop(false);
    if (process.platform === "darwin") {
      win.setVisibleOnAllWorkspaces(false);
    }
    if (!isQuitting) {
      event.preventDefault();
      notifyStudioWindowMode(win, "standard");
      void hideStudioWindowSafely(win);
    }
  });

  win.on("closed", () => {
    studioWindow = null;
    studioWindowReady = false;
    studioShouldShow = false;
    studioRendererHydrated = false;
    pendingStudioOpenItem = null;
    studioWindowBoundsState = INITIAL_STUDIO_WINDOW_BOUNDS_STATE;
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

function buildSafeDragIcon(iconBuffer: Buffer | null): Electron.NativeImage {
  let baseIcon = canDecodeAsDragIconBuffer(iconBuffer)
    ? nativeImage.createFromBuffer(Buffer.from(iconBuffer))
    : nativeImage.createEmpty();
  if (baseIcon.isEmpty()) {
    baseIcon = getAppDragIcon();
  }
  return baseIcon.isEmpty() ? baseIcon : baseIcon.resize({ width: 96 });
}

function resolveDisplayForReview(preferredDisplayId?: number): Display {
  if (preferredDisplayId !== undefined) {
    const matched = screen.getAllDisplays().find((display) => display.id === preferredDisplayId);
    if (matched) {
      return matched;
    }
  }
  return screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
}

function restoreStandardStudioBounds(
  win: BrowserWindow,
  savedBounds: Electron.Rectangle | null,
): void {
  if (savedBounds) {
    const matchedDisplay = screen.getDisplayMatching(savedBounds);
    const visibleBounds = clampBoundsToWorkArea(savedBounds, matchedDisplay.workArea);
    win.setBounds(visibleBounds, false);
    return;
  }
  const workArea = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  win.setBounds(computeDefaultStandardBounds(workArea), false);
}

function notifyStudioWindowMode(win: BrowserWindow, mode: StudioWindowMode): void {
  if (win.isDestroyed()) return;
  if (studioRendererHydrated && !win.webContents.isLoading()) {
    win.webContents.send(IPC_CHANNELS.studioWindowModeChanged, mode);
  }
}

function exitReviewModeToStandard(win: BrowserWindow, restoreBounds: boolean): void {
  const { nextState, shouldRestoreBounds, savedStandardBounds } =
    restoreStandardBoundsState(studioWindowBoundsState);
  studioWindowBoundsState = restoreBounds
    ? nextState
    : deferStandardBoundsRestoreState(studioWindowBoundsState);
  win.setAlwaysOnTop(false);
  if (process.platform === "darwin") {
    win.setVisibleOnAllWorkspaces(false);
  }
  if (shouldRestoreBounds && restoreBounds) {
    restoreStandardStudioBounds(win, savedStandardBounds);
  }
  notifyStudioWindowMode(win, "standard");
}

function showStudioWindow(): BrowserWindow {
  const win = getOrCreateStudioWindow();
  studioShouldShow = true;
  if (
    studioWindowBoundsState.mode === "review" ||
    studioWindowBoundsState.pendingStandardBoundsRestore
  ) {
    exitReviewModeToStandard(win, true);
  }
  if (studioWindowReady) {
    if (win.isMinimized()) {
      win.restore();
    }
    win.show();
    if (process.platform === "darwin") {
      app.focus({ steal: true });
    }
    win.focus();
  }
  return win;
}

function sendStudioOpenItem(win: BrowserWindow, payload: StudioOpenItemPayload): void {
  if (studioRendererHydrated && !win.webContents.isLoading()) {
    pendingStudioOpenItem = null;
    win.webContents.send(IPC_CHANNELS.studioOpenItem, payload);
  } else {
    pendingStudioOpenItem = payload;
  }
}

function openItemInStudio(itemId: string): void {
  const win = showStudioWindow();
  sendStudioOpenItem(win, { itemId, mode: "standard" });
}

function openRecordingReviewInStudio(itemId: string, preferredDisplayId?: number): void {
  const win = getOrCreateStudioWindow();
  const canCaptureStandard = !win.isMinimized() && !win.isFullScreen();
  studioWindowBoundsState = enterReviewBoundsState(
    studioWindowBoundsState,
    canCaptureStandard ? win.getBounds() : null,
    canCaptureStandard,
  );
  studioShouldShow = true;

  if (win.isMinimized()) {
    win.restore();
  }

  const targetDisplay = resolveDisplayForReview(preferredDisplayId);
  const reviewBounds = computeFloatingReviewBounds(targetDisplay.workArea);
  const applyReviewLayout = (): void => {
    if (win.isDestroyed() || studioWindowBoundsState.mode !== "review") return;
    if (process.platform === "darwin") {
      win.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
      win.setAlwaysOnTop(true, "floating", 1);
    } else {
      win.setAlwaysOnTop(true);
    }
    win.setBounds(reviewBounds, false);
  };

  if (win.isFullScreen()) {
    win.once("leave-full-screen", () => {
      applyReviewLayout();
    });
    win.setFullScreen(false);
  } else {
    applyReviewLayout();
  }

  if (studioWindowReady) {
    win.show();
    if (process.platform === "darwin") {
      app.focus({ steal: true });
    }
    win.focus();
  }

  notifyStudioWindowMode(win, "review");
  sendStudioOpenItem(win, { itemId, mode: "review", collapseSidebar: true });
}

async function hideStudioWindowSafely(win: BrowserWindow): Promise<boolean> {
  if (win.isDestroyed()) return false;
  let waitedForFullscreenExit = false;
  if (process.platform === "darwin" && win.isFullScreen()) {
    waitedForFullscreenExit = true;
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, 900);
      win.once("leave-full-screen", done);
      win.setFullScreen(false);
    });
  }
  if (!win.isDestroyed() && win.isVisible()) {
    win.hide();
  }
  return waitedForFullscreenExit;
}

async function hideStudioForRecording(): Promise<void> {
  studioShouldShow = false;
  if (!studioWindow || studioWindow.isDestroyed()) return;
  const wasReview = studioWindowBoundsState.mode === "review";
  if (wasReview) {
    studioWindowBoundsState = deferStandardBoundsRestoreState(studioWindowBoundsState);
    studioWindow.setAlwaysOnTop(false);
    if (process.platform === "darwin") {
      studioWindow.setVisibleOnAllWorkspaces(false);
    }
    notifyStudioWindowMode(studioWindow, "standard");
  }
  const waitedFullscreen = await hideStudioWindowSafely(studioWindow);
  if (waitedFullscreen) {
    await new Promise((resolve) => setTimeout(resolve, 90));
  }
}

function dismissStudioReview(): void {
  studioShouldShow = false;
  if (!studioWindow || studioWindow.isDestroyed()) return;
  studioWindowBoundsState = deferStandardBoundsRestoreState(studioWindowBoundsState);
  studioWindow.setAlwaysOnTop(false);
  if (process.platform === "darwin") {
    studioWindow.setVisibleOnAllWorkspaces(false);
  }
  notifyStudioWindowMode(studioWindow, "standard");
  studioWindow.hide();
  if (process.platform === "darwin" && !hasAnyVisibleAppWindow()) {
    app.hide();
  }
}

function expandStudioToStandard(): void {
  if (!studioWindow || studioWindow.isDestroyed()) return;
  studioShouldShow = true;
  exitReviewModeToStandard(studioWindow, true);
  if (studioWindowReady) {
    studioWindow.show();
    studioWindow.focus();
  }
}

async function resolveVideoItemMediaPath(
  itemId: string,
  _item: CaptureItemSummary,
  variant: StudioMediaDragVariant | undefined,
): Promise<string | null> {
  return recordingManager.resolveVerifiedVideoMediaPath(itemId, variant);
}

function collectAllowedRevealPaths(): readonly string[] {
  const allowed = new Set<string>(trustedExternalSavedPaths);
  for (const item of libraryStore.listItems()) {
    if (item.savedPath) {
      allowed.add(item.savedPath);
    }
  }
  for (const exportPath of recordingManager.getTrackedExportPaths()) {
    allowed.add(exportPath);
  }
  return Array.from(allowed);
}

async function savePngWithDialog(
  pngBuffer: Buffer,
  suggestedName?: string,
  appName?: string | null,
  parentWindow?: BrowserWindow | null,
  itemId?: string,
): Promise<{
  savedPath: string | null;
  cancelled: boolean;
  format?: "png" | "jpeg";
}> {
  const prefs = appPreferencesStore.get();
  const targetWindow =
    parentWindow === null
      ? undefined
      : parentWindow && !parentWindow.isDestroyed() && parentWindow.isVisible()
        ? parentWindow
        : studioWindow && !studioWindow.isDestroyed() && studioWindow.isVisible()
          ? studioWindow
          : undefined;
  const safeName = typeof suggestedName === "string" ? basename(suggestedName.trim()) : "";
  const resolvedDefaultName =
    safeName && safeName !== "." && safeName !== ".."
      ? ensureImageFileExtension(safeName, prefs.exportFormat)
      : formatDefaultFileName(appName);
  const activeDir = resolveActiveSaveDirectory();
  await mkdir(activeDir, { recursive: true }).catch(() => undefined);
  const options: Electron.SaveDialogOptions = {
    title: prefs.exportFormat === "jpeg" ? "保存截屏为 JPEG / PNG" : "保存截屏为 PNG / JPEG",
    defaultPath: join(activeDir, resolvedDefaultName),
    filters: buildImageSaveDialogFilters(prefs.exportFormat),
  };
  const result = targetWindow
    ? await dialog.showSaveDialog(targetWindow, options)
    : await dialog.showSaveDialog(options);

  if (result.canceled || !result.filePath) {
    return { savedPath: null, cancelled: true };
  }

  const chosenFormat = resolveExportFormatFromPath(result.filePath, prefs.exportFormat);
  const outputBuffer = encodeImageForExport(
    pngBuffer,
    chosenFormat,
    prefs.exportQuality,
    encodePngBufferToJpeg,
  );
  await writeFile(result.filePath, outputBuffer);
  trustedExternalSavedPaths.add(result.filePath);
  integrationsController.onExportSaved({
    filePath: result.filePath,
    itemId: itemId ?? "",
    mediaKind: "image",
    format: chosenFormat,
    ...(appName ? { appName } : {}),
  });
  return { savedPath: result.filePath, cancelled: false, format: chosenFormat };
}

function enqueueBackgroundOcr(itemId: string): void {
  backgroundOcrQueue.enqueue(itemId);
}

async function createPinForItem(
  itemId: string,
  pngBytes?: Uint8Array,
  bounds?: Rect,
): Promise<{ ok: boolean; pinId?: string; deduplicated?: boolean }> {
  let item = libraryStore.getItem(itemId);
  if (!item) return { ok: false };

  // Videos and GIFs cannot be pinned directly as floating static pin windows
  if (isVideoAsset(item)) {
    return { ok: false };
  }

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

  const pinDims = resolvePinLogicalDimensions({
    fallbackWidth: item.width,
    fallbackHeight: item.height,
    scaleFactor: item.scaleFactor,
    pngBytes,
  });

  const { state, deduplicated } = pinManager.createPin({
    itemId: item.id,
    imageUrl: item.imageUrl,
    width: pinDims.width,
    height: pinDims.height,
    scaleFactor: item.scaleFactor,
    bounds,
    initialOpacity: appPreferencesStore.get().defaultPinOpacity,
  });
  recordingManager.refreshExclusions();
  return { ok: true, pinId: state.pinId, deduplicated };
}

function cancelActiveCapture(restoreFocusToPreviousApp: boolean): void {
  unregisterCaptureEscapeShortcut();
  const prevSessionId = sessionState.sessionId;
  const savedStillId = overlayPool.consumeSavedStillSessionId();
  overlayPool.hideAll();
  if (prevSessionId) {
    sessionFrameStore.clearSession(prevSessionId);
  }
  if (savedStillId && savedStillId !== prevSessionId) {
    sessionFrameStore.clearSession(savedStillId);
  }
  sessionFrameStore.clearAllSessions();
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
  initialAction: CaptureInitialAction = "default",
): Promise<{ ok: boolean; needsPermission?: boolean; error?: string }> {
  if (recordingManager.isBlockingScreenshotHotkeys()) {
    recordingManager.notifyScreenshotBlockedDuringRecording();
    return { ok: false, error: "录屏进行中，已暂停截屏快捷键" };
  }

  captureDelayController.cancel();
  cancelActiveScrollCapture();

  if (repeatCaptureInFlight) {
    return { ok: false, error: "正在执行重复截屏，请稍候" };
  }

  const recPhase = recordingManager.getStateSnapshot().phase;
  if (recPhase === "selecting" || recPhase === "arranging") {
    await recordingManager.cancelSelection();
  }

  if (sessionState.phase === "exporting") {
    return { ok: false, error: "正在处理上一次截屏，请稍候" };
  }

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
    (studioWindow.isFocused() || studioWindowBoundsState.mode === "review")
  ) {
    if (studioWindowBoundsState.mode === "review") {
      studioWindowBoundsState = deferStandardBoundsRestoreState(studioWindowBoundsState);
      studioWindow.setAlwaysOnTop(false);
      if (process.platform === "darwin") {
        studioWindow.setVisibleOnAllWorkspaces(false);
      }
      notifyStudioWindowMode(studioWindow, "standard");
      restoreStudioAfterCapture = false;
    } else {
      restoreStudioAfterCapture = true;
    }
    studioShouldShow = false;
    await hideStudioWindowSafely(studioWindow);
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
      if (sessionState.sessionId === null) {
        unregisterCaptureEscapeShortcut();
      }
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
      const pngBuffer =
        targetFrame.mimeType === "image/png"
          ? targetFrame.buffer
          : decodeCapturedBufferToNativeImage(targetFrame.buffer, targetFrame.mimeType).toPNG();
      if (pngBuffer.byteLength === 0) {
        throw new Error("未能解码当前显示器画面");
      }
      const prefs = appPreferencesStore.get();
      if (prefs.autoCopyOnCapture) {
        await writePngToClipboard(
          scalePngBufferForExport(pngBuffer, targetFrame.display.scaleFactor),
        );
      }
      const autoSavedPath = await autoSavePngIfEnabled(
        pngBuffer,
        undefined,
        targetFrame.display.scaleFactor,
      );
      const item = await libraryStore.createItem({
        pngBuffer,
        width: targetFrame.display.bounds.width,
        height: targetFrame.display.bounds.height,
        scaleFactor: targetFrame.display.scaleFactor,
        savedPath: autoSavedPath,
        defaultFramePreset: prefs.defaultFramePreset,
      });
      if (autoSavedPath) {
        integrationsController.onExportSaved({
          filePath: autoSavedPath,
          itemId: item.id,
          mediaKind: "image",
          format: prefs.exportFormat,
        });
      }

      sessionState = transitionCaptureSession(sessionState, { type: "COMPLETE" });
      notifyStudioCaptureCreated(item);
      const fullscreenBadge =
        autoSavedPath && prefs.autoCopyOnCapture
          ? "已复制并保存"
          : autoSavedPath
            ? "全屏已保存"
            : prefs.autoCopyOnCapture
              ? "全屏已复制"
              : "已存入历史库";
      maybeShowPreviewChip({
        item,
        badgeText: fullscreenBadge,
        mediaKind: "image",
      });
      enqueueBackgroundOcr(item.id);

      if (restoreStudioAfterCapture) {
        restoreStudioAfterCapture = false;
        showStudioWindow();
      }
      return { ok: true };
    }

    sessionFrameStore.clearAllSessions();
    captureHistoryRing.pushSession(
      sessionId,
      frames.map((frame) => ({
        displayId: frame.display.id,
        buffer: frame.buffer,
        mimeType: frame.mimeType,
        width: frame.display.bounds.width,
        height: frame.display.bounds.height,
        scaleFactor: frame.display.scaleFactor,
        physicalWidth: frame.physicalWidth,
        physicalHeight: frame.physicalHeight,
      })),
    );
    const overlayPrefs = appPreferencesStore.get();
    const accessibilityGranted = getMacAccessibilityPermission() === "granted";
    const payloads: OverlayPreparePayload[] = frames.map((frame) => {
      const imageUrl = sessionFrameStore.registerSessionFrame(
        sessionId,
        frame.display.id,
        frame.buffer,
        frame.mimeType,
      );
      const historyCount = captureHistoryRing.countOlderForDisplay(sessionId, frame.display.id);
      return {
        sessionId,
        displayId: frame.display.id,
        displayOrigin: {
          x: frame.display.bounds.x,
          y: frame.display.bounds.y,
        },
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
        intent: "still",
        windowSnapClickBehavior: overlayPrefs.windowSnapClickBehavior,
        lastStillSelection,
        elementSnapEnabled: overlayPrefs.elementSnapEnabled,
        accessibilityGranted,
        historyCount,
      };
    });

    sessionState = transitionCaptureSession(sessionState, {
      type: "FRAMES_READY",
      displayId: focusedDisplay.id,
    });

    await overlayPool.prepareAndShow(payloads, focusedDisplay.id);
    if (sessionState.sessionId !== sessionId || sessionState.phase !== "selecting") {
      if (overlayPool.getActiveSessionId() === sessionId) {
        overlayPool.hideAll();
      } else if (overlayPool.getSavedStillSessionId() === sessionId) {
        overlayPool.consumeSavedStillSessionId();
      }
      sessionFrameStore.clearSession(sessionId);
      return { ok: false, error: "已取消" };
    }
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : "捕获屏幕失败";
    sessionFrameStore.clearSession(sessionId);
    if (sessionState.sessionId === sessionId) {
      unregisterCaptureEscapeShortcut();
      overlayPool.hideAll();
      sessionFrameStore.clearAllSessions();
      sessionState = transitionCaptureSession(sessionState, { type: "FAIL", message });
      if (restoreStudioAfterCapture) {
        restoreStudioAfterCapture = false;
        showStudioWindow();
      }
    } else if (overlayPool.getSavedStillSessionId() === sessionId) {
      overlayPool.consumeSavedStillSessionId();
    }
    return { ok: false, error: message };
  }
}

async function handleCommitCapture(request: CaptureCommitRequest): Promise<CaptureCommitResult> {
  if (sessionState.sessionId !== request.sessionId || sessionState.phase !== "selecting") {
    return { ok: false, action: request.action, error: "当前截屏会话已失效或已提交" };
  }
  unregisterCaptureEscapeShortcut();
  sessionState = transitionCaptureSession(sessionState, { type: "BEGIN_EXPORT" });
  overlayPool.consumeSavedStillSessionId();
  overlayPool.hideAll();
  sessionFrameStore.clearAllSessions();

  if (
    Number.isFinite(request.displayId) &&
    Number.isFinite(request.rect.x) &&
    Number.isFinite(request.rect.y) &&
    Number.isFinite(request.rect.width) &&
    Number.isFinite(request.rect.height) &&
    request.rect.width > 0 &&
    request.rect.height > 0
  ) {
    setLastStillSelection({
      displayId: request.displayId,
      rect: {
        x: Math.round(request.rect.x),
        y: Math.round(request.rect.y),
        width: Math.max(1, Math.round(request.rect.width)),
        height: Math.max(1, Math.round(request.rect.height)),
      },
      scaleFactor:
        Number.isFinite(request.scaleFactor) && request.scaleFactor > 0 ? request.scaleFactor : 1,
      ...(typeof request.appName === "string" && request.appName
        ? { appName: request.appName }
        : {}),
      ...(typeof request.windowTitle === "string" && request.windowTitle
        ? { windowTitle: request.windowTitle }
        : {}),
    });
    captureHistoryRing.recordCommittedSelection(request.sessionId, request.displayId, request.rect);
  }

  try {
    const rawPngBuffer = Buffer.from(request.pngBytes);
    const hasInlineAnnotations = Boolean(
      request.initialAnnotations &&
      request.initialAnnotations.nodeOrder.length > 0 &&
      request.renderedPngBytes &&
      request.renderedPngBytes.byteLength > 0,
    );
    const pngBuffer = hasInlineAnnotations ? Buffer.from(request.renderedPngBytes!) : rawPngBuffer;
    let savedPath: string | null = null;
    let cancelled = false;
    let ocrText: string | undefined;
    let ocrError: string | undefined;

    let item = await libraryStore.createItem({
      pngBuffer: rawPngBuffer,
      width: request.rect.width,
      height: request.rect.height,
      scaleFactor: request.scaleFactor,
      savedPath: null,
      appName: request.appName,
      windowTitle: request.windowTitle,
      defaultFramePreset: appPreferencesStore.get().defaultFramePreset,
    });

    if (hasInlineAnnotations && request.initialAnnotations) {
      const loadedDoc = await libraryStore.getDocument(item.id);
      if (loadedDoc) {
        const annotatedDoc: SnapDocument = {
          ...loadedDoc.document,
          nodes: { ...request.initialAnnotations.nodes },
          nodeOrder: [...request.initialAnnotations.nodeOrder],
        };
        const savedAnnotated = await libraryStore.saveDocument(item.id, annotatedDoc, pngBuffer);
        if (savedAnnotated) {
          item = savedAnnotated;
        }
      }
    }

    if (request.action === "copy") {
      const prefs = appPreferencesStore.get();
      if (prefs.autoCopyOnCapture) {
        await writePngToClipboard(scalePngBufferForExport(pngBuffer, request.scaleFactor));
      }
      const autoSavedPath = await autoSavePngIfEnabled(
        pngBuffer,
        request.appName,
        request.scaleFactor,
        item.id,
      );
      if (autoSavedPath) {
        savedPath = autoSavedPath;
        item = (await libraryStore.updateSavedPath(item.id, autoSavedPath)) ?? item;
      }
      const copyBadge =
        autoSavedPath && prefs.autoCopyOnCapture
          ? "已复制并保存"
          : autoSavedPath
            ? "已保存"
            : prefs.autoCopyOnCapture
              ? "已复制"
              : "已存入历史库";
      maybeShowPreviewChip({
        item,
        badgeText: copyBadge,
        mediaKind: "image",
      });
      enqueueBackgroundOcr(item.id);
    } else if (request.action === "save") {
      const saveResult = await savePngWithDialog(
        scalePngBufferForExport(pngBuffer, request.scaleFactor),
        undefined,
        request.appName,
        undefined,
        item.id,
      );
      savedPath = saveResult.savedPath;
      cancelled = saveResult.cancelled;
      if (!cancelled && savedPath) {
        item = (await libraryStore.updateSavedPath(item.id, savedPath)) ?? item;
        maybeShowPreviewChip({ item, badgeText: "已保存", mediaKind: "image" });
      }
      enqueueBackgroundOcr(item.id);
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
        initialOpacity: appPreferencesStore.get().defaultPinOpacity,
      });
      enqueueBackgroundOcr(item.id);
    } else if (request.action === "ocr") {
      const ocrMode = appPreferencesStore.get().defaultOcrMode;
      const ocrResult = await nativeBridge.recognizeImageBuffer(pngBuffer, ocrMode);
      if (ocrResult.ok && ocrResult.fullText.trim()) {
        ocrText = ocrResult.fullText;
        clipboard.writeText(ocrResult.fullText);
        item = (await libraryStore.updateOcrText(item.id, ocrResult.fullText)) ?? item;
        const firstQr = ocrResult.qrCodes?.[0];
        maybeShowPreviewChip({
          item,
          badgeText: firstQr ? "OCR 与二维码已识别" : "OCR 已复制",
          ...(firstQr ? { badgeDetail: firstQr.payload } : {}),
          mediaKind: "image",
        });
      } else if (ocrResult.ok && ocrResult.qrCodes && ocrResult.qrCodes.length > 0) {
        const qrPayload = ocrResult.qrCodes[0]!.payload;
        ocrText = qrPayload;
        clipboard.writeText(qrPayload);
        item = (await libraryStore.updateOcrText(item.id, qrPayload)) ?? item;
        maybeShowPreviewChip({
          item,
          badgeText: "二维码内容已复制",
          badgeDetail: qrPayload,
          mediaKind: "image",
        });
      } else if (!ocrResult.ok) {
        ocrError = ocrResult.error ?? "OCR 识别失败";
        await writePngToClipboard(pngBuffer);
        maybeShowPreviewChip({
          item,
          badgeText: "OCR 识别失败 · 已复制原图",
          badgeTone: "destructive",
          badgeDetail: ocrError,
          mediaKind: "image",
        });
      } else {
        await writePngToClipboard(pngBuffer);
        maybeShowPreviewChip({
          item,
          badgeText: "未识到文字 · 已复制原图",
          badgeTone: "warning",
          mediaKind: "image",
        });
      }
    } else if (request.action === "studio") {
      enqueueBackgroundOcr(item.id);
    }

    notifyStudioCaptureCreated(item);

    sessionState = transitionCaptureSession(sessionState, {
      type: "COMPLETE",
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

    if (ocrError) {
      return {
        ok: false,
        action: request.action,
        item,
        savedPath,
        cancelled,
        error: ocrError,
      };
    }

    return { ok: true, action: request.action, item, savedPath, ocrText, cancelled };
  } catch (error) {
    const message = error instanceof Error ? error.message : "导出失败";
    sessionState = transitionCaptureSession(sessionState, { type: "FAIL", message });
    return { ok: false, action: request.action, error: message };
  }
}

const VALID_SCROLL_FINISH_ACTIONS = new Set<ScrollCaptureCommitAction>([
  "copy",
  "studio",
  "pin",
  "save",
]);

function isValidCaptureMode(value: unknown): value is CaptureMode {
  return value === "area" || value === "fullscreen";
}

function isValidInitialAction(value: unknown): value is CaptureInitialAction {
  return value === "default" || value === "ocr" || value === "scroll";
}

async function startDelayedCapture(
  delaySeconds: CaptureDelaySeconds,
  mode: CaptureMode = "area",
  initialAction: CaptureInitialAction = "default",
): Promise<{ ok: boolean; needsPermission?: boolean; error?: string }> {
  if (delaySeconds !== 3 && delaySeconds !== 5) {
    return { ok: false, error: "仅支持 3 秒或 5 秒延时截屏" };
  }
  const safeMode: CaptureMode = isValidCaptureMode(mode) ? mode : "area";
  const safeInitialAction: CaptureInitialAction = isValidInitialAction(initialAction)
    ? initialAction
    : "default";

  if (recordingManager.isBlockingScreenshotHotkeys()) {
    recordingManager.notifyScreenshotBlockedDuringRecording();
    return { ok: false, error: "录屏进行中，已暂停截屏快捷键" };
  }
  if (sessionState.phase === "exporting") {
    return { ok: false, error: "正在处理上一次截屏，请稍候" };
  }

  const perms = captureBackend.getPermissions(nativeBridge.isOcrAvailable());
  if (process.platform === "darwin" && perms.screen !== "granted") {
    permissionGuideManager.open("intro");
    return {
      ok: false,
      needsPermission: true,
      error: "需要 macOS「屏幕录制」权限才能捕获其他窗口画面",
    };
  }

  cancelActiveScrollCapture();
  const recPhase = recordingManager.getStateSnapshot().phase;
  if (recPhase === "selecting" || recPhase === "arranging") {
    await recordingManager.cancelSelection();
  }
  if (sessionState.phase === "preparing" || sessionState.phase === "selecting") {
    cancelActiveCapture(false);
  }

  const started = captureDelayController.start(
    delaySeconds,
    safeMode,
    safeInitialAction,
    async (targetMode, targetAction) => {
      const res = await startCapture(targetMode, targetAction);
      if (!res.ok && res.error) {
        appendRuntimeLog("warn", `[delay-capture] capture returned failure: ${res.error}`);
      }
    },
  );
  return started ? { ok: true } : { ok: false, error: "启动延时截屏失败" };
}

async function repeatLastCapture(): Promise<{
  ok: boolean;
  needsPermission?: boolean;
  error?: string;
}> {
  if (recordingManager.isBlockingScreenshotHotkeys()) {
    recordingManager.notifyScreenshotBlockedDuringRecording();
    return { ok: false, error: "录屏进行中，已暂停截屏快捷键" };
  }
  if (repeatCaptureInFlight) {
    return { ok: false, error: "正在执行重复截屏，请稍候" };
  }
  const selection = lastStillSelection;
  if (!selection) {
    return { ok: false, error: "尚无上次截屏选区，请先完成一次区域截屏" };
  }

  captureDelayController.cancel();
  cancelActiveScrollCapture();
  if (sessionState.phase === "exporting") {
    return { ok: false, error: "正在处理上一次截屏，请稍候" };
  }
  if (sessionState.phase === "preparing" || sessionState.phase === "selecting") {
    cancelActiveCapture(false);
  }
  const recPhase = recordingManager.getStateSnapshot().phase;
  if (recPhase === "selecting" || recPhase === "arranging") {
    await recordingManager.cancelSelection();
  }

  const perms = captureBackend.getPermissions(nativeBridge.isOcrAvailable());
  if (process.platform === "darwin" && perms.screen !== "granted") {
    permissionGuideManager.open("intro");
    return {
      ok: false,
      needsPermission: true,
      error: "需要 macOS「屏幕录制」权限才能捕获其他窗口画面",
    };
  }

  const resolved = resolveDisplayAndClampedRect(selection.displayId, selection.rect);
  if (!resolved) {
    return { ok: false, error: "上次截屏所在的显示器当前不可用，请重新框选" };
  }
  if (resolved.localRect.width < 4 || resolved.localRect.height < 4) {
    return { ok: false, error: "上次截屏选区已超出当前屏幕范围，请重新框选" };
  }

  repeatCaptureInFlight = true;
  previewChipManager.dismiss();

  let hidOwnWindow = false;
  let restoreStudioAfterRepeat = false;
  try {
    if (permissionGuideManager.isOpen()) {
      permissionGuideManager.close();
      hidOwnWindow = true;
    }
    if (
      studioWindow &&
      !studioWindow.isDestroyed() &&
      studioWindow.isVisible() &&
      (studioWindow.isFocused() || studioWindowBoundsState.mode === "review")
    ) {
      if (studioWindowBoundsState.mode === "review") {
        studioWindowBoundsState = deferStandardBoundsRestoreState(studioWindowBoundsState);
        studioWindow.setAlwaysOnTop(false);
        if (process.platform === "darwin") {
          studioWindow.setVisibleOnAllWorkspaces(false);
        }
        notifyStudioWindowMode(studioWindow, "standard");
      } else {
        restoreStudioAfterRepeat = true;
      }
      studioShouldShow = false;
      await hideStudioWindowSafely(studioWindow);
      hidOwnWindow = true;
    }
    if (hidOwnWindow) {
      await new Promise((resolve) => setTimeout(resolve, 90));
    }

    if (recordingManager.isBlockingScreenshotHotkeys() || sessionState.phase !== "idle") {
      return { ok: false, error: "截屏已被其他操作中断" };
    }

    const captured = await captureBackend.captureRegion(resolved.display, resolved.localRect);
    if (!captured) {
      return { ok: false, error: "未能捕获上次选区画面" };
    }
    const image = decodeCapturedBufferToNativeImage(captured.buffer, captured.mimeType);
    if (image.isEmpty()) {
      return { ok: false, error: "未能解码上次选区画面" };
    }
    const pngBuffer = captured.mimeType === "image/png" ? captured.buffer : image.toPNG();
    if (pngBuffer.byteLength === 0) {
      return { ok: false, error: "未能编码上次选区画面" };
    }
    const prefs = appPreferencesStore.get();
    if (prefs.autoCopyOnCapture) {
      await writePngToClipboard(scalePngBufferForExport(pngBuffer, resolved.display.scaleFactor));
    }
    const autoSavedPath = await autoSavePngIfEnabled(
      pngBuffer,
      selection.appName,
      resolved.display.scaleFactor,
    );
    const item = await libraryStore.createItem({
      pngBuffer,
      width: resolved.localRect.width,
      height: resolved.localRect.height,
      scaleFactor: resolved.display.scaleFactor,
      savedPath: autoSavedPath,
      appName: selection.appName,
      windowTitle: selection.windowTitle,
      defaultFramePreset: prefs.defaultFramePreset,
    });
    if (autoSavedPath) {
      integrationsController.onExportSaved({
        filePath: autoSavedPath,
        itemId: item.id,
        mediaKind: "image",
        format: prefs.exportFormat,
        ...(selection.appName ? { appName: selection.appName } : {}),
      });
    }
    notifyStudioCaptureCreated(item);
    const repeatBadge =
      autoSavedPath && prefs.autoCopyOnCapture
        ? "重复截屏已复制并保存"
        : autoSavedPath
          ? "重复截屏已保存"
          : prefs.autoCopyOnCapture
            ? "重复截屏已复制"
            : "已存入历史库";
    maybeShowPreviewChip({
      item,
      badgeText: repeatBadge,
      mediaKind: "image",
    });
    enqueueBackgroundOcr(item.id);
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : "重复截屏失败";
    return { ok: false, error: message };
  } finally {
    repeatCaptureInFlight = false;
    if (restoreStudioAfterRepeat && sessionState.phase === "idle") {
      showStudioWindow();
    } else if (
      process.platform === "darwin" &&
      sessionState.phase === "idle" &&
      !hasAnyVisibleAppWindow()
    ) {
      app.hide();
    }
  }
}

async function startScrollCapture(
  request: ScrollCaptureStartRequest,
): Promise<{ ok: boolean; needsPermission?: boolean; error?: string }> {
  if (recordingManager.isBlockingScreenshotHotkeys()) {
    recordingManager.notifyScreenshotBlockedDuringRecording();
    return { ok: false, error: "录屏进行中，无法同时进行滚动长截图" };
  }
  if (repeatCaptureInFlight) {
    return { ok: false, error: "正在执行重复截屏，请稍候" };
  }

  const perms = captureBackend.getPermissions(nativeBridge.isOcrAvailable());
  if (process.platform === "darwin" && perms.screen !== "granted") {
    permissionGuideManager.open("intro");
    return {
      ok: false,
      needsPermission: true,
      error: "需要 macOS「屏幕录制」权限才能进行滚动长截图",
    };
  }

  const resolved = resolveDisplayAndClampedRect(request.displayId, request.rect);
  if (!resolved) {
    return { ok: false, error: "目标显示器或选区无效，请重新框选" };
  }
  if (resolved.localRect.width < 24 || resolved.localRect.height < 24) {
    return { ok: false, error: "选区过小，请框选更大的滚动区域" };
  }

  captureDelayController.cancel();
  cancelActiveScrollCapture();
  const startGen = ++scrollStartGeneration;
  previewChipManager.dismiss();

  const shouldRestoreStudioOnFailure = restoreStudioAfterCapture;
  let dismissedOverlay = false;
  if (sessionState.phase !== "idle") {
    restoreStudioAfterCapture = false;
    cancelActiveCapture(false);
    dismissedOverlay = true;
  }

  if (dismissedOverlay) {
    await new Promise((resolve) => setTimeout(resolve, 70));
  }

  if (
    startGen !== scrollStartGeneration ||
    recordingManager.isBlockingScreenshotHotkeys() ||
    sessionState.phase !== "idle"
  ) {
    return { ok: false, error: "滚动截屏已取消" };
  }

  const safeSessionId =
    typeof request.sessionId === "string" && request.sessionId.trim().length > 0
      ? request.sessionId.trim()
      : undefined;
  const safeAppName =
    typeof request.appName === "string" && request.appName.length > 0 ? request.appName : undefined;
  const safeWindowTitle =
    typeof request.windowTitle === "string" && request.windowTitle.length > 0
      ? request.windowTitle
      : undefined;

  const normalizedRequest: ScrollCaptureStartRequest = {
    ...(safeSessionId ? { sessionId: safeSessionId } : {}),
    displayId: resolved.display.id,
    rect: resolved.localRect,
    scaleFactor: resolved.display.scaleFactor,
    ...(safeAppName ? { appName: safeAppName } : {}),
    ...(safeWindowTitle ? { windowTitle: safeWindowTitle } : {}),
  };

  const result = await scrollCaptureController.start(normalizedRequest);

  if (
    startGen !== scrollStartGeneration ||
    recordingManager.isBlockingScreenshotHotkeys() ||
    sessionState.phase !== "idle"
  ) {
    if (result.ok && startGen === scrollStartGeneration) {
      cancelActiveScrollCapture();
    }
    return { ok: false, error: "滚动截屏已取消" };
  }

  if (!result.ok) {
    scrollCaptureHud.hide();
    syncCaptureEscapeShortcut();
    const failureMessage = result.error ?? "启动滚动长截图失败，请重试";
    if (dismissedOverlay) {
      notifyScrollCaptureFailure(failureMessage);
      if (shouldRestoreStudioOnFailure) {
        showStudioWindow();
      }
    }
    return result;
  }

  setLastStillSelection({
    displayId: resolved.display.id,
    rect: resolved.localRect,
    scaleFactor: resolved.display.scaleFactor,
    ...(safeAppName ? { appName: safeAppName } : {}),
    ...(safeWindowTitle ? { windowTitle: safeWindowTitle } : {}),
  });

  scrollCaptureHud.show(
    resolved.globalRect,
    scrollCaptureController.getState(),
    resolved.display.workArea,
  );
  syncCaptureEscapeShortcut();
  return { ok: true };
}

async function finishScrollCapture(action: ScrollCaptureCommitAction): Promise<{
  ok: boolean;
  item?: CaptureItemSummary;
  savedPath?: string;
  cancelled?: boolean;
  error?: string;
}> {
  if (!VALID_SCROLL_FINISH_ACTIONS.has(action)) {
    return { ok: false, error: "无效的长截图完成动作" };
  }

  const finishResult = await scrollCaptureController.finish();
  if (
    !finishResult.ok ||
    !finishResult.pngBuffer ||
    finishResult.pngBuffer.byteLength === 0 ||
    !finishResult.width ||
    !finishResult.height
  ) {
    const errorMsg = finishResult.error ?? "生成长截图失败";
    notifyScrollCaptureFailure(errorMsg);
    return { ok: false, error: errorMsg };
  }

  try {
    const prefs = appPreferencesStore.get();
    let item = await libraryStore.createItem({
      pngBuffer: finishResult.pngBuffer,
      width: finishResult.width,
      height: finishResult.height,
      scaleFactor: finishResult.scaleFactor ?? 1,
      savedPath: null,
      appName: finishResult.appName,
      windowTitle: finishResult.windowTitle,
      defaultFramePreset: prefs.defaultFramePreset,
    });

    let savedPath: string | undefined;
    let cancelled = false;

    if (action === "copy") {
      if (prefs.autoCopyOnCapture) {
        await writePngToClipboard(
          scalePngBufferForExport(finishResult.pngBuffer, finishResult.scaleFactor ?? 1),
        );
      }
      const autoSavedPath = await autoSavePngIfEnabled(
        finishResult.pngBuffer,
        finishResult.appName,
        finishResult.scaleFactor ?? 1,
        item.id,
      );
      if (autoSavedPath) {
        savedPath = autoSavedPath;
        item = (await libraryStore.updateSavedPath(item.id, autoSavedPath)) ?? item;
      }
      const scrollBadge =
        autoSavedPath && prefs.autoCopyOnCapture
          ? "长截图已复制并保存"
          : autoSavedPath
            ? "长截图已保存"
            : prefs.autoCopyOnCapture
              ? "长截图已复制"
              : "长截图已存入历史库";
      maybeShowPreviewChip({
        item,
        badgeText: scrollBadge,
        mediaKind: "image",
      });
    } else if (action === "save") {
      const saveResult = await savePngWithDialog(
        scalePngBufferForExport(finishResult.pngBuffer, finishResult.scaleFactor ?? 1),
        undefined,
        finishResult.appName,
        undefined,
        item.id,
      );
      cancelled = saveResult.cancelled;
      if (!saveResult.cancelled && saveResult.savedPath) {
        savedPath = saveResult.savedPath;
        item = (await libraryStore.updateSavedPath(item.id, saveResult.savedPath)) ?? item;
        maybeShowPreviewChip({
          item,
          badgeText: "长截图已保存",
          mediaKind: "image",
        });
      }
    } else if (action === "pin") {
      await createPinForItem(item.id);
    }

    enqueueBackgroundOcr(item.id);
    notifyStudioCaptureCreated(item);

    if (action === "studio") {
      openItemInStudio(item.id);
    } else if (process.platform === "darwin" && action !== "pin" && !hasAnyVisibleAppWindow()) {
      app.hide();
    }

    return {
      ok: true,
      item,
      ...(savedPath ? { savedPath } : {}),
      ...(action === "save" ? { cancelled } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "保存长截图失败";
    notifyScrollCaptureFailure(message);
    return { ok: false, error: message };
  }
}

async function readClipboardImage(): Promise<Electron.NativeImage | null> {
  try {
    const items = await clipboard.read();
    for (const item of items) {
      const imgType =
        item.types.find((t) => t === "image/png") ??
        item.types.find((t) => t === "image/jpeg" || t === "image/webp" || t === "image/bmp") ??
        item.types.find((t) => t.startsWith("image/"));
      if (!imgType) continue;
      const blob = await item.getType(imgType);
      if (!(blob instanceof Blob)) continue;
      const bytes = Buffer.from(await blob.arrayBuffer());
      if (bytes.byteLength === 0) continue;
      const img = nativeImage.createFromBuffer(bytes);
      if (!img.isEmpty()) {
        return img;
      }
    }
  } catch {
    // Ignore clipboard read failures
  }
  return null;
}

async function importClipboardImageItem(): Promise<{
  ok: boolean;
  item?: CaptureItemSummary;
  error?: string;
}> {
  const img = await readClipboardImage();
  if (!img || img.isEmpty()) {
    return { ok: false, error: "剪贴板中当前没有图片" };
  }
  const pngBuffer = img.toPNG();
  if (pngBuffer.byteLength === 0) {
    return { ok: false, error: "无法读取剪贴板图片数据" };
  }
  const size = img.getSize();
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const scaleFactor =
    Number.isFinite(display.scaleFactor) && display.scaleFactor > 0 ? display.scaleFactor : 1;
  const logicalW = Math.max(1, Math.round(size.width / scaleFactor));
  const logicalH = Math.max(1, Math.round(size.height / scaleFactor));
  const prefs = appPreferencesStore.get();
  const item = await libraryStore.createItem({
    pngBuffer,
    width: logicalW,
    height: logicalH,
    scaleFactor,
    savedPath: null,
    appName: "Clipboard",
    windowTitle: "剪贴板图片",
    defaultFramePreset: prefs.defaultFramePreset,
  });
  notifyStudioCaptureCreated(item);
  enqueueBackgroundOcr(item.id);
  return { ok: true, item };
}

function transformPinPngBuffer(pngBuffer: Buffer, state: PinWindowState): Buffer {
  if (state.rotation === 0 && !state.flipX && !state.flipY) {
    return pngBuffer;
  }
  const img = nativeImage.createFromBuffer(pngBuffer);
  if (img.isEmpty()) return pngBuffer;
  const size = img.getSize();
  if (size.width <= 0 || size.height <= 0) return pngBuffer;
  const bitmap = img.toBitmap();
  if (bitmap.byteLength < size.width * size.height * 4) return pngBuffer;
  const transformed = transformRgbaOrBgraBuffer(bitmap, size.width, size.height, {
    rotation: state.rotation,
    flipX: state.flipX,
    flipY: state.flipY,
  });
  const outImage = nativeImage.createFromBitmap(Buffer.from(transformed.data), {
    width: transformed.width,
    height: transformed.height,
  });
  return outImage.isEmpty() ? pngBuffer : outImage.toPNG();
}

async function copyPinContent(pinId: string): Promise<{ ok: boolean }> {
  const entry = pinManager.getEntry(pinId);
  if (!entry) return { ok: false };
  const { state } = entry;
  if (state.sourceKind === "color") {
    const value = state.colorHex ?? state.sourceText ?? "";
    if (!value) return { ok: false };
    await clipboard.writeText(value);
    pinManager.sendActionFeedback(pinId, {
      label: `已复制 ${value}`,
      copied: true,
      swatchHex: state.colorHex,
    });
    return { ok: true };
  }
  if (state.sourceKind === "text") {
    const value = state.sourceText ?? "";
    if (!value) return { ok: false };
    await clipboard.writeText(value);
    pinManager.sendActionFeedback(pinId, { label: "已复制文本", copied: true });
    return { ok: true };
  }
  const buffer =
    (await libraryStore.readImageBuffer(state.itemId, "rendered")) ??
    (await libraryStore.readImageBuffer(state.itemId, "raw"));
  if (!buffer) return { ok: false };
  const item = libraryStore.getItem(state.itemId);
  const transformed = transformPinPngBuffer(buffer, state);
  await writePngToClipboard(
    scalePngBufferForExport(transformed, item?.scaleFactor ?? state.scaleFactor),
  );
  pinManager.sendActionFeedback(pinId, { label: "已复制图片", copied: true });
  return { ok: true };
}

async function pinClipboardImage(): Promise<{ ok: boolean; pinId?: string; error?: string }> {
  const imported = await importClipboardImageItem();
  if (imported.ok && imported.item) {
    const created = await createPinForItem(imported.item.id);
    return created.ok
      ? { ok: true, pinId: created.pinId }
      : { ok: false, error: "无法创建悬浮贴图" };
  }

  const rawText = await clipboard.readText().catch(() => "");
  const trimmedText = rawText.trim();
  if (trimmedText) {
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const scaleFactor =
      Number.isFinite(display.scaleFactor) && display.scaleFactor > 0 ? display.scaleFactor : 1;
    const initialOpacity = appPreferencesStore.get().defaultPinOpacity;
    const parsedColor = parseColorText(trimmedText);
    if (parsedColor) {
      const { state } = pinManager.createPin({
        itemId: `clipboard-color:${parsedColor.hex}`,
        imageUrl: "",
        width: PIN_COLOR_CARD_SIZE.width,
        height: PIN_COLOR_CARD_SIZE.height,
        scaleFactor,
        initialOpacity,
        sourceKind: "color",
        sourceText: trimmedText,
        colorHex: parsedColor.hex,
      });
      recordingManager.refreshExclusions();
      return { ok: true, pinId: state.pinId };
    }

    const digest = createHash("sha1").update(trimmedText).digest("hex").slice(0, 16);
    const cardSize = computeTextPinInitialSize(trimmedText);
    const { state } = pinManager.createPin({
      itemId: `clipboard-text:${digest}`,
      imageUrl: "",
      width: cardSize.width,
      height: cardSize.height,
      scaleFactor,
      initialOpacity,
      sourceKind: "text",
      sourceText: trimmedText,
    });
    recordingManager.refreshExclusions();
    return { ok: true, pinId: state.pinId };
  }

  if (Notification.isSupported()) {
    new Notification({
      title: "snap",
      body: "剪贴板中没有可贴图的图片、文本或色值",
    }).show();
  }
  return { ok: false, error: "剪贴板中没有可贴图的图片、文本或色值" };
}

async function reopenLastClosedPin(): Promise<{ ok: boolean; pinId?: string; error?: string }> {
  while (pinManager.getClosedPinCount() > 0) {
    const snapshot = pinManager.popLastClosedPin();
    if (!snapshot) break;
    if (snapshot.sourceKind === "text" || snapshot.sourceKind === "color") {
      const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      const scaleFactor =
        Number.isFinite(display.scaleFactor) && display.scaleFactor > 0 ? display.scaleFactor : 1;
      const result = pinManager.createPin({
        itemId: snapshot.itemId,
        imageUrl: "",
        width: snapshot.bounds.width,
        height: snapshot.bounds.height,
        scaleFactor,
        bounds: snapshot.bounds,
        initialOpacity: snapshot.opacity,
        initialRotation: snapshot.rotation,
        initialFlipX: snapshot.flipX,
        initialFlipY: snapshot.flipY,
        sourceKind: snapshot.sourceKind,
        sourceText: snapshot.sourceText,
        colorHex: snapshot.colorHex,
      });
      recordingManager.refreshExclusions();
      return { ok: true, pinId: result.state.pinId };
    }
    const item = libraryStore.getItem(snapshot.itemId);
    if (!item || isVideoAsset(item)) {
      continue;
    }
    const result = pinManager.createPin({
      itemId: item.id,
      imageUrl: item.imageUrl,
      width: item.width,
      height: item.height,
      scaleFactor: item.scaleFactor,
      bounds: snapshot.bounds,
      initialOpacity: snapshot.opacity,
      initialRotation: snapshot.rotation,
      initialFlipX: snapshot.flipX,
      initialFlipY: snapshot.flipY,
    });
    recordingManager.refreshExclusions();
    return { ok: true, pinId: result.state.pinId };
  }
  return { ok: false, error: "没有可恢复的最近关闭贴图" };
}

const inFlightPinSaves = new Set<string>();

async function savePinItemWithDialog(pinId: string): Promise<{
  ok: boolean;
  savedPath?: string | null;
  cancelled?: boolean;
  format?: "png" | "jpeg";
  error?: string;
}> {
  if (inFlightPinSaves.has(pinId)) {
    return { ok: false, cancelled: true };
  }
  const entry = pinManager.getEntry(pinId);
  if (!entry) return { ok: false };
  inFlightPinSaves.add(pinId);
  try {
    const { state } = entry;
    if (state.sourceKind === "text" || state.sourceKind === "color") {
      const textContent = state.sourceText ?? state.colorHex ?? "";
      const activeDir = resolveActiveSaveDirectory();
      await mkdir(activeDir, { recursive: true }).catch(() => undefined);
      const result = await dialog.showSaveDialog({
        title: "保存文本贴图",
        defaultPath: join(activeDir, `snap-note-${Date.now()}.txt`),
        filters: [{ name: "纯文本", extensions: ["txt", "md"] }],
      });
      if (result.canceled || !result.filePath) {
        return { ok: true, savedPath: null, cancelled: true };
      }
      await writeFile(result.filePath, textContent, "utf8");
      trustedExternalSavedPaths.add(result.filePath);
      if (pinManager.getEntry(pinId)) {
        pinManager.sendActionFeedback(pinId, { label: "已保存文本" });
      }
      return { ok: true, savedPath: result.filePath, cancelled: false };
    }
    const item = libraryStore.getItem(state.itemId);
    const buffer =
      (await libraryStore.readImageBuffer(state.itemId, "rendered")) ??
      (await libraryStore.readImageBuffer(state.itemId, "raw"));
    if (!pinManager.getEntry(pinId)) {
      return { ok: false, cancelled: true };
    }
    if (!buffer) {
      pinManager.sendActionFeedback(pinId, { label: "图像不可用" });
      return { ok: false, error: "图像不可用" };
    }
    const transformed = transformPinPngBuffer(buffer, state);
    const result = await savePngWithDialog(
      scalePngBufferForExport(transformed, item?.scaleFactor ?? state.scaleFactor),
      undefined,
      item?.appName,
      null,
      state.itemId,
    );
    if (!result.cancelled && result.savedPath) {
      await libraryStore.updateSavedPath(state.itemId, result.savedPath);
      notifyStudioHistoryChanged();
      if (pinManager.getEntry(pinId)) {
        pinManager.sendActionFeedback(pinId, { label: "已保存文件" });
      }
    }
    return {
      ok: true,
      savedPath: result.savedPath,
      cancelled: result.cancelled,
      ...(result.format ? { format: result.format } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "保存文件失败";
    if (pinManager.getEntry(pinId)) {
      pinManager.sendActionFeedback(pinId, { label: "保存失败" });
    }
    return { ok: false, error: message };
  } finally {
    inFlightPinSaves.delete(pinId);
  }
}

function registerIpcHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.ping, () => `pong from ${WORKSPACE_NAME} main process`);

  ipcMain.handle(
    IPC_CHANNELS.captureStart,
    (_event, mode: CaptureMode = "area", initialAction: CaptureInitialAction = "default") =>
      startCapture(
        isValidCaptureMode(mode) ? mode : "area",
        isValidInitialAction(initialAction) ? initialAction : "default",
      ),
  );

  ipcMain.handle(
    IPC_CHANNELS.captureStartDelayed,
    (
      _event,
      delaySeconds: CaptureDelaySeconds,
      mode: CaptureMode = "area",
      initialAction: CaptureInitialAction = "default",
    ) => startDelayedCapture(delaySeconds, mode, initialAction),
  );

  ipcMain.handle(IPC_CHANNELS.captureCancelDelayed, () => {
    captureDelayController.cancel();
  });

  ipcMain.handle(IPC_CHANNELS.captureGetDelayState, () => captureDelayController.getState());

  ipcMain.handle(IPC_CHANNELS.captureRepeatLast, () => repeatLastCapture());

  ipcMain.handle(IPC_CHANNELS.captureGetLastSelection, () => lastStillSelection);

  ipcMain.handle(IPC_CHANNELS.captureCancel, async () => {
    captureDelayController.cancel();
    cancelActiveScrollCapture();
    const recPhase = recordingManager.getStateSnapshot().phase;
    if (recPhase === "selecting" || recPhase === "arranging" || recPhase === "countdown") {
      await recordingManager.cancelSelection();
    }
    if (sessionState.phase !== "idle") {
      cancelActiveCapture(true);
    }
  });

  // --- Scroll Capture IPC handlers ---
  ipcMain.handle(IPC_CHANNELS.scrollCaptureStart, (_event, request: ScrollCaptureStartRequest) => {
    if (
      !isRecord(request) ||
      !isRecord(request.rect) ||
      typeof request.displayId !== "number" ||
      !Number.isFinite(request.displayId) ||
      typeof request.rect.x !== "number" ||
      !Number.isFinite(request.rect.x) ||
      typeof request.rect.y !== "number" ||
      !Number.isFinite(request.rect.y) ||
      typeof request.rect.width !== "number" ||
      !Number.isFinite(request.rect.width) ||
      typeof request.rect.height !== "number" ||
      !Number.isFinite(request.rect.height)
    ) {
      return { ok: false, error: "无效的滚动截屏选区参数" };
    }
    return startScrollCapture(request);
  });

  ipcMain.handle(IPC_CHANNELS.scrollCaptureStep, () => scrollCaptureController.captureStep());

  ipcMain.handle(IPC_CHANNELS.scrollCaptureUndo, () => scrollCaptureController.undo());

  ipcMain.handle(
    IPC_CHANNELS.scrollCaptureFinish,
    (_event, action: ScrollCaptureCommitAction = "copy") => finishScrollCapture(action),
  );

  ipcMain.handle(IPC_CHANNELS.scrollCaptureCancel, () => {
    cancelActiveScrollCapture();
  });

  ipcMain.handle(IPC_CHANNELS.scrollCaptureGetState, () => scrollCaptureController.getState());

  ipcMain.on(IPC_CHANNELS.scrollCaptureHudDragStart, (event) => {
    if (!scrollCaptureHud.isHudWebContents(event.sender)) return;
    scrollCaptureHud.startHudDrag();
  });

  ipcMain.on(IPC_CHANNELS.scrollCaptureHudDragMove, (event) => {
    if (!scrollCaptureHud.isHudWebContents(event.sender)) return;
    scrollCaptureHud.moveHudDrag();
  });

  ipcMain.on(IPC_CHANNELS.scrollCaptureHudDragEnd, (event) => {
    if (!scrollCaptureHud.isHudWebContents(event.sender)) return;
    scrollCaptureHud.endHudDrag();
  });

  ipcMain.handle(IPC_CHANNELS.captureGetPermissions, () =>
    captureBackend.getPermissions(nativeBridge.isOcrAvailable()),
  );

  ipcMain.handle(IPC_CHANNELS.captureOpenPermissionSettings, async () => {
    if (process.platform === "darwin") {
      await shell.openExternal(
        "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
      );
    } else if (process.platform === "win32") {
      await shell.openExternal("ms-settings:privacy-microphone").catch(() => undefined);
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
    app.releaseSingleInstanceLock();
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

  ipcMain.on(IPC_CHANNELS.overlayMounted, (event) => {
    overlayPool.notifyMounted(event.sender);
  });

  ipcMain.on(
    IPC_CHANNELS.overlayFrameReady,
    (event, payload: { sessionId: string; displayId: number }) => {
      if (!overlayPool.isOverlayWebContents(event.sender)) return;
      if (!isRecord(payload)) return;
      if (typeof payload.sessionId !== "string" || typeof payload.displayId !== "number") return;
      overlayPool.notifyFrameReady(payload.sessionId, payload.displayId);
    },
  );

  ipcMain.on(
    IPC_CHANNELS.overlayPrepareFailed,
    (event, payload: { sessionId: string; displayId: number; error: string }) => {
      if (!overlayPool.isOverlayWebContents(event.sender)) return;
      if (!isRecord(payload)) return;
      if (typeof payload.sessionId !== "string" || typeof payload.displayId !== "number") return;
      const error = typeof payload.error === "string" ? payload.error : "覆盖层初始化失败";
      overlayPool.notifyPrepareFailed(payload.sessionId, payload.displayId, error);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.overlayGetSessionFrame,
    (event, sessionId: string, displayId: number): ImageBytesPayload | null => {
      if (!overlayPool.isOverlayWebContents(event.sender)) return null;
      const slotDisplayId = overlayPool.getSlotDisplayId(event.sender);
      if (slotDisplayId === null || slotDisplayId !== displayId) return null;
      if (overlayPool.getActiveSessionId() !== sessionId) return null;
      const frame = sessionFrameStore.getSessionFrameByDisplay(sessionId, displayId);
      if (!frame) return null;
      return {
        bytes: new Uint8Array(
          frame.buffer.buffer,
          frame.buffer.byteOffset,
          frame.buffer.byteLength,
        ),
        mimeType: frame.mimeType,
      };
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.overlayGetHistorySnapshot,
    (
      event,
      sessionId: string,
      displayId: number,
      offset: number,
    ): OverlayHistorySnapshotPayload | null => {
      if (!overlayPool.isOverlayWebContents(event.sender)) return null;
      const slotDisplayId = overlayPool.getSlotDisplayId(event.sender);
      if (slotDisplayId === null || slotDisplayId !== displayId) return null;
      if (overlayPool.getActiveSessionId() !== sessionId) return null;
      const lookup = captureHistoryRing.getOlderSnapshot(sessionId, displayId, offset);
      if (!lookup) return null;
      return {
        offset: lookup.offset,
        totalCount: lookup.totalCount,
        capturedAt: lookup.capturedAt,
        bytes: new Uint8Array(
          lookup.frame.buffer.buffer,
          lookup.frame.buffer.byteOffset,
          lookup.frame.buffer.byteLength,
        ),
        mimeType: lookup.frame.mimeType,
        physicalWidth: lookup.frame.physicalWidth,
        physicalHeight: lookup.frame.physicalHeight,
        committedRect: lookup.committedRect,
      };
    },
  );

  ipcMain.on(
    IPC_CHANNELS.overlayClaimActiveDisplay,
    (event, payload: { sessionId: string; displayId: number }) => {
      if (!overlayPool.isOverlayWebContents(event.sender)) return;
      if (!isRecord(payload)) return;
      if (typeof payload.sessionId !== "string" || typeof payload.displayId !== "number") return;
      const slotDisplayId = overlayPool.getSlotDisplayId(event.sender);
      if (slotDisplayId === null || slotDisplayId !== payload.displayId) return;
      overlayPool.clearSelectionsExcept(payload.sessionId, payload.displayId);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.overlayHitTestElement,
    async (event, request: ElementHitTestRequest): Promise<ElementHitTestResult> => {
      if (!overlayPool.isOverlayWebContents(event.sender)) {
        return { trusted: true, elements: [] };
      }
      if (
        !isRecord(request) ||
        typeof request.sessionId !== "string" ||
        typeof request.displayId !== "number" ||
        !Number.isFinite(request.displayId) ||
        typeof request.targetPid !== "number" ||
        !Number.isInteger(request.targetPid) ||
        request.targetPid <= 0 ||
        !isRecord(request.globalPoint) ||
        typeof request.globalPoint.x !== "number" ||
        typeof request.globalPoint.y !== "number" ||
        !Number.isFinite(request.globalPoint.x) ||
        !Number.isFinite(request.globalPoint.y)
      ) {
        return { trusted: true, elements: [] };
      }
      const slotDisplayId = overlayPool.getSlotDisplayId(event.sender);
      if (slotDisplayId === null || slotDisplayId !== request.displayId) {
        return { trusted: true, elements: [] };
      }
      if (overlayPool.getActiveSessionId() !== request.sessionId) {
        return { trusted: true, elements: [] };
      }
      if (!nativeBridge.hitTestElementAtPoint) {
        return { trusted: false, elements: [] };
      }
      const result = await nativeBridge.hitTestElementAtPoint(
        { x: request.globalPoint.x, y: request.globalPoint.y },
        request.targetPid,
      );
      if (!result.trusted || result.elements.length === 0) {
        return result;
      }
      const display = screen.getAllDisplays().find((d) => d.id === request.displayId);
      if (!display) {
        return { trusted: result.trusted, elements: [] };
      }
      const dx = display.bounds.x;
      const dy = display.bounds.y;
      const elements: ElementSnapCandidate[] = result.elements.map((el) => ({
        role: el.role,
        title: el.title,
        bounds: {
          x: Math.round(el.bounds.x - dx),
          y: Math.round(el.bounds.y - dy),
          width: Math.round(el.bounds.width),
          height: Math.round(el.bounds.height),
        },
        globalBounds: el.globalBounds ?? el.bounds,
      }));
      return { trusted: result.trusted, elements };
    },
  );

  // --- Recording IPC handlers ---
  ipcMain.handle(IPC_CHANNELS.recordingListAudioDevices, () => recordingManager.listAudioDevices());

  ipcMain.handle(IPC_CHANNELS.recordingGetPreferences, () => recordingManager.getPreferences());

  ipcMain.handle(
    IPC_CHANNELS.recordingUpdatePreferences,
    async (_event, patch: Partial<RecordingPreferences>) => {
      const updated = await recordingManager.updatePreferences(patch);
      settingsWindowManager.send(IPC_CHANNELS.recordingPreferencesChanged, updated);
      return updated;
    },
  );

  ipcMain.handle(IPC_CHANNELS.recordingTestMicStart, (_event, deviceId?: string | null) =>
    recordingManager.testMicStart(deviceId),
  );

  ipcMain.handle(IPC_CHANNELS.recordingTestMicStop, () => recordingManager.testMicStop());

  ipcMain.handle(
    IPC_CHANNELS.recordingStartSelection,
    (_event, options?: StartRecordingSelectionOptions) => recordingManager.startSelection(options),
  );

  ipcMain.handle(
    IPC_CHANNELS.recordingBridgeFromScreenshot,
    (_event, request: BridgeFromScreenshotRequest) =>
      recordingManager.bridgeFromScreenshot(request),
  );

  ipcMain.handle(IPC_CHANNELS.recordingRevertToScreenshot, () =>
    recordingManager.revertToScreenshot(),
  );

  ipcMain.handle(
    IPC_CHANNELS.recordingEnterArranging,
    (
      _event,
      pendingSelection?: RecordingTarget | null,
      downgradedFromWindow?: WindowSnapTarget | null,
    ) => recordingManager.enterArranging(pendingSelection, downgradedFromWindow),
  );

  ipcMain.handle(IPC_CHANNELS.recordingResumeFromArranging, () =>
    recordingManager.resumeFromArranging(),
  );

  ipcMain.handle(IPC_CHANNELS.recordingCancelArranging, () => recordingManager.cancelArranging());

  ipcMain.handle(IPC_CHANNELS.recordingBegin, (_event, request: BeginRecordingRequest) => {
    captureDelayController.cancel();
    cancelActiveScrollCapture();
    return recordingManager.begin(request);
  });

  ipcMain.handle(IPC_CHANNELS.recordingPause, () => recordingManager.pause("user"));

  ipcMain.handle(IPC_CHANNELS.recordingResume, () => recordingManager.resume());

  ipcMain.handle(IPC_CHANNELS.recordingStop, () => recordingManager.stop());

  ipcMain.handle(IPC_CHANNELS.recordingRestart, () => recordingManager.restart());

  ipcMain.handle(IPC_CHANNELS.recordingRetakeLast, (_event, itemId?: string) =>
    recordingManager.retakeLastTarget(itemId),
  );

  ipcMain.handle(
    IPC_CHANNELS.recordingDiscard,
    (_event, force?: boolean, confirmContext?: RecordingDiscardConfirmContext) =>
      recordingManager.discard(Boolean(force), confirmContext),
  );

  ipcMain.handle(
    IPC_CHANNELS.recordingClearDiscardConfirm,
    (_event, context?: { readonly sessionId?: string; readonly expiresAtMs?: number }) => {
      recordingManager.clearDiscardConfirm(context);
    },
  );

  ipcMain.handle(IPC_CHANNELS.recordingToggleMicMute, (_event, muted?: boolean) =>
    recordingManager.toggleMicMute(muted),
  );

  ipcMain.handle(IPC_CHANNELS.recordingToggleSysAudioMute, (_event, muted?: boolean) =>
    recordingManager.toggleSysAudioMute(muted),
  );

  ipcMain.handle(IPC_CHANNELS.recordingMarkHighlight, () => recordingManager.markHighlight());

  ipcMain.handle(IPC_CHANNELS.recordingGetState, (event) => {
    recordingHudWindow.flushPendingToast(event.sender);
    return recordingManager.getStateSnapshot();
  });

  ipcMain.on(IPC_CHANNELS.recordingHudMoveBy, (_event, payload: { dx: number; dy: number }) => {
    if (!isRecord(payload)) return;
    if (typeof payload.dx !== "number" || typeof payload.dy !== "number") return;
    recordingManager.hudMoveBy(payload.dx, payload.dy);
  });

  ipcMain.on(IPC_CHANNELS.recordingHudDragStart, () => {
    recordingHudWindow.beginDrag();
  });

  ipcMain.on(IPC_CHANNELS.recordingHudDragMove, () => {
    recordingHudWindow.dragMove();
  });

  ipcMain.on(IPC_CHANNELS.recordingHudDragEnd, () => {
    recordingHudWindow.endDrag();
  });

  ipcMain.handle(IPC_CHANNELS.recordingHudSetCollapsed, (_event, collapsed: boolean) =>
    recordingManager.hudSetCollapsed(Boolean(collapsed)),
  );

  ipcMain.on(IPC_CHANNELS.recordingHudDismissToast, (event, id: unknown, deliverySeq?: unknown) => {
    if (typeof id !== "string" || id.length === 0) return;
    const validDeliverySeq =
      typeof deliverySeq === "number" && Number.isInteger(deliverySeq) && deliverySeq > 0
        ? deliverySeq
        : undefined;
    recordingHudWindow.dismissToast(id, event.sender, validDeliverySeq);
  });

  // --- Studio & Library IPC handlers ---
  ipcMain.handle(IPC_CHANNELS.studioListRecent, (_event, query?: string) =>
    libraryStore.listItems(query),
  );

  ipcMain.handle(
    IPC_CHANNELS.studioReadItemImageBytes,
    async (
      event,
      itemId: string,
      variant: "raw" | "rendered" = "raw",
    ): Promise<ImageBytesPayload | null> => {
      if (!studioWindow || studioWindow.isDestroyed()) return null;
      if (event.sender.id !== studioWindow.webContents.id) return null;
      const item = libraryStore.getItem(itemId);
      if (!item || isVideoAsset(item)) return null;
      const safeVariant: "raw" | "rendered" = variant === "rendered" ? "rendered" : "raw";
      const buffer =
        (await libraryStore.readImageBuffer(itemId, safeVariant)) ??
        (safeVariant === "raw" ? await libraryStore.readImageBuffer(itemId, "rendered") : null);
      if (!buffer) return null;
      return {
        bytes: new Uint8Array(buffer),
        mimeType: "image/png",
      };
    },
  );

  ipcMain.handle(IPC_CHANNELS.studioGetDocument, (_event, itemId: string) =>
    libraryStore.getDocument(itemId),
  );

  ipcMain.handle(
    IPC_CHANNELS.studioSaveDocument,
    async (_event, itemId: string, document: SnapDocument, renderedPngBytes: Uint8Array) => {
      if (typeof itemId !== "string" || !isByteArray(renderedPngBytes)) {
        return { ok: false };
      }
      const updated = await libraryStore.saveDocument(
        itemId,
        document,
        Buffer.from(renderedPngBytes),
      );
      if (!updated) return { ok: false };
      const pinDims = resolvePinLogicalDimensions({
        fallbackWidth: updated.width,
        fallbackHeight: updated.height,
        scaleFactor: updated.scaleFactor,
        pngBytes: renderedPngBytes,
      });
      pinManager.refreshItemPins({
        ...updated,
        width: pinDims.width,
        height: pinDims.height,
      });
      notifyStudioHistoryChanged();
      return { ok: true, item: updated };
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.studioBurnInRedactions,
    async (_event, itemId: string, document: SnapDocument, burnedPngBytes: Uint8Array) => {
      if (typeof itemId !== "string" || !isByteArray(burnedPngBytes)) {
        return { ok: false };
      }
      backgroundOcrQueue.cancel(itemId);
      const updated = await libraryStore.burnInRedactions(
        itemId,
        document,
        Buffer.from(burnedPngBytes),
      );
      if (!updated) return { ok: false };
      backgroundOcrQueue.cancel(itemId);
      backgroundOcrQueue.enqueue(itemId);
      const pinDims = resolvePinLogicalDimensions({
        fallbackWidth: updated.width,
        fallbackHeight: updated.height,
        scaleFactor: updated.scaleFactor,
        pngBytes: burnedPngBytes,
      });
      pinManager.refreshItemPins({
        ...updated,
        width: pinDims.width,
        height: pinDims.height,
      });
      notifyStudioHistoryChanged();
      return { ok: true, item: updated };
    },
  );

  ipcMain.handle(IPC_CHANNELS.studioGetVideoDocument, (_event, itemId: string) =>
    recordingManager.getVideoDocument(itemId, { strict: true }),
  );

  ipcMain.handle(
    IPC_CHANNELS.studioSaveVideoDocument,
    (_event, itemId: string, document: VideoProjectDocument) =>
      recordingManager.saveVideoDocument(itemId, document),
  );

  ipcMain.handle(IPC_CHANNELS.studioExportVideo, (_event, request: VideoExportRequest) =>
    recordingManager.exportVideo(request),
  );

  ipcMain.handle(IPC_CHANNELS.studioCancelExport, (_event, jobId: string) =>
    recordingManager.cancelExport(jobId),
  );

  ipcMain.handle(
    IPC_CHANNELS.studioExtractVideoFrame,
    (_event, itemId: string, timeMs: number, options?: ExtractVideoFrameOptions) =>
      recordingManager.extractVideoFrame(itemId, timeMs, options),
  );

  ipcMain.handle(IPC_CHANNELS.studioGetVideoTimelinePreview, (_event, itemId: string) =>
    recordingManager.getVideoTimelinePreview(itemId),
  );

  ipcMain.handle(IPC_CHANNELS.studioGetWindowState, (): StudioWindowState => {
    studioRendererHydrated = true;
    const pendingOpenItem = pendingStudioOpenItem;
    pendingStudioOpenItem = null;
    return {
      mode: studioWindowBoundsState.mode,
      pendingOpenItem,
    };
  });

  ipcMain.handle(IPC_CHANNELS.studioDismissReview, () => {
    dismissStudioReview();
  });

  ipcMain.handle(IPC_CHANNELS.studioExpandStandard, () => {
    expandStudioToStandard();
  });

  ipcMain.on(
    IPC_CHANNELS.studioStartDrag,
    (event, itemId: string, variant?: StudioMediaDragVariant) => {
      const item = libraryStore.getItem(itemId);
      if (!item) return;

      if (isVideoAsset(item)) {
        const normalizedVariant =
          variant === undefined ? undefined : normalizeStudioMediaVariant(variant);
        void Promise.all([
          resolveVideoItemMediaPath(itemId, item, normalizedVariant),
          libraryStore.readPosterBuffer(itemId),
        ])
          .then(([dragPath, posterBuffer]) => {
            if (!dragPath || event.sender.isDestroyed()) return;
            const icon = buildSafeDragIcon(posterBuffer);
            if (icon.isEmpty() || event.sender.isDestroyed()) return;
            event.sender.startDrag({ file: dragPath, icon });
          })
          .catch(() => undefined);
        return;
      }

      const filePath = libraryStore.getImageFilePath(itemId, "rendered");
      if (!filePath) return;
      void libraryStore
        .readImageBuffer(itemId, "rendered")
        .then((buffer) => {
          if (!buffer || event.sender.isDestroyed()) return;
          const icon = buildSafeDragIcon(buffer);
          if (icon.isEmpty()) return;
          event.sender.startDrag({ file: filePath, icon });
        })
        .catch(() => undefined);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.studioRevealItem,
    async (_event, itemId: string, variant?: StudioMediaDragVariant) => {
      const item = libraryStore.getItem(itemId);
      if (!item) return { ok: false };
      const targetPath = isVideoAsset(item)
        ? await resolveVideoItemMediaPath(
            itemId,
            item,
            variant === undefined ? undefined : normalizeStudioMediaVariant(variant),
          )
        : await resolveExistingRegularFile([
            item.savedPath,
            libraryStore.getImageFilePath(itemId, "rendered"),
          ]);
      if (!targetPath) return { ok: false };
      shell.showItemInFolder(targetPath);
      return { ok: true };
    },
  );

  ipcMain.handle(IPC_CHANNELS.studioGetStorageStats, () => libraryStore.getStorageStats());

  ipcMain.handle(
    IPC_CHANNELS.studioPruneRecordings,
    async (_event, options?: PruneRecordingsOptions) => {
      const result = await libraryStore.pruneRecordings(options);
      if (result.removedCount > 0) {
        recordingManager.pruneStaleCaches();
        notifyStudioHistoryChanged();
      }
      return { ok: true, ...result };
    },
  );

  ipcMain.handle(IPC_CHANNELS.studioListRecoverableRecordings, () =>
    recordingManager.listRecoverableRecordings(),
  );

  ipcMain.handle(IPC_CHANNELS.studioRecoverRecording, (_event, recoverableId: string) =>
    recordingManager.recoverRecording(recoverableId),
  );

  ipcMain.handle(IPC_CHANNELS.studioDiscardRecoverableRecording, (_event, recoverableId: string) =>
    recordingManager.discardRecoverableRecording(recoverableId),
  );

  ipcMain.handle(IPC_CHANNELS.studioOpenQuickLook, (_event, itemId: string) =>
    recordingManager.openQuickLook(itemId),
  );

  ipcMain.handle(IPC_CHANNELS.studioToggleStar, async (_event, itemId: string) => {
    const updated = await libraryStore.toggleStar(itemId);
    if (!updated) return { ok: false };
    notifyStudioHistoryChanged();
    return { ok: true, starred: updated.starred };
  });

  ipcMain.handle(IPC_CHANNELS.studioDeleteItem, async (_event, itemId: string) => {
    backgroundOcrQueue.cancel(itemId);
    recordingManager.invalidateTimelinePreview(itemId);
    const ok = await libraryStore.deleteItem(itemId);
    if (ok) {
      if (pinManager.closeByItemId(itemId, { recordHistory: false })) {
        recordingManager.refreshExclusions();
      }
      recordingManager.pruneStaleCaches();
      notifyStudioHistoryChanged();
    }
    return { ok };
  });

  ipcMain.handle(IPC_CHANNELS.studioBatchDelete, async (_event, itemIds: readonly string[]) => {
    if (!Array.isArray(itemIds) || itemIds.length === 0) {
      return { ok: true, deletedCount: 0, deletedIds: [], failedCount: 0 };
    }
    const uniqueIds = Array.from(
      new Set(itemIds.filter((id): id is string => typeof id === "string" && id.length > 0)),
    );
    const deletedIds: string[] = [];
    let failedCount = 0;
    let closedAnyPin = false;
    try {
      for (const itemId of uniqueIds) {
        try {
          backgroundOcrQueue.cancel(itemId);
          recordingManager.invalidateTimelinePreview(itemId);
          const ok = await libraryStore.deleteItem(itemId);
          if (ok) {
            deletedIds.push(itemId);
            if (pinManager.closeByItemId(itemId, { recordHistory: false })) {
              closedAnyPin = true;
            }
          } else {
            failedCount += 1;
          }
        } catch {
          failedCount += 1;
        }
      }
    } finally {
      if (closedAnyPin) {
        recordingManager.refreshExclusions();
      }
      if (deletedIds.length > 0) {
        recordingManager.pruneStaleCaches();
        notifyStudioHistoryChanged();
      }
    }
    return {
      ok: deletedIds.length > 0 || itemIds.length === 0,
      deletedCount: deletedIds.length,
      deletedIds,
      failedCount,
    };
  });

  ipcMain.handle(IPC_CHANNELS.studioBatchExport, async (_event, itemIds: readonly string[]) => {
    if (!Array.isArray(itemIds) || itemIds.length === 0) {
      return { ok: false, exportedCount: 0, skippedCount: 0, error: "未选择任何素材" };
    }
    const uniqueIds = Array.from(
      new Set(itemIds.filter((id): id is string => typeof id === "string" && id.length > 0)),
    );
    if (uniqueIds.length === 0) {
      return { ok: false, exportedCount: 0, skippedCount: 0, error: "未选择任何素材" };
    }
    const targetWin =
      studioWindow && !studioWindow.isDestroyed() && studioWindow.isVisible()
        ? studioWindow
        : undefined;
    const openOptions: Electron.OpenDialogOptions = {
      title: `批量导出 ${uniqueIds.length} 项素材到文件夹`,
      defaultPath: resolveActiveSaveDirectory(),
      properties: ["openDirectory", "createDirectory"],
    };
    const picked = targetWin
      ? await dialog.showOpenDialog(targetWin, openOptions)
      : await dialog.showOpenDialog(openOptions);
    if (picked.canceled || picked.filePaths.length === 0 || !picked.filePaths[0]) {
      return {
        ok: true,
        exportedCount: 0,
        skippedCount: 0,
        directory: null,
        firstExportedPath: null,
        cancelled: true,
      };
    }
    const outDir = picked.filePaths[0];
    const prefs = appPreferencesStore.get();
    let exportedCount = 0;
    let skippedCount = 0;
    let firstExportedPath: string | null = null;

    for (const itemId of uniqueIds) {
      const item = libraryStore.getItem(itemId);
      if (!item) {
        skippedCount += 1;
        continue;
      }
      try {
        if (isVideoAsset(item)) {
          const mediaPath = await resolveVideoItemMediaPath(itemId, item, undefined);
          if (!mediaPath) {
            skippedCount += 1;
            continue;
          }
          const ext = mediaPath.toLowerCase().endsWith(".gif") ? "gif" : "mp4";
          const base = formatCaptureFileName(prefs.fileNameTemplate, new Date(item.createdAt), {
            appName: item.appName,
            format: "png",
          }).replace(/\.png$/i, `.${ext}`);
          let destPath: string | null = null;
          for (let attempt = 1; attempt <= MAX_AUTO_SAVE_COLLISION_ATTEMPTS; attempt += 1) {
            const candidate = join(outDir, buildCollisionCandidateFileName(base, attempt));
            try {
              await copyFile(mediaPath, candidate, 1); // COPYFILE_EXCL = 1
              destPath = candidate;
              break;
            } catch (err) {
              const code =
                typeof err === "object" && err !== null && "code" in err
                  ? (err as { code?: unknown }).code
                  : undefined;
              if (code === "EEXIST") continue;
              throw err;
            }
          }
          if (!destPath) {
            const fallbackName = buildCollisionCandidateFileName(
              base,
              Date.now() % 100_000,
            ).replace(/(\.[^.]+)$/, `-${randomUUID().slice(0, 6)}$1`);
            const fallbackPath = join(outDir, fallbackName);
            await copyFile(mediaPath, fallbackPath, 1); // COPYFILE_EXCL = 1
            destPath = fallbackPath;
          }
          trustedExternalSavedPaths.add(destPath);
          integrationsController.onExportSaved({
            filePath: destPath,
            itemId: item.id,
            mediaKind: ext === "gif" ? "gif" : "video",
            format: ext,
            ...(item.appName ? { appName: item.appName } : {}),
          });
          if (!firstExportedPath) {
            firstExportedPath = destPath;
          }
          exportedCount += 1;
          continue;
        }

        const rawBuf =
          (await libraryStore.readImageBuffer(itemId, "rendered")) ??
          (await libraryStore.readImageBuffer(itemId, "raw"));
        if (!rawBuf) {
          skippedCount += 1;
          continue;
        }
        const scaled = scalePngBufferForExport(rawBuf, item.scaleFactor);
        const encoded = encodeImageForExport(
          scaled,
          prefs.exportFormat,
          prefs.exportQuality,
          encodePngBufferToJpeg,
        );
        const fileName = formatCaptureFileName(prefs.fileNameTemplate, new Date(item.createdAt), {
          appName: item.appName,
          format: prefs.exportFormat,
        });
        const destPath = await writeUniqueFileBuffer(outDir, fileName, encoded);
        trustedExternalSavedPaths.add(destPath);
        integrationsController.onExportSaved({
          filePath: destPath,
          itemId: item.id,
          mediaKind: "image",
          format: prefs.exportFormat,
          ...(item.appName ? { appName: item.appName } : {}),
        });
        if (!firstExportedPath) {
          firstExportedPath = destPath;
        }
        exportedCount += 1;
      } catch {
        // Skip individual broken item while completing rest of batch
        skippedCount += 1;
      }
    }

    return {
      ok: exportedCount > 0,
      exportedCount,
      skippedCount,
      directory: outDir,
      firstExportedPath,
      cancelled: false,
      ...(exportedCount === 0 ? { error: "未能导出所选素材" } : {}),
    };
  });

  ipcMain.handle(IPC_CHANNELS.studioImportClipboardImage, async () => {
    const imported = await importClipboardImageItem();
    if (imported.ok && imported.item) {
      openItemInStudio(imported.item.id);
    }
    return imported;
  });

  ipcMain.handle(IPC_CHANNELS.studioReadClipboardImageDataUrl, async () => {
    const img = await readClipboardImage();
    if (!img || img.isEmpty()) {
      return { ok: false, error: "剪贴板中当前没有图片" };
    }
    let target = img;
    let size = target.getSize();
    if (size.width <= 0 || size.height <= 0) {
      return { ok: false, error: "无法解码剪贴板图片" };
    }
    const longestEdge = Math.max(size.width, size.height);
    if (longestEdge > MAX_CLIPBOARD_OVERLAY_EDGE) {
      const scale = MAX_CLIPBOARD_OVERLAY_EDGE / longestEdge;
      target = target.resize({
        width: Math.max(1, Math.round(size.width * scale)),
        height: Math.max(1, Math.round(size.height * scale)),
        quality: "best",
      });
      size = target.getSize();
    }
    const dataUrl = target.toDataURL();
    if (!dataUrl || size.width <= 0 || size.height <= 0) {
      return { ok: false, error: "无法解码剪贴板图片" };
    }
    if (Buffer.byteLength(dataUrl, "utf8") > MAX_CLIPBOARD_OVERLAY_DATA_URL_BYTES) {
      return { ok: false, error: "剪贴板图片体积超过 12 MB 上限" };
    }
    return { ok: true, dataUrl, width: size.width, height: size.height };
  });

  ipcMain.handle(IPC_CHANNELS.studioCopyItem, async (_event, itemId: string) => {
    const item = libraryStore.getItem(itemId);
    if (!item) return { ok: false };
    if (isVideoAsset(item)) {
      return recordingManager.copyVideoItem(itemId);
    }
    const buffer = await libraryStore.readImageBuffer(itemId, "rendered");
    if (!buffer) return { ok: false };
    await writePngToClipboard(scalePngBufferForExport(buffer, item.scaleFactor));
    return { ok: true };
  });

  ipcMain.handle(IPC_CHANNELS.studioCopyBytes, async (_event, pngBytes: Uint8Array) => {
    await writePngToClipboard(Buffer.from(pngBytes));
    return { ok: true };
  });

  ipcMain.handle(
    IPC_CHANNELS.studioCopyPath,
    async (
      _event,
      itemId: string,
      format: "path" | "markdown",
      pngBytes?: Uint8Array,
      variant?: StudioMediaDragVariant,
    ) => {
      const item = libraryStore.getItem(itemId);
      if (!item) return { ok: false };

      if (isVideoAsset(item)) {
        const targetPath = await resolveVideoItemMediaPath(
          itemId,
          item,
          variant === undefined ? undefined : normalizeStudioMediaVariant(variant),
        );
        if (!targetPath) return { ok: false };
        const text = format === "markdown" ? `[snap](${targetPath})` : targetPath;
        clipboard.writeText(text);
        return { ok: true, text };
      }

      const renderedPath = libraryStore.getImageFilePath(itemId, "rendered");
      if (!renderedPath) return { ok: false };

      let targetPath: string | null;
      if (isByteArray(pngBytes) && pngBytes.byteLength > 0) {
        const updated = await libraryStore.updateRenderedImage(itemId, Buffer.from(pngBytes));
        if (!updated) return { ok: false };
        pinManager.refreshItemPins(updated);
        notifyStudioHistoryChanged();
        targetPath = renderedPath;
      } else {
        targetPath = await resolveExistingRegularFile([item.savedPath, renderedPath]);
      }

      if (!targetPath) return { ok: false };
      const text = format === "markdown" ? `![snap](${targetPath})` : targetPath;
      clipboard.writeText(text);
      return { ok: true, text };
    },
  );

  ipcMain.handle(IPC_CHANNELS.studioSaveItem, async (_event, itemId: string) => {
    const item = libraryStore.getItem(itemId);
    if (!item) return { ok: false };

    if (isVideoAsset(item)) {
      const preset = item.mediaKind === "gif" ? "gif-compact" : "mp4-original";
      const result = await recordingManager.exportVideo({
        itemId,
        preset,
        mode: "save",
      });
      return {
        ok: result.ok,
        savedPath: result.outputPath ?? null,
        cancelled: result.cancelled ?? false,
      };
    }

    const buffer = await libraryStore.readImageBuffer(itemId, "rendered");
    if (!buffer) return { ok: false, error: "图像不可用" };
    try {
      const result = await savePngWithDialog(
        scalePngBufferForExport(buffer, item.scaleFactor),
        undefined,
        item.appName,
        undefined,
        item.id,
      );
      if (!result.cancelled && result.savedPath) {
        await libraryStore.updateSavedPath(itemId, result.savedPath);
        notifyStudioHistoryChanged();
      }
      return {
        ok: true,
        savedPath: result.savedPath,
        cancelled: result.cancelled,
        ...(result.format ? { format: result.format } : {}),
      };
    } catch (error) {
      return {
        ok: false,
        savedPath: null,
        cancelled: false,
        error: error instanceof Error ? error.message : "保存图像失败",
      };
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.studioSaveBytes,
    async (_event, pngBytes: Uint8Array, suggestedName?: string, appName?: string) => {
      if (!isByteArray(pngBytes)) {
        return { ok: false, savedPath: null, cancelled: false, error: "无效图像数据" };
      }
      const safeAppName = typeof appName === "string" ? appName : undefined;
      try {
        const result = await savePngWithDialog(Buffer.from(pngBytes), suggestedName, safeAppName);
        return {
          ok: true,
          savedPath: result.savedPath,
          cancelled: result.cancelled,
          ...(result.format ? { format: result.format } : {}),
        };
      } catch (error) {
        return {
          ok: false,
          savedPath: null,
          cancelled: false,
          error: error instanceof Error ? error.message : "保存图像失败",
        };
      }
    },
  );

  ipcMain.handle(IPC_CHANNELS.studioRevealPath, async (_event, filePath: string) => {
    const allowed = await isSafeRevealCandidatePath(filePath, {
      libraryBaseDir: libraryStore.getBaseDir(),
      allowedSavedPaths: collectAllowedRevealPaths(),
    });
    if (allowed) {
      shell.showItemInFolder(filePath);
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.pinCreate,
    (_event, itemId: string, pngBytes?: Uint8Array, bounds?: Rect) =>
      createPinForItem(itemId, pngBytes, bounds),
  );

  ipcMain.handle(IPC_CHANNELS.pinUpdate, (_event, pinId: string, patch: PinUpdatePatch) => {
    const updated = pinManager.updatePin(pinId, patch);
    return { ok: updated !== null };
  });

  ipcMain.handle(IPC_CHANNELS.pinCopyImage, (_event, pinId: string) =>
    typeof pinId === "string" ? copyPinContent(pinId) : { ok: false },
  );

  ipcMain.handle(IPC_CHANNELS.pinClose, (_event, pinId: string) => {
    pinManager.closePin(pinId);
    recordingManager.refreshExclusions();
  });

  ipcMain.handle(IPC_CHANNELS.pinCloseCurrent, (event) => {
    pinManager.closeByWebContents(event.sender);
    recordingManager.refreshExclusions();
  });

  ipcMain.handle(IPC_CHANNELS.pinCloseAll, () => {
    pinManager.closeAll();
    recordingManager.refreshExclusions();
  });

  ipcMain.handle(IPC_CHANNELS.pinReopenLast, () => reopenLastClosedPin());

  ipcMain.handle(IPC_CHANNELS.pinClipboardImage, () => pinClipboardImage());

  ipcMain.on(IPC_CHANNELS.pinStartFileDrag, (_event, pinId: string) => {
    if (typeof pinId !== "string") return;
    const entry = pinManager.getEntry(pinId);
    if (!entry) return;
    const filePath = libraryStore.getImageFilePath(entry.state.itemId, "rendered");
    if (!filePath) return;
    void libraryStore
      .readImageBuffer(entry.state.itemId, "rendered")
      .then((buffer) => {
        if (buffer) {
          pinManager.startNativeFileDrag(pinId, filePath, buffer);
        }
      })
      .catch(() => undefined);
  });

  ipcMain.handle(IPC_CHANNELS.pinGetInitState, (event) =>
    pinManager.getStateForWebContents(event.sender),
  );

  ipcMain.on(IPC_CHANNELS.pinMoveBy, (event, payload: { dx: number; dy: number }) => {
    if (!isRecord(payload)) return;
    if (typeof payload.dx !== "number" || typeof payload.dy !== "number") return;
    pinManager.movePinBy(event.sender, payload.dx, payload.dy);
  });

  ipcMain.on(IPC_CHANNELS.pinDragStart, (event) => {
    pinManager.beginDrag(event.sender);
  });

  ipcMain.on(IPC_CHANNELS.pinDragMove, (event) => {
    pinManager.dragMove(event.sender);
  });

  ipcMain.on(IPC_CHANNELS.pinDragEnd, (event) => {
    pinManager.endDrag(event.sender);
  });

  ipcMain.handle(IPC_CHANNELS.pinSaveItem, (_event, pinId: string) =>
    typeof pinId === "string" ? savePinItemWithDialog(pinId) : { ok: false },
  );

  ipcMain.handle(IPC_CHANNELS.pinShowContextMenu, (_event, pinId: string) => {
    const entry = pinManager.getEntry(pinId);
    if (!entry) return;
    const { window: pinWindow, state } = entry;
    const isImagePin = !state.sourceKind || state.sourceKind === "image";
    const isTransformed = state.rotation !== 0 || state.flipX || state.flipY;

    const menu = Menu.buildFromTemplate([
      {
        label:
          state.sourceKind === "color"
            ? `复制色值 (${state.colorHex ?? ""})`
            : state.sourceKind === "text"
              ? "复制文本"
              : "复制图片",
        accelerator: "CommandOrControl+C",
        click: () => {
          void copyPinContent(pinId).catch(() => undefined);
        },
      },
      {
        label: isImagePin ? "另存为…" : "保存为文本…",
        accelerator: "CommandOrControl+S",
        click: () => {
          void savePinItemWithDialog(pinId).catch(() => undefined);
        },
      },
      ...(isImagePin
        ? [
            {
              label: "OCR 提取文字",
              accelerator: "O",
              click: () => {
                void (async () => {
                  const buffer =
                    (await libraryStore.readImageBuffer(state.itemId, "rendered")) ??
                    (await libraryStore.readImageBuffer(state.itemId, "raw"));
                  if (!buffer) {
                    pinManager.sendActionFeedback(pinId, { label: "图像不可用" });
                    return;
                  }
                  const result = await nativeBridge.recognizeImageBuffer(
                    transformPinPngBuffer(buffer, state),
                    appPreferencesStore.get().defaultOcrMode,
                  );
                  if (!result.ok) {
                    pinManager.sendActionFeedback(pinId, { label: "OCR 不可用" });
                    return;
                  }
                  if (!result.fullText.trim()) {
                    const firstQr = result.qrCodes?.[0];
                    if (firstQr) {
                      clipboard.writeText(firstQr.payload);
                      backgroundOcrQueue.cancel(state.itemId);
                      await libraryStore.updateOcrText(state.itemId, firstQr.payload);
                      notifyStudioHistoryChanged();
                      pinManager.sendActionFeedback(pinId, { label: "二维码已复制", copied: true });
                      return;
                    }
                    pinManager.sendActionFeedback(pinId, { label: "未识别到文字" });
                    return;
                  }
                  clipboard.writeText(result.fullText);
                  backgroundOcrQueue.cancel(state.itemId);
                  await libraryStore.updateOcrText(state.itemId, result.fullText);
                  notifyStudioHistoryChanged();
                  pinManager.sendActionFeedback(pinId, { label: "OCR 已复制" });
                })().catch(() => undefined);
              },
            },
          ]
        : []),
      ...(pinManager.getClosedPinCount() > 0
        ? [
            {
              label: "恢复上次关闭的贴图",
              accelerator: "CommandOrControl+Shift+T",
              click: () => {
                void reopenLastClosedPin();
              },
            },
          ]
        : []),
      ...(isImagePin
        ? [
            {
              label: "进 Studio 编辑（自动退避）",
              accelerator: "E",
              click: () => {
                pinManager.closePin(pinId);
                recordingManager.refreshExclusions();
                openItemInStudio(state.itemId);
              },
            },
          ]
        : []),
      { type: "separator" },
      {
        label: state.collapsed ? "展开贴图" : "折叠为缩略图",
        accelerator: "M",
        click: () => {
          const next = !state.collapsed;
          pinManager.updatePin(pinId, { collapsed: next });
          pinManager.sendActionFeedback(pinId, { label: next ? "缩略图模式" : "已展开" });
        },
      },
      ...(isImagePin
        ? [
            {
              label: "旋转与翻转",
              submenu: [
                {
                  label: "逆时针旋转 90°",
                  accelerator: "1",
                  click: () => {
                    const next = stepPinRotation(state.rotation, -90);
                    pinManager.updatePin(pinId, { rotation: next });
                    pinManager.sendActionFeedback(pinId, { label: `旋转 ${next}°` });
                  },
                },
                {
                  label: "顺时针旋转 90°",
                  accelerator: "2",
                  click: () => {
                    const next = stepPinRotation(state.rotation, 90);
                    pinManager.updatePin(pinId, { rotation: next });
                    pinManager.sendActionFeedback(pinId, { label: `旋转 ${next}°` });
                  },
                },
                { type: "separator" as const },
                {
                  label: "水平翻转",
                  accelerator: "3",
                  type: "checkbox" as const,
                  checked: state.flipX,
                  click: () => {
                    pinManager.updatePin(pinId, { flipX: !state.flipX });
                    pinManager.sendActionFeedback(pinId, { label: "水平翻转" });
                  },
                },
                {
                  label: "垂直翻转",
                  accelerator: "4",
                  type: "checkbox" as const,
                  checked: state.flipY,
                  click: () => {
                    pinManager.updatePin(pinId, { flipY: !state.flipY });
                    pinManager.sendActionFeedback(pinId, { label: "垂直翻转" });
                  },
                },
                ...(isTransformed
                  ? [
                      { type: "separator" as const },
                      {
                        label: "重置变换",
                        click: () => {
                          pinManager.updatePin(pinId, {
                            rotation: 0,
                            flipX: false,
                            flipY: false,
                          });
                          pinManager.sendActionFeedback(pinId, { label: "已重置变换" });
                        },
                      },
                    ]
                  : []),
              ],
            },
          ]
        : []),
      {
        label: "缩放比例",
        submenu: [
          {
            label: "50%",
            type: "radio",
            checked: Math.abs(state.zoom - 0.5) < 0.03,
            click: () => {
              pinManager.updatePin(pinId, { zoom: 0.5 });
              pinManager.sendActionFeedback(pinId, { label: "50%" });
            },
          },
          {
            label: "100%（1:1 原始大小）",
            accelerator: "0",
            type: "radio",
            checked: Math.abs(state.zoom - 1) < 0.03,
            click: () => {
              pinManager.updatePin(pinId, { zoom: 1 });
              pinManager.sendActionFeedback(pinId, { label: "100%" });
            },
          },
          {
            label: "150%",
            type: "radio",
            checked: Math.abs(state.zoom - 1.5) < 0.03,
            click: () => {
              pinManager.updatePin(pinId, { zoom: 1.5 });
              pinManager.sendActionFeedback(pinId, { label: "150%" });
            },
          },
          {
            label: "200%",
            type: "radio",
            checked: Math.abs(state.zoom - 2) < 0.03,
            click: () => {
              pinManager.updatePin(pinId, { zoom: 2 });
              pinManager.sendActionFeedback(pinId, { label: "200%" });
            },
          },
        ],
      },
      {
        label: `透明度 (${Math.round(state.opacity * 100)}%)`,
        submenu: [1, 0.85, 0.7, 0.5, 0.3].map((level) => ({
          label: `${Math.round(level * 100)}%`,
          type: "radio" as const,
          checked: Math.abs(state.opacity - level) < 0.03,
          click: () => {
            pinManager.updatePin(pinId, { opacity: level });
            pinManager.sendActionFeedback(pinId, { label: `α ${Math.round(level * 100)}%` });
          },
        })),
      },
      {
        label: state.clickThrough ? "关闭鼠标穿透" : "锁定鼠标穿透",
        accelerator: appPreferencesStore.get().hotkeys.togglePinClickThrough,
        click: () => {
          pinManager.updatePin(pinId, { clickThrough: !state.clickThrough });
        },
      },
      { type: "separator" },
      {
        label: "关闭此贴图",
        accelerator: "Escape",
        click: () => {
          pinManager.closePin(pinId);
          recordingManager.refreshExclusions();
        },
      },
      {
        label: "关闭全部贴图",
        enabled: pinManager.getPinCount() > 0,
        click: () => {
          pinManager.closeAll();
          recordingManager.refreshExclusions();
        },
      },
    ]);

    menu.popup({ window: pinWindow });
  });

  ipcMain.handle(IPC_CHANNELS.pinToggleAll, () => {
    pinManager.toggleAllVisibility();
  });

  // Fix #3: Auto-yield pin before opening Studio so the always-on-top pin never blocks the canvas
  ipcMain.handle(IPC_CHANNELS.pinEditInStudio, (event, itemId: string) => {
    pinManager.closeByWebContents(event.sender);
    pinManager.closeByItemId(itemId);
    recordingManager.refreshExclusions();
    openItemInStudio(itemId);
  });

  ipcMain.handle(IPC_CHANNELS.previewGetPayload, () => previewChipManager.getActivePayload());

  ipcMain.handle(IPC_CHANNELS.previewDismiss, () => {
    previewChipManager.dismiss();
  });

  ipcMain.on(IPC_CHANNELS.previewStartDrag, (_event, itemId: string) => {
    const item = libraryStore.getItem(itemId);
    if (!item) return;

    if (isVideoAsset(item)) {
      // Strictly use poster.jpg as the drag icon thumbnail — never pass MP4 bytes to nativeImage,
      // and resolve via resolveVideoItemMediaPath so invalidated/untrusted raw.mp4 is never dragged.
      void Promise.all([
        resolveVideoItemMediaPath(itemId, item, undefined),
        libraryStore.readPosterBuffer(itemId),
      ])
        .then(([filePath, posterBuffer]) => {
          if (filePath) {
            previewChipManager.startNativeDrag(filePath, posterBuffer);
          }
        })
        .catch(() => undefined);
      return;
    }

    const filePath = libraryStore.getImageFilePath(itemId, "rendered");
    if (!filePath) return;
    void libraryStore
      .readImageBuffer(itemId, "rendered")
      .then((buffer) => {
        if (buffer) {
          previewChipManager.startNativeDrag(filePath, buffer);
        }
      })
      .catch(() => undefined);
  });

  ipcMain.handle(
    IPC_CHANNELS.previewAction,
    async (_event, itemId: string, action: PreviewChipAction) => {
      if (action === "compress-pr") {
        void recordingManager.runPreviewQuickExport(itemId, "mp4-pr-10mb");
        return;
      }
      if (action === "convert-gif") {
        void recordingManager.runPreviewQuickExport(itemId, "gif-compact");
        return;
      }

      const item = libraryStore.getItem(itemId);
      if (action === "copy-path") {
        if (!item) return;
        const targetPath = isVideoAsset(item)
          ? await resolveVideoItemMediaPath(itemId, item, undefined)
          : (item.savedPath ?? (await libraryStore.getPrimaryMediaFilePath(itemId)));
        if (targetPath) {
          await clipboard.writeText(targetPath);
        }
        return;
      }

      previewChipManager.dismiss();

      if (action === "studio") {
        openItemInStudio(itemId);
        return;
      }
      if (action === "pin") {
        await createPinForItem(itemId);
        return;
      }
      if (action === "reveal") {
        if (!item) return;
        const targetPath = isVideoAsset(item)
          ? await resolveVideoItemMediaPath(itemId, item, undefined)
          : (item.savedPath ?? (await libraryStore.getPrimaryMediaFilePath(itemId)));
        if (targetPath) {
          shell.showItemInFolder(targetPath);
        }
        return;
      }
      if (action === "copy") {
        if (item && isVideoAsset(item)) {
          await recordingManager.copyVideoItem(itemId).catch(() => undefined);
          return;
        }
        const buffer = await libraryStore.readImageBuffer(itemId, "rendered");
        if (buffer) {
          await writePngToClipboard(scalePngBufferForExport(buffer, item?.scaleFactor ?? 1));
        }
        return;
      }
      if (action === "ocr") {
        if (item && isVideoAsset(item)) return;
        const buffer =
          (await libraryStore.readImageBuffer(itemId, "raw")) ??
          (await libraryStore.readImageBuffer(itemId, "rendered"));
        if (!buffer) return;
        const result = await nativeBridge.recognizeImageBuffer(
          buffer,
          appPreferencesStore.get().defaultOcrMode,
        );
        if (result.ok && result.fullText.trim()) {
          await clipboard.writeText(result.fullText);
          backgroundOcrQueue.cancel(itemId);
          await libraryStore.updateOcrText(itemId, result.fullText);
          notifyStudioHistoryChanged();
        }
        return;
      }
      if (action === "delete") {
        backgroundOcrQueue.cancel(itemId);
        recordingManager.invalidateTimelinePreview(itemId);
        const removed = await libraryStore.deleteItem(itemId);
        if (removed) {
          if (pinManager.closeByItemId(itemId)) {
            recordingManager.refreshExclusions();
          }
          recordingManager.pruneStaleCaches();
          notifyStudioHistoryChanged();
        }
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.ocrRecognizeItem,
    async (_event, itemId: string, mode?: "smart" | "code", variant?: "raw" | "rendered") => {
      const resolvedMode = mode ?? appPreferencesStore.get().defaultOcrMode;
      const item = libraryStore.getItem(itemId);
      if (item && isVideoAsset(item)) {
        return {
          ok: false,
          engine: "unavailable" as const,
          fullText: "",
          lines: [],
          error: "视频资产请先抽帧为静态截图后再进行 OCR 识别",
        };
      }
      const primaryVariant = variant === "rendered" ? "rendered" : "raw";
      const fallbackVariant = primaryVariant === "rendered" ? "raw" : "rendered";
      const buffer =
        (await libraryStore.readImageBuffer(itemId, primaryVariant)) ??
        (await libraryStore.readImageBuffer(itemId, fallbackVariant));
      if (!buffer) {
        return {
          ok: false,
          engine: "unavailable" as const,
          fullText: "",
          lines: [],
          error: "找不到待识别的图像资源",
        };
      }
      const result = await nativeBridge.recognizeImageBuffer(buffer, resolvedMode);
      if (result.ok && result.fullText.trim()) {
        backgroundOcrQueue.cancel(itemId);
        await libraryStore.updateOcrText(itemId, result.fullText);
        notifyStudioHistoryChanged();
      }
      return result;
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.ocrRecognizeBytes,
    (_event, pngBytes: Uint8Array, mode?: "smart" | "code") =>
      nativeBridge.recognizeImageBuffer(
        Buffer.from(pngBytes),
        mode ?? appPreferencesStore.get().defaultOcrMode,
      ),
  );

  ipcMain.handle(IPC_CHANNELS.ocrOpenQrUrl, async (_event, rawUrl: string) => {
    const safeUrl = typeof rawUrl === "string" ? canonicalizeSafeExternalQrUrl(rawUrl) : null;
    if (!safeUrl) {
      return { ok: false, error: "仅支持打开 http/https 安全链接" };
    }
    try {
      await shell.openExternal(safeUrl);
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "无法打开链接",
      };
    }
  });

  ipcMain.handle(IPC_CHANNELS.clipboardWriteText, async (_event, text: string) => {
    await clipboard.writeText(text);
  });

  ipcMain.handle(IPC_CHANNELS.settingsOpen, (_event, tab?: SettingsTabId) => {
    settingsWindowManager.open(tab);
  });

  ipcMain.handle(IPC_CHANNELS.settingsGetState, () => getSettingsStateSnapshot());

  ipcMain.handle(
    IPC_CHANNELS.settingsUpdate,
    async (_event, patch: AppPreferencesPatch): Promise<SettingsStateSnapshot> => {
      const prev = appPreferencesStore.get();
      const next = await appPreferencesStore.update(patch);

      if (next.theme !== prev.theme) {
        applyThemePreference(next.theme);
      }
      if (next.launchAtLogin !== prev.launchAtLogin) {
        applyLoginItemPreference(next.launchAtLogin);
      }
      if (
        next.imageRetentionDays !== prev.imageRetentionDays ||
        next.imageRetentionMaxItems !== prev.imageRetentionMaxItems
      ) {
        try {
          const pruneRes = await libraryStore.updateImageRetentionPolicy({
            maxAgeDays: next.imageRetentionDays,
            maxItems: next.imageRetentionMaxItems,
          });
          if (pruneRes.removedIds.length > 0) {
            let closedAnyPin = false;
            for (const removedId of pruneRes.removedIds) {
              backgroundOcrQueue.cancel(removedId);
              if (pinManager.closeByItemId(removedId, { recordHistory: false })) {
                closedAnyPin = true;
              }
            }
            if (closedAnyPin) {
              recordingManager.refreshExclusions();
            }
            notifyStudioHistoryChanged();
          }
        } catch (error) {
          appendRuntimeLog(
            "error",
            `settings:update:retention failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      const hotkeysChanged = (Object.keys(DEFAULT_APP_HOTKEYS) as AppHotkeyId[]).some(
        (key) => prev.hotkeys[key] !== next.hotkeys[key],
      );
      if (hotkeysChanged || (patch.hotkeys && hotkeyCapturePaused)) {
        hotkeyCapturePaused = false;
        registerShortcuts();
        appTray?.updateHotkeys(next.hotkeys);
      }
      if (next.cliSocketEnabled !== prev.cliSocketEnabled) {
        await integrationsController.syncPreferences(next);
      }

      return broadcastSettingsChanged();
    },
  );

  ipcMain.handle(IPC_CHANNELS.settingsResetHotkeys, async (): Promise<SettingsStateSnapshot> => {
    hotkeyCapturePaused = false;
    await appPreferencesStore.update({ hotkeys: { ...DEFAULT_APP_HOTKEYS } });
    registerShortcuts();
    appTray?.updateHotkeys(appPreferencesStore.get().hotkeys);
    return broadcastSettingsChanged();
  });

  ipcMain.handle(IPC_CHANNELS.settingsChooseSaveDir, async () => {
    const parent = settingsWindowManager.getWindow() ?? studioWindow ?? undefined;
    const options: Electron.OpenDialogOptions = {
      title: "选择默认截图导出目录",
      defaultPath: resolveActiveSaveDirectory(),
      properties: ["openDirectory", "createDirectory"],
    };
    const result = parent
      ? await dialog.showOpenDialog(parent, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths[0]) {
      return { cancelled: true, path: null };
    }
    const chosen = result.filePaths[0];
    await appPreferencesStore.update({ saveDirectory: chosen });
    broadcastSettingsChanged();
    return { cancelled: false, path: chosen };
  });

  ipcMain.handle(
    IPC_CHANNELS.settingsOpenSystemPrivacy,
    async (_event, target: "screen" | "microphone" | "input-monitoring" | "accessibility") => {
      if (process.platform !== "darwin") return;
      const url =
        target === "microphone"
          ? "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"
          : target === "input-monitoring"
            ? "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent"
            : target === "accessibility"
              ? "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
              : "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";
      await shell.openExternal(url);
    },
  );

  ipcMain.handle(IPC_CHANNELS.settingsTestPostExportHook, () =>
    integrationsController.testPostExportHook(),
  );

  ipcMain.handle(
    IPC_CHANNELS.settingsRevealPath,
    async (_event, target: "library" | "runtime-log" | "save-dir") => {
      if (target === "runtime-log") {
        const logPath = join(app.getPath("userData"), "runtime.log");
        shell.showItemInFolder(logPath);
        return;
      }
      const dir =
        target === "save-dir"
          ? resolveActiveSaveDirectory()
          : join(app.getPath("userData"), "library");
      await mkdir(dir, { recursive: true }).catch(() => undefined);
      await shell.openPath(dir);
    },
  );

  ipcMain.handle(IPC_CHANNELS.settingsSetHotkeyCapturePaused, (_event, paused: boolean) => {
    const nextPaused = Boolean(paused);
    if (nextPaused === hotkeyCapturePaused) return;
    hotkeyCapturePaused = nextPaused;
    if (nextPaused) {
      unregisterCaptureEscapeShortcut();
      unregisterGlobalShortcuts();
    } else {
      registerShortcuts();
      syncCaptureEscapeShortcut();
      broadcastSettingsChanged();
    }
  });
}

function safeRegisterShortcut(accelerator: string, handler: () => void): boolean {
  try {
    return globalShortcut.register(accelerator, handler);
  } catch {
    return false;
  }
}

function unregisterGlobalShortcuts(): void {
  for (const acc of registeredGlobalShortcutSet) {
    try {
      globalShortcut.unregister(acc);
    } catch {
      // Ignore unregister errors
    }
  }
  registeredGlobalShortcutSet.clear();
}

function registerShortcuts(): void {
  unregisterGlobalShortcuts();

  const hotkeys = appPreferencesStore.get().hotkeys;
  const globalEntries: readonly {
    readonly id: Exclude<AppHotkeyId, "pauseResume" | "markHighlight" | "discard">;
    readonly handler: () => void;
  }[] = [
    {
      id: "area",
      handler: () => {
        if (recordingManager.isBlockingScreenshotHotkeys()) {
          recordingManager.notifyScreenshotBlockedDuringRecording();
          return;
        }
        void startCapture("area", "default");
      },
    },
    {
      id: "fullscreen",
      handler: () => {
        if (recordingManager.isBlockingScreenshotHotkeys()) {
          recordingManager.notifyScreenshotBlockedDuringRecording();
          return;
        }
        void startCapture("fullscreen", "default");
      },
    },
    {
      id: "ocr",
      handler: () => {
        if (recordingManager.isBlockingScreenshotHotkeys()) {
          recordingManager.notifyScreenshotBlockedDuringRecording();
          return;
        }
        void startCapture("area", "ocr");
      },
    },
    {
      id: "record",
      handler: () => {
        void recordingManager.handleRecordHotkey();
      },
    },
    {
      id: "pinClipboard",
      handler: () => {
        void pinClipboardImage();
      },
    },
    {
      id: "togglePins",
      handler: () => {
        pinManager.toggleAllVisibility();
      },
    },
    {
      id: "togglePinClickThrough",
      handler: () => {
        pinManager.toggleActiveClickThrough();
      },
    },
    {
      id: "openLibrary",
      handler: () => {
        showStudioWindow();
      },
    },
    {
      id: "scroll",
      handler: () => {
        if (recordingManager.isBlockingScreenshotHotkeys()) {
          recordingManager.notifyScreenshotBlockedDuringRecording();
          return;
        }
        void startCapture("area", "scroll");
      },
    },
    {
      id: "repeatLast",
      handler: () => {
        if (recordingManager.isBlockingScreenshotHotkeys()) {
          recordingManager.notifyScreenshotBlockedDuringRecording();
          return;
        }
        void repeatLastCapture();
      },
    },
  ];

  // Register user-customized (non-default) hotkeys first so Wave 2 defaults never hijack upgraded bindings
  const prioritizedEntries = [
    ...globalEntries.filter((entry) => hotkeys[entry.id] !== DEFAULT_APP_HOTKEYS[entry.id]),
    ...globalEntries.filter((entry) => hotkeys[entry.id] === DEFAULT_APP_HOTKEYS[entry.id]),
  ];

  const seenAccelerators = new Set<string>();
  const status: Record<AppHotkeyId, boolean> = {
    area: false,
    fullscreen: false,
    ocr: false,
    scroll: false,
    repeatLast: false,
    record: false,
    pinClipboard: false,
    togglePins: false,
    togglePinClickThrough: false,
    openLibrary: false,
    pauseResume: true,
    markHighlight: true,
    discard: true,
  };

  for (const entry of prioritizedEntries) {
    const acc = hotkeys[entry.id];
    if (seenAccelerators.has(acc)) {
      status[entry.id] = false;
      continue;
    }
    const ok = safeRegisterShortcut(acc, entry.handler);
    status[entry.id] = ok;
    if (ok) {
      seenAccelerators.add(acc);
      registeredGlobalShortcutSet.add(acc);
    }
  }

  // Dynamic recording hotkeys conflict if they duplicate an active global shortcut or each other
  const dynamicKeys: readonly ("pauseResume" | "markHighlight" | "discard")[] = [
    "pauseResume",
    "markHighlight",
    "discard",
  ];
  for (const dynId of dynamicKeys) {
    const acc = hotkeys[dynId];
    if (seenAccelerators.has(acc)) {
      status[dynId] = false;
    } else {
      seenAccelerators.add(acc);
      status[dynId] = true;
    }
  }

  hotkeyRegistrationStatus = status;
  recordingManager.setRecordHotkeyRegistered(status.record);

  const failed = Object.entries(status)
    .filter(([, ok]) => !ok)
    .map(([name]) => name);
  if (failed.length > 0) {
    console.warn(`[snap] Global shortcut registration conflict for: ${failed.join(", ")}`);
  }
}

function installApplicationMenu(): void {
  if (process.platform !== "darwin") return;
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: WORKSPACE_NAME,
      submenu: [
        { role: "about", label: "关于 snap" },
        { type: "separator" },
        {
          label: "偏好设置…",
          accelerator: "CommandOrControl+,",
          click: () => settingsWindowManager.open(),
        },
        { type: "separator" },
        { role: "services", label: "服务" },
        { type: "separator" },
        { role: "hide", label: "隐藏 snap" },
        { role: "hideOthers", label: "隐藏其他" },
        { role: "unhide", label: "显示全部" },
        { type: "separator" },
        { role: "quit", label: "退出 snap" },
      ],
    },
    {
      label: "编辑",
      submenu: [
        { role: "undo", label: "撤销" },
        { role: "redo", label: "重做" },
        { type: "separator" },
        { role: "cut", label: "剪切" },
        { role: "copy", label: "复制" },
        { role: "paste", label: "粘贴" },
        { role: "selectAll", label: "全选" },
      ],
    },
    {
      label: "窗口",
      submenu: [
        { role: "minimize", label: "最小化" },
        { role: "close", label: "关闭窗口" },
        ...(!app.isPackaged
          ? ([{ type: "separator" }, { role: "toggleDevTools", label: "开发者工具" }] as const)
          : []),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function cleanupAllResources(): void {
  captureEscapeRegistered = false;
  registeredGlobalShortcutSet.clear();
  globalShortcut.unregisterAll();
  void integrationsController.stop();
  backgroundOcrQueue.dispose();
  captureDelayController.dispose();
  scrollCaptureController.dispose();
  scrollCaptureHud.destroy();
  recordingManager.dispose();
  recordingBorderWindow.destroy();
  recordingHudWindow.destroy();
  overlayPool.destroyAll();
  permissionGuideManager.destroy();
  settingsWindowManager.destroy();
  pinManager.destroyAll();
  previewChipManager.destroy();
  sessionFrameStore.clearAllSessions();
  captureHistoryRing.clear();
  appTray?.destroy();
  appTray = null;
}

let integrationsReady = false;
const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on("open-url", (event, url) => {
    event.preventDefault();
    if (integrationsReady) {
      void integrationsController.handleUrl(url);
    } else {
      integrationsController.enqueuePendingUrl(url);
    }
  });

  app.on("second-instance", (_event, argv) => {
    const incomingUrl = extractSnapUrlFromArgv(argv);
    if (incomingUrl) {
      if (integrationsReady) {
        void integrationsController.handleUrl(incomingUrl);
      } else {
        integrationsController.enqueuePendingUrl(incomingUrl);
      }
      return;
    }
    if (permissionGuideManager.isOpen()) {
      permissionGuideManager.focus();
      return;
    }
    showStudioWindow();
  });

  installRuntimeDiagnostics();
  app.on("web-contents-created", (_event, contents) => {
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-navigate", (event, url) => {
      if (!isAllowedRendererNavigation(url)) {
        event.preventDefault();
      }
    });
  });
  registerIpcHandlers();
}

void app.whenReady().then(async () => {
  if (!hasSingleInstanceLock) return;
  await appPreferencesStore.load();
  const initialAppPrefs = appPreferencesStore.get();
  libraryStore.configureImageRetentionPolicy({
    maxAgeDays: initialAppPrefs.imageRetentionDays,
    maxItems: initialAppPrefs.imageRetentionMaxItems,
  });
  await Promise.all([libraryStore.init(), recordingManager.init()]);
  applyThemePreference(initialAppPrefs.theme);
  installApplicationMenu();
  installMediaProtocol(sessionFrameStore, libraryStore);
  overlayPool.init({
    onSavedStillCleared: (clearedSessionId) => {
      sessionFrameStore.clearSession(clearedSessionId);
    },
    onActiveDisplayTopologyChanged: () => {
      cancelActiveScrollCapture();
      if (sessionState.phase === "preparing" || sessionState.phase === "selecting") {
        cancelActiveCapture(false);
      }
      const recPhase = recordingManager.getStateSnapshot().phase;
      if (
        recPhase === "selecting" ||
        recPhase === "countdown" ||
        recPhase === "arranging" ||
        recPhase === "recording" ||
        recPhase === "paused"
      ) {
        void recordingManager.handleDisplayTopologyChanged();
      }
      recordingHudWindow.reclampToDisplays();
      scrollCaptureHud.reclampToDisplays();
    },
  });

  // Strictly block unsolicited microphone access in renderer unless explicit mic test is active
  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    if (permission === "media") {
      callback(recordingManager.isMicTestActive());
      return;
    }
    callback(false);
  });

  const hadPendingOnboarding = await consumeOnboardingPending();
  const initialPerms = captureBackend.getPermissions(nativeBridge.isOcrAvailable());
  const needsMacPermission = process.platform === "darwin" && initialPerms.screen !== "granted";

  if (needsMacPermission) {
    permissionGuideManager.open(hadPendingOnboarding ? "companion" : "intro");
  } else if (hadPendingOnboarding || process.argv.includes("--resume-capture")) {
    permissionGuideManager.open("intro");
  } else if (!initialAppPrefs.silentMenuBarOnLaunch) {
    showStudioWindow();
  }

  // Warm macOS Swift native helper in background so first window-snap & Vision OCR are instant
  void nativeBridge.ensureReady().then((ready) => {
    if (ready) {
      notifyStudioHistoryChanged();
    }
  });

  // Lazily backfill OCR search text for recent unindexed static screenshots after startup idle delay
  backgroundOcrQueue.scheduleBackfill(() => {
    if (!nativeBridge.isOcrAvailable()) {
      return [];
    }
    return selectOcrBackfillCandidates(libraryStore.listItems());
  });

  appTray = createAppTray(
    {
      onCapture: (mode, initialAction) => void startCapture(mode, initialAction),
      onRepeatLast: () => void repeatLastCapture(),
      onDelayedCapture: (delaySeconds) => void startDelayedCapture(delaySeconds, "area", "default"),
      onCancelDelayedCapture: () => {
        captureDelayController.cancel();
      },
      onStartRecording: () => void recordingManager.handleRecordHotkey(),
      onStopRecording: () => void recordingManager.stop(),
      onTogglePauseRecording: () => {
        const phase = recordingManager.getStateSnapshot().phase;
        if (phase === "paused") {
          void recordingManager.resume();
        } else if (phase === "recording") {
          void recordingManager.pause("user");
        }
      },
      onDiscardRecording: () => void recordingManager.discard(false),
      onResumeArranging: () => void recordingManager.resumeFromArranging(),
      onCancelArranging: () => void recordingManager.cancelArranging(),
      onTogglePins: () => {
        pinManager.toggleAllVisibility();
      },
      onPinClipboard: () => {
        void pinClipboardImage();
      },
      onReopenLastClosedPin: () => {
        void reopenLastClosedPin();
      },
      onCloseAllPins: () => {
        pinManager.closeAll();
        recordingManager.refreshExclusions();
      },
      onTogglePinClickThrough: () => {
        pinManager.toggleActiveClickThrough();
      },
      onUnlockAllPinClickThrough: () => {
        pinManager.unlockAllClickThrough();
      },
      onOpenStudio: () => {
        showStudioWindow();
      },
      onOpenSettings: () => {
        settingsWindowManager.open();
      },
      onQuit: () => {
        isQuitting = true;
        app.quit();
      },
    },
    initialAppPrefs.hotkeys,
  );
  registerShortcuts();

  if (app.isPackaged) {
    try {
      app.setAsDefaultProtocolClient("snap");
    } catch {
      // Ignore registration errors on restricted environments
    }
  }
  const startupSnapUrl = extractSnapUrlFromArgv(process.argv);
  if (startupSnapUrl) {
    integrationsController.enqueuePendingUrl(startupSnapUrl);
  }
  await integrationsController.start();
  integrationsReady = true;
  await integrationsController.flushPendingUrls();

  app.on("activate", () => {
    if (permissionGuideManager.isOpen()) {
      permissionGuideManager.focus();
      return;
    }
    showStudioWindow();
  });
});

app.on("before-quit", (event) => {
  isQuitting = true;
  if (!quitFlushCompleted && (recordingManager.isBusy() || recordingManager.isMicTestActive())) {
    event.preventDefault();
    if (!quitFlushInProgress) {
      quitFlushInProgress = true;
      void recordingManager
        .flushForQuit(3_000)
        .then((result) => {
          quitFlushInProgress = false;
          if (result.ok && !result.remainingProcesses && !recordingManager.isBusy()) {
            quitFlushCompleted = true;
            cleanupAllResources();
            app.exit(0);
            return;
          }
          isQuitting = false;
          quitFlushCompleted = false;
        })
        .catch(() => {
          quitFlushInProgress = false;
          isQuitting = false;
          quitFlushCompleted = false;
        });
    }
    return;
  }

  cleanupAllResources();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin" && !appTray) {
    app.quit();
  }
});
