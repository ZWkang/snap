import { fileURLToPath } from "node:url";
import type { RecordingPreferences, RecordingTarget } from "@snap/core";
import { app, BrowserWindow, screen, type Display } from "electron";
import {
  IPC_CHANNELS,
  type BridgeFromScreenshotRequest,
  type OverlayPreparePayload,
} from "../shared/ipc";
import { collectCgWindowIds } from "./recording/window-id";

interface OverlaySlot {
  readonly displayId: number;
  readonly window: BrowserWindow;
  loaded: boolean;
}

interface SavedStillOverlayState {
  readonly sessionId: string;
  readonly payloads: readonly OverlayPreparePayload[];
  readonly focusedDisplayId: number;
}

export class OverlayPool {
  private readonly slots = new Map<number, OverlaySlot>();
  private readonly pendingReady = new Map<string, () => void>();
  private activeSessionId: string | null = null;
  private savedStillState: SavedStillOverlayState | null = null;
  private disposed = false;

  init(): void {
    this.syncDisplays();
    screen.on("display-added", this.handleDisplayChange);
    screen.on("display-removed", this.handleDisplayChange);
    screen.on("display-metrics-changed", this.handleDisplayChange);
  }

  private readonly handleDisplayChange = (): void => {
    if (this.disposed) return;
    this.syncDisplays();
  };

  syncDisplays(): void {
    const displays = screen.getAllDisplays();
    const activeIds = new Set(displays.map((d) => d.id));

    for (const [displayId, slot] of this.slots.entries()) {
      if (!activeIds.has(displayId)) {
        if (!slot.window.isDestroyed()) {
          slot.window.destroy();
        }
        this.slots.delete(displayId);
      }
    }

    for (const display of displays) {
      const existing = this.slots.get(display.id);
      if (existing && !existing.window.isDestroyed()) {
        existing.window.setBounds(display.bounds, false);
        continue;
      }
      this.createSlot(display);
    }
  }

  getWindowIds(): readonly number[] {
    return collectCgWindowIds(Array.from(this.slots.values(), (slot) => slot.window));
  }

  broadcastToAll(channel: string, payload: unknown): void {
    for (const slot of this.slots.values()) {
      if (!slot.loaded || slot.window.isDestroyed()) continue;
      slot.window.webContents.send(channel, payload);
    }
  }

  hasSavedStillState(): boolean {
    return this.savedStillState !== null;
  }

  consumeSavedStillSessionId(): string | null {
    const sessionId = this.savedStillState?.sessionId ?? null;
    this.savedStillState = null;
    return sessionId;
  }

  async bridgeToMotion(
    request: BridgeFromScreenshotRequest,
    prefs: RecordingPreferences,
    lastSelection: RecordingTarget | null,
  ): Promise<boolean> {
    const saved = this.savedStillState;
    if (!saved || saved.payloads.length === 0) {
      return false;
    }

    const motionPayloads: OverlayPreparePayload[] = saved.payloads.map((payload) => ({
      ...payload,
      imageUrl: "",
      intent: "motion",
      initialSelection: payload.displayId === request.displayId ? request.selection : null,
      initialRecordingPrefs: prefs,
      lastRecordingSelection: lastSelection,
      bridgedFromFrozenStill: true,
    }));

    // Keep savedStillState intact so revertToStill() can restore frozen frames losslessly
    await this.prepareAndShowInternal(motionPayloads, request.displayId, false);
    return true;
  }

  async revertToStill(): Promise<boolean> {
    const saved = this.savedStillState;
    if (!saved || saved.payloads.length === 0) {
      return false;
    }

    await this.prepareAndShowInternal(saved.payloads, saved.focusedDisplayId, false);
    return true;
  }

  private createSlot(display: Display): OverlaySlot {
    const win = new BrowserWindow({
      x: display.bounds.x,
      y: display.bounds.y,
      width: display.bounds.width,
      height: display.bounds.height,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      hasShadow: false,
      enableLargerThanScreen: true,
      skipTaskbar: true,
      hiddenInMissionControl: true,
      show: false,
      webPreferences: {
        preload: fileURLToPath(new URL("../preload/index.cjs", import.meta.url)),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: true,
      },
    });

    win.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
    win.setAlwaysOnTop(true, "screen-saver", 1);

    const slot: OverlaySlot = {
      displayId: display.id,
      window: win,
      loaded: false,
    };

    win.webContents.once("did-finish-load", () => {
      slot.loaded = true;
    });

    win.on("closed", () => {
      this.slots.delete(display.id);
    });

    const rendererUrl = process.env.ELECTRON_RENDERER_URL;
    const fallbackFile = fileURLToPath(new URL("../renderer/overlay.html", import.meta.url));
    if (!app.isPackaged && rendererUrl) {
      const overlayUrl = new URL(
        "overlay.html",
        rendererUrl.endsWith("/") ? rendererUrl : `${rendererUrl}/`,
      );
      void win.loadURL(overlayUrl.toString()).catch(() => {
        if (!win.isDestroyed()) {
          void win.loadFile(fallbackFile);
        }
      });
    } else {
      void win.loadFile(fallbackFile);
    }

    this.slots.set(display.id, slot);
    return slot;
  }

  notifyFrameReady(sessionId: string, displayId: number): void {
    const key = `${sessionId}:${displayId}`;
    const resolve = this.pendingReady.get(key);
    if (resolve) {
      this.pendingReady.delete(key);
      resolve();
    }
  }

  async prepareAndShow(
    payloads: readonly OverlayPreparePayload[],
    focusedDisplayId: number,
  ): Promise<void> {
    await this.prepareAndShowInternal(payloads, focusedDisplayId, true);
  }

  private async prepareAndShowInternal(
    payloads: readonly OverlayPreparePayload[],
    focusedDisplayId: number,
    updateSavedStill: boolean,
  ): Promise<void> {
    this.syncDisplays();
    const sessionId = payloads[0]?.sessionId ?? null;
    this.activeSessionId = sessionId;

    const isMotion = payloads[0]?.intent === "motion";
    if (updateSavedStill) {
      if (!isMotion && sessionId) {
        this.savedStillState = {
          sessionId,
          payloads,
          focusedDisplayId,
        };
      } else {
        this.savedStillState = null;
      }
    }

    const waitTasks: Promise<void>[] = [];
    const readyTimeoutMs = isMotion ? 160 : 700;

    for (const payload of payloads) {
      const slot = this.slots.get(payload.displayId);
      if (!slot || slot.window.isDestroyed()) continue;

      if (!slot.loaded) {
        await new Promise<void>((resolve) => {
          slot.window.webContents.once("did-finish-load", () => {
            slot.loaded = true;
            resolve();
          });
          setTimeout(resolve, 600);
        });
      }

      if (this.disposed || this.activeSessionId !== sessionId) {
        return;
      }

      slot.window.webContents.setBackgroundThrottling(false);

      const readyKey = `${payload.sessionId}:${payload.displayId}`;
      const waitPromise = new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.pendingReady.delete(readyKey);
          resolve();
        }, readyTimeoutMs);

        this.pendingReady.set(readyKey, () => {
          clearTimeout(timer);
          resolve();
        });
      });

      waitTasks.push(waitPromise);
      slot.window.webContents.send(IPC_CHANNELS.overlayPrepare, payload);
    }

    await Promise.all(waitTasks);

    if (this.disposed || this.activeSessionId !== sessionId) {
      return;
    }

    let focusedSlot: OverlaySlot | null = null;
    for (const payload of payloads) {
      const slot = this.slots.get(payload.displayId);
      if (!slot || slot.window.isDestroyed()) continue;

      const display = screen.getAllDisplays().find((d) => d.id === payload.displayId);
      if (display) {
        slot.window.setBounds(display.bounds, false);
      }

      if (payload.displayId === focusedDisplayId) {
        focusedSlot = slot;
      } else {
        slot.window.showInactive();
      }
    }

    if (focusedSlot && !focusedSlot.window.isDestroyed()) {
      focusedSlot.window.show();
      if (process.platform === "darwin") {
        app.focus({ steal: true });
      }
      focusedSlot.window.focus();
      focusedSlot.window.webContents.focus();
    }
  }

  hideAll(): void {
    this.activeSessionId = null;
    const resolvers = [...this.pendingReady.values()];
    this.pendingReady.clear();
    for (const resolve of resolvers) {
      resolve();
    }
    for (const slot of this.slots.values()) {
      if (slot.window.isDestroyed()) continue;
      slot.window.hide();
      slot.window.webContents.send(IPC_CHANNELS.overlayReset);
      slot.window.webContents.setBackgroundThrottling(true);
    }
  }

  destroyAll(): void {
    this.disposed = true;
    this.savedStillState = null;
    screen.removeListener("display-added", this.handleDisplayChange);
    screen.removeListener("display-removed", this.handleDisplayChange);
    screen.removeListener("display-metrics-changed", this.handleDisplayChange);
    for (const slot of this.slots.values()) {
      if (!slot.window.isDestroyed()) {
        slot.window.destroy();
      }
    }
    this.slots.clear();
  }
}
