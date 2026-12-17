import { fileURLToPath } from "node:url";
import { placeExternalHud, type Rect, type Size } from "@snap/core";
import { app, BrowserWindow, screen, type WebContents } from "electron";
import { IPC_CHANNELS, type ScrollCaptureStateSnapshot } from "../../shared/ipc";
import { collectCgWindowIds } from "../recording/window-id";
import { clampHudRectToNearestDisplay } from "../studio-window-helpers";
import { computeScrollBorderBounds } from "./geometry";

export { computeScrollBorderBounds };

const EDGE_MARGIN_PX = 12;
const HUD_GAP_PX = 10;

export const SCROLL_HUD_SIZE: Size = { width: 600, height: 48 };

const BORDER_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    background: transparent;
    overflow: hidden;
    pointer-events: none;
    user-select: none;
  }
  .frame {
    position: fixed;
    inset: 0;
    box-sizing: border-box;
    border: 2px solid rgba(16, 185, 129, 0.92);
    box-shadow: inset 0 0 0 1px rgba(0, 0, 0, 0.45);
    border-radius: 2px;
  }
</style>
</head>
<body><div class="frame"></div></body>
</html>`;

const BORDER_DATA_URL = `data:text/html;charset=utf-8,${encodeURIComponent(BORDER_HTML)}`;

function loadScrollHudRenderer(win: BrowserWindow): void {
  const rendererUrl = process.env.ELECTRON_RENDERER_URL;
  const fallbackFile = fileURLToPath(new URL("../renderer/scroll-hud.html", import.meta.url));
  if (!app.isPackaged && rendererUrl) {
    const targetUrl = new URL(
      "scroll-hud.html",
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

function applyFloatingWindowBehavior(win: BrowserWindow, ignoreMouse: boolean): void {
  if (ignoreMouse) {
    win.setIgnoreMouseEvents(true);
  }
  win.setAlwaysOnTop(true, "screen-saver", 1);
  if (process.platform === "darwin") {
    win.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
    // NSWindowSharingNone excludes the floating border and HUD from macOS screencapture / desktopCapturer
    win.setContentProtection(true);
  } else if (process.platform === "win32") {
    win.setContentProtection(true);
  }
}

function getAllDisplayWorkAreas(): readonly Rect[] {
  const displays = screen.getAllDisplays();
  if (displays.length === 0) {
    return [{ x: 0, y: 0, width: 1440, height: 900 }];
  }
  return displays.map((d) => d.workArea);
}

function resolveDisplayWorkArea(targetGlobalRect: Rect): Rect {
  try {
    const display = screen.getDisplayMatching({
      x: Math.round(targetGlobalRect.x),
      y: Math.round(targetGlobalRect.y),
      width: Math.max(1, Math.round(targetGlobalRect.width)),
      height: Math.max(1, Math.round(targetGlobalRect.height)),
    });
    return display.workArea;
  } catch {
    return getAllDisplayWorkAreas()[0] ?? { x: 0, y: 0, width: 1440, height: 900 };
  }
}

interface DragAnchor {
  readonly windowX: number;
  readonly windowY: number;
  readonly cursorX: number;
  readonly cursorY: number;
}

export interface ScrollCaptureHudControllerOptions {
  readonly onHudTerminated?: () => void;
}

/**
 * Manages the click-through outset region border and the external floating
 * Scroll Capture HUD bar (strictly outside the captured region, AP-07/08/09).
 */
export class ScrollCaptureHudController {
  private readonly onHudTerminated?: () => void;
  private borderWindow: BrowserWindow | null = null;
  private hudWindow: BrowserWindow | null = null;
  private hudLoaded = false;
  private visible = false;
  private pendingState: ScrollCaptureStateSnapshot | null = null;
  private hudBounds: Rect = {
    x: 0,
    y: 0,
    width: SCROLL_HUD_SIZE.width,
    height: SCROLL_HUD_SIZE.height,
  };
  private dragAnchor: DragAnchor | null = null;

  constructor(options: ScrollCaptureHudControllerOptions = {}) {
    this.onHudTerminated = options.onHudTerminated;
  }

  show(targetGlobalRect: Rect, snapshot: ScrollCaptureStateSnapshot, displayWorkArea?: Rect): void {
    this.dragAnchor = null;
    this.visible = true;

    const borderBounds = computeScrollBorderBounds(targetGlobalRect);
    const borderWin = this.getOrCreateBorderWindow(borderBounds);
    borderWin.setBounds(borderBounds, false);
    applyFloatingWindowBehavior(borderWin, true);
    borderWin.showInactive();

    const workArea = displayWorkArea ?? resolveDisplayWorkArea(targetGlobalRect);
    const placed = placeExternalHud(targetGlobalRect, SCROLL_HUD_SIZE, workArea, {
      margin: EDGE_MARGIN_PX,
      gap: HUD_GAP_PX,
      fullscreenThreshold: 0.85,
      allowFullscreenBottomCenter: false,
      topRightInset: { x: EDGE_MARGIN_PX, y: EDGE_MARGIN_PX },
    });
    const nextHudBounds = clampHudRectToNearestDisplay(
      {
        x: Math.round(placed.x),
        y: Math.round(placed.y),
        width: SCROLL_HUD_SIZE.width,
        height: SCROLL_HUD_SIZE.height,
      },
      getAllDisplayWorkAreas(),
      { margin: EDGE_MARGIN_PX },
    );
    this.hudBounds = nextHudBounds;

    const hudWin = this.getOrCreateHudWindow(nextHudBounds);
    hudWin.setBounds(nextHudBounds, false);
    applyFloatingWindowBehavior(hudWin, false);
    this.pushState(snapshot);
    hudWin.showInactive();
  }

  pushState(snapshot: ScrollCaptureStateSnapshot): void {
    this.pendingState = snapshot;
    if (this.hudLoaded && this.hudWindow && !this.hudWindow.isDestroyed()) {
      this.hudWindow.webContents.send(IPC_CHANNELS.scrollCaptureStateChanged, snapshot);
    }
  }

  hide(): void {
    this.visible = false;
    this.dragAnchor = null;
    if (this.borderWindow && !this.borderWindow.isDestroyed()) {
      this.borderWindow.hide();
    }
    if (this.hudWindow && !this.hudWindow.isDestroyed()) {
      this.hudWindow.hide();
    }
  }

  isVisible(): boolean {
    return (
      this.visible &&
      this.hudWindow !== null &&
      !this.hudWindow.isDestroyed() &&
      this.hudWindow.isVisible()
    );
  }

  isHudWebContents(sender: WebContents): boolean {
    return (
      this.hudWindow !== null &&
      !this.hudWindow.isDestroyed() &&
      this.hudWindow.webContents.id === sender.id
    );
  }

  startHudDrag(): void {
    if (!this.visible || !this.hudWindow || this.hudWindow.isDestroyed()) return;
    const cursor = screen.getCursorScreenPoint();
    this.dragAnchor = {
      windowX: this.hudBounds.x,
      windowY: this.hudBounds.y,
      cursorX: cursor.x,
      cursorY: cursor.y,
    };
  }

  moveHudDrag(): void {
    if (!this.visible || !this.hudWindow || this.hudWindow.isDestroyed() || !this.dragAnchor) {
      return;
    }
    const cursor = screen.getCursorScreenPoint();

    const deltaX = Math.round(cursor.x - this.dragAnchor.cursorX);
    const deltaY = Math.round(cursor.y - this.dragAnchor.cursorY);
    const clamped = clampHudRectToNearestDisplay(
      {
        x: Math.round(this.dragAnchor.windowX + deltaX),
        y: Math.round(this.dragAnchor.windowY + deltaY),
        width: SCROLL_HUD_SIZE.width,
        height: SCROLL_HUD_SIZE.height,
      },
      getAllDisplayWorkAreas(),
      { margin: EDGE_MARGIN_PX },
    );

    if (clamped.x === this.hudBounds.x && clamped.y === this.hudBounds.y) {
      return;
    }

    this.hudBounds = clamped;
    this.hudWindow.setBounds(clamped, false);
  }

  endHudDrag(): void {
    this.dragAnchor = null;
  }

  reclampToDisplays(): void {
    if (!this.visible || !this.hudWindow || this.hudWindow.isDestroyed()) return;
    const clamped = clampHudRectToNearestDisplay(this.hudBounds, getAllDisplayWorkAreas(), {
      margin: EDGE_MARGIN_PX,
    });
    this.hudBounds = clamped;
    this.hudWindow.setBounds(clamped, false);
  }

  getExcludedWindowIds(): readonly number[] {
    return collectCgWindowIds([this.borderWindow, this.hudWindow]);
  }

  destroy(): void {
    this.visible = false;
    this.dragAnchor = null;
    this.pendingState = null;
    this.hudLoaded = false;

    if (this.borderWindow && !this.borderWindow.isDestroyed()) {
      this.borderWindow.destroy();
    }
    this.borderWindow = null;

    if (this.hudWindow && !this.hudWindow.isDestroyed()) {
      this.hudWindow.destroy();
    }
    this.hudWindow = null;
  }

  private getOrCreateBorderWindow(initialBounds: Rect): BrowserWindow {
    if (this.borderWindow && !this.borderWindow.isDestroyed()) {
      return this.borderWindow;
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
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    applyFloatingWindowBehavior(win, true);
    this.borderWindow = win;

    win.webContents.on("render-process-gone", () => {
      if (this.borderWindow === win) {
        this.borderWindow = null;
      }
      if (!win.isDestroyed()) {
        win.destroy();
      }
    });

    win.on("closed", () => {
      if (this.borderWindow === win) {
        this.borderWindow = null;
      }
    });

    void win.loadURL(BORDER_DATA_URL);
    return win;
  }

  private getOrCreateHudWindow(initialBounds: Rect): BrowserWindow {
    if (this.hudWindow && !this.hudWindow.isDestroyed()) {
      return this.hudWindow;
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
      movable: false,
      hasShadow: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      ...(process.platform === "darwin" ? { hiddenInMissionControl: true } : {}),
      show: false,
      webPreferences: {
        preload: fileURLToPath(new URL("../preload/index.cjs", import.meta.url)),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    applyFloatingWindowBehavior(win, false);
    this.hudLoaded = false;
    this.hudWindow = win;

    win.webContents.on("did-start-loading", () => {
      if (this.hudWindow === win) {
        this.hudLoaded = false;
      }
    });

    win.webContents.on("did-finish-load", () => {
      if (win.isDestroyed() || this.hudWindow !== win) return;
      this.hudLoaded = true;
      if (this.pendingState) {
        win.webContents.send(IPC_CHANNELS.scrollCaptureStateChanged, this.pendingState);
      }
    });

    win.webContents.on("render-process-gone", () => {
      const wasVisible = this.visible && this.hudWindow === win;
      if (this.hudWindow === win) {
        this.hudWindow = null;
        this.hudLoaded = false;
        this.visible = false;
        this.dragAnchor = null;
      }
      if (!win.isDestroyed()) {
        win.destroy();
      }
      if (wasVisible) {
        if (this.borderWindow && !this.borderWindow.isDestroyed()) {
          this.borderWindow.hide();
        }
        this.onHudTerminated?.();
      }
    });

    win.on("closed", () => {
      const wasVisible = this.visible && this.hudWindow === win;
      if (this.hudWindow === win) {
        this.hudWindow = null;
        this.hudLoaded = false;
        this.visible = false;
        this.dragAnchor = null;
      }
      if (wasVisible) {
        if (this.borderWindow && !this.borderWindow.isDestroyed()) {
          this.borderWindow.hide();
        }
        this.onHudTerminated?.();
      }
    });

    loadScrollHudRenderer(win);
    return win;
  }
}
