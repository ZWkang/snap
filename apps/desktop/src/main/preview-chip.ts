import { fileURLToPath } from "node:url";
import { isVideoAsset, RECORDING_LIMITS } from "@snap/core";
import { app, BrowserWindow, nativeImage, screen } from "electron";
import {
  IPC_CHANNELS,
  type PreviewChipPayload,
  type VideoExportProgressPayload,
} from "../shared/ipc";
import { createAppDragIcon } from "./icons";
import { getWindowCgWindowId } from "./recording/window-id";
import { isIsoBmffVideoHeader } from "./studio-window-helpers";

const CHIP_WIDTH = 280;
const CHIP_HEIGHT = 212;
const CHIP_INSET = 16;
const DRAG_ICON_WIDTH = 96;
const IMAGE_CHIP_FALLBACK_DISMISS_MS = 4_500;
const VIDEO_CHIP_FALLBACK_DISMISS_MS = RECORDING_LIMITS.previewChipDurationMs + 1_000;

function computeChipPosition(): { readonly x: number; readonly y: number } {
  const cursorPoint = screen.getCursorScreenPoint();
  const workArea = screen.getDisplayNearestPoint(cursorPoint).workArea;
  const x = Math.round(workArea.x + workArea.width - CHIP_WIDTH - CHIP_INSET);
  const y = Math.round(workArea.y + workArea.height - CHIP_HEIGHT - CHIP_INSET);
  return { x, y };
}

function loadPreviewRenderer(win: BrowserWindow): void {
  const rendererUrl = process.env.ELECTRON_RENDERER_URL;
  const fallbackFile = fileURLToPath(new URL("../renderer/preview.html", import.meta.url));
  if (!app.isPackaged && rendererUrl) {
    const previewUrl = new URL(
      "preview.html",
      rendererUrl.endsWith("/") ? rendererUrl : `${rendererUrl}/`,
    );
    void win.loadURL(previewUrl.toString()).catch(() => {
      if (!win.isDestroyed()) {
        void win.loadFile(fallbackFile);
      }
    });
  } else {
    void win.loadFile(fallbackFile);
  }
}

export class PreviewChipManager {
  private window: BrowserWindow | null = null;
  private loaded = false;
  private hydrated = false;
  private pendingPayload: PreviewChipPayload | null = null;
  private activePayload: PreviewChipPayload | null = null;
  private fallbackDismissTimer: ReturnType<typeof setTimeout> | null = null;

  show(payload: PreviewChipPayload): void {
    const win = this.getOrCreateWindow();
    const pos = computeChipPosition();
    win.setBounds({ x: pos.x, y: pos.y, width: CHIP_WIDTH, height: CHIP_HEIGHT }, false);

    this.clearFallbackTimer();
    const normalizedPayload = this.normalizePayload(payload);
    this.activePayload = normalizedPayload;

    // Watchdog: if the preview renderer fails to hydrate/dismiss within fallback window, auto-hide
    const fallbackMs = this.getDefaultDisplayDurationMs(normalizedPayload);
    if (fallbackMs > 0) {
      this.fallbackDismissTimer = setTimeout(() => {
        if (!this.hydrated) {
          this.dismiss();
        }
      }, fallbackMs + 2_500);
    }

    if (!this.loaded) {
      this.pendingPayload = normalizedPayload;
      return;
    }

    this.pendingPayload = null;
    win.webContents.send(IPC_CHANNELS.previewShow, normalizedPayload);
    if (process.platform === "darwin") {
      win.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
      win.setAlwaysOnTop(true, "floating", 1);
    } else {
      win.setAlwaysOnTop(true, "floating");
    }
    win.showInactive();
  }

  getActivePayload(): PreviewChipPayload | null {
    this.hydrated = true;
    this.loaded = true;
    this.clearFallbackTimer();
    return this.activePayload ?? this.pendingPayload;
  }

  dismiss(): void {
    this.clearFallbackTimer();
    this.pendingPayload = null;
    this.activePayload = null;
    if (this.window && !this.window.isDestroyed()) {
      this.window.hide();
    }
  }

  pushExportProgress(event: VideoExportProgressPayload): void {
    if (this.loaded && this.window && !this.window.isDestroyed()) {
      this.window.webContents.send(IPC_CHANNELS.studioExportProgress, event);
    }
  }

  /**
   * Starts native macOS file drag. Callers MUST pass image bytes (e.g. poster.jpg for videos/GIFs),
   * never an MP4 video buffer. Guards against MP4 headers and falls back safely to the app icon.
   */
  startNativeDrag(filePath: string, iconBuffer: Buffer | null): void {
    if (!filePath || !this.window || this.window.isDestroyed()) {
      return;
    }

    let baseIcon =
      iconBuffer && iconBuffer.byteLength > 0 && !isIsoBmffVideoHeader(iconBuffer)
        ? nativeImage.createFromBuffer(iconBuffer)
        : nativeImage.createEmpty();

    if (baseIcon.isEmpty()) {
      baseIcon = createAppDragIcon();
    }
    if (baseIcon.isEmpty()) {
      return;
    }

    const icon = baseIcon.resize({ width: DRAG_ICON_WIDTH });
    this.window.webContents.startDrag({
      file: filePath,
      icon,
    });
  }

  getWindowId(): number | null {
    return getWindowCgWindowId(this.window);
  }

  getDefaultDisplayDurationMs(payload: PreviewChipPayload): number {
    if (payload.finalizingJob) {
      return 0;
    }
    return isVideoAsset(payload.mediaKind ?? payload.item.mediaKind)
      ? VIDEO_CHIP_FALLBACK_DISMISS_MS
      : IMAGE_CHIP_FALLBACK_DISMISS_MS;
  }

  destroy(): void {
    this.clearFallbackTimer();
    this.pendingPayload = null;
    this.activePayload = null;
    this.loaded = false;
    this.hydrated = false;
    if (this.window && !this.window.isDestroyed()) {
      this.window.destroy();
    }
    this.window = null;
  }

  private normalizePayload(payload: PreviewChipPayload): PreviewChipPayload {
    const videoLike = isVideoAsset(payload.mediaKind ?? payload.item.mediaKind);
    return {
      ...payload,
      mediaKind: payload.mediaKind ?? payload.item.mediaKind ?? (videoLike ? "video" : "image"),
      ...(videoLike
        ? {
            posterUrl: payload.posterUrl ?? payload.item.posterUrl ?? payload.item.imageUrl,
            mediaUrl: payload.mediaUrl ?? payload.item.mediaUrl,
            durationMs: payload.durationMs ?? payload.item.durationMs,
          }
        : {}),
    };
  }

  private clearFallbackTimer(): void {
    if (this.fallbackDismissTimer !== null) {
      clearTimeout(this.fallbackDismissTimer);
      this.fallbackDismissTimer = null;
    }
  }

  private getOrCreateWindow(): BrowserWindow {
    if (this.window && !this.window.isDestroyed()) {
      return this.window;
    }

    const pos = computeChipPosition();
    const win = new BrowserWindow({
      x: pos.x,
      y: pos.y,
      width: CHIP_WIDTH,
      height: CHIP_HEIGHT,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      focusable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      hasShadow: false,
      acceptFirstMouse: true,
      show: false,
      webPreferences: {
        preload: fileURLToPath(new URL("../preload/index.cjs", import.meta.url)),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    if (process.platform === "darwin") {
      win.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
      win.setAlwaysOnTop(true, "floating", 1);
    } else {
      win.setAlwaysOnTop(true, "floating");
    }

    this.loaded = false;
    this.hydrated = false;
    this.window = win;

    win.webContents.once("did-finish-load", () => {
      if (win.isDestroyed() || this.window !== win) return;
      this.loaded = true;
      const queued = this.pendingPayload;
      if (!queued) return;
      this.pendingPayload = null;
      const latestPos = computeChipPosition();
      win.setBounds(
        { x: latestPos.x, y: latestPos.y, width: CHIP_WIDTH, height: CHIP_HEIGHT },
        false,
      );
      win.webContents.send(IPC_CHANNELS.previewShow, queued);
      win.showInactive();
    });

    win.webContents.on("render-process-gone", () => {
      if (this.window !== win) return;
      this.clearFallbackTimer();
      this.window = null;
      this.loaded = false;
      this.hydrated = false;
      this.pendingPayload = null;
      this.activePayload = null;
      if (!win.isDestroyed()) {
        win.destroy();
      }
    });

    win.on("closed", () => {
      if (this.window === win) {
        this.clearFallbackTimer();
        this.window = null;
        this.loaded = false;
        this.hydrated = false;
        this.pendingPayload = null;
        this.activePayload = null;
      }
    });

    loadPreviewRenderer(win);
    return win;
  }
}
