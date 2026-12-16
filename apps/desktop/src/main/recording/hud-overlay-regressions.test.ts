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
import { CaptureLibraryStore } from "../storage";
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
          if (bridgedId && stillPhase !== "idle") {
            stillPhase = "idle";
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

      // Flow 4: Cancel countdown, then cancel selection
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
      assert.equal(manager.getStateSnapshot().bridgedFromFrozenStill, false);
      await manager.cancelSelection(); // cancels countdown -> returns to selecting
      assert.equal(manager.getStateSnapshot().phase, "selecting");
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

      // Keep DEFAULT_RECORDING_PREFERENCES checked via direct bridgeToMotion check
      assert.equal(DEFAULT_RECORDING_PREFERENCES.fps, 30);
      manager.dispose();
    } finally {
      pool.destroyAll();
      await rm(workDir, { recursive: true, force: true });
    }
  });
});
