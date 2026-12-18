import { fileURLToPath } from "node:url";
import type { Rect } from "@snap/core";
import { app, BrowserWindow } from "electron";
import {
  IPC_CHANNELS,
  type RecordingClickPayload,
  type RecordingKeystrokePayload,
  type RecordingStateSnapshot,
} from "../../shared/ipc";
import { getWindowCgWindowId } from "./window-id";

const BORDER_OUTSET_PX = 3;

function loadBorderRenderer(win: BrowserWindow): void {
  const rendererUrl = process.env.ELECTRON_RENDERER_URL;
  const fallbackFile = fileURLToPath(new URL("../renderer/recording-border.html", import.meta.url));
  if (!app.isPackaged && rendererUrl) {
    const targetUrl = new URL(
      "recording-border.html",
      rendererUrl.endsWith("/") ? rendererUrl : `${rendererUrl}/`,
    );
    void win.loadURL(targetUrl.toString()).catch(() => {
      if (!win.isDestroyed()) {
        void win.loadFile(fallbackFile);
      }
    });
  } else {
    void win.loadFile(fallbackFile);
  }
}

function applyBorderWindowBehavior(win: BrowserWindow): void {
  win.setIgnoreMouseEvents(true);
  win.setAlwaysOnTop(true, "screen-saver", 1);
  if (process.platform === "darwin") {
    win.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
  } else if (process.platform === "win32") {
    win.setContentProtection(true);
  }
}

export function computeOutsetBorderBounds(regionGlobalRect: Rect): Rect {
  return {
    x: Math.round(regionGlobalRect.x - BORDER_OUTSET_PX),
    y: Math.round(regionGlobalRect.y - BORDER_OUTSET_PX),
    width: Math.max(
      BORDER_OUTSET_PX * 2 + 16,
      Math.round(regionGlobalRect.width + BORDER_OUTSET_PX * 2),
    ),
    height: Math.max(
      BORDER_OUTSET_PX * 2 + 16,
      Math.round(regionGlobalRect.height + BORDER_OUTSET_PX * 2),
    ),
  };
}

export class RecordingBorderWindow {
  private window: BrowserWindow | null = null;
  private loaded = false;
  private pendingState: RecordingStateSnapshot | null = null;

  showForRegion(regionGlobalRect: Rect, snapshot?: RecordingStateSnapshot): void {
    const isFullscreen = snapshot?.target?.kind === "fullscreen";
    const bounds = isFullscreen
      ? {
          x: Math.round(regionGlobalRect.x),
          y: Math.round(regionGlobalRect.y),
          width: Math.max(16, Math.round(regionGlobalRect.width)),
          height: Math.max(16, Math.round(regionGlobalRect.height)),
        }
      : computeOutsetBorderBounds(regionGlobalRect);
    const win = this.getOrCreateWindow(bounds);
    win.setBounds(bounds, false);
    applyBorderWindowBehavior(win);

    if (snapshot) {
      this.pushState(snapshot);
    }

    win.showInactive();
  }

  pushState(snapshot: RecordingStateSnapshot): void {
    this.pendingState = snapshot;
    if (this.loaded && this.window && !this.window.isDestroyed()) {
      this.window.webContents.send(IPC_CHANNELS.recordingStateChanged, snapshot);
    }
  }

  pushKeystroke(payload: RecordingKeystrokePayload): void {
    if (this.loaded && this.window && !this.window.isDestroyed()) {
      this.window.webContents.send(IPC_CHANNELS.recordingKeystroke, payload);
    }
  }

  pushClick(payload: RecordingClickPayload): void {
    if (this.loaded && this.window && !this.window.isDestroyed()) {
      this.window.webContents.send(IPC_CHANNELS.recordingClick, payload);
    }
  }

  hide(): void {
    if (this.window && !this.window.isDestroyed()) {
      this.window.hide();
    }
  }

  getWindowId(): number | null {
    return getWindowCgWindowId(this.window);
  }

  destroy(): void {
    this.pendingState = null;
    this.loaded = false;
    if (this.window && !this.window.isDestroyed()) {
      this.window.destroy();
    }
    this.window = null;
  }

  private getOrCreateWindow(initialBounds: Rect): BrowserWindow {
    if (this.window && !this.window.isDestroyed()) {
      return this.window;
    }

    const win = new BrowserWindow({
      x: initialBounds.x,
      y: initialBounds.y,
      width: initialBounds.width,
      height: initialBounds.height,
      ...(process.platform === "darwin" ? { type: "panel" as const } : {}),
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      focusable: false,
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      ...(process.platform === "darwin"
        ? {
            enableLargerThanScreen: true,
            hiddenInMissionControl: true,
          }
        : {}),
      show: false,
      webPreferences: {
        preload: fileURLToPath(new URL("../preload/index.cjs", import.meta.url)),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    applyBorderWindowBehavior(win);

    this.loaded = false;
    this.window = win;

    win.webContents.once("did-finish-load", () => {
      if (win.isDestroyed() || this.window !== win) return;
      this.loaded = true;
      if (this.pendingState) {
        win.webContents.send(IPC_CHANNELS.recordingStateChanged, this.pendingState);
      }
    });

    win.webContents.on("render-process-gone", () => {
      if (this.window === win) {
        this.window = null;
        this.loaded = false;
      }
      if (!win.isDestroyed()) {
        win.destroy();
      }
    });

    win.on("closed", () => {
      if (this.window === win) {
        this.window = null;
        this.loaded = false;
      }
    });

    loadBorderRenderer(win);
    return win;
  }
}
