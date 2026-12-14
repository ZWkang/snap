import { fileURLToPath } from "node:url";
import { app, BrowserWindow, nativeImage, screen } from "electron";
import { IPC_CHANNELS, type PreviewChipPayload } from "../shared/ipc";

const CHIP_WIDTH = 280;
const CHIP_HEIGHT = 212;
const CHIP_INSET = 16;
const DRAG_ICON_WIDTH = 96;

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
  private pendingPayload: PreviewChipPayload | null = null;

  show(payload: PreviewChipPayload): void {
    const win = this.getOrCreateWindow();
    const pos = computeChipPosition();
    win.setBounds({ x: pos.x, y: pos.y, width: CHIP_WIDTH, height: CHIP_HEIGHT }, false);

    if (!this.loaded) {
      this.pendingPayload = payload;
      return;
    }

    this.pendingPayload = null;
    win.webContents.send(IPC_CHANNELS.previewShow, payload);
    if (process.platform === "darwin") {
      win.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
      win.setAlwaysOnTop(true, "floating", 1);
    }
    win.showInactive();
  }

  dismiss(): void {
    this.pendingPayload = null;
    if (this.window && !this.window.isDestroyed()) {
      this.window.hide();
    }
  }

  startNativeDrag(filePath: string, iconBuffer: Buffer): void {
    if (!filePath || !this.window || this.window.isDestroyed()) {
      return;
    }
    const baseIcon = nativeImage.createFromBuffer(iconBuffer);
    if (baseIcon.isEmpty()) {
      return;
    }
    const icon = baseIcon.resize({ width: DRAG_ICON_WIDTH });
    this.window.webContents.startDrag({
      file: filePath,
      icon,
    });
  }

  destroy(): void {
    this.pendingPayload = null;
    this.loaded = false;
    if (this.window && !this.window.isDestroyed()) {
      this.window.destroy();
    }
    this.window = null;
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
    }

    this.loaded = false;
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

    win.on("closed", () => {
      if (this.window === win) {
        this.window = null;
        this.loaded = false;
        this.pendingPayload = null;
      }
    });

    loadPreviewRenderer(win);
    return win;
  }
}
