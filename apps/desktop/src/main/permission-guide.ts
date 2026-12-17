import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, screen, shell } from "electron";
import {
  IPC_CHANNELS,
  type CapturePermissions,
  type PermissionGuideDockSide,
  type PermissionGuidePhase,
  type PermissionGuideState,
  type WindowSnapTarget,
} from "../shared/ipc";
import { probeScreenRecordingRegistration } from "./capture/backend";
import type { PlatformNativeBridge } from "./platform/native-bridge";

const INTRO_WIDTH = 360;
const INTRO_HEIGHT = 416;
const COMPANION_WIDTH = 332;
const COMPANION_HEIGHT = 452;
const DOCK_GAP_PX = 14;
const WORKAREA_MARGIN_PX = 14;
const POLL_INTERVAL_MS = 600;
const ONBOARDING_PENDING_TTL_MS = 180_000;

const SYSTEM_SETTINGS_URL =
  "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";

interface OnboardingPendingRecord {
  readonly pendingResumeCapture: boolean;
  readonly expiresAt: number;
}

export interface PermissionGuideCallbacks {
  readonly getPermissions: () => CapturePermissions;
  readonly nativeBridge: PlatformNativeBridge;
  readonly onHideStudio: () => void;
  readonly onShowStudio: () => void;
  readonly onGranted: (permissions: CapturePermissions) => void;
  readonly onStartCapture: () => void;
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

function isSystemSettingsApp(appName: string): boolean {
  const lower = appName.toLowerCase();
  return (
    appName === "系统设置" ||
    appName === "系统偏好设置" ||
    lower === "system settings" ||
    lower === "system preferences"
  );
}

function findPrimarySystemSettingsWindow(
  windows: readonly WindowSnapTarget[],
): WindowSnapTarget | null {
  let best: WindowSnapTarget | null = null;
  let bestArea = 0;
  for (const win of windows) {
    if (!isSystemSettingsApp(win.appName)) continue;
    if (win.bounds.width < 360 || win.bounds.height < 280) continue;
    const area = win.bounds.width * win.bounds.height;
    if (area > bestArea) {
      best = win;
      bestArea = area;
    }
  }
  return best;
}

function computeCenteredBounds(width: number, height: number): Electron.Rectangle {
  const cursorPoint = screen.getCursorScreenPoint();
  const workArea = screen.getDisplayNearestPoint(cursorPoint).workArea;
  return {
    x: Math.round(workArea.x + (workArea.width - width) / 2),
    y: Math.round(workArea.y + (workArea.height - height) / 2),
    width,
    height,
  };
}

function computeDockedBounds(settingsWin: WindowSnapTarget | null): {
  readonly bounds: Electron.Rectangle;
  readonly dockSide: PermissionGuideDockSide;
} {
  if (!settingsWin) {
    const cursorPoint = screen.getCursorScreenPoint();
    const workArea = screen.getDisplayNearestPoint(cursorPoint).workArea;
    return {
      bounds: {
        x: Math.round(workArea.x + workArea.width - COMPANION_WIDTH - WORKAREA_MARGIN_PX),
        y: Math.round(workArea.y + (workArea.height - COMPANION_HEIGHT) / 2),
        width: COMPANION_WIDTH,
        height: COMPANION_HEIGHT,
      },
      dockSide: "right",
    };
  }

  const targetBounds = settingsWin.bounds;
  const display = screen.getDisplayMatching({
    x: Math.round(targetBounds.x),
    y: Math.round(targetBounds.y),
    width: Math.max(1, Math.round(targetBounds.width)),
    height: Math.max(1, Math.round(targetBounds.height)),
  });
  const workArea = display.workArea;
  const minY = workArea.y + WORKAREA_MARGIN_PX;
  const maxY = Math.max(minY, workArea.y + workArea.height - COMPANION_HEIGHT - WORKAREA_MARGIN_PX);
  const y = Math.round(clamp(targetBounds.y + 44, minY, maxY));

  const rightCandidateX = Math.round(targetBounds.x + targetBounds.width + DOCK_GAP_PX);
  if (rightCandidateX + COMPANION_WIDTH <= workArea.x + workArea.width - WORKAREA_MARGIN_PX) {
    return {
      bounds: { x: rightCandidateX, y, width: COMPANION_WIDTH, height: COMPANION_HEIGHT },
      dockSide: "right",
    };
  }

  const leftCandidateX = Math.round(targetBounds.x - DOCK_GAP_PX - COMPANION_WIDTH);
  if (leftCandidateX >= workArea.x + WORKAREA_MARGIN_PX) {
    return {
      bounds: { x: leftCandidateX, y, width: COMPANION_WIDTH, height: COMPANION_HEIGHT },
      dockSide: "left",
    };
  }

  return {
    bounds: {
      x: Math.round(workArea.x + workArea.width - COMPANION_WIDTH - WORKAREA_MARGIN_PX),
      y,
      width: COMPANION_WIDTH,
      height: COMPANION_HEIGHT,
    },
    dockSide: "right",
  };
}

function loadGuideRenderer(win: BrowserWindow): void {
  const rendererUrl = process.env.ELECTRON_RENDERER_URL;
  const fallbackFile = fileURLToPath(new URL("../renderer/guide.html", import.meta.url));
  if (!app.isPackaged && rendererUrl) {
    const guideUrl = new URL(
      "guide.html",
      rendererUrl.endsWith("/") ? rendererUrl : `${rendererUrl}/`,
    );
    void win.loadURL(guideUrl.toString()).catch(() => {
      if (!win.isDestroyed()) {
        void win.loadFile(fallbackFile);
      }
    });
  } else {
    void win.loadFile(fallbackFile);
  }
}

function getPendingFilePath(): string {
  return join(app.getPath("userData"), "onboarding-pending.json");
}

export async function markOnboardingPending(): Promise<void> {
  const filePath = getPendingFilePath();
  const payload: OnboardingPendingRecord = {
    pendingResumeCapture: true,
    expiresAt: Date.now() + ONBOARDING_PENDING_TTL_MS,
  };
  await mkdir(app.getPath("userData"), { recursive: true });
  await writeFile(filePath, JSON.stringify(payload), "utf8");
}

export async function clearOnboardingPending(): Promise<void> {
  await rm(getPendingFilePath(), { force: true }).catch(() => undefined);
}

export async function consumeOnboardingPending(): Promise<boolean> {
  const filePath = getPendingFilePath();
  try {
    const raw = await readFile(filePath, "utf8");
    await rm(filePath, { force: true }).catch(() => undefined);
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) {
      return false;
    }
    const record = parsed as Record<string, unknown>;
    return (
      record.pendingResumeCapture === true &&
      typeof record.expiresAt === "number" &&
      Number.isFinite(record.expiresAt) &&
      Date.now() < record.expiresAt
    );
  } catch {
    return false;
  }
}

export class PermissionGuideManager {
  private readonly callbacks: PermissionGuideCallbacks;
  private window: BrowserWindow | null = null;
  private loaded = false;
  private disposed = false;
  private flowGeneration = 0;
  private pendingShowMode: "focus" | "inactive" | null = null;
  private state: PermissionGuideState;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private dockTimers: ReturnType<typeof setTimeout>[] = [];

  constructor(callbacks: PermissionGuideCallbacks) {
    this.callbacks = callbacks;
    this.state = {
      phase: "intro",
      dockSide: "center",
      permissions: callbacks.getPermissions(),
    };
  }

  getState(): PermissionGuideState {
    const permissions = this.callbacks.getPermissions();
    const phase: PermissionGuidePhase =
      permissions.screen === "granted" ? "granted" : this.state.phase;
    this.state = { ...this.state, phase, permissions };
    return this.state;
  }

  isOpen(): boolean {
    return Boolean(this.window && !this.window.isDestroyed() && this.window.isVisible());
  }

  focus(): void {
    if (!this.window || this.window.isDestroyed()) return;
    this.window.show();
    if (process.platform === "darwin") {
      app.focus({ steal: true });
    }
    this.window.focus();
  }

  open(initialPhase?: "intro" | "companion"): void {
    if (this.disposed) return;
    this.flowGeneration += 1;
    const permissions = this.callbacks.getPermissions();
    const phase: PermissionGuidePhase =
      permissions.screen === "granted" ? "granted" : (initialPhase ?? "intro");

    this.clearDockTimers();

    const win = this.getOrCreateWindow();
    const dockSide: PermissionGuideDockSide = phase === "companion" ? "right" : "center";
    this.state = { phase, dockSide, permissions };

    if (phase === "companion") {
      const docked = computeDockedBounds(null);
      this.state = { phase, dockSide: docked.dockSide, permissions };
      win.setBounds(docked.bounds, false);
      this.applyFloatingMode(win, true);
      this.startPolling();
      this.scheduleDockProbes();
    } else {
      this.stopPolling();
      this.applyFloatingMode(win, false);
      win.setBounds(computeCenteredBounds(INTRO_WIDTH, INTRO_HEIGHT), false);
    }

    this.pushState();
    this.presentWindow(win, "focus");
  }

  async startFlow(): Promise<PermissionGuideState> {
    return this.openSettingsAndDock();
  }

  async reopenSettings(): Promise<PermissionGuideState> {
    return this.openSettingsAndDock();
  }

  close(): void {
    this.flowGeneration += 1;
    this.pendingShowMode = null;
    this.stopPolling();
    this.clearDockTimers();
    if (this.window && !this.window.isDestroyed()) {
      this.applyFloatingMode(this.window, false);
      this.window.hide();
    }
  }

  async skipToStudio(): Promise<void> {
    await clearOnboardingPending();
    this.close();
    this.callbacks.onShowStudio();
  }

  async completeToCapture(): Promise<void> {
    await clearOnboardingPending();
    this.close();
    // Allow macOS WindowServer to finish compositing the hidden guide card out before snapshotting
    await new Promise((resolve) => setTimeout(resolve, 90));
    this.callbacks.onStartCapture();
  }

  destroy(): void {
    this.disposed = true;
    this.flowGeneration += 1;
    this.pendingShowMode = null;
    this.stopPolling();
    this.clearDockTimers();
    if (this.window && !this.window.isDestroyed()) {
      this.window.destroy();
    }
    this.window = null;
    this.loaded = false;
  }

  private presentWindow(win: BrowserWindow, mode: "focus" | "inactive"): void {
    if (win.isDestroyed()) return;
    if (!this.loaded) {
      this.pendingShowMode = mode;
      return;
    }
    this.pendingShowMode = null;
    if (mode === "inactive") {
      win.showInactive();
      return;
    }
    win.show();
    if (process.platform === "darwin") {
      app.focus({ steal: true });
    }
    win.focus();
  }

  private async openSettingsAndDock(): Promise<PermissionGuideState> {
    if (this.disposed) return this.state;
    const generation = ++this.flowGeneration;

    await markOnboardingPending();
    if (this.disposed || this.flowGeneration !== generation) return this.state;
    this.callbacks.onHideStudio();

    if (process.platform === "darwin") {
      const before = this.callbacks.getPermissions();
      if (before.screen === "not-determined") {
        await probeScreenRecordingRegistration();
        if (this.disposed || this.flowGeneration !== generation) return this.state;
      }
      await shell.openExternal(SYSTEM_SETTINGS_URL);
      if (this.disposed || this.flowGeneration !== generation) return this.state;
    }

    const permissions = this.callbacks.getPermissions();
    if (permissions.screen === "granted") {
      this.handlePermissionGranted(permissions);
      return this.state;
    }

    const win = this.getOrCreateWindow();
    const docked = computeDockedBounds(null);
    this.state = {
      phase: "companion",
      dockSide: docked.dockSide,
      permissions,
    };

    this.applyFloatingMode(win, true);
    win.setBounds(docked.bounds, true);
    this.pushState();
    this.presentWindow(win, "inactive");

    this.startPolling();
    this.scheduleDockProbes();
    return this.state;
  }

  private scheduleDockProbes(): void {
    this.clearDockTimers();
    if (process.platform !== "darwin") return;

    const delays = [280, 700, 1300];
    for (const delayMs of delays) {
      const timer = setTimeout(() => {
        void this.alignBesideSystemSettings();
      }, delayMs);
      this.dockTimers.push(timer);
    }
  }

  private async alignBesideSystemSettings(): Promise<void> {
    const generation = this.flowGeneration;
    if (
      this.disposed ||
      !this.window ||
      this.window.isDestroyed() ||
      !this.window.isVisible() ||
      this.state.phase !== "companion"
    ) {
      return;
    }
    const windows = await this.callbacks.nativeBridge.listWindows(process.pid);
    if (
      this.disposed ||
      this.flowGeneration !== generation ||
      !this.window ||
      this.window.isDestroyed() ||
      !this.window.isVisible() ||
      this.state.phase !== "companion"
    ) {
      return;
    }
    const settingsWin = findPrimarySystemSettingsWindow(windows);
    if (!settingsWin) {
      return;
    }

    const { bounds, dockSide } = computeDockedBounds(settingsWin);
    this.window.setBounds(bounds, true);
    if (dockSide !== this.state.dockSide) {
      this.state = { ...this.state, dockSide };
      this.pushState();
    }
  }

  private startPolling(): void {
    this.stopPolling();
    this.pollTimer = setInterval(() => {
      this.checkPermissionStatus();
    }, POLL_INTERVAL_MS);
  }

  private stopPolling(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private clearDockTimers(): void {
    for (const timer of this.dockTimers) {
      clearTimeout(timer);
    }
    this.dockTimers = [];
  }

  private checkPermissionStatus(): void {
    const permissions = this.callbacks.getPermissions();
    if (permissions.screen === "granted") {
      this.handlePermissionGranted(permissions);
      return;
    }
    if (
      permissions.screen !== this.state.permissions.screen ||
      permissions.appName !== this.state.permissions.appName
    ) {
      this.state = { ...this.state, permissions };
      this.pushState();
    }
  }

  private handlePermissionGranted(permissions: CapturePermissions): void {
    this.stopPolling();
    this.clearDockTimers();
    void clearOnboardingPending();

    this.state = {
      phase: "granted",
      dockSide: "center",
      permissions,
    };

    const win = this.getOrCreateWindow();
    this.applyFloatingMode(win, false);
    win.setBounds(computeCenteredBounds(INTRO_WIDTH, INTRO_HEIGHT), true);
    this.pushState();
    win.show();
    if (process.platform === "darwin") {
      app.focus({ steal: true });
    }
    win.focus();

    this.callbacks.onGranted(permissions);
  }

  private applyFloatingMode(win: BrowserWindow, floating: boolean): void {
    if (win.isDestroyed()) return;
    if (process.platform === "darwin") {
      win.setVisibleOnAllWorkspaces(floating, { visibleOnFullScreen: true });
      win.setAlwaysOnTop(floating, floating ? "floating" : "normal", floating ? 1 : 0);
    } else {
      win.setAlwaysOnTop(floating);
    }
  }

  private pushState(): void {
    if (this.loaded && this.window && !this.window.isDestroyed()) {
      this.window.webContents.send(IPC_CHANNELS.guideStateChanged, this.state);
    }
  }

  private getOrCreateWindow(): BrowserWindow {
    if (this.window && !this.window.isDestroyed()) {
      return this.window;
    }

    const initialBounds = computeCenteredBounds(INTRO_WIDTH, INTRO_HEIGHT);
    const win = new BrowserWindow({
      x: initialBounds.x,
      y: initialBounds.y,
      width: initialBounds.width,
      height: initialBounds.height,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      hasShadow: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      show: false,
      webPreferences: {
        preload: fileURLToPath(new URL("../preload/index.cjs", import.meta.url)),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    this.loaded = false;
    this.window = win;

    win.webContents.once("did-finish-load", () => {
      if (win.isDestroyed() || this.window !== win) return;
      this.loaded = true;
      this.pushState();
      if (this.pendingShowMode && !this.disposed) {
        const mode = this.pendingShowMode;
        this.pendingShowMode = null;
        this.presentWindow(win, mode);
      }
    });

    win.on("focus", () => {
      if (this.state.phase === "companion") {
        this.checkPermissionStatus();
      }
    });

    win.on("closed", () => {
      if (this.window === win) {
        this.stopPolling();
        this.clearDockTimers();
        this.window = null;
        this.loaded = false;
      }
    });

    loadGuideRenderer(win);
    return win;
  }
}
