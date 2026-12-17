import { fileURLToPath } from "node:url";
import type { RecordingPreferences, RecordingTarget } from "@snap/core";
import { app, BrowserWindow, screen, type Display, type WebContents } from "electron";
import {
  IPC_CHANNELS,
  type BridgeFromScreenshotRequest,
  type OverlayClearSelectionPayload,
  type OverlayPreparePayload,
  type WindowSnapTarget,
} from "../shared/ipc";
import { collectCgWindowIds } from "./recording/window-id";

const MOUNT_WAIT_TIMEOUT_MS = 2_500;
const STILL_READY_TIMEOUT_MS = 2_500;
const MOTION_READY_TIMEOUT_MS = 600;

interface OverlayPrepareOutcome {
  readonly ok: boolean;
  readonly error?: string;
}

interface OverlaySlot {
  readonly displayId: number;
  readonly window: BrowserWindow;
  loaded: boolean;
  mounted: boolean;
  mountWaiters: Array<() => void>;
}

interface SavedStillOverlayState {
  readonly sessionId: string;
  readonly payloads: readonly OverlayPreparePayload[];
  readonly focusedDisplayId: number;
}

export class OverlayPool {
  private readonly slots = new Map<number, OverlaySlot>();
  private readonly pendingReady = new Map<string, (outcome: OverlayPrepareOutcome) => void>();
  private activeSessionId: string | null = null;
  private activeIntent: "still" | "motion" | null = null;
  private prepareGeneration = 0;
  private savedStillState: SavedStillOverlayState | null = null;
  private lastDisplayTopologySignature = "";
  private onActiveDisplayTopologyChanged: (() => void) | null = null;
  private onSavedStillCleared: ((sessionId: string) => void) | null = null;
  private disposed = false;

  init(options?: {
    readonly onActiveDisplayTopologyChanged?: () => void;
    readonly onSavedStillCleared?: (sessionId: string) => void;
  }): void {
    this.onActiveDisplayTopologyChanged = options?.onActiveDisplayTopologyChanged ?? null;
    this.onSavedStillCleared = options?.onSavedStillCleared ?? null;
    this.syncDisplays();
    this.lastDisplayTopologySignature = this.computeDisplayTopologySignature();
    screen.on("display-added", this.handleDisplayChange);
    screen.on("display-removed", this.handleDisplayChange);
    screen.on("display-metrics-changed", this.handleDisplayChange);
  }

  private computeDisplayTopologySignature(): string {
    return screen
      .getAllDisplays()
      .map(
        (d) =>
          `${d.id}:${d.bounds.x},${d.bounds.y},${d.bounds.width}x${d.bounds.height}@${d.scaleFactor}`,
      )
      .toSorted()
      .join("|");
  }

  private readonly handleDisplayChange = (): void => {
    if (this.disposed) return;
    const nextSignature = this.computeDisplayTopologySignature();
    const topologyChanged = nextSignature !== this.lastDisplayTopologySignature;
    this.lastDisplayTopologySignature = nextSignature;
    this.syncDisplays();
    if (topologyChanged) {
      this.onActiveDisplayTopologyChanged?.();
    }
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
      if ((!slot.mounted && !slot.loaded) || slot.window.isDestroyed()) continue;
      slot.window.webContents.send(channel, payload);
    }
  }

  isOverlayWebContents(sender: WebContents): boolean {
    for (const slot of this.slots.values()) {
      if (!slot.window.isDestroyed() && slot.window.webContents.id === sender.id) {
        return true;
      }
    }
    return false;
  }

  getSlotDisplayId(sender: WebContents): number | null {
    for (const slot of this.slots.values()) {
      if (!slot.window.isDestroyed() && slot.window.webContents.id === sender.id) {
        return slot.displayId;
      }
    }
    return null;
  }

  getActiveSessionId(): string | null {
    return this.activeSessionId;
  }

  getActiveIntent(): "still" | "motion" | null {
    return this.activeIntent;
  }

  hideMotionOverlay(expectedSessionId: string | null | undefined): boolean {
    if (
      !expectedSessionId ||
      this.activeIntent !== "motion" ||
      this.activeSessionId !== expectedSessionId
    ) {
      return false;
    }
    this.hideAll({ preserveSavedStill: true });
    return true;
  }

  clearSelectionsExcept(sessionId: string, activeDisplayId: number): void {
    if (!sessionId || this.activeSessionId !== sessionId) {
      return;
    }
    const payload: OverlayClearSelectionPayload = { sessionId, activeDisplayId };
    for (const slot of this.slots.values()) {
      if (slot.displayId === activeDisplayId) continue;
      if (!slot.mounted || slot.window.isDestroyed()) continue;
      slot.window.webContents.send(IPC_CHANNELS.overlayClearSelection, payload);
    }
    const activeSlot = this.slots.get(activeDisplayId);
    if (activeSlot && !activeSlot.window.isDestroyed() && activeSlot.window.isVisible()) {
      activeSlot.window.focus();
      activeSlot.window.webContents.focus();
    }
  }

  notifyMounted(sender: WebContents): void {
    for (const slot of this.slots.values()) {
      if (!slot.window.isDestroyed() && slot.window.webContents.id === sender.id) {
        slot.mounted = true;
        slot.loaded = true;
        const waiters = slot.mountWaiters.splice(0, slot.mountWaiters.length);
        for (const resolve of waiters) {
          resolve();
        }
        return;
      }
    }
  }

  hasSavedStillState(): boolean {
    return this.savedStillState !== null;
  }

  getSavedStillSessionId(): string | null {
    return this.savedStillState?.sessionId ?? null;
  }

  private clearSavedStillState(): string | null {
    const sessionId = this.savedStillState?.sessionId ?? null;
    this.savedStillState = null;
    if (sessionId) {
      this.onSavedStillCleared?.(sessionId);
    }
    return sessionId;
  }

  consumeSavedStillSessionId(): string | null {
    return this.clearSavedStillState();
  }

  async bridgeToMotion(
    request: BridgeFromScreenshotRequest,
    prefs: RecordingPreferences,
    lastSelection: RecordingTarget | null,
    downgradedFromWindow?: WindowSnapTarget | null,
  ): Promise<boolean> {
    const saved = this.savedStillState;
    if (!saved || saved.payloads.length === 0 || saved.sessionId !== request.sessionId) {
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
      ...(payload.displayId === request.displayId && downgradedFromWindow
        ? { initialDowngradedFromWindow: downgradedFromWindow }
        : {}),
    }));

    // Keep savedStillState intact so revertToStill() can restore frozen frames losslessly
    try {
      await this.prepareAndShowInternal(motionPayloads, request.displayId, false);
      return this.activeSessionId === request.sessionId && this.activeIntent === "motion";
    } catch {
      if (!this.disposed && this.savedStillState === saved && this.activeSessionId === null) {
        await this.revertToStill();
      }
      return false;
    }
  }

  async revertToStill(): Promise<boolean> {
    const saved = this.savedStillState;
    if (!saved || saved.payloads.length === 0) {
      return false;
    }

    try {
      await this.prepareAndShowInternal(saved.payloads, saved.focusedDisplayId, false);
      return (
        this.savedStillState === saved &&
        this.activeSessionId === saved.sessionId &&
        this.activeIntent === "still"
      );
    } catch {
      return false;
    }
  }

  private createSlot(display: Display): OverlaySlot {
    const win = new BrowserWindow({
      x: display.bounds.x,
      y: display.bounds.y,
      width: display.bounds.width,
      height: display.bounds.height,
      ...(process.platform === "darwin"
        ? {
            focusable: true,
            acceptFirstMouse: true,
          }
        : {}),
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      hasShadow: false,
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
        backgroundThrottling: true,
      },
    });

    if (process.platform === "win32") {
      win.setBounds(display.bounds, false);
    }
    if (process.platform === "darwin") {
      win.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
    }
    win.setAlwaysOnTop(true, "screen-saver", 1);

    const slot: OverlaySlot = {
      displayId: display.id,
      window: win,
      loaded: false,
      mounted: false,
      mountWaiters: [],
    };

    win.webContents.on("did-start-loading", () => {
      slot.loaded = false;
      slot.mounted = false;
    });

    win.webContents.on("did-finish-load", () => {
      slot.loaded = true;
    });

    win.webContents.on("render-process-gone", () => {
      slot.loaded = false;
      slot.mounted = false;
      const waiters = slot.mountWaiters.splice(0, slot.mountWaiters.length);
      for (const resolve of waiters) {
        resolve();
      }
      if (this.slots.get(display.id) === slot) {
        this.slots.delete(display.id);
      }
      if (!win.isDestroyed()) {
        win.destroy();
      }
    });

    win.on("closed", () => {
      const waiters = slot.mountWaiters.splice(0, slot.mountWaiters.length);
      for (const resolve of waiters) {
        resolve();
      }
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
      resolve({ ok: true });
    }
  }

  notifyPrepareFailed(sessionId: string, displayId: number, error: string): void {
    const key = `${sessionId}:${displayId}`;
    const resolve = this.pendingReady.get(key);
    if (resolve) {
      this.pendingReady.delete(key);
      resolve({ ok: false, error: error || "覆盖层初始化失败" });
    }
  }

  private waitForSlotMounted(slot: OverlaySlot): Promise<boolean> {
    if (slot.mounted) {
      return Promise.resolve(true);
    }
    if (slot.window.isDestroyed()) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(slot.mounted && !slot.window.isDestroyed());
      };
      const timer = setTimeout(() => {
        const index = slot.mountWaiters.indexOf(done);
        if (index >= 0) {
          slot.mountWaiters.splice(index, 1);
        }
        done();
      }, MOUNT_WAIT_TIMEOUT_MS);
      slot.mountWaiters.push(done);
    });
  }

  async prepareAndShow(
    payloads: readonly OverlayPreparePayload[],
    focusedDisplayId: number,
  ): Promise<void> {
    await this.prepareAndShowInternal(payloads, focusedDisplayId, true);
  }

  private flushPendingReady(error: string): void {
    const resolvers = [...this.pendingReady.values()];
    this.pendingReady.clear();
    for (const resolve of resolvers) {
      resolve({ ok: false, error });
    }
  }

  private async prepareAndShowInternal(
    payloads: readonly OverlayPreparePayload[],
    focusedDisplayId: number,
    updateSavedStill: boolean,
  ): Promise<void> {
    this.syncDisplays();
    const generation = ++this.prepareGeneration;
    this.flushPendingReady("已切换选区");
    const sessionId = payloads[0]?.sessionId ?? null;
    const isMotion = payloads[0]?.intent === "motion";
    if (updateSavedStill) {
      if (!isMotion) {
        if (this.savedStillState && this.savedStillState.sessionId !== sessionId) {
          this.clearSavedStillState();
        }
      } else if (!payloads[0]?.bridgedFromFrozenStill) {
        this.clearSavedStillState();
      }
    }
    this.activeSessionId = sessionId;
    this.activeIntent = sessionId ? (isMotion ? "motion" : "still") : null;
    const readyTimeoutMs = isMotion ? MOTION_READY_TIMEOUT_MS : STILL_READY_TIMEOUT_MS;
    const outcomes = new Map<number, OverlayPrepareOutcome>();

    const prepareTasks = payloads.map(async (payload) => {
      const slot = this.slots.get(payload.displayId);
      if (!slot || slot.window.isDestroyed()) {
        outcomes.set(payload.displayId, { ok: false, error: "显示器覆盖窗口不可用" });
        return;
      }

      const isMounted = await this.waitForSlotMounted(slot);
      if (
        this.disposed ||
        this.prepareGeneration !== generation ||
        this.activeSessionId !== sessionId
      ) {
        return;
      }
      if (!isMounted || slot.window.isDestroyed()) {
        outcomes.set(payload.displayId, { ok: false, error: "覆盖层尚未完成挂载" });
        return;
      }

      slot.window.webContents.setBackgroundThrottling(false);

      const readyKey = `${payload.sessionId}:${payload.displayId}`;
      const outcome = await new Promise<OverlayPrepareOutcome>((resolve) => {
        const timer = setTimeout(() => {
          if (this.pendingReady.get(readyKey) === settle) {
            this.pendingReady.delete(readyKey);
          }
          resolve({ ok: false, error: "覆盖层准备超时" });
        }, readyTimeoutMs);

        const settle = (result: OverlayPrepareOutcome): void => {
          clearTimeout(timer);
          resolve(result);
        };

        this.pendingReady.set(readyKey, settle);

        slot.window.webContents.send(IPC_CHANNELS.overlayPrepare, payload);
      });

      outcomes.set(payload.displayId, outcome);
    });

    await Promise.all(prepareTasks);

    if (
      this.disposed ||
      this.prepareGeneration !== generation ||
      this.activeSessionId !== sessionId
    ) {
      return;
    }

    const readyPayloads = payloads.filter(
      (payload) => outcomes.get(payload.displayId)?.ok === true,
    );
    const focusedPayloadExists = payloads.some((payload) => payload.displayId === focusedDisplayId);
    const focusedOutcome = outcomes.get(focusedDisplayId);
    const firstError =
      focusedOutcome?.error ??
      Array.from(outcomes.values()).find((outcome) => !outcome.ok && outcome.error)?.error;

    if (readyPayloads.length === 0 || (focusedPayloadExists && focusedOutcome?.ok !== true)) {
      const preserveSavedStill =
        !updateSavedStill || Boolean(isMotion && payloads[0]?.bridgedFromFrozenStill);
      this.hideAll({ preserveSavedStill });
      throw new Error(firstError ?? "初始化选区覆盖层失败");
    }

    if (updateSavedStill) {
      if (!isMotion && sessionId) {
        if (this.savedStillState && this.savedStillState.sessionId !== sessionId) {
          this.clearSavedStillState();
        }
        this.savedStillState = {
          sessionId,
          payloads,
          focusedDisplayId,
        };
      } else if (!payloads[0]?.bridgedFromFrozenStill) {
        this.clearSavedStillState();
      }
    }

    let focusedSlot: OverlaySlot | null = null;
    for (const payload of readyPayloads) {
      const slot = this.slots.get(payload.displayId);
      if (!slot || slot.window.isDestroyed()) continue;

      const display = screen.getAllDisplays().find((d) => d.id === payload.displayId);
      if (display) {
        slot.window.setBounds(display.bounds, false);
      }
      if (process.platform === "darwin") {
        slot.window.setVisibleOnAllWorkspaces(true, {
          visibleOnFullScreen: true,
          skipTransformProcessType: true,
        });
      }
      slot.window.setAlwaysOnTop(true, "screen-saver", 1);

      if (payload.displayId === focusedDisplayId) {
        focusedSlot = slot;
      } else {
        slot.window.showInactive();
      }
    }

    if (focusedSlot && !focusedSlot.window.isDestroyed()) {
      focusedSlot.window.show();
      focusedSlot.window.moveTop();
      focusedSlot.window.focus();
      focusedSlot.window.webContents.focus();
    }
  }

  hideAll(options?: { readonly preserveSavedStill?: boolean }): void {
    this.prepareGeneration += 1;
    this.activeSessionId = null;
    this.activeIntent = null;
    if (!options?.preserveSavedStill) {
      this.clearSavedStillState();
    }
    this.flushPendingReady("已取消");
    for (const slot of this.slots.values()) {
      if (slot.window.isDestroyed()) continue;
      slot.window.hide();
      slot.window.webContents.send(IPC_CHANNELS.overlayReset);
      slot.window.webContents.setBackgroundThrottling(true);
    }
  }

  destroyAll(): void {
    this.disposed = true;
    this.prepareGeneration += 1;
    this.activeSessionId = null;
    this.activeIntent = null;
    this.clearSavedStillState();
    this.onSavedStillCleared = null;
    this.flushPendingReady("已销毁");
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
