import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_RECORDING_PREFERENCES, type RecordingTarget } from "@snap/core";
import {
  IPC_CHANNELS,
  type OverlayPreparePayload,
  type RecordingToastPayload,
} from "../../shared/ipc";
import {
  computeHudToastDisplayMs,
  dismissHudToast,
  enqueueHudToast,
  pruneExpiredHudToasts,
  type HudToastEntry,
} from "../../renderer/src/recording-hud/toast-queue";
import { CaptureLibraryStore } from "../storage";
import { SessionFrameStore } from "../protocol-core";
import type { RecordingBackend, RecordingSessionHandle } from "./backend";
import { RecordingManager, type RecordingHost } from "./manager";
import { MemoryRecordingPreferencesStore } from "./preferences";

interface SentMessage {
  readonly channel: string;
  readonly payload: unknown;
}

class FakeWebContents extends EventEmitter {
  static nextId = 1;
  readonly id = FakeWebContents.nextId++;
  readonly sent: SentMessage[] = [];
  backgroundThrottling = false;

  send(channel: string, payload?: unknown): void {
    this.sent.push({ channel, payload });
  }

  setBackgroundThrottling(allowed: boolean): void {
    this.backgroundThrottling = allowed;
  }

  focus(): void {}
}

class FakeBrowserWindow extends EventEmitter {
  static instances: FakeBrowserWindow[] = [];
  readonly webContents = new FakeWebContents();
  visible = false;
  destroyed = false;
  bounds = { x: 0, y: 0, width: 400, height: 100 };

  constructor(options: { x?: number; y?: number; width?: number; height?: number }) {
    super();
    this.bounds = {
      x: options.x ?? 0,
      y: options.y ?? 0,
      width: options.width ?? 400,
      height: options.height ?? 100,
    };
    FakeBrowserWindow.instances.push(this);
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  isVisible(): boolean {
    return this.visible && !this.destroyed;
  }

  setBounds(bounds: { x: number; y: number; width: number; height: number }): void {
    this.bounds = { ...bounds };
  }

  setAlwaysOnTop(): void {}
  setVisibleOnAllWorkspaces(): void {}
  setContentProtection(): void {}
  show(): void {
    this.visible = true;
  }
  showInactive(): void {
    this.visible = true;
  }
  moveTop(): void {}
  focus(): void {}
  hide(): void {
    this.visible = false;
  }
  destroy(): void {
    this.destroyed = true;
    this.visible = false;
    this.emit("closed");
  }
  getMediaSourceId(): string {
    return `window:${this.webContents.id}:0`;
  }
  async loadFile(): Promise<void> {}
  async loadURL(): Promise<void> {}
}

const fakeDisplay = {
  id: 1,
  bounds: { x: 0, y: 0, width: 1440, height: 900 },
  workArea: { x: 0, y: 25, width: 1440, height: 875 },
  scaleFactor: 2,
};

const fakeScreen = Object.assign(new EventEmitter(), {
  getAllDisplays: () => [fakeDisplay],
  getDisplayNearestPoint: () => fakeDisplay,
  getCursorScreenPoint: () => ({ x: 400, y: 300 }),
});

const bunTestModuleName = "bun:test";
const bunTest = (await import(bunTestModuleName)) as {
  readonly mock: {
    readonly module: (name: string, factory: () => Record<string, unknown>) => Promise<void> | void;
  };
};
await bunTest.mock.module("electron", () => ({
  app: { isPackaged: true },
  BrowserWindow: FakeBrowserWindow,
  screen: fakeScreen,
}));

const { RecordingHudWindow } = await import("./hud-window");
const { OverlayPool } = await import("../overlay-pool");

function makeStillPayload(sessionId: string): OverlayPreparePayload {
  return {
    sessionId,
    displayId: 1,
    displayOrigin: { x: 0, y: 0 },
    width: 1440,
    height: 900,
    scaleFactor: 2,
    physicalWidth: 2880,
    physicalHeight: 1800,
    imageUrl: "snap-media://frame/1",
    windows: [],
    initialCursor: { x: 100, y: 100 },
    safeTopInset: 25,
    isFocusedDisplay: true,
    intent: "still",
  };
}

function createNoopBackend(): RecordingBackend {
  return {
    isAvailable: () => true,
    getPermissions: async () => ({
      screen: "granted",
      microphone: "granted",
      macOsVersion: "15.4",
      supportsSystemAudio: true,
      supportsNativeMicrophone: true,
    }),
    listAudioDevices: async () => ({ inputs: [], outputs: [], echoRisk: false }),
    startRecording: async (config): Promise<RecordingSessionHandle> => {
      let resolveExit!: (r: { code: number | null; signal: NodeJS.Signals | null }) => void;
      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve) => {
          resolveExit = resolve;
        },
      );
      return {
        sessionId: config.sessionId,
        sendCommand: async (cmd) => {
          if (cmd.type === "abort") {
            resolveExit({ code: 0, signal: null });
          }
        },
        onEvent: () => () => undefined,
        waitForExit: () => exitPromise,
        kill: () => {
          resolveExit({ code: null, signal: "SIGKILL" });
        },
      };
    },
    startTranscode: () => {
      throw new Error("not used");
    },
    extractFrame: async () => {
      throw new Error("not used");
    },
    recoverRecording: async () => ({ ok: false, recovered: false }),
    copyFileToClipboard: async () => ({ ok: true }),
  };
}

describe("Round-9 HUD toast single-delivery and OverlayPool motion ownership", () => {
  it("delivers HUD cold-start toast exactly once regardless of getState() vs did-finish-load ordering (P2-3)", () => {
    FakeBrowserWindow.instances = [];
    const hudA = new RecordingHudWindow();
    const toastA: RecordingToastPayload = {
      id: "toast-order-a",
      tone: "error",
      title: "录屏异常",
      detail: "先 getState 后 did-finish-load",
      durationMs: 4_000,
    };

    // Order A: pushToast -> getState() (flushPendingToast) -> did-finish-load
    hudA.pushToast(toastA);
    const winA = FakeBrowserWindow.instances.at(-1)!;
    assert.equal(
      winA.webContents.sent.filter((m) => m.channel === IPC_CHANNELS.recordingToast).length,
      0,
      "Cold-start pushToast must wait for renderer subscription before sending",
    );
    hudA.flushPendingToast(winA.webContents as unknown as Electron.WebContents);
    winA.webContents.emit("did-finish-load");
    assert.equal(
      winA.webContents.sent.filter((m) => m.channel === IPC_CHANNELS.recordingToast).length,
      1,
      "Toast MUST be delivered exactly once when getState() precedes did-finish-load",
    );

    // Warm follow-up toast sends immediately once and never replays on later getState()
    hudA.pushToast({ ...toastA, id: "toast-warm" });
    hudA.flushPendingToast(winA.webContents as unknown as Electron.WebContents);
    assert.equal(
      winA.webContents.sent.filter((m) => m.channel === IPC_CHANNELS.recordingToast).length,
      2,
    );
    hudA.destroy();

    // Order B: pushToast -> did-finish-load -> getState() (flushPendingToast)
    const hudB = new RecordingHudWindow();
    hudB.pushToast({ ...toastA, id: "toast-order-b" });
    const winB = FakeBrowserWindow.instances.at(-1)!;
    winB.webContents.emit("did-finish-load");
    assert.equal(
      winB.webContents.sent.filter((m) => m.channel === IPC_CHANNELS.recordingToast).length,
      0,
      "did-finish-load alone must NOT send or consume toast before React subscribes",
    );
    hudB.flushPendingToast(winB.webContents as unknown as Electron.WebContents);
    assert.equal(
      winB.webContents.sent.filter((m) => m.channel === IPC_CHANNELS.recordingToast).length,
      1,
      "Toast MUST be delivered exactly once when did-finish-load precedes getState()",
    );
    hudB.destroy();
  });

  it("hides bridged screenshot->motion overlay in all 4 start/cancel flows while protecting active still overlays (P1-1)", async () => {
    FakeBrowserWindow.instances = [];
    const pool = new OverlayPool();
    pool.init();
    const slotWin = FakeBrowserWindow.instances.at(-1)!;
    const origSend = slotWin.webContents.send.bind(slotWin.webContents);
    slotWin.webContents.send = (channel: string, payload?: unknown) => {
      origSend(channel, payload);
      if (channel === IPC_CHANNELS.overlayPrepare && payload && typeof payload === "object") {
        const p = payload as OverlayPreparePayload;
        queueMicrotask(() => pool.notifyFrameReady(p.sessionId, p.displayId));
      }
    };
    pool.notifyMounted(slotWin.webContents as unknown as Electron.WebContents);

    const workDir = await mkdtemp(join(tmpdir(), "snap-r9-overlay-"));
    try {
      const store = new CaptureLibraryStore({
        baseDir: join(workDir, "lib"),
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await store.init();

      let stillPhase: "idle" | "selecting" = "idle";
      let manager!: RecordingManager;
      const host: RecordingHost = {
        getDisplays: () => [
          {
            id: 1,
            bounds: fakeDisplay.bounds,
            workArea: fakeDisplay.workArea,
            scaleFactor: fakeDisplay.scaleFactor,
            isFocused: true,
          },
        ],
        getCursorScreenPoint: () => ({ x: 400, y: 300 }),
        listWindows: async () => [],
        getScreenPermission: () => "granted",
        openScreenPermissionGuide: () => undefined,
        requestMicrophoneAccess: async () => "granted",
        showMotionOverlay: (payloads, focusedDisplayId) =>
          pool.prepareAndShow(payloads, focusedDisplayId),
        hideOverlay: (expectedSessionId?: string) => {
          const ownerSessionId = expectedSessionId ?? manager.getStateSnapshot().sessionId;
          pool.hideMotionOverlay(ownerSessionId);
        },
        bridgeOverlayFromScreenshot: (request, prefs, lastSelection, downgraded) =>
          pool.bridgeToMotion(request, prefs, lastSelection, downgraded),
        revertOverlayToScreenshot: () => pool.revertToStill(),
        releaseBridgedScreenshotFrames: () => {
          const bridgedId = pool.consumeSavedStillSessionId();
          if (bridgedId) {
            if (pool.getActiveSessionId() === bridgedId) {
              pool.hideAll();
            }
            if (stillPhase !== "idle") {
              stillPhase = "idle";
            }
          }
        },
        showBorderWindow: () => undefined,
        hideBorderWindow: () => undefined,
        showHudForArranging: () => undefined,
        showHudForRecording: () => undefined,
        updateHudCollapsed: () => undefined,
        moveHudBy: () => undefined,
        hideHud: () => undefined,
        showPreviewChip: () => undefined,
        dismissPreviewChip: () => undefined,
        notifyCaptureCreated: () => undefined,
        notifyHistoryChanged: () => undefined,
        openItemInStudio: () => undefined,
        createPinForImageItem: async () => ({ ok: true }),
        writePngToClipboard: async () => undefined,
        showSaveVideoDialog: async () => null,
        openQuickLook: async () => ({ ok: true }),
        broadcastState: () => undefined,
        broadcastMeter: () => undefined,
        broadcastToast: () => undefined,
        broadcastExportProgress: () => undefined,
        collectExclusionWindowIds: () => [],
        registerShortcut: () => true,
        unregisterShortcut: () => undefined,
      };

      const target: RecordingTarget = {
        kind: "region",
        displayId: 1,
        localRect: { x: 20, y: 20, width: 400, height: 300 },
        scaleFactor: 2,
      };
      const prefs = new MemoryRecordingPreferencesStore();
      manager = new RecordingManager({
        backend: createNoopBackend(),
        libraryStore: store,
        preferencesStore: prefs,
        host,
      });

      const setupBridgedStill = async (sid: string): Promise<void> => {
        stillPhase = "selecting";
        await pool.prepareAndShow([makeStillPayload(sid)], 1);
        assert.equal(slotWin.isVisible(), true);
        assert.equal(pool.getActiveIntent(), "still");
        const bridged = await manager.bridgeFromScreenshot({
          sessionId: sid,
          displayId: 1,
          selection: { x: 20, y: 20, width: 400, height: 300 },
          scaleFactor: 2,
        });
        assert.equal(bridged.ok, true);
        assert.equal(pool.getActiveIntent(), "motion");
        assert.equal(slotWin.isVisible(), true);
        // Simulate screenshot session STILL in "selecting" while bridged
        assert.equal(stillPhase, "selecting");
      };

      // Flow 1: Immediate begin (countdownSeconds = 0)
      await setupBridgedStill("still-imm");
      const immRes = await manager.begin({
        sessionId: "still-imm",
        target,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      assert.equal(immRes.ok, true);
      assert.equal(
        slotWin.isVisible(),
        false,
        "Bridged immediate start MUST hide fullscreen overlay",
      );
      await manager.discard(true);

      // Flow 2: Countdown ends -> auto launch
      let tickCallback: (() => void) | null = null;
      const countdownManager = new RecordingManager({
        backend: createNoopBackend(),
        libraryStore: store,
        preferencesStore: prefs,
        host: {
          ...host,
          hideOverlay: (expectedSessionId?: string) => {
            const ownerSessionId =
              expectedSessionId ?? countdownManager.getStateSnapshot().sessionId;
            pool.hideMotionOverlay(ownerSessionId);
          },
        },
        timers: {
          setTimeout: (fn) => {
            tickCallback = fn;
            return 1 as unknown as ReturnType<typeof setTimeout>;
          },
          clearTimeout: () => undefined,
          setInterval: () => 2 as unknown as ReturnType<typeof setInterval>,
          clearInterval: () => undefined,
        },
      });
      stillPhase = "selecting";
      await pool.prepareAndShow([makeStillPayload("still-cd")], 1);
      assert.equal(
        (
          await countdownManager.bridgeFromScreenshot({
            sessionId: "still-cd",
            displayId: 1,
            selection: { x: 20, y: 20, width: 400, height: 300 },
            scaleFactor: 2,
          })
        ).ok,
        true,
      );
      await countdownManager.begin({
        sessionId: "still-cd",
        target,
        format: "mp4",
        fps: 30,
        countdownSeconds: 3,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      assert.equal(countdownManager.getStateSnapshot().phase, "countdown");
      assert.equal(slotWin.isVisible(), true);
      for (let i = 0; i < 3; i += 1) {
        assert.ok(tickCallback);
        const fn = tickCallback as () => void;
        tickCallback = null;
        fn();
      }
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(
        slotWin.isVisible(),
        false,
        "Bridged countdown completion MUST hide fullscreen overlay",
      );
      await countdownManager.discard(true);
      countdownManager.dispose();

      // Flow 3: Skip countdown (global record hotkey during countdown)
      await setupBridgedStill("still-skip");
      await manager.begin({
        sessionId: "still-skip",
        target,
        format: "mp4",
        fps: 30,
        countdownSeconds: 3,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      assert.equal(manager.getStateSnapshot().phase, "countdown");
      await manager.handleRecordHotkey();
      assert.equal(
        slotWin.isVisible(),
        false,
        "Bridged skip countdown MUST hide fullscreen overlay",
      );
      await manager.discard(true);

      // Flow 4: Cancel countdown preserves bridgedFromFrozenStill, then cancelSelection hides overlay
      await setupBridgedStill("still-cancel-cd");
      await manager.begin({
        sessionId: "still-cancel-cd",
        target,
        format: "mp4",
        fps: 30,
        countdownSeconds: 3,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      assert.equal(manager.getStateSnapshot().phase, "countdown");
      assert.equal(manager.getStateSnapshot().bridgedFromFrozenStill, true);
      await manager.cancelSelection(); // cancels countdown -> returns to selecting
      assert.equal(manager.getStateSnapshot().phase, "selecting");
      assert.equal(manager.getStateSnapshot().bridgedFromFrozenStill, true);
      await manager.cancelSelection(); // cancels selection -> MUST hide overlay!
      assert.equal(
        slotWin.isVisible(),
        false,
        "Cancel countdown followed by cancelSelection MUST hide bridged overlay",
      );

      // Flow 5: Revert to still + stray hideOverlay protection (still B stays visible)
      await setupBridgedStill("still-revert");
      assert.equal((await manager.revertToScreenshot()).ok, true);
      assert.equal(pool.getActiveIntent(), "still");
      assert.equal(pool.hideMotionOverlay("still-revert"), false);
      assert.equal(pool.hideMotionOverlay("late-rec-A"), false);
      assert.equal(slotWin.isVisible(), true);

      // Round-10 P2-4a: Cancel countdown -> revertToScreenshot() restores frozen still overlay
      await setupBridgedStill("still-cd-revert");
      await manager.begin({
        sessionId: "still-cd-revert",
        target,
        format: "mp4",
        fps: 30,
        countdownSeconds: 3,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      assert.equal(manager.getStateSnapshot().phase, "countdown");
      await manager.cancelSelection();
      assert.equal(manager.getStateSnapshot().phase, "selecting");
      assert.equal(manager.getStateSnapshot().bridgedFromFrozenStill, true);
      assert.equal((await manager.revertToScreenshot()).ok, true);
      assert.equal(pool.getActiveIntent(), "still");
      assert.equal(pool.getActiveSessionId(), "still-cd-revert");
      assert.equal(slotWin.isVisible(), true);

      // Round-10 P2-4b: enterArranging -> resumeFromArranging -> revertToScreenshot() restores still overlay
      await setupBridgedStill("still-arrange-revert");
      assert.equal((await manager.enterArranging(target)).ok, true);
      assert.equal(manager.getStateSnapshot().phase, "arranging");
      assert.equal((await manager.resumeFromArranging()).ok, true);
      assert.equal(manager.getStateSnapshot().phase, "selecting");
      assert.equal(manager.getStateSnapshot().bridgedFromFrozenStill, true);
      assert.equal(pool.hasSavedStillState(), true);
      assert.equal((await manager.revertToScreenshot()).ok, true);
      assert.equal(pool.getActiveIntent(), "still");
      assert.equal(pool.getActiveSessionId(), "still-arrange-revert");
      assert.equal(slotWin.isVisible(), true);

      // Keep DEFAULT_RECORDING_PREFERENCES checked via direct bridgeToMotion check
      assert.equal(DEFAULT_RECORDING_PREFERENCES.fps, 30);
      manager.dispose();
    } finally {
      pool.destroyAll();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("re-enables state & meter delivery after HUD reload and queues consecutive cold-start toasts in FIFO order (Round-10 P2-1 & P2-2)", () => {
    FakeBrowserWindow.instances = [];
    const hud = new RecordingHudWindow();
    const stateA = {
      phase: "recording" as const,
      sessionId: "hud-reload-1",
      target: null,
      format: "mp4" as const,
      fps: 30 as const,
      countdownSeconds: 0 as const,
      countdownRemaining: 0,
      startedAtMs: 1_000,
      pausedAtMs: null,
      elapsedMs: 1_000,
      pausedMs: 0,
      pauseReason: null,
      audio: {
        captureSystemAudio: false,
        captureMicrophone: false,
        microphoneDeviceId: null,
        micMuted: false,
        sysAudioMuted: false,
      },
      hudCollapsed: false,
      bridgedFromFrozenStill: false,
      lastSelection: null,
      pendingSelection: null,
      lastError: null,
      discardConfirmExpiresAtMs: null,
      micTestActive: false,
      recordHotkeyRegistered: true,
    };

    // P2-2: Two distinct cold-start toasts before subscription MUST BOTH be delivered in FIFO order,
    // while same-id toast updates deduplicate cleanly.
    hud.pushToast({
      id: "toast-a",
      tone: "warning",
      title: "Toast-A",
      detail: "first",
      durationMs: 4_000,
    });
    hud.pushToast({ id: "dup", tone: "info", title: "Dup-Old", durationMs: 4_000 });
    hud.pushToast({
      id: "toast-b",
      tone: "error",
      title: "Toast-B",
      detail: "second",
      durationMs: 4_000,
    });
    hud.pushToast({ id: "dup", tone: "info", title: "Dup-New", durationMs: 4_000 });

    const win = FakeBrowserWindow.instances.at(-1)!;
    assert.equal(
      win.webContents.sent.filter((m) => m.channel === IPC_CHANNELS.recordingToast).length,
      0,
    );
    hud.flushPendingToast(win.webContents as unknown as Electron.WebContents);
    const flushedTitles = win.webContents.sent
      .filter((m) => m.channel === IPC_CHANNELS.recordingToast)
      .map((m) => (m.payload as RecordingToastPayload).title);
    assert.deepEqual(flushedTitles, ["Toast-A", "Toast-B", "Dup-New"]);

    // P2-1: Initial load -> reload (did-start-loading -> did-finish-load) MUST resume state & meter delivery
    hud.showForRecording(stateA, null, fakeDisplay.workArea);
    win.webContents.emit("did-finish-load");
    win.webContents.sent.length = 0;

    // Simulate renderer reload
    win.webContents.emit("did-start-loading");
    const stateB = { ...stateA, elapsedMs: 2_500 };
    hud.pushState(stateB);
    assert.equal(
      win.webContents.sent.filter((m) => m.channel === IPC_CHANNELS.recordingStateChanged).length,
      0,
      "State pushed mid-reload must wait for did-finish-load",
    );

    win.webContents.emit("did-finish-load");
    hud.flushPendingToast(win.webContents as unknown as Electron.WebContents);
    const stateAfterReload = win.webContents.sent.filter(
      (m) => m.channel === IPC_CHANNELS.recordingStateChanged,
    );
    assert.equal(
      stateAfterReload.length,
      1,
      "Reloaded HUD MUST receive latest state on second did-finish-load",
    );

    hud.pushState({ ...stateA, elapsedMs: 3_500 });
    hud.pushMeter({
      sessionId: "hud-reload-1",
      elapsedMs: 3_500,
      micRms: 0.4,
      sysRms: 0.2,
      bytesWritten: 2048,
    });
    assert.equal(
      win.webContents.sent.filter((m) => m.channel === IPC_CHANNELS.recordingStateChanged).length,
      2,
      "Reloaded HUD MUST continue receiving pushState updates",
    );
    assert.equal(
      win.webContents.sent.filter((m) => m.channel === IPC_CHANNELS.recordingMeter).length,
      1,
      "Reloaded HUD MUST continue receiving pushMeter updates",
    );
    hud.destroy();
  });

  it("leaves no visible fullscreen overlay when revertToScreenshot is cancelled mid-flight by fullscreen capture (Round-10 P1-4)", async () => {
    FakeBrowserWindow.instances = [];
    const pool = new OverlayPool();
    pool.init();
    const slotWin = FakeBrowserWindow.instances.at(-1)!;
    const origSend = slotWin.webContents.send.bind(slotWin.webContents);

    let deferStillReady = false;
    let releaseDeferredStillReady: (() => void) | null = null;
    slotWin.webContents.send = (channel: string, payload?: unknown) => {
      origSend(channel, payload);
      if (channel === IPC_CHANNELS.overlayPrepare && payload && typeof payload === "object") {
        const p = payload as OverlayPreparePayload;
        if (deferStillReady && p.intent === "still") {
          releaseDeferredStillReady = () => pool.notifyFrameReady(p.sessionId, p.displayId);
        } else {
          queueMicrotask(() => pool.notifyFrameReady(p.sessionId, p.displayId));
        }
      }
    };
    pool.notifyMounted(slotWin.webContents as unknown as Electron.WebContents);

    const workDir = await mkdtemp(join(tmpdir(), "snap-r10-revert-race-"));
    try {
      const store = new CaptureLibraryStore({
        baseDir: join(workDir, "lib"),
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await store.init();

      let stillPhase: "idle" | "selecting" = "idle";
      let stillSessionId: string | null = null;
      let manager!: RecordingManager;
      const host: RecordingHost = {
        getDisplays: () => [
          {
            id: 1,
            bounds: fakeDisplay.bounds,
            workArea: fakeDisplay.workArea,
            scaleFactor: fakeDisplay.scaleFactor,
            isFocused: true,
          },
        ],
        getCursorScreenPoint: () => ({ x: 400, y: 300 }),
        listWindows: async () => [],
        getScreenPermission: () => "granted",
        openScreenPermissionGuide: () => undefined,
        requestMicrophoneAccess: async () => "granted",
        showMotionOverlay: (payloads, focusedDisplayId) =>
          pool.prepareAndShow(payloads, focusedDisplayId),
        hideOverlay: (expectedSessionId?: string) => {
          const ownerSessionId = expectedSessionId ?? manager.getStateSnapshot().sessionId;
          pool.hideMotionOverlay(ownerSessionId);
        },
        bridgeOverlayFromScreenshot: (request, prefs, lastSelection, downgraded) =>
          pool.bridgeToMotion(request, prefs, lastSelection, downgraded),
        revertOverlayToScreenshot: () => pool.revertToStill(),
        releaseBridgedScreenshotFrames: () => {
          const bridgedId = pool.consumeSavedStillSessionId();
          if (bridgedId) {
            if (pool.getActiveSessionId() === bridgedId) {
              pool.hideAll();
            }
            if (stillPhase !== "idle" && stillSessionId === bridgedId) {
              stillPhase = "idle";
              stillSessionId = null;
            }
          }
        },
        showBorderWindow: () => undefined,
        hideBorderWindow: () => undefined,
        showHudForArranging: () => undefined,
        showHudForRecording: () => undefined,
        updateHudCollapsed: () => undefined,
        moveHudBy: () => undefined,
        hideHud: () => undefined,
        showPreviewChip: () => undefined,
        dismissPreviewChip: () => undefined,
        notifyCaptureCreated: () => undefined,
        notifyHistoryChanged: () => undefined,
        openItemInStudio: () => undefined,
        createPinForImageItem: async () => ({ ok: true }),
        writePngToClipboard: async () => undefined,
        showSaveVideoDialog: async () => null,
        openQuickLook: async () => ({ ok: true }),
        broadcastState: () => undefined,
        broadcastMeter: () => undefined,
        broadcastToast: () => undefined,
        broadcastExportProgress: () => undefined,
        collectExclusionWindowIds: () => [],
        registerShortcut: () => true,
        unregisterShortcut: () => undefined,
      };
      manager = new RecordingManager({
        backend: createNoopBackend(),
        libraryStore: store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host,
      });

      // 1) Screenshot selection -> bridge to recording
      stillPhase = "selecting";
      stillSessionId = "still-race-1";
      await pool.prepareAndShow([makeStillPayload("still-race-1")], 1);
      assert.equal(
        (
          await manager.bridgeFromScreenshot({
            sessionId: "still-race-1",
            displayId: 1,
            selection: { x: 20, y: 20, width: 400, height: 300 },
            scaleFactor: 2,
          })
        ).ok,
        true,
      );

      // 2) Start revertToScreenshot while holding still overlay:ready in flight
      deferStillReady = true;
      const revertPromise = manager.revertToScreenshot();
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(pool.getActiveIntent(), "still");
      assert.ok(releaseDeferredStillReady, "Expected still overlay prepare to be awaiting ready");

      // 3) Trigger fullscreen screenshot hotkey path: cancelSelection() runs while revert is in flight
      await manager.cancelSelection();
      assert.equal(manager.getStateSnapshot().phase, "idle");
      assert.equal(stillPhase, "idle");
      assert.equal(slotWin.isVisible(), false);

      // 4) Late overlay:ready arrives after cancelSelection -> MUST NOT show fullscreen overlay!
      const fireLateReady = releaseDeferredStillReady as () => void;
      fireLateReady();
      const revertResult = await revertPromise;
      assert.equal(revertResult.ok, false);
      assert.equal(manager.getStateSnapshot().phase, "idle");
      assert.equal(stillPhase, "idle");
      assert.equal(pool.getActiveIntent(), null);
      assert.equal(pool.getActiveSessionId(), null);
      assert.equal(
        slotWin.isVisible(),
        false,
        "Late overlay:ready after cancelled revertToScreenshot MUST NOT show fullscreen overlay",
      );
      manager.dispose();
    } finally {
      pool.destroyAll();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("preserves HUD FIFO toast queue without shortening long toasts (Round-11 P2-1) and serializes revertToScreenshot vs begin (Round-11 P2-3)", async () => {
    // 1) Round-11 P2-1a: Renderer FIFO toast queue helper
    let queue: readonly HudToastEntry[] = [];
    queue = enqueueHudToast(
      queue,
      { id: "toast-a", tone: "warning", title: "Toast-A", durationMs: 5_000 },
      1,
    );
    queue = enqueueHudToast(
      queue,
      { id: "dup", tone: "info", title: "Dup-Old", durationMs: 2_000 },
      2,
    );
    queue = enqueueHudToast(
      queue,
      { id: "toast-b", tone: "error", title: "Toast-B", durationMs: 1_800 },
      3,
    );
    queue = enqueueHudToast(
      queue,
      { id: "dup", tone: "info", title: "Dup-New", durationMs: 2_500 },
      4,
    );

    assert.deepEqual(
      queue.map((t) => t.title),
      ["Toast-A", "Toast-B", "Dup-New"],
      "Cold-start FIFO burst MUST preserve Toast-A, Toast-B, and deduplicated Dup-New in order",
    );
    assert.equal(queue[0]?.seq, 1, "Active Toast-A seq MUST NOT change when shorter toast arrives");
    assert.equal(
      queue[0]?.durationMs,
      5_000,
      "Active 5000ms toast MUST NOT be cut short by a subsequent 1800ms toast",
    );

    queue = dismissHudToast(queue, "toast-a");
    assert.deepEqual(
      queue.map((t) => t.title),
      ["Toast-B", "Dup-New"],
    );
    queue = dismissHudToast(queue, "toast-b");
    assert.deepEqual(
      queue.map((t) => t.title),
      ["Dup-New"],
    );
    // Same-id update at head updates in place with new seq
    queue = enqueueHudToast(
      queue,
      { id: "dup", tone: "info", title: "Dup-Refreshed", durationMs: 3_000 },
      5,
    );
    assert.equal(queue.length, 1);
    assert.equal(queue[0]?.title, "Dup-Refreshed");
    assert.equal(queue[0]?.seq, 5);

    // 2) Round-11 P2-1b: Main RecordingHudWindow deadline extends monotonically for FIFO playback
    FakeBrowserWindow.instances = [];
    const hud = new RecordingHudWindow();
    const hudInternal = hud as unknown as { toastDeadlineMs: number };
    const beforeBurst = Date.now();
    hud.pushToast({ id: "cold-a", tone: "warning", title: "A", durationMs: 4_000 });
    hud.pushToast({ id: "cold-dup", tone: "info", title: "Dup-Old", durationMs: 4_000 });
    hud.pushToast({ id: "cold-b", tone: "error", title: "B", durationMs: 4_000 });
    hud.pushToast({ id: "cold-dup", tone: "info", title: "Dup-New", durationMs: 4_000 });
    const win = FakeBrowserWindow.instances.at(-1)!;
    hud.flushPendingToast(win.webContents as unknown as Electron.WebContents);
    assert.ok(
      hudInternal.toastDeadlineMs >= beforeBurst + 12_000,
      `HUD window deadline must cover full 12s cold-start FIFO burst, got ${hudInternal.toastDeadlineMs - beforeBurst}ms`,
    );

    // Live 5000ms toast followed by 1800ms toast MUST extend, never shrink, the window deadline
    const liveHud = new RecordingHudWindow();
    const liveInternal = liveHud as unknown as { toastDeadlineMs: number };
    liveHud.pushToast({ id: "init", tone: "info", title: "Init", durationMs: 1_000 });
    const liveWin = FakeBrowserWindow.instances.at(-1)!;
    liveHud.flushPendingToast(liveWin.webContents as unknown as Electron.WebContents);
    // Reset deadline by forcing a fresh burst
    liveInternal.toastDeadlineMs = 0;
    const tLong = Date.now();
    liveHud.pushToast({ id: "long-1", tone: "warning", title: "Long", durationMs: 5_000 });
    const deadlineAfterLong = liveInternal.toastDeadlineMs;
    assert.ok(deadlineAfterLong >= tLong + 5_000);
    liveHud.pushToast({ id: "short-2", tone: "info", title: "Short", durationMs: 1_800 });
    assert.ok(
      liveInternal.toastDeadlineMs >= deadlineAfterLong + 1_800,
      "Shorter live toast MUST extend rather than shorten the HUD window toast deadline",
    );
    hud.destroy();
    liveHud.destroy();

    // 3) Round-11 P2-3: Concurrent revertToScreenshot() + begin() MUST NOT corrupt state or leave selecting stuck
    const workDir = await mkdtemp(join(tmpdir(), "snap-r11-p2-3-"));
    try {
      const store = new CaptureLibraryStore({
        baseDir: workDir,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await store.init();

      let releaseRevert: ((ok: boolean) => void) | null = null;
      let releaseMic: ((perm: "granted") => void) | null = null;
      let holdMic = false;
      const host: RecordingHost = {
        getDisplays: () => [
          {
            id: 1,
            bounds: fakeDisplay.bounds,
            workArea: fakeDisplay.workArea,
            scaleFactor: 2,
            isFocused: true,
          },
        ],
        getCursorScreenPoint: () => ({ x: 400, y: 300 }),
        listWindows: async () => [],
        getScreenPermission: () => "granted",
        openScreenPermissionGuide: () => undefined,
        requestMicrophoneAccess: async () => {
          if (!holdMic) return "granted";
          return new Promise<"granted">((resolve) => {
            releaseMic = resolve;
          });
        },
        showMotionOverlay: async () => undefined,
        hideOverlay: () => undefined,
        bridgeOverlayFromScreenshot: async () => true,
        revertOverlayToScreenshot: async () =>
          new Promise<boolean>((resolve) => {
            releaseRevert = resolve;
          }),
        releaseBridgedScreenshotFrames: () => undefined,
        showHudForArranging: () => undefined,
        showHudForRecording: () => undefined,
        updateHudCollapsed: () => undefined,
        moveHudBy: () => undefined,
        hideHud: () => undefined,
        showBorderWindow: () => undefined,
        hideBorderWindow: () => undefined,
        showPreviewChip: () => undefined,
        dismissPreviewChip: () => undefined,
        notifyCaptureCreated: () => undefined,
        notifyHistoryChanged: () => undefined,
        openItemInStudio: () => undefined,
        createPinForImageItem: async () => ({ ok: true }),
        writePngToClipboard: async () => undefined,
        showSaveVideoDialog: async () => null,
        openQuickLook: async () => ({ ok: true }),
        broadcastState: () => undefined,
        broadcastMeter: () => undefined,
        broadcastToast: () => undefined,
        broadcastExportProgress: () => undefined,
        collectExclusionWindowIds: () => [],
        registerShortcut: () => true,
        unregisterShortcut: () => undefined,
      };

      const manager = new RecordingManager({
        backend: createNoopBackend(),
        libraryStore: store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host,
      });

      // Case A: revertToScreenshot in flight when user presses Enter (begin)
      const bridgeA = await manager.bridgeFromScreenshot({
        sessionId: "p2-3-a",
        displayId: 1,
        selection: { x: 20, y: 20, width: 400, height: 300 },
        scaleFactor: 2,
      });
      assert.equal(bridgeA.ok, true);
      const revertPromise = manager.revertToScreenshot();
      await new Promise((r) => setTimeout(r, 10));
      const concurrentBegin = await manager.begin({
        sessionId: manager.getStateSnapshot().sessionId ?? undefined,
        target: {
          kind: "region",
          displayId: 1,
          localRect: { x: 20, y: 20, width: 400, height: 300 },
          scaleFactor: 2,
        },
        format: "mp4",
        fps: 30,
        countdownSeconds: 3,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      assert.equal(
        concurrentBegin.ok,
        false,
        "begin() during in-flight revertToScreenshot() MUST be rejected cleanly",
      );
      assert.equal(manager.getStateSnapshot().phase, "selecting");
      const finishRevert = releaseRevert as ((ok: boolean) => void) | null;
      assert.ok(finishRevert);
      finishRevert(true);
      const revertRes = await revertPromise;
      assert.equal(revertRes.ok, true);
      assert.equal(manager.getStateSnapshot().phase, "idle");

      // Case B: begin() in flight when late revertToScreenshot() arrives -> returns cancelled: true
      holdMic = true;
      const bridgeB = await manager.bridgeFromScreenshot({
        sessionId: "p2-3-b",
        displayId: 1,
        selection: { x: 20, y: 20, width: 400, height: 300 },
        scaleFactor: 2,
      });
      assert.equal(bridgeB.ok, true);
      const beginPromise = manager.begin({
        sessionId: manager.getStateSnapshot().sessionId ?? undefined,
        target: {
          kind: "region",
          displayId: 1,
          localRect: { x: 20, y: 20, width: 400, height: 300 },
          scaleFactor: 2,
        },
        format: "mp4",
        fps: 30,
        countdownSeconds: 3,
        audio: { captureSystemAudio: false, captureMicrophone: true, microphoneDeviceId: null },
      });
      await new Promise((r) => setTimeout(r, 10));
      const lateRevert = await manager.revertToScreenshot();
      assert.equal(lateRevert.ok, false);
      assert.equal(
        lateRevert.cancelled,
        true,
        "Late revertToScreenshot during begin() MUST report cancelled: true so OverlayApp never calls discard(true)",
      );
      const finishMic = releaseMic as ((perm: "granted") => void) | null;
      assert.ok(finishMic);
      finishMic("granted");
      const beginRes = await beginPromise;
      assert.equal(beginRes.ok, true);
      assert.equal(manager.getStateSnapshot().phase, "countdown");
      manager.dispose();
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("closes Round-12 HUD & Overlay regressions: expired discard-confirm pruning (P1-10), head-refresh & 8-item FIFO timer sync (P2-1), and stale bridge ownership check (P2-7)", async () => {
    // 1) Round-12 P1-10: Two 3000ms toasts queued ahead of a 3000ms discard-confirm MUST prune
    // the expired confirmation before it can ever be shown, and session switch MUST clear old session toasts.
    const t0 = 10_000;
    let queue: readonly HudToastEntry[] = [];
    queue = enqueueHudToast(
      queue,
      { id: "t1", tone: "info", title: "T1", durationMs: 3_000 },
      1,
      3_500,
      8,
      t0,
    );
    queue = enqueueHudToast(
      queue,
      { id: "t2", tone: "info", title: "T2", durationMs: 3_000 },
      2,
      3_500,
      8,
      t0,
    );
    queue = enqueueHudToast(
      queue,
      {
        id: "discard-confirm",
        tone: "warning",
        title: "确认放弃本次录屏？",
        durationMs: 3_000,
        sessionId: "sess-1",
        expiresAtMs: t0 + 3_000,
        action: { id: "confirm-discard", label: "确认放弃" },
      },
      3,
      3_500,
      8,
      t0,
    );
    // T1 ends at t0+3000 -> T2 becomes head (discard-confirm is at boundary, still not expired at 3000)
    queue = dismissHudToast(queue, "t1", t0 + 3_000);
    assert.equal(queue[0]?.id, "t2");
    // T2 ends at t0+6000 -> discard-confirm (expiresAtMs = t0+3000) MUST be pruned and NEVER displayed
    queue = dismissHudToast(queue, "t2", t0 + 6_000);
    assert.equal(
      queue.length,
      0,
      "Expired discard-confirm behind two 3000ms toasts MUST be pruned before display",
    );
    // Session change MUST drop discard-confirm belonging to old session immediately
    const qSession = enqueueHudToast(
      [],
      {
        id: "discard-confirm",
        tone: "warning",
        title: "确认放弃本次录屏？",
        durationMs: 3_000,
        sessionId: "sess-old",
        expiresAtMs: t0 + 3_000,
      },
      4,
      3_500,
      8,
      t0,
    );
    assert.equal(computeHudToastDisplayMs(qSession[0]!, t0 + 1_000), 2_000);
    assert.equal(computeHudToastDisplayMs(qSession[0]!, t0 + 3_500), 0);
    assert.equal(
      pruneExpiredHudToasts(qSession, t0 + 1_000, "sess-new").length,
      0,
      "Switching recording session MUST purge previous session's discard-confirm toast",
    );

    // 2) Round-12 P2-1: Same-ID head refresh MUST preserve tail duration, and 8 x 4500ms valid
    // toasts MUST NOT be truncated by a 30s cap.
    FakeBrowserWindow.instances = [];
    const syncHud = new RecordingHudWindow();
    syncHud.pushToast({ id: "head-a", tone: "warning", title: "A1", durationMs: 5_000 });
    const syncWin = FakeBrowserWindow.instances.at(-1)!;
    syncHud.flushPendingToast(syncWin.webContents as unknown as Electron.WebContents);
    syncHud.pushToast({ id: "tail-b", tone: "info", title: "B", durationMs: 2_500 });
    await new Promise((r) => setTimeout(r, 40));
    const beforeRefresh = Date.now();
    // Refresh head-a (5000ms) while tail-b (2500ms) waits behind it -> remaining >= 7500ms
    syncHud.pushToast({ id: "head-a", tone: "warning", title: "A2", durationMs: 5_000 });
    assert.ok(
      syncHud.getToastDeadlineMs() >= beforeRefresh + 7_500,
      `Refreshed head (5000ms) + queued tail (2500ms) MUST yield >=7500ms remaining, got ${syncHud.getToastDeadlineMs() - beforeRefresh}ms`,
    );
    syncHud.destroy();

    FakeBrowserWindow.instances = [];
    const burstHud = new RecordingHudWindow();
    const burstStart = Date.now();
    for (let i = 1; i <= 8; i += 1) {
      burstHud.pushToast({ id: `burst-${i}`, tone: "info", title: `T${i}`, durationMs: 4_500 });
    }
    const burstWin = FakeBrowserWindow.instances.at(-1)!;
    burstHud.flushPendingToast(burstWin.webContents as unknown as Electron.WebContents);
    assert.ok(
      burstHud.getToastDeadlineMs() >= burstStart + 36_000,
      `8 x 4500ms valid toasts MUST NOT truncate at 30s, got ${burstHud.getToastDeadlineMs() - burstStart}ms`,
    );
    burstHud.destroy();

    // 3) Round-12 P2-7: Stale screenshot bridge A superseded by new screenshot B MUST return false
    // so main never unregisters screenshot B's Escape shortcut.
    FakeBrowserWindow.instances = [];
    const pool = new OverlayPool();
    pool.init();
    const slotWin = FakeBrowserWindow.instances.at(-1)!;
    const origSend = slotWin.webContents.send.bind(slotWin.webContents);
    let holdMotionPrepare = false;
    let releaseMotionA: (() => void) | null = null;
    slotWin.webContents.send = (channel: string, payload?: unknown) => {
      origSend(channel, payload);
      if (channel === IPC_CHANNELS.overlayPrepare && payload && typeof payload === "object") {
        const prep = payload as OverlayPreparePayload;
        if (prep.sessionId === "still-A" && prep.intent === "motion" && holdMotionPrepare) {
          releaseMotionA = () => {
            pool.notifyFrameReady(prep.sessionId, prep.displayId);
          };
          return;
        }
        queueMicrotask(() => {
          pool.notifyFrameReady(prep.sessionId, prep.displayId);
        });
      }
    };
    pool.notifyMounted(slotWin.webContents as unknown as Electron.WebContents);

    await pool.prepareAndShow([makeStillPayload("still-A")], 1);
    holdMotionPrepare = true;
    const bridgePromise = pool.bridgeToMotion(
      {
        sessionId: "still-A",
        displayId: 1,
        selection: { x: 100, y: 100, width: 300, height: 200 },
        scaleFactor: 2,
      },
      DEFAULT_RECORDING_PREFERENCES,
      null,
    );
    await new Promise((r) => setTimeout(r, 5));

    // New screenshot B supersedes still-A bridge while still-A motion prepare is in flight
    await pool.prepareAndShow([makeStillPayload("still-B")], 1);
    (releaseMotionA as (() => void) | null)?.();
    const staleBridgeOk = await bridgePromise;
    assert.equal(
      staleBridgeOk,
      false,
      "Superseded bridgeToMotion(still-A) MUST return false so screenshot B's Escape shortcut is never unregistered",
    );
    assert.equal(pool.getActiveSessionId(), "still-B");
    pool.destroyAll();
  });

  it("closes Round-13 HUD queue regressions: repeated flushPendingToast preserves active queue (P2-2) and forceHide syncs renderer queue reset before launch-failure toast (P2-3)", () => {
    // 1) Round-13 P2-2: Repeated flushPendingToast() MUST NOT wipe activeToasts or shrink deadline
    FakeBrowserWindow.instances = [];
    const hudP22 = new RecordingHudWindow();
    const startMs = Date.now();
    hudP22.pushToast({
      id: "r13-p22-a",
      tone: "warning",
      title: "告警 A",
      durationMs: 5_000,
    });
    hudP22.pushToast({
      id: "r13-p22-b",
      tone: "info",
      title: "提示 B",
      durationMs: 2_500,
    });
    const winP22 = FakeBrowserWindow.instances.at(-1)!;
    hudP22.flushPendingToast(winP22.webContents as unknown as Electron.WebContents);
    const deadlineAfterFirstFlush = hudP22.getToastDeadlineMs();
    assert.ok(
      deadlineAfterFirstFlush - startMs >= 7_400,
      `First flush deadline should cover 5000+2500+300ms (~7800ms), got ${deadlineAfterFirstFlush - startMs}ms`,
    );

    // Second flushPendingToast() (e.g. duplicate recording:get-state) MUST preserve active queue
    hudP22.flushPendingToast(winP22.webContents as unknown as Electron.WebContents);
    const deadlineAfterSecondFlush = hudP22.getToastDeadlineMs();
    assert.ok(
      deadlineAfterSecondFlush - startMs >= 7_400,
      `Second flush MUST preserve ~7800ms deadline, got ${deadlineAfterSecondFlush - startMs}ms`,
    );

    // Enqueuing a third toast after second flush MUST append behind the preserved 7500ms queue
    hudP22.pushToast({
      id: "r13-p22-c",
      tone: "info",
      title: "提示 C",
      durationMs: 2_500,
    });
    const deadlineAfterThirdToast = hudP22.getToastDeadlineMs();
    assert.ok(
      deadlineAfterThirdToast - startMs >= 9_800,
      `Third toast after repeated flush MUST extend beyond preserved queue (~10300ms), got ${deadlineAfterThirdToast - startMs}ms`,
    );
    hudP22.destroy();

    // 2) Round-13 P2-3: forceHide() clearing main activeToasts MUST send resetQueue: true on the
    // subsequent toast-only launch-failure toast so renderer drops stale 4500ms warnings and renders
    // the error toast immediately instead of hiding the window before it ever appears.
    FakeBrowserWindow.instances = [];
    const hudP23 = new RecordingHudWindow();
    hudP23.showForRecording(
      {
        phase: "recording",
        sessionId: "sess-p23",
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        countdownRemaining: 0,
        startedAtMs: 1_000,
        pausedAtMs: null,
        elapsedMs: 1_000,
        pauseReason: null,
        audio: {
          captureSystemAudio: false,
          captureMicrophone: false,
          microphoneDeviceId: null,
          micMuted: false,
          sysAudioMuted: false,
        },
        hudCollapsed: false,
        bridgedFromFrozenStill: false,
        lastSelection: null,
        pendingSelection: null,
        lastError: null,
        discardConfirmExpiresAtMs: null,
        micTestActive: false,
        target: {
          kind: "region",
          displayId: 1,
          localRect: { x: 100, y: 100, width: 320, height: 240 },
          scaleFactor: 2,
        },
      },
      { x: 100, y: 100, width: 320, height: 240 },
      fakeDisplay.workArea,
      true,
    );
    const winP23 = FakeBrowserWindow.instances.at(-1)!;
    hudP23.flushPendingToast(winP23.webContents as unknown as Electron.WebContents);

    // Simulate renderer queue mirroring IPC messages
    let rendererQueue: readonly HudToastEntry[] = [];
    let seq = 0;
    const applySentToasts = (fromIndex: number): void => {
      for (let i = fromIndex; i < winP23.webContents.sent.length; i += 1) {
        const msg = winP23.webContents.sent[i]!;
        if (msg.channel === IPC_CHANNELS.recordingToast) {
          rendererQueue = enqueueHudToast(
            rendererQueue,
            msg.payload as RecordingToastPayload,
            ++seq,
            3_500,
            undefined,
            Date.now(),
          );
        }
      }
    };

    const beforeWarnIdx = winP23.webContents.sent.length;
    hudP23.pushToast({
      id: "existing-warning",
      tone: "warning",
      title: "旧告警",
      durationMs: 4_500,
    });
    applySentToasts(beforeWarnIdx);
    assert.equal(rendererQueue.length, 1);
    assert.equal(rendererQueue[0]?.id, "existing-warning");

    // Recording launch fails -> main hides region HUD (forceHide), then emits 3500ms launch error
    hudP23.hide();
    const beforeErrIdx = winP23.webContents.sent.length;
    hudP23.pushToast({
      id: "launch-fail-error",
      tone: "error",
      title: "启动录屏失败",
      durationMs: 3_500,
    });
    const sentErrPayload = winP23.webContents.sent
      .slice(beforeErrIdx)
      .find((m) => m.channel === IPC_CHANNELS.recordingToast)?.payload as
      | RecordingToastPayload
      | undefined;
    assert.equal(
      sentErrPayload?.resetQueue,
      true,
      "First toast after forceHide() MUST carry resetQueue: true",
    );
    applySentToasts(beforeErrIdx);
    assert.equal(
      rendererQueue.length,
      1,
      "Renderer queue MUST drop stale pre-hide warning so error toast renders immediately",
    );
    assert.equal(rendererQueue[0]?.id, "launch-fail-error");
    hudP23.destroy();
  });

  it("closes Round-14 P2-2: true HUD reload replays surviving active + pending toasts in sync", async () => {
    FakeBrowserWindow.instances = [];
    const hud = new RecordingHudWindow();
    hud.pushToast({
      id: "toast-a",
      tone: "info",
      title: "通知 A",
      durationMs: 5_000,
    });
    const win = FakeBrowserWindow.instances.at(-1)!;
    // Initial page load subscribes and receives A
    hud.flushPendingToast(win.webContents as unknown as Electron.WebContents);
    assert.equal(
      win.webContents.sent.filter((m) => m.channel === IPC_CHANNELS.recordingToast).length,
      1,
    );

    // Wait briefly so A's remaining duration advances, then trigger a REAL page reload
    await new Promise((r) => setTimeout(r, 40));
    win.webContents.emit("did-start-loading");

    // Push toast B while the reloaded page is still loading
    hud.pushToast({
      id: "toast-b",
      tone: "warning",
      title: "通知 B",
      durationMs: 2_500,
    });

    // Reload finishes and new renderer (empty toast queue) subscribes via getState -> flushPendingToast
    win.webContents.emit("did-finish-load");
    const beforeReloadFlushIdx = win.webContents.sent.length;
    hud.flushPendingToast(win.webContents as unknown as Electron.WebContents);

    const replayed = win.webContents.sent
      .slice(beforeReloadFlushIdx)
      .filter((m) => m.channel === IPC_CHANNELS.recordingToast)
      .map((m) => m.payload as RecordingToastPayload);

    assert.equal(
      replayed.length,
      2,
      "Reloaded HUD page MUST receive both surviving active toast A and pending toast B",
    );
    assert.equal(replayed[0]?.id, "toast-a");
    assert.equal(replayed[0]?.resetQueue, true);
    assert.ok(
      typeof replayed[0]?.durationMs === "number" &&
        replayed[0].durationMs > 0 &&
        replayed[0].durationMs <= 5_000,
      `Replayed A duration should reflect remaining time, got ${replayed[0]?.durationMs}`,
    );
    assert.equal(replayed[1]?.id, "toast-b");
    assert.equal(replayed[1]?.durationMs, 2_500);

    // Mirror into fresh reloaded renderer queue and confirm both entries exist in FIFO order
    let reloadedRendererQueue: readonly HudToastEntry[] = [];
    let seq = 0;
    const now = Date.now();
    for (const payload of replayed) {
      reloadedRendererQueue = enqueueHudToast(
        reloadedRendererQueue,
        payload,
        ++seq,
        3_500,
        undefined,
        now,
      );
    }
    assert.deepEqual(
      reloadedRendererQueue.map((item) => item.id),
      ["toast-a", "toast-b"],
    );

    // A subsequent same-page duplicate flushPendingToast() MUST NOT re-send A or B
    const afterReloadFlushIdx = win.webContents.sent.length;
    hud.flushPendingToast(win.webContents as unknown as Electron.WebContents);
    assert.equal(
      win.webContents.sent
        .slice(afterReloadFlushIdx)
        .filter((m) => m.channel === IPC_CHANNELS.recordingToast).length,
      0,
      "Duplicate same-page flushPendingToast MUST NOT duplicate already-replayed toasts",
    );
    hud.destroy();
  });

  it("closes Round-15 P2-3: manually dismissed normal toast syncs to main so reload only replays remaining toasts", () => {
    FakeBrowserWindow.instances = [];
    const hud = new RecordingHudWindow();
    hud.pushToast({
      id: "toast-a",
      tone: "info",
      title: "通知 A",
      durationMs: 5_000,
    });
    hud.pushToast({
      id: "toast-b",
      tone: "warning",
      title: "通知 B",
      durationMs: 4_000,
    });
    const win = FakeBrowserWindow.instances.at(-1)!;
    const sender = win.webContents as unknown as Electron.WebContents;
    hud.flushPendingToast(sender);

    // User manually dismisses toast A in renderer -> IPC calls hud.dismissToast("toast-a", sender)
    hud.dismissToast("toast-a", sender);

    // Simulate real HUD page reload -> flushPendingToast MUST replay ONLY toast-b (NOT toast-a!)
    win.webContents.emit("did-start-loading");
    win.webContents.emit("did-finish-load");
    const beforeReloadIdx = win.webContents.sent.length;
    hud.flushPendingToast(sender);

    const replayed = win.webContents.sent
      .slice(beforeReloadIdx)
      .filter((m) => m.channel === IPC_CHANNELS.recordingToast)
      .map((m) => m.payload as RecordingToastPayload);

    assert.deepEqual(
      replayed.map((item) => item.id),
      ["toast-b"],
      "P2-3: Reload after manual dismissal of toast-a MUST replay ONLY [toast-b]",
    );
    assert.equal(replayed[0]?.resetQueue, true);

    // Dismissing the last remaining toast in toast-only mode hides the window cleanly
    hud.dismissToast("toast-b", sender);
    assert.equal(
      hud.isVisible(),
      false,
      "P2-3: Dismissing last toast in toast-only mode hides HUD",
    );
    hud.destroy();
  });

  it("closes Round-16 P2-4: stale dismiss with old deliverySeq MUST NOT delete refreshed same-ID toast (live or during reload)", () => {
    FakeBrowserWindow.instances = [];
    const hud = new RecordingHudWindow();
    hud.pushToast({
      id: "quit-blocked-lingering",
      tone: "warning",
      title: "旧退出提示",
      durationMs: 5_000,
    });
    const win = FakeBrowserWindow.instances.at(-1)!;
    const sender = win.webContents as unknown as Electron.WebContents;
    hud.flushPendingToast(sender);

    const firstDelivered = win.webContents.sent
      .filter((m) => m.channel === IPC_CHANNELS.recordingToast)
      .map((m) => m.payload as RecordingToastPayload)
      .at(-1)!;
    assert.equal(typeof firstDelivered.deliverySeq, "number");
    const oldSeq = firstDelivered.deliverySeq!;

    // Case 1: Live page — main refreshes same-ID toast, then stale dismiss from oldSeq arrives
    hud.pushToast({
      id: "quit-blocked-lingering",
      tone: "warning",
      title: "刷新后的退出提示",
      durationMs: 5_000,
    });
    const secondDelivered = win.webContents.sent
      .filter((m) => m.channel === IPC_CHANNELS.recordingToast)
      .map((m) => m.payload as RecordingToastPayload)
      .at(-1)!;
    assert.ok((secondDelivered.deliverySeq ?? 0) > oldSeq);

    hud.dismissToast("quit-blocked-lingering", sender, oldSeq);
    assert.equal(
      hud.isVisible(),
      true,
      "P2-4: Stale dismiss for oldSeq MUST NOT hide HUD or delete refreshed same-ID toast",
    );

    // Reload MUST still replay the refreshed toast
    win.webContents.emit("did-start-loading");
    win.webContents.emit("did-finish-load");
    const beforeReload1 = win.webContents.sent.length;
    hud.flushPendingToast(sender);
    const replayed1 = win.webContents.sent
      .slice(beforeReload1)
      .filter((m) => m.channel === IPC_CHANNELS.recordingToast)
      .map((m) => m.payload as RecordingToastPayload);
    assert.deepEqual(
      replayed1.map((t) => t.title),
      ["刷新后的退出提示"],
      "P2-4: Live stale dismiss MUST preserve refreshed toast across reload",
    );
    const replayedSeq = replayed1[0]!.deliverySeq!;

    // Case 2: Reloading page — main queues a refreshed same-ID toast into pendingToasts,
    // then a late dismiss for replayedSeq arrives before reload finishes.
    win.webContents.emit("did-start-loading");
    hud.pushToast({
      id: "quit-blocked-lingering",
      tone: "warning",
      title: "重载期间的新退出提示",
      durationMs: 5_000,
    });
    hud.dismissToast("quit-blocked-lingering", sender, replayedSeq);
    win.webContents.emit("did-finish-load");
    const beforeReload2 = win.webContents.sent.length;
    hud.flushPendingToast(sender);
    const replayed2 = win.webContents.sent
      .slice(beforeReload2)
      .filter((m) => m.channel === IPC_CHANNELS.recordingToast)
      .map((m) => m.payload as RecordingToastPayload);
    assert.deepEqual(
      replayed2.map((t) => t.title),
      ["重载期间的新退出提示"],
      "P2-4: Stale dismiss during reload MUST NOT wipe newer pending same-ID toast",
    );

    // Matching deliverySeq dismisses the current toast cleanly
    hud.dismissToast("quit-blocked-lingering", sender, replayed2[0]!.deliverySeq);
    assert.equal(hud.isVisible(), false);
    hud.destroy();
  });

  it("closes Round-17 HUD toast timer bugs: repeated pushState never extends deadline and combined active+pending queues drive timers", async () => {
    FakeBrowserWindow.instances = [];
    const hud = new RecordingHudWindow();

    // 1) Repeated pushState while a toast is active MUST NOT extend toastDeadlineMs
    const recordingSnapshot = {
      phase: "recording" as const,
      sessionId: "sess-r17-hud",
      format: "mp4" as const,
      fps: 30 as const,
      countdownSeconds: 0 as const,
      countdownRemaining: 0,
      startedAtMs: 1_000,
      pausedAtMs: null,
      elapsedMs: 1_000,
      pauseReason: null,
      audio: {
        captureSystemAudio: false,
        captureMicrophone: false,
        microphoneDeviceId: null,
        micMuted: false,
        sysAudioMuted: false,
      },
      hudCollapsed: false,
      bridgedFromFrozenStill: false,
      lastSelection: null,
      pendingSelection: null,
      lastError: null,
      discardConfirmExpiresAtMs: null,
      micTestActive: false,
      target: {
        kind: "region" as const,
        displayId: 1,
        localRect: { x: 100, y: 100, width: 400, height: 300 },
        scaleFactor: 1,
      },
    };
    hud.showForRecording(
      recordingSnapshot,
      { x: 100, y: 100, width: 400, height: 300 },
      { x: 0, y: 0, width: 1440, height: 900 },
    );
    const win = FakeBrowserWindow.instances.at(-1)!;
    const sender = win.webContents as unknown as Electron.WebContents;
    hud.flushPendingToast(sender);

    hud.pushToast({
      id: "normal-info",
      tone: "info",
      title: "普通提示",
      durationMs: 2_500,
    });
    const initialDeadline = hud.getToastDeadlineMs();
    assert.ok(initialDeadline > 0);

    await new Promise((resolve) => setTimeout(resolve, 60));
    hud.pushState({ ...recordingSnapshot, elapsedMs: 1_060 });
    assert.equal(
      hud.getToastDeadlineMs(),
      initialDeadline,
      "Round-17: Unchanged active toast MUST NOT have its deadline extended by periodic pushState ticks",
    );

    // When a discard-confirm toast is pruned by pushState while normal-info remains,
    // deadline shrinks (never increases above previous deadline)
    hud.pushToast({
      id: "discard-confirm",
      tone: "warning",
      title: "再按一次放弃录屏",
      durationMs: 3_000,
    });
    const expandedDeadline = hud.getToastDeadlineMs();
    assert.ok(expandedDeadline > initialDeadline);

    await new Promise((resolve) => setTimeout(resolve, 40));
    hud.pushState({ ...recordingSnapshot, elapsedMs: 1_100, discardConfirmExpiresAtMs: null });
    const prunedDeadline = hud.getToastDeadlineMs();
    assert.ok(
      prunedDeadline > 0 && prunedDeadline < expandedDeadline,
      `Round-17: Pruning discard-confirm should shrink deadline (${prunedDeadline} < ${expandedDeadline})`,
    );

    // 2) Combined activeToasts + pendingToasts remaining duration across reload & dismissToast
    win.webContents.emit("did-start-loading");
    hud.pushToast({
      id: "queued-during-reload",
      tone: "warning",
      title: "重载期间的新提示",
      durationMs: 4_000,
    });
    const combinedDeadline = hud.getToastDeadlineMs();
    assert.ok(
      combinedDeadline > prunedDeadline + 2_500,
      `Round-17: pushToast during reload MUST account for active + pending remaining time (${combinedDeadline} vs ${prunedDeadline})`,
    );

    // Dismissing active toast while pending toast remains MUST keep window expanded for pending toast
    hud.dismissToast("normal-info", sender);
    assert.ok(
      hud.getToastDeadlineMs() > Date.now() + 2_500,
      "Round-17: dismissToast MUST keep combined remaining time for queued pendingToasts",
    );

    // Pruning the only pending discard-confirm toast when activeToasts is empty immediately clears timer
    hud.dismissToast("queued-during-reload", sender);
    hud.pushToast({
      id: "discard-confirm",
      tone: "warning",
      title: "再按一次放弃录屏",
      durationMs: 3_000,
    });
    assert.ok(hud.getToastDeadlineMs() > 0);
    hud.pushState({ ...recordingSnapshot, elapsedMs: 1_200, discardConfirmExpiresAtMs: null });
    assert.equal(
      hud.getToastDeadlineMs(),
      0,
      "Round-17: Pruning the sole pending toast via pushState MUST immediately collapse toast timer",
    );

    // Round-18 P2-8: Under pauseReason="space-changed", pruning the last queued discard-confirm
    // toast via pushState() during HUD reload MUST preserve persistent banner and expanded height.
    const spacePausedSnapshot = {
      ...recordingSnapshot,
      phase: "paused" as const,
      pauseReason: "space-changed" as const,
      pausedAtMs: 1_200,
      discardConfirmExpiresAtMs: Date.now() + 3_000,
    };
    hud.pushState(spacePausedSnapshot);
    const expandedHeightBeforeReload = win.bounds.height;
    assert.ok(
      expandedHeightBeforeReload >= 120,
      `Round-18 P2-8: expected expanded height for space-changed banner, got ${expandedHeightBeforeReload}`,
    );

    win.webContents.emit("did-start-loading");
    hud.pushToast({
      id: "discard-confirm",
      tone: "warning",
      title: "再按一次放弃录屏",
      durationMs: 3_000,
    });
    assert.ok(hud.getToastDeadlineMs() > 0);

    hud.pushState({ ...spacePausedSnapshot, discardConfirmExpiresAtMs: null });
    assert.equal(hud.getToastDeadlineMs(), 0);
    assert.equal(
      win.bounds.height,
      expandedHeightBeforeReload,
      "Round-18 P2-8: Pruning final toast via pushState MUST NOT collapse active space-changed persistent banner",
    );
    hud.destroy();
  });

  it("preserves savedStillState and SessionFrameStore across bridgeToMotion, resumeFromArranging, and revertToStill prepare failures", async () => {
    FakeBrowserWindow.instances = [];
    const pool = new OverlayPool();
    const frameStore = new SessionFrameStore();
    let failMode: "none" | "motion-only" | "all" = "none";

    pool.init({
      onSavedStillCleared: (clearedSessionId) => {
        frameStore.clearSession(clearedSessionId);
      },
    });
    const slotWin = FakeBrowserWindow.instances.at(-1)!;
    const origSend = slotWin.webContents.send.bind(slotWin.webContents);
    slotWin.webContents.send = (channel: string, payload?: unknown) => {
      origSend(channel, payload);
      if (channel === IPC_CHANNELS.overlayPrepare && payload && typeof payload === "object") {
        const p = payload as OverlayPreparePayload;
        const shouldFail =
          failMode === "all" || (failMode === "motion-only" && p.intent === "motion");
        queueMicrotask(() => {
          if (shouldFail) {
            pool.notifyPrepareFailed(p.sessionId, p.displayId, "renderer prepare failed");
          } else {
            pool.notifyFrameReady(p.sessionId, p.displayId);
          }
        });
      }
    };
    pool.notifyMounted(slotWin.webContents as unknown as Electron.WebContents);

    const workDir = await mkdtemp(join(tmpdir(), "snap-overlay-pool-failure-"));
    try {
      const store = new CaptureLibraryStore({
        baseDir: join(workDir, "lib"),
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await store.init();

      let stillPhase: "idle" | "selecting" = "idle";
      let stillSessionId: string | null = null;
      let manager!: RecordingManager;

      const host: RecordingHost = {
        getDisplays: () => [
          {
            id: 1,
            bounds: fakeDisplay.bounds,
            workArea: fakeDisplay.workArea,
            scaleFactor: fakeDisplay.scaleFactor,
            isFocused: true,
          },
        ],
        getCursorScreenPoint: () => ({ x: 400, y: 300 }),
        listWindows: async () => [],
        getScreenPermission: () => "granted",
        openScreenPermissionGuide: () => undefined,
        requestMicrophoneAccess: async () => "granted",
        showMotionOverlay: (payloads, focusedDisplayId) =>
          pool.prepareAndShow(payloads, focusedDisplayId),
        hideOverlay: (expectedSessionId?: string) => {
          pool.hideMotionOverlay(expectedSessionId ?? manager.getStateSnapshot().sessionId);
        },
        bridgeOverlayFromScreenshot: (request, prefs, lastSelection, downgraded) =>
          pool.bridgeToMotion(request, prefs, lastSelection, downgraded),
        revertOverlayToScreenshot: () => pool.revertToStill(),
        releaseBridgedScreenshotFrames: () => {
          const bridgedId = pool.consumeSavedStillSessionId();
          if (bridgedId) {
            frameStore.clearSession(bridgedId);
            if (pool.getActiveSessionId() === bridgedId) {
              pool.hideAll();
            }
            if (stillPhase !== "idle" && stillSessionId === bridgedId) {
              stillPhase = "idle";
              stillSessionId = null;
            }
          }
        },
        showBorderWindow: () => undefined,
        hideBorderWindow: () => undefined,
        showHudForArranging: () => undefined,
        showHudForRecording: () => undefined,
        updateHudCollapsed: () => undefined,
        moveHudBy: () => undefined,
        hideHud: () => undefined,
        showPreviewChip: () => undefined,
        dismissPreviewChip: () => undefined,
        notifyCaptureCreated: () => undefined,
        notifyHistoryChanged: () => undefined,
        openItemInStudio: () => undefined,
        createPinForImageItem: async () => ({ ok: true }),
        writePngToClipboard: async () => undefined,
        showSaveVideoDialog: async () => null,
        openQuickLook: async () => ({ ok: true }),
        broadcastState: (snapshot) => {
          if (snapshot.phase === "idle" || snapshot.phase === "failed") {
            if (stillPhase === "idle" && pool.getActiveSessionId() === null) {
              pool.consumeSavedStillSessionId();
              frameStore.clearAllSessions();
            }
          }
        },
        broadcastMeter: () => undefined,
        broadcastToast: () => undefined,
        broadcastExportProgress: () => undefined,
        collectExclusionWindowIds: () => [],
        registerShortcut: () => true,
        unregisterShortcut: () => undefined,
      };

      manager = new RecordingManager({
        backend: createNoopBackend(),
        libraryStore: store,
        preferencesStore: new MemoryRecordingPreferencesStore(DEFAULT_RECORDING_PREFERENCES),
        host,
      });

      // Case A1: bridgeToMotion fails on motion-only error -> preserves savedStillState & restores frozen still overlay
      failMode = "none";
      stillPhase = "selecting";
      stillSessionId = "still-A1";
      frameStore.registerSessionFrame("still-A1", 1, Buffer.from("FRAME_A1"), "image/png");
      await pool.prepareAndShow([makeStillPayload("still-A1")], 1);

      failMode = "motion-only";
      const bridgeFailA1 = await manager.bridgeFromScreenshot({
        sessionId: "still-A1",
        displayId: 1,
        selection: { x: 100, y: 100, width: 400, height: 300 },
        scaleFactor: 2,
      });
      assert.equal(bridgeFailA1.ok, false);
      assert.equal(pool.hasSavedStillState(), true);
      assert.ok(frameStore.getSessionFrameByDisplay("still-A1", 1));
      assert.equal(slotWin.isVisible(), true);
      assert.equal(pool.getActiveSessionId(), "still-A1");
      assert.equal(pool.getActiveIntent(), "still");

      // Case A2: bridgeToMotion fails even when revertToStill also fails -> still preserves savedStillState & frameStore
      failMode = "all";
      const bridgeFailA2 = await manager.bridgeFromScreenshot({
        sessionId: "still-A1",
        displayId: 1,
        selection: { x: 100, y: 100, width: 400, height: 300 },
        scaleFactor: 2,
      });
      assert.equal(bridgeFailA2.ok, false);
      assert.equal(pool.hasSavedStillState(), true);
      assert.ok(frameStore.getSessionFrameByDisplay("still-A1", 1));

      // Reset between cases
      stillPhase = "idle";
      stillSessionId = null;
      pool.hideAll();
      frameStore.clearAllSessions();

      // Case B: bridgeToMotion -> enterArranging -> resumeFromArranging fails -> releaseBridgedScreenshotFrames cleans still session
      failMode = "none";
      stillPhase = "selecting";
      stillSessionId = "still-B";
      frameStore.registerSessionFrame("still-B", 1, Buffer.from("FRAME_B"), "image/png");
      await pool.prepareAndShow([makeStillPayload("still-B")], 1);
      assert.equal(
        (
          await manager.bridgeFromScreenshot({
            sessionId: "still-B",
            displayId: 1,
            selection: { x: 100, y: 100, width: 400, height: 300 },
            scaleFactor: 2,
          })
        ).ok,
        true,
      );
      assert.equal((await manager.enterArranging()).ok, true);

      failMode = "all";
      const resumeFail = await manager.resumeFromArranging();
      assert.equal(resumeFail.ok, false);
      assert.equal(manager.getStateSnapshot().phase, "idle");
      assert.equal(stillPhase, "idle");
      assert.equal(stillSessionId, null);
      assert.equal(pool.hasSavedStillState(), false);
      assert.equal(frameStore.getSessionFrameByDisplay("still-B", 1), null);

      // Case C: bridgeToMotion -> revertToScreenshot fails -> fallback cancelSelection cleans still session
      failMode = "none";
      stillPhase = "selecting";
      stillSessionId = "still-C";
      frameStore.registerSessionFrame("still-C", 1, Buffer.from("FRAME_C"), "image/png");
      await pool.prepareAndShow([makeStillPayload("still-C")], 1);
      assert.equal(
        (
          await manager.bridgeFromScreenshot({
            sessionId: "still-C",
            displayId: 1,
            selection: { x: 100, y: 100, width: 400, height: 300 },
            scaleFactor: 2,
          })
        ).ok,
        true,
      );

      failMode = "all";
      const revertFail = await manager.revertToScreenshot();
      assert.equal(revertFail.ok, false);
      assert.equal(pool.hasSavedStillState(), true);

      await manager.cancelSelection();
      assert.equal(manager.getStateSnapshot().phase, "idle");
      assert.equal(stillPhase, "idle");
      assert.equal(stillSessionId, null);
      assert.equal(pool.hasSavedStillState(), false);
      assert.equal(frameStore.getSessionFrameByDisplay("still-C", 1), null);

      manager.dispose();
    } finally {
      pool.destroyAll();
      await rm(workDir, { recursive: true, force: true });
    }
  });
});
