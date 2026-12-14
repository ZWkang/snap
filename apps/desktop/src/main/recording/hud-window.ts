import { fileURLToPath } from "node:url";
import { placeExternalHud, RECORDING_LIMITS, type Rect, type Size } from "@snap/core";
import { app, BrowserWindow, screen } from "electron";
import {
  IPC_CHANNELS,
  type RecordingMeterPayload,
  type RecordingStateSnapshot,
  type RecordingToastPayload,
} from "../../shared/ipc";
import { getWindowCgWindowId } from "./window-id";

const ARRANGING_HUD_SIZE: Size = { width: 320, height: 44 };
const REGION_HUD_SIZE: Size = { width: 436, height: 44 };
const FULLSCREEN_PILL_SIZE: Size = { width: 216, height: 40 };
const COLLAPSED_PILL_SIZE: Size = { width: 68, height: 34 };
const TOAST_MIN_WIDTH = 340;
const TOAST_EXTRA_HEIGHT = 84;
const EDGE_MARGIN_PX = 12;
const REGION_HUD_GAP_PX = 10;

type HudDisplayMode = "hidden" | "arranging" | "region" | "fullscreen-pill" | "collapsed";

function loadHudRenderer(win: BrowserWindow): void {
  const rendererUrl = process.env.ELECTRON_RENDERER_URL;
  const fallbackFile = fileURLToPath(new URL("../renderer/recording-hud.html", import.meta.url));
  if (!app.isPackaged && rendererUrl) {
    const targetUrl = new URL(
      "recording-hud.html",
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

function applyHudWindowBehavior(win: BrowserWindow): void {
  win.setAlwaysOnTop(true, "screen-saver", 1);
  if (process.platform === "darwin") {
    win.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
  }
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

function getVirtualDesktopBounds(): Rect {
  const displays = screen.getAllDisplays();
  if (displays.length === 0) {
    return { x: 0, y: 0, width: 1440, height: 900 };
  }
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const display of displays) {
    const area = display.workArea;
    if (area.x < minX) minX = area.x;
    if (area.y < minY) minY = area.y;
    if (area.x + area.width > maxX) maxX = area.x + area.width;
    if (area.y + area.height > maxY) maxY = area.y + area.height;
  }
  return {
    x: Math.round(minX),
    y: Math.round(minY),
    width: Math.max(1, Math.round(maxX - minX)),
    height: Math.max(1, Math.round(maxY - minY)),
  };
}

function computeTopRightBounds(size: Size, workArea: Rect): Rect {
  const maxX = workArea.x + workArea.width - size.width - EDGE_MARGIN_PX;
  const minX = workArea.x + EDGE_MARGIN_PX;
  const x = Math.round(clamp(maxX, minX, Math.max(minX, maxX)));
  const y = Math.round(workArea.y + EDGE_MARGIN_PX);
  return { x, y, width: size.width, height: size.height };
}

function isLargeCoverage(targetRect: Rect | null, workArea: Rect): boolean {
  if (!targetRect) return true;
  const area = Math.max(1, workArea.width * workArea.height);
  const left = Math.max(targetRect.x, workArea.x);
  const top = Math.max(targetRect.y, workArea.y);
  const right = Math.min(targetRect.x + targetRect.width, workArea.x + workArea.width);
  const bottom = Math.min(targetRect.y + targetRect.height, workArea.y + workArea.height);
  const clippedArea = Math.max(0, right - left) * Math.max(0, bottom - top);
  return clippedArea / area >= RECORDING_LIMITS.fullscreenAreaThreshold;
}

function needsPersistentBanner(snapshot: RecordingStateSnapshot | null, nowMs: number): boolean {
  if (!snapshot) return false;
  if (snapshot.phase !== "recording" && snapshot.phase !== "paused") {
    return false;
  }
  if (snapshot.pauseReason === "space-changed") {
    return true;
  }
  return snapshot.discardConfirmExpiresAtMs !== null && snapshot.discardConfirmExpiresAtMs > nowMs;
}

export class RecordingHudWindow {
  private window: BrowserWindow | null = null;
  private loaded = false;
  private mode: HudDisplayMode = "hidden";
  private baseBounds: Rect = {
    x: 0,
    y: 0,
    width: REGION_HUD_SIZE.width,
    height: REGION_HUD_SIZE.height,
  };
  private currentBounds: Rect = {
    x: 0,
    y: 0,
    width: REGION_HUD_SIZE.width,
    height: REGION_HUD_SIZE.height,
  };
  private userDragged = false;
  private activeToastTimer: ReturnType<typeof setTimeout> | null = null;
  private discardBannerTimer: ReturnType<typeof setTimeout> | null = null;
  private hasActiveToast = false;
  private hasPersistentBanner = false;
  private pendingState: RecordingStateSnapshot | null = null;
  private pendingToast: RecordingToastPayload | null = null;

  showForArranging(snapshot: RecordingStateSnapshot, displayWorkArea: Rect): void {
    this.mode = "arranging";
    this.userDragged = false;
    this.clearToastExpansion();
    const bounds = computeTopRightBounds(ARRANGING_HUD_SIZE, displayWorkArea);
    this.applyFixedBounds(bounds, true);
    this.pushState(snapshot);
    this.showWindowInactive();
  }

  showForRecording(
    snapshot: RecordingStateSnapshot,
    targetGlobalRect: Rect | null,
    displayWorkArea: Rect,
    resetPosition = false,
  ): void {
    if (resetPosition) {
      this.userDragged = false;
    }

    const nextMode = this.resolveRecordingMode(snapshot, targetGlobalRect, displayWorkArea);
    const nextSize = this.sizeForMode(nextMode);
    const bounds = this.computeBoundsForMode(
      nextMode,
      nextSize,
      targetGlobalRect,
      displayWorkArea,
      !resetPosition && this.userDragged,
    );

    this.mode = nextMode;
    this.applyFixedBounds(bounds, true);
    this.pushState(snapshot);
    this.showWindowInactive();
  }

  updateCollapsed(
    collapsed: boolean,
    snapshot: RecordingStateSnapshot,
    targetGlobalRect: Rect | null,
    displayWorkArea: Rect,
  ): void {
    const nextSnapshot: RecordingStateSnapshot = {
      ...snapshot,
      hudCollapsed: collapsed,
    };
    const nextMode = this.resolveRecordingMode(nextSnapshot, targetGlobalRect, displayWorkArea);
    const nextSize = this.sizeForMode(nextMode);
    const bounds = this.computeBoundsForMode(
      nextMode,
      nextSize,
      targetGlobalRect,
      displayWorkArea,
      this.userDragged,
    );

    this.mode = nextMode;
    this.applyFixedBounds(bounds, true);
    this.pushState(nextSnapshot);
  }

  /**
   * Moves the HUD by logical pointer delta using fixed width & height `setBounds`
   * to prevent mixed-DPI drift on multi-monitor macOS setups.
   */
  moveBy(dx: number, dy: number): void {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    if (!this.window || this.window.isDestroyed() || this.mode === "hidden") return;

    const desktop = getVirtualDesktopBounds();
    const width = this.currentBounds.width;
    const height = this.currentBounds.height;
    const minX = desktop.x - Math.floor(width * 0.5);
    const maxX = desktop.x + desktop.width - Math.ceil(width * 0.5);
    const minY = desktop.y;
    const maxY = desktop.y + desktop.height - Math.min(height, 36);

    const nextX = Math.round(clamp(this.currentBounds.x + dx, minX, Math.max(minX, maxX)));
    const nextY = Math.round(clamp(this.currentBounds.y + dy, minY, Math.max(minY, maxY)));
    const deltaX = nextX - this.currentBounds.x;
    const deltaY = nextY - this.currentBounds.y;

    this.userDragged = true;
    this.baseBounds = {
      ...this.baseBounds,
      x: this.baseBounds.x + deltaX,
      y: this.baseBounds.y + deltaY,
    };
    this.currentBounds = { x: nextX, y: nextY, width, height };
    this.window.setBounds({ x: nextX, y: nextY, width, height }, false);
  }

  pushState(snapshot: RecordingStateSnapshot): void {
    this.pendingState = snapshot;
    this.syncPersistentBanner(snapshot);
    if (this.loaded && this.window && !this.window.isDestroyed()) {
      this.window.webContents.send(IPC_CHANNELS.recordingStateChanged, snapshot);
    }
  }

  pushMeter(meter: RecordingMeterPayload): void {
    if (this.loaded && this.window && !this.window.isDestroyed() && this.mode !== "hidden") {
      this.window.webContents.send(IPC_CHANNELS.recordingMeter, meter);
    }
  }

  pushToast(toast: RecordingToastPayload): void {
    this.pendingToast = toast;
    if (this.mode !== "hidden" && this.window && !this.window.isDestroyed()) {
      this.expandForToast(toast.durationMs ?? 3_200);
    }
    if (this.loaded && this.window && !this.window.isDestroyed()) {
      this.window.webContents.send(IPC_CHANNELS.recordingToast, toast);
    }
  }

  hide(): void {
    this.mode = "hidden";
    this.userDragged = false;
    this.clearToastExpansion();
    this.pendingToast = null;
    if (this.window && !this.window.isDestroyed()) {
      this.window.hide();
    }
  }

  getWindowId(): number | null {
    return getWindowCgWindowId(this.window);
  }

  isVisible(): boolean {
    return (
      this.mode !== "hidden" &&
      this.window !== null &&
      !this.window.isDestroyed() &&
      this.window.isVisible()
    );
  }

  destroy(): void {
    this.mode = "hidden";
    this.userDragged = false;
    this.clearToastExpansion();
    this.pendingState = null;
    this.pendingToast = null;
    this.loaded = false;
    if (this.window && !this.window.isDestroyed()) {
      this.window.destroy();
    }
    this.window = null;
  }

  private resolveRecordingMode(
    snapshot: RecordingStateSnapshot,
    targetGlobalRect: Rect | null,
    displayWorkArea: Rect,
  ): HudDisplayMode {
    if (snapshot.hudCollapsed) {
      return "collapsed";
    }
    if (
      snapshot.target?.kind === "fullscreen" ||
      isLargeCoverage(targetGlobalRect, displayWorkArea)
    ) {
      return "fullscreen-pill";
    }
    return "region";
  }

  private sizeForMode(mode: HudDisplayMode): Size {
    switch (mode) {
      case "arranging":
        return ARRANGING_HUD_SIZE;
      case "collapsed":
        return COLLAPSED_PILL_SIZE;
      case "fullscreen-pill":
        return FULLSCREEN_PILL_SIZE;
      case "region":
      case "hidden":
        return REGION_HUD_SIZE;
    }
  }

  private computeBoundsForMode(
    mode: HudDisplayMode,
    size: Size,
    targetGlobalRect: Rect | null,
    displayWorkArea: Rect,
    keepUserAnchor: boolean,
  ): Rect {
    if (keepUserAnchor) {
      // Keep the top-right anchor stable when collapsing/expanding after a user drag
      const rightEdge = this.baseBounds.x + this.baseBounds.width;
      const candidateX = Math.round(rightEdge - size.width);
      const desktop = getVirtualDesktopBounds();
      const x = Math.round(
        clamp(
          candidateX,
          desktop.x + EDGE_MARGIN_PX,
          desktop.x + desktop.width - size.width - EDGE_MARGIN_PX,
        ),
      );
      const y = Math.round(
        clamp(
          this.baseBounds.y,
          desktop.y + EDGE_MARGIN_PX,
          desktop.y + desktop.height - size.height - EDGE_MARGIN_PX,
        ),
      );
      return { x, y, width: size.width, height: size.height };
    }

    if (
      mode === "arranging" ||
      mode === "fullscreen-pill" ||
      mode === "collapsed" ||
      !targetGlobalRect
    ) {
      return computeTopRightBounds(size, displayWorkArea);
    }

    const placed = placeExternalHud(targetGlobalRect, size, displayWorkArea, {
      margin: EDGE_MARGIN_PX,
      gap: REGION_HUD_GAP_PX,
      fullscreenThreshold: RECORDING_LIMITS.fullscreenAreaThreshold,
      allowFullscreenBottomCenter: false,
      topRightInset: { x: EDGE_MARGIN_PX, y: EDGE_MARGIN_PX },
    });

    return {
      x: Math.round(placed.x),
      y: Math.round(placed.y),
      width: size.width,
      height: size.height,
    };
  }

  private expandForToast(durationMs: number): void {
    if (this.activeToastTimer !== null) {
      clearTimeout(this.activeToastTimer);
      this.activeToastTimer = null;
    }

    this.hasActiveToast = true;
    this.applyFixedBounds(this.baseBounds, false);

    const safeDuration = Math.max(1_000, Math.min(10_000, Math.round(durationMs))) + 300;
    this.activeToastTimer = setTimeout(() => {
      this.activeToastTimer = null;
      this.hasActiveToast = false;
      if (this.mode !== "hidden") {
        this.applyFixedBounds(this.baseBounds, false);
      }
    }, safeDuration);
  }

  private clearToastExpansion(): void {
    if (this.activeToastTimer !== null) {
      clearTimeout(this.activeToastTimer);
      this.activeToastTimer = null;
    }
    if (this.discardBannerTimer !== null) {
      clearTimeout(this.discardBannerTimer);
      this.discardBannerTimer = null;
    }
    this.hasActiveToast = false;
    this.hasPersistentBanner = false;
  }

  private syncPersistentBanner(snapshot: RecordingStateSnapshot): void {
    if (this.discardBannerTimer !== null) {
      clearTimeout(this.discardBannerTimer);
      this.discardBannerTimer = null;
    }

    const nowMs = Date.now();
    const nextBanner = needsPersistentBanner(snapshot, nowMs);
    if (
      snapshot.discardConfirmExpiresAtMs !== null &&
      snapshot.discardConfirmExpiresAtMs > nowMs &&
      this.mode !== "hidden"
    ) {
      const remainingMs = Math.max(50, snapshot.discardConfirmExpiresAtMs - nowMs) + 150;
      this.discardBannerTimer = setTimeout(() => {
        this.discardBannerTimer = null;
        if (this.mode === "hidden") return;
        const stillNeedsBanner = needsPersistentBanner(this.pendingState, Date.now());
        if (stillNeedsBanner !== this.hasPersistentBanner) {
          this.hasPersistentBanner = stillNeedsBanner;
          this.applyFixedBounds(this.baseBounds, false);
        }
      }, remainingMs);
    }

    if (nextBanner !== this.hasPersistentBanner) {
      this.hasPersistentBanner = nextBanner;
      if (this.mode !== "hidden") {
        this.applyFixedBounds(this.baseBounds, false);
      }
    }
  }

  private computeExpandedBounds(base: Rect): Rect {
    const expandedWidth = Math.max(base.width, TOAST_MIN_WIDTH);
    const expandedHeight = base.height + TOAST_EXTRA_HEIGHT;
    const rightEdge = base.x + base.width;
    const display = screen.getDisplayNearestPoint({
      x: Math.round(base.x + base.width / 2),
      y: Math.round(base.y + base.height / 2),
    });
    const workArea = display.workArea;
    const minX = workArea.x + EDGE_MARGIN_PX;
    const maxX = Math.max(minX, workArea.x + workArea.width - expandedWidth - EDGE_MARGIN_PX);
    const minY = workArea.y + EDGE_MARGIN_PX;
    const maxY = Math.max(minY, workArea.y + workArea.height - expandedHeight - EDGE_MARGIN_PX);

    return {
      x: Math.round(clamp(rightEdge - expandedWidth, minX, maxX)),
      y: Math.round(clamp(base.y, minY, maxY)),
      width: expandedWidth,
      height: expandedHeight,
    };
  }

  private applyFixedBounds(bounds: Rect, updateBase: boolean): void {
    if (updateBase) {
      this.baseBounds = bounds;
    }
    const targetBounds =
      this.hasActiveToast || this.hasPersistentBanner
        ? this.computeExpandedBounds(this.baseBounds)
        : this.baseBounds;

    const win = this.getOrCreateWindow(targetBounds);
    this.currentBounds = targetBounds;
    win.setBounds(
      {
        x: targetBounds.x,
        y: targetBounds.y,
        width: targetBounds.width,
        height: targetBounds.height,
      },
      false,
    );
    applyHudWindowBehavior(win);
  }

  private showWindowInactive(): void {
    if (!this.window || this.window.isDestroyed()) return;
    applyHudWindowBehavior(this.window);
    this.window.showInactive();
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
      focusable: false,
      movable: false,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      hasShadow: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hiddenInMissionControl: true,
      show: false,
      webPreferences: {
        preload: fileURLToPath(new URL("../preload/index.cjs", import.meta.url)),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    applyHudWindowBehavior(win);

    this.loaded = false;
    this.window = win;

    win.webContents.once("did-finish-load", () => {
      if (win.isDestroyed() || this.window !== win) return;
      this.loaded = true;
      if (this.pendingState) {
        win.webContents.send(IPC_CHANNELS.recordingStateChanged, this.pendingState);
      }
      if (this.pendingToast) {
        win.webContents.send(IPC_CHANNELS.recordingToast, this.pendingToast);
      }
    });

    win.on("closed", () => {
      if (this.window === win) {
        this.window = null;
        this.loaded = false;
        this.mode = "hidden";
      }
    });

    loadHudRenderer(win);
    return win;
  }
}
