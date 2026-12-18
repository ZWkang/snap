import assert from "node:assert/strict";
import type { ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import {
  RECORDING_LIMITS,
  isVideoProjectDocumentV1,
  isVideoProjectDocumentV2,
  type RecordingTarget,
  type Rect,
  type RedactEffectBlock,
} from "@snap/core";
import {
  RECORDING_DYNAMIC_HOTKEYS,
  type AudioDevicesSnapshot,
  type BridgeFromScreenshotRequest,
  type CaptureItemSummary,
  type NativeRecordingPermissions,
  type OverlayPreparePayload,
  type PreviewChipPayload,
  type RecordingClickPayload,
  type RecordingKeystrokePayload,
  type RecordingMeterPayload,
  type RecordingStateSnapshot,
  type RecordingToastPayload,
  type ScreenPermissionState,
  type VideoExportProgressPayload,
  type WindowSnapTarget,
} from "../../shared/ipc";
import { formatShortcutLabel } from "../../shared/platform";
import {
  computeVideoExportSyncState,
  resolveInitialExportedArtifact,
} from "../../renderer/src/studio/video-timeline-math";
import {
  CaptureLibraryStore,
  computeVideoDocumentDigest,
  isValidVideoProjectDocument,
} from "../storage";
import { resolveVideoMediaVariantPath } from "../studio-window-helpers";
import type {
  ClipboardFileHelperResult,
  ExtractFrameHelperOptions,
  ExtractFrameHelperResult,
  RecordHelperCommand,
  RecordHelperConfig,
  RecordHelperEvent,
  RecordingBackend,
  RecordingBackendCapabilities,
  RecordingSessionHandle,
  RecoverHelperResult,
  StartRecordingOptions,
  TranscodeHelperConfig,
  TranscodeHelperEvent,
  TranscodeJobHandle,
} from "./backend";
import { MacOsSckRecordingBackend } from "./macos-sck-backend";
import {
  normalizeTimelinePreviewOptions,
  parseRecordHelperEvent,
  parseTimelinePreviewPayload,
  parseTranscodeHelperEvent,
} from "./macos-sck-backend";
import { RecordingManager, type RecordingHost, type RecordingTimerAdapter } from "./manager";
import { MemoryRecordingPreferencesStore } from "./preferences";
import { parseCgWindowIdFromMediaSourceId } from "./window-id";
import {
  WINDOWS_RECORDING_PARTS_DIR,
  WindowsFfmpegRecordingBackend,
} from "./windows-ffmpeg-backend";

interface ScheduledTimer {
  readonly id: number;
  readonly callback: () => void;
  readonly intervalMs: number | null;
  dueAtMs: number;
  cleared: boolean;
}

class FakeClock {
  nowMs = 1_700_000_000_000;
  private nextId = 1;
  private readonly timers = new Map<number, ScheduledTimer>();

  readonly adapter: RecordingTimerAdapter = {
    setTimeout: (callback, ms) => {
      const id = this.nextId++;
      this.timers.set(id, {
        id,
        callback,
        intervalMs: null,
        dueAtMs: this.nowMs + ms,
        cleared: false,
      });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: (handle) => {
      const entry = this.timers.get(handle as unknown as number);
      if (entry) {
        entry.cleared = true;
        this.timers.delete(entry.id);
      }
    },
    setInterval: (callback, ms) => {
      const id = this.nextId++;
      this.timers.set(id, {
        id,
        callback,
        intervalMs: ms,
        dueAtMs: this.nowMs + ms,
        cleared: false,
      });
      return id as unknown as ReturnType<typeof setInterval>;
    },
    clearInterval: (handle) => {
      const entry = this.timers.get(handle as unknown as number);
      if (entry) {
        entry.cleared = true;
        this.timers.delete(entry.id);
      }
    },
  };

  async advance(ms: number): Promise<void> {
    const target = this.nowMs + ms;
    while (true) {
      let nextDue: ScheduledTimer | null = null;
      for (const timer of this.timers.values()) {
        if (timer.cleared || timer.dueAtMs > target) continue;
        if (!nextDue || timer.dueAtMs < nextDue.dueAtMs) {
          nextDue = timer;
        }
      }
      if (!nextDue) break;
      this.nowMs = nextDue.dueAtMs;
      if (nextDue.intervalMs !== null) {
        nextDue.dueAtMs = this.nowMs + nextDue.intervalMs;
      } else {
        nextDue.cleared = true;
        this.timers.delete(nextDue.id);
      }
      nextDue.callback();
      await flushMicrotasks();
    }
    this.nowMs = target;
    await flushMicrotasks();
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for async condition");
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

class MockRecordingSessionHandle implements RecordingSessionHandle {
  readonly sessionId: string;
  readonly config: RecordHelperConfig;
  readonly commands: RecordHelperCommand[] = [];
  killed = false;
  autoEmitStoppedOnStop = true;
  private readonly listeners = new Set<(event: RecordHelperEvent) => void>();
  private resolveExit!: (res: { code: number | null; signal: NodeJS.Signals | null }) => void;
  private readonly exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  constructor(config: RecordHelperConfig) {
    this.sessionId = config.sessionId;
    this.config = config;
    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
  }

  emit(event: RecordHelperEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  finishProcess(code: number | null = 0): void {
    this.resolveExit({ code, signal: null });
  }

  async sendCommand(command: RecordHelperCommand): Promise<void> {
    this.commands.push(command);
    if (command.type === "stop" && this.autoEmitStoppedOnStop) {
      await writeFile(this.config.outputPath, Buffer.alloc(1024, 0x55));
      await writeFile(this.config.posterPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      this.emit({
        type: "stopped",
        sessionId: this.sessionId,
        outputPath: this.config.outputPath,
        posterPath: this.config.posterPath,
        durationMs: 4_500,
        width: 1280,
        height: 720,
        fps: this.config.fps,
        codec: "h264",
        sizeBytes: 1024,
        hasSystemAudio: this.config.captureSystemAudio,
        hasMicAudio: this.config.captureMicrophone,
        aborted: false,
      });
      this.finishProcess(0);
    } else if (command.type === "abort") {
      this.finishProcess(0);
    }
  }

  onEvent(listener: (event: RecordHelperEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  waitForExit(): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> {
    return this.exitPromise;
  }

  kill(): void {
    this.killed = true;
    this.finishProcess(null);
  }
}

class MockRecordingBackend implements RecordingBackend {
  available = true;
  inputMonitoringPermission: ScreenPermissionState | undefined = undefined;
  readonly startedConfigs: RecordHelperConfig[] = [];
  readonly transcodeConfigs: TranscodeHelperConfig[] = [];
  readonly copiedFiles: string[] = [];
  lastSession: MockRecordingSessionHandle | null = null;
  autoEmitStoppedOnStop = true;
  delayTranscode = false;
  transcodeControls: {
    readonly emitProgress: (p: number) => void;
    readonly resolveDone: () => Promise<void>;
  } | null = null;
  getTimelinePreview?: RecordingBackend["getTimelinePreview"];

  isAvailable(): boolean {
    return this.available;
  }

  async getPermissions(): Promise<NativeRecordingPermissions> {
    return {
      screen: "granted",
      microphone: "granted",
      ...(this.inputMonitoringPermission !== undefined
        ? { inputMonitoring: this.inputMonitoringPermission }
        : {}),
      macOsVersion: "15.4",
      supportsSystemAudio: true,
      supportsNativeMicrophone: true,
    };
  }

  async listAudioDevices(): Promise<AudioDevicesSnapshot> {
    return {
      inputs: [{ id: "mic-1", name: "Built-in Mic", isDefault: true, isBuiltIn: true }],
      outputs: [{ id: "spk-1", name: "Speakers", isDefault: true, isBuiltIn: true }],
      echoRisk: true,
    };
  }

  async startRecording(
    config: RecordHelperConfig,
    _options?: StartRecordingOptions,
  ): Promise<RecordingSessionHandle> {
    this.startedConfigs.push(config);
    const handle = new MockRecordingSessionHandle(config);
    handle.autoEmitStoppedOnStop = this.autoEmitStoppedOnStop;
    this.lastSession = handle;
    return handle;
  }

  startTranscode(config: TranscodeHelperConfig, jobId = "mock-job"): TranscodeJobHandle {
    this.transcodeConfigs.push(config);
    const listeners = new Set<(event: TranscodeHelperEvent) => void>();
    let cancelled = false;
    let resolveDoneFn!: (event: Extract<TranscodeHelperEvent, { readonly type: "done" }>) => void;
    let rejectDoneFn!: (err: Error) => void;

    const done = new Promise<Extract<TranscodeHelperEvent, { readonly type: "done" }>>(
      (resolve, reject) => {
        resolveDoneFn = resolve;
        rejectDoneFn = reject;
      },
    );

    const completeNow = async (): Promise<void> => {
      if (cancelled) return;
      await writeFile(config.outputPath, Buffer.alloc(512, 0x77));
      const doneEvent: Extract<TranscodeHelperEvent, { readonly type: "done" }> = {
        type: "done",
        outputPath: config.outputPath,
        durationMs: 4_500,
        width: 720,
        height: 404,
        sizeBytes: 512,
        format: config.format,
      };
      for (const listener of listeners) {
        listener(doneEvent);
      }
      resolveDoneFn(doneEvent);
    };

    if (this.delayTranscode) {
      this.transcodeControls = {
        emitProgress: (progress: number) => {
          for (const listener of listeners) {
            listener({ type: "progress", progress, stage: "encoding" });
          }
        },
        resolveDone: completeNow,
      };
    } else {
      queueMicrotask(() => {
        for (const listener of listeners) {
          listener({ type: "progress", progress: 0.5, stage: "encoding" });
        }
        void completeNow();
      });
    }

    return {
      jobId,
      onEvent: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      cancel: () => {
        cancelled = true;
        for (const listener of listeners) {
          listener({ type: "error", code: "cancelled", message: "已取消" });
        }
        rejectDoneFn(new Error("Transcode cancelled"));
      },
      done,
    };
  }

  async recoverRecording(
    _damagedPath: string,
    outputPath: string,
    posterPath: string,
  ): Promise<RecoverHelperResult> {
    await writeFile(outputPath, Buffer.alloc(640, 0x33));
    await writeFile(posterPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    return {
      ok: true,
      recovered: true,
      durationMs: 3200,
      width: 1280,
      height: 720,
      sizeBytes: 640,
    };
  }

  getCapabilities(): RecordingBackendCapabilities {
    return {
      supportsWindowCapture: true,
      supportsLiveMute: true,
      hidesCursorInRaw: true,
    };
  }

  async extractFrame(
    _videoPath: string,
    _timeMs: number,
    outputPngPath: string,
    _options?: ExtractFrameHelperOptions,
  ): Promise<ExtractFrameHelperResult> {
    await writeFile(outputPngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    return { ok: true, outputPath: outputPngPath, width: 1280, height: 720 };
  }

  async copyFileToClipboard(filePath: string): Promise<ClipboardFileHelperResult> {
    this.copiedFiles.push(filePath);
    return { ok: true };
  }
}

interface MockHostContext {
  readonly host: RecordingHost;
  readonly registeredShortcuts: Map<string, () => void>;
  readonly toasts: RecordingToastPayload[];
  readonly states: RecordingStateSnapshot[];
  readonly meters: RecordingMeterPayload[];
  readonly keystrokes: RecordingKeystrokePayload[];
  readonly clicks: RecordingClickPayload[];
  readonly previewPayloads: PreviewChipPayload[];
  readonly exportProgressEvents: VideoExportProgressPayload[];
  readonly createdItems: CaptureItemSummary[];
  readonly openedInStudio: string[];
  readonly pinnedItems: string[];
  readonly quickLookPaths: string[];
  screenPermission: ScreenPermissionState;
  micPermission: ScreenPermissionState;
  permissionGuideOpenedCount: number;
  overlayVisible: boolean;
  borderRect: Rect | null;
  hudMode: "hidden" | "arranging" | "recording";
  bridgedActive: boolean;
  bridgedFramesReleased: number;
  revertedToScreenshotCount: number;
  failShortcutRegistrations: Set<string>;
}

function createMockHost(): MockHostContext {
  const registeredShortcuts = new Map<string, () => void>();
  const toasts: RecordingToastPayload[] = [];
  const states: RecordingStateSnapshot[] = [];
  const meters: RecordingMeterPayload[] = [];
  const keystrokes: RecordingKeystrokePayload[] = [];
  const clicks: RecordingClickPayload[] = [];
  const previewPayloads: PreviewChipPayload[] = [];
  const exportProgressEvents: VideoExportProgressPayload[] = [];
  const createdItems: CaptureItemSummary[] = [];
  const openedInStudio: string[] = [];
  const pinnedItems: string[] = [];
  const quickLookPaths: string[] = [];
  const failShortcutRegistrations = new Set<string>();

  const ctx: MockHostContext = {
    registeredShortcuts,
    toasts,
    states,
    meters,
    keystrokes,
    clicks,
    previewPayloads,
    exportProgressEvents,
    createdItems,
    openedInStudio,
    pinnedItems,
    quickLookPaths,
    screenPermission: "granted",
    micPermission: "granted",
    permissionGuideOpenedCount: 0,
    overlayVisible: false,
    borderRect: null,
    hudMode: "hidden",
    bridgedActive: false,
    bridgedFramesReleased: 0,
    revertedToScreenshotCount: 0,
    failShortcutRegistrations,
    host: {
      getDisplays: () => [
        {
          id: 1,
          bounds: { x: 0, y: 0, width: 1440, height: 900 },
          workArea: { x: 0, y: 24, width: 1440, height: 876 },
          scaleFactor: 2,
          isFocused: true,
        },
      ],
      getCursorScreenPoint: () => ({ x: 500, y: 400 }),
      listWindows: async () => [],
      getScreenPermission: () => ctx.screenPermission,
      openScreenPermissionGuide: () => {
        ctx.permissionGuideOpenedCount += 1;
      },
      requestMicrophoneAccess: async () => ctx.micPermission,
      showMotionOverlay: async () => {
        ctx.overlayVisible = true;
      },
      hideOverlay: () => {
        ctx.overlayVisible = false;
      },
      bridgeOverlayFromScreenshot: async () => {
        ctx.overlayVisible = true;
        ctx.bridgedActive = true;
        return true;
      },
      revertOverlayToScreenshot: async () => {
        if (!ctx.bridgedActive) return false;
        ctx.bridgedActive = false;
        ctx.revertedToScreenshotCount += 1;
        return true;
      },
      releaseBridgedScreenshotFrames: () => {
        ctx.bridgedActive = false;
        ctx.bridgedFramesReleased += 1;
      },
      showBorderWindow: (rect) => {
        ctx.borderRect = rect;
      },
      hideBorderWindow: () => {
        ctx.borderRect = null;
      },
      showHudForArranging: () => {
        ctx.hudMode = "arranging";
      },
      showHudForRecording: () => {
        ctx.hudMode = "recording";
      },
      updateHudCollapsed: () => undefined,
      moveHudBy: () => undefined,
      hideHud: () => {
        ctx.hudMode = "hidden";
      },
      collectExclusionWindowIds: (excludePins) => (excludePins ? [101, 102, 201] : [101, 102]),
      showPreviewChip: (payload) => {
        previewPayloads.push(payload);
      },
      dismissPreviewChip: () => undefined,
      registerShortcut: (accelerator, callback) => {
        if (failShortcutRegistrations.has(accelerator)) {
          return false;
        }
        registeredShortcuts.set(accelerator, callback);
        return true;
      },
      unregisterShortcut: (accelerator) => {
        registeredShortcuts.delete(accelerator);
      },
      broadcastState: (snapshot) => {
        states.push(snapshot);
      },
      broadcastMeter: (meter) => {
        meters.push(meter);
      },
      broadcastKeystroke: (payload) => {
        keystrokes.push(payload);
      },
      broadcastClick: (payload) => {
        clicks.push(payload);
      },
      broadcastToast: (toast) => {
        toasts.push(toast);
      },
      broadcastExportProgress: (event) => {
        exportProgressEvents.push(event);
      },
      notifyCaptureCreated: (item) => {
        createdItems.push(item);
      },
      notifyHistoryChanged: () => undefined,
      openItemInStudio: (itemId) => {
        openedInStudio.push(itemId);
      },
      createPinForImageItem: async (itemId) => {
        pinnedItems.push(itemId);
        return { ok: true, pinId: `pin-${itemId}` };
      },
      writePngToClipboard: async () => undefined,
      showSaveVideoDialog: async () => null,
      openQuickLook: async (filePath) => {
        quickLookPaths.push(filePath);
        return { ok: true };
      },
    },
  };

  return ctx;
}

const SAMPLE_REGION: RecordingTarget = {
  kind: "region",
  displayId: 1,
  localRect: { x: 100, y: 120, width: 640, height: 360 },
  scaleFactor: 2,
};

const SAMPLE_WINDOW: RecordingTarget = {
  kind: "window",
  windowId: 888,
  displayId: 1,
  scaleFactor: 2,
  bounds: { x: 100, y: 100, width: 800, height: 600 },
  appName: "Terminal",
  windowTitle: "zsh",
};

function createFakeFfmpegChild() {
  const ee = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(ee, {
    stdin,
    stdout,
    stderr,
    pid: 90_000 + Math.floor(Math.random() * 9_000),
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    killed: false,
    kill: () => false,
  }) as unknown as ChildProcess;
  return {
    child,
    emitSpawn: () => ee.emit("spawn"),
    emitProgress: (text: string) => stdout.write(text),
    emitClose: (code: number | null, signal: NodeJS.Signals | null = null) => {
      (child as unknown as { exitCode: number | null }).exitCode = code;
      (child as unknown as { signalCode: NodeJS.Signals | null }).signalCode = signal;
      ee.emit("exit", code, signal);
      ee.emit("close", code, signal);
    },
  };
}

function makeR15Redact(
  id: string,
  clipId: string,
  sourceStartMs: number,
  sourceEndMs: number,
  mode: "blur" | "mosaic",
): RedactEffectBlock {
  return {
    id,
    kind: "redact",
    enabled: true,
    clipId,
    sourceStartMs,
    sourceEndMs,
    mode,
    intensity: 0.8,
    origin: "manual",
    rect: { x: 0.1, y: 0.1, width: 0.4, height: 0.4 },
  };
}

describe("RecordingManager full lifecycle & guards", () => {
  it("enforces 600ms stop debounce, dynamic hotkey registration/cleanup, and blocks screenshot hotkeys", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-mgr-debounce-"));
    try {
      const clock = new FakeClock();
      const backend = new MockRecordingBackend();
      const hostCtx = createMockHost();
      const store = new CaptureLibraryStore({
        baseDir: workDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await store.init();

      const manager = new RecordingManager({
        backend,
        libraryStore: store,
        preferencesStore: new MemoryRecordingPreferencesStore({ countdownSeconds: 0 }),
        host: hostCtx.host,
        now: () => clock.nowMs,
        timers: clock.adapter,
      });
      await manager.init();

      assert.equal((await manager.startSelection()).ok, true);
      assert.equal(hostCtx.overlayVisible, true);

      const begun = await manager.begin({
        target: SAMPLE_REGION,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      assert.equal(begun.ok, true);
      assert.equal(manager.isBlockingScreenshotHotkeys(), true);
      assert.deepEqual(hostCtx.borderRect, { x: 100, y: 120, width: 640, height: 360 });
      assert.equal(hostCtx.hudMode, "recording");
      assert.equal(hostCtx.registeredShortcuts.has(RECORDING_DYNAMIC_HOTKEYS.pauseResume), true);
      assert.equal(hostCtx.registeredShortcuts.has(RECORDING_DYNAMIC_HOTKEYS.discard), true);
      assert.equal(hostCtx.registeredShortcuts.has(RECORDING_DYNAMIC_HOTKEYS.markHighlight), true);
      assert.equal(backend.startedConfigs[0]?.hideSystemCursor, true);
      assert.ok(backend.startedConfigs[0]?.telemetryPath?.endsWith("telemetry.jsonl"));
      assert.deepEqual(backend.startedConfigs[0]?.excludeWindowIds, [101, 102, 201]);

      backend.lastSession?.emit({
        type: "started",
        sessionId: backend.lastSession.sessionId,
        width: 1280,
        height: 720,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });

      // Within 600ms -> Ctrl+Shift+V is debounced and ignored
      await clock.advance(350);
      await manager.handleRecordHotkey();
      assert.equal(manager.getStateSnapshot().phase, "recording");

      // After >=600ms -> Ctrl+Shift+V stops, finalizes v2 demo-pro project, does NOT auto-copy raw.mp4 (on-demand export)
      await clock.advance(300);
      await manager.handleRecordHotkey();
      assert.equal(manager.getStateSnapshot().phase, "idle");
      assert.equal(hostCtx.registeredShortcuts.has(RECORDING_DYNAMIC_HOTKEYS.pauseResume), false);
      assert.equal(hostCtx.registeredShortcuts.has(RECORDING_DYNAMIC_HOTKEYS.discard), false);
      assert.equal(hostCtx.registeredShortcuts.has(RECORDING_DYNAMIC_HOTKEYS.markHighlight), false);
      assert.equal(hostCtx.createdItems.length, 1);
      assert.equal(backend.copiedFiles.length, 0);
      assert.equal(
        hostCtx.previewPayloads.at(-1)?.badgeText,
        `已存 · 打开编辑或 ${formatShortcutLabel("CommandOrControl+C", process.platform)} 导出`,
      );

      const createdId = hostCtx.createdItems[0]!.id;
      const loadedDoc = await manager.getVideoDocument(createdId);
      assert.ok(loadedDoc);
      assert.equal(loadedDoc.document.version, 2);
      assert.equal(loadedDoc.document.globalEffects.preset, "demo-pro");
      assert.equal(loadedDoc.document.globalEffects.backdrop.preset, "pr-compact");
      assert.equal(loadedDoc.document.source.cursorHiddenInRaw, true);

      // On-demand export with copy writes composited file to clipboard
      const exportRes = await manager.exportVideo({
        itemId: createdId,
        preset: "mp4-original",
        mode: "copy",
      });
      assert.equal(exportRes.ok, true);
      assert.equal(backend.copiedFiles.length, 1);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("enforces Ctrl+Shift+X discard double-confirm when elapsedMs >= 3s and expires after 3s", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-mgr-discard-"));
    try {
      const clock = new FakeClock();
      const backend = new MockRecordingBackend();
      const hostCtx = createMockHost();
      const store = new CaptureLibraryStore({
        baseDir: workDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await store.init();

      const manager = new RecordingManager({
        backend,
        libraryStore: store,
        preferencesStore: new MemoryRecordingPreferencesStore({ countdownSeconds: 0 }),
        host: hostCtx.host,
        now: () => clock.nowMs,
        timers: clock.adapter,
      });
      await manager.init();

      await manager.startSelection();
      await manager.begin({
        target: SAMPLE_REGION,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });

      // Emit meter at 4000ms (>=3s threshold)
      backend.lastSession?.emit({
        type: "meter",
        elapsedMs: 4_000,
        micRms: 0,
        sysRms: 0,
        bytesWritten: 2048,
      });

      // 1st press arms confirmation toast with direct clickable confirm action
      const first = await manager.discard(false);
      assert.equal(first.ok, false);
      assert.equal(first.needsConfirm, true);
      assert.ok(
        hostCtx.toasts.some(
          (t) =>
            t.id === "discard-confirm" &&
            t.title.includes("确认放弃") &&
            t.action?.id === "confirm-discard",
        ),
      );
      assert.equal(manager.getStateSnapshot().phase, "recording");

      // Wait >3s so confirmation window expires
      await clock.advance(RECORDING_LIMITS.discardConfirmWindowMs + 100);
      const expiredRetry = await manager.discard(false);
      assert.equal(expiredRetry.ok, false);
      assert.equal(expiredRetry.needsConfirm, true);

      // 2nd press within 3s confirms discard
      await clock.advance(1_000);
      const confirmed = await manager.discard(false);
      assert.equal(confirmed.ok, true);
      assert.equal(manager.getStateSnapshot().phase, "idle");
      assert.equal(hostCtx.createdItems.length, 0);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("auto-pauses region recording on space-changed while continuing single-window recording", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-mgr-space-"));
    try {
      const clock = new FakeClock();
      const backend = new MockRecordingBackend();
      const hostCtx = createMockHost();
      const store = new CaptureLibraryStore({
        baseDir: workDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await store.init();

      const manager = new RecordingManager({
        backend,
        libraryStore: store,
        preferencesStore: new MemoryRecordingPreferencesStore({ countdownSeconds: 0 }),
        host: hostCtx.host,
        now: () => clock.nowMs,
        timers: clock.adapter,
      });
      await manager.init();

      // Region target -> space-changed triggers auto-pause
      await manager.startSelection();
      await manager.begin({
        target: SAMPLE_REGION,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      backend.lastSession?.emit({ type: "space-changed" });
      await flushMicrotasks();

      assert.equal(manager.getStateSnapshot().phase, "paused");
      assert.equal(manager.getStateSnapshot().pauseReason, "space-changed");
      assert.ok(hostCtx.toasts.some((t) => t.action?.id === "resume"));
      await manager.discard(true);

      // Window target -> space-changed does NOT pause and border window is not mounted
      await manager.startSelection();
      await manager.begin({
        target: SAMPLE_WINDOW,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      assert.equal(hostCtx.borderRect, null);
      backend.lastSession?.emit({ type: "space-changed" });
      await flushMicrotasks();
      assert.equal(manager.getStateSnapshot().phase, "recording");
      await manager.discard(true);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("enforces Disk Guard (<500MB refuse, <300MB force stop) and 30min remind / 60min auto-stop on pause", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-mgr-guards-"));
    try {
      const clock = new FakeClock();
      const backend = new MockRecordingBackend();
      const hostCtx = createMockHost();
      let freeBytes = 400 * 1024 * 1024; // 400MB -> refuse start
      const store = new CaptureLibraryStore({
        baseDir: workDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: freeBytes / 4096, bsize: 4096 }),
      });
      await store.init();

      const manager = new RecordingManager({
        backend,
        libraryStore: store,
        preferencesStore: new MemoryRecordingPreferencesStore({ countdownSeconds: 0 }),
        host: hostCtx.host,
        now: () => clock.nowMs,
        timers: clock.adapter,
      });
      await manager.init();

      const refused = await manager.startSelection();
      assert.equal(refused.ok, false);
      assert.ok(hostCtx.toasts.some((t) => t.title.includes("<500MB")));

      // Increase disk to 10GB, start recording, then drop below 300MB during 5s Disk Guard check
      freeBytes = 10 * 1024 * 1024 * 1024;
      await manager.startSelection();
      await manager.begin({
        target: SAMPLE_REGION,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });

      freeBytes = 200 * 1024 * 1024; // <300MB -> force stop on next 5s poll
      await clock.advance(5_000);
      await waitForCondition(() => manager.getStateSnapshot().phase === "idle");
      assert.equal(manager.getStateSnapshot().phase, "idle");
      assert.equal(hostCtx.createdItems.length, 1);
      assert.ok(hostCtx.toasts.some((t) => t.title.includes("300MB")));

      // Pause 30min reminder & 60min auto-finalize
      freeBytes = 10 * 1024 * 1024 * 1024;
      await manager.startSelection();
      await manager.begin({
        target: SAMPLE_REGION,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      await manager.pause("user");
      assert.equal(manager.getStateSnapshot().phase, "paused");

      await clock.advance(RECORDING_LIMITS.pauseRemindMs);
      assert.equal(manager.getStateSnapshot().phase, "paused");
      assert.ok(hostCtx.toasts.some((t) => t.title.includes("30 分钟")));

      await clock.advance(RECORDING_LIMITS.pauseAutoStopMs - RECORDING_LIMITS.pauseRemindMs);
      await waitForCondition(() => manager.getStateSnapshot().phase === "idle");
      assert.equal(manager.getStateSnapshot().phase, "idle");
      assert.equal(hostCtx.createdItems.length, 2);
      assert.ok(hostCtx.toasts.some((t) => t.title.includes("60 分钟")));
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("supports bridgeFromScreenshot / revertToScreenshot, arranging round-trip, and countdown skip/cancel", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-mgr-bridge-"));
    try {
      const clock = new FakeClock();
      const backend = new MockRecordingBackend();
      const hostCtx = createMockHost();
      const store = new CaptureLibraryStore({
        baseDir: workDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await store.init();

      const manager = new RecordingManager({
        backend,
        libraryStore: store,
        preferencesStore: new MemoryRecordingPreferencesStore({ countdownSeconds: 3 }),
        host: hostCtx.host,
        now: () => clock.nowMs,
        timers: clock.adapter,
      });
      await manager.init();

      // 1) Bridge from frozen still screenshot -> revert losslessly without releasing frames
      const bridgeReq: BridgeFromScreenshotRequest = {
        sessionId: "still-sess-1",
        displayId: 1,
        selection: SAMPLE_REGION.localRect,
        scaleFactor: 2,
      };
      assert.equal((await manager.bridgeFromScreenshot(bridgeReq)).ok, true);
      assert.equal(manager.getStateSnapshot().phase, "selecting");
      assert.equal(manager.getStateSnapshot().bridgedFromFrozenStill, true);
      assert.equal(hostCtx.bridgedFramesReleased, 0);

      assert.equal((await manager.revertToScreenshot()).ok, true);
      assert.equal(manager.getStateSnapshot().phase, "idle");
      assert.equal(hostCtx.revertedToScreenshotCount, 1);
      assert.equal(hostCtx.bridgedFramesReleased, 0);

      // 2) Arranging round-trip preserves pendingSelection
      await manager.startSelection();
      assert.equal((await manager.enterArranging(SAMPLE_REGION)).ok, true);
      assert.equal(manager.getStateSnapshot().phase, "arranging");
      assert.deepEqual(manager.getStateSnapshot().pendingSelection, SAMPLE_REGION);
      assert.equal(hostCtx.hudMode, "arranging");
      assert.equal(hostCtx.overlayVisible, false);

      assert.equal((await manager.resumeFromArranging()).ok, true);
      assert.equal(manager.getStateSnapshot().phase, "selecting");
      assert.deepEqual(manager.getStateSnapshot().target, SAMPLE_REGION);
      assert.equal(hostCtx.hudMode, "hidden");
      assert.equal(hostCtx.overlayVisible, true);

      // 3) Countdown: Esc returns to selecting, Ctrl+Shift+V skips directly to recording
      await manager.begin({
        target: SAMPLE_REGION,
        format: "mp4",
        fps: 30,
        countdownSeconds: 3,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      assert.equal(manager.getStateSnapshot().phase, "countdown");
      assert.equal(manager.getStateSnapshot().countdownRemaining, 3);
      assert.equal(hostCtx.registeredShortcuts.has("Escape"), true);

      // Simulate pressing Escape during countdown -> back to selecting
      hostCtx.registeredShortcuts.get("Escape")?.();
      assert.equal(manager.getStateSnapshot().phase, "selecting");

      // Begin again with 3s countdown and skip via Ctrl+Shift+V
      await manager.begin({
        target: SAMPLE_REGION,
        format: "mp4",
        fps: 30,
        countdownSeconds: 3,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      await clock.advance(1_000);
      assert.equal(manager.getStateSnapshot().countdownRemaining, 2);

      await manager.handleRecordHotkey();
      assert.equal(manager.getStateSnapshot().phase, "recording");
      assert.equal(hostCtx.bridgedFramesReleased, 1);
      await manager.discard(true);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("handles finalizing >250ms capsule, macOS 15 permission-revoked gently, export refCount lock, frame extract & recovery", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-mgr-studio-"));
    try {
      const clock = new FakeClock();
      const backend = new MockRecordingBackend();
      const hostCtx = createMockHost();
      const store = new CaptureLibraryStore({
        baseDir: workDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await store.init();

      const manager = new RecordingManager({
        backend,
        libraryStore: store,
        preferencesStore: new MemoryRecordingPreferencesStore({ countdownSeconds: 0 }),
        host: hostCtx.host,
        now: () => clock.nowMs,
        timers: clock.adapter,
      });
      await manager.init();

      // 1) Delayed stop triggers >250ms finalizing capsule in PreviewChip
      backend.autoEmitStoppedOnStop = false;
      await manager.startSelection();
      await manager.begin({
        target: SAMPLE_REGION,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      const stopPromise = manager.stop();
      await clock.advance(300);
      assert.ok(hostCtx.previewPayloads.some((p) => p.finalizingJob != null));

      const session = backend.lastSession!;
      await writeFile(session.config.outputPath, Buffer.alloc(1024, 0x42));
      await writeFile(session.config.posterPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      session.emit({
        type: "stopped",
        sessionId: session.sessionId,
        outputPath: session.config.outputPath,
        posterPath: session.config.posterPath,
        durationMs: 5_000,
        width: 1280,
        height: 720,
        fps: 30,
        codec: "h264",
        sizeBytes: 1024,
        hasSystemAudio: false,
        hasMicAudio: false,
        aborted: false,
      });
      session.finishProcess(0);

      const stopRes = await stopPromise;
      assert.equal(stopRes.ok, true);
      const savedVideo = stopRes.item!;

      // 2) Export holds item refCount lock while transcoding and releases in finally
      backend.delayTranscode = true;
      const exportPromise = manager.exportVideo({
        itemId: savedVideo.id,
        preset: "mp4-pr-10mb",
        mode: "copy",
      });
      await waitForCondition(() => backend.transcodeControls !== null);
      assert.equal(store.getItemRefCount(savedVideo.id), 1);

      backend.transcodeControls?.emitProgress(0.6);
      await backend.transcodeControls?.resolveDone();
      const exportRes = await exportPromise;
      assert.equal(exportRes.ok, true);
      assert.equal(store.getItemRefCount(savedVideo.id), 0);
      assert.ok(hostCtx.exportProgressEvents.some((e) => e.status === "done"));

      // 3) Frame extraction creates image capture item with logical Retina dimensions and opens in Studio / Pin
      const extracted = await manager.extractVideoFrame(savedVideo.id, 1200, { action: "pin" });
      assert.equal(extracted.ok, true);
      assert.equal(extracted.item?.mediaKind, "image");
      assert.equal(extracted.item?.scaleFactor, 2);
      assert.equal(extracted.item?.width, 640);
      assert.equal(extracted.item?.height, 360);
      assert.equal(hostCtx.pinnedItems.length, 1);

      // 4) QuickLook invokes host with primary media path
      const ql = await manager.openQuickLook(savedVideo.id);
      assert.equal(ql.ok, true);
      assert.equal(hostCtx.quickLookPaths.length, 1);

      // 5) Crash orphan recovery imports into library and removes staging dir
      const orphan = await store.createStagingSession("orphan-crash-1");
      await writeFile(orphan.rawVideoPath, Buffer.alloc(512, 0x99));
      const list = await manager.listRecoverableRecordings();
      assert.equal(list.length, 1);
      const recovered = await manager.recoverRecording("orphan-crash-1");
      assert.equal(recovered.ok, true);
      assert.equal((await manager.listRecoverableRecordings()).length, 0);

      // 6) macOS 15 -3801 permission-revoked falls back gently without opening PermissionGuide
      backend.autoEmitStoppedOnStop = true;
      await manager.startSelection();
      await manager.begin({
        target: SAMPLE_REGION,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      backend.lastSession?.emit({
        type: "permission-revoked",
        message: "SCStream error -3801 user declined TCC",
      });
      await flushMicrotasks();
      assert.equal(manager.getStateSnapshot().phase, "failed");
      assert.equal(hostCtx.permissionGuideOpenedCount, 0);
      assert.ok(hostCtx.toasts.some((t) => t.action?.id === "open-settings"));
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("degrades dynamic hotkey conflicts, manages mic test teardown, and flushes active recording on quit", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-mgr-conflict-"));
    try {
      const clock = new FakeClock();
      const backend = new MockRecordingBackend();
      const hostCtx = createMockHost();
      hostCtx.failShortcutRegistrations.add(RECORDING_DYNAMIC_HOTKEYS.pauseResume);

      let micStopped = false;
      const hostWithMic: RecordingHost = {
        ...hostCtx.host,
        startMicTestMeter: async () => () => {
          micStopped = true;
        },
      };

      const store = new CaptureLibraryStore({
        baseDir: workDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await store.init();

      const manager = new RecordingManager({
        backend,
        libraryStore: store,
        preferencesStore: new MemoryRecordingPreferencesStore({ countdownSeconds: 0 }),
        host: hostWithMic,
        now: () => clock.nowMs,
        timers: clock.adapter,
      });
      await manager.init();

      // Mic test starts cleanly and is guaranteed released when recording begins
      await manager.startSelection();
      assert.equal((await manager.testMicStart("mic-1")).ok, true);
      assert.equal(manager.isMicTestActive(), true);

      await manager.begin({
        target: SAMPLE_REGION,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      assert.equal(micStopped, true);
      assert.equal(manager.isMicTestActive(), false);

      // Ctrl+Shift+K conflict degrades gracefully with toast while Ctrl+Shift+X still registers
      const snap = manager.getStateSnapshot();
      assert.equal(snap.registeredHotkeys?.pauseResume, false);
      assert.equal(snap.registeredHotkeys?.discard, true);
      assert.ok(
        hostCtx.toasts.some((t) =>
          t.title.includes(
            formatShortcutLabel(RECORDING_DYNAMIC_HOTKEYS.pauseResume, process.platform),
          ),
        ),
      );

      // Async quit flush saves the active recording cleanly before exit
      await manager.flushForQuit(3_000);
      assert.equal(manager.getStateSnapshot().phase, "idle");
      assert.equal(hostCtx.createdItems.length, 1);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("dispatches START_SELECTION before bridgeOverlayFromScreenshot, rolls back on failure, re-shows overlay on restart countdown, and avoids stale target on Ctrl+Shift+V", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-mgr-fixes-"));
    try {
      const clock = new FakeClock();
      const backend = new MockRecordingBackend();
      const hostCtx = createMockHost();

      let snapshotDuringBridge: RecordingStateSnapshot | null = null;
      let allowBridge = true;
      let managerRef: RecordingManager | null = null;

      const hostWithBridgeProbe: RecordingHost = {
        ...hostCtx.host,
        bridgeOverlayFromScreenshot: async () => {
          snapshotDuringBridge = managerRef?.getStateSnapshot() ?? null;
          if (!allowBridge) return false;
          hostCtx.overlayVisible = true;
          hostCtx.bridgedActive = true;
          return true;
        },
      };

      const store = new CaptureLibraryStore({
        baseDir: workDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await store.init();

      const manager = new RecordingManager({
        backend,
        libraryStore: store,
        preferencesStore: new MemoryRecordingPreferencesStore({ countdownSeconds: 3 }),
        host: hostWithBridgeProbe,
        now: () => clock.nowMs,
        timers: clock.adapter,
      });
      managerRef = manager;
      await manager.init();

      // 1) Bridge with windowTarget: state is ALREADY selecting+window during bridgeOverlayFromScreenshot
      const bridgeReq: BridgeFromScreenshotRequest = {
        sessionId: "still-window-1",
        displayId: 1,
        selection: { x: 100, y: 100, width: 800, height: 600 },
        scaleFactor: 2,
        windowTarget: {
          windowId: 888,
          appName: "Terminal",
          title: "zsh",
          bounds: { x: 100, y: 100, width: 800, height: 600 },
        },
      };
      assert.equal((await manager.bridgeFromScreenshot(bridgeReq)).ok, true);
      assert.ok(snapshotDuringBridge !== null);
      const probed = snapshotDuringBridge as RecordingStateSnapshot;
      assert.equal(probed.phase, "selecting");
      assert.equal(probed.bridgedFromFrozenStill, true);
      assert.equal(probed.target?.kind, "window");

      // 2) Pressing Ctrl+Shift+V while in selecting must NOT start recording with stale target
      await manager.handleRecordHotkey();
      assert.equal(manager.getStateSnapshot().phase, "selecting");
      assert.equal(backend.startedConfigs.length, 0);

      // Cancel and verify bridge rollback to idle if bridgeOverlayFromScreenshot returns false
      await manager.cancelSelection();
      allowBridge = false;
      const failedBridge = await manager.bridgeFromScreenshot(bridgeReq);
      assert.equal(failedBridge.ok, false);
      assert.equal(manager.getStateSnapshot().phase, "idle");

      // 3) restart() with 3s countdown re-shows motion overlay and Escape returns to selecting cleanly
      await manager.startSelection();
      await manager.begin({
        target: SAMPLE_REGION,
        format: "mp4",
        fps: 30,
        countdownSeconds: 3,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      await manager.handleRecordHotkey(); // skip initial countdown -> recording
      assert.equal(manager.getStateSnapshot().phase, "recording");
      assert.equal(hostCtx.overlayVisible, false);

      assert.equal((await manager.restart()).ok, true);
      assert.equal(manager.getStateSnapshot().phase, "countdown");
      assert.equal(hostCtx.overlayVisible, true);
      assert.equal(hostCtx.registeredShortcuts.has("Escape"), true);

      hostCtx.registeredShortcuts.get("Escape")?.();
      assert.equal(manager.getStateSnapshot().phase, "selecting");
      assert.equal(hostCtx.overlayVisible, true);
      await manager.cancelSelection();

      // 4) GIF finalizing clears 250ms timer and pushes progress via broadcastExportProgress (not repeated showPreviewChip)
      backend.delayTranscode = true;
      hostCtx.previewPayloads.length = 0;
      hostCtx.exportProgressEvents.length = 0;
      await manager.startSelection();
      await manager.begin({
        target: SAMPLE_REGION,
        format: "gif",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });

      const stopPromise = manager.stop();
      await waitForCondition(() => backend.transcodeControls !== null);
      // Advance past 250ms finalizing delay — timer must have been cleared so cancellable:true stays intact
      await clock.advance(400);
      const countBeforeProgress = hostCtx.previewPayloads.length;
      assert.equal(countBeforeProgress, 1);
      assert.equal(hostCtx.previewPayloads[0]?.finalizingJob?.cancellable, true);

      backend.transcodeControls?.emitProgress(0.4);
      backend.transcodeControls?.emitProgress(0.8);
      assert.equal(hostCtx.previewPayloads.length, countBeforeProgress);
      assert.equal(hostCtx.exportProgressEvents.filter((e) => e.status === "running").length, 2);

      await backend.transcodeControls?.resolveDone();
      const stoppedGif = await stopPromise;
      assert.equal(stoppedGif.ok, true);
      assert.equal(stoppedGif.item?.mediaKind, "gif");
      assert.ok(stoppedGif.item?.mediaUrl?.includes("/exported?v="));
      assert.equal(hostCtx.previewPayloads.length, 2);
      assert.equal(hostCtx.previewPayloads[1]?.finalizingJob, null);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("parses CGWindowID from getMediaSourceId() and validates helper NDJSON events strictly", () => {
    assert.equal(parseCgWindowIdFromMediaSourceId("window:42819:0"), 42819);
    assert.equal(parseCgWindowIdFromMediaSourceId("window:9001"), 9001);
    assert.equal(parseCgWindowIdFromMediaSourceId("screen:1:0"), null);
    assert.equal(parseCgWindowIdFromMediaSourceId("window:0:0"), null);
    assert.equal(parseCgWindowIdFromMediaSourceId("invalid"), null);

    assert.deepEqual(
      parseRecordHelperEvent({
        type: "meter",
        elapsedMs: 1200,
        micRms: 0.25,
        sysRms: 0.5,
        bytesWritten: 4096,
      }),
      {
        type: "meter",
        elapsedMs: 1200,
        micRms: 0.25,
        sysRms: 0.5,
        bytesWritten: 4096,
      },
    );
    assert.equal(parseRecordHelperEvent({ type: "meter", elapsedMs: "bad" }), null);

    assert.deepEqual(
      parseTranscodeHelperEvent(
        { type: "progress", progress: 1.5, stage: "muxing" },
        "mp4-pr-10mb",
      ),
      { type: "progress", progress: 1, stage: "muxing" },
    );
  });

  it("opens unified floating review on stop, caches timeline preview, and supports same-target retake", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-mgr-post-review-"));
    try {
      const clock = new FakeClock();
      const backend = new MockRecordingBackend();
      let previewCalls = 0;
      backend.getTimelinePreview = async () => {
        previewCalls += 1;
        return {
          ok: true,
          durationMs: 4_500,
          hasAudio: true,
          thumbnails: [{ timeMs: 500, dataUrl: "data:image/jpeg;base64,/9j/test" }],
          waveformPeaks: [0.1, 0.8, 0.4, 0.0],
        };
      };

      const hostCtx = createMockHost();
      const reviewOpenedIds: string[] = [];
      let reviewHideCount = 0;
      const reviewHost: RecordingHost = {
        ...hostCtx.host,
        openRecordingReview: (itemId) => {
          reviewOpenedIds.push(itemId);
        },
        hideRecordingReview: () => {
          reviewHideCount += 1;
        },
      };

      const store = new CaptureLibraryStore({
        baseDir: workDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await store.init();

      const manager = new RecordingManager({
        backend,
        libraryStore: store,
        preferencesStore: new MemoryRecordingPreferencesStore({ countdownSeconds: 0 }),
        host: reviewHost,
        now: () => clock.nowMs,
        timers: clock.adapter,
      });
      await manager.init();

      await manager.startSelection();
      await manager.begin({
        target: SAMPLE_REGION,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: true, captureMicrophone: false, microphoneDeviceId: null },
      });

      const stopRes = await manager.stop();
      assert.equal(stopRes.ok, true);
      assert.ok(stopRes.item);
      assert.deepEqual(reviewOpenedIds, [stopRes.item.id]);
      assert.equal(hostCtx.previewPayloads.length, 0);

      // Timeline preview is fetched once and served from cache until invalidated
      const firstPreview = await manager.getVideoTimelinePreview(stopRes.item.id);
      const secondPreview = await manager.getVideoTimelinePreview(stopRes.item.id);
      assert.equal(firstPreview.ok, true);
      assert.equal(secondPreview.thumbnails.length, 1);
      assert.equal(previewCalls, 1);

      manager.invalidateTimelinePreview(stopRes.item.id);
      await manager.getVideoTimelinePreview(stopRes.item.id);
      assert.equal(previewCalls, 2);

      // Retake reuses lastSelection and hides floating review window before launching
      const retakeRes = await manager.retakeLastTarget();
      assert.equal(retakeRes.ok, true);
      assert.equal(reviewHideCount, 2); // once in startSelection, once in retakeLastTarget
      assert.equal(manager.getStateSnapshot().phase, "recording");
      assert.equal(backend.startedConfigs.length, 2);
      await manager.discard(true);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("sanitizes malformed timeline-preview payloads and clamps CLI preview options", () => {
    for (const bad of [null, undefined, "oops", 123, []]) {
      const parsed = parseTimelinePreviewPayload(bad);
      assert.equal(parsed.ok, false);
      assert.deepEqual(parsed.thumbnails, []);
      assert.deepEqual(parsed.waveformPeaks, []);
      assert.ok(parsed.error);
    }

    const sanitized = parseTimelinePreviewPayload({
      ok: true,
      durationMs: -500,
      hasAudio: true,
      thumbnails: [
        null,
        { timeMs: Number.NaN, dataUrl: "data:image/jpeg;base64,abc" },
        { timeMs: Number.POSITIVE_INFINITY, dataUrl: "data:image/jpeg;base64,abc" },
        { timeMs: 250, dataUrl: 12345 },
        { timeMs: 250, dataUrl: "" },
        { timeMs: -40.4, dataUrl: "data:image/jpeg;base64,neg" },
        { timeMs: 1234.6, dataUrl: "data:image/jpeg;base64,ok" },
      ],
      waveformPeaks: [-0.5, 0.25, 1.8, Number.NaN, Number.POSITIVE_INFINITY, "bad", null, 0],
    });

    assert.equal(sanitized.ok, true);
    assert.equal(sanitized.durationMs, 0);
    assert.equal(sanitized.hasAudio, true);
    assert.deepEqual(sanitized.thumbnails, [
      { timeMs: 0, dataUrl: "data:image/jpeg;base64,neg" },
      { timeMs: 1235, dataUrl: "data:image/jpeg;base64,ok" },
    ]);
    assert.deepEqual(sanitized.waveformPeaks, [0, 0.25, 1, 0]);

    assert.deepEqual(
      normalizeTimelinePreviewOptions({ frameCount: 0, peakCount: 500, thumbWidth: 9999 }),
      { frameCount: 1, peakCount: 200, thumbWidth: 360 },
    );
    assert.deepEqual(
      normalizeTimelinePreviewOptions({ frameCount: -5, peakCount: 1, thumbWidth: 10 }),
      { frameCount: 1, peakCount: 8, thumbWidth: 64 },
    );
    assert.deepEqual(
      normalizeTimelinePreviewOptions({
        frameCount: Number.NaN,
        peakCount: Number.POSITIVE_INFINITY,
        thumbWidth: Number.NaN,
      }),
      { frameCount: 12, peakCount: 80, thumbWidth: 180 },
    );
  });

  it("enforces retakeLastTarget preflight ordering, arranging guard, countdown flows, rollback, and target liveness", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-mgr-retake-hardening-"));
    try {
      const clock = new FakeClock();
      const backend = new MockRecordingBackend();
      const hostCtx = createMockHost();
      let reviewHideCount = 0;
      let freeBlocks = 10_000_000;
      let liveWindows: Array<{
        windowId: number;
        appName: string;
        title: string;
        bounds: Rect;
      }> = [
        {
          windowId: 777,
          appName: "Code",
          title: "snap",
          bounds: { x: 80, y: 90, width: 800, height: 600 },
        },
      ];
      let liveDisplays = [
        {
          id: 1,
          bounds: { x: 0, y: 0, width: 1440, height: 900 },
          workArea: { x: 0, y: 24, width: 1440, height: 876 },
          scaleFactor: 2,
          isFocused: true,
        },
        {
          id: 2,
          bounds: { x: 1440, y: 0, width: 1920, height: 1080 },
          workArea: { x: 1440, y: 24, width: 1920, height: 1056 },
          scaleFactor: 2,
          isFocused: false,
        },
      ];
      const openedReviewCalls: Array<{ itemId: string; displayId?: number }> = [];
      let onShowOverlayHook: (() => Promise<void> | void) | null = null;

      const customHost: RecordingHost = {
        ...hostCtx.host,
        getDisplays: () => liveDisplays,
        listWindows: async () => liveWindows,
        showMotionOverlay: async (payloads, focusedDisplayId) => {
          await hostCtx.host.showMotionOverlay(payloads, focusedDisplayId);
          if (onShowOverlayHook) {
            await onShowOverlayHook();
          }
        },
        openRecordingReview: (itemId, preferredDisplayId) => {
          openedReviewCalls.push({ itemId, displayId: preferredDisplayId });
        },
        hideRecordingReview: () => {
          reviewHideCount += 1;
        },
      };

      const store = new CaptureLibraryStore({
        baseDir: workDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: freeBlocks, bsize: 4096 }),
      });
      await store.init();

      const prefsStore = new MemoryRecordingPreferencesStore({ countdownSeconds: 3 });
      const manager = new RecordingManager({
        backend,
        libraryStore: store,
        preferencesStore: prefsStore,
        host: customHost,
        now: () => clock.nowMs,
        timers: clock.adapter,
      });
      await manager.init();

      // 1. Cold start without lastSelection falls back cleanly to startSelection()
      const coldRes = await manager.retakeLastTarget();
      assert.equal(coldRes.ok, true);
      assert.equal(manager.getStateSnapshot().phase, "selecting");
      await manager.cancelSelection();

      // Seed lastSelection on secondary display (id: 2)
      const secondaryRegion: RecordingTarget = {
        kind: "region",
        displayId: 2,
        localRect: { x: 50, y: 60, width: 640, height: 360 },
        scaleFactor: 2,
      };
      await manager.startSelection();
      await manager.begin({
        target: secondaryRegion,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      const stopRes = await manager.stop();
      assert.equal(stopRes.ok, true);
      assert.equal(openedReviewCalls.length, 1);
      assert.equal(openedReviewCalls[0]?.displayId, 2);

      // 2. Arranging phase must block retakeLastTarget without leaking overlay
      await manager.startSelection();
      await manager.enterArranging(secondaryRegion);
      assert.equal(manager.getStateSnapshot().phase, "arranging");
      hostCtx.overlayVisible = false;
      const arrangingRetake = await manager.retakeLastTarget();
      assert.equal(arrangingRetake.ok, false);
      assert.equal(manager.getStateSnapshot().phase, "arranging");
      assert.equal(hostCtx.overlayVisible, false);
      await manager.cancelArranging();

      // 3. Preflight failures MUST return BEFORE hiding review window or presenting overlay
      const hidesBeforePreflight = reviewHideCount;
      hostCtx.screenPermission = "denied";
      const permFail = await manager.retakeLastTarget();
      assert.equal(permFail.ok, false);
      assert.equal(permFail.needsPermission, true);
      assert.equal(reviewHideCount, hidesBeforePreflight);
      assert.equal(hostCtx.overlayVisible, false);
      assert.deepEqual(manager.getStateSnapshot().lastSelection, secondaryRegion);
      hostCtx.screenPermission = "granted";

      freeBlocks = 10; // < 500MB
      const diskFail = await manager.retakeLastTarget();
      assert.equal(diskFail.ok, false);
      assert.equal(reviewHideCount, hidesBeforePreflight);
      assert.equal(hostCtx.overlayVisible, false);
      assert.deepEqual(manager.getStateSnapshot().lastSelection, secondaryRegion);
      freeBlocks = 10_000_000;

      await prefsStore.update({ captureMicrophone: true });
      hostCtx.micPermission = "denied";
      const micFail = await manager.retakeLastTarget();
      assert.equal(micFail.ok, false);
      assert.equal(micFail.needsPermission, true);
      assert.equal(reviewHideCount, hidesBeforePreflight);
      assert.equal(hostCtx.overlayVisible, false);
      hostCtx.micPermission = "granted";
      await prefsStore.update({ captureMicrophone: false });

      // 4. Countdown > 0: Escape cancels back to selecting; Ctrl+Shift+V skips straight to recording
      await prefsStore.update({ countdownSeconds: 3 });
      const countdownRes = await manager.retakeLastTarget();
      assert.equal(countdownRes.ok, true);
      assert.equal(manager.getStateSnapshot().phase, "countdown");
      assert.equal(hostCtx.overlayVisible, true);
      const escapeCb = hostCtx.registeredShortcuts.get("Escape");
      assert.ok(escapeCb, "Escape shortcut registered during retake countdown");
      escapeCb();
      assert.equal(manager.getStateSnapshot().phase, "selecting");
      await manager.cancelSelection();
      assert.equal(hostCtx.overlayVisible, false);
      assert.equal(manager.getStateSnapshot().phase, "idle");

      const countdownSkipRes = await manager.retakeLastTarget();
      assert.equal(countdownSkipRes.ok, true);
      assert.equal(manager.getStateSnapshot().phase, "countdown");
      await manager.handleRecordHotkey(); // skip countdown
      assert.equal(manager.getStateSnapshot().phase, "recording");
      await manager.discard(true);

      // 5. Rollback after overlay shown when begin() fails (permission revoked mid-overlay)
      onShowOverlayHook = () => {
        hostCtx.screenPermission = "denied";
      };
      const midFail = await manager.retakeLastTarget();
      onShowOverlayHook = null;
      hostCtx.screenPermission = "granted";
      assert.equal(midFail.ok, false);
      assert.equal(hostCtx.overlayVisible, false);
      assert.equal(manager.getStateSnapshot().phase, "idle");
      assert.deepEqual(manager.getStateSnapshot().lastSelection, secondaryRegion);

      // 6. Rollback when launchHelperRecording throws
      await prefsStore.update({ countdownSeconds: 0 });
      const origStartRecording = backend.startRecording.bind(backend);
      backend.startRecording = async () => {
        throw new Error("Simulated helper launch crash");
      };
      const launchCrashRes = await manager.retakeLastTarget();
      backend.startRecording = origStartRecording;
      assert.equal(launchCrashRes.ok, false);
      assert.equal(hostCtx.overlayVisible, false);
      assert.equal(manager.getStateSnapshot().phase, "idle");
      assert.deepEqual(manager.getStateSnapshot().lastSelection, secondaryRegion);

      // 7. Re-entrancy guard while retake is in-flight
      await prefsStore.update({ countdownSeconds: 3 });
      let releaseOverlay!: () => void;
      onShowOverlayHook = () =>
        new Promise<void>((resolve) => {
          releaseOverlay = resolve;
        });
      const firstRetakePromise = manager.retakeLastTarget();
      await waitForCondition(() => typeof releaseOverlay === "function");
      const concurrentRetake = await manager.retakeLastTarget();
      assert.equal(concurrentRetake.ok, false);
      // Cancel selection while overlay promise is pending -> sessionId check aborts cleanly
      await manager.cancelSelection();
      releaseOverlay();
      onShowOverlayHook = null;
      const firstRetakeOut = await firstRetakePromise;
      assert.equal(firstRetakeOut.ok, false);
      assert.equal(hostCtx.overlayVisible, false);

      // 8. Disconnected display triggers gentle toast and falls back to startSelection()
      liveDisplays = [liveDisplays[0]!]; // remove displayId 2
      const toastsBeforeDisconnect = hostCtx.toasts.length;
      const disconnectedRes = await manager.retakeLastTarget();
      assert.equal(disconnectedRes.ok, true);
      assert.equal(manager.getStateSnapshot().phase, "selecting");
      assert.ok(hostCtx.toasts.length > toastsBeforeDisconnect);
      await manager.cancelSelection();

      // 9. Window target: live window refreshes latest bounds; closed window falls back to startSelection()
      await prefsStore.update({ countdownSeconds: 0 });
      const windowTarget: RecordingTarget = {
        kind: "window",
        windowId: 777,
        displayId: 1,
        scaleFactor: 2,
        bounds: { x: 80, y: 90, width: 800, height: 600 },
        appName: "Code",
        windowTitle: "snap",
      };
      await manager.startSelection();
      await manager.begin({
        target: windowTarget,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      await manager.stop();

      // Move window bounds before retake -> retake refreshes bounds!
      liveWindows = [
        {
          windowId: 777,
          appName: "Code",
          title: "snap-moved",
          bounds: { x: 240, y: 180, width: 920, height: 680 },
        },
      ];
      const movedRetake = await manager.retakeLastTarget();
      assert.equal(movedRetake.ok, true);
      assert.equal(manager.getStateSnapshot().phase, "recording");
      const activeTarget = manager.getStateSnapshot().target;
      assert.deepEqual(activeTarget?.kind === "window" ? activeTarget.bounds : null, {
        x: 240,
        y: 180,
        width: 920,
        height: 680,
      });
      await manager.discard(true);

      // Close window -> retake emits info toast and falls back to startSelection()
      liveWindows = [];
      const toastsBeforeClose = hostCtx.toasts.length;
      const closedWindowRes = await manager.retakeLastTarget();
      assert.equal(closedWindowRes.ok, true);
      assert.equal(manager.getStateSnapshot().phase, "selecting");
      assert.ok(hostCtx.toasts.length > toastsBeforeClose);
      await manager.cancelSelection();
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("deduplicates concurrent getVideoTimelinePreview calls, avoids caching errors, releases refs, enforces 32-entry LRU, and falls back to preview chip when review host absent", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-mgr-timeline-lru-"));
    try {
      const clock = new FakeClock();
      const backend = new MockRecordingBackend();
      const hostCtx = createMockHost();
      const store = new CaptureLibraryStore({
        baseDir: workDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await store.init();

      const manager = new RecordingManager({
        backend,
        libraryStore: store,
        preferencesStore: new MemoryRecordingPreferencesStore({ countdownSeconds: 0 }),
        host: hostCtx.host, // note: no openRecordingReview hook!
        now: () => clock.nowMs,
        timers: clock.adapter,
      });
      await manager.init();

      // 1. Without host.openRecordingReview, stop() falls back to showPreviewChip
      await manager.startSelection();
      await manager.begin({
        target: SAMPLE_REGION,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      const stopRes = await manager.stop();
      assert.equal(stopRes.ok, true);
      assert.ok(stopRes.item);
      assert.equal(hostCtx.previewPayloads.length, 1);

      const videoId = stopRes.item.id;

      // 2. Invalid / non-video ID fails cleanly without touching backend
      const missingRes = await manager.getVideoTimelinePreview("nonexistent-id");
      assert.equal(missingRes.ok, false);

      // 3. Backend throw and ok:false / empty-thumbnails responses are NOT cached and release itemRef
      let callCount = 0;
      backend.getTimelinePreview = async () => {
        callCount += 1;
        throw new Error("Transient decode failure");
      };
      const thrownRes = await manager.getVideoTimelinePreview(videoId);
      assert.equal(thrownRes.ok, false);
      assert.equal(store.getItemRefCount(videoId), 0);

      backend.getTimelinePreview = async () => {
        callCount += 1;
        return {
          ok: true,
          durationMs: 4_000,
          hasAudio: false,
          thumbnails: [], // empty thumbnails on non-zero video must NOT be cached
          waveformPeaks: [],
        };
      };
      const emptyThumbRes = await manager.getVideoTimelinePreview(videoId);
      assert.equal(emptyThumbRes.thumbnails.length, 0);
      assert.equal(store.getItemRefCount(videoId), 0);

      // 4. Concurrent in-flight calls coalesce into a single backend invocation
      let releaseSlowPreview!: () => void;
      backend.getTimelinePreview = async () => {
        callCount += 1;
        await new Promise<void>((resolve) => {
          releaseSlowPreview = resolve;
        });
        return {
          ok: true,
          durationMs: 4_000,
          hasAudio: true,
          thumbnails: [{ timeMs: 500, dataUrl: "data:image/jpeg;base64,ok" }],
          waveformPeaks: [0.5],
        };
      };
      const p1 = manager.getVideoTimelinePreview(videoId);
      const p2 = manager.getVideoTimelinePreview(videoId);
      await waitForCondition(() => typeof releaseSlowPreview === "function");
      assert.equal(callCount, 3); // 1 throw + 1 empty + 1 coalesced pair
      assert.equal(store.getItemRefCount(videoId), 1);
      releaseSlowPreview();
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1.ok, true);
      assert.equal(r2.ok, true);
      assert.equal(store.getItemRefCount(videoId), 0);

      // 5. True 32-entry LRU eviction: touch item 0 before inserting item 32 -> item 1 evicted, item 0 kept!
      const lruIds: string[] = [];
      for (let i = 0; i < 33; i += 1) {
        const rawPath = join(workDir, `lru-${i}.mp4`);
        await writeFile(rawPath, Buffer.alloc(64, 0x22));
        const created = await store.createVideoItem({
          id: `lru-item-${i}`,
          mediaKind: "video",
          sourceVideoPath: rawPath,
          width: 320,
          height: 180,
          durationMs: 2_000,
          fps: 30,
          codec: "h264",
          hasSystemAudio: false,
          hasMicAudio: false,
        });
        lruIds.push(created.id);
      }

      const fetchedIds: string[] = [];
      backend.getTimelinePreview = async (videoPath) => {
        fetchedIds.push(videoPath);
        return {
          ok: true,
          durationMs: 2_000,
          hasAudio: false,
          thumbnails: [{ timeMs: 200, dataUrl: "data:image/jpeg;base64,lru" }],
          waveformPeaks: [],
        };
      };

      // Populate 32 items (lru-item-0 .. lru-item-31), evicting initial videoId first
      for (let i = 0; i < 32; i += 1) {
        const res = await manager.getVideoTimelinePreview(lruIds[i]!);
        assert.equal(res.ok, true);
      }
      assert.equal(fetchedIds.length, 32);

      // Touch lru-item-0 (cache hit!) to promote it to MRU
      await manager.getVideoTimelinePreview(lruIds[0]!);
      assert.equal(fetchedIds.length, 32);

      // Insert 33rd item (lru-item-32) -> must evict lru-item-1 (LRU), NOT lru-item-0!
      await manager.getVideoTimelinePreview(lruIds[32]!);
      assert.equal(fetchedIds.length, 33);

      // lru-item-0 is still cached (no new fetch)
      await manager.getVideoTimelinePreview(lruIds[0]!);
      assert.equal(fetchedIds.length, 33);

      // lru-item-1 was evicted -> triggers a fresh fetch
      await manager.getVideoTimelinePreview(lruIds[1]!);
      assert.equal(fetchedIds.length, 34);

      // 6. Deleting an item while getVideoTimelinePreview is in-flight does NOT pollute cache
      const racePath = join(workDir, "race-delete.mp4");
      await writeFile(racePath, Buffer.alloc(64, 0x22));
      const raceItem = await store.createVideoItem({
        id: "race-delete-item",
        mediaKind: "video",
        sourceVideoPath: racePath,
        width: 320,
        height: 180,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      let releaseRacePreview!: () => void;
      backend.getTimelinePreview = async () => {
        await new Promise<void>((resolve) => {
          releaseRacePreview = resolve;
        });
        return {
          ok: true,
          durationMs: 2_000,
          hasAudio: false,
          thumbnails: [{ timeMs: 200, dataUrl: "data:image/jpeg;base64,race" }],
          waveformPeaks: [],
        };
      };
      const racePromise = manager.getVideoTimelinePreview(raceItem.id);
      await waitForCondition(() => typeof releaseRacePreview === "function");
      await store.deleteItem(raceItem.id);
      releaseRacePreview();
      await racePromise;
      assert.equal(store.getItemRefCount(raceItem.id), 0);
      const afterRaceDelete = await manager.getVideoTimelinePreview(raceItem.id);
      assert.equal(afterRaceDelete.ok, false);

      // 7. pruneStaleCaches clears entries whose items were deleted from libraryStore
      const deletedId = lruIds[32]!;
      await store.deleteItem(deletedId);
      manager.pruneStaleCaches();
      const afterPrune = await manager.getVideoTimelinePreview(deletedId);
      assert.equal(afterPrune.ok, false);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("blocks concurrent begin() calls and kills delayed ghost helper if discarded mid-start", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-mgr-begin-race-"));
    try {
      const clock = new FakeClock();
      const backend = new MockRecordingBackend();
      let releaseStartRecording!: () => void;
      const originalStart = backend.startRecording.bind(backend);
      let startCalls = 0;
      backend.startRecording = async (config) => {
        startCalls += 1;
        await new Promise<void>((resolve) => {
          releaseStartRecording = resolve;
        });
        return originalStart(config);
      };

      const hostCtx = createMockHost();
      let releaseMicCheck!: () => void;
      const gatedHost: RecordingHost = {
        ...hostCtx.host,
        requestMicrophoneAccess: async () => {
          await new Promise<void>((resolve) => {
            releaseMicCheck = resolve;
          });
          return "granted";
        },
      };

      const store = new CaptureLibraryStore({
        baseDir: workDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await store.init();

      const manager = new RecordingManager({
        backend,
        libraryStore: store,
        preferencesStore: new MemoryRecordingPreferencesStore({ countdownSeconds: 0 }),
        host: gatedHost,
        now: () => clock.nowMs,
        timers: clock.adapter,
      });
      await manager.init();

      await manager.startSelection();
      const sessionId = manager.getStateSnapshot().sessionId!;

      // 1. Concurrent begin() from two screens while mic check awaits -> second rejected immediately
      const firstBegin = manager.begin({
        sessionId,
        target: SAMPLE_REGION,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: true, microphoneDeviceId: null },
      });
      await waitForCondition(() => typeof releaseMicCheck === "function");

      const secondBegin = await manager.begin({
        sessionId,
        target: SAMPLE_REGION,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      assert.equal(secondBegin.ok, false);

      // 2. Release mic check -> enters backend.startRecording() -> user discards mid-launch
      releaseMicCheck();
      await waitForCondition(() => typeof releaseStartRecording === "function");
      assert.equal(startCalls, 1);

      const discardRes = await manager.discard(true);
      assert.equal(discardRes.ok, true);
      assert.equal(manager.getStateSnapshot().phase, "idle");

      // Now delayed helper resolves -> must be aborted & killed immediately (no ghost recording)
      releaseStartRecording();
      const firstResult = await firstBegin;
      assert.equal(firstResult.ok, false);
      assert.equal(manager.getStateSnapshot().phase, "idle");
      assert.equal(backend.lastSession?.killed, true);
      assert.equal(
        backend.lastSession?.commands.some((c) => c.type === "abort"),
        true,
      );
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("unifies secondary-display window global bounds, focuses target display, and rejects disconnected displays", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-mgr-multidisplay-"));
    try {
      const clock = new FakeClock();
      const backend = new MockRecordingBackend();
      let displays = [
        {
          id: 1,
          bounds: { x: 0, y: 0, width: 1440, height: 900 },
          workArea: { x: 0, y: 25, width: 1440, height: 875 },
          scaleFactor: 2,
          isFocused: true,
        },
        {
          id: 2,
          bounds: { x: 1440, y: 0, width: 1920, height: 1080 },
          workArea: { x: 1440, y: 25, width: 1920, height: 1055 },
          scaleFactor: 1,
          isFocused: false,
        },
      ];
      const hostCtx = createMockHost();
      const overlayCalls: Array<{
        readonly focusedDisplayId: number;
        readonly payloads: readonly {
          readonly displayId: number;
          readonly displayOrigin?: { readonly x: number; readonly y: number };
          readonly initialSelection?: Rect | null;
        }[];
      }> = [];
      const multiHost: RecordingHost = {
        ...hostCtx.host,
        getDisplays: () => displays,
        listWindows: async () => [
          {
            windowId: 777,
            appName: "Code",
            title: "Secondary Screen Window",
            bounds: { x: 1540, y: 120, width: 900, height: 600 },
          },
        ],
        showMotionOverlay: async (payloads, focusedDisplayId) => {
          overlayCalls.push({ payloads, focusedDisplayId });
        },
      };

      const store = new CaptureLibraryStore({
        baseDir: workDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await store.init();

      const manager = new RecordingManager({
        backend,
        libraryStore: store,
        preferencesStore: new MemoryRecordingPreferencesStore({ countdownSeconds: 0 }),
        host: multiHost,
        now: () => clock.nowMs,
        timers: clock.adapter,
      });
      await manager.init();

      // Bridge a window from secondary display (local x=100, y=120 -> canonical global x=1540, y=120)
      const bridgeReq: BridgeFromScreenshotRequest = {
        sessionId: "still-sec-1",
        displayId: 2,
        selection: { x: 100, y: 120, width: 900, height: 600 },
        scaleFactor: 1,
        windowTarget: {
          windowId: 777,
          appName: "Code",
          title: "Secondary Screen Window",
          bounds: { x: 100, y: 120, width: 900, height: 600 },
          globalBounds: { x: 1540, y: 120, width: 900, height: 600 },
        },
      };
      const bridged = await manager.bridgeFromScreenshot(bridgeReq);
      assert.equal(bridged.ok, true);
      const targetAfterBridge = manager.getStateSnapshot().target;
      assert.equal(targetAfterBridge?.kind, "window");
      assert.deepEqual(targetAfterBridge?.bounds, { x: 1540, y: 120, width: 900, height: 600 });

      // Arranging -> Resume must focus display 2 (not focused cursor display 1) and convert global back to local (x=100)
      await manager.enterArranging();
      await manager.resumeFromArranging();
      const lastOverlay = overlayCalls.at(-1);
      assert.equal(lastOverlay?.focusedDisplayId, 2);
      const display2Payload = lastOverlay?.payloads.find((p) => p.displayId === 2);
      assert.deepEqual(display2Payload?.displayOrigin, { x: 1440, y: 0 });
      assert.deepEqual(display2Payload?.initialSelection, {
        x: 100,
        y: 120,
        width: 900,
        height: 600,
      });

      await manager.cancelSelection();

      // Disconnecting display 2 before launching a region on display 2 must refuse cleanly (no silent jump to display 1)
      await manager.startSelection();
      displays = [displays[0]!];
      const disconnectBegin = await manager.begin({
        target: {
          kind: "region",
          displayId: 2,
          localRect: { x: 100, y: 100, width: 640, height: 360 },
          scaleFactor: 1,
        },
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      assert.equal(disconnectBegin.ok, false);
      assert.equal(backend.startedConfigs.length, 0);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("supports item-scoped retakeLastTarget(itemId), cross-Space window probe, and graceful finalize on stream-stopped", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-mgr-wave3-"));
    try {
      const clock = new FakeClock();
      const backend = new MockRecordingBackend();
      const hostCtx = createMockHost();
      let onScreenWindows: readonly {
        windowId: number;
        appName: string;
        title: string;
        bounds: Rect;
      }[] = [];
      let crossSpaceWindow: {
        windowId: number;
        appName: string;
        title: string;
        bounds: Rect;
      } | null = null;

      const wave3Host: RecordingHost = {
        ...hostCtx.host,
        listWindows: async () => onScreenWindows,
        findWindowById: async (windowId) =>
          crossSpaceWindow && crossSpaceWindow.windowId === windowId ? crossSpaceWindow : null,
      };

      const store = new CaptureLibraryStore({
        baseDir: workDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await store.init();

      const manager = new RecordingManager({
        backend,
        libraryStore: store,
        preferencesStore: new MemoryRecordingPreferencesStore({ countdownSeconds: 0 }),
        host: wave3Host,
        now: () => clock.nowMs,
        timers: clock.adapter,
      });
      await manager.init();

      // 1. Record Clip A (window 501) and simulate runtime SCStream `stream-stopped` interrupt -> must preserve footage!
      const windowTargetA: RecordingTarget = {
        kind: "window",
        windowId: 501,
        displayId: 1,
        scaleFactor: 2,
        bounds: { x: 50, y: 60, width: 800, height: 500 },
        appName: "Safari",
        windowTitle: "Docs",
      };
      await manager.startSelection();
      await manager.begin({
        target: windowTargetA,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });

      const handleA = backend.lastSession!;
      // Swift emits `stream-stopped` error right before `finalizeRecording` emits `stopped`
      handleA.emit({ type: "error", code: "stream-stopped", message: "Screen stream interrupted" });
      assert.equal(manager.getStateSnapshot().phase, "finalizing");

      await writeFile(handleA.config.outputPath, Buffer.alloc(1024, 0x33));
      await writeFile(handleA.config.posterPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      handleA.emit({
        type: "stopped",
        sessionId: handleA.sessionId,
        outputPath: handleA.config.outputPath,
        posterPath: handleA.config.posterPath,
        durationMs: 2_500,
        width: 800,
        height: 500,
        fps: 30,
        codec: "h264",
        sizeBytes: 1024,
        hasSystemAudio: false,
        hasMicAudio: false,
        aborted: false,
      });
      handleA.finishProcess(0);

      await waitForCondition(() => manager.getStateSnapshot().phase === "idle");
      const itemsAfterA = store.listItems();
      assert.equal(itemsAfterA.length, 1);
      const itemA = itemsAfterA[0]!;
      assert.equal(itemA.recordingTarget?.kind, "window");

      // 2. Record Clip B (region on display 1), updating global lastSelection to region
      const regionTargetB: RecordingTarget = {
        kind: "region",
        displayId: 1,
        localRect: { x: 20, y: 30, width: 400, height: 300 },
        scaleFactor: 2,
      };
      await manager.startSelection();
      await manager.begin({
        target: regionTargetB,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      await manager.stop();
      assert.equal(manager.getStateSnapshot().lastSelection?.kind, "region");

      // 3. Retake explicitly for itemA while window 501 is on ANOTHER Space (absent from onScreenWindows, present in findWindowById)
      onScreenWindows = [];
      crossSpaceWindow = {
        windowId: 501,
        appName: "Safari",
        title: "Docs",
        bounds: { x: 80, y: 90, width: 820, height: 520 },
      };
      const retakeA = await manager.retakeLastTarget(itemA.id);
      assert.equal(retakeA.ok, true);
      const lastTarget = backend.startedConfigs.at(-1)?.target;
      assert.equal(lastTarget?.kind, "window");
      if (lastTarget?.kind === "window") {
        assert.equal(lastTarget.windowId, 501);
      }
      await manager.discard(true);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("handles synchronously replayed startup error, stream-stopped during stop, unsafe IDs, clipboard errors, and concurrent recovery", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-rec-regressions-"));
    try {
      const clock = new FakeClock();
      const backend = new MockRecordingBackend();
      const hostCtx = createMockHost();
      const store = new CaptureLibraryStore({
        baseDir: workDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await store.init();

      const manager = new RecordingManager({
        backend,
        libraryStore: store,
        preferencesStore: new MemoryRecordingPreferencesStore({ countdownSeconds: 0 }),
        host: hostCtx.host,
        now: () => clock.nowMs,
        timers: clock.adapter,
      });
      await manager.init();

      // 1. Rejects path-traversal sessionId on bridgeFromScreenshot
      const badBridge = await manager.bridgeFromScreenshot({
        sessionId: "../escape",
        displayId: 1,
        selection: { x: 10, y: 10, width: 300, height: 200 },
        scaleFactor: 2,
      });
      assert.equal(badBridge.ok, false);
      assert.equal(manager.getStateSnapshot().phase, "idle");

      // 2. Synchronously replayed buffered startup error during handle.onEvent must fail cleanly & kill helper
      const originalStartRecording = backend.startRecording.bind(backend);
      let startupUnsubscribed = false;
      backend.startRecording = async (config) => {
        const handle = (await originalStartRecording(config)) as MockRecordingSessionHandle;
        const origOnEvent = handle.onEvent.bind(handle);
        handle.onEvent = (listener) => {
          const unsub = origOnEvent(listener);
          listener({ type: "error", code: "spawn-failed", message: "instant helper crash" });
          return () => {
            startupUnsubscribed = true;
            unsub();
          };
        };
        return handle;
      };

      await manager.startSelection();
      const crashBegin = await manager.begin({
        target: SAMPLE_REGION,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      assert.equal(crashBegin.ok, false);
      assert.equal(manager.getStateSnapshot().phase, "failed");
      assert.equal(backend.lastSession?.killed, true);
      assert.equal(startupUnsubscribed, true);
      assert.equal(hostCtx.registeredShortcuts.has(RECORDING_DYNAMIC_HOTKEYS.pauseResume), false);

      // 3. stream-stopped arriving during active stop() finalization must NOT kill helper before stopped arrives
      backend.startRecording = originalStartRecording;
      backend.autoEmitStoppedOnStop = false;
      await manager.startSelection();
      assert.equal(
        (
          await manager.begin({
            target: SAMPLE_REGION,
            format: "mp4",
            fps: 30,
            countdownSeconds: 0,
            audio: {
              captureSystemAudio: false,
              captureMicrophone: false,
              microphoneDeviceId: null,
            },
          })
        ).ok,
        true,
      );
      const activeHandle = backend.lastSession!;
      const stopPromise = manager.stop();
      await flushMicrotasks();
      assert.equal(manager.getStateSnapshot().phase, "finalizing");

      activeHandle.emit({
        type: "error",
        code: "stream-stopped",
        message: "late SCStream stop during finalize",
      });
      assert.equal(activeHandle.killed, false);
      assert.equal(manager.getStateSnapshot().phase, "finalizing");

      await writeFile(activeHandle.config.outputPath, Buffer.alloc(1024, 0x44));
      await writeFile(activeHandle.config.posterPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      activeHandle.emit({
        type: "stopped",
        sessionId: activeHandle.sessionId,
        outputPath: activeHandle.config.outputPath,
        posterPath: activeHandle.config.posterPath,
        durationMs: 3_000,
        width: 800,
        height: 600,
        fps: 30,
        codec: "h264",
        sizeBytes: 1024,
        hasSystemAudio: false,
        hasMicAudio: false,
        aborted: false,
      });
      activeHandle.finishProcess(0);

      const stopRes = await stopPromise;
      assert.equal(stopRes.ok, true);
      assert.ok(stopRes.item);

      // 4. Rejects path-traversal jobId in exportVideo & survives copyFileToClipboard rejection
      const badExport = await manager.exportVideo({
        itemId: stopRes.item.id,
        preset: "mp4-original",
        mode: "copy",
        jobId: "../../bad-job",
      });
      assert.equal(badExport.ok, false);

      backend.copyFileToClipboard = async () => {
        throw new Error("pasteboard busy");
      };
      const copyExport = await manager.exportVideo({
        itemId: stopRes.item.id,
        preset: "mp4-original",
        mode: "copy",
        jobId: "safe-job-1",
      });
      assert.equal(copyExport.ok, true);
      assert.ok(hostCtx.toasts.some((t) => t.title.includes("写入剪贴板失败")));

      // 5. recoverRecording guards stagingId against concurrent discardRecoverableRecording
      const staging = await store.createStagingSession("recover-race-1");
      await writeFile(staging.rawVideoPath, Buffer.alloc(1024, 0x22));
      let releaseRecover!: () => void;
      let markRecoverEntered!: () => void;
      const recoverEntered = new Promise<void>((resolve) => {
        markRecoverEntered = resolve;
      });
      backend.recoverRecording = async (_damaged, outputPath, posterPath) => {
        const waitPromise = new Promise<void>((resolve) => {
          releaseRecover = resolve;
        });
        markRecoverEntered();
        await waitPromise;
        await writeFile(outputPath, Buffer.alloc(1024, 0x22));
        await writeFile(posterPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        return {
          ok: true,
          recovered: true,
          durationMs: 1_500,
          width: 640,
          height: 480,
          sizeBytes: 1024,
        };
      };
      const recoverPromise = manager.recoverRecording(staging.stagingId);
      await recoverEntered;
      const concurrentDiscard = await manager.discardRecoverableRecording(staging.stagingId);
      assert.equal(concurrentDiscard.ok, false);
      releaseRecover();
      const recoverRes = await recoverPromise;
      assert.equal(recoverRes.ok, true);
      assert.equal(recoverRes.partial, false);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("handles partial recovery quarantine, extractVideoFrame PTS/margin redactions, Save-As post-rename errors, and bridged window downgrade warning", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-rec-round3-manager-"));
    try {
      const clock = new FakeClock();
      const store = new CaptureLibraryStore({
        baseDir: workDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await store.init();
      const prefs = new MemoryRecordingPreferencesStore({ countdownSeconds: 0 });

      const backend = new MockRecordingBackend();
      backend.getCapabilities = () => ({
        supportsWindowCapture: false,
        supportsLiveMute: false,
        hidesCursorInRaw: false,
      });

      const saveAsPath = join(workDir, "precious-export.mp4");
      await writeFile(saveAsPath, "EXISTING-PRECIOUS-VIDEO", "utf8");

      const bridgedDowngrades: Array<WindowSnapTarget | null | undefined> = [];
      const imageRedactionCalls: Array<readonly RedactEffectBlock[]> = [];
      const hostCtx = createMockHost();
      hostCtx.host.showSaveVideoDialog = async () => saveAsPath;
      hostCtx.host.bridgeOverlayFromScreenshot = async (_req, _prefs, _last, downgraded) => {
        bridgedDowngrades.push(downgraded);
        hostCtx.overlayVisible = true;
        hostCtx.bridgedActive = true;
        return true;
      };
      hostCtx.host.applyImageRedactions = async (buf, redactions) => {
        imageRedactionCalls.push(redactions);
        return Buffer.concat([buf, Buffer.from("-REDACTED")]);
      };
      const manager = new RecordingManager({
        backend,
        libraryStore: store,
        preferencesStore: prefs,
        host: hostCtx.host,
        now: () => clock.nowMs,
        timers: clock.adapter,
      });
      await manager.init();

      // 1) P1-8: Bridging a window-snapped screenshot on Windows passes downgradedFromWindow warning context
      const windowTarget: WindowSnapTarget = {
        windowId: 777,
        appName: "Notepad",
        title: "notes.txt",
        bounds: { x: 50, y: 60, width: 640, height: 480 },
      };
      const bridged = await manager.bridgeFromScreenshot({
        sessionId: "bridge-win-downgrade",
        displayId: 1,
        selection: windowTarget.bounds,
        scaleFactor: 1,
        windowTarget,
      });
      assert.equal(bridged.ok, true);
      assert.equal(manager.getStateSnapshot().target?.kind, "region");
      assert.deepEqual(bridgedDowngrades[0], windowTarget);
      await manager.discard(true);

      // 2) P0-1: Partial recovery quarantines raw staging dir so it stays on disk without re-appearing in list
      const partialStaging = await store.createStagingSession("partial-crash-1");
      const winPartsDir = join(partialStaging.dirPath, "win-parts");
      await mkdir(winPartsDir, { recursive: true });
      const rawPartPath = join(winPartsDir, "part-000.mp4");
      await writeFile(rawPartPath, Buffer.alloc(512, 0xaa));
      assert.equal((await manager.listRecoverableRecordings()).length, 1);

      backend.recoverRecording = async (_damaged, outputPath, posterPath) => {
        await writeFile(outputPath, Buffer.alloc(1024, 0x33));
        await writeFile(posterPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        return {
          ok: true,
          recovered: true,
          partial: true,
          hasAudio: true,
          fps: 30,
          codec: "h264",
          durationMs: 2_000,
          width: 640,
          height: 360,
          sizeBytes: 1024,
        };
      };
      const partialRes = await manager.recoverRecording(partialStaging.stagingId);
      assert.equal(partialRes.ok, true);
      assert.equal(partialRes.partial, true);
      assert.ok(partialRes.item);
      assert.ok(partialRes.quarantinedPath);
      assert.equal(
        await readFile(join(partialRes.quarantinedPath, "win-parts", "part-000.mp4")).then(
          (b) => b.byteLength,
        ),
        512,
      );
      assert.equal((await manager.listRecoverableRecordings()).length, 0);

      // 3) P1-6: extractVideoFrame applies redactions when requested timeMs=979ms precedes redactStart=1016ms,
      //    AND also post-checks extracted.actualTimeMs for large VFR jumps (e.g. 500ms -> 1000ms)
      const videoId = partialRes.item.id;
      const loadedDoc = await store.getVideoDocument(videoId);
      assert.ok(loadedDoc);
      const redactBlock: RedactEffectBlock = {
        id: "r-1016",
        clipId: loadedDoc.document.clips[0]!.id,
        kind: "redact",
        sourceStartMs: 1016,
        sourceEndMs: 1500,
        enabled: true,
        origin: "manual",
        rect: { x: 0.2, y: 0.2, width: 0.5, height: 0.5 },
        mode: "solid",
        intensity: 12,
      };
      const docWithRedact = {
        ...loadedDoc.document,
        effects: [redactBlock],
      };
      await store.saveVideoDocument(videoId, docWithRedact);

      const seenBackendRedactions: Array<readonly RedactEffectBlock[] | undefined> = [];
      backend.extractFrame = async (_vp, _reqMs, outPng, opts) => {
        seenBackendRedactions.push(opts?.redactions);
        await writeFile(outPng, Buffer.from("FAKEPNG"));
        return {
          ok: true,
          outputPath: outPng,
          width: 640,
          height: 360,
          actualTimeMs: 1000,
          redactionsApplied: true,
        };
      };

      const frame979 = await manager.extractVideoFrame(videoId, 979, { action: "copy" });
      assert.equal(frame979.ok, true);
      assert.equal(seenBackendRedactions[0]?.length, 1);
      assert.equal(seenBackendRedactions[0]?.[0]?.id, "r-1016");
      assert.equal(imageRedactionCalls.length, 0);

      // Simulate VFR jump: request 500ms (initialRedactions=[]), decoder actually lands on 1000ms -> post-check must redact!
      const frame500Vfr = await manager.extractVideoFrame(videoId, 500, { action: "copy" });
      assert.equal(frame500Vfr.ok, true);
      assert.equal(seenBackendRedactions[1], undefined);
      assert.equal(imageRedactionCalls.length, 1);
      assert.equal(imageRedactionCalls[0]?.[0]?.id, "r-1016");

      // 4) P1-7: Save-As cancel leaves existing file untouched & cleans temp file;
      //    post-rename library metadata throw still returns ok: true with warning toast
      backend.startTranscode = (config, jobId = "cancel-job") => {
        const listeners = new Set<(event: TranscodeHelperEvent) => void>();
        return {
          jobId,
          onEvent(fn) {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
          cancel() {},
          done: (async () => {
            await writeFile(config.outputPath, "PARTIAL-TEMP-DATA");
            for (const fn of listeners) {
              fn({ type: "error", code: "cancelled", message: "导出已取消" });
            }
            throw new Error("cancelled");
          })(),
        };
      };
      const cancelledSave = await manager.exportVideo({
        itemId: videoId,
        preset: "mp4-original",
        mode: "save",
        jobId: "save-cancel-1",
      });
      assert.equal(cancelledSave.ok, false);
      assert.equal(cancelledSave.cancelled, true);
      assert.equal(await readFile(saveAsPath, "utf8"), "EXISTING-PRECIOUS-VIDEO");
      const leftoverTemps = (await readdir(workDir)).filter((name) => name.includes(".snap-tmp-"));
      assert.equal(leftoverTemps.length, 0);

      backend.startTranscode = (config, jobId = "ok-job") => {
        return {
          jobId,
          onEvent() {
            return () => undefined;
          },
          cancel() {},
          done: (async () => {
            await writeFile(config.outputPath, "NEW-EXPORTED-MP4");
            return {
              type: "done",
              outputPath: config.outputPath,
              posterPath: null,
              durationMs: 2_000,
              width: 640,
              height: 360,
              sizeBytes: 16,
              format: config.format,
            };
          })(),
        };
      };
      const origRecord = store.recordExportedVariant.bind(store);
      store.recordExportedVariant = async () => {
        throw new Error("index write failed");
      };
      try {
        const savedDespiteIndexErr = await manager.exportVideo({
          itemId: videoId,
          preset: "mp4-original",
          mode: "save",
          jobId: "save-post-rename-err",
        });
        assert.equal(savedDespiteIndexErr.ok, true);
        assert.equal(savedDespiteIndexErr.outputPath, saveAsPath);
        assert.ok(savedDespiteIndexErr.warning?.includes("更新历史库记录失败"));
        assert.equal(await readFile(saveAsPath, "utf8"), "NEW-EXPORTED-MP4");
        // P0-1: latestExportedPaths MUST point to the newly saved file so dragging never shares an older unredacted export!
        assert.equal(manager.getLatestExportedPath(videoId), saveAsPath);
      } finally {
        store.recordExportedVariant = origRecord;
      }

      // 5) P1-7 cancel race: cancelExport called while job.done resolves must NOT overwrite userSavePath
      const raceTargetPath = join(workDir, "race-protected.mp4");
      await writeFile(raceTargetPath, "UNTOUCHED-ORIGINAL", "utf8");
      hostCtx.host.showSaveVideoDialog = async () => raceTargetPath;
      let finishJob!: () => void;
      let notifyJobStarted!: () => void;
      const jobStarted = new Promise<void>((resolve) => {
        notifyJobStarted = resolve;
      });
      backend.startTranscode = (config, jobId = "race-job") => {
        notifyJobStarted();
        return {
          jobId,
          onEvent() {
            return () => undefined;
          },
          cancel() {},
          done: (async () => {
            await new Promise<void>((resolve) => {
              finishJob = resolve;
            });
            await writeFile(config.outputPath, "SHOULD-NOT-OVERWRITE");
            return {
              type: "done",
              outputPath: config.outputPath,
              posterPath: null,
              durationMs: 2_000,
              width: 640,
              height: 360,
              sizeBytes: 20,
              format: config.format,
            };
          })(),
        };
      };
      const raceExportP = manager.exportVideo({
        itemId: videoId,
        preset: "mp4-original",
        mode: "save",
        jobId: "save-cancel-race-1",
      });
      await jobStarted;
      assert.equal(manager.cancelExport("save-cancel-race-1").ok, true);
      finishJob();
      const raceRes = await raceExportP;
      assert.equal(raceRes.ok, false);
      assert.equal(raceRes.cancelled, true);
      assert.equal(await readFile(raceTargetPath, "utf8"), "UNTOUCHED-ORIGINAL");

      // 6) P1-6 VFR held frame (`actualFrameDurationMs=520`) + macOS 60fps EOF 34ms step-back (`2000->1966`)
      const docVfrEof = {
        ...docWithRedact,
        source: { ...docWithRedact.source, fps: 60 },
        effects: [
          {
            ...redactBlock,
            id: "r-hold-1100",
            sourceStartMs: 1100,
            sourceEndMs: 1975,
          },
        ],
      };
      await store.saveVideoDocument(videoId, docVfrEof);
      imageRedactionCalls.length = 0;
      backend.extractFrame = async (_vp, _ms, outPng) => {
        await writeFile(outPng, Buffer.from("FAKEPNG"));
        return {
          ok: true,
          outputPath: outPng,
          width: 640,
          height: 360,
          actualTimeMs: 1000,
          actualFrameDurationMs: 520,
          redactionsApplied: true,
        };
      };
      // Request 979ms (before 1100ms - 2*16.7ms), lands on 1000ms held 520ms -> must post-redact r-hold-1100!
      const holdFrame = await manager.extractVideoFrame(videoId, 979, { action: "copy" });
      assert.equal(holdFrame.ok, true);
      assert.equal(imageRedactionCalls.length, 1);
      assert.equal(imageRedactionCalls[0]?.[0]?.id, "r-hold-1100");

      // macOS 60fps EOF step-back without actualTimeMs: request 2000ms, redact ends at 1975ms -> trailMargin >= 40ms catches it!
      imageRedactionCalls.length = 0;
      backend.extractFrame = async (_vp, _ms, outPng) => {
        await writeFile(outPng, Buffer.from("FAKEPNG"));
        return { ok: true, outputPath: outPng, width: 640, height: 360 };
      };
      const eofFrame = await manager.extractVideoFrame(videoId, 2000, { action: "copy" });
      assert.equal(eofFrame.ok, true);
      assert.equal(imageRedactionCalls.length, 1);
      assert.equal(imageRedactionCalls[0]?.[0]?.id, "r-hold-1100");

      // 7) P0-3 >2GiB complete recovery must NOT be immediately evicted by retention prune
      const tightStore = new CaptureLibraryStore({
        baseDir: join(workDir, "tight-quota"),
        now: () => clock.nowMs,
        recordingMaxBytes: 512,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await tightStore.init();
      const tightManager = new RecordingManager({
        backend,
        libraryStore: tightStore,
        preferencesStore: prefs,
        host: hostCtx.host,
        now: () => clock.nowMs,
        timers: clock.adapter,
      });
      const bigStaging = await tightStore.createStagingSession("big-recover-1");
      await writeFile(bigStaging.rawVideoPath, Buffer.alloc(1024, 0x55));
      backend.recoverRecording = async (_d, outP, posP) => {
        await writeFile(outP, Buffer.alloc(1024, 0x55));
        await writeFile(posP, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        return {
          ok: true,
          recovered: true,
          partial: false,
          hasAudio: false,
          fps: 30,
          codec: "h264",
          durationMs: 2_000,
          width: 640,
          height: 360,
          sizeBytes: 1024,
        };
      };
      const bigRes = await tightManager.recoverRecording(bigStaging.stagingId);
      assert.equal(bigRes.ok, true);
      assert.ok(bigRes.item);
      assert.ok(
        tightStore.getItem(bigRes.item.id),
        "Recovered >quota video must NOT be self-evicted",
      );
      assert.equal(
        tightStore.getItem(bigRes.item.id)?.starred,
        true,
        "Recovered >quota video must be auto-starred so subsequent captures do not evict sole copy",
      );
      // Subsequent screenshot capture triggering pruneRetention() MUST NOT evict the >quota recovered video
      await tightStore.createItem({
        pngBuffer: Buffer.from("FAKEPNG"),
        width: 100,
        height: 100,
        scaleFactor: 1,
        savedPath: null,
      });
      assert.ok(
        tightStore.getItem(bigRes.item.id),
        "Recovered >quota video must survive subsequent screenshot retention prune",
      );

      // 8) P1-B: Quarantine failure must STILL prevent duplicate recovery
      const failQuarStaging = await store.createStagingSession("quar-fail-1");
      await writeFile(failQuarStaging.rawVideoPath, Buffer.alloc(256, 0x11));
      backend.recoverRecording = async (_d, outP, posP) => {
        await writeFile(outP, Buffer.alloc(256, 0x11));
        await writeFile(posP, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        return {
          ok: true,
          recovered: true,
          partial: true,
          durationMs: 1_000,
          width: 640,
          height: 360,
          sizeBytes: 256,
        };
      };
      const origQuarantine = store.quarantineStagingSession.bind(store);
      store.quarantineStagingSession = async () => {
        throw new Error("EBUSY");
      };
      try {
        const q1 = await manager.recoverRecording(failQuarStaging.stagingId);
        assert.equal(q1.ok, true);
        assert.equal(q1.partial, true);
        assert.equal(
          (await manager.listRecoverableRecordings()).some(
            (r) => r.id === failQuarStaging.stagingId,
          ),
          false,
        );
        const q2 = await manager.recoverRecording(failQuarStaging.stagingId);
        assert.equal(q2.ok, false);
      } finally {
        store.quarantineStagingSession = origQuarantine;
      }

      // 9) P2-1: Arranging -> resumeFromArranging preserves initialDowngradedFromWindow warning
      // for BOTH screenshot-bridged sessions AND direct recording window snaps
      const shownPayloads: Array<readonly OverlayPreparePayload[]> = [];
      hostCtx.host.showMotionOverlay = async (payloads) => {
        shownPayloads.push(payloads);
        hostCtx.overlayVisible = true;
      };
      await manager.bridgeFromScreenshot({
        sessionId: "bridge-arrange-win",
        displayId: 1,
        selection: windowTarget.bounds,
        scaleFactor: 1,
        windowTarget,
      });
      await manager.enterArranging({
        kind: "region",
        displayId: 1,
        localRect: windowTarget.bounds,
        scaleFactor: 1,
      });
      await manager.resumeFromArranging();
      assert.deepEqual(shownPayloads.at(-1)?.[0]?.initialDowngradedFromWindow, windowTarget);
      await manager.discard(true);

      // Direct (non-bridged) window snap -> enterArranging(target, windowTarget) -> resumeFromArranging
      await manager.startSelection();
      await manager.enterArranging(
        {
          kind: "region",
          displayId: 1,
          localRect: windowTarget.bounds,
          scaleFactor: 1,
        },
        windowTarget,
      );
      await manager.resumeFromArranging();
      assert.deepEqual(shownPayloads.at(-1)?.[0]?.initialDowngradedFromWindow, windowTarget);
      await manager.discard(true);

      // 10) P1-3: Stop clicked during startup aborts AbortSignal synchronously BEFORE startRecording resolves
      let resolveDelayedStart!: (handle: RecordingSessionHandle) => void;
      let notifyStartCalled!: () => void;
      const startCalled = new Promise<void>((resolve) => {
        notifyStartCalled = resolve;
      });
      const delayedHandleBox: { current: MockRecordingSessionHandle | null } = { current: null };
      let receivedSignal: AbortSignal | undefined;
      backend.startRecording = async (config, options) => {
        receivedSignal = options?.signal;
        delayedHandleBox.current = new MockRecordingSessionHandle(config);
        notifyStartCalled();
        return new Promise<RecordingSessionHandle>((resolve) => {
          resolveDelayedStart = resolve;
        });
      };
      await manager.startSelection();
      const beginP = manager.begin({
        sessionId: manager.getStateSnapshot().sessionId ?? undefined,
        target: {
          kind: "region",
          displayId: 1,
          localRect: { x: 20, y: 20, width: 320, height: 240 },
          scaleFactor: 1,
        },
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      await startCalled;
      assert.equal(receivedSignal?.aborted, false);
      const earlyStop = await manager.stop();
      assert.equal(earlyStop.ok, false);
      assert.equal(
        receivedSignal?.aborted,
        true,
        "stop() during startup must abort startRecording signal synchronously",
      );
      assert.equal(manager.getStateSnapshot().phase, "idle");
      assert.ok(delayedHandleBox.current);
      resolveDelayedStart(delayedHandleBox.current);
      await beginP;
      assert.equal(delayedHandleBox.current.killed, true);
      assert.equal(manager.getStateSnapshot().phase, "idle");

      // 11) P1-4: Once Save-As enters atomic commit (rename + recordExportedVariant), cancelExport returns { ok: false }
      const commitTargetPath = join(workDir, "commit-target.mp4");
      hostCtx.host.showSaveVideoDialog = async () => commitTargetPath;
      backend.startTranscode = (config, jid) => ({
        jobId: jid ?? "commit-job",
        onEvent: () => () => undefined,
        cancel: () => undefined,
        done: (async () => {
          await writeFile(config.outputPath, Buffer.from("COMMITTED-VIDEO"));
          return {
            type: "done" as const,
            outputPath: config.outputPath,
            durationMs: 2_000,
            width: 640,
            height: 360,
            sizeBytes: 15,
            format: config.format,
          };
        })(),
      });
      const origCommitRecord = store.recordExportedVariant.bind(store);
      let cancelDuringCommitOk: boolean | null = null;
      store.recordExportedVariant = async (id, srcPath, opts) => {
        cancelDuringCommitOk = manager.cancelExport("commit-race-job").ok;
        return origCommitRecord(id, srcPath, opts);
      };
      try {
        const commitRes = await manager.exportVideo({
          itemId: videoId,
          preset: "mp4-original",
          mode: "save",
          jobId: "commit-race-job",
        });
        assert.equal(commitRes.ok, true);
        assert.equal(
          cancelDuringCommitOk,
          false,
          "cancelExport during atomic commit must honestly return { ok: false }",
        );
        assert.equal(await readFile(commitTargetPath, "utf8"), "COMMITTED-VIDEO");
      } finally {
        store.recordExportedVariant = origCommitRecord;
      }

      // 12) P1-5: Mid-recording display topology changes on virtual-desktop backend (Windows gdigrab)
      // auto-pause on origin shift and auto-stop on out-of-bounds shrink / disconnect
      let liveDisplays = [
        {
          id: 1,
          bounds: { x: 0, y: 0, width: 1920, height: 1080 },
          workArea: { x: 0, y: 0, width: 1920, height: 1040 },
          scaleFactor: 1,
          isPrimary: true,
        },
      ];
      hostCtx.host.getDisplays = () => liveDisplays;
      const topologyHandles: MockRecordingSessionHandle[] = [];
      backend.startRecording = async (config) => {
        const h = new MockRecordingSessionHandle(config);
        h.autoEmitStoppedOnStop = false;
        topologyHandles.push(h);
        return h;
      };
      await manager.startSelection();
      const topoBegin = await manager.begin({
        sessionId: manager.getStateSnapshot().sessionId ?? undefined,
        target: {
          kind: "region",
          displayId: 1,
          localRect: { x: 1400, y: 100, width: 400, height: 300 },
          scaleFactor: 1,
        },
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      assert.equal(topoBegin.ok, true);
      const topoHandle = topologyHandles.at(-1)!;
      topoHandle.emit({
        type: "started",
        sessionId: topoHandle.sessionId,
        width: 400,
        height: 300,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });

      // (a) Origin shift (x: 0 -> 1920) -> auto-pauses immediately to stop gdigrab stale coords
      liveDisplays = [
        {
          id: 1,
          bounds: { x: 1920, y: 0, width: 1920, height: 1080 },
          workArea: { x: 1920, y: 0, width: 1920, height: 1040 },
          scaleFactor: 1,
          isPrimary: false,
        },
      ];
      await manager.handleDisplayTopologyChanged();
      assert.equal(manager.getStateSnapshot().phase, "paused");
      assert.ok(topoHandle.commands.some((c) => c.type === "pause"));

      // (b) Resolution shrink putting x=1400..1800 out of bounds (width: 1920 -> 1280) -> auto-stops cleanly
      liveDisplays = [
        {
          id: 1,
          bounds: { x: 1920, y: 0, width: 1280, height: 720 },
          workArea: { x: 1920, y: 0, width: 1280, height: 680 },
          scaleFactor: 1,
          isPrimary: false,
        },
      ];
      const stopPromise = manager.handleDisplayTopologyChanged();
      await new Promise((r) => setTimeout(r, 10));
      assert.ok(topoHandle.commands.some((c) => c.type === "stop"));
      await writeFile(topoHandle.config.outputPath, Buffer.alloc(128, 0x33));
      await writeFile(topoHandle.config.posterPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      topoHandle.emit({
        type: "stopped",
        sessionId: topoHandle.sessionId,
        outputPath: topoHandle.config.outputPath,
        posterPath: topoHandle.config.posterPath,
        durationMs: 1_500,
        width: 400,
        height: 300,
        fps: 30,
        codec: "h264",
        sizeBytes: 128,
        hasSystemAudio: false,
        hasMicAudio: false,
        aborted: false,
      });
      topoHandle.finishProcess(0);
      await stopPromise;
      assert.equal(manager.getStateSnapshot().phase, "idle");

      // 13) Round-6 P0-2: Concurrent exports on same item — older slow unredacted Export A
      // CANNOT overwrite newer redacted Save-As B in latestExportedPaths even if A finishes last
      const stalePathA = join(workDir, "concurrent-unredacted-A.mp4");
      const redactedPathB = join(workDir, "concurrent-redacted-B.mp4");
      let dialogIdx = 0;
      hostCtx.host.showSaveVideoDialog = async () => {
        dialogIdx += 1;
        return dialogIdx === 1 ? stalePathA : redactedPathB;
      };
      let releaseSlowA!: () => void;
      let notifyAStarted!: () => void;
      const aStarted = new Promise<void>((resolve) => {
        notifyAStarted = resolve;
      });
      backend.startTranscode = (config, jid) => {
        if (jid === "concurrent-A") {
          notifyAStarted();
          return {
            jobId: jid,
            onEvent: () => () => undefined,
            cancel: () => undefined,
            done: new Promise((resolve) => {
              releaseSlowA = async () => {
                await writeFile(config.outputPath, Buffer.from("OLD-UNREDACTED-A"));
                resolve({
                  type: "done",
                  outputPath: config.outputPath,
                  durationMs: 2_000,
                  width: 640,
                  height: 360,
                  sizeBytes: 16,
                  format: config.format,
                });
              };
            }),
          };
        }
        return {
          jobId: jid ?? "concurrent-B",
          onEvent: () => () => undefined,
          cancel: () => undefined,
          done: (async () => {
            await writeFile(config.outputPath, Buffer.from("NEW-REDACTED-B"));
            return {
              type: "done" as const,
              outputPath: config.outputPath,
              durationMs: 2_000,
              width: 640,
              height: 360,
              sizeBytes: 14,
              format: config.format,
            };
          })(),
        };
      };
      const exportAP = manager.exportVideo({
        itemId: videoId,
        preset: "mp4-original",
        mode: "save",
        jobId: "concurrent-A",
      });
      await aStarted;
      const exportBRes = await manager.exportVideo({
        itemId: videoId,
        preset: "mp4-original",
        mode: "save",
        jobId: "concurrent-B",
      });
      assert.equal(exportBRes.ok, true);
      assert.equal(manager.getLatestExportedPath(videoId), redactedPathB);
      releaseSlowA();
      const exportARes = await exportAP;
      assert.equal(exportARes.ok, false);
      assert.equal(manager.getLatestExportedPath(videoId), redactedPathB);

      // 13b) Concurrent export where A is paused at Save-As dialog while B commits — A MUST NOT overwrite B
      let resolveDelayedDialog!: (p: string | null) => void;
      let dialogCallCount = 0;
      const staleDialogPath = join(workDir, "stale-dialog-A.mp4");
      const newerSavePath = join(workDir, "newer-dialog-B.mp4");
      hostCtx.host.showSaveVideoDialog = async () => {
        dialogCallCount += 1;
        if (dialogCallCount === 1) {
          return new Promise<string | null>((resolve) => {
            resolveDelayedDialog = resolve;
          });
        }
        return newerSavePath;
      };
      const staleDialogExportP = manager.exportVideo({
        itemId: videoId,
        preset: "mp4-original",
        mode: "save",
        jobId: "dialog-stale-A",
      });
      await new Promise((r) => setTimeout(r, 10));
      const newerDialogRes = await manager.exportVideo({
        itemId: videoId,
        preset: "mp4-original",
        mode: "save",
        jobId: "dialog-newer-B",
      });
      assert.equal(newerDialogRes.ok, true);
      assert.equal(manager.getLatestExportedPath(videoId), newerSavePath);
      resolveDelayedDialog(staleDialogPath);
      const staleDialogRes = await staleDialogExportP;
      assert.equal(staleDialogRes.ok, false);
      assert.equal(staleDialogRes.cancelled, true);
      assert.equal(manager.getLatestExportedPath(videoId), newerSavePath);

      // 14) Round-6 P1: Save-As directly over items/<id>/exported.mp4 with persistIndex failure
      // MUST NOT delete the newly saved target file
      const libExportedPath = store.getExportedTargetPath(videoId, ".mp4")!;
      hostCtx.host.showSaveVideoDialog = async () => libExportedPath;
      const origRecordSelf = store.recordExportedVariant.bind(store);
      store.recordExportedVariant = async () => {
        throw new Error("ENOSPC");
      };
      try {
        const selfSaveRes = await manager.exportVideo({
          itemId: videoId,
          preset: "mp4-original",
          mode: "save",
          jobId: "save-over-lib-exported",
        });
        assert.equal(selfSaveRes.ok, true);
        assert.equal(await readFile(libExportedPath, "utf8"), "NEW-REDACTED-B");
      } finally {
        store.recordExportedVariant = origRecordSelf;
      }

      // 15) Round-6 P1: Persisted .exported-invalidated blocks rediscovery across restarts & demotes GIF -> video
      const gifItem = await store
        .createVideoItem({
          mediaKind: "gif",
          sourceVideoPath: join(workDir, "gif-src.mp4"),
          sourceExportedPath: join(workDir, "gif-src.gif"),
          moveSource: false,
          width: 320,
          height: 180,
          durationMs: 1_000,
          fps: 15,
          codec: "h264",
          hasSystemAudio: false,
          hasMicAudio: false,
        })
        .catch(async () => {
          const rawG = join(workDir, "gif-src.mp4");
          const expG = join(workDir, "gif-src.gif");
          await writeFile(rawG, Buffer.alloc(64, 0x11));
          await writeFile(expG, Buffer.from("GIF89a"));
          return store.createVideoItem({
            mediaKind: "gif",
            sourceVideoPath: rawG,
            sourceExportedPath: expG,
            moveSource: false,
            width: 320,
            height: 180,
            durationMs: 1_000,
            fps: 15,
            codec: "h264",
            hasSystemAudio: false,
            hasMicAudio: false,
          });
        });
      // Externally deleting exported.gif MUST NOT fall back to audio-bearing raw.mp4 in getPrimaryMediaFilePath
      const gifExternalPath = store.getExportedTargetPath(gifItem.id, ".gif")!;
      await rm(gifExternalPath, { force: true });
      assert.equal(await store.getPrimaryMediaFilePath(gifItem.id), null);

      await store.invalidateExportedVariant(gifItem.id);
      assert.equal(store.getItem(gifItem.id)?.mediaKind, "video");
      // Simulate locked stale exported.gif left on disk across restart
      await writeFile(gifExternalPath, Buffer.from("GIF89a-STALE"));
      const restartedStore = new CaptureLibraryStore({
        baseDir: workDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await restartedStore.init();
      assert.equal(await restartedStore.resolveMediaFilePath(gifItem.id, "exported"), null);
      assert.equal(restartedStore.getItem(gifItem.id)?.mediaKind, "video");

      // 16) Round-6 P1: Corrupted index.json rebuild preserves >quota recovered video (starred)
      await writeFile(join(workDir, "tight-quota", "index.json"), "{corrupt-json", "utf8");
      const rebuiltTightStore = new CaptureLibraryStore({
        baseDir: join(workDir, "tight-quota"),
        now: () => clock.nowMs,
        recordingMaxBytes: 512,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await rebuiltTightStore.init();
      assert.ok(
        rebuiltTightStore.getItem(bigRes.item.id),
        "Over-quota recovered video must survive index.json corruption rebuild",
      );
      assert.equal(rebuiltTightStore.getItem(bigRes.item.id)?.starred, true);

      // 17) Round-6 P1: Missing actualFrameDurationMs with uncovered future redaction MUST fail closed
      backend.extractFrame = async (_vp, _ms, outPng) => {
        await writeFile(outPng, Buffer.from("FAKEPNG"));
        return {
          ok: true,
          outputPath: outPng,
          width: 640,
          height: 360,
          actualTimeMs: 1000,
          // actualFrameDurationMs intentionally omitted (e.g. AVAssetReader failure)
          redactionsApplied: true,
        };
      };
      const failClosedFrame = await manager.extractVideoFrame(videoId, 979, { action: "copy" });
      assert.equal(failClosedFrame.ok, false);
      assert.ok(failClosedFrame.error?.includes("持续时长"));

      // 18) Round-6 P1 + P2-3 + P2-4:
      // (a) Origin shift during in-flight resume() aborts/re-pauses so recording NEVER runs on stale coords
      // (b) Display disconnect with failed stop does NOT toast "已保存"
      // (c) Cancelled resumeFromArranging during async listWindows does NOT re-show overlay
      liveDisplays = [
        {
          id: 1,
          bounds: { x: 0, y: 0, width: 1920, height: 1080 },
          workArea: { x: 0, y: 0, width: 1920, height: 1040 },
          scaleFactor: 1,
          isPrimary: true,
        },
      ];
      let releaseResumeCmd!: () => void;
      let notifyResumeEntered!: () => void;
      const resumeEntered = new Promise<void>((resolve) => {
        notifyResumeEntered = resolve;
      });
      backend.startRecording = async (config) => {
        const h = new MockRecordingSessionHandle(config);
        h.autoEmitStoppedOnStop = false;
        const origSend = h.sendCommand.bind(h);
        h.sendCommand = async (cmd) => {
          if (cmd.type === "resume") {
            h.commands.push(cmd);
            notifyResumeEntered();
            await new Promise<void>((resolve) => {
              releaseResumeCmd = resolve;
            });
            h.emit({ type: "resumed", elapsedMs: 1_000 });
            return;
          }
          return origSend(cmd);
        };
        topologyHandles.push(h);
        return h;
      };
      await manager.startSelection();
      await manager.begin({
        sessionId: manager.getStateSnapshot().sessionId ?? undefined,
        target: {
          kind: "region",
          displayId: 1,
          localRect: { x: 100, y: 100, width: 400, height: 300 },
          scaleFactor: 1,
        },
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      const rHandle = topologyHandles.at(-1)!;
      rHandle.emit({
        type: "started",
        sessionId: rHandle.sessionId,
        width: 400,
        height: 300,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      await manager.pause("user");
      const midResumeP = manager.resume();
      await resumeEntered;
      // Display origin shifts while resume() is in flight
      liveDisplays = [
        {
          id: 1,
          bounds: { x: 1920, y: 0, width: 1920, height: 1080 },
          workArea: { x: 1920, y: 0, width: 1920, height: 1040 },
          scaleFactor: 1,
          isPrimary: false,
        },
      ];
      await manager.handleDisplayTopologyChanged();
      releaseResumeCmd();
      const midResumeRes = await midResumeP;
      assert.equal(midResumeRes.ok, false);
      assert.equal(manager.getStateSnapshot().phase, "paused");

      // Display disconnects and stop fails -> error toast must NOT claim saved
      liveDisplays = [];
      hostCtx.toasts.length = 0;
      const failStopTopoP = manager.handleDisplayTopologyChanged();
      await new Promise((r) => setTimeout(r, 10));
      rHandle.emit({ type: "error", code: "finalize_failed", message: "disk full" });
      rHandle.finishProcess(1);
      await failStopTopoP;
      const lastTopoToast = hostCtx.toasts.at(-1);
      assert.equal(lastTopoToast?.tone, "error");
      assert.equal(lastTopoToast?.detail?.includes("已保存"), false);

      // P2-4: Cancelled resumeFromArranging while listWindows is pending must NOT re-show overlay
      liveDisplays = [
        {
          id: 1,
          bounds: { x: 0, y: 0, width: 1920, height: 1080 },
          workArea: { x: 0, y: 0, width: 1920, height: 1040 },
          scaleFactor: 1,
          isPrimary: true,
        },
      ];
      await manager.startSelection();
      await manager.enterArranging({
        kind: "region",
        displayId: 1,
        localRect: { x: 50, y: 50, width: 300, height: 200 },
        scaleFactor: 1,
      });
      let releaseListWin!: () => void;
      let listWinStarted!: () => void;
      const listWinGate = new Promise<void>((resolve) => {
        listWinStarted = resolve;
      });
      const origListWin = hostCtx.host.listWindows;
      hostCtx.host.listWindows = async () => {
        listWinStarted();
        await new Promise<void>((resolve) => {
          releaseListWin = resolve;
        });
        return [];
      };
      let overlayShownAfterCancel = false;
      hostCtx.host.showMotionOverlay = async () => {
        overlayShownAfterCancel = true;
      };
      try {
        const resumeArrangeP = manager.resumeFromArranging();
        await listWinGate;
        await manager.handleDisplayTopologyChanged();
        assert.equal(manager.getStateSnapshot().phase, "idle");
        releaseListWin();
        await resumeArrangeP;
        assert.equal(
          overlayShownAfterCancel,
          false,
          "Cancelled selection must NOT re-show overlay after async listWindows completes",
        );
      } finally {
        hostCtx.host.listWindows = origListWin;
      }

      // 20) Round-7 P0-1: Superseded export A suspended in copyFileToClipboard MUST NOT overwrite
      // newer redacted export B's clipboard or emit a late `done` event
      const clipHistory: string[] = [];
      const doneEvents: string[] = [];
      let releaseClipA!: () => void;
      let clipAEntered!: () => void;
      const clipAGate = new Promise<void>((resolve) => {
        clipAEntered = resolve;
      });
      const origCopyClip = backend.copyFileToClipboard.bind(backend);
      const origStartTranscodeClip = backend.startTranscode.bind(backend);
      const origBroadcastProgress = hostCtx.host.broadcastExportProgress;
      let clipCallNum = 0;
      backend.startTranscode = (config, jid) => ({
        jobId: jid ?? "clip-job",
        onEvent: () => () => undefined,
        cancel: () => undefined,
        done: (async () => {
          await writeFile(config.outputPath, Buffer.from(`CONTENT-${jid}`));
          return {
            type: "done" as const,
            outputPath: config.outputPath,
            durationMs: 2_000,
            width: 640,
            height: 360,
            sizeBytes: 16,
            format: config.format,
          };
        })(),
      });
      backend.copyFileToClipboard = async (filePath) => {
        clipCallNum += 1;
        if (clipCallNum === 1) {
          clipAEntered();
          await new Promise<void>((resolve) => {
            releaseClipA = resolve;
          });
          clipHistory.push(`A:${await readFile(filePath, "utf8").catch(() => "missing")}`);
          return { ok: true };
        }
        clipHistory.push(`B:${await readFile(filePath, "utf8").catch(() => "missing")}`);
        return { ok: true };
      };
      hostCtx.host.broadcastExportProgress = (ev) => {
        if (ev.status === "done") {
          doneEvents.push(ev.jobId);
        }
        origBroadcastProgress(ev);
      };
      try {
        const clipAP = manager.exportVideo({
          itemId: videoId,
          preset: "mp4-original",
          mode: "copy",
          jobId: "clip-race-A",
        });
        await clipAGate;
        const clipBP = manager.exportVideo({
          itemId: videoId,
          preset: "mp4-original",
          mode: "copy",
          jobId: "clip-race-B",
        });
        await new Promise((r) => setTimeout(r, 15));
        releaseClipA();
        const [clipARes, clipBRes] = await Promise.all([clipAP, clipBP]);
        assert.equal(clipARes.ok, false);
        assert.equal(clipARes.cancelled, true);
        assert.equal(clipBRes.ok, true);
        assert.equal(clipHistory.at(-1), "B:CONTENT-clip-race-B");
        assert.deepEqual(doneEvents, ["clip-race-B"]);
      } finally {
        backend.copyFileToClipboard = origCopyClip;
        backend.startTranscode = origStartTranscodeClip;
        hostCtx.host.broadcastExportProgress = origBroadcastProgress;
      }

      // 21) Round-7 P1-1 + P1-2 + P2-1:
      // - Restart with .exported-invalidated clears stale savedPath in index.json
      // - Failed cross-format copy-GIF (ENOSPC) preserves earlier saved exported.mp4
      // - Locked stale exported.gif behind committed exported.mp4 is never rediscovered on index rebuild
      // - Self-Save-As exported.gif with ENOSPC restarts with mediaKind="gif" and primary=exported.gif
      const p1StoreDir = join(workDir, "round7-storage");
      const p1Store = new CaptureLibraryStore({
        baseDir: p1StoreDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p1Store.init();
      const rawSrc7 = join(workDir, "round7-raw.mp4");
      const expOld7 = join(workDir, "round7-old.mp4");
      const expNew7 = join(workDir, "round7-new.mp4");
      const expGif7 = join(workDir, "round7-new.gif");
      await writeFile(rawSrc7, Buffer.from("RAW-7"));
      await writeFile(expOld7, Buffer.from("OLD-UNREDACTED-7"));
      await writeFile(expNew7, Buffer.from("NEW-REDACTED-7"));
      await writeFile(expGif7, Buffer.from("GIF89a-NEW-7"));

      const v7 = await p1Store.createVideoItem({
        mediaKind: "video",
        sourceVideoPath: rawSrc7,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      await p1Store.recordExportedVariant(v7.id, expOld7, {
        mediaKind: "video",
        savedPath: expOld7,
        moveSource: false,
      });
      assert.equal(p1Store.getItem(v7.id)?.savedPath, expOld7);
      // Simulate ENOSPC on persistIndex during invalidate -> index.json retains old savedPath,
      // while .exported-invalidated is written on disk.
      const p1Internal = p1Store as unknown as { persistIndex: () => Promise<void> };
      const origPersist7 = p1Internal.persistIndex.bind(p1Store);
      p1Internal.persistIndex = async () => {
        throw new Error("ENOSPC");
      };
      try {
        await p1Store.invalidateExportedVariant(v7.id);
      } finally {
        p1Internal.persistIndex = origPersist7;
      }
      const restartedP1 = new CaptureLibraryStore({
        baseDir: p1StoreDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await restartedP1.init();
      assert.equal(restartedP1.getItem(v7.id)?.savedPath, null);
      assert.equal(await restartedP1.resolveMediaFilePath(v7.id, "exported"), null);

      // Cross-format copy-GIF failing with ENOSPC MUST NOT delete existing exported.mp4
      const v7Mp4Path = restartedP1.getExportedTargetPath(v7.id, ".mp4")!;
      await restartedP1.recordExportedVariant(v7.id, expNew7, {
        mediaKind: "video",
        savedPath: v7Mp4Path,
        moveSource: false,
      });
      const r1Internal = restartedP1 as unknown as { persistIndex: () => Promise<void> };
      const origPersistR1 = r1Internal.persistIndex.bind(restartedP1);
      r1Internal.persistIndex = async () => {
        throw new Error("ENOSPC");
      };
      try {
        await assert.rejects(
          restartedP1.recordExportedVariant(v7.id, expGif7, {
            mediaKind: "gif",
            moveSource: false,
          }),
          /ENOSPC/,
        );
      } finally {
        r1Internal.persistIndex = origPersistR1;
      }
      assert.equal(await readFile(v7Mp4Path, "utf8"), "NEW-REDACTED-7");

      // Self-Save-As exported.gif with ENOSPC persists preserve:exported.gif and restarts as GIF
      const v7GifPath = restartedP1.getExportedTargetPath(v7.id, ".gif")!;
      await writeFile(v7GifPath, Buffer.from("GIF89a-PRESERVED"));
      r1Internal.persistIndex = async () => {
        throw new Error("ENOSPC");
      };
      try {
        await restartedP1.invalidateExportedVariant(v7.id, { preservePaths: [v7GifPath] });
      } finally {
        r1Internal.persistIndex = origPersistR1;
      }
      const restartedGifPreserved = new CaptureLibraryStore({
        baseDir: p1StoreDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await restartedGifPreserved.init();
      assert.equal(restartedGifPreserved.getItem(v7.id)?.mediaKind, "gif");
      assert.equal(await restartedGifPreserved.getPrimaryMediaFilePath(v7.id), v7GifPath);

      // Unreadable .exported-invalidated fails closed (never exposes stale exported.*).
      // Use a directory at the marker path (EISDIR) for cross-platform Windows NTFS portability.
      const invMarkerPath = join(dirname(v7GifPath), ".exported-invalidated");
      await rm(invMarkerPath, { recursive: true, force: true });
      await mkdir(invMarkerPath, { recursive: true });
      try {
        assert.equal(await restartedGifPreserved.resolveMediaFilePath(v7.id, "exported"), null);
      } finally {
        await rm(invMarkerPath, { recursive: true, force: true });
      }

      // Locked stale exported.gif behind committed exported.mp4 is pinned via preserve:exported.mp4
      // so index.json corruption rebuild MUST pick exported.mp4 (video) and never rediscover stale GIF
      await writeFile(invMarkerPath, "preserve:exported.mp4", "utf8");
      await writeFile(v7Mp4Path, Buffer.from("COMMITTED-MP4"));
      await writeFile(v7GifPath, Buffer.from("STALE-LOCKED-GIF"));
      await writeFile(join(p1StoreDir, "index.json"), "{corrupt-rebuild", "utf8");
      const rebuiltPinned = new CaptureLibraryStore({
        baseDir: p1StoreDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await rebuiltPinned.init();
      assert.equal(rebuiltPinned.getItem(v7.id)?.mediaKind, "video");
      assert.equal(await rebuiltPinned.resolveMediaFilePath(v7.id, "exported"), v7Mp4Path);

      // 22) Round-7 P2-3: Late cancelled retakeLastTarget must NOT hide a newly opened selection B
      const origShowMotion2 = hostCtx.host.showMotionOverlay;
      let releaseRetakeListWin!: () => void;
      let retakeListEntered!: () => void;
      const retakeListGate = new Promise<void>((resolve) => {
        retakeListEntered = resolve;
      });
      let listCallIdx = 0;
      hostCtx.host.listWindows = async () => {
        listCallIdx += 1;
        if (listCallIdx === 1) {
          retakeListEntered();
          await new Promise<void>((resolve) => {
            releaseRetakeListWin = resolve;
          });
        }
        return [];
      };
      hostCtx.host.showMotionOverlay = async () => {
        hostCtx.overlayVisible = true;
      };
      prefs.update({ countdownSeconds: 3 });
      try {
        const retakeAP = manager.retakeLastTarget();
        await retakeListGate;
        await manager.cancelSelection();
        assert.equal(manager.getStateSnapshot().phase, "idle");
        const startBRes = await manager.startSelection();
        assert.equal(startBRes.ok, true);
        assert.equal(manager.getStateSnapshot().phase, "selecting");
        assert.equal(hostCtx.overlayVisible, true);
        releaseRetakeListWin();
        const retakeARes = await retakeAP;
        assert.equal(retakeARes.ok, false);
        assert.equal(
          hostCtx.overlayVisible,
          true,
          "Late cancelled retake A must NOT hide selection B's active overlay",
        );
        assert.equal(manager.getStateSnapshot().phase, "selecting");
        await manager.cancelSelection();

        // Round-8 P2-4: Late cancelled retake A while recording is idle (e.g. screenshot capture B
        // owns overlay) MUST NOT call hideOverlay() when listWindows finally resolves
        listCallIdx = 0;
        let hideCountAfterCancel = 0;
        const origHideOverlay = hostCtx.host.hideOverlay;
        hostCtx.host.hideOverlay = () => {
          hideCountAfterCancel += 1;
          origHideOverlay();
        };
        try {
          const retakeStillP = manager.retakeLastTarget();
          await new Promise((r) => setTimeout(r, 10));
          await manager.cancelSelection();
          hideCountAfterCancel = 0;
          hostCtx.overlayVisible = true; // Simulate screenshot capture B now owning the overlay
          releaseRetakeListWin();
          const retakeStillRes = await retakeStillP;
          assert.equal(retakeStillRes.ok, false);
          assert.equal(hideCountAfterCancel, 0);
          assert.equal(hostCtx.overlayVisible, true);
        } finally {
          hostCtx.host.hideOverlay = origHideOverlay;
          hostCtx.overlayVisible = false;
        }
      } finally {
        prefs.update({ countdownSeconds: 0 });
        hostCtx.host.listWindows = origListWin;
        hostCtx.host.showMotionOverlay = origShowMotion2;
      }

      // 23) Round-8 P1-1, P1-2, P1-3a/b:
      // - Same-format recordExportedVariant ENOSPC preserves existing exported.mp4 bytes untouched
      // - Double ENOSPC after self-Save-As exported.mp4 clears stale external savedPath on restart
      // - Transient unreadable preserve:exported.gif does NOT permanently demote GIF or rewrite index
      // - Marker update/removal failure in recordExportedVariant throws instead of silent ok:true
      const r8Dir = join(workDir, "round8-storage");
      const r8Store = new CaptureLibraryStore({
        baseDir: r8Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await r8Store.init();
      const r8Raw = join(workDir, "r8-raw.mp4");
      const r8ExtOld = join(workDir, "r8-old-external.mp4");
      const r8NewCopy = join(workDir, "r8-new-copy.mp4");
      const r8GifFile = join(workDir, "r8-new.gif");
      await writeFile(r8Raw, Buffer.from("R8-RAW"));
      await writeFile(r8ExtOld, Buffer.from("R8-OLD-EXTERNAL"));
      await writeFile(r8NewCopy, Buffer.from("R8-NEW-COPY-BYTES"));
      await writeFile(r8GifFile, Buffer.from("GIF89a-R8"));
      const r8Item = await r8Store.createVideoItem({
        mediaKind: "video",
        sourceVideoPath: r8Raw,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      // Commit external MP4 first
      await r8Store.recordExportedVariant(r8Item.id, r8ExtOld, {
        mediaKind: "video",
        savedPath: r8ExtOld,
        moveSource: false,
      });
      const r8Mp4Path = r8Store.getExportedTargetPath(r8Item.id, ".mp4")!;
      assert.equal(await readFile(r8Mp4Path, "utf8"), "R8-OLD-EXTERNAL");

      // P1-3b: Same-format copy failing persistIndex(ENOSPC) MUST NOT overwrite existing exported.mp4
      const r8Internal = r8Store as unknown as { persistIndex: () => Promise<void> };
      const origR8Persist = r8Internal.persistIndex.bind(r8Store);
      r8Internal.persistIndex = async () => {
        throw new Error("ENOSPC");
      };
      try {
        await assert.rejects(
          r8Store.recordExportedVariant(r8Item.id, r8NewCopy, {
            mediaKind: "video",
            moveSource: false,
          }),
          /ENOSPC/,
        );
      } finally {
        r8Internal.persistIndex = origR8Persist;
      }
      assert.equal(await readFile(r8Mp4Path, "utf8"), "R8-OLD-EXTERNAL");

      // P1-3a: Self-Save-As directly over exported.mp4 with double ENOSPC clears stale external savedPath on restart
      await writeFile(r8Mp4Path, Buffer.from("R8-SELF-SAVED-REDACTED"));
      r8Internal.persistIndex = async () => {
        throw new Error("ENOSPC");
      };
      try {
        await r8Store.invalidateExportedVariant(r8Item.id, { preservePaths: [r8Mp4Path] });
      } finally {
        r8Internal.persistIndex = origR8Persist;
      }
      const r8Restarted = new CaptureLibraryStore({
        baseDir: r8Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await r8Restarted.init();
      assert.equal(r8Restarted.getItem(r8Item.id)?.savedPath, r8Mp4Path);

      // P1-2 & Round-9 P1-7 / P2-4: Transient unreadable .exported-invalidated during init() fails
      // closed without demoting mediaKind or losing GIF mapping on subsequent toggleStar() writes,
      // and uses a cross-platform directory lock (EISDIR) instead of chmod(0o000).
      const r8GifPath = r8Restarted.getExportedTargetPath(r8Item.id, ".gif")!;
      const r8MarkerPath = join(dirname(r8GifPath), ".exported-invalidated");
      await r8Restarted.recordExportedVariant(r8Item.id, r8GifFile, {
        mediaKind: "gif",
        savedPath: r8GifPath,
        moveSource: false,
      });
      await rm(r8MarkerPath, { recursive: true, force: true });
      await mkdir(r8MarkerPath, { recursive: true });
      const r8Transient = new CaptureLibraryStore({
        baseDir: r8Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      try {
        await r8Transient.init();
        assert.equal(r8Transient.getItem(r8Item.id)?.mediaKind, "gif");
        assert.equal(await r8Transient.getPrimaryMediaFilePath(r8Item.id), null);
        assert.equal(await r8Transient.resolveMediaFilePath(r8Item.id, "exported"), null);
        // Writing via toggleStar while marker is unreadable MUST keep mediaKind=gif and /exported URL
        const starredWhileLocked = await r8Transient.toggleStar(r8Item.id);
        assert.equal(starredWhileLocked?.starred, true);
        assert.equal(starredWhileLocked?.mediaKind, "gif");
        assert.ok(
          starredWhileLocked?.mediaUrl?.includes("/exported?"),
          `Expected GIF mediaUrl to stay on /exported during transient marker lock, got ${starredWhileLocked?.mediaUrl}`,
        );
      } finally {
        await rm(r8MarkerPath, { recursive: true, force: true });
        await writeFile(r8MarkerPath, "preserve:exported.gif", "utf8");
      }
      assert.equal(await r8Transient.getPrimaryMediaFilePath(r8Item.id), r8GifPath);
      assert.equal(await r8Transient.resolveMediaFilePath(r8Item.id, "exported"), r8GifPath);
      assert.ok(r8Transient.getItem(r8Item.id)?.mediaUrl?.includes("/exported?"));

      // Round-9 P1-7b: Corrupt index.json rebuild during unreadable GIF marker preserves mediaKind=gif
      await rm(r8MarkerPath, { recursive: true, force: true });
      await mkdir(r8MarkerPath, { recursive: true });
      await writeFile(join(r8Dir, "index.json"), "{corrupt", "utf8");
      const r9RebuiltUnread = new CaptureLibraryStore({
        baseDir: r8Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      try {
        await r9RebuiltUnread.init();
        assert.equal(r9RebuiltUnread.getItem(r8Item.id)?.mediaKind, "gif");
        assert.equal(await r9RebuiltUnread.getPrimaryMediaFilePath(r8Item.id), null);
        assert.equal(await r9RebuiltUnread.resolveMediaFilePath(r8Item.id, "exported"), null);
      } finally {
        await rm(r8MarkerPath, { recursive: true, force: true });
      }
      assert.equal(await r9RebuiltUnread.getPrimaryMediaFilePath(r8Item.id), r8GifPath);

      // P1-1 & Round-9 P1-6: If removing/updating stale .exported-invalidated fails, recordExportedVariant
      // MUST throw AND atomically roll back BOTH overwritten same-format target bytes AND old sibling files!
      await rm(r8MarkerPath, { recursive: true, force: true });
      await mkdir(join(r8MarkerPath, "non-empty-lock"), { recursive: true });
      try {
        // Cross-format export (GIF -> MP4) fails marker rm -> old exported.gif MUST be restored!
        await assert.rejects(
          r8Transient.recordExportedVariant(r8Item.id, r8NewCopy, {
            mediaKind: "video",
            moveSource: false,
          }),
        );
        assert.equal(await readFile(r8GifPath, "utf8"), "GIF89a-R8");
        assert.equal(
          (await readdir(dirname(r8GifPath))).some((name) => name === "exported.mp4"),
          false,
          "Rolled-back cross-format target exported.mp4 must not linger on disk",
        );
      } finally {
        await rm(r8MarkerPath, { recursive: true, force: true });
      }
      // Same-format export (MP4 -> MP4) fails marker rm -> old exported.mp4 bytes MUST be restored!
      await r8Transient.recordExportedVariant(r8Item.id, r8ExtOld, {
        mediaKind: "video",
        savedPath: r8ExtOld,
        moveSource: false,
      });
      assert.equal(await readFile(r8Mp4Path, "utf8"), "R8-OLD-EXTERNAL");
      await mkdir(join(r8MarkerPath, "non-empty-lock"), { recursive: true });
      try {
        await assert.rejects(
          r8Transient.recordExportedVariant(r8Item.id, r8NewCopy, {
            mediaKind: "video",
            moveSource: false,
          }),
        );
        assert.equal(
          await readFile(r8Mp4Path, "utf8"),
          "R8-OLD-EXTERNAL",
          "Same-format rollback on marker removal failure MUST restore old exported.mp4 bytes",
        );
      } finally {
        await rm(r8MarkerPath, { recursive: true, force: true });
      }

      // Round-9 P1-5: Old preserve:exported.mp4 survives marker write failure (EPERM/EISDIR) while
      // invalidateExportedVariant persists invalidatedExports in index.json -> restart MUST NOT
      // resurrect old unredacted exported.mp4!
      const r9P15Dir = join(workDir, "r9-p1-5");
      const r9P15Store = new CaptureLibraryStore({
        baseDir: r9P15Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await r9P15Store.init();
      const r9P15Item = await r9P15Store.createVideoItem({
        mediaKind: "video",
        sourceVideoPath: r8Raw,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      const r9P15Mp4Path = r9P15Store.getExportedTargetPath(r9P15Item.id, ".mp4")!;
      const r9P15MarkerPath = join(dirname(r9P15Mp4Path), ".exported-invalidated");
      await r9P15Store.recordExportedVariant(r9P15Item.id, r8ExtOld, {
        mediaKind: "video",
        savedPath: r9P15Mp4Path,
        moveSource: false,
      });
      // Legacy unversioned preserve:exported.mp4 marker on disk
      await writeFile(r9P15MarkerPath, "preserve:exported.mp4", "utf8");
      // Simulate invalidateExportedVariant persisting index.json while old preserve marker & stale MP4
      // survive (e.g. marker write EPERM and MP4 delete EBUSY on Windows):
      await r9P15Store.invalidateExportedVariant(r9P15Item.id, {
        preservePaths: [join(workDir, "external-redacted.gif")],
      });
      // Restore the stale locked files on disk as if rm(exported.mp4) got EBUSY and writeFile(marker) got EPERM
      await writeFile(r9P15Mp4Path, Buffer.from("OLD-UNREDACTED-MP4"));
      await writeFile(r9P15MarkerPath, "preserve:exported.mp4", "utf8");
      assert.equal(await r9P15Store.resolveMediaFilePath(r9P15Item.id, "exported"), null);
      const r9P15Restarted = new CaptureLibraryStore({
        baseDir: r9P15Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await r9P15Restarted.init();
      assert.equal(r9P15Restarted.getItem(r9P15Item.id)?.savedPath, null);
      assert.equal(await r9P15Restarted.resolveMediaFilePath(r9P15Item.id, "exported"), null);
      // Round-13 P1-3: Full invalidation (no preserved export variant) MUST fail closed on
      // getPrimaryMediaFilePath too, never falling back to unredacted raw.mp4.
      assert.equal(await r9P15Restarted.getPrimaryMediaFilePath(r9P15Item.id), null);

      // Double failure in invalidateExportedVariant (marker fails AND persistIndex fails with stale marker)
      // MUST throw instead of silently swallowing
      const r9P15Internal = r9P15Restarted as unknown as { persistIndex: () => Promise<void> };
      const origP15Persist = r9P15Internal.persistIndex.bind(r9P15Restarted);
      await rm(r9P15MarkerPath, { recursive: true, force: true });
      await mkdir(join(r9P15MarkerPath, "lock"), { recursive: true });
      r9P15Internal.persistIndex = async () => {
        throw new Error("ENOSPC");
      };
      try {
        await assert.rejects(
          r9P15Restarted.invalidateExportedVariant(r9P15Item.id, {
            preservePaths: [join(workDir, "external-redacted.gif")],
          }),
        );
      } finally {
        r9P15Internal.persistIndex = origP15Persist;
        await rm(r9P15MarkerPath, { recursive: true, force: true });
      }

      // Check no .tmp or .bak files leaked in r8 item directory after rollbacks (P2-1)
      assert.equal(
        (await readdir(dirname(r8Mp4Path))).some(
          (name) => name.endsWith(".tmp") || name.endsWith(".bak"),
        ),
        false,
        "Rolled-back recordExportedVariant must not leave .tmp or .bak files behind",
      );

      // Round-9 P1-4: abortHelperSession MUST NOT swallow kill failures or allow restart() to spawn a 2nd process
      const abortFailBackend = new MockRecordingBackend();
      let spawnedForAbortFail = 0;
      abortFailBackend.startRecording = async (cfg) => {
        spawnedForAbortFail += 1;
        const h = new MockRecordingSessionHandle(cfg);
        abortFailBackend.lastSession = h;
        if (spawnedForAbortFail <= 2) {
          h.sendCommand = async (cmd) => {
            h.commands.push(cmd);
            if (cmd.type === "abort") {
              h.emit({
                type: "error",
                code: "segment_kill_failed",
                message: "无法终止旧坐标录屏子进程",
              });
              h.finishProcess(1);
              throw new Error("无法终止旧坐标录屏子进程");
            }
          };
          h.kill = () => {
            h.killed = true;
            h.emit({
              type: "error",
              code: "kill_failed",
              message: "无法强制终止录屏子进程",
            });
          };
        }
        return h;
      };
      const abortFailHost = createMockHost();
      const abortFailManager = new RecordingManager({
        backend: abortFailBackend,
        libraryStore: store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: abortFailHost.host,
        now: () => clock.nowMs,
        timers: clock.adapter,
      });
      await abortFailManager.startSelection();
      const afSid = abortFailManager.getStateSnapshot().sessionId!;
      await abortFailManager.begin({
        sessionId: afSid,
        target: {
          kind: "region",
          displayId: 1,
          localRect: { x: 10, y: 10, width: 320, height: 240 },
          scaleFactor: 1,
        },
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      await writeFile(abortFailBackend.lastSession!.config.outputPath, Buffer.alloc(64, 0x33));
      const restartFailRes = await abortFailManager.restart();
      assert.equal(
        restartFailRes.ok,
        false,
        "restart() MUST fail when abort cannot kill live child",
      );
      assert.equal(
        spawnedForAbortFail,
        1,
        "restart() MUST NOT spawn a second live capture process",
      );
      assert.equal(abortFailManager.getStateSnapshot().phase, "failed");
      assert.ok(
        (await store.listRecoverableStagingDirs()).some((d) =>
          abortFailBackend.lastSession!.config.outputPath.includes(d.id),
        ),
        "restart() failure MUST preserve staging directory",
      );
      // Round-10 P1-2: While the unkillable process is still lingering, subsequent startSelection()
      // MUST remain blocked and its staging directory MUST stay hidden from listRecoverableRecordings()!
      const blockedSelection = await abortFailManager.startSelection();
      assert.equal(
        blockedSelection.ok,
        false,
        "startSelection() MUST be blocked while an unkillable child is still lingering",
      );
      assert.equal(
        (await abortFailManager.listRecoverableRecordings()).some((d) =>
          abortFailBackend.lastSession!.config.outputPath.includes(d.id),
        ),
        false,
        "Lingering live staging directory MUST NOT be exposed as recoverable",
      );
      abortFailManager.dispose();

      // Same for discard(true) on a fresh session
      const discardFailBackend = new MockRecordingBackend();
      discardFailBackend.startRecording = async (cfg) => {
        const h = new MockRecordingSessionHandle(cfg);
        discardFailBackend.lastSession = h;
        h.sendCommand = async (cmd) => {
          h.commands.push(cmd);
          if (cmd.type === "abort") {
            h.emit({
              type: "error",
              code: "segment_kill_failed",
              message: "无法终止旧坐标录屏子进程",
            });
            h.finishProcess(1);
            throw new Error("无法终止旧坐标录屏子进程");
          }
        };
        h.kill = () => {
          h.killed = true;
          h.emit({
            type: "error",
            code: "kill_failed",
            message: "无法强制终止录屏子进程",
          });
        };
        return h;
      };
      const discardFailManager = new RecordingManager({
        backend: discardFailBackend,
        libraryStore: store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: createMockHost().host,
        now: () => clock.nowMs,
        timers: clock.adapter,
      });
      await discardFailManager.startSelection();
      const afSid2 = discardFailManager.getStateSnapshot().sessionId!;
      await discardFailManager.begin({
        sessionId: afSid2,
        target: {
          kind: "region",
          displayId: 1,
          localRect: { x: 10, y: 10, width: 320, height: 240 },
          scaleFactor: 1,
        },
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      const discardFailRes = await discardFailManager.discard(true);
      assert.equal(
        discardFailRes.ok,
        false,
        "discard(true) MUST fail when abort cannot kill live child",
      );
      assert.equal(discardFailManager.getStateSnapshot().phase, "failed");
      assert.equal((await discardFailManager.startSelection()).ok, false);
      discardFailManager.dispose();

      // Round-9 P1-2 (Manager level): synchronous startup error replay calling handle.kill() synchronously
      // MUST emit exactly 1 error toast (never recurse!)
      const syncReplayBackend = new MockRecordingBackend();
      let syncKillCount = 0;
      syncReplayBackend.startRecording = async (cfg) => {
        const h = new MockRecordingSessionHandle(cfg);
        const origOnEvent = h.onEvent.bind(h);
        const origKill = h.kill.bind(h);
        h.kill = () => {
          syncKillCount += 1;
          // Re-emit synchronous error inside kill() like Windows backend previously did
          h.emit({ type: "error", code: "killed", message: "录屏进程被强制终止" });
          origKill();
        };
        h.onEvent = (listener) => {
          const unsub = origOnEvent(listener);
          // Synchronously replay startup crash BEFORE onEvent returns (session.unsubscribe still no-op)
          listener({
            type: "error",
            code: "ffmpeg_unexpected_exit",
            message: "sync startup crash",
          });
          return unsub;
        };
        return h;
      };
      const syncReplayHost = createMockHost();
      const syncReplayManager = new RecordingManager({
        backend: syncReplayBackend,
        libraryStore: store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: syncReplayHost.host,
        now: () => clock.nowMs,
        timers: clock.adapter,
      });
      await syncReplayManager.startSelection();
      const srSid = syncReplayManager.getStateSnapshot().sessionId!;
      const srRes = await syncReplayManager.begin({
        sessionId: srSid,
        target: {
          kind: "region",
          displayId: 1,
          localRect: { x: 10, y: 10, width: 320, height: 240 },
          scaleFactor: 1,
        },
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      assert.equal(srRes.ok, false);
      assert.equal(syncKillCount, 1, "handle.kill() MUST execute exactly once without recursion");
      assert.equal(
        syncReplayHost.toasts.filter((t) => t.tone === "error").length,
        1,
        "Synchronous startup error replay MUST emit exactly 1 error toast",
      );
      syncReplayManager.dispose();
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("enforces Round-10 P1 & P2 invariants across WindowsFFmpeg process lockouts, storage rollback/arbitration, trusted savedPath, legacy GIF URL, and .bak recovery", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-round10-reg-"));
    try {
      const clock = new FakeClock();
      const regionTarget: RecordingTarget = {
        kind: "region",
        displayId: 1,
        localRect: { x: 20, y: 20, width: 320, height: 240 },
        scaleFactor: 1,
      };

      // 1) Round-10 P1-1 & P1-2: Pre-first-frame restart() with unkillable FFmpeg child MUST NOT
      // spawn a 2nd child, delete staging dir, or unlock subsequent startSelection/recovery until exit.
      const p11Store = new CaptureLibraryStore({
        baseDir: join(workDir, "p11-lib"),
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p11Store.init();
      let p11Spawns = 0;
      let p11Child1!: ReturnType<typeof createFakeFfmpegChild>;
      const p11Backend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        gracefulStopTimeoutMs: 40,
        startupTimeoutMs: 5_000,
        spawnProcess: (() => {
          p11Spawns += 1;
          const mock = createFakeFfmpegChild();
          if (p11Spawns === 1) {
            p11Child1 = mock;
            mock.child.kill = () => false;
            // Spawn without emitting first frame!
            queueMicrotask(() => mock.emitSpawn());
          } else {
            mock.child.kill = () => {
              queueMicrotask(() => mock.emitClose(null, "SIGKILL"));
              return true;
            };
            queueMicrotask(() => {
              mock.emitSpawn();
              mock.emitProgress("frame=2\nout_time_us=66000\nprogress=continue\n");
            });
          }
          return mock.child;
        }) as unknown as typeof spawn,
      });
      const p11Host = createMockHost();
      const p11Manager = new RecordingManager({
        backend: p11Backend,
        libraryStore: p11Store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: p11Host.host,
        now: () => clock.nowMs,
      });
      await p11Manager.startSelection();
      const p11Sid = p11Manager.getStateSnapshot().sessionId!;
      const p11BeginPromise = p11Manager.begin({
        sessionId: p11Sid,
        target: regionTarget,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      await waitForCondition(() => p11Spawns === 1);
      const p11StagingId = (await readdir(join(workDir, "p11-lib", ".staging")))[0]!;
      assert.ok(p11StagingId);
      const p11RestartRes = await p11Manager.restart();
      const p11BeginRes = await p11BeginPromise;
      assert.equal(p11BeginRes.ok, false);
      assert.equal(
        p11RestartRes.ok,
        false,
        "Pre-first-frame restart() MUST fail when child 1 refuses kill",
      );
      assert.equal(p11Spawns, 1, "Pre-first-frame restart() MUST NOT spawn a 2nd capture process");
      assert.equal(p11Manager.getStateSnapshot().phase, "failed");
      assert.ok(
        p11Host.toasts.some((t) => t.tone === "error"),
        "Pre-first-frame restart() kill failure MUST surface an error toast",
      );
      assert.equal(
        existsSync(join(workDir, "p11-lib", ".staging", p11StagingId)),
        true,
        "Staging dir of live unkillable child MUST NOT be deleted",
      );
      // Subsequent startSelection / recover / discardRecoverable MUST stay locked out while child 1 lives
      assert.equal((await p11Manager.startSelection()).ok, false);
      await writeFile(
        join(workDir, "p11-lib", ".staging", p11StagingId, "raw.mp4"),
        Buffer.alloc(64, 0x44),
      );
      assert.equal(
        (await p11Manager.listRecoverableRecordings()).some((r) => r.id === p11StagingId),
        false,
        "Live staging dir MUST remain excluded from recoverable list while child 1 lives",
      );
      assert.equal((await p11Manager.recoverRecording(p11StagingId)).ok, false);
      assert.equal((await p11Manager.discardRecoverableRecording(p11StagingId)).ok, false);

      // Once child 1 actually exits, lockout clears cleanly!
      p11Child1.emitClose(null, "SIGKILL");
      assert.equal(
        (await p11Manager.listRecoverableRecordings()).some((r) => r.id === p11StagingId),
        true,
        "Staging dir becomes recoverable only AFTER lingering child exits",
      );
      assert.equal((await p11Manager.startSelection()).ok, true);
      await p11Manager.cancelSelection();
      p11Manager.dispose();

      // 2) Round-10 P1-3 (Manager + WindowsBackend): kill() returning true WITHOUT close/exit
      // MUST fail discard(true), preserve win-parts/ & staging dir, and block startSelection() until close.
      const p13Store = new CaptureLibraryStore({
        baseDir: join(workDir, "p13-lib"),
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p13Store.init();
      let p13Child!: ReturnType<typeof createFakeFfmpegChild>;
      const p13Backend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        gracefulStopTimeoutMs: 40,
        spawnProcess: (() => {
          const mock = createFakeFfmpegChild();
          p13Child = mock;
          // Ignore 'q' and return true from kill() WITHOUT firing exit/close
          mock.child.kill = () => true;
          queueMicrotask(() => {
            mock.emitSpawn();
            mock.emitProgress("frame=2\nout_time_us=66000\nprogress=continue\n");
          });
          return mock.child;
        }) as unknown as typeof spawn,
      });
      const p13Manager = new RecordingManager({
        backend: p13Backend,
        libraryStore: p13Store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: createMockHost().host,
        now: () => clock.nowMs,
      });
      await p13Manager.startSelection();
      const p13Sid = p13Manager.getStateSnapshot().sessionId!;
      assert.equal(
        (
          await p13Manager.begin({
            sessionId: p13Sid,
            target: regionTarget,
            format: "mp4",
            fps: 30,
            countdownSeconds: 0,
            audio: {
              captureSystemAudio: false,
              captureMicrophone: false,
              microphoneDeviceId: null,
            },
          })
        ).ok,
        true,
      );
      const p13StagingId = (await readdir(join(workDir, "p13-lib", ".staging")))[0]!;
      const p13DiscardRes = await p13Manager.discard(true);
      assert.equal(
        p13DiscardRes.ok,
        false,
        "discard(true) MUST fail when kill() returned true without child exit/close",
      );
      assert.equal(
        existsSync(join(workDir, "p13-lib", ".staging", p13StagingId, WINDOWS_RECORDING_PARTS_DIR)),
        true,
        "discard(true) MUST preserve win-parts/ when zombie child has not exited",
      );
      assert.equal((await p13Manager.startSelection()).ok, false);
      p13Child.emitClose(null, "SIGKILL");
      assert.equal((await p13Manager.startSelection()).ok, true);
      await p13Manager.cancelSelection();
      p13Manager.dispose();

      // 3) Round-10 P1-5: Rollback MUST NOT lose unreadable OR ENOSPC-rolled-back .exported-invalidated
      const p15Dir = join(workDir, "r10-p1-5");
      const p15Store = new CaptureLibraryStore({
        baseDir: p15Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p15Store.init();
      const rawSrc = join(workDir, "r10-raw.mp4");
      const oldMp4Src = join(workDir, "r10-old.mp4");
      const newGifSrc = join(workDir, "r10-new.gif");
      await writeFile(rawSrc, Buffer.from("R10-RAW"));
      await writeFile(oldMp4Src, Buffer.from("R10-OLD-UNREDACTED-MP4"));
      await writeFile(newGifSrc, Buffer.from("GIF89a-R10-NEW"));

      const p15Item = await p15Store.createVideoItem({
        mediaKind: "video",
        sourceVideoPath: rawSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      await p15Store.recordExportedVariant(p15Item.id, oldMp4Src, {
        mediaKind: "video",
        savedPath: oldMp4Src,
        moveSource: false,
      });
      const p15Mp4Path = p15Store.getExportedTargetPath(p15Item.id, ".mp4")!;
      const p15ItemDir = dirname(p15Mp4Path);
      const p15MarkerPath = join(p15ItemDir, ".exported-invalidated");

      // 3a) Readable invalidated marker + persistIndex ENOSPC -> rename backup restores marker cleanly
      await writeFile(p15MarkerPath, `invalidated:${clock.nowMs + 50}`, "utf8");
      assert.equal(await p15Store.resolveMediaFilePath(p15Item.id, "exported"), null);
      const p15Internal = p15Store as unknown as { persistIndex: () => Promise<void> };
      const origP15Persist = p15Internal.persistIndex.bind(p15Store);
      p15Internal.persistIndex = async () => {
        throw new Error("ENOSPC");
      };
      try {
        await assert.rejects(
          p15Store.recordExportedVariant(p15Item.id, newGifSrc, {
            mediaKind: "gif",
            moveSource: false,
          }),
          /ENOSPC/,
        );
      } finally {
        p15Internal.persistIndex = origP15Persist;
      }
      assert.equal(
        await p15Store.resolveMediaFilePath(p15Item.id, "exported"),
        null,
        "Rolled-back ENOSPC commit MUST restore .exported-invalidated and keep old MP4 blocked",
      );
      assert.equal(existsSync(p15MarkerPath), true);
      const p15RestartA = new CaptureLibraryStore({
        baseDir: p15Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p15RestartA.init();
      assert.equal(await p15RestartA.resolveMediaFilePath(p15Item.id, "exported"), null);

      // 3b) Unreadable marker (EISDIR placeholder) -> recordExportedVariant MUST fail upfront without
      // deleting the unreadable marker or mutating old exported.mp4
      await rm(p15MarkerPath, { recursive: true, force: true });
      await mkdir(p15MarkerPath, { recursive: true });
      try {
        await assert.rejects(
          p15Store.recordExportedVariant(p15Item.id, newGifSrc, {
            mediaKind: "gif",
            moveSource: false,
          }),
        );
        assert.equal(
          existsSync(p15MarkerPath),
          true,
          "Unreadable marker MUST NOT be deleted before commit",
        );
        assert.equal(await p15Store.resolveMediaFilePath(p15Item.id, "exported"), null);
      } finally {
        await rm(p15MarkerPath, { recursive: true, force: true });
      }

      // 4) Round-10 P1-6: Both invalidation arbitration paths
      // 4a) Self-Save-As to exported.gif with locked old exported.mp4 & unwritable old preserve:exported.mp4
      const p16Dir = join(workDir, "r10-p1-6");
      const p16Store = new CaptureLibraryStore({
        baseDir: p16Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p16Store.init();
      const p16Item = await p16Store.createVideoItem({
        mediaKind: "video",
        sourceVideoPath: rawSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      const p16Mp4Path = p16Store.getExportedTargetPath(p16Item.id, ".mp4")!;
      const p16GifPath = p16Store.getExportedTargetPath(p16Item.id, ".gif")!;
      const p16MarkerPath = join(dirname(p16Mp4Path), ".exported-invalidated");
      const oldPreserveTs = clock.nowMs + 10;
      await writeFile(p16Mp4Path, Buffer.from("OLD-LOCKED-MP4"));
      await writeFile(p16MarkerPath, `preserve:exported.mp4:${oldPreserveTs}`, "utf8");
      // Self-Save-As writes exported.gif, index.json persists exported.gif + newer timestamp,
      // while locked old exported.mp4 and stuck old preserve:exported.mp4:<T1> remain on disk.
      await writeFile(p16GifPath, Buffer.from("GIF89a-SELF-SAVED-REDACTED"));
      await p16Store.invalidateExportedVariant(p16Item.id, { preservePaths: [p16GifPath] });
      // Re-create the locked old MP4 and stuck old preserve:exported.mp4:<T1> marker as if EBUSY/EPERM
      await writeFile(p16Mp4Path, Buffer.from("OLD-LOCKED-MP4"));
      await writeFile(p16MarkerPath, `preserve:exported.mp4:${oldPreserveTs}`, "utf8");

      const p16RestartA = new CaptureLibraryStore({
        baseDir: p16Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p16RestartA.init();
      assert.equal(p16RestartA.getItem(p16Item.id)?.mediaKind, "gif");
      assert.equal(p16RestartA.getItem(p16Item.id)?.savedPath, p16GifPath);
      assert.equal(await p16RestartA.resolveMediaFilePath(p16Item.id, "exported"), p16GifPath);
      assert.equal(await p16RestartA.getPrimaryMediaFilePath(p16Item.id), p16GifPath);
      assert.equal(await p16RestartA.getTrustedSavedPath(p16Item.id), p16GifPath);

      // 4b) Frozen clock + old pin:exported.mp4:<T1> + unreadable/unwritable marker on next invalidate
      const p16bDir = join(workDir, "r10-p1-6b");
      const frozenNow = 1_797_312_000_000;
      const p16bStore = new CaptureLibraryStore({
        baseDir: p16bDir,
        now: () => frozenNow,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p16bStore.init();
      const p16bItem = await p16bStore.createVideoItem({
        mediaKind: "video",
        sourceVideoPath: rawSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      await p16bStore.recordExportedVariant(p16bItem.id, oldMp4Src, {
        mediaKind: "video",
        savedPath: oldMp4Src,
        moveSource: false,
      });
      const p16bMp4Path = p16bStore.getExportedTargetPath(p16bItem.id, ".mp4")!;
      const p16bMarkerPath = join(dirname(p16bMp4Path), ".exported-invalidated");
      const indexJsonAfterCommit = JSON.parse(
        await readFile(join(p16bDir, "index.json"), "utf8"),
      ) as { exportedVariantTimestamps?: Record<string, number> };
      const committedPinTs = indexJsonAfterCommit.exportedVariantTimestamps?.[p16bItem.id] ?? 0;
      assert.ok(committedPinTs > frozenNow);
      // Simulate unreadable & unwritable old pin marker during next invalidation with FROZEN clock
      await rm(p16bMarkerPath, { recursive: true, force: true });
      await mkdir(join(p16bMarkerPath, "lock"), { recursive: true });
      await p16bStore.invalidateExportedVariant(p16bItem.id);
      // Lock clears, leaving the old pin:exported.mp4:<committedPinTs> and old exported.mp4 on disk
      await rm(p16bMarkerPath, { recursive: true, force: true });
      await writeFile(p16bMp4Path, Buffer.from("OLD-PINNED-UNREDACTED"));
      await writeFile(p16bMarkerPath, `pin:exported.mp4:${committedPinTs}`, "utf8");

      const p16bRestart = new CaptureLibraryStore({
        baseDir: p16bDir,
        now: () => frozenNow,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p16bRestart.init();
      assert.equal(p16bRestart.getItem(p16bItem.id)?.savedPath, null);
      assert.equal(await p16bRestart.resolveMediaFilePath(p16bItem.id, "exported"), null);
      assert.equal(await p16bRestart.getTrustedSavedPath(p16bItem.id), null);

      // 5) Round-10 P1-7: History Copy / getTrustedSavedPath MUST block stale external savedPath A
      // BOTH while .exported-invalidated is locked (EISDIR) AND after unlocking!
      const p17Dir = join(workDir, "r10-p1-7");
      const extOldA = join(workDir, "external-old-unredacted-A.mp4");
      await writeFile(extOldA, Buffer.from("EXTERNAL-OLD-UNREDACTED-A"));
      const p17Store = new CaptureLibraryStore({
        baseDir: p17Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p17Store.init();
      const p17Item = await p17Store.createVideoItem({
        mediaKind: "video",
        sourceVideoPath: rawSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      await p17Store.recordExportedVariant(p17Item.id, extOldA, {
        mediaKind: "video",
        savedPath: extOldA,
        moveSource: false,
      });
      // Save-As B succeeded, index update failed (ENOSPC), .exported-invalidated written
      const p17Internal = p17Store as unknown as { persistIndex: () => Promise<void> };
      const origP17Persist = p17Internal.persistIndex.bind(p17Store);
      p17Internal.persistIndex = async () => {
        throw new Error("ENOSPC");
      };
      try {
        await p17Store.invalidateExportedVariant(p17Item.id);
      } finally {
        p17Internal.persistIndex = origP17Persist;
      }
      const p17MarkerPath = join(
        dirname(p17Store.getExportedTargetPath(p17Item.id, ".mp4")!),
        ".exported-invalidated",
      );
      const savedInvalidatedContent = await readFile(p17MarkerPath, "utf8");
      // Make marker transiently unreadable at restart (EISDIR)
      await rm(p17MarkerPath, { recursive: true, force: true });
      await mkdir(p17MarkerPath, { recursive: true });
      const p17Restarted = new CaptureLibraryStore({
        baseDir: p17Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p17Restarted.init();
      // While locked: item.savedPath in index is still A, but getTrustedSavedPath + variant resolution MUST block A!
      assert.equal(p17Restarted.getItem(p17Item.id)?.savedPath, extOldA);
      assert.equal(await p17Restarted.getTrustedSavedPath(p17Item.id), null);
      assert.equal(
        await resolveVideoMediaVariantPath({
          variant: "exported",
          exportedLibraryPath: await p17Restarted.resolveMediaFilePath(p17Item.id, "exported"),
          savedPath: await p17Restarted.getTrustedSavedPath(p17Item.id),
          primaryPath: await p17Restarted.getPrimaryMediaFilePath(p17Item.id),
          rawVideoPath: await p17Restarted.resolveMediaFilePath(p17Item.id, "raw"),
        }),
        null,
        "While marker is locked, History Copy MUST NOT select stale external file A",
      );
      // Unlock marker back to invalidated:<ts> -> STILL MUST NOT select stale external file A!
      await rm(p17MarkerPath, { recursive: true, force: true });
      await writeFile(p17MarkerPath, savedInvalidatedContent, "utf8");
      assert.equal(await p17Restarted.getTrustedSavedPath(p17Item.id), null);
      assert.equal(
        await resolveVideoMediaVariantPath({
          variant: "exported",
          exportedLibraryPath: await p17Restarted.resolveMediaFilePath(p17Item.id, "exported"),
          savedPath: await p17Restarted.getTrustedSavedPath(p17Item.id),
          primaryPath: await p17Restarted.getPrimaryMediaFilePath(p17Item.id),
          rawVideoPath: await p17Restarted.resolveMediaFilePath(p17Item.id, "raw"),
        }),
        null,
        "After unlocking invalidated marker, History Copy MUST STILL NOT select stale external file A",
      );

      // 6) Round-10 P2-5: Legacy GIF index missing exportedVariants + unreadable marker MUST return
      // /exported URL immediately on first getItem() without rewriting index.json
      const p25Dir = join(workDir, "r10-p2-5");
      const p25Store = new CaptureLibraryStore({
        baseDir: p25Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p25Store.init();
      const p25Item = await p25Store.createVideoItem({
        mediaKind: "gif",
        sourceVideoPath: rawSrc,
        sourceExportedPath: newGifSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 15,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      // Strip exportedVariants & exportedVariantTimestamps to simulate legacy index.json
      const p25IndexPath = join(p25Dir, "index.json");
      const legacyIndexObj = JSON.parse(await readFile(p25IndexPath, "utf8")) as Record<
        string,
        unknown
      >;
      delete legacyIndexObj.exportedVariants;
      delete legacyIndexObj.exportedVariantTimestamps;
      const legacyIndexRaw = JSON.stringify(legacyIndexObj, null, 2);
      await writeFile(p25IndexPath, legacyIndexRaw, "utf8");
      const p25MarkerPath = join(
        dirname(p25Store.getExportedTargetPath(p25Item.id, ".gif")!),
        ".exported-invalidated",
      );
      await mkdir(p25MarkerPath, { recursive: true });
      try {
        const p25Restarted = new CaptureLibraryStore({
          baseDir: p25Dir,
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await p25Restarted.init();
        const firstRead = p25Restarted.getItem(p25Item.id);
        assert.equal(firstRead?.mediaKind, "gif");
        assert.ok(
          firstRead?.mediaUrl?.includes("/exported?"),
          `First getItem() on legacy GIF with unreadable marker MUST return /exported URL, got ${firstRead?.mediaUrl}`,
        );
        assert.equal(await p25Restarted.resolveMediaFilePath(p25Item.id, "exported"), null);
        assert.equal(
          await readFile(p25IndexPath, "utf8"),
          legacyIndexRaw,
          "init() must NOT rewrite index.json during transient unreadable marker lock",
        );
      } finally {
        await rm(p25MarkerPath, { recursive: true, force: true });
      }

      // 7) Round-10 P2-6: Stranded .exported.gif.<txId>.bak after rollback EBUSY self-heals on read & restart
      const p26Dir = join(workDir, "r10-p2-6");
      const p26Store = new CaptureLibraryStore({
        baseDir: p26Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p26Store.init();
      const p26Item = await p26Store.createVideoItem({
        mediaKind: "gif",
        sourceVideoPath: rawSrc,
        sourceExportedPath: newGifSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 15,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      const p26GifPath = p26Store.getExportedTargetPath(p26Item.id, ".gif")!;
      const p26BakPath = join(dirname(p26GifPath), ".exported.gif.tx-ebusy-1.bak");
      // Simulate rollback rename/copy EBUSY leaving only hidden .bak on disk
      await rename(p26GifPath, p26BakPath);
      assert.equal(existsSync(p26GifPath), false);
      const p26Restarted = new CaptureLibraryStore({
        baseDir: p26Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p26Restarted.init();
      assert.equal(
        p26Restarted.getItem(p26Item.id)?.mediaKind,
        "gif",
        "Restart with stranded .exported.gif.<tx>.bak MUST self-heal and NOT demote GIF to video",
      );
      assert.equal(existsSync(p26GifPath), true);
      assert.equal(existsSync(p26BakPath), false);
      assert.equal(await readFile(p26GifPath, "utf8"), "GIF89a-R10-NEW");
      assert.equal(await p26Restarted.getPrimaryMediaFilePath(p26Item.id), p26GifPath);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("closes Round-11 storage regressions: concurrent read lock (P1-1), tx-aware backup recovery (P1-2), pending marker backup fail-closed (P1-3), EBUSY arbitration preservation (P1-4), copy savedPath reset (P1-5), and strict video.json guard (P1-6)", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-r11-storage-"));
    try {
      const clock = new FakeClock();
      const rawSrc = join(workDir, "raw-src.mp4");
      const fileASrc = join(workDir, "a-unredacted.mp4");
      const fileBSrc = join(workDir, "b-redacted.mp4");
      const gifSrc = join(workDir, "new-redacted.gif");
      await writeFile(rawSrc, Buffer.from("RAW_UNREDACTED"));
      await writeFile(fileASrc, Buffer.from("A_UNREDACTED"));
      await writeFile(fileBSrc, Buffer.from("B_REDACTED"));
      await writeFile(gifSrc, Buffer.from("GIF89a_B_REDACTED"));

      // 1) Round-11 P1-1: Concurrent /exported read during recordExportedVariant swap MUST wait on
      // item lock and NEVER restore A's .bak over newly written B_REDACTED.
      const p11Dir = join(workDir, "p1-1");
      const p11Store = new CaptureLibraryStore({
        baseDir: p11Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p11Store.init();
      const p11Item = await p11Store.createVideoItem({
        sourceVideoPath: rawSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      await p11Store.recordExportedVariant(p11Item.id, fileASrc, {
        savedPath: join(workDir, "ext-a.mp4"),
        moveSource: false,
      });
      const p11Internal = p11Store as unknown as { persistIndex: () => Promise<void> };
      const origP11Persist = p11Internal.persistIndex.bind(p11Store);
      let releaseP11Persist!: () => void;
      const persistGate = new Promise<void>((resolve) => {
        releaseP11Persist = resolve;
      });
      let enteredPersist = false;
      let concurrentReadPromise: Promise<string | null> | null = null;
      p11Internal.persistIndex = async () => {
        enteredPersist = true;
        // Fire concurrent read WHILE recordExportedVariant holds lock & A's .bak is still on disk!
        concurrentReadPromise = p11Store.resolveMediaFilePath(p11Item.id, "exported");
        await persistGate;
        await origP11Persist();
      };
      const writeBPromise = p11Store.recordExportedVariant(p11Item.id, fileBSrc, {
        savedPath: join(workDir, "ext-b.mp4"),
        moveSource: false,
      });
      await waitForCondition(() => enteredPersist);
      let readSettledEarly = false;
      void concurrentReadPromise!.then(() => {
        readSettledEarly = true;
      });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(
        readSettledEarly,
        false,
        "Concurrent /exported read MUST wait behind item lock during recordExportedVariant",
      );
      releaseP11Persist();
      await writeBPromise;
      const readPath = await concurrentReadPromise!;
      assert.ok(readPath);
      assert.equal(
        await readFile(readPath, "utf8"),
        "B_REDACTED",
        "Concurrent read MUST NOT overwrite B_REDACTED with A's .bak",
      );

      // 2) Round-11 P1-2 (Direction A & Direction B): Backup recovery distinguishes committed vs uncommitted tx
      const p12aDir = join(workDir, "p1-2-dir-a");
      const p12aStore = new CaptureLibraryStore({
        baseDir: p12aDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p12aStore.init();
      const p12aItem = await p12aStore.createVideoItem({
        sourceVideoPath: rawSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      await p12aStore.recordExportedVariant(p12aItem.id, fileASrc, { moveSource: false });
      const bRec = await p12aStore.recordExportedVariant(p12aItem.id, fileBSrc, {
        moveSource: false,
      });
      assert.ok(bRec);
      const bIndexObj = JSON.parse(await readFile(join(p12aDir, "index.json"), "utf8")) as {
        exportedVariantTimestamps?: Record<string, number>;
      };
      const bCommitTs = bIndexObj.exportedVariantTimestamps?.[p12aItem.id] ?? 0;
      assert.ok(bCommitTs > 0);
      const p12aItemDir = dirname(bRec.exportedPath);
      // Simulate committed B whose A backup cleanup hit EBUSY, then B is removed externally
      const committedABak = join(p12aItemDir, `.exported.mp4.${bCommitTs}.tx-a.bak`);
      await writeFile(committedABak, Buffer.from("A_UNREDACTED"));
      await rm(bRec.exportedPath, { force: true });
      const p12aRestarted = new CaptureLibraryStore({
        baseDir: p12aDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p12aRestarted.init();
      assert.equal(
        existsSync(bRec.exportedPath),
        false,
        "Direction A: Committed stale A .bak MUST NEVER be restored when newer B was removed",
      );
      assert.equal(
        existsSync(committedABak),
        false,
        "Direction A: Committed stale A .bak MUST be cleaned up on restart",
      );
      assert.equal(await p12aRestarted.resolveMediaFilePath(p12aItem.id, "exported"), null);

      // Direction B: B failed persistIndex (ENOSPC) and rollback failed leaving B at livePath AND
      // uncommitted A .bak (txTs > committedTs) on disk -> restart MUST restore A over uncommitted B!
      const p12bDir = join(workDir, "p1-2-dir-b");
      const p12bStore = new CaptureLibraryStore({
        baseDir: p12bDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p12bStore.init();
      const p12bItem = await p12bStore.createVideoItem({
        sourceVideoPath: rawSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      const aRec = await p12bStore.recordExportedVariant(p12bItem.id, fileASrc, {
        moveSource: false,
      });
      assert.ok(aRec);
      const aIndexObj = JSON.parse(await readFile(join(p12bDir, "index.json"), "utf8")) as {
        exportedVariantTimestamps?: Record<string, number>;
      };
      const aCommitTs = aIndexObj.exportedVariantTimestamps?.[p12bItem.id] ?? 0;
      const p12bItemDir = dirname(aRec.exportedPath);
      const uncommittedABak = join(p12bItemDir, `.exported.mp4.${aCommitTs + 5}.tx-b-failed.bak`);
      await writeFile(uncommittedABak, Buffer.from("A_ORIGINAL_COMMITTED"));
      await writeFile(aRec.exportedPath, Buffer.from("B_UNCOMMITTED_GARBAGE"));
      const p12bRestarted = new CaptureLibraryStore({
        baseDir: p12bDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p12bRestarted.init();
      assert.equal(
        await readFile(aRec.exportedPath, "utf8"),
        "A_ORIGINAL_COMMITTED",
        "Direction B: Uncommitted tx .bak MUST restore A over uncommitted B instead of deleting A's sole backup",
      );
      assert.equal(existsSync(uncommittedABak), false);

      // 3) Round-11 P1-3: Unrecovered .exported-invalidated.<txTs>.<txId>.bak MUST fail closed on
      // restart while blocked AND restore .exported-invalidated once unlocked (never exposing A).
      const p13Dir = join(workDir, "p1-3");
      const p13Store = new CaptureLibraryStore({
        baseDir: p13Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p13Store.init();
      const p13Item = await p13Store.createVideoItem({
        sourceVideoPath: rawSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      const p13Exp = await p13Store.recordExportedVariant(p13Item.id, fileASrc, {
        savedPath: join(workDir, "p13-ext-a.mp4"),
        moveSource: false,
      });
      assert.ok(p13Exp);
      const p13ItemDir = dirname(p13Exp.exportedPath);
      const p13Idx = JSON.parse(await readFile(join(p13Dir, "index.json"), "utf8")) as {
        exportedVariantTimestamps?: Record<string, number>;
      };
      const p13CommittedTs = p13Idx.exportedVariantTimestamps?.[p13Item.id] ?? 1;
      const p13MarkerPath = join(p13ItemDir, ".exported-invalidated");
      const p13MarkerBak = join(
        p13ItemDir,
        `.exported-invalidated.${p13CommittedTs + 10}.tx-enospc.bak`,
      );
      // Simulate rollback where marker backup could not be restored and A_UNREDACTED sits at exported.mp4
      await writeFile(p13MarkerBak, `invalidated:${p13CommittedTs + 5}`, "utf8");
      // Block restore target with a non-empty directory so rename & copyFile both fail on restart
      await mkdir(join(p13MarkerPath, "lock-child"), { recursive: true });
      try {
        const p13Restarted = new CaptureLibraryStore({
          baseDir: p13Dir,
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await p13Restarted.init();
        assert.equal(
          await p13Restarted.resolveMediaFilePath(p13Item.id, "exported"),
          null,
          "While marker backup cannot be restored, exported.mp4 MUST fail closed (null)",
        );
        assert.equal(
          await p13Restarted.getTrustedSavedPath(p13Item.id),
          null,
          "While marker backup cannot be restored, getTrustedSavedPath MUST fail closed (null)",
        );
        // Remove blocker directory -> next read retries recovery, restores .exported-invalidated, stays null!
        await rm(p13MarkerPath, { recursive: true, force: true });
        assert.equal(
          await p13Restarted.resolveMediaFilePath(p13Item.id, "exported"),
          null,
          "After marker backup recovers, restored invalidation marker MUST continue blocking A_UNREDACTED",
        );
        assert.equal(existsSync(p13MarkerBak), false);
        assert.equal(existsSync(p13MarkerPath), true);
      } finally {
        await rm(p13MarkerPath, { recursive: true, force: true }).catch(() => undefined);
      }

      // 3b) Round-11 P1-3 (end-to-end ENOSPC during recordExportedVariant + in-process read BEFORE restart):
      // Reading getTrustedSavedPath() in the current process MUST NOT classify the uncommitted rollback
      // marker backup as committed or delete it before restart!
      const p13bDir = join(workDir, "p1-3-e2e");
      const p13bStore = new CaptureLibraryStore({
        baseDir: p13bDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p13bStore.init();
      const p13bItem = await p13bStore.createVideoItem({
        sourceVideoPath: rawSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      const p13bExp = await p13bStore.recordExportedVariant(p13bItem.id, fileASrc, {
        savedPath: join(workDir, "p13b-ext-a.mp4"),
        moveSource: false,
      });
      assert.ok(p13bExp);
      const p13bItemDir = dirname(p13bExp.exportedPath);
      const p13bMarkerPath = join(p13bItemDir, ".exported-invalidated");
      const p13bInternal = p13bStore as unknown as { persistIndex: () => Promise<void> };
      const origP13bPersist = p13bInternal.persistIndex.bind(p13bStore);
      // Step 1: invalidateExportedVariant succeeds on disk marker while index.json hits ENOSPC
      p13bInternal.persistIndex = async () => {
        throw new Error("ENOSPC");
      };
      try {
        await p13bStore.invalidateExportedVariant(p13bItem.id);
      } finally {
        p13bInternal.persistIndex = origP13bPersist;
      }
      // Step 2: recordExportedVariant moves marker to .exported-invalidated.<commitMs>.<txId>.bak,
      // then hits ENOSPC on persistIndex AND markerPath is blocked by a non-empty directory during rollback!
      p13bInternal.persistIndex = async () => {
        await mkdir(join(p13bMarkerPath, "block-rollback"), { recursive: true });
        throw new Error("ENOSPC");
      };
      try {
        await assert.rejects(
          p13bStore.recordExportedVariant(p13bItem.id, fileBSrc, { moveSource: false }),
          /ENOSPC/,
        );
      } finally {
        p13bInternal.persistIndex = origP13bPersist;
      }
      // Verify in-process read fails closed AND does NOT delete the uncommitted marker backup!
      assert.equal(await p13bStore.getTrustedSavedPath(p13bItem.id), null);
      const baksAfterInProcessRead = (await readdir(p13bItemDir)).filter((f) =>
        f.startsWith(".exported-invalidated."),
      );
      assert.equal(
        baksAfterInProcessRead.length,
        1,
        "In-process getTrustedSavedPath MUST NOT delete uncommitted rollback marker backup",
      );
      try {
        const p13bRestarted = new CaptureLibraryStore({
          baseDir: p13bDir,
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await p13bRestarted.init();
        assert.equal(await p13bRestarted.resolveMediaFilePath(p13bItem.id, "exported"), null);
        assert.equal(await p13bRestarted.getTrustedSavedPath(p13bItem.id), null);
        await rm(p13bMarkerPath, { recursive: true, force: true });
        assert.equal(await p13bRestarted.resolveMediaFilePath(p13bItem.id, "exported"), null);
        assert.equal(await p13bRestarted.getTrustedSavedPath(p13bItem.id), null);
        assert.equal(existsSync(p13bMarkerPath), true);
      } finally {
        await rm(p13bMarkerPath, { recursive: true, force: true }).catch(() => undefined);
      }

      // 4) Round-11 P1-4: Path A with exported.gif transiently unreadable (EACCES/EBUSY) on init()
      // MUST preserve winning exportedVariants + exportedVariantTimestamps and NEVER resurrect old MP4.
      const p14Dir = join(workDir, "p1-4");
      const p14Store = new CaptureLibraryStore({
        baseDir: p14Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p14Store.init();
      const p14Item = await p14Store.createVideoItem({
        sourceVideoPath: rawSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      const p14GifRec = await p14Store.recordExportedVariant(p14Item.id, gifSrc, {
        mediaKind: "gif",
        savedPath: null,
        moveSource: false,
      });
      assert.ok(p14GifRec);
      const p14ItemDir = dirname(p14GifRec.exportedPath);
      const p14Idx = JSON.parse(await readFile(join(p14Dir, "index.json"), "utf8")) as {
        exportedVariantTimestamps?: Record<string, number>;
      };
      const p14GifTs = p14Idx.exportedVariantTimestamps?.[p14Item.id] ?? 100;
      // Place stale unredacted exported.mp4 + older stuck preserve:exported.mp4 marker on disk
      await writeFile(join(p14ItemDir, "exported.mp4"), Buffer.from("A_UNREDACTED"));
      await writeFile(
        join(p14ItemDir, ".exported-invalidated"),
        `preserve:exported.mp4:${p14GifTs - 1}`,
        "utf8",
      );
      // Make new exported.gif transiently unreadable during init() (0o000 -> EACCES on R_OK)
      await chmod(p14GifRec.exportedPath, 0o000);
      try {
        const p14Restarted = new CaptureLibraryStore({
          baseDir: p14Dir,
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await p14Restarted.init();
        assert.equal(p14Restarted.getItem(p14Item.id)?.mediaKind, "gif");
        assert.equal(
          await p14Restarted.resolveMediaFilePath(p14Item.id, "exported"),
          null,
          "While winning exported.gif is unreadable, MUST fail closed (null) and never fall back to old MP4",
        );
        // Trigger an unrelated index persist (toggleStar) while locked to ensure winning arbitration isn't dropped
        await p14Restarted.toggleStar(p14Item.id);
        // Unlock exported.gif -> MUST resolve exported.gif, NEVER old exported.mp4!
        await chmod(p14GifRec.exportedPath, 0o644);
        assert.equal(
          await p14Restarted.resolveMediaFilePath(p14Item.id, "exported"),
          p14GifRec.exportedPath,
          "Once unlocked, winning exported.gif MUST resolve instead of resurrecting old exported.mp4",
        );
      } finally {
        await chmod(p14GifRec.exportedPath, 0o644).catch(() => undefined);
      }

      // 5) Round-11 P1-5: Save-As unredacted A -> Copy-export redacted B MUST clear stale external savedPath
      const p15Dir = join(workDir, "p1-5");
      const p15Store = new CaptureLibraryStore({
        baseDir: p15Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p15Store.init();
      const p15Item = await p15Store.createVideoItem({
        sourceVideoPath: rawSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      const extOldA = join(workDir, "p15-external-A.mp4");
      await writeFile(extOldA, Buffer.from("A_UNREDACTED"));
      await p15Store.recordExportedVariant(p15Item.id, fileASrc, {
        savedPath: extOldA,
        moveSource: false,
      });
      assert.equal(await p15Store.getTrustedSavedPath(p15Item.id), extOldA);
      // Re-export via copy mode (omitting savedPath / passing null)
      const p15CopyRec = await p15Store.recordExportedVariant(p15Item.id, fileBSrc, {
        savedPath: undefined,
        moveSource: false,
      });
      assert.ok(p15CopyRec);
      const p15Restarted = new CaptureLibraryStore({
        baseDir: p15Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p15Restarted.init();
      assert.equal(
        await p15Restarted.getTrustedSavedPath(p15Item.id),
        null,
        "Copy export MUST clear stale external savedPath from earlier generation",
      );
      assert.equal(await readFile(p15CopyRec.exportedPath, "utf8"), "B_REDACTED");
      // Removing internal B MUST NOT fall back to old external A
      await rm(p15CopyRec.exportedPath, { force: true });
      assert.equal(
        await resolveVideoMediaVariantPath({
          variant: "exported",
          exportedLibraryPath: await p15Restarted.resolveMediaFilePath(p15Item.id, "exported"),
          savedPath: await p15Restarted.getTrustedSavedPath(p15Item.id),
          primaryPath: await p15Restarted.getPrimaryMediaFilePath(p15Item.id),
          rawVideoPath: await p15Restarted.resolveMediaFilePath(p15Item.id, "raw"),
        }),
        null,
      );

      // 6) Round-11 P1-6: Unreadable video.json MUST fail closed in strict getVideoDocument() & exportVideo()
      const p16Dir = join(workDir, "p1-6");
      const p16Store = new CaptureLibraryStore({
        baseDir: p16Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p16Store.init();
      const p16Item = await p16Store.createVideoItem({
        sourceVideoPath: rawSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      const loadedDoc = await p16Store.getVideoDocument(p16Item.id);
      assert.ok(loadedDoc);
      const redactBlock: RedactEffectBlock = {
        id: "r11-redact",
        clipId: loadedDoc.document.clips[0]!.id,
        kind: "redact",
        sourceStartMs: 0,
        sourceEndMs: 2_000,
        enabled: true,
        origin: "manual",
        rect: { x: 0.1, y: 0.1, width: 0.4, height: 0.4 },
        mode: "blur",
        intensity: 12,
      };
      await p16Store.saveVideoDocument(p16Item.id, {
        ...loadedDoc.document,
        effects: [redactBlock],
      });
      const p16DocPath = join(dirname(p16Store.getVideoFilePath(p16Item.id)!), "video.json");
      const p16Manager = new RecordingManager({
        backend: new MockRecordingBackend(),
        libraryStore: p16Store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: createMockHost().host,
        now: () => clock.nowMs,
      });
      // Case A: video.json unreadable (0o000) with hasVideoEdits === true
      await chmod(p16DocPath, 0o000);
      try {
        assert.equal(
          await p16Manager.getVideoDocument(p16Item.id, { strict: true }),
          null,
          "Strict getVideoDocument MUST return null when video.json is unreadable",
        );
        const exportRes = await p16Manager.exportVideo({
          itemId: p16Item.id,
          preset: "mp4-original",
          mode: "copy",
        });
        assert.equal(
          exportRes.ok,
          false,
          "exportVideo MUST refuse exporting with empty fallback effects when video.json is unreadable",
        );
      } finally {
        await chmod(p16DocPath, 0o644);
      }
      // Case B: legacy index with hasVideoEdits === false AND video.json unreadable -> STILL null!
      const p16IdxPath = join(p16Dir, "index.json");
      const p16IdxJson = JSON.parse(await readFile(p16IdxPath, "utf8")) as {
        items: Array<{ id: string; hasVideoEdits?: boolean }>;
      };
      for (const entry of p16IdxJson.items) {
        if (entry.id === p16Item.id) {
          entry.hasVideoEdits = false;
        }
      }
      await writeFile(p16IdxPath, JSON.stringify(p16IdxJson, null, 2), "utf8");
      const p16LegacyStore = new CaptureLibraryStore({
        baseDir: p16Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p16LegacyStore.init();
      await chmod(p16DocPath, 0o000);
      try {
        assert.equal(
          await p16LegacyStore.getVideoDocument(p16Item.id, { strict: true }),
          null,
          "Strict getVideoDocument MUST return null on legacy index (hasVideoEdits=false) when video.json is unreadable",
        );
      } finally {
        await chmod(p16DocPath, 0o644);
      }
      p16Manager.dispose();
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("closes Round-11 lifecycle regressions: restart+stop cancel (P1-8), kill-failure failed states (P1-9), flushForQuit abort drain (P1-10), global recovery lockout + case-insensitive IDs (P1-11), and begin concurrency mutex (P2-4)", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-r11-lifecycle-"));
    try {
      const clock = new FakeClock();
      const regionTarget: RecordingTarget = {
        kind: "region",
        displayId: 1,
        localRect: { x: 10, y: 10, width: 320, height: 240 },
        scaleFactor: 1,
      };

      // 1) Round-11 P1-8: Pressing Stop hotkey during pre-first-frame restart() teardown MUST cancel
      // the pending restart, never spawn a 2nd capture, and transition to idle.
      const p18Store = new CaptureLibraryStore({
        baseDir: join(workDir, "p1-8-lib"),
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p18Store.init();
      let p18Spawns = 0;
      let releaseChild1Exit!: () => void;
      const p18Backend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        gracefulStopTimeoutMs: 500,
        startupTimeoutMs: 5_000,
        spawnProcess: (() => {
          p18Spawns += 1;
          const mock = createFakeFfmpegChild();
          if (p18Spawns === 1) {
            mock.child.kill = () => {
              // Hold child exit until stop hotkey has been pressed
              releaseChild1Exit = () => mock.emitClose(null, "SIGKILL");
              return true;
            };
            queueMicrotask(() => mock.emitSpawn());
          } else {
            queueMicrotask(() => {
              mock.emitSpawn();
              mock.emitProgress("frame=2\nout_time_us=66000\nprogress=continue\n");
            });
          }
          return mock.child;
        }) as unknown as typeof spawn,
      });
      const p18Manager = new RecordingManager({
        backend: p18Backend,
        libraryStore: p18Store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: createMockHost().host,
        now: () => clock.nowMs,
      });
      await p18Manager.startSelection();
      const p18Sid = p18Manager.getStateSnapshot().sessionId!;
      const p18Begin = p18Manager.begin({
        sessionId: p18Sid,
        target: regionTarget,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      await waitForCondition(() => p18Spawns === 1);
      // Advance past 600ms stop debounce
      clock.advance(1_000);
      const p18Restart = p18Manager.restart();
      await waitForCondition(() => typeof releaseChild1Exit === "function");
      const p18Stop = p18Manager.handleRecordHotkey();
      // Now let child 1 exit
      releaseChild1Exit();
      const [p18BeginRes, p18RestartRes, p18StopRes] = await Promise.all([
        p18Begin,
        p18Restart,
        p18Stop,
      ]);
      assert.equal(p18BeginRes.ok, false);
      assert.equal(p18RestartRes.ok, false, "Pending restart MUST be cancelled by stop hotkey");
      assert.equal(p18StopRes.ok, false);
      assert.equal(p18Spawns, 1, "Stop during restart teardown MUST NOT spawn a 2nd capture");
      assert.equal(p18Manager.getStateSnapshot().phase, "idle");
      p18Manager.dispose();

      // 2) Round-11 P1-9a: Pre-first-frame display topology change with unkillable child -> phase=failed + error toast
      const p19aStore = new CaptureLibraryStore({
        baseDir: join(workDir, "p1-9a-lib"),
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p19aStore.init();
      let p19aChild!: ReturnType<typeof createFakeFfmpegChild>;
      let p19aSpawns = 0;
      const p19aBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        gracefulStopTimeoutMs: 40,
        startupTimeoutMs: 5_000,
        spawnProcess: (() => {
          p19aSpawns += 1;
          const mock = createFakeFfmpegChild();
          p19aChild = mock;
          mock.child.kill = () => false;
          queueMicrotask(() => mock.emitSpawn());
          return mock.child;
        }) as unknown as typeof spawn,
      });
      const p19aHost = createMockHost();
      const p19aManager = new RecordingManager({
        backend: p19aBackend,
        libraryStore: p19aStore,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: p19aHost.host,
        now: () => clock.nowMs,
      });
      await p19aManager.startSelection();
      const p19aBegin = p19aManager.begin({
        sessionId: p19aManager.getStateSnapshot().sessionId!,
        target: regionTarget,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      await waitForCondition(() => p19aSpawns === 1);
      await p19aManager.handleDisplayTopologyChanged();
      await p19aBegin;
      assert.equal(
        p19aManager.getStateSnapshot().phase,
        "failed",
        "Pre-first-frame topology change kill failure MUST transition to failed (not idle)",
      );
      assert.ok(p19aHost.toasts.some((t) => t.tone === "error"));
      p19aChild.emitClose(null, "SIGKILL");
      p19aManager.dispose();

      // 3) Round-11 P1-9b: resume() startup timeout + kill fail -> phase=failed + error toast + lockout
      const p19bStore = new CaptureLibraryStore({
        baseDir: join(workDir, "p1-9b-lib"),
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p19bStore.init();
      let p19bSpawns = 0;
      let p19bChild2!: ReturnType<typeof createFakeFfmpegChild>;
      const p19bBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        gracefulStopTimeoutMs: 40,
        startupTimeoutMs: 50,
        spawnProcess: (() => {
          p19bSpawns += 1;
          const mock = createFakeFfmpegChild();
          if (p19bSpawns === 1) {
            queueMicrotask(() => {
              mock.emitSpawn();
              mock.emitProgress("frame=2\nout_time_us=66000\nprogress=continue\n");
            });
            mock.child.stdin?.on("data", (chunk: Buffer) => {
              if (chunk.toString("utf8").includes("q")) {
                queueMicrotask(() => mock.emitClose(0));
              }
            });
          } else {
            p19bChild2 = mock;
            mock.child.kill = () => false;
            queueMicrotask(() => mock.emitSpawn());
          }
          return mock.child;
        }) as unknown as typeof spawn,
      });
      const p19bHost = createMockHost();
      const p19bManager = new RecordingManager({
        backend: p19bBackend,
        libraryStore: p19bStore,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: p19bHost.host,
        now: () => clock.nowMs,
      });
      await p19bManager.startSelection();
      const p19bBegin = await p19bManager.begin({
        sessionId: p19bManager.getStateSnapshot().sessionId!,
        target: regionTarget,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      assert.equal(p19bBegin.ok, true);
      assert.equal((await p19bManager.pause("user")).ok, true);
      const p19bResume = await p19bManager.resume();
      assert.equal(p19bResume.ok, false);
      assert.equal(
        p19bManager.getStateSnapshot().phase,
        "failed",
        "resume() startup timeout + kill fail MUST enter failed (not remain paused)",
      );
      assert.ok(p19bHost.toasts.some((t) => t.tone === "error"));
      p19bChild2.emitClose(null, "SIGKILL");
      p19bManager.dispose();

      // 4) Round-11 P1-9c: retakeLastTarget() startup timeout + kill fail -> stays failed (not reset to idle)
      const p19cStore = new CaptureLibraryStore({
        baseDir: join(workDir, "p1-9c-lib"),
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p19cStore.init();
      const rawStub = join(workDir, "retake-raw.mp4");
      await writeFile(rawStub, Buffer.from("RAW"));
      const retakeItem = await p19cStore.createVideoItem({
        sourceVideoPath: rawStub,
        moveSource: false,
        width: 320,
        height: 240,
        durationMs: 1_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
        recordingTarget: regionTarget,
      });
      let p19cChild!: ReturnType<typeof createFakeFfmpegChild>;
      const p19cBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        gracefulStopTimeoutMs: 40,
        startupTimeoutMs: 50,
        spawnProcess: (() => {
          const mock = createFakeFfmpegChild();
          p19cChild = mock;
          mock.child.kill = () => false;
          queueMicrotask(() => mock.emitSpawn());
          return mock.child;
        }) as unknown as typeof spawn,
      });
      const p19cPrefs = new MemoryRecordingPreferencesStore();
      await p19cPrefs.update({ countdownSeconds: 0 });
      const p19cManager = new RecordingManager({
        backend: p19cBackend,
        libraryStore: p19cStore,
        preferencesStore: p19cPrefs,
        host: createMockHost().host,
        now: () => clock.nowMs,
      });
      const retakeRes = await p19cManager.retakeLastTarget(retakeItem.id);
      assert.equal(retakeRes.ok, false);
      assert.equal(
        p19cManager.getStateSnapshot().phase,
        "failed",
        "retakeLastTarget() startup timeout + kill fail MUST remain failed (not RESET to idle)",
      );
      p19cChild.emitClose(null, "SIGKILL");
      p19cManager.dispose();

      // 5) Round-11 P1-10: flushForQuit() during in-flight async discard() MUST wait for child exit
      const p110Store = new CaptureLibraryStore({
        baseDir: join(workDir, "p1-10-lib"),
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p110Store.init();
      let p110Child!: ReturnType<typeof createFakeFfmpegChild>;
      let sawQCommand = false;
      const p110Backend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        gracefulStopTimeoutMs: 500,
        startupTimeoutMs: 5_000,
        spawnProcess: (() => {
          const mock = createFakeFfmpegChild();
          p110Child = mock;
          queueMicrotask(() => {
            mock.emitSpawn();
            mock.emitProgress("frame=2\nout_time_us=66000\nprogress=continue\n");
          });
          mock.child.stdin?.on("data", (chunk: Buffer) => {
            if (chunk.toString("utf8").includes("q")) {
              sawQCommand = true;
              setTimeout(() => mock.emitClose(0), 60);
            }
          });
          return mock.child;
        }) as unknown as typeof spawn,
      });
      const p110Manager = new RecordingManager({
        backend: p110Backend,
        libraryStore: p110Store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: createMockHost().host,
        now: () => clock.nowMs,
      });
      await p110Manager.startSelection();
      assert.equal(
        (
          await p110Manager.begin({
            sessionId: p110Manager.getStateSnapshot().sessionId!,
            target: regionTarget,
            format: "mp4",
            fps: 30,
            countdownSeconds: 0,
            audio: {
              captureSystemAudio: false,
              captureMicrophone: false,
              microphoneDeviceId: null,
            },
          })
        ).ok,
        true,
      );
      const discardPromise = p110Manager.discard(true);
      await waitForCondition(() => sawQCommand);
      assert.equal(
        p110Manager.isBusy(),
        true,
        "isBusy() MUST remain true while discard() async abort is in progress",
      );
      await p110Manager.flushForQuit(3_000);
      await discardPromise;
      assert.equal(
        p110Child.child.exitCode,
        0,
        "flushForQuit() MUST NOT return while discard() child process is still alive",
      );

      // 5b) Round-11 P1-10 (hung 'q' escalation): if discard() child ignores 'q' while
      // gracefulStopTimeoutMs (5000ms) > flushForQuit timeoutMs (400ms), flushForQuit MUST
      // escalate to SIGKILL and wait for child termination before returning.
      const p110bStore = new CaptureLibraryStore({
        baseDir: join(workDir, "p1-10b-lib"),
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p110bStore.init();
      let p110bChild!: ReturnType<typeof createFakeFfmpegChild>;
      let p110bSawQ = false;
      let p110bSawKill = false;
      const p110bBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        gracefulStopTimeoutMs: 5_000,
        startupTimeoutMs: 5_000,
        spawnProcess: (() => {
          const mock = createFakeFfmpegChild();
          p110bChild = mock;
          mock.child.kill = (sig?: NodeJS.Signals | number) => {
            p110bSawKill = true;
            const resolvedSig: NodeJS.Signals = typeof sig === "string" ? sig : "SIGKILL";
            queueMicrotask(() => mock.emitClose(null, resolvedSig));
            return true;
          };
          queueMicrotask(() => {
            mock.emitSpawn();
            mock.emitProgress("frame=2\nout_time_us=66000\nprogress=continue\n");
          });
          mock.child.stdin?.on("data", (chunk: Buffer) => {
            if (chunk.toString("utf8").includes("q")) {
              p110bSawQ = true;
              // Deliberately ignore 'q' to simulate hung FFmpeg during app quit!
            }
          });
          return mock.child;
        }) as unknown as typeof spawn,
      });
      const p110bManager = new RecordingManager({
        backend: p110bBackend,
        libraryStore: p110bStore,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: createMockHost().host,
        now: () => clock.nowMs,
      });
      await p110bManager.startSelection();
      assert.equal(
        (
          await p110bManager.begin({
            sessionId: p110bManager.getStateSnapshot().sessionId!,
            target: regionTarget,
            format: "mp4",
            fps: 30,
            countdownSeconds: 0,
            audio: {
              captureSystemAudio: false,
              captureMicrophone: false,
              microphoneDeviceId: null,
            },
          })
        ).ok,
        true,
      );
      const p110bDiscard = p110bManager.discard(true);
      await waitForCondition(() => p110bSawQ);
      await p110bManager.flushForQuit(400);
      await p110bDiscard;
      assert.equal(p110bSawKill, true, "flushForQuit MUST escalate hung discard() to SIGKILL");
      assert.equal(
        p110bChild.child.signalCode,
        "SIGKILL",
        "Hung discard() child MUST be terminated via SIGKILL before flushForQuit returns",
      );

      // 6) Round-11 P1-11: Global recovery lockout when lingering process alive + case-insensitive active IDs
      const p111Store = new CaptureLibraryStore({
        baseDir: join(workDir, "p1-11-lib"),
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p111Store.init();
      // Create an unrelated recoverable staging directory
      const otherStaging = await p111Store.createStagingSession("Other-Recoverable-1");
      await writeFile(otherStaging.rawVideoPath, Buffer.alloc(128, 0x55));
      let p111Child!: ReturnType<typeof createFakeFfmpegChild>;
      let p111Spawns = 0;
      const p111Backend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        gracefulStopTimeoutMs: 40,
        startupTimeoutMs: 5_000,
        spawnProcess: (() => {
          p111Spawns += 1;
          const mock = createFakeFfmpegChild();
          p111Child = mock;
          mock.child.kill = () => false;
          queueMicrotask(() => {
            mock.emitSpawn();
            mock.emitProgress("frame=2\nout_time_us=66000\nprogress=continue\n");
          });
          return mock.child;
        }) as unknown as typeof spawn,
      });
      const p111Manager = new RecordingManager({
        backend: p111Backend,
        libraryStore: p111Store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: createMockHost().host,
        now: () => clock.nowMs,
      });
      // Active session case-variant protection even before any kill failure
      await p111Manager.startSelection();
      assert.equal(
        (
          await p111Manager.begin({
            sessionId: p111Manager.getStateSnapshot().sessionId!,
            target: regionTarget,
            format: "mp4",
            fps: 30,
            countdownSeconds: 0,
            audio: {
              captureSystemAudio: false,
              captureMicrophone: false,
              microphoneDeviceId: null,
            },
          })
        ).ok,
        true,
      );
      await waitForCondition(() => p111Spawns === 1);
      const activeStagingDirs = (await readdir(join(workDir, "p1-11-lib", ".staging"))).filter(
        (d) => d !== "Other-Recoverable-1",
      );
      const activeId = activeStagingDirs[0]!;
      const flippedCaseId =
        activeId === activeId.toUpperCase() ? activeId.toLowerCase() : activeId.toUpperCase();
      assert.equal(
        (await p111Manager.discardRecoverableRecording(flippedCaseId)).ok,
        false,
        "Case-variant active staging ID MUST be blocked from discardRecoverableRecording",
      );
      assert.equal(
        (await p111Manager.recoverRecording(flippedCaseId)).ok,
        false,
        "Case-variant active staging ID MUST be blocked from recoverRecording",
      );
      // Now trigger kill failure -> lingering process MUST globally lock ALL recovery endpoints (even Other-Recoverable-1)
      const p111Discard = await p111Manager.discard(true);
      assert.equal(p111Discard.ok, false);
      assert.deepEqual(
        await p111Manager.listRecoverableRecordings(),
        [],
        "Global lockout: listRecoverableRecordings MUST return [] while lingering process is alive",
      );
      assert.equal(
        (await p111Manager.recoverRecording("Other-Recoverable-1")).ok,
        false,
        "Global lockout: recoverRecording MUST block other staging dirs while lingering process is alive",
      );
      assert.equal(
        (await p111Manager.discardRecoverableRecording("Other-Recoverable-1")).ok,
        false,
        "Global lockout: discardRecoverableRecording MUST block other staging dirs while lingering process is alive",
      );
      p111Child.emitClose(null, "SIGKILL");
      assert.ok(
        (await p111Manager.listRecoverableRecordings()).some((r) => r.id === "Other-Recoverable-1"),
        "Recovery endpoints unlock once lingering process exits",
      );
      p111Manager.dispose();

      // 7) Round-11 P2-4: Concurrent begin() calls with different rects MUST serialize via beginInFlight
      // set synchronously BEFORE awaiting ensureNoLingeringProcesses()
      const p24Store = new CaptureLibraryStore({
        baseDir: join(workDir, "p2-4-lib"),
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p24Store.init();
      const capturedTargets: RecordingTarget[] = [];
      let holdReap = false;
      let releaseReap!: () => void;
      const p24Backend: RecordingBackend = Object.assign(new MockRecordingBackend(), {
        reapLingeringProcesses: async () => {
          if (!holdReap) {
            return true;
          }
          return new Promise<boolean>((resolve) => {
            releaseReap = () => resolve(true);
          });
        },
      });
      const origStart = p24Backend.startRecording.bind(p24Backend);
      p24Backend.startRecording = async (config, options) => {
        capturedTargets.push(config.target);
        return origStart(config, options);
      };
      const p24Manager = new RecordingManager({
        backend: p24Backend,
        libraryStore: p24Store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: createMockHost().host,
        now: () => clock.nowMs,
      });
      await p24Manager.startSelection();
      holdReap = true;
      const p24Sid = p24Manager.getStateSnapshot().sessionId!;
      const rect1Target: RecordingTarget = {
        kind: "region",
        displayId: 1,
        localRect: { x: 10, y: 10, width: 200, height: 150 },
        scaleFactor: 2,
      };
      const rect2Target: RecordingTarget = {
        kind: "region",
        displayId: 1,
        localRect: { x: 300, y: 200, width: 400, height: 300 },
        scaleFactor: 2,
      };
      const begin1 = p24Manager.begin({
        sessionId: p24Sid,
        target: rect1Target,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      const begin2 = p24Manager.begin({
        sessionId: p24Sid,
        target: rect2Target,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      const res2 = await begin2;
      assert.equal(res2.ok, false, "Second concurrent begin() MUST be rejected synchronously");
      await waitForCondition(() => typeof releaseReap === "function");
      releaseReap();
      const res1 = await begin1;
      assert.equal(res1.ok, true, "First begin() MUST succeed with rect 1");
      assert.equal(capturedTargets.length, 1);
      assert.deepEqual(
        capturedTargets[0],
        rect1Target,
        "Captured target MUST be rect 1 (never overwritten by concurrent begin #2)",
      );
      p24Manager.dispose();
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("closes Round-12 storage & redaction regressions: self-target Save-As backup order (P1-1), uncommitted pin & unknown-index backup recovery (P1-2), unreadable itemDir fail-closed (P1-3), post-commit latestExportedPaths (P1-4), strict digest-checked copyVideoItem (P1-5), and explicit-doc/schema strict guards (P1-6)", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-r12-storage-"));
    try {
      const clock = new FakeClock();
      const store = new CaptureLibraryStore({
        baseDir: join(workDir, "lib"),
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await store.init();

      const rawSrc = join(workDir, "src.mp4");
      const posterSrc = join(workDir, "poster.jpg");
      await writeFile(rawSrc, Buffer.from("RAW-UNREDACTED"));
      await writeFile(posterSrc, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

      // 1) Round-12 P1-1: Direct Save-As into items/<id>/exported.mp4 when an uncommitted old A .bak
      // is sitting on disk MUST recover/clean A BEFORE writing NEW_REDACTED (never overwrite B with A).
      const p11Item = await store.createVideoItem({
        mediaKind: "video",
        sourceVideoPath: rawSrc,
        sourcePosterPath: posterSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      const p11ExpA = join(workDir, "p11-a.mp4");
      await writeFile(p11ExpA, Buffer.from("A_UNREDACTED"));
      await store.recordExportedVariant(p11Item.id, p11ExpA, { moveSource: false });
      const p11TargetPath = store.getExportedTargetPath(p11Item.id, ".mp4")!;
      const p11ItemDir = dirname(p11TargetPath);
      const p11Index = JSON.parse(await readFile(join(workDir, "lib", "index.json"), "utf8")) as {
        exportedVariantTimestamps: Record<string, number>;
      };
      const p11CommittedTs = p11Index.exportedVariantTimestamps[p11Item.id]!;
      // Plant uncommitted A backup (txTs > committedTs) as if previous failed tx rollback hit EBUSY
      await writeFile(
        join(p11ItemDir, `.exported.mp4.${p11CommittedTs + 50}.tx-failed.bak`),
        Buffer.from("A_UNREDACTED"),
      );
      const p11Backend = new MockRecordingBackend();
      p11Backend.startTranscode = (config, reqJobId) => {
        const jobId = reqJobId ?? "p11-job";
        const done = (async () => {
          await writeFile(config.outputPath, Buffer.from("NEW_REDACTED"));
          return {
            type: "done" as const,
            outputPath: config.outputPath,
            durationMs: 2_000,
            width: 640,
            height: 360,
            sizeBytes: 12,
            format: "mp4-original" as const,
          };
        })();
        return { jobId, onEvent: () => () => undefined, cancel: () => undefined, done };
      };
      const p11HostCtx = createMockHost();
      p11HostCtx.host.showSaveVideoDialog = async () => p11TargetPath;
      const p11Manager = new RecordingManager({
        backend: p11Backend,
        libraryStore: store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: p11HostCtx.host,
        now: () => clock.nowMs,
      });
      const p11Res = await p11Manager.exportVideo({
        itemId: p11Item.id,
        preset: "mp4-original",
        mode: "save",
      });
      assert.equal(p11Res.ok, true);
      assert.equal(
        await readFile(p11TargetPath, "utf8"),
        "NEW_REDACTED",
        "P1-1: Direct Save-As to library target MUST NOT be overwritten by older uncommitted A .bak",
      );
      p11Manager.dispose();

      // 2a) Round-12 P1-2 (uncommitted pin promotion): persistIndex failed leaving uncommitted
      // `pin:exported.mp4:<txTs>` AND uncommitted A `.bak` on disk. Restart MUST NOT promote txTs
      // into exportedVariantTimestamps; once unlocked, A `.bak` restores A over uncommitted B.
      const p12aStore = new CaptureLibraryStore({
        baseDir: join(workDir, "p12a-lib"),
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p12aStore.init();
      const p12aItem = await p12aStore.createVideoItem({
        mediaKind: "video",
        sourceVideoPath: rawSrc,
        sourcePosterPath: posterSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      const p12aSrcA = join(workDir, "p12a-a.mp4");
      await writeFile(p12aSrcA, Buffer.from("COMMITTED_A"));
      await p12aStore.recordExportedVariant(p12aItem.id, p12aSrcA, { moveSource: false });
      const p12aTarget = p12aStore.getExportedTargetPath(p12aItem.id, ".mp4")!;
      const p12aDir = dirname(p12aTarget);
      const p12aIdx = JSON.parse(
        await readFile(join(workDir, "p12a-lib", "index.json"), "utf8"),
      ) as { exportedVariantTimestamps: Record<string, number> };
      const p12aCommittedTs = p12aIdx.exportedVariantTimestamps[p12aItem.id]!;
      const p12aUncommittedTs = p12aCommittedTs + 100;
      await writeFile(p12aTarget, Buffer.from("UNCOMMITTED_B"));
      await writeFile(
        join(p12aDir, `.exported.mp4.${p12aUncommittedTs}.tx-u.bak`),
        Buffer.from("COMMITTED_A"),
      );
      await writeFile(
        join(p12aDir, ".exported-invalidated"),
        `pin:exported.mp4:${p12aUncommittedTs}`,
        "utf8",
      );
      // Lock the backup file & target briefly during restart init so rollback stays pending
      await chmod(p12aDir, 0o555);
      const p12aReloaded = new CaptureLibraryStore({
        baseDir: join(workDir, "p12a-lib"),
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      try {
        await p12aReloaded.init();
        assert.equal(
          await p12aReloaded.resolveMediaFilePath(p12aItem.id, "exported"),
          null,
          "P1-2a: Uncommitted pin + pending backup MUST fail closed while dir is read-only",
        );
      } finally {
        await chmod(p12aDir, 0o755);
      }
      // Once unlocked, committedTs MUST still be p12aCommittedTs (not promoted to p12aUncommittedTs),
      // so the next read restores COMMITTED_A over UNCOMMITTED_B and removes the uncommitted pin.
      const p12aResolved = await p12aReloaded.resolveMediaFilePath(p12aItem.id, "exported");
      assert.equal(p12aResolved, p12aTarget);
      assert.equal(
        await readFile(p12aTarget, "utf8"),
        "COMMITTED_A",
        "P1-2a: Next read after unlock MUST restore COMMITTED_A instead of deleting A's sole backup",
      );

      // 2b) Round-12 P1-2 (indexKnown: false): committed B's leftover A .bak + B moved away +
      // corrupt index.json MUST NOT resurrect A_UNREDACTED during rebuildItemsFromDisk.
      const p12bDir = join(workDir, "p12b-lib");
      const p12bStore = new CaptureLibraryStore({
        baseDir: p12bDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p12bStore.init();
      const p12bItem = await p12bStore.createVideoItem({
        mediaKind: "video",
        sourceVideoPath: rawSrc,
        sourcePosterPath: posterSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      const p12bExpPath = p12bStore.getExportedTargetPath(p12bItem.id, ".mp4")!;
      const p12bItemDir = dirname(p12bExpPath);
      await writeFile(
        join(p12bItemDir, ".exported.mp4.999999.tx-old-a.bak"),
        Buffer.from("A_UNREDACTED"),
      );
      await writeFile(join(p12bDir, "index.json"), "{corrupt-json", "utf8");
      const p12bRebuilt = new CaptureLibraryStore({
        baseDir: p12bDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p12bRebuilt.init();
      assert.equal(
        await p12bRebuilt.resolveMediaFilePath(p12bItem.id, "exported"),
        null,
        "P1-2b: Disk rebuild (indexKnown=false) MUST NEVER resurrect unknown-commit A .bak",
      );
      assert.equal(existsSync(p12bExpPath), false);

      // 3) Round-12 P1-3: Unreadable itemDir (EACCES on readdir) MUST fail closed on /exported,
      // getTrustedSavedPath, getPrimaryMediaFilePath, and recordExportedVariant, then recover on unlock.
      const p13Dir = join(workDir, "p13-lib");
      const p13Store = new CaptureLibraryStore({
        baseDir: p13Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p13Store.init();
      const p13Item = await p13Store.createVideoItem({
        mediaKind: "video",
        sourceVideoPath: rawSrc,
        sourcePosterPath: posterSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      const p13ExtA = join(workDir, "p13-a.mp4");
      await writeFile(p13ExtA, Buffer.from("A_UNREDACTED"));
      await p13Store.recordExportedVariant(p13Item.id, p13ExtA, {
        savedPath: p13ExtA,
        moveSource: false,
      });
      const p13ItemDir = dirname(p13Store.getExportedTargetPath(p13Item.id, ".mp4")!);
      const p13Idx = JSON.parse(await readFile(join(p13Dir, "index.json"), "utf8")) as {
        exportedVariantTimestamps: Record<string, number>;
      };
      const p13Ts = p13Idx.exportedVariantTimestamps[p13Item.id]!;
      await writeFile(
        join(p13ItemDir, `.exported-invalidated.${p13Ts + 20}.tx-inv.bak`),
        `invalidated:${p13Ts + 10}`,
        "utf8",
      );
      await chmod(p13ItemDir, 0o000);
      const p13Reloaded = new CaptureLibraryStore({
        baseDir: p13Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      try {
        await p13Reloaded.init();
        assert.equal(
          await p13Reloaded.resolveMediaFilePath(p13Item.id, "exported"),
          null,
          "P1-3: Unreadable itemDir MUST fail closed on /exported",
        );
        assert.equal(
          await p13Reloaded.getTrustedSavedPath(p13Item.id),
          null,
          "P1-3: Unreadable itemDir MUST fail closed on getTrustedSavedPath",
        );
        assert.equal(
          await p13Reloaded.getPrimaryMediaFilePath(p13Item.id),
          null,
          "P1-3: Unreadable itemDir MUST fail closed on getPrimaryMediaFilePath",
        );
      } finally {
        await chmod(p13ItemDir, 0o755);
      }
      // Once directory is readable again, backup marker restores and keeps A blocked
      assert.equal(await p13Reloaded.resolveMediaFilePath(p13Item.id, "exported"), null);
      assert.equal(await p13Reloaded.getTrustedSavedPath(p13Item.id), null);

      // 4) Round-12 P1-4: Copy export B commits to library, gets superseded by C before clipboard
      // finishes, and C fails transcoding -> latestExportedPaths MUST point to B (never stale external A).
      const p14Store = new CaptureLibraryStore({
        baseDir: join(workDir, "p14-lib"),
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p14Store.init();
      const p14Item = await p14Store.createVideoItem({
        mediaKind: "video",
        sourceVideoPath: rawSrc,
        sourcePosterPath: posterSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      const p14ExtA = join(workDir, "p14-ext-a.mp4");
      let p14TranscodeCount = 0;
      let releaseClipboardB: (() => void) | null = null;
      const p14Backend = new MockRecordingBackend();
      p14Backend.startTranscode = (config, reqJobId) => {
        p14TranscodeCount += 1;
        const idx = p14TranscodeCount;
        const jobId = reqJobId ?? `p14-job-${idx}`;
        const done = (async () => {
          if (idx === 3) {
            throw new Error("C transcode failed");
          }
          await writeFile(config.outputPath, Buffer.from(idx === 1 ? "EXTERNAL_A" : "REDACTED_B"));
          return {
            type: "done" as const,
            outputPath: config.outputPath,
            durationMs: 2_000,
            width: 640,
            height: 360,
            sizeBytes: 10,
            format: "mp4-original" as const,
          };
        })();
        return { jobId, onEvent: () => () => undefined, cancel: () => undefined, done };
      };
      p14Backend.copyFileToClipboard = async () => {
        await new Promise<void>((resolve) => {
          releaseClipboardB = resolve;
        });
        return { ok: true };
      };
      const p14Host = createMockHost();
      p14Host.host.showSaveVideoDialog = async () => p14ExtA;
      const p14Manager = new RecordingManager({
        backend: p14Backend,
        libraryStore: p14Store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: p14Host.host,
        now: () => clock.nowMs,
      });
      const p14SaveA = await p14Manager.exportVideo({
        itemId: p14Item.id,
        preset: "mp4-original",
        mode: "save",
      });
      assert.equal(p14SaveA.ok, true);
      assert.equal(p14Manager.getLatestExportedPath(p14Item.id), p14ExtA);

      const p14CopyBP = p14Manager.exportVideo({
        itemId: p14Item.id,
        preset: "mp4-original",
        mode: "copy",
      });
      await waitForCondition(() => typeof releaseClipboardB === "function");
      // Start C (synchronously supersedes B while B is waiting on clipboard inside itemLock)
      // and let C fail transcoding after B releases itemLock.
      const p14FailCP = p14Manager.exportVideo({
        itemId: p14Item.id,
        preset: "mp4-original",
        mode: "copy",
      });
      (releaseClipboardB as (() => void) | null)?.();
      const [p14FailC, p14CopyB] = await Promise.all([p14FailCP, p14CopyBP]);
      assert.equal(p14FailC.ok, false);
      assert.equal(p14CopyB.cancelled, true);
      const p14LibExport = p14Store.getExportedTargetPath(p14Item.id, ".mp4")!;
      assert.equal(
        p14Manager.getLatestExportedPath(p14Item.id),
        p14LibExport,
        "P1-4: latestExportedPaths MUST point to committed library B instead of stale external A",
      );
      const p14Resolved = await resolveVideoMediaVariantPath({
        variant: "exported",
        latestExportedPath: p14Manager.getLatestExportedPath(p14Item.id),
        exportedLibraryPath: await p14Store.resolveMediaFilePath(p14Item.id, "exported"),
        savedPath: await p14Store.getTrustedSavedPath(p14Item.id),
        primaryPath: await p14Store.getPrimaryMediaFilePath(p14Item.id),
        rawVideoPath: await p14Store.resolveMediaFilePath(p14Item.id, "raw"),
      });
      assert.equal(p14Resolved, p14LibExport);
      assert.equal(await readFile(p14Resolved!, "utf8"), "REDACTED_B");
      p14Manager.dispose();

      // 5) Round-12 P1-5 & P1-6: History/Preview copyVideoItem MUST read video.json strictly first
      // and compare document digests; explicit empty doc or malformed redact block MUST fail closed.
      const p15Store = new CaptureLibraryStore({
        baseDir: join(workDir, "p15-lib"),
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p15Store.init();
      const p15Item = await p15Store.createVideoItem({
        mediaKind: "video",
        sourceVideoPath: rawSrc,
        sourcePosterPath: posterSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      const copiedPaths: string[] = [];
      let p15Transcodes = 0;
      let p15FrameExtracts = 0;
      const p15Backend = new MockRecordingBackend();
      p15Backend.startTranscode = (config, reqJobId) => {
        p15Transcodes += 1;
        const jobId = reqJobId ?? `p15-tx-${p15Transcodes}`;
        const done = (async () => {
          await writeFile(
            config.outputPath,
            Buffer.from(p15Transcodes === 1 ? "A_UNREDACTED" : "B_REDACTED"),
          );
          return {
            type: "done" as const,
            outputPath: config.outputPath,
            durationMs: 2_000,
            width: 640,
            height: 360,
            sizeBytes: 12,
            format: "mp4-original" as const,
          };
        })();
        return { jobId, onEvent: () => () => undefined, cancel: () => undefined, done };
      };
      p15Backend.copyFileToClipboard = async (filePath) => {
        copiedPaths.push(filePath);
        return { ok: true };
      };
      p15Backend.extractFrame = async (_videoPath, _timeMs, outputPngPath) => {
        p15FrameExtracts += 1;
        return { ok: true, outputPath: outputPngPath, width: 640, height: 360 };
      };
      const p15Manager = new RecordingManager({
        backend: p15Backend,
        libraryStore: p15Store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: createMockHost().host,
        now: () => clock.nowMs,
      });

      // Step 5a: Export unredacted A first
      const p15ExportA = await p15Manager.exportVideo({
        itemId: p15Item.id,
        preset: "mp4-original",
        mode: "library",
      });
      assert.equal(p15ExportA.ok, true);
      const baseDoc = (await p15Store.getVideoDocument(p15Item.id, { strict: true }))!.document;
      const redactBlock: RedactEffectBlock = {
        id: "r12-redact-1",
        kind: "redact",
        clipId: baseDoc.clips[0]!.id,
        sourceStartMs: 0,
        sourceEndMs: 2_000,
        enabled: true,
        origin: "manual",
        rect: { x: 0.1, y: 0.1, width: 0.3, height: 0.3 },
        mode: "blur",
        intensity: 16,
      };
      await p15Store.saveVideoDocument(p15Item.id, { ...baseDoc, effects: [redactBlock] });
      const p15DocPath = join(dirname(p15Store.getVideoFilePath(p15Item.id)!), "video.json");

      // Step 5b: Make video.json unreadable -> copyVideoItem, exportVideo(explicit empty doc),
      // and extractVideoFrame(explicit empty doc) MUST ALL fail closed without leaking A or overwriting video.json!
      await chmod(p15DocPath, 0o000);
      try {
        const copyWhileLocked = await p15Manager.copyVideoItem(p15Item.id);
        assert.equal(
          copyWhileLocked.ok,
          false,
          "P1-5: copyVideoItem MUST fail closed when video.json is unreadable even if old exported A exists",
        );
        assert.equal(copiedPaths.length, 0);
        assert.equal(p15Transcodes, 1);

        const explicitExportWhileLocked = await p15Manager.exportVideo({
          itemId: p15Item.id,
          preset: "mp4-original",
          mode: "copy",
          document: baseDoc,
        });
        assert.equal(
          explicitExportWhileLocked.ok,
          false,
          "P1-6: exportVideo with explicit fallback document MUST fail closed when on-disk video.json is unreadable",
        );
        assert.equal(p15Transcodes, 1);

        const explicitExtractWhileLocked = await p15Manager.extractVideoFrame(p15Item.id, 500, {
          action: "copy",
          document: baseDoc,
        });
        assert.equal(
          explicitExtractWhileLocked.ok,
          false,
          "P1-6: extractVideoFrame with explicit fallback document MUST fail closed when on-disk video.json is unreadable",
        );
        assert.equal(p15FrameExtracts, 0);
      } finally {
        await chmod(p15DocPath, 0o644);
      }

      // Step 5c: Once video.json is readable, copyVideoItem sees digest mismatch vs A -> re-exports B_REDACTED!
      const copyAfterUnlock = await p15Manager.copyVideoItem(p15Item.id);
      assert.equal(copyAfterUnlock.ok, true);
      assert.equal(
        p15Transcodes,
        2,
        "P1-5: Stale exported A MUST trigger re-export for redacted doc B",
      );
      assert.equal(await readFile(copiedPaths.at(-1)!, "utf8"), "B_REDACTED");
      // Second copyVideoItem with unchanged doc reuses B_REDACTED (0 extra transcodes)
      const copyReuse = await p15Manager.copyVideoItem(p15Item.id);
      assert.equal(copyReuse.ok, true);
      assert.equal(p15Transcodes, 2);

      // Step 5d: Malformed redact block missing clipId MUST fail isValidVideoProjectDocument & strict read
      const malformedDoc = {
        ...baseDoc,
        effects: [
          {
            id: "bad-redact",
            kind: "redact",
            sourceStartMs: 0,
            sourceEndMs: 2_000,
            enabled: true,
            origin: "manual",
            rect: { x: 0.1, y: 0.1, width: 0.3, height: 0.3 },
            mode: "blur",
            intensity: 16,
          },
        ],
      };
      assert.equal(
        isValidVideoProjectDocument(malformedDoc),
        false,
        "P1-6: Redact block missing clipId MUST be rejected by isValidVideoProjectDocument",
      );
      await writeFile(p15DocPath, JSON.stringify(malformedDoc), "utf8");
      assert.equal(
        await p15Store.getVideoDocument(p15Item.id, { strict: true }),
        null,
        "P1-6: Strict getVideoDocument MUST return null for malformed redact block",
      );
      const badExport = await p15Manager.exportVideo({
        itemId: p15Item.id,
        preset: "mp4-original",
        mode: "copy",
      });
      assert.equal(badExport.ok, false);
      p15Manager.dispose();
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("closes Round-12 lifecycle regressions: verified quit reaping (P1-8), quarantined & concurrent recovery discard locks (P1-9), session/expiry-bound discard confirm (P1-10), duplicate kill-failure dedup (P2-2), retake vs restart race (P2-5), abort EBUSY FSM transition (P2-6), and launch-fail HUD hide (P2-8)", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-r12-lifecycle-"));
    try {
      const clock = new FakeClock();
      const regionTarget: RecordingTarget = {
        kind: "region",
        displayId: 1,
        localRect: { x: 100, y: 100, width: 640, height: 360 },
        scaleFactor: 2,
      };

      // 1) Round-12 P1-8a (un-killable child): flushForQuit MUST report remainingProcesses=true
      // and keep isBusy()=true instead of silently letting app.exit(0) abandon the child.
      const qStore = new CaptureLibraryStore({
        baseDir: join(workDir, "p18a-lib"),
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await qStore.init();
      const immortalHandle: RecordingSessionHandle = {
        sessionId: "immortal",
        sendCommand: async () => undefined,
        onEvent: (listener) => {
          queueMicrotask(() => {
            listener({
              type: "started",
              sessionId: "immortal",
              width: 640,
              height: 360,
              fps: 30,
              codec: "h264",
              hasSystemAudio: false,
              hasMicAudio: false,
            });
          });
          return () => undefined;
        },
        waitForExit: () => new Promise(() => undefined),
        kill: () => undefined,
      };
      let qBlockReap = false;
      const qBackend: RecordingBackend = Object.assign(new MockRecordingBackend(), {
        startRecording: async () => immortalHandle,
        reapLingeringProcesses: async () => !qBlockReap,
      });
      const qManager = new RecordingManager({
        backend: qBackend,
        libraryStore: qStore,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: createMockHost().host,
        now: () => clock.nowMs,
      });
      await qManager.startSelection();
      const qBegin = await qManager.begin({
        sessionId: qManager.getStateSnapshot().sessionId ?? undefined,
        target: regionTarget,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      assert.equal(qBegin.ok, true);
      qBlockReap = true;
      const qFlush = await qManager.flushForQuit(400);
      assert.equal(qFlush.ok, false);
      assert.equal(qFlush.remainingProcesses, true);
      assert.equal(
        qManager.isBusy(),
        true,
        "P1-8a: isBusy() MUST stay true when flushForQuit could not terminate recording child",
      );
      qManager.dispose();

      // 2) Round-12 P1-8b (macOS SIGTERM ignored -> immediate SIGKILL escalation within quit budget)
      if (process.platform === "darwin") {
        const fakeHelperPath = join(workDir, "fake-snap-helper");
        await writeFile(fakeHelperPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        const signalsReceived: Array<NodeJS.Signals | number | undefined> = [];
        const macBackend = new MacOsSckRecordingBackend({
          helperPath: fakeHelperPath,
          forceKillDelayMs: 5_000,
          spawnProcess: (() => {
            const child = new EventEmitter() as ChildProcess & {
              stdin: PassThrough;
              stdout: PassThrough;
              stderr: PassThrough;
              exitCode: number | null;
              signalCode: NodeJS.Signals | null;
              killed: boolean;
              kill: (sig?: NodeJS.Signals | number) => boolean;
            };
            child.stdin = new PassThrough();
            child.stdout = new PassThrough();
            child.stderr = new PassThrough();
            child.exitCode = null;
            child.signalCode = null;
            child.killed = false;
            child.kill = (sig?: NodeJS.Signals | number) => {
              signalsReceived.push(sig);
              child.killed = true;
              if (sig === "SIGKILL") {
                child.signalCode = "SIGKILL";
                queueMicrotask(() => {
                  child.emit("exit", null, "SIGKILL");
                  child.emit("close", null, "SIGKILL");
                });
              }
              return true;
            };
            queueMicrotask(() => {
              child.stdout.write(
                `${JSON.stringify({
                  type: "started",
                  sessionId: "mac-s1",
                  width: 640,
                  height: 360,
                  fps: 30,
                  codec: "h264",
                  hasSystemAudio: false,
                  hasMicAudio: false,
                })}\n`,
              );
            });
            return child;
          }) as unknown as typeof spawn,
        });
        const macStore = new CaptureLibraryStore({
          baseDir: join(workDir, "mac-quit-lib"),
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await macStore.init();
        const macManager = new RecordingManager({
          backend: macBackend,
          libraryStore: macStore,
          preferencesStore: new MemoryRecordingPreferencesStore(),
          host: createMockHost().host,
          now: () => clock.nowMs,
        });
        await macManager.startSelection();
        const macBegin = await macManager.begin({
          sessionId: macManager.getStateSnapshot().sessionId ?? undefined,
          target: regionTarget,
          format: "mp4",
          fps: 30,
          countdownSeconds: 0,
          audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
        });
        assert.equal(macBegin.ok, true);
        const tStart = Date.now();
        const macFlush = await macManager.flushForQuit(1_000);
        const elapsed = Date.now() - tStart;
        assert.equal(
          macFlush.ok,
          true,
          "P1-8b: macOS flushForQuit MUST escalate to SIGKILL and succeed",
        );
        assert.equal(macFlush.remainingProcesses, false);
        assert.ok(signalsReceived.includes("SIGTERM"));
        assert.ok(
          signalsReceived.includes("SIGKILL"),
          "P1-8b: Child ignoring SIGTERM MUST receive immediate SIGKILL inside quit budget",
        );
        assert.ok(
          elapsed < 1_500,
          `P1-8b: Escalation must finish inside quit budget, took ${elapsed}ms`,
        );
      }

      // 3) Round-12 P1-9: Quarantined staging dir (.recovered-partial) MUST resist deletion both
      // in-process and after restart, and discard->recover reverse concurrency MUST be serialized.
      const p19Store = new CaptureLibraryStore({
        baseDir: join(workDir, "p19-lib"),
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p19Store.init();
      const qStaging = await p19Store.createStagingSession("quarantined-partial-1");
      await writeFile(qStaging.rawVideoPath, Buffer.from("raw-partial-footage"));
      await writeFile(
        join(qStaging.dirPath, ".recovered-partial"),
        new Date().toISOString(),
        "utf8",
      );
      const p19Manager = new RecordingManager({
        backend: new MockRecordingBackend(),
        libraryStore: p19Store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: createMockHost().host,
        now: () => clock.nowMs,
      });
      const delQuarantined = await p19Manager.discardRecoverableRecording(qStaging.stagingId);
      assert.equal(
        delQuarantined.ok,
        false,
        "P1-9: discardRecoverableRecording MUST refuse to delete in-place quarantined directory",
      );
      assert.equal(existsSync(qStaging.rawVideoPath), true);

      // Reverse concurrency: discardRecoverableRecording starts first while reapLingeringProcesses awaits
      const raceStaging = await p19Store.createStagingSession("discard-first-race-1");
      await writeFile(raceStaging.rawVideoPath, Buffer.from("raw-race-footage"));
      let releaseDiscardReap: (() => void) | null = null;
      const raceBackend: RecordingBackend = Object.assign(new MockRecordingBackend(), {
        reapLingeringProcesses: async () =>
          new Promise<boolean>((resolve) => {
            releaseDiscardReap = () => resolve(true);
          }),
      });
      const raceManager = new RecordingManager({
        backend: raceBackend,
        libraryStore: p19Store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: createMockHost().host,
        now: () => clock.nowMs,
      });
      const discardFirstP = raceManager.discardRecoverableRecording(raceStaging.stagingId);
      const recoverSecondRes = await raceManager.recoverRecording(raceStaging.stagingId);
      assert.equal(
        recoverSecondRes.ok,
        false,
        "P1-9: Concurrent recoverRecording MUST be rejected synchronously while discard owns stagingId",
      );
      (releaseDiscardReap as (() => void) | null)?.();
      const discardFirstRes = await discardFirstP;
      assert.equal(discardFirstRes.ok, true);
      p19Manager.dispose();
      raceManager.dispose();

      // 4) Round-12 P1-10: Session-bound & expiry-bound discard confirmation MUST reject expired or
      // cross-session confirm clicks.
      const p110Store = new CaptureLibraryStore({
        baseDir: join(workDir, "p110-lib"),
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p110Store.init();
      const p110Host = createMockHost();
      const p110Backend = new MockRecordingBackend();
      const p110Manager = new RecordingManager({
        backend: p110Backend,
        libraryStore: p110Store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: p110Host.host,
        now: () => clock.nowMs,
      });
      await p110Manager.startSelection();
      await p110Manager.begin({
        sessionId: p110Manager.getStateSnapshot().sessionId ?? undefined,
        target: regionTarget,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      const sess1Id = p110Manager.getStateSnapshot().sessionId!;
      p110Backend.lastSession!.emit({
        type: "meter",
        elapsedMs: 5_000,
        micRms: 0,
        sysRms: 0,
        bytesWritten: 1024,
      });
      const firstDiscard = await p110Manager.discard(false);
      assert.equal(firstDiscard.needsConfirm, true);
      const confirmToast = p110Host.toasts.find((t) => t.id === "discard-confirm");
      assert.equal(confirmToast?.sessionId, sess1Id);
      assert.equal(confirmToast?.expiresAtMs, firstDiscard.confirmExpiresAtMs);
      // Advance past expiry -> stale confirm context MUST be rejected
      clock.advance(RECORDING_LIMITS.discardConfirmWindowMs + 500);
      const expiredClick = await p110Manager.discard(false, {
        sessionId: sess1Id,
        expiresAtMs: confirmToast!.expiresAtMs,
      });
      assert.equal(
        expiredClick.ok,
        false,
        "P1-10: Expired discard confirm context MUST be rejected",
      );
      assert.equal(p110Manager.getStateSnapshot().phase, "recording");
      // Restart into a new session S2 -> clicking S1's confirm context MUST NOT discard S2
      const restarted = await p110Manager.restart();
      assert.equal(restarted.ok, true);
      const sess2Id = p110Manager.getStateSnapshot().sessionId!;
      assert.notEqual(sess2Id, sess1Id);
      const crossSessionClick = await p110Manager.discard(false, {
        sessionId: sess1Id,
        expiresAtMs: clock.nowMs + 10_000,
      });
      assert.equal(
        crossSessionClick.ok,
        false,
        "P1-10: Old session discard confirm MUST NOT affect new recording session S2",
      );
      assert.equal(p110Manager.getStateSnapshot().phase, "recording");
      p110Manager.dispose();

      // 5) Round-12 P2-2: Duplicate handleCommandKillFailure on same session MUST be idempotent
      const p22Store = new CaptureLibraryStore({
        baseDir: join(workDir, "p22-lib"),
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p22Store.init();
      const p22Host = createMockHost();
      const p22Backend = new MockRecordingBackend();
      const p22Manager = new RecordingManager({
        backend: p22Backend,
        libraryStore: p22Store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: p22Host.host,
        now: () => clock.nowMs,
      });
      await p22Manager.startSelection();
      await p22Manager.begin({
        sessionId: p22Manager.getStateSnapshot().sessionId ?? undefined,
        target: regionTarget,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      const p22Internal = p22Manager as unknown as {
        activeSession: unknown;
        handleCommandKillFailure: (s: unknown, title: string, err: unknown) => Promise<void>;
      };
      const killErr = Object.assign(new Error("无法强制终止录屏子进程"), {
        code: "SNAP_CHILD_KILL_FAILED",
      });
      const sessRef = p22Internal.activeSession;
      p22Host.states.length = 0;
      p22Host.toasts.length = 0;
      await Promise.all([
        p22Internal.handleCommandKillFailure(sessRef, "恢复录屏失败", killErr),
        p22Internal.handleCommandKillFailure(sessRef, "录屏区域变化", killErr),
      ]);
      assert.equal(
        p22Host.states.filter((s) => s.phase === "failed").length,
        1,
        "P2-2: Duplicate handleCommandKillFailure on same session MUST broadcast failed only once",
      );
      assert.equal(p22Host.toasts.length, 1);
      p22Manager.dispose();

      // 6) Round-12 P2-5: retakeLastTarget() before first frame + concurrent restart() MUST NOT
      // mutually cancel into idle — restart() MUST win and enter recording.
      const p25Store = new CaptureLibraryStore({
        baseDir: join(workDir, "p25-lib"),
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p25Store.init();
      const p25Prefs = new MemoryRecordingPreferencesStore();
      await p25Prefs.update({ countdownSeconds: 0 });
      const p25bBackend = new MockRecordingBackend();
      let p25bStarts = 0;
      const origP25bStart = p25bBackend.startRecording.bind(p25bBackend);
      let firstRetakeWaiting = false;
      p25bBackend.startRecording = async (cfg, opts) => {
        p25bStarts += 1;
        if (p25bStarts === 2) {
          firstRetakeWaiting = true;
          await new Promise<void>((_resolve, reject) => {
            opts?.signal?.addEventListener("abort", () => reject(new Error("录屏已取消")), {
              once: true,
            });
          });
        }
        return origP25bStart(cfg, opts);
      };
      const p25bManager = new RecordingManager({
        backend: p25bBackend,
        libraryStore: p25Store,
        preferencesStore: p25Prefs,
        host: createMockHost().host,
        now: () => clock.nowMs,
      });
      await p25bManager.init();
      await p25bManager.startSelection();
      await p25bManager.begin({
        sessionId: p25bManager.getStateSnapshot().sessionId ?? undefined,
        target: regionTarget,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      await p25bManager.discard(true);
      assert.equal(p25bManager.getStateSnapshot().phase, "idle");
      const retakeP = p25bManager.retakeLastTarget();
      await waitForCondition(() => firstRetakeWaiting);
      const restartRes = await p25bManager.restart();
      const retakeRes = await retakeP;
      assert.equal(retakeRes.ok, false);
      assert.equal(
        restartRes.ok,
        true,
        "P2-5: Concurrent restart() during retakeLastTarget() pre-first-frame launch MUST succeed",
      );
      assert.equal(p25bManager.getStateSnapshot().phase, "recording");
      p25bManager.dispose();

      // 7) Round-12 P2-6 & Round-13 P2-4: EBUSY when discarding staging dir in abortHelperSession
      // MUST transition FSM cleanly to `idle` (never trapped in `recording`), honestly report
      // cleanup failure (`ok: false`), AND prevent discarded footage from resurfacing in recovery.
      const p26Store = new CaptureLibraryStore({
        baseDir: join(workDir, "p26-lib"),
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p26Store.init();
      const origP26DiscardStaging = p26Store.discardStagingSession.bind(p26Store);
      let blockP26Delete = true;
      p26Store.discardStagingSession = async (stagingId, opts) => {
        if (blockP26Delete) {
          throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
        }
        return origP26DiscardStaging(stagingId, opts);
      };
      const p26Backend = new MockRecordingBackend();
      const p26Manager = new RecordingManager({
        backend: p26Backend,
        libraryStore: p26Store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: createMockHost().host,
        now: () => clock.nowMs,
      });
      await p26Manager.startSelection();
      await p26Manager.begin({
        sessionId: p26Manager.getStateSnapshot().sessionId ?? undefined,
        target: regionTarget,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      // Plant non-empty raw.mp4 in staging dir as real footage before EBUSY discard
      await writeFile(p26Backend.lastSession!.config.outputPath, Buffer.alloc(4096, 0x11));
      const p26Discard = await p26Manager.discard(true);
      assert.equal(
        p26Discard.ok,
        false,
        "Round-13 P2-4: EBUSY staging deletion MUST NOT falsely report full discard success",
      );
      assert.ok(p26Discard.error);
      assert.equal(
        p26Manager.getStateSnapshot().phase,
        "idle",
        "P2-6: EBUSY removing staging dir after child exit MUST NOT trap FSM in recording",
      );
      assert.equal(
        (await p26Manager.listRecoverableRecordings()).length,
        0,
        "Round-13 P2-4: Discarded footage whose rm hit EBUSY MUST NOT reappear in recovery list",
      );
      // Verify on-disk `.discarded` tombstone ALSO suppresses resurfacing across a fresh restart
      const p26Restarted = new CaptureLibraryStore({
        baseDir: join(workDir, "p26-lib"),
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p26Restarted.init();
      assert.equal(
        (await p26Restarted.listRecoverableStagingDirs()).length,
        0,
        "Round-13 P2-4: Discarded staging with `.discarded` tombstone MUST remain excluded and cleaned up across restart",
      );
      blockP26Delete = false;
      p26Manager.dispose();

      // 8) Round-12 P2-8: First-frame launch failure MUST hide the region HUD BEFORE emitting the
      // error toast so HUD enters toast-only mode and never stays open as a 436x44 region bar.
      const p28Store = new CaptureLibraryStore({
        baseDir: join(workDir, "p28-lib"),
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p28Store.init();
      const p28Events: string[] = [];
      const p28HostCtx = createMockHost();
      const origHideHud = p28HostCtx.host.hideHud;
      const origBroadcastToast = p28HostCtx.host.broadcastToast;
      p28HostCtx.host.hideHud = () => {
        p28Events.push("hideHud");
        origHideHud();
      };
      p28HostCtx.host.broadcastToast = (toast) => {
        p28Events.push(`toast:${toast.tone}`);
        origBroadcastToast(toast);
      };
      const p28Backend = new MockRecordingBackend();
      p28Backend.startRecording = async () => {
        throw new Error("gdigrab failed on first frame");
      };
      const p28Manager = new RecordingManager({
        backend: p28Backend,
        libraryStore: p28Store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: p28HostCtx.host,
        now: () => clock.nowMs,
      });
      await p28Manager.startSelection();
      p28Events.length = 0;
      const p28Res = await p28Manager.begin({
        sessionId: p28Manager.getStateSnapshot().sessionId ?? undefined,
        target: regionTarget,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      assert.equal(p28Res.ok, false);
      assert.equal(p28Manager.getStateSnapshot().phase, "failed");
      const hideIdx = p28Events.indexOf("hideHud");
      const toastIdx = p28Events.indexOf("toast:error");
      assert.ok(hideIdx >= 0, "P2-8: hideHud MUST be called on first-frame launch failure");
      assert.ok(
        toastIdx > hideIdx,
        "P2-8: hideHud MUST execute BEFORE error toast so HUD opens cleanly in toast-only mode",
      );
      p28Manager.dispose();
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("closes Round-13 storage & redaction regressions: surviving .bak rollback abort (P1-1), corrupt-index pin/EACCES/EMFILE rebuilds (P1-2), full-invalidation primary fail-closed (P1-3), copyVideoItem concurrent doc safety & content-hash check (P1-4 & P1-5), and zero-duration/duplicate-id redaction guards (P1-6)", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-r13-storage-"));
    const clock = { nowMs: Date.parse("2026-12-17T05:00:00.000Z") };
    try {
      const rawSrc = join(workDir, "raw-src.mp4");
      const posterSrc = join(workDir, "poster-src.jpg");
      await writeFile(rawSrc, Buffer.from("RAW_UNREDACTED"));
      await writeFile(posterSrc, Buffer.from("POSTER"));

      // 1) Round-13 P1-1: When copyFile succeeds but unlink of .bak fails (e.g. read-only itemDir
      // where exported.mp4 is writable so copyFile works while rename & rm fail), restoreBackupFile
      // MUST return false so prepareExportTargetForOverwrite aborts instead of letting .bak overwrite
      // the new redacted export after unlock & restart.
      const p11Dir = join(workDir, "p11-lib");
      const p11Store = new CaptureLibraryStore({
        baseDir: p11Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p11Store.init();
      const p11Item = await p11Store.createVideoItem({
        mediaKind: "video",
        sourceVideoPath: rawSrc,
        sourcePosterPath: posterSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      const p11SeedA = join(workDir, "p11-a.mp4");
      await writeFile(p11SeedA, Buffer.from("A_UNREDACTED"));
      await p11Store.recordExportedVariant(p11Item.id, p11SeedA, { moveSource: false });
      const p11Target = p11Store.getExportedTargetPath(p11Item.id, ".mp4")!;
      const p11ItemDir = dirname(p11Target);
      const p11Idx = JSON.parse(await readFile(join(p11Dir, "index.json"), "utf8")) as {
        exportedVariantTimestamps: Record<string, number>;
      };
      const p11BakPath = join(
        p11ItemDir,
        `.exported.mp4.${p11Idx.exportedVariantTimestamps[p11Item.id]! + 50}.tx-bak.bak`,
      );
      await writeFile(p11BakPath, Buffer.from("A_UNREDACTED"));
      await chmod(p11Target, 0o644);
      await chmod(p11ItemDir, 0o555);
      try {
        await assert.rejects(
          p11Store.prepareExportTargetForOverwrite(p11Item.id, p11Target),
          /尚未完成/,
          "P1-1: Surviving .bak after copyFile MUST abort prepareExportTargetForOverwrite",
        );
        assert.equal(existsSync(p11BakPath), true);
      } finally {
        await chmod(p11ItemDir, 0o755);
      }

      // 2a) Round-13 P1-2a: Committed B.gif with valid pin:exported.gif:<ts> behind locked A.mp4
      // + corrupt index.json MUST preserve B.gif & pin across live reads and restarts (never resurrect A.mp4).
      const p12aDir = join(workDir, "p12a-lib");
      const p12aStore = new CaptureLibraryStore({
        baseDir: p12aDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p12aStore.init();
      const p12aItem = await p12aStore.createVideoItem({
        mediaKind: "video",
        sourceVideoPath: rawSrc,
        sourcePosterPath: posterSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      const p12aMp4 = p12aStore.getExportedTargetPath(p12aItem.id, ".mp4")!;
      const p12aGif = p12aStore.getExportedTargetPath(p12aItem.id, ".gif")!;
      const p12aItemDir = dirname(p12aMp4);
      await writeFile(p12aMp4, Buffer.from("OLD_LOCKED_A_MP4"));
      await writeFile(p12aGif, Buffer.from("COMMITTED_B_GIF"));
      await writeFile(
        join(p12aItemDir, ".exported-invalidated"),
        `pin:exported.gif:${clock.nowMs + 500}`,
        "utf8",
      );
      await writeFile(join(p12aDir, "index.json"), "{corrupt-p12a", "utf8");
      const p12aRebuilt = new CaptureLibraryStore({
        baseDir: p12aDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p12aRebuilt.init();
      assert.equal(
        await p12aRebuilt.resolveMediaFilePath(p12aItem.id, "exported"),
        p12aGif,
        "P1-2a: First live read after corrupt-index rebuild MUST keep committed pinned B.gif",
      );
      assert.equal(existsSync(p12aGif), true, "P1-2a: Committed B.gif MUST NOT be deleted");
      const p12aRestart2 = new CaptureLibraryStore({
        baseDir: p12aDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p12aRestart2.init();
      assert.equal(
        await p12aRestart2.resolveMediaFilePath(p12aItem.id, "exported"),
        p12aGif,
        "P1-2a: Second restart MUST still serve B.gif and never resurrect OLD_LOCKED_A_MP4",
      );

      // 2b) Round-13 P1-2b: Corrupt index.json + transient EACCES on readdir(itemDir) during
      // rebuild MUST keep indexKnown=false after unlock so unknown-status A .bak is NEVER restored.
      const p12bDir = join(workDir, "p12b-lib");
      const p12bStore = new CaptureLibraryStore({
        baseDir: p12bDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p12bStore.init();
      const p12bItem = await p12bStore.createVideoItem({
        mediaKind: "video",
        sourceVideoPath: rawSrc,
        sourcePosterPath: posterSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      const p12bExp = p12bStore.getExportedTargetPath(p12bItem.id, ".mp4")!;
      const p12bItemDir = dirname(p12bExp);
      await writeFile(
        join(p12bItemDir, ".exported.mp4.9999999.tx-unknown.bak"),
        Buffer.from("A_UNREDACTED"),
      );
      await writeFile(join(p12bDir, "index.json"), "{corrupt-p12b", "utf8");
      // Make itemDir non-enumerable (0o111 = execute-only: stat(raw.mp4) works, readdir(itemDir) throws EACCES!)
      await chmod(p12bItemDir, 0o111);
      const p12bRebuilt = new CaptureLibraryStore({
        baseDir: p12bDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      try {
        await p12bRebuilt.init();
        assert.equal(await p12bRebuilt.resolveMediaFilePath(p12bItem.id, "exported"), null);
      } finally {
        await chmod(p12bItemDir, 0o755);
      }
      assert.equal(
        await p12bRebuilt.resolveMediaFilePath(p12bItem.id, "exported"),
        null,
        "P1-2b: First live read after EACCES clears MUST NOT restore unknown-status A .bak",
      );
      assert.equal(existsSync(p12bExp), false);
      assert.equal(
        await p12bRebuilt.getPrimaryMediaFilePath(p12bItem.id),
        null,
        "P1-2b/P1-3: Full invalidation after unknown-commit cleanup MUST also block raw.mp4",
      );

      // 2c) Round-13 P1-2c: Corrupt index.json + unreadable preserve: marker backup (mode 0o000
      // while rename in 0o755 itemDir IS allowed) MUST NOT rename unread preserve: backup into
      // .exported-invalidated and unblock A_UNREDACTED.
      const p12cDir = join(workDir, "p12c-lib");
      const p12cStore = new CaptureLibraryStore({
        baseDir: p12cDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p12cStore.init();
      const p12cItem = await p12cStore.createVideoItem({
        mediaKind: "video",
        sourceVideoPath: rawSrc,
        sourcePosterPath: posterSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      const p12cExp = p12cStore.getExportedTargetPath(p12cItem.id, ".mp4")!;
      const p12cItemDir = dirname(p12cExp);
      const p12cMarkerBak = join(p12cItemDir, ".exported-invalidated.888888.tx-m.bak");
      await writeFile(p12cExp, Buffer.from("A_UNREDACTED"));
      await writeFile(p12cMarkerBak, "preserve:exported.mp4:100", "utf8");
      await chmod(p12cMarkerBak, 0o000);
      await writeFile(join(p12cDir, "index.json"), "{corrupt-p12c", "utf8");
      const p12cRebuilt = new CaptureLibraryStore({
        baseDir: p12cDir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      try {
        await p12cRebuilt.init();
        assert.equal(
          await p12cRebuilt.resolveMediaFilePath(p12cItem.id, "exported"),
          null,
          "P1-2c: Unreadable preserve: marker backup MUST fail closed without renaming it live",
        );
        assert.equal(
          existsSync(p12cMarkerBak),
          true,
          "P1-2c: Unread preserve: marker backup MUST NOT be renamed into .exported-invalidated",
        );
      } finally {
        await chmod(p12cMarkerBak, 0o644);
      }
      assert.equal(
        await p12cRebuilt.resolveMediaFilePath(p12cItem.id, "exported"),
        null,
        "P1-2c: Once readable under unknown-commit status, preserve: backup MUST invalidate & keep A blocked",
      );

      // 3) Round-13 P1-4: copyVideoItem() re-export MUST NOT clobber a concurrently saved newer
      // redacted document C on disk with a stale pre-await snapshot B.
      const p14Dir = join(workDir, "p14-copy-race");
      const p14Store = new CaptureLibraryStore({
        baseDir: p14Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p14Store.init();
      const p14Item = await p14Store.createVideoItem({
        mediaKind: "video",
        sourceVideoPath: rawSrc,
        sourcePosterPath: posterSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      const p14Loaded0 = (await p14Store.getVideoDocument(p14Item.id, { strict: true }))!;
      const p14DocB = {
        ...p14Loaded0.document,
        effects: [
          {
            id: "redact-b",
            kind: "redact" as const,
            clipId: p14Loaded0.document.clips[0]!.id,
            sourceStartMs: 0,
            sourceEndMs: 2_000,
            enabled: true,
            origin: "manual" as const,
            rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
            mode: "solid" as const,
            intensity: 16,
          },
        ],
      };
      const p14DocC = {
        ...p14DocB,
        effects: [
          ...p14DocB.effects,
          {
            id: "redact-c",
            kind: "redact" as const,
            clipId: p14Loaded0.document.clips[0]!.id,
            sourceStartMs: 0,
            sourceEndMs: 2_000,
            enabled: true,
            origin: "manual" as const,
            rect: { x: 0.5, y: 0.5, width: 0.3, height: 0.3 },
            mode: "solid" as const,
            intensity: 16,
          },
        ],
      };
      await p14Store.saveVideoDocument(p14Item.id, p14DocB);
      let injectedDocC = false;
      const origResolveMedia = p14Store.resolveMediaFilePath.bind(p14Store);
      p14Store.resolveMediaFilePath = async (id, variant) => {
        if (!injectedDocC && id === p14Item.id && variant === "exported") {
          injectedDocC = true;
          await p14Store.saveVideoDocument(p14Item.id, p14DocC);
        }
        return origResolveMedia(id, variant);
      };
      const p14Backend = new MockRecordingBackend();
      let exportedEffectsCount = 0;
      p14Backend.startTranscode = (cfg, reqId) => {
        exportedEffectsCount = cfg.effects?.length ?? 0;
        const done = (async () => {
          await writeFile(cfg.outputPath, Buffer.from("EXPORTED_WITH_C"));
          return {
            type: "done" as const,
            outputPath: cfg.outputPath,
            durationMs: 2_000,
            width: 640,
            height: 360,
            sizeBytes: 15,
            format: cfg.format,
          };
        })();
        return {
          jobId: reqId ?? "p14-job",
          onEvent: () => () => undefined,
          cancel: () => undefined,
          done,
        };
      };
      const p14Manager = new RecordingManager({
        backend: p14Backend,
        libraryStore: p14Store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: createMockHost().host,
        now: () => clock.nowMs,
      });
      const p14CopyRes = await p14Manager.copyVideoItem(p14Item.id);
      assert.equal(p14CopyRes.ok, true);
      assert.equal(
        exportedEffectsCount,
        2,
        "P1-4: copyVideoItem re-export MUST render latest concurrent document C (2 redactions)",
      );
      const p14FinalDiskDoc = (await p14Store.getVideoDocument(p14Item.id, { strict: true }))!;
      assert.equal(
        p14FinalDiskDoc.document.effects.length,
        2,
        "P1-4: copyVideoItem MUST NOT overwrite newer redacted video.json C back to B",
      );
      p14Manager.dispose();

      // 4) Round-13 P1-5: Two videos saved to the same external /shared.mp4 — copyVideoItem(v1)
      // MUST detect the overwritten external bytes via SHA-256 mismatch and copy v1's intact
      // redacted library copy (never v2's unredacted /shared.mp4).
      const p15Dir = join(workDir, "p15-hash");
      const p15Store = new CaptureLibraryStore({
        baseDir: p15Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p15Store.init();
      const v1 = await p15Store.createVideoItem({
        mediaKind: "video",
        sourceVideoPath: rawSrc,
        sourcePosterPath: posterSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      const v2 = await p15Store.createVideoItem({
        mediaKind: "video",
        sourceVideoPath: rawSrc,
        sourcePosterPath: posterSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      const sharedExternalPath = join(workDir, "shared-output.mp4");
      const copiedPaths: string[] = [];
      let p15Tag = "V1_REDACTED_BYTES";
      const p15Backend = new MockRecordingBackend();
      p15Backend.startTranscode = (cfg, reqId) => {
        const tag = p15Tag;
        const done = (async () => {
          await writeFile(cfg.outputPath, Buffer.from(tag));
          return {
            type: "done" as const,
            outputPath: cfg.outputPath,
            durationMs: 2_000,
            width: 640,
            height: 360,
            sizeBytes: tag.length,
            format: cfg.format,
          };
        })();
        return {
          jobId: reqId ?? "p15-job",
          onEvent: () => () => undefined,
          cancel: () => undefined,
          done,
        };
      };
      p15Backend.copyFileToClipboard = async (filePath) => {
        copiedPaths.push(filePath);
        return { ok: true };
      };
      const p15HostCtx = createMockHost();
      p15HostCtx.host.showSaveVideoDialog = async () => sharedExternalPath;
      const p15Manager = new RecordingManager({
        backend: p15Backend,
        libraryStore: p15Store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: p15HostCtx.host,
        now: () => clock.nowMs,
      });
      // Save v1 (redacted) to sharedExternalPath
      const v1Save = await p15Manager.exportVideo({
        itemId: v1.id,
        preset: "mp4-original",
        mode: "save",
      });
      assert.equal(v1Save.ok, true);
      // Save v2 (unredacted) to the SAME sharedExternalPath
      p15Tag = "V2_UNREDACTED_BYTES";
      const v2Save = await p15Manager.exportVideo({
        itemId: v2.id,
        preset: "mp4-original",
        mode: "save",
      });
      assert.equal(v2Save.ok, true);
      assert.equal(await readFile(sharedExternalPath, "utf8"), "V2_UNREDACTED_BYTES");

      // Also simulate an external tool overwriting v2's file AFTER export
      copiedPaths.length = 0;
      const v1Copy = await p15Manager.copyVideoItem(v1.id);
      assert.equal(v1Copy.ok, true);
      assert.equal(copiedPaths.length, 1);
      assert.equal(
        await readFile(copiedPaths[0]!, "utf8"),
        "V1_REDACTED_BYTES",
        "P1-5: copyVideoItem(v1) MUST copy v1's intact redacted library bytes, never v2's overwritten external path",
      );

      // Now externally tamper with sharedExternalPath (bypassing exportVideo) and copy v2:
      await writeFile(sharedExternalPath, Buffer.from("EXTERNAL_TAMPERED_BYTES"));
      copiedPaths.length = 0;
      const v2Copy = await p15Manager.copyVideoItem(v2.id);
      assert.equal(v2Copy.ok, true);
      assert.equal(
        await readFile(copiedPaths[0]!, "utf8"),
        "V2_UNREDACTED_BYTES",
        "P1-5: Externally overwritten Save-As file MUST fail SHA-256 verification and fall back to verified library copy",
      );
      p15Manager.dispose();

      // 5) Round-13 P1-6: Zero-duration project with clips/redacts AND duplicate effect IDs MUST be
      // rejected by isValidVideoProjectDocument(); extractVideoFrame MUST NOT deduplicate distinct
      // redaction blocks by ID alone.
      const zeroDurDoc = {
        ...p14DocB,
        source: { ...p14DocB.source, durationMs: 0 },
      };
      assert.equal(
        isValidVideoProjectDocument(zeroDurDoc),
        false,
        "P1-6: Zero-duration V2 document with clips/redactions MUST be rejected",
      );
      const dupIdDoc = {
        ...p14DocB,
        effects: [
          p14DocB.effects[0]!,
          {
            ...p14DocC.effects[1]!,
            id: p14DocB.effects[0]!.id, // duplicate ID!
          },
        ],
      };
      assert.equal(
        isValidVideoProjectDocument(dupIdDoc),
        false,
        "P1-6: Duplicate effect IDs MUST be rejected by isValidVideoProjectDocument",
      );

      // Verify extractVideoFrame applies BOTH distinct redaction blocks even if they share an ID
      const p16AppliedCounts: number[] = [];
      const p16Backend = new MockRecordingBackend();
      p16Backend.extractFrame = async (_vp, _t, outPng) => {
        await writeFile(outPng, Buffer.from("FAKE_PNG"));
        return {
          ok: true,
          outputPath: outPng,
          width: 640,
          height: 360,
          actualTimeMs: 500,
          actualFrameDurationMs: 33,
          redactionsApplied: false,
        };
      };
      const p16HostCtx = createMockHost();
      p16HostCtx.host.applyImageRedactions = async (png, blocks) => {
        p16AppliedCounts.push(blocks.length);
        return png;
      };
      const p16FakeStore = Object.create(p14Store) as CaptureLibraryStore;
      p16FakeStore.getVideoDocument = async () => ({
        item: p14Item,
        document: dupIdDoc,
      });
      const p16Manager = new RecordingManager({
        backend: p16Backend,
        libraryStore: p16FakeStore,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: p16HostCtx.host,
        now: () => clock.nowMs,
      });
      const p16Extract = await p16Manager.extractVideoFrame(p14Item.id, 500, { action: "copy" });
      assert.equal(p16Extract.ok, true);
      assert.deepEqual(
        p16AppliedCounts,
        [2],
        "P1-6: extractVideoFrame MUST apply both redaction blocks and never drop by duplicate ID",
      );
      p16Manager.dispose();
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("closes Round-13 process, quit, staging & discard regressions: macOS EPERM kill tracking (P1-7a), lingering finalize tracking (P1-7b), countdown quit (P1-8), clearDiscardConfirm + armOnly (P1-9), Windows startup timeout preserve (P1-10), pre-phase confirm validation (P2-1), and strict quit timeout budget (P2-5)", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-r13-lifecycle-"));
    const clock = { nowMs: Date.parse("2026-12-17T05:10:00.000Z") };
    const regionTarget: RecordingTarget = {
      kind: "region",
      displayId: 1,
      localRect: { x: 100, y: 100, width: 320, height: 240 },
      scaleFactor: 2,
    };

    try {
      // 1) Round-13 P1-7a: MacOsSckRecordingBackend kill() emitting EPERM error without exit/close
      // MUST keep waitForExit() pending and reapLingeringProcesses() returning false until real exit.
      const macEmitter = new EventEmitter();
      const macStdin = new PassThrough();
      const macStdout = new PassThrough();
      const macStderr = new PassThrough();
      const macChild = Object.assign(macEmitter, {
        pid: 42424,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        stdin: macStdin,
        stdout: macStdout,
        stderr: macStderr,
        kill: () => {
          macEmitter.emit("error", Object.assign(new Error("EPERM"), { code: "EPERM" }));
          return false;
        },
      }) as unknown as ChildProcess;
      const macBackend = new MacOsSckRecordingBackend({
        helperPath: "/fake/snap-helper",
        forceKillDelayMs: 40,
        spawnProcess: (() => macChild) as unknown as typeof spawn,
      });
      const macHandle = await macBackend.startRecording({
        sessionId: "r13-mac-eperm",
        outputPath: join(workDir, "mac-raw.mp4"),
        posterPath: join(workDir, "mac-poster.jpg"),
        target: {
          kind: "region",
          displayId: 1,
          localRect: { x: 0, y: 0, width: 320, height: 240 },
          scaleFactor: 2,
        },
        excludeWindowIds: [],
        fps: 30,
        captureSystemAudio: false,
        captureMicrophone: false,
        microphoneDeviceId: null,
        maxWidth: 1920,
        maxHeight: 1080,
      });
      let macExited = false;
      void macHandle.waitForExit().then(() => {
        macExited = true;
      });
      macHandle.kill();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(
        macExited,
        false,
        "P1-7a: kill() EPERM error MUST NOT falsely resolve waitForExit()",
      );
      assert.equal(
        await macBackend.reapLingeringProcesses(30),
        false,
        "P1-7a: reapLingeringProcesses MUST return false while process has not exited",
      );
      // Now simulate real process exit + close
      (macChild as unknown as { exitCode: number | null }).exitCode = 0;
      macEmitter.emit("exit", 0, null);
      macEmitter.emit("close", 0, null);
      await macHandle.waitForExit();
      assert.equal(macExited, true);
      assert.equal(await macBackend.reapLingeringProcesses(30), true);

      // 2) Round-13 P1-7b: finalizeFromStoppedEvent when helper never resolves waitForExit() MUST
      // register a lingering session so isBusy() stays true until the process actually exits.
      const p17bStore = new CaptureLibraryStore({
        baseDir: join(workDir, "p17b-lib"),
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p17bStore.init();
      let resolveHungExit!: (res: {
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
      }) => void;
      const hungExitPromise = new Promise<{
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
      }>((resolve) => {
        resolveHungExit = resolve;
      });
      const p17bBackend = new MockRecordingBackend();
      const origP17bStart = p17bBackend.startRecording.bind(p17bBackend);
      p17bBackend.startRecording = async (cfg, opts) => {
        const inner = await origP17bStart(cfg, opts);
        const origSend = inner.sendCommand.bind(inner);
        inner.sendCommand = async (cmd) => {
          if (cmd.type === "stop") {
            await writeFile(cfg.outputPath, Buffer.from("STOPPED_MP4"));
            await writeFile(cfg.posterPath, Buffer.from("POSTER"));
            p17bBackend.lastSession!.emit({
              type: "stopped",
              sessionId: cfg.sessionId,
              outputPath: cfg.outputPath,
              posterPath: cfg.posterPath,
              durationMs: 2_000,
              width: 320,
              height: 240,
              fps: 30,
              codec: "h264",
              sizeBytes: 11,
              hasSystemAudio: false,
              hasMicAudio: false,
              aborted: false,
            });
            // Deliberately do NOT resolve waitForExit()
            return;
          }
          return origSend(cmd);
        };
        inner.waitForExit = () => hungExitPromise;
        inner.kill = () => undefined;
        return inner;
      };
      const p17bManager = new RecordingManager({
        backend: p17bBackend,
        libraryStore: p17bStore,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: createMockHost().host,
        now: () => clock.nowMs,
      });
      await p17bManager.startSelection();
      await p17bManager.begin({
        sessionId: p17bManager.getStateSnapshot().sessionId ?? undefined,
        target: regionTarget,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      clock.nowMs += 1_000;
      const stopRes = await p17bManager.stop();
      assert.equal(stopRes.ok, true);
      assert.equal(
        p17bManager.isBusy(),
        true,
        "P1-7b: isBusy() MUST stay true when helper did not exit after emitting stopped",
      );
      const quitWhileHung = await p17bManager.flushForQuit(250);
      assert.equal(quitWhileHung.ok, false);
      assert.equal(quitWhileHung.remainingProcesses, true);
      // Once the process actually exits, lingering tracking clears and isBusy() becomes false
      resolveHungExit({ code: 0, signal: null });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(p17bManager.isBusy(), false);
      p17bManager.dispose();

      // 3) Round-13 P1-8: Quitting during countdown MUST reset phase to idle so isBusy() is false
      // even when flushForQuit() is invoked twice.
      const p18Store = new CaptureLibraryStore({
        baseDir: join(workDir, "p18-lib"),
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p18Store.init();
      const p18Manager = new RecordingManager({
        backend: new MockRecordingBackend(),
        libraryStore: p18Store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: createMockHost().host,
        now: () => clock.nowMs,
      });
      await p18Manager.startSelection();
      await p18Manager.begin({
        sessionId: p18Manager.getStateSnapshot().sessionId ?? undefined,
        target: regionTarget,
        format: "mp4",
        fps: 30,
        countdownSeconds: 3,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      assert.equal(p18Manager.getStateSnapshot().phase, "countdown");
      const q1 = await p18Manager.flushForQuit(500);
      const q2 = await p18Manager.flushForQuit(500);
      assert.deepEqual(q1, { ok: true, remainingProcesses: false });
      assert.deepEqual(q2, { ok: true, remainingProcesses: false });
      assert.equal(p18Manager.getStateSnapshot().phase, "idle");
      assert.equal(
        p18Manager.isBusy(),
        false,
        "P1-8: flushForQuit during countdown MUST leave isBusy() === false",
      );

      // 4) Round-13 P1-9 & P2-1: Dismissing discard-confirm clears main confirmation, armOnly
      // NEVER deletes an armed >=3s recording, and expired/old-session confirmContext NEVER cancels
      // a new session's countdown or succeeds without finite expiresAtMs.
      const p19Store = new CaptureLibraryStore({
        baseDir: join(workDir, "p19-lib"),
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p19Store.init();
      const p19Backend = new MockRecordingBackend();
      const p19Manager = new RecordingManager({
        backend: p19Backend,
        libraryStore: p19Store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: createMockHost().host,
        now: () => clock.nowMs,
      });
      await p19Manager.startSelection();
      await p19Manager.begin({
        sessionId: p19Manager.getStateSnapshot().sessionId ?? undefined,
        target: regionTarget,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      const sess1Id = p19Manager.getStateSnapshot().sessionId!;
      p19Backend.lastSession!.emit({
        type: "meter",
        elapsedMs: 5_000,
        micRms: 0,
        sysRms: 0,
        bytesWritten: 1024,
      });
      // First click arms confirm
      const armed = await p19Manager.discard(false, { armOnly: true });
      assert.equal(armed.ok, false);
      assert.equal(armed.needsConfirm, true);
      const armedExp = armed.confirmExpiresAtMs!;
      // P2-1: Missing expiresAtMs MUST be rejected
      const missingExpRes = await p19Manager.discard(false, { sessionId: sess1Id });
      assert.equal(missingExpRes.ok, false);
      assert.equal(p19Manager.getStateSnapshot().phase, "recording");
      // P1-9: Clicking normal "放弃" button (armOnly: true) while still armed MUST re-arm, never delete
      const armOnlyAgain = await p19Manager.discard(false, { armOnly: true });
      assert.equal(armOnlyAgain.ok, false);
      assert.equal(armOnlyAgain.needsConfirm, true);
      assert.equal(p19Manager.getStateSnapshot().phase, "recording");
      // P1-9: Clicking toast × calls clearDiscardConfirm() -> subsequent hotkey discard(false) MUST re-arm, not delete
      p19Manager.clearDiscardConfirm();
      assert.equal(p19Manager.getStateSnapshot().discardConfirmExpiresAtMs, null);
      const afterDismiss = await p19Manager.discard(false);
      assert.equal(afterDismiss.ok, false);
      assert.equal(afterDismiss.needsConfirm, true);
      assert.equal(p19Manager.getStateSnapshot().phase, "recording");
      // Force-discard session 1 and start session 2 in countdown
      await p19Manager.discard(true);
      await p19Manager.startSelection();
      await p19Manager.begin({
        sessionId: p19Manager.getStateSnapshot().sessionId ?? undefined,
        target: regionTarget,
        format: "mp4",
        fps: 30,
        countdownSeconds: 3,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      assert.equal(p19Manager.getStateSnapshot().phase, "countdown");
      // P2-1: Stale confirmContext from session 1 MUST NOT cancel session 2's countdown
      const staleConfirmOnCountdown = await p19Manager.discard(false, {
        sessionId: sess1Id,
        expiresAtMs: armedExp,
      });
      assert.equal(staleConfirmOnCountdown.ok, false);
      assert.equal(
        p19Manager.getStateSnapshot().phase,
        "countdown",
        "P2-1: Expired/old-session confirmContext MUST NOT cancel new session countdown",
      );
      p19Manager.dispose();

      // 5) Round-13 P1-10: End-to-end Manager + WindowsFfmpegRecordingBackend startup timeout with
      // non-empty part-000.mp4 MUST preserve staging dir so listRecoverableRecordings() finds it.
      const p110Store = new CaptureLibraryStore({
        baseDir: join(workDir, "p110-lib"),
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p110Store.init();
      const p110WinBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        startupTimeoutMs: 40,
        gracefulStopTimeoutMs: 60,
        searchOptions: { isExecutable: () => true },
        spawnProcess: ((_bin: string, args: readonly string[]) => {
          const outPart = args.at(-1)!;
          const emitter = new EventEmitter();
          const stdin = new PassThrough();
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          const child = Object.assign(emitter, {
            pid: 55110,
            exitCode: null as number | null,
            signalCode: null as NodeJS.Signals | null,
            stdin,
            stdout,
            stderr,
            kill: () => {
              queueMicrotask(() => {
                (child as unknown as { exitCode: number | null }).exitCode = 1;
                emitter.emit("exit", 1, null);
                emitter.emit("close", 1, null);
              });
              return true;
            },
          }) as unknown as ChildProcess;
          queueMicrotask(async () => {
            emitter.emit("spawn");
            await mkdir(dirname(outPart), { recursive: true });
            await writeFile(outPart, Buffer.alloc(5_000, 0x77));
          });
          return child;
        }) as unknown as typeof spawn,
      });
      const p110Manager = new RecordingManager({
        backend: p110WinBackend,
        libraryStore: p110Store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: createMockHost().host,
        now: () => clock.nowMs,
      });
      await p110Manager.startSelection();
      const p110Begin = await p110Manager.begin({
        sessionId: p110Manager.getStateSnapshot().sessionId ?? undefined,
        target: regionTarget,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      assert.equal(p110Begin.ok, false);
      const recoverable = await p110Manager.listRecoverableRecordings();
      assert.equal(
        recoverable.length,
        1,
        "P1-10: Manager MUST NOT delete staging dir when Windows startup timeout preserved non-empty part-000.mp4",
      );
      assert.equal(recoverable[0]!.byteSize, 5_000);
      assert.equal(existsSync(join(recoverable[0]!.stagingPath, "part-000.mp4")), true);
      assert.equal(existsSync(join(recoverable[0]!.stagingPath, "parts-abnormal.json")), true);
      p110Manager.dispose();

      // 6) Round-13 P2-5 / Round-14 P2-4: flushForQuit(timeoutMs) MUST genuinely launch & try to
      // kill a stubborn session AND stay strictly within both 500ms and 50ms timeout budgets.
      const p25Store = new CaptureLibraryStore({
        baseDir: join(workDir, "p25-budget-lib"),
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p25Store.init();
      let p25SpawnCount = 0;
      let p25KillCount = 0;
      const p25StubbornBackend: RecordingBackend = Object.assign(new MockRecordingBackend(), {
        reapLingeringProcesses: async (waitMs = 200): Promise<boolean> => {
          // Only block AFTER a stubborn session has actually spawned so begin() succeeds cleanly.
          if (p25SpawnCount === 0) {
            return true;
          }
          await new Promise((r) => setTimeout(r, waitMs));
          return false;
        },
      });
      const origP25Start = p25StubbornBackend.startRecording.bind(p25StubbornBackend);
      p25StubbornBackend.startRecording = async (cfg, opts) => {
        p25SpawnCount += 1;
        const inner = await origP25Start(cfg, opts);
        inner.sendCommand = () => new Promise<void>(() => undefined);
        inner.waitForExit = () => new Promise(() => undefined);
        inner.kill = () => {
          p25KillCount += 1;
        };
        return inner;
      };
      const p25Manager = new RecordingManager({
        backend: p25StubbornBackend,
        libraryStore: p25Store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: createMockHost().host,
        now: () => clock.nowMs,
      });
      const p25Sel = await p25Manager.startSelection();
      assert.equal(p25Sel.ok, true);
      const p25Begin = await p25Manager.begin({
        sessionId: p25Manager.getStateSnapshot().sessionId ?? undefined,
        target: regionTarget,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      assert.equal(p25Begin.ok, true, "P2-4: Stubborn session MUST actually launch before quit");
      assert.equal(p25SpawnCount, 1);

      const budget500 = 500;
      const t500 = Date.now();
      const quitRes500 = await p25Manager.flushForQuit(budget500);
      const elapsed500 = Date.now() - t500;
      assert.deepEqual(quitRes500, { ok: false, remainingProcesses: true });
      assert.ok(p25KillCount >= 1, `P2-4: Expected kill() attempt(s), got ${p25KillCount}`);
      assert.ok(
        elapsed500 <= budget500,
        `P2-4: flushForQuit(${budget500}) MUST stay strictly within budget, took ${elapsed500}ms`,
      );

      // Small budget (50ms) MUST NOT be floored to 100ms or overshoot
      const budget50 = 50;
      const t50 = Date.now();
      const quitRes50 = await p25Manager.flushForQuit(budget50);
      const elapsed50 = Date.now() - t50;
      assert.deepEqual(quitRes50, { ok: false, remainingProcesses: true });
      assert.ok(
        elapsed50 <= budget50,
        `P2-4: flushForQuit(${budget50}) MUST strictly respect small budget, took ${elapsed50}ms`,
      );
      p25Manager.dispose();
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("closes Round-14 storage, redaction, share-path & tombstone regressions (P1-1..P1-6, P1-10, P2-3)", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-r14-storage-"));
    const clock = { nowMs: Date.parse("2026-12-17T06:00:00.000Z") };
    const rawSrc = join(workDir, "raw-src.mp4");
    const posterSrc = join(workDir, "poster-src.jpg");
    const cleanSrc = join(workDir, "clean-a.mp4");
    await writeFile(rawSrc, Buffer.from("RAW_UNREDACTED"));
    await writeFile(posterSrc, Buffer.from("POSTER_BYTES"));
    await writeFile(cleanSrc, Buffer.from("A_COMMITTED_GOOD"));

    const unlockTree = async (dirPath: string): Promise<void> => {
      await chmod(dirPath, 0o755).catch(() => undefined);
      const entries = await readdir(dirPath).catch(() => []);
      for (const name of entries) {
        const p = join(dirPath, name);
        await chmod(p, 0o755).catch(() => undefined);
        await unlockTree(p).catch(() => undefined);
      }
    };

    try {
      // 1) Round-14 P1-1: Two uncommitted .bak files (A earlier pre-tx version, B redundant newer
      // backup). If deleting B fails on first recovery, A MUST stay on disk so unlocking B and
      // restarting restores A (never replaying B over A).
      const p11Dir = join(workDir, "r14-p1-1-multi-bak");
      const p11Store = new CaptureLibraryStore({
        baseDir: p11Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p11Store.init();
      const p11Item = await p11Store.createVideoItem({
        mediaKind: "video",
        sourceVideoPath: rawSrc,
        sourcePosterPath: posterSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      await p11Store.recordExportedVariant(p11Item.id, cleanSrc, { moveSource: false });
      const p11ItemDir = join(p11Dir, "captures", p11Item.id);
      const p11LiveMp4 = join(p11ItemDir, "exported.mp4");
      const futureTxA = clock.nowMs + 10_000;
      const futureTxB = clock.nowMs + 20_000;
      const bakAPath = join(p11ItemDir, `.exported.mp4.${futureTxA}.txA.bak`);
      const bakBPath = join(p11ItemDir, `.exported.mp4.${futureTxB}.txB.bak`);
      await writeFile(p11LiveMp4, Buffer.from("CORRUPT_UNCOMMITTED"));
      await writeFile(bakAPath, Buffer.from("A_COMMITTED_GOOD"));
      // Make bakB a non-empty directory so non-recursive rm(bakB, { force: true }) fails (EISDIR)
      await mkdir(bakBPath, { recursive: true });
      await writeFile(join(bakBPath, "lock"), Buffer.from("busy"));

      // First recovery attempt: deleting redundant B fails -> MUST fail closed & keep bakA intact!
      assert.equal(await p11Store.resolveMediaFilePath(p11Item.id, "exported"), null);
      assert.equal(
        existsSync(bakAPath),
        true,
        "P1-1: Winning rollback backup A MUST remain on disk while redundant backup B cannot be deleted",
      );

      // Unlock B (replace directory blocker with actual wrong-version file B) and restart
      await rm(bakBPath, { recursive: true, force: true });
      await writeFile(bakBPath, Buffer.from("B_WRONG_VERSION"));
      const p11Restarted = new CaptureLibraryStore({
        baseDir: p11Dir,
        now: () => clock.nowMs + 30_000,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p11Restarted.init();
      const p11Resolved = await p11Restarted.resolveMediaFilePath(p11Item.id, "exported");
      assert.equal(p11Resolved, p11LiveMp4);
      assert.equal(
        await readFile(p11LiveMp4, "utf8"),
        "A_COMMITTED_GOOD",
        "P1-1: Recovery after redundant backup unlocks MUST restore A, never replay B",
      );

      // 2) Round-14 P1-2: Corrupt index + unknown preserve: marker .bak; if BOTH marker write and
      // index write fail during recovery, evidence .bak MUST NOT be deleted and restarting after
      // recovery MUST NOT resurrect old exported.mp4 or raw.mp4.
      if (process.platform !== "win32") {
        const p12Dir = join(workDir, "r14-p1-2-unknown-enospc");
        const p12Store = new CaptureLibraryStore({
          baseDir: p12Dir,
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await p12Store.init();
        const p12Item = await p12Store.createVideoItem({
          mediaKind: "video",
          sourceVideoPath: rawSrc,
          sourcePosterPath: posterSrc,
          moveSource: false,
          width: 640,
          height: 360,
          durationMs: 2_000,
          fps: 30,
          codec: "h264",
          hasSystemAudio: false,
          hasMicAudio: false,
        });
        const p12ItemDir = join(p12Dir, "captures", p12Item.id);
        await writeFile(join(p12ItemDir, "exported.mp4"), Buffer.from("A_UNREDACTED"));
        const p12MarkerBak = join(
          p12ItemDir,
          `.exported-invalidated.${clock.nowMs + 5_000}.txU.bak`,
        );
        await writeFile(p12MarkerBak, `preserve:exported.mp4:${clock.nowMs + 5_000}`, "utf8");
        // Corrupt index.json and lock itemDir during first init -> persists unknownCommitItems
        await writeFile(join(p12Dir, "index.json"), "{corrupt", "utf8");
        await chmod(p12ItemDir, 0o000);
        try {
          const p12First = new CaptureLibraryStore({
            baseDir: p12Dir,
            now: () => clock.nowMs + 6_000,
            statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
          });
          // First init rebuilds from disk while itemDir is unreadable; simulate corrupt index
          // rebuild with readable raw.mp4 + unreadable bak by unlocking itemDir and locking bak!
          await chmod(p12ItemDir, 0o755);
          await chmod(p12MarkerBak, 0o000);
          await p12First.init();
          const idxAfterFirst = JSON.parse(await readFile(join(p12Dir, "index.json"), "utf8")) as {
            unknownCommitItems?: string[];
          };
          assert.ok(
            idxAfterFirst.unknownCommitItems?.includes(p12Item.id),
            "P1-2: First init MUST persist unknownCommitItems when unknown marker backup is unreadable",
          );
          // Now unlock bak for reading, but make BOTH itemDir AND baseDir read-only (simulating
          // simultaneous marker write + index.json write failure such as ENOSPC)
          await chmod(p12MarkerBak, 0o444);
          await chmod(p12ItemDir, 0o555);
          await chmod(p12Dir, 0o555);
          assert.equal(await p12First.resolveMediaFilePath(p12Item.id, "exported"), null);
          assert.equal(await p12First.getPrimaryMediaFilePath(p12Item.id), null);
          assert.equal(
            existsSync(p12MarkerBak),
            true,
            "P1-2: Unknown-commit .bak evidence MUST NOT be deleted when both marker and index writes fail",
          );
          // Restore write permissions and restart cleanly
          await chmod(p12Dir, 0o755);
          await chmod(p12ItemDir, 0o755);
          await chmod(p12MarkerBak, 0o644);
          const p12Restarted = new CaptureLibraryStore({
            baseDir: p12Dir,
            now: () => clock.nowMs + 10_000,
            statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
          });
          await p12Restarted.init();
          assert.equal(
            await p12Restarted.resolveMediaFilePath(p12Item.id, "exported"),
            null,
            "P1-2: Restart after failed invalidation write MUST NOT resurrect A_UNREDACTED",
          );
          assert.equal(
            await p12Restarted.getPrimaryMediaFilePath(p12Item.id),
            null,
            "P1-2: Restart after failed invalidation write MUST NOT resurrect raw.mp4",
          );
        } finally {
          await unlockTree(p12Dir);
        }
      }

      // 3) Round-14 P1-3: Default share/drag resolution (variant === undefined) MUST prefer
      // verified library exported.mp4 after restart (never RAW_UNREDACTED), verify external
      // savedPath SHA-256, and fail closed instead of returning V2_UNREDACTED_BYTES or raw.mp4.
      const p13Dir = join(workDir, "r14-p1-3-share-default");
      const p13Store = new CaptureLibraryStore({
        baseDir: p13Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p13Store.init();
      const sV1 = await p13Store.createVideoItem({
        mediaKind: "video",
        sourceVideoPath: rawSrc,
        sourcePosterPath: posterSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      const sV2 = await p13Store.createVideoItem({
        mediaKind: "video",
        sourceVideoPath: rawSrc,
        sourcePosterPath: posterSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      const sV1Doc0 = (await p13Store.getVideoDocument(sV1.id, { strict: true }))!;
      await p13Store.saveVideoDocument(sV1.id, {
        ...sV1Doc0.document,
        effects: [
          {
            id: "r14-redact-1",
            kind: "redact",
            clipId: sV1Doc0.document.clips[0]!.id,
            sourceStartMs: 0,
            sourceEndMs: 2_000,
            enabled: true,
            origin: "manual",
            rect: { x: 0.1, y: 0.1, width: 0.25, height: 0.25 },
            mode: "solid",
            intensity: 16,
          },
        ],
      });
      const sharedExtA = join(workDir, "r14-shared-a.mp4");
      let p13Tag = "V1_REDACTED_BYTES";
      const p13Backend = new MockRecordingBackend();
      p13Backend.startTranscode = (cfg, reqId) => {
        const tag = p13Tag;
        const done = (async () => {
          await writeFile(cfg.outputPath, Buffer.from(tag));
          return {
            type: "done" as const,
            outputPath: cfg.outputPath,
            durationMs: 2_000,
            width: 640,
            height: 360,
            sizeBytes: tag.length,
            format: cfg.format,
          };
        })();
        return {
          jobId: reqId ?? "p13-job",
          onEvent: () => () => undefined,
          cancel: () => undefined,
          done,
        };
      };
      const p13HostCtx = createMockHost();
      p13HostCtx.host.showSaveVideoDialog = async () => sharedExtA;
      const p13Manager = new RecordingManager({
        backend: p13Backend,
        libraryStore: p13Store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: p13HostCtx.host,
        now: () => clock.nowMs,
      });
      assert.equal(
        (await p13Manager.exportVideo({ itemId: sV1.id, preset: "mp4-original", mode: "save" })).ok,
        true,
      );
      // Video 2 overwrites sharedExtA and evicts V1's latestExportedPaths
      p13Tag = "V2_UNREDACTED_BYTES";
      assert.equal(
        (await p13Manager.exportVideo({ itemId: sV2.id, preset: "mp4-original", mode: "save" })).ok,
        true,
      );
      const v1ShareAfterV2Overwrite = await p13Manager.resolveVerifiedVideoMediaPath(
        sV1.id,
        undefined,
      );
      assert.ok(v1ShareAfterV2Overwrite !== null);
      assert.equal(
        await readFile(v1ShareAfterV2Overwrite, "utf8"),
        "V1_REDACTED_BYTES",
        "P1-3: Default share path MUST return V1's verified library export, never V2_UNREDACTED_BYTES",
      );
      // Restart (clears latestExportedPaths) -> default share path MUST still return V1_REDACTED_BYTES (never raw.mp4!)
      const p13RestartedStore = new CaptureLibraryStore({
        baseDir: p13Dir,
        now: () => clock.nowMs + 1_000,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p13RestartedStore.init();
      const p13RestartedMgr = new RecordingManager({
        backend: p13Backend,
        libraryStore: p13RestartedStore,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: createMockHost().host,
        now: () => clock.nowMs + 1_000,
      });
      const v1ShareAfterRestart = await p13RestartedMgr.resolveVerifiedVideoMediaPath(
        sV1.id,
        undefined,
      );
      assert.ok(v1ShareAfterRestart !== null);
      assert.equal(
        await readFile(v1ShareAfterRestart, "utf8"),
        "V1_REDACTED_BYTES",
        "P1-3: After restart, default share path for redacted project MUST return library exported.mp4, never RAW_UNREDACTED",
      );
      // If V1's library copy is removed leaving only overwritten savedPath (V2_UNREDACTED_BYTES),
      // default share path MUST fail closed to null!
      await rm(p13RestartedStore.getExportedTargetPath(sV1.id, ".mp4")!, { force: true });
      assert.equal(
        await p13RestartedMgr.resolveVerifiedVideoMediaPath(sV1.id, undefined),
        null,
        "P1-3: With library export missing and external savedPath overwritten by V2, default share MUST return null",
      );
      p13Manager.dispose();
      p13RestartedMgr.dispose();

      // 4) Round-14 P1-4: Cache-hit copyVideoItem() with valid digest + hash export B (1 redaction)
      // MUST detect concurrent saveVideoDocument(C, 2 redactions) before clipboard delivery and
      // re-export C instead of copying stale B_ONLY_1_REDACTION.
      const p14Dir = join(workDir, "r14-p1-4-cache-hit-race");
      const p14Store = new CaptureLibraryStore({
        baseDir: p14Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p14Store.init();
      const p14Item = await p14Store.createVideoItem({
        mediaKind: "video",
        sourceVideoPath: rawSrc,
        sourcePosterPath: posterSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      const p14Doc0 = (await p14Store.getVideoDocument(p14Item.id, { strict: true }))!;
      const p14DocB = {
        ...p14Doc0.document,
        effects: [
          {
            id: "r14-b",
            kind: "redact" as const,
            clipId: p14Doc0.document.clips[0]!.id,
            sourceStartMs: 0,
            sourceEndMs: 2_000,
            enabled: true,
            origin: "manual" as const,
            rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
            mode: "solid" as const,
            intensity: 16,
          },
        ],
      };
      const p14DocC = {
        ...p14DocB,
        effects: [
          ...p14DocB.effects,
          {
            id: "r14-c",
            kind: "redact" as const,
            clipId: p14Doc0.document.clips[0]!.id,
            sourceStartMs: 0,
            sourceEndMs: 2_000,
            enabled: true,
            origin: "manual" as const,
            rect: { x: 0.5, y: 0.5, width: 0.3, height: 0.3 },
            mode: "solid" as const,
            intensity: 16,
          },
        ],
      };
      await p14Store.saveVideoDocument(p14Item.id, p14DocB);
      let p14Transcodes = 0;
      const p14Copied: string[] = [];
      const p14Backend = new MockRecordingBackend();
      p14Backend.startTranscode = (cfg, reqId) => {
        p14Transcodes += 1;
        const count = cfg.effects?.length ?? 0;
        const payload = count === 2 ? "C_TWO_REDACTIONS" : "B_ONLY_1_REDACTION";
        const done = (async () => {
          await writeFile(cfg.outputPath, Buffer.from(payload));
          return {
            type: "done" as const,
            outputPath: cfg.outputPath,
            durationMs: 2_000,
            width: 640,
            height: 360,
            sizeBytes: payload.length,
            format: cfg.format,
          };
        })();
        return {
          jobId: reqId ?? `p14-job-${p14Transcodes}`,
          onEvent: () => () => undefined,
          cancel: () => undefined,
          done,
        };
      };
      p14Backend.copyFileToClipboard = async (filePath) => {
        p14Copied.push(await readFile(filePath, "utf8"));
        return { ok: true };
      };
      const p14Manager = new RecordingManager({
        backend: p14Backend,
        libraryStore: p14Store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: createMockHost().host,
        now: () => clock.nowMs,
      });
      // First export produces valid digest+hash cached B_ONLY_1_REDACTION
      assert.equal((await p14Manager.copyVideoItem(p14Item.id)).ok, true);
      assert.equal(p14Transcodes, 1);
      assert.equal(p14Copied.at(-1), "B_ONLY_1_REDACTION");

      // Inject concurrent saveVideoDocument(C) during copyVideoItem's pre-check
      let injectedC = false;
      const origP14Resolve = p14Store.resolveMediaFilePath.bind(p14Store);
      p14Store.resolveMediaFilePath = async (id, variant) => {
        if (!injectedC && id === p14Item.id && variant === "exported") {
          injectedC = true;
          await p14Store.saveVideoDocument(p14Item.id, p14DocC);
        }
        return origP14Resolve(id, variant);
      };
      p14Copied.length = 0;
      const p14RaceCopy = await p14Manager.copyVideoItem(p14Item.id);
      assert.equal(p14RaceCopy.ok, true);
      assert.equal(
        p14Transcodes,
        2,
        "P1-4: Cache-hit copy MUST re-transcode when concurrent saveVideoDocument(C) landed",
      );
      assert.equal(
        p14Copied.at(-1),
        "C_TWO_REDACTIONS",
        "P1-4: Clipboard MUST receive C_TWO_REDACTIONS, never stale B_ONLY_1_REDACTION",
      );
      p14Manager.dispose();

      // 5) Round-14 P1-5a (TOCTOU external swap) & P1-5b (missing hash on tampered library file)
      const p15Dir = join(workDir, "r14-p1-5-toctou-and-missing-hash");
      const p15Store = new CaptureLibraryStore({
        baseDir: p15Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p15Store.init();
      const tV1 = await p15Store.createVideoItem({
        mediaKind: "video",
        sourceVideoPath: rawSrc,
        sourcePosterPath: posterSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      const tV2 = await p15Store.createVideoItem({
        mediaKind: "video",
        sourceVideoPath: rawSrc,
        sourcePosterPath: posterSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      const toctouExternal = join(workDir, "toctou-shared.mp4");
      let p15Bytes = "V1_SAFE";
      const p15CopiedBytes: string[] = [];
      const p15Backend = new MockRecordingBackend();
      p15Backend.startTranscode = (cfg, reqId) => {
        const payload = p15Bytes;
        const done = (async () => {
          await writeFile(cfg.outputPath, Buffer.from(payload));
          return {
            type: "done" as const,
            outputPath: cfg.outputPath,
            durationMs: 2_000,
            width: 640,
            height: 360,
            sizeBytes: payload.length,
            format: cfg.format,
          };
        })();
        return {
          jobId: reqId ?? "p15-toctou-job",
          onEvent: () => () => undefined,
          cancel: () => undefined,
          done,
        };
      };
      p15Backend.copyFileToClipboard = async (filePath) => {
        p15CopiedBytes.push(await readFile(filePath, "utf8"));
        return { ok: true };
      };
      const p15HostCtx = createMockHost();
      p15HostCtx.host.showSaveVideoDialog = async () => toctouExternal;
      const p15Manager = new RecordingManager({
        backend: p15Backend,
        libraryStore: p15Store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: p15HostCtx.host,
        now: () => clock.nowMs,
      });
      // Save V1 to toctouExternal, then remove V1's library copy so ONLY external path is cached
      assert.equal(
        (await p15Manager.exportVideo({ itemId: tV1.id, preset: "mp4-original", mode: "save" })).ok,
        true,
      );
      await rm(p15Store.getExportedTargetPath(tV1.id, ".mp4")!, { force: true });
      // During V1's copyVideoItem pre-check, have V2 atomically overwrite toctouExternal
      let swappedByV2 = false;
      const origP15Resolve = p15Store.resolveMediaFilePath.bind(p15Store);
      p15Store.resolveMediaFilePath = async (id, variant) => {
        const res = await origP15Resolve(id, variant);
        if (!swappedByV2 && id === tV1.id && variant === "exported") {
          swappedByV2 = true;
          p15Bytes = "V2_UNREDACTED_BYTES";
          await p15Manager.exportVideo({ itemId: tV2.id, preset: "mp4-original", mode: "save" });
          p15Bytes = "V1_REEXPORTED_SAFE";
        }
        return res;
      };
      p15CopiedBytes.length = 0;
      const v1ToctouCopy = await p15Manager.copyVideoItem(tV1.id);
      assert.equal(v1ToctouCopy.ok, true);
      assert.equal(
        p15CopiedBytes.at(-1),
        "V1_REEXPORTED_SAFE",
        "P1-5a: Concurrent external overwrite MUST NOT let V1 copy V2_UNREDACTED_BYTES",
      );

      // P1-5b: Strip exportedFileHashes for an unedited item and tamper with library exported.mp4
      const idxPath15 = join(p15Dir, "index.json");
      const rawIdx15 = JSON.parse(await readFile(idxPath15, "utf8")) as Record<string, unknown>;
      delete rawIdx15.exportedFileHashes;
      await writeFile(idxPath15, JSON.stringify(rawIdx15, null, 2), "utf8");
      await writeFile(
        p15Store.getExportedTargetPath(tV2.id, ".mp4")!,
        Buffer.from("TAMPERED_LIBRARY_BYTES"),
      );
      const p15Reloaded = new CaptureLibraryStore({
        baseDir: p15Dir,
        now: () => clock.nowMs + 2_000,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p15Reloaded.init();
      p15Bytes = "V2_FRESH_REEXPORT";
      p15CopiedBytes.length = 0;
      const p15ReloadedMgr = new RecordingManager({
        backend: p15Backend,
        libraryStore: p15Reloaded,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: createMockHost().host,
        now: () => clock.nowMs + 2_000,
      });
      assert.equal((await p15ReloadedMgr.copyVideoItem(tV2.id)).ok, true);
      assert.equal(
        p15CopiedBytes.at(-1),
        "V2_FRESH_REEXPORT",
        "P1-5b: Missing exportedFileHash MUST NOT reuse tampered unedited library file",
      );
      p15Manager.dispose();
      p15ReloadedMgr.dispose();

      // 6) Round-14 P1-6: Hybrid V1 document carrying V2 clips/effects, hybrid V2 carrying trim/cuts,
      // and sub-millisecond 0.49ms durations MUST all be rejected.
      const hybridV1 = {
        version: 1,
        source: {
          durationMs: 2_000,
          width: 640,
          height: 360,
          fps: 30,
          codec: "h264",
          hasSystemAudio: false,
          hasMicAudio: false,
          byteSize: 100,
        },
        trim: { startMs: 0, endMs: 2_000 },
        cutSegments: [],
        audio: { mute: false },
        exportPreset: "mp4-original",
        clips: p14DocB.clips,
        effects: p14DocB.effects,
      };
      assert.equal(isVideoProjectDocumentV1(hybridV1), false);
      assert.equal(isValidVideoProjectDocument(hybridV1), false);
      assert.equal(
        isValidVideoProjectDocument({
          ...hybridV1,
          source: { ...hybridV1.source, durationMs: 0.49 },
        }),
        false,
      );
      assert.equal(
        isValidVideoProjectDocument({
          version: 1,
          source: { ...hybridV1.source, durationMs: 0.49 },
          trim: { startMs: 0, endMs: 0 },
          cutSegments: [],
          audio: { mute: false },
          exportPreset: "mp4-original",
        }),
        false,
      );
      const hybridV2 = {
        ...p14DocB,
        trim: { startMs: 0, endMs: 1_000 },
      };
      assert.equal(isVideoProjectDocumentV2(hybridV2), false);
      assert.equal(isValidVideoProjectDocument(hybridV2), false);
      assert.equal(
        isValidVideoProjectDocument({
          ...p14Doc0.document,
          clips: [],
          effects: [],
          source: { ...p14Doc0.document.source, durationMs: 0.49 },
        }),
        false,
      );

      // 7) Round-14 P1-10 & P2-3: Unreadable .discarded probe MUST NOT delete valid recordings;
      // partial rm or tombstone EPERM MUST suppress discarded staging dirs across restarts.
      if (process.platform !== "win32") {
        const p110Dir = join(workDir, "r14-p1-10-tombstone");
        const p110Store = new CaptureLibraryStore({
          baseDir: p110Dir,
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await p110Store.init();
        const validStaging = await p110Store.createStagingSession("valid-keep");
        await writeFile(validStaging.rawVideoPath, Buffer.from("KEEP_VALID_VIDEO"));
        // Create an unreadable .discarded entry (chmod 0o000 -> probeFilePresence returns "unreadable")
        const unreadableMarker = join(validStaging.dirPath, ".discarded");
        await writeFile(unreadableMarker, "x", "utf8");
        await chmod(unreadableMarker, 0o000);
        try {
          const p110Restarted = new CaptureLibraryStore({
            baseDir: p110Dir,
            now: () => clock.nowMs + 1_000,
            statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
          });
          await p110Restarted.init();
          assert.equal(
            existsSync(validStaging.rawVideoPath),
            true,
            "P1-10: init() MUST NOT delete staging raw.mp4 when .discarded probe returns unreadable",
          );
          const listed = await p110Restarted.listRecoverableStagingDirs();
          assert.equal(
            existsSync(validStaging.rawVideoPath),
            true,
            "P1-10: listRecoverableStagingDirs() MUST NOT delete staging raw.mp4 on unreadable tombstone probe",
          );
          assert.equal(
            listed.some((r) => r.id === "valid-keep"),
            true,
          );
        } finally {
          await chmod(unreadableMarker, 0o644).catch(() => undefined);
          await rm(unreadableMarker, { force: true }).catch(() => undefined);
        }

        // P2-3: Read-only discarded staging dir (EACCES on writing .discarded AND deleting raw.mp4)
        // MUST persist discardedStagingIds in index.json and stay hidden after restart!
        const roStaging = await p110Store.createStagingSession("discarded-readonly");
        await writeFile(roStaging.rawVideoPath, Buffer.from("DISCARDED_FOOTAGE"));
        await chmod(roStaging.dirPath, 0o555);
        try {
          assert.equal(await p110Store.discardStagingSession("discarded-readonly"), false);
          assert.equal(
            (await p110Store.listRecoverableStagingDirs()).some(
              (r) => r.id === "discarded-readonly",
            ),
            false,
          );
          // Restart fresh store -> index.json discardedStagingIds keeps discarded footage suppressed
          const p23Restarted = new CaptureLibraryStore({
            baseDir: p110Dir,
            now: () => clock.nowMs + 2_000,
            statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
          });
          await p23Restarted.init();
          assert.equal(
            (await p23Restarted.listRecoverableStagingDirs()).some(
              (r) => r.id === "discarded-readonly",
            ),
            false,
            "P2-3: Discarded staging footage with tombstone write EACCES MUST NOT resurface after restart",
          );
        } finally {
          await unlockTree(roStaging.dirPath);
        }
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("closes Round-14 lifecycle regressions: async kill_failed recovery (P1-7), quit finalization/abort preservation (P1-8), and context-bound clearDiscardConfirm (P2-1)", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-r14-lifecycle-"));
    const clock = { nowMs: Date.parse("2026-12-17T06:30:00.000Z") };
    const regionTarget: RecordingTarget = {
      kind: "region",
      displayId: 1,
      localRect: { x: 100, y: 100, width: 320, height: 240 },
      scaleFactor: 2,
    };

    try {
      // 1) Round-14 P1-7: Async kill_failed (e.g. delayed SIGKILL EPERM) inside
      // releaseStagingAfterForceKill MUST NOT permanently lock isBusy()/startSelection()/quit
      // once the child genuinely exits and backend.reapLingeringProcesses() returns true.
      const p17Store = new CaptureLibraryStore({
        baseDir: join(workDir, "p17-async-kill-fail"),
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p17Store.init();
      let p17ChildAlive = false;
      let p17HandleRef: MockRecordingSessionHandle | null = null;
      const p17BaseBackend = new MockRecordingBackend();
      const origP17Start = p17BaseBackend.startRecording.bind(p17BaseBackend);
      const p17Backend: RecordingBackend = Object.assign(p17BaseBackend, {
        reapLingeringProcesses: async (): Promise<boolean> => !p17ChildAlive,
      });
      p17Backend.startRecording = async (cfg, opts) => {
        const inner = (await origP17Start(cfg, opts)) as MockRecordingSessionHandle;
        if (p17HandleRef === null) {
          p17ChildAlive = true;
          p17HandleRef = inner;
          inner.kill = () => {
            inner.killed = true;
            // Simulate macOS delayed SIGKILL returning EPERM asynchronously while child still runs
            setTimeout(() => {
              inner.emit({
                type: "error",
                code: "kill_failed",
                message: "kill EPERM",
              });
            }, 10);
          };
        }
        return inner;
      };
      const p17Manager = new RecordingManager({
        backend: p17Backend,
        libraryStore: p17Store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: createMockHost().host,
        now: () => clock.nowMs,
      });
      await p17Manager.startSelection();
      const p17Begin = await p17Manager.begin({
        sessionId: p17Manager.getStateSnapshot().sessionId ?? undefined,
        target: regionTarget,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      assert.equal(p17Begin.ok, true);
      // Emit fatal stream error (triggers releaseStagingAfterForceKill without calling finishProcess yet)
      p17HandleRef!.emit({
        type: "error",
        code: "stream_failed",
        message: "stream crashed",
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(p17Manager.isBusy(), true, "P1-7: Must remain busy while child is still alive");

      // Now the child genuinely exits and backend confirms zero lingering processes
      p17ChildAlive = false;
      p17HandleRef!.finishProcess(0);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(
        p17Manager.isBusy(),
        false,
        "P1-7: Confirmed real exit + backend reap MUST clear lingering state even after async kill_failed",
      );
      const nextSel = await p17Manager.startSelection();
      assert.equal(nextSel.ok, true, "P1-7: New recording selection MUST succeed after real exit");
      const quitAfterExit = await p17Manager.flushForQuit(500);
      assert.deepEqual(quitAfterExit, { ok: true, remainingProcesses: false });
      p17Manager.dispose();

      // 2) Round-14 P1-8: flushForQuit() MUST wait for in-flight library finalization using the
      // remaining budget, and if still writing at budget expiry, MUST cancel quit cleanly instead
      // of calling dispose() / allowing app.exit(0) to truncate video.json commit.
      const p18Dir = join(workDir, "p18-quit-finalize");
      const p18Store = new CaptureLibraryStore({
        baseDir: p18Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p18Store.init();
      let releaseCreateVideo: (() => void) | null = null;
      const origCreateVideo = p18Store.createVideoItem.bind(p18Store);
      p18Store.createVideoItem = async (input) => {
        await new Promise<void>((resolve) => {
          releaseCreateVideo = resolve;
        });
        return origCreateVideo(input);
      };
      const p18Backend = new MockRecordingBackend();
      const origP18Start = p18Backend.startRecording.bind(p18Backend);
      p18Backend.startRecording = async (cfg, opts) => {
        const inner = (await origP18Start(cfg, opts)) as MockRecordingSessionHandle;
        inner.sendCommand = async (cmd) => {
          inner.commands.push(cmd);
          if (cmd.type === "stop") {
            await writeFile(cfg.outputPath, Buffer.from("REAL_VIDEO_DATA"));
            await writeFile(cfg.posterPath, Buffer.from("POSTER_DATA"));
            inner.emit({
              type: "stopped",
              sessionId: cfg.sessionId,
              outputPath: cfg.outputPath,
              posterPath: cfg.posterPath,
              durationMs: 2_000,
              width: 640,
              height: 360,
              fps: 30,
              codec: "h264",
              hasSystemAudio: false,
              hasMicAudio: false,
              sizeBytes: 15,
              aborted: false,
            });
            inner.finishProcess(0);
          }
        };
        return inner;
      };
      const p18Manager = new RecordingManager({
        backend: p18Backend,
        libraryStore: p18Store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: createMockHost().host,
        now: () => clock.nowMs,
      });
      await p18Manager.startSelection();
      await p18Manager.begin({
        sessionId: p18Manager.getStateSnapshot().sessionId ?? undefined,
        target: regionTarget,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      // First quit attempt with 180ms budget while createVideoItem is still blocked -> MUST refuse quit!
      const blockedQuit = await p18Manager.flushForQuit(180);
      assert.deepEqual(
        blockedQuit,
        { ok: false, remainingProcesses: true },
        "P1-8: flushForQuit MUST NOT report ok:true while createVideoItem is still in flight",
      );
      assert.equal(p18Manager.isBusy(), true, "P1-8: isBusy() MUST stay true during finalization");
      // Release delayed createVideoItem while a second flushForQuit(800) waits on remaining budget
      setTimeout(() => {
        releaseCreateVideo?.();
      }, 150);
      const cleanQuit = await p18Manager.flushForQuit(800);
      assert.deepEqual(
        cleanQuit,
        { ok: true, remainingProcesses: false },
        "P1-8: flushForQuit MUST succeed cleanly once delayed finalization commits within budget",
      );
      // Verify recording was durably persisted on restart (1 library item, 0 lost)
      const p18Restarted = new CaptureLibraryStore({
        baseDir: p18Dir,
        now: () => clock.nowMs + 5_000,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p18Restarted.init();
      assert.equal(
        p18Restarted.listItems().length,
        1,
        "P1-8: Recording MUST be persisted in library after quit flush completes",
      );
      p18Manager.dispose();

      // 3) Round-14 P2-1: Stale clearDiscardConfirm({ sessionId, expiresAtMs }) MUST NOT clear a
      // newly armed confirmation; only matching sessionId + expiresAtMs clears it.
      const p21Store = new CaptureLibraryStore({
        baseDir: join(workDir, "p21-discard-context"),
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p21Store.init();
      const p21Backend = new MockRecordingBackend();
      const p21Manager = new RecordingManager({
        backend: p21Backend,
        libraryStore: p21Store,
        preferencesStore: new MemoryRecordingPreferencesStore(),
        host: createMockHost().host,
        now: () => clock.nowMs,
      });
      await p21Manager.startSelection();
      await p21Manager.begin({
        sessionId: p21Manager.getStateSnapshot().sessionId ?? undefined,
        target: regionTarget,
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
      });
      p21Backend.lastSession!.emit({
        type: "meter",
        elapsedMs: 5_000,
        bytesWritten: 2048,
        micRms: 0,
        sysRms: 0,
      });
      const sid = p21Manager.getStateSnapshot().sessionId!;
      const arm1 = await p21Manager.discard(false, { armOnly: true });
      assert.equal(arm1.needsConfirm, true);
      const t1 = arm1.confirmExpiresAtMs!;
      // Advance clock past T1 and re-arm confirmation #2 at T2
      clock.nowMs += RECORDING_LIMITS.discardConfirmWindowMs + 500;
      const arm2 = await p21Manager.discard(false, { armOnly: true });
      assert.equal(arm2.needsConfirm, true);
      const t2 = arm2.confirmExpiresAtMs!;
      assert.notEqual(t2, t1);
      // Late timeout/dismiss for old T1, wrong session, or empty context MUST NOT clear T2!
      p21Manager.clearDiscardConfirm({ sessionId: sid, expiresAtMs: t1 });
      p21Manager.clearDiscardConfirm({ sessionId: "other-session", expiresAtMs: t2 });
      p21Manager.clearDiscardConfirm({});
      assert.equal(
        p21Manager.getStateSnapshot().discardConfirmExpiresAtMs,
        t2,
        "P2-1: Stale or mismatched clearDiscardConfirm context MUST NOT wipe newly armed confirmation",
      );
      // Matching context clears T2 cleanly
      p21Manager.clearDiscardConfirm({ sessionId: sid, expiresAtMs: t2 });
      assert.equal(p21Manager.getStateSnapshot().discardConfirmExpiresAtMs, null);
      await p21Manager.discard(true);
      p21Manager.dispose();
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it(
    "closes Round-15 export/copy concurrency, delayed paste, primary hash, Core guards & late-exit cleanup regressions (P1-1..P1-4, P1-11, P2-2, P2-4, P2-5)",
    { timeout: 15_000 },
    async () => {
      const workDir = await mkdtemp(join(tmpdir(), "snap-r15-export-"));
      const clock = { nowMs: Date.parse("2026-12-17T07:00:00.000Z") };
      const rawSrc = join(workDir, "raw-src.mp4");
      const posterSrc = join(workDir, "poster-src.jpg");
      await writeFile(rawSrc, Buffer.from("RAW_UNREDACTED_VIDEO"));
      await writeFile(posterSrc, Buffer.from("POSTER_JPG"));
      const regionTarget: RecordingTarget = {
        kind: "region",
        displayId: 1,
        localRect: { x: 100, y: 100, width: 320, height: 240 },
        scaleFactor: 2,
      };
      const makeVideoOpts = () => ({
        mediaKind: "video" as const,
        sourceVideoPath: rawSrc,
        sourcePosterPath: posterSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264" as const,
        hasSystemAudio: false,
        hasMicAudio: false,
      });

      try {
        // 1) Round-15 P1-1 + P1-3: Concurrent Save-As from video A & video B to the SAME external
        // path MUST hold externalPathLock across library staging, fail closed if first hash read
        // fails, and materialize an immutable private snapshot for delayed OS clipboard paste.
        const p11Store = new CaptureLibraryStore({
          baseDir: join(workDir, "p11-concurrent-saveas"),
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await p11Store.init();
        const itemA = await p11Store.createVideoItem(makeVideoOpts());
        const itemB = await p11Store.createVideoItem(makeVideoOpts());
        const docA0 = await p11Store.getVideoDocument(itemA.id, { strict: true });
        assert.ok(docA0);
        const docARedacted = {
          ...docA0.document,
          effects: [
            makeR15Redact("r1", docA0.document.clips[0]!.id, 0, 1_000, "blur"),
            makeR15Redact("r2", docA0.document.clips[0]!.id, 1_000, 2_000, "mosaic"),
          ],
        };
        await p11Store.saveVideoDocument(itemA.id, docARedacted);

        const sharedExternalPath = join(workDir, "shared-external.mp4");
        const p11Host = createMockHost();
        p11Host.host.showSaveVideoDialog = async () => sharedExternalPath;
        const p11Backend = new MockRecordingBackend();
        const clipboardRecordedPaths: string[] = [];
        p11Backend.copyFileToClipboard = async (filePath) => {
          clipboardRecordedPaths.push(filePath);
          return { ok: true };
        };
        p11Backend.startTranscode = (config, jid) => ({
          jobId: jid ?? "p11-job",
          onEvent: () => () => undefined,
          cancel: () => undefined,
          done: (async () => {
            const payload =
              (config.effects?.length ?? 0) >= 2 ? "C_TWO_REDACTIONS" : "V2_UNREDACTED_BYTES";
            await writeFile(config.outputPath, Buffer.from(payload));
            return {
              type: "done" as const,
              outputPath: config.outputPath,
              durationMs: 2_000,
              width: 640,
              height: 360,
              sizeBytes: payload.length,
              format: config.format,
            };
          })(),
        });

        let stageAEntered!: () => void;
        const stageAGate = new Promise<void>((resolve) => {
          stageAEntered = resolve;
        });
        let releaseStageA!: () => void;
        const stageARelease = new Promise<void>((resolve) => {
          releaseStageA = resolve;
        });
        const origRecordVariant = p11Store.recordExportedVariant.bind(p11Store);
        let interceptedA = false;
        p11Store.recordExportedVariant = async (id, src, opts) => {
          if (id === itemA.id && !interceptedA) {
            interceptedA = true;
            stageAEntered();
            await stageARelease;
          }
          return origRecordVariant(id, src, opts);
        };

        const p11Manager = new RecordingManager({
          backend: p11Backend,
          libraryStore: p11Store,
          preferencesStore: new MemoryRecordingPreferencesStore(),
          host: p11Host.host,
          now: () => clock.nowMs,
        });

        // Start A Save-As to sharedExternalPath and pause inside recordExportedVariant
        const exportAP = p11Manager.exportVideo({
          itemId: itemA.id,
          preset: "mp4-original",
          mode: "save",
        });
        await stageAGate;
        // Launch B Save-As to the SAME sharedExternalPath while A is staging into library
        const exportBP = p11Manager.exportVideo({
          itemId: itemB.id,
          preset: "mp4-original",
          mode: "save",
        });
        // Give B plenty of time to reach withExternalPathLock (it MUST block until A finishes)
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(
          await readFile(sharedExternalPath, "utf8"),
          "C_TWO_REDACTIONS",
          "P1-1: B MUST NOT overwrite sharedExternalPath while A is still staging into library",
        );
        releaseStageA();
        const [resA, resB] = await Promise.all([exportAP, exportBP]);
        assert.equal(resA.ok, true);
        assert.equal(resB.ok, true);
        p11Store.recordExportedVariant = origRecordVariant;

        // Verify A's library copy received A's redacted bytes (NEVER B's unredacted bytes)
        const libPathA = await p11Store.resolveExportedFilePath(itemA.id);
        assert.ok(libPathA);
        assert.equal(await readFile(libPathA, "utf8"), "C_TWO_REDACTIONS");
        assert.equal(await readFile(sharedExternalPath, "utf8"), "V2_UNREDACTED_BYTES");

        // Also verify recordExportedVariant rejects mismatched fileHash (external tampering during stage)
        const tamperedSrc = join(workDir, "tampered-src.mp4");
        await writeFile(tamperedSrc, Buffer.from("TAMPERED_BYTES"));
        await assert.rejects(
          p11Store.recordExportedVariant(itemA.id, tamperedSrc, {
            mediaKind: "video",
            moveSource: false,
            fileHash: "0".repeat(64),
          }),
          /发生变更/,
        );

        // P1-3: Delayed clipboard paste after external Save-As is later overwritten by video B.
        const resA2 = await p11Manager.exportVideo({
          itemId: itemA.id,
          preset: "mp4-original",
          mode: "save",
        });
        assert.equal(resA2.ok, true);
        await rm(libPathA, { force: true });
        clipboardRecordedPaths.length = 0;
        const copyARes = await p11Manager.copyVideoItem(itemA.id);
        assert.equal(copyARes.ok, true);
        assert.equal(clipboardRecordedPaths.length, 1);
        const pastedPath = clipboardRecordedPaths[0]!;
        assert.notEqual(
          pastedPath,
          sharedExternalPath,
          "P1-3: Clipboard path MUST point to an isolated immutable snapshot, not shared external Save-As path",
        );
        // Now video B overwrites sharedExternalPath with unredacted bytes BEFORE user pastes
        const resB2 = await p11Manager.exportVideo({
          itemId: itemB.id,
          preset: "mp4-original",
          mode: "save",
        });
        assert.equal(resB2.ok, true);
        assert.equal(await readFile(sharedExternalPath, "utf8"), "V2_UNREDACTED_BYTES");
        // Delayed paste reads the clipboard file path -> MUST still contain A's redacted bytes!
        assert.equal(
          await readFile(pastedPath, "utf8"),
          "C_TWO_REDACTIONS",
          "P1-3: Delayed clipboard paste MUST still yield A's redacted bytes after B overwrites shared path",
        );
        p11Manager.dispose();

        // 2) Round-15 P1-2: Saving new redaction C while transcode B is in flight (`await job.done`)
        // MUST abort stale B commit (`staleDocument: true`) and retry with C in copyVideoItem().
        const p12Store = new CaptureLibraryStore({
          baseDir: join(workDir, "p12-transcode-save-race"),
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await p12Store.init();
        const item12 = await p12Store.createVideoItem(makeVideoOpts());
        const doc12Base = (await p12Store.getVideoDocument(item12.id, { strict: true }))!.document;
        const doc12B = {
          ...doc12Base,
          effects: [makeR15Redact("red-b", doc12Base.clips[0]!.id, 0, 1_000, "blur")],
        };
        const doc12C = {
          ...doc12B,
          effects: [
            ...doc12B.effects,
            makeR15Redact("red-c", doc12Base.clips[0]!.id, 1_000, 2_000, "mosaic"),
          ],
        };
        await p12Store.saveVideoDocument(item12.id, doc12B);

        const p12Backend = new MockRecordingBackend();
        let transcodeBStarted!: () => void;
        const transcodeBGate = new Promise<void>((resolve) => {
          transcodeBStarted = resolve;
        });
        let releaseTranscodeB!: () => void;
        const transcodeBRelease = new Promise<void>((resolve) => {
          releaseTranscodeB = resolve;
        });
        let transcodeCalls = 0;
        const copiedBytes12: string[] = [];
        p12Backend.startTranscode = (config, jid) => {
          transcodeCalls += 1;
          const callIndex = transcodeCalls;
          return {
            jobId: jid ?? `p12-job-${callIndex}`,
            onEvent: () => () => undefined,
            cancel: () => undefined,
            done: (async () => {
              if (callIndex === 1) {
                transcodeBStarted();
                await transcodeBRelease;
              }
              const tag =
                (config.effects?.length ?? 0) >= 2 ? "C_TWO_REDACTIONS" : "B_ONLY_1_REDACTION";
              await writeFile(config.outputPath, Buffer.from(tag));
              return {
                type: "done" as const,
                outputPath: config.outputPath,
                durationMs: 2_000,
                width: 640,
                height: 360,
                sizeBytes: tag.length,
                format: config.format,
              };
            })(),
          };
        };
        p12Backend.copyFileToClipboard = async (filePath) => {
          copiedBytes12.push(await readFile(filePath, "utf8"));
          return { ok: true };
        };
        const p12Manager = new RecordingManager({
          backend: p12Backend,
          libraryStore: p12Store,
          preferencesStore: new MemoryRecordingPreferencesStore(),
          host: createMockHost().host,
          now: () => clock.nowMs,
        });

        const copy12P = p12Manager.copyVideoItem(item12.id);
        await transcodeBGate;
        // Save C (2 redactions) WHILE transcode B is still running!
        await p12Store.saveVideoDocument(item12.id, doc12C);
        releaseTranscodeB();
        const copy12Res = await copy12P;
        assert.equal(copy12Res.ok, true);
        assert.equal(transcodeCalls, 2, "P1-2: Stale B MUST be discarded and retried with C");
        assert.deepEqual(
          copiedBytes12,
          ["C_TWO_REDACTIONS"],
          "P1-2: Clipboard MUST receive ONLY C_TWO_REDACTIONS, never stale B_ONLY_1_REDACTION",
        );
        p12Manager.dispose();

        // 3) Round-15 P1-4 + P2-4: Explicit `primary` variant MUST verify hash when primaryPath
        // resolves to a pinned/preserved `exported.mp4`, AND speed-only edited videos MUST resolve
        // via default `variant = undefined`.
        const p14Store = new CaptureLibraryStore({
          baseDir: join(workDir, "p14-primary-hash"),
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await p14Store.init();
        const item14 = await p14Store.createVideoItem(makeVideoOpts());
        const p14Backend = new MockRecordingBackend();
        p14Backend.startTranscode = (config, jid) => ({
          jobId: jid ?? "p14-job",
          onEvent: () => () => undefined,
          cancel: () => undefined,
          done: (async () => {
            await writeFile(config.outputPath, Buffer.from("GOOD_EXPORTED_MP4"));
            return {
              type: "done" as const,
              outputPath: config.outputPath,
              durationMs: 2_000,
              width: 640,
              height: 360,
              sizeBytes: 17,
              format: config.format,
            };
          })(),
        });
        const p14Manager = new RecordingManager({
          backend: p14Backend,
          libraryStore: p14Store,
          preferencesStore: new MemoryRecordingPreferencesStore(),
          host: createMockHost().host,
          now: () => clock.nowMs,
        });
        // Export unedited MP4 (creates library exported.mp4 with stored digest + hash)
        const exp14 = await p14Manager.exportVideo({
          itemId: item14.id,
          preset: "mp4-original",
          mode: "copy",
        });
        assert.equal(exp14.ok, true);
        const item14Dir = join(workDir, "p14-primary-hash", "captures", item14.id);
        const exp14Path = join(item14Dir, "exported.mp4");
        // Pin exported.mp4 via preserve: marker (making getPrimaryMediaFilePath return exported.mp4)
        await writeFile(
          join(item14Dir, ".exported-invalidated"),
          `preserve:exported.mp4:${clock.nowMs + 500}`,
          "utf8",
        );
        // Tamper with exported.mp4 bytes
        await writeFile(exp14Path, Buffer.from("BAD_BYTES"));
        assert.equal(await p14Manager.resolveVerifiedVideoMediaPath(item14.id), null);
        assert.equal(await p14Manager.resolveVerifiedVideoMediaPath(item14.id, "exported"), null);
        assert.equal(
          await p14Manager.resolveVerifiedVideoMediaPath(item14.id, "primary"),
          null,
          "P1-4: Explicit 'primary' variant MUST verify hash when primaryPath resolves to exported.mp4",
        );

        // P2-4: Speed-only edited video resolves cleanly via default variant (undefined)
        const item14Speed = await p14Store.createVideoItem(makeVideoOpts());
        const speedDoc = (await p14Store.getVideoDocument(item14Speed.id, { strict: true }))!
          .document;
        await p14Store.saveVideoDocument(item14Speed.id, {
          ...speedDoc,
          clips: [{ ...speedDoc.clips[0]!, speed: 1.5 }],
        });
        const expSpeed = await p14Manager.exportVideo({
          itemId: item14Speed.id,
          preset: "mp4-original",
          mode: "copy",
        });
        assert.equal(expSpeed.ok, true);
        const resolvedDefaultSpeed = await p14Manager.resolveVerifiedVideoMediaPath(item14Speed.id);
        assert.ok(
          resolvedDefaultSpeed && resolvedDefaultSpeed.endsWith("exported.mp4"),
          "P2-4: Speed-only edited video MUST resolve to verified exported.mp4 via default variant",
        );
        assert.equal(
          await p14Manager.resolveVerifiedVideoMediaPath(item14Speed.id, "primary"),
          null,
        );
        p14Manager.dispose();

        // 4) Round-15 P1-11 + P2-5: Core V1/V2 guards AND storage validator MUST reject sub-ms
        // (0.49ms) documents and positive-duration empty timelines (V1 all-cut, V2 clips: []).
        const baseV1SubMs = {
          version: 1,
          source: { durationMs: 0.49, width: 640, height: 360, fps: 30, hasAudio: false },
          trim: { startMs: 0, endMs: 0.49 },
          cutSegments: [],
          audio: { mute: false },
        };
        const baseV2SubMs = {
          ...doc12Base,
          source: { ...doc12Base.source, durationMs: 0.49 },
          clips: [{ ...doc12Base.clips[0]!, sourceStartMs: 0, sourceEndMs: 0.49 }],
          effects: [],
        };
        assert.equal(
          isVideoProjectDocumentV1(baseV1SubMs),
          false,
          "P2-5: Core isVideoProjectDocumentV1 MUST reject 0.49ms sub-millisecond duration",
        );
        assert.equal(
          isVideoProjectDocumentV2(baseV2SubMs),
          false,
          "P2-5: Core isVideoProjectDocumentV2 MUST reject 0.49ms sub-millisecond duration",
        );
        const v1AllCut = {
          version: 1,
          source: { durationMs: 2_000, width: 640, height: 360, fps: 30, hasAudio: false },
          trim: { startMs: 0, endMs: 2_000 },
          cutSegments: [{ startMs: 0, endMs: 2_000 }],
          audio: { mute: false },
        };
        const v2EmptyClips = {
          ...doc12Base,
          clips: [],
          effects: [],
        };
        assert.equal(
          isVideoProjectDocumentV1(v1AllCut),
          false,
          "P1-11: Core V1 guard rejects all-cut",
        );
        assert.equal(
          isValidVideoProjectDocument(v1AllCut),
          false,
          "P1-11: Storage rejects V1 all-cut",
        );
        assert.equal(
          isVideoProjectDocumentV2(v2EmptyClips),
          false,
          "P1-11: Core V2 guard rejects []",
        );
        assert.equal(
          isValidVideoProjectDocument(v2EmptyClips),
          false,
          "P1-11: Storage rejects V2 clips: []",
        );

        // 5) Round-15 P2-2: Late-exit async staging cleanup MUST keep isBusy()=true and block
        // flushForQuit() (without calling dispose()) until discardStagingSession completes.
        const p22Store = new CaptureLibraryStore({
          baseDir: join(workDir, "p22-late-cleanup"),
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await p22Store.init();
        let discardEntered!: () => void;
        const discardEnteredGate = new Promise<void>((resolve) => {
          discardEntered = resolve;
        });
        let releaseDiscard!: () => void;
        const discardReleaseGate = new Promise<void>((resolve) => {
          releaseDiscard = resolve;
        });
        const origDiscardStaging = p22Store.discardStagingSession.bind(p22Store);
        let blockNextDiscard = false;
        p22Store.discardStagingSession = async (stagingId, opts) => {
          if (blockNextDiscard) {
            blockNextDiscard = false;
            discardEntered();
            await discardReleaseGate;
          }
          return origDiscardStaging(stagingId, opts);
        };

        let releaseLateExit!: (info: {
          readonly code: number | null;
          readonly signal: NodeJS.Signals | null;
        }) => void;
        let p22ChildAlive = false;
        const p22Backend: RecordingBackend = Object.assign(new MockRecordingBackend(), {
          reapLingeringProcesses: async (): Promise<boolean> => !p22ChildAlive,
        });
        const origP22Start = p22Backend.startRecording.bind(p22Backend);
        let p22HandleRef: MockRecordingSessionHandle | null = null;
        p22Backend.startRecording = async (cfg, opts) => {
          p22ChildAlive = true;
          const inner = (await origP22Start(cfg, opts)) as MockRecordingSessionHandle;
          p22HandleRef = inner;
          const exitPromise = new Promise<{
            readonly code: number | null;
            readonly signal: NodeJS.Signals | null;
          }>((resolve) => {
            releaseLateExit = resolve;
          });
          inner.waitForExit = () => exitPromise;
          inner.sendCommand = async () => undefined;
          inner.kill = () => undefined;
          return inner;
        };
        const p22Manager = new RecordingManager({
          backend: p22Backend,
          libraryStore: p22Store,
          preferencesStore: new MemoryRecordingPreferencesStore(),
          host: createMockHost().host,
          now: () => clock.nowMs,
        });
        await p22Manager.startSelection();
        const p22Begin = await p22Manager.begin({
          sessionId: p22Manager.getStateSnapshot().sessionId ?? undefined,
          target: regionTarget,
          format: "mp4",
          fps: 30,
          countdownSeconds: 0,
          audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
        });
        assert.equal(p22Begin.ok, true);
        // Emit aborted `stopped` while process has NOT exited yet -> registers lingering session
        // with `{ discardStagingOnExit: true, autoReapOnExit: true }`.
        p22HandleRef!.emit({
          type: "stopped",
          sessionId: p22HandleRef!.sessionId,
          outputPath: rawSrc,
          posterPath: posterSrc,
          durationMs: 0,
          width: 640,
          height: 360,
          fps: 30,
          codec: "h264",
          sizeBytes: 0,
          hasSystemAudio: false,
          hasMicAudio: false,
          aborted: true,
        });
        // Round-16 P2-3: Explicitly wait until the 1500ms+300ms exit grace window finishes and the
        // session transitions out of `finalizing` into `idle` with `lingeringSessions` registered.
        await waitForCondition(() => p22Manager.getStateSnapshot().phase === "idle", 4_000);
        assert.equal(
          p22Manager.isBusy(),
          true,
          "P2-3: Manager MUST enter idle phase while keeping lingeringSessions active",
        );

        // Now child exits late and enters blocked discardStagingSession!
        blockNextDiscard = true;
        p22ChildAlive = false;
        releaseLateExit({ code: 0, signal: null });
        await discardEnteredGate;

        assert.equal(
          p22Manager.isBusy(),
          true,
          "P2-2: Manager MUST remain busy while late-exit staging cleanup is still running",
        );
        const blockedQuit = await p22Manager.flushForQuit(60);
        assert.deepEqual(
          blockedQuit,
          { ok: false, remainingProcesses: true },
          "P2-2: flushForQuit() MUST cancel quit while late-exit staging cleanup is still blocked",
        );
        // Release blocked staging cleanup -> manager becomes idle and quit succeeds
        releaseDiscard();
        await new Promise((r) => setTimeout(r, 25));
        assert.equal(p22Manager.isBusy(), false);
        const cleanQuit = await p22Manager.flushForQuit(200);
        assert.deepEqual(cleanQuit, { ok: true, remainingProcesses: false });
        p22Manager.dispose();
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    },
  );

  it("closes Round-15 storage legacy-backup, corrupt-rebuild, clock-rollback, symlink & index-guard regressions (P1-5..P1-9, P2-1)", async () => {
    if (process.platform === "win32") return;
    const workDir = await mkdtemp(join(tmpdir(), "snap-r15-storage-"));
    const clock = { nowMs: Date.parse("2026-12-17T07:30:00.000Z") };
    const rawSrc = join(workDir, "raw-src.mp4");
    const posterSrc = join(workDir, "poster-src.jpg");
    const cleanSrc = join(workDir, "clean-a.mp4");
    await writeFile(rawSrc, Buffer.from("RAW_VIDEO_SRC"));
    await writeFile(posterSrc, Buffer.from("POSTER_JPG"));
    await writeFile(cleanSrc, Buffer.from("LIVE_EXPORT_BYTES"));
    const makeVideoOpts = () => ({
      mediaKind: "video" as const,
      sourceVideoPath: rawSrc,
      sourcePosterPath: posterSrc,
      moveSource: false,
      width: 640,
      height: 360,
      durationMs: 2_000,
      fps: 30,
      codec: "h264" as const,
      hasSystemAudio: false,
      hasMicAudio: false,
    });

    try {
      // 1) Round-15 P1-5: Legacy untimestamped multiple backups (both file & marker)
      const p15Dir = join(workDir, "p15-legacy-bak");
      const p15Store = new CaptureLibraryStore({
        baseDir: p15Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p15Store.init();
      const item15 = await p15Store.createVideoItem(makeVideoOpts());
      await p15Store.recordExportedVariant(item15.id, cleanSrc, {
        mediaKind: "video",
        moveSource: false,
      });
      const item15Dir = join(p15Dir, "captures", item15.id);
      const liveExp15 = join(item15Dir, "exported.mp4");
      const legacyBakA = join(item15Dir, ".exported.mp4.legacy-a.bak");
      const legacyBakB = join(item15Dir, ".exported.mp4.legacy-b.bak");
      await writeFile(legacyBakA, Buffer.from("LEGACY_A_OLDER"));
      await writeFile(legacyBakB, Buffer.from("LEGACY_B_NEWER_BAD"));
      await utimes(legacyBakA, new Date(clock.nowMs - 5_000), new Date(clock.nowMs - 5_000));
      await utimes(legacyBakB, new Date(clock.nowMs - 1_000), new Date(clock.nowMs - 1_000));

      // Case 1a: Live file missing + 2 legacy untimestamped backups -> fail closed!
      await rm(liveExp15, { force: true });
      const p15RestartMissing = new CaptureLibraryStore({
        baseDir: p15Dir,
        now: () => clock.nowMs + 1_000,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p15RestartMissing.init();
      assert.equal(existsSync(liveExp15), false, "P1-5: MUST NOT restore ambiguous legacy .bak");
      assert.equal(existsSync(legacyBakA), true, "P1-5: MUST keep legacyBakA intact");
      assert.equal(existsSync(legacyBakB), true, "P1-5: MUST keep legacyBakB intact");
      assert.equal(await p15RestartMissing.resolveExportedFilePath(item15.id), null);

      // Case 1b: Live file exists + deleting newer B fails (non-empty dir -> EISDIR while A IS
      // deletable!) -> cleanup MUST try B first and stop immediately so A is NOT deleted!
      await writeFile(liveExp15, Buffer.from("LIVE_EXPORT_BYTES"));
      await rm(legacyBakB, { force: true });
      await mkdir(legacyBakB, { recursive: true });
      await writeFile(join(legacyBakB, "lock"), Buffer.from("busy"));
      await utimes(legacyBakA, new Date(clock.nowMs - 5_000), new Date(clock.nowMs - 5_000));
      await utimes(legacyBakB, new Date(clock.nowMs - 1_000), new Date(clock.nowMs - 1_000));
      const p15RestartLiveFailB = new CaptureLibraryStore({
        baseDir: p15Dir,
        now: () => clock.nowMs + 2_000,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p15RestartLiveFailB.init();
      assert.equal(
        existsSync(legacyBakA),
        true,
        "P1-5: MUST NOT delete deletable A after failing to remove newer B",
      );
      assert.equal(existsSync(legacyBakB), true);
      await rm(legacyBakA, { recursive: true, force: true });
      await rm(legacyBakB, { recursive: true, force: true });

      // Case 1c: Multiple legacy untimestamped marker backups (live missing -> fail closed;
      // live present + B delete fails -> A preserved)
      const markerBakA = join(item15Dir, ".exported-invalidated.legacy-a.bak");
      const markerBakB = join(item15Dir, ".exported-invalidated.legacy-b.bak");
      await writeFile(markerBakA, `invalidated:${clock.nowMs - 4_000}`, "utf8");
      await writeFile(markerBakB, `preserve:exported.mp4:${clock.nowMs - 2_000}`, "utf8");
      await utimes(markerBakA, new Date(clock.nowMs - 4_000), new Date(clock.nowMs - 4_000));
      await utimes(markerBakB, new Date(clock.nowMs - 2_000), new Date(clock.nowMs - 2_000));
      const p15RestartMarkers = new CaptureLibraryStore({
        baseDir: p15Dir,
        now: () => clock.nowMs + 3_000,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p15RestartMarkers.init();
      assert.equal(
        existsSync(join(item15Dir, ".exported-invalidated")),
        false,
        "P1-5: MUST NOT replay ambiguous legacy marker backup B",
      );
      assert.equal(existsSync(markerBakA), true);
      assert.equal(existsSync(markerBakB), true);
      assert.equal(await p15RestartMarkers.resolveExportedFilePath(item15.id), null);

      // Live marker exists + markerBakB fails delete -> markerBakA MUST stay intact!
      await writeFile(
        join(item15Dir, ".exported-invalidated"),
        `invalidated:${clock.nowMs}`,
        "utf8",
      );
      await rm(markerBakB, { force: true });
      await mkdir(markerBakB, { recursive: true });
      await writeFile(join(markerBakB, "lock"), Buffer.from("busy"));
      await utimes(markerBakA, new Date(clock.nowMs - 4_000), new Date(clock.nowMs - 4_000));
      await utimes(markerBakB, new Date(clock.nowMs - 1_000), new Date(clock.nowMs - 1_000));
      const p15RestartLiveMarkerFailB = new CaptureLibraryStore({
        baseDir: p15Dir,
        now: () => clock.nowMs + 3_500,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p15RestartLiveMarkerFailB.init();
      assert.equal(
        existsSync(markerBakA),
        true,
        "P1-5: MUST NOT delete older markerBakA when newer markerBakB deletion fails",
      );
      await rm(markerBakA, { recursive: true, force: true });
      await rm(markerBakB, { recursive: true, force: true });

      // 2) Round-15 P1-6: Corrupt index double-fail -> restart with ENOENT index.json rebuilds!
      const p16Dir = join(workDir, "p16-corrupt-enoent");
      const p16Store = new CaptureLibraryStore({
        baseDir: p16Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p16Store.init();
      const item16 = await p16Store.createVideoItem(makeVideoOpts());
      await p16Store.recordExportedVariant(item16.id, cleanSrc, {
        mediaKind: "video",
        moveSource: false,
      });
      const item16Dir = join(p16Dir, "captures", item16.id);
      const unknownBak16 = join(item16Dir, ".exported.mp4.1700000000000.u1.bak");
      await writeFile(unknownBak16, Buffer.from("STALE_UNREDACTED_A"));
      await rename(join(p16Dir, "index.json"), join(p16Dir, `index.json.corrupt.${clock.nowMs}`));
      const p16Recovered = new CaptureLibraryStore({
        baseDir: p16Dir,
        now: () => clock.nowMs + 5_000,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p16Recovered.init();
      assert.equal(
        p16Recovered.listItems().length,
        1,
        "P1-6: MUST rebuild item when index.json is ENOENT",
      );
      assert.equal(
        existsSync(join(p16Dir, "index.json")),
        true,
        "P1-6: MUST persist rebuilt index.json",
      );
      assert.equal(
        existsSync(join(item16Dir, ".exported-invalidated")),
        true,
        "P1-6: MUST persist .exported-invalidated after ENOENT rebuild",
      );
      assert.equal(
        existsSync(unknownBak16),
        false,
        "P1-6: MUST clean unknown .bak once invalidated",
      );
      assert.equal(await p16Recovered.resolveExportedFilePath(item16.id), null);

      // 3) Round-15 P1-7: Clock rollback behind existing disk `preserve:exported.mp4:<futureTs>`
      const p17Dir = join(workDir, "p17-clock-rollback");
      const p17Store = new CaptureLibraryStore({
        baseDir: p17Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p17Store.init();
      const item17 = await p17Store.createVideoItem(makeVideoOpts());
      await p17Store.recordExportedVariant(item17.id, cleanSrc, {
        mediaKind: "video",
        moveSource: false,
      });
      const item17Dir = join(p17Dir, "captures", item17.id);
      const futurePreserveTs = clock.nowMs + 10_000;
      const marker17Path = join(item17Dir, ".exported-invalidated");
      await writeFile(marker17Path, `preserve:exported.mp4:${futurePreserveTs}`, "utf8");
      await writeFile(
        join(item17Dir, ".exported.gif.1700000000001.u2.bak"),
        Buffer.from("GIF_BAK"),
      );
      const idx17Raw = JSON.parse(await readFile(join(p17Dir, "index.json"), "utf8")) as Record<
        string,
        unknown
      >;
      idx17Raw.unknownCommitItems = [item17.id];
      await writeFile(join(p17Dir, "index.json"), JSON.stringify(idx17Raw, null, 2), "utf8");
      await chmod(item17Dir, 0o555);
      try {
        const p17RolledBack = new CaptureLibraryStore({
          baseDir: p17Dir,
          now: () => futurePreserveTs - 2_000,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await p17RolledBack.init();
        const persistedIdx17 = JSON.parse(await readFile(join(p17Dir, "index.json"), "utf8")) as {
          readonly invalidatedExports?: Readonly<Record<string, number>>;
        };
        assert.ok(
          (persistedIdx17.invalidatedExports?.[item17.id] ?? 0) > futurePreserveTs,
          `P1-7: Persisted invalidation timestamp MUST exceed future disk preserve marker (${futurePreserveTs})`,
        );
        assert.equal(
          await p17RolledBack.resolveExportedFilePath(item17.id),
          null,
          "P1-7: Unknown-commit invalidation MUST override future disk preserve: marker",
        );
      } finally {
        await chmod(item17Dir, 0o755);
      }
      // Now remove the unknown .bak and clear unknownCommitItems while keeping the future disk
      // `preserve:exported.mp4:<futureTs>` marker intact, then restart with clock still rolled back:
      // index.json's invalidation timestamp (> futurePreserveTs) MUST still defeat the stale preserve:!
      await rm(join(item17Dir, ".exported.gif.1700000000001.u2.bak"), { force: true });
      const idx17After = JSON.parse(await readFile(join(p17Dir, "index.json"), "utf8")) as Record<
        string,
        unknown
      >;
      idx17After.unknownCommitItems = [];
      await writeFile(join(p17Dir, "index.json"), JSON.stringify(idx17After, null, 2), "utf8");
      const p17AfterCleanup = new CaptureLibraryStore({
        baseDir: p17Dir,
        now: () => futurePreserveTs - 2_000,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p17AfterCleanup.init();
      assert.equal(
        await p17AfterCleanup.resolveExportedFilePath(item17.id),
        null,
        "P1-7: Stale future disk preserve: marker MUST NOT win after unknown .bak is cleaned",
      );
      const primary17 = await p17AfterCleanup.getPrimaryMediaFilePath(item17.id);
      assert.equal(
        primary17,
        null,
        `P1-7: Full invalidation MUST fail closed (null) instead of returning stale preserved exported.mp4, got ${primary17}`,
      );

      // 4) Round-15 P1-8: Symlinked staging directory & symlinked `.discarded` safety
      const p18Dir = join(workDir, "p18-symlink-staging");
      const victimDir = join(workDir, "p18-victim-outside");
      await mkdir(victimDir, { recursive: true });
      const victimFile = join(victimDir, "precious.txt");
      await writeFile(victimFile, "DO_NOT_DELETE_ME", "utf8");
      const p18Store = new CaptureLibraryStore({
        baseDir: p18Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p18Store.init();
      const symlinkStagingPath = join(p18Dir, ".staging", "symlink-staging");
      await symlink(victimDir, symlinkStagingPath);
      const removedLink = await p18Store.discardStagingSession("symlink-staging");
      assert.equal(removedLink, true);
      assert.equal(
        await lstat(symlinkStagingPath).then(
          () => true,
          () => false,
        ),
        false,
        "P1-8: Symlink itself should be unlinked",
      );
      assert.equal(
        await readFile(victimFile, "utf8"),
        "DO_NOT_DELETE_ME",
        "P1-8: Symlink target contents MUST remain completely untouched",
      );
      const realStaging18 = await p18Store.createStagingSession("real-with-symlink-marker");
      await writeFile(realStaging18.rawVideoPath, Buffer.from("REAL_STAGING_BYTES"));
      await symlink(victimFile, join(realStaging18.dirPath, ".discarded"));
      await p18Store.discardStagingSession("real-with-symlink-marker");
      assert.equal(
        await readFile(victimFile, "utf8"),
        "DO_NOT_DELETE_ME",
        "P1-8: Symlinked .discarded MUST NOT overwrite or truncate external target file",
      );

      // 5) Round-15 P1-9: Unreadable `index.json` + `discardStagingSession()` MUST NEVER overwrite index
      const p19Dir = join(workDir, "p19-unreadable-index");
      const p19Store = new CaptureLibraryStore({
        baseDir: p19Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p19Store.init();
      await p19Store.createVideoItem(makeVideoOpts());
      const staging19 = await p19Store.createStagingSession("ro-staging-19");
      await writeFile(staging19.rawVideoPath, Buffer.from("DISCARD_19"));
      const index19Path = join(p19Dir, "index.json");
      await chmod(staging19.dirPath, 0o555);
      await chmod(index19Path, 0o000);
      try {
        const p19Reloaded = new CaptureLibraryStore({
          baseDir: p19Dir,
          now: () => clock.nowMs + 1_000,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await p19Reloaded.init();
        await p19Reloaded.discardStagingSession("ro-staging-19");
      } finally {
        await chmod(index19Path, 0o644);
        await chmod(staging19.dirPath, 0o755);
      }
      const p19Verified = new CaptureLibraryStore({
        baseDir: p19Dir,
        now: () => clock.nowMs + 2_000,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p19Verified.init();
      assert.equal(
        p19Verified.listItems().length,
        1,
        "P1-9: Unreadable index.json MUST NOT be overwritten with 0 items by discardStagingSession()",
      );
      assert.equal(
        (await p19Verified.listRecoverableStagingDirs()).some((r) => r.id === "ro-staging-19"),
        false,
        "P1-9 + P2-1: Sibling discard marker MUST still suppress ro-staging-19 after restart",
      );

      // 6) Round-15 P2-1: Double-fail discard + unreadable retry discard
      const p21Dir = join(workDir, "p21-double-fail-discard");
      const p21Store = new CaptureLibraryStore({
        baseDir: p21Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p21Store.init();
      const staging21 = await p21Store.createStagingSession("double-fail-21");
      await writeFile(staging21.rawVideoPath, Buffer.from("DISCARD_21"));
      await chmod(staging21.dirPath, 0o555);
      await chmod(p21Dir, 0o555);
      try {
        assert.equal(await p21Store.discardStagingSession("double-fail-21"), false);
      } finally {
        await chmod(p21Dir, 0o755);
      }
      const stagingRoot21 = join(p21Dir, ".staging");
      await chmod(stagingRoot21, 0o000);
      try {
        assert.equal(await p21Store.discardStagingSession("double-fail-21"), false);
      } finally {
        await chmod(stagingRoot21, 0o755);
        await chmod(staging21.dirPath, 0o755);
      }
      const p21Restarted = new CaptureLibraryStore({
        baseDir: p21Dir,
        now: () => clock.nowMs + 3_000,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p21Restarted.init();
      assert.equal(
        (await p21Restarted.listRecoverableStagingDirs()).some((r) => r.id === "double-fail-21"),
        false,
        "P2-1: Double-fail discard + unreadable retry MUST NEVER resurrect discarded footage",
      );
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it(
    "closes Round-16 manager clipboard lock, immutable library snapshot, cache pruning, symlink Save-As lock, primary symlink bypass, quit budget & Studio speed reopen (P1-2..P1-6, P2-2, P2-5)",
    { timeout: 15_000 },
    async () => {
      const workDir = await mkdtemp(join(tmpdir(), "snap-r16-manager-"));
      const clock = { nowMs: Date.parse("2026-12-17T08:00:00.000Z") };
      const rawSrc = join(workDir, "raw-src.mp4");
      const posterSrc = join(workDir, "poster-src.jpg");
      await writeFile(rawSrc, Buffer.from("RAW_UNREDACTED_BYTES"));
      await writeFile(posterSrc, Buffer.from("POSTER_BYTES"));
      const regionTarget: RecordingTarget = {
        kind: "region",
        displayId: 1,
        localRect: { x: 100, y: 100, width: 320, height: 240 },
        scaleFactor: 2,
      };
      const makeVideoOpts = () => ({
        mediaKind: "video" as const,
        sourceVideoPath: rawSrc,
        sourcePosterPath: posterSrc,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264" as const,
        hasSystemAudio: false,
        hasMicAudio: false,
      });

      try {
        // 1) Round-16 P1-2 & P1-3: Clipboard write runs INSIDE itemLock (cannot race saveVideoDocument)
        // AND materializes an immutable snapshot even for in-library exports (safe for delayed paste).
        const p12Base = join(workDir, "p12-lib");
        const p12Store = new CaptureLibraryStore({
          baseDir: p12Base,
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await p12Store.init();
        const p12Item = await p12Store.createVideoItem(makeVideoOpts());
        const docB = (await p12Store.getVideoDocument(p12Item.id, { strict: true }))!.document;
        const redactedDocB = {
          ...docB,
          effects: [
            {
              id: "red-b",
              kind: "redact" as const,
              clipId: docB.clips[0]!.id,
              sourceStartMs: 0,
              sourceEndMs: 2_000,
              enabled: true,
              origin: "manual" as const,
              rect: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 },
              mode: "solid" as const,
              intensity: 12,
            },
          ],
        };
        await p12Store.saveVideoDocument(p12Item.id, redactedDocB);

        let transcodeIdx = 0;
        const clipboardLog: string[] = [];
        let releaseFirstClipboard!: () => void;
        let firstClipboardEntered!: () => void;
        const firstClipboardGate = new Promise<void>((r) => {
          firstClipboardEntered = r;
        });
        const p12Backend = new MockRecordingBackend();
        p12Backend.startTranscode = (config, reqJobId) => {
          transcodeIdx += 1;
          const idx = transcodeIdx;
          const jobId = reqJobId ?? `r16-tx-${idx}`;
          const done = (async () => {
            await writeFile(
              config.outputPath,
              Buffer.from(idx === 1 ? "REDACTED_B_BYTES" : "UNREDACTED_C_BYTES"),
            );
            return {
              type: "done" as const,
              outputPath: config.outputPath,
              durationMs: 2_000,
              width: 640,
              height: 360,
              sizeBytes: 18,
              format: "mp4-original" as const,
            };
          })();
          return { jobId, onEvent: () => () => undefined, cancel: () => undefined, done };
        };
        p12Backend.copyFileToClipboard = async (filePath) => {
          clipboardLog.push(filePath);
          if (clipboardLog.length === 1) {
            firstClipboardEntered();
            await new Promise<void>((resolve) => {
              releaseFirstClipboard = resolve;
            });
          }
          return { ok: true };
        };
        const p12Manager = new RecordingManager({
          backend: p12Backend,
          libraryStore: p12Store,
          preferencesStore: new MemoryRecordingPreferencesStore(),
          host: createMockHost().host,
          now: () => clock.nowMs,
        });

        const exportBP = p12Manager.exportVideo({
          itemId: p12Item.id,
          preset: "mp4-original",
          mode: "copy",
        });
        await firstClipboardGate;

        // While exportVideo(B) is inside copyFileToClipboard(), attempt to save C concurrently:
        // itemLock MUST block saveVideoDocument(C) until B's clipboard write finishes!
        let saveCFinished = false;
        const saveCP = p12Manager.saveVideoDocument(p12Item.id, docB).then((res) => {
          saveCFinished = true;
          return res;
        });
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(
          saveCFinished,
          false,
          "P1-2: saveVideoDocument(C) MUST wait for itemLock held across exportVideo clipboard write",
        );

        releaseFirstClipboard();
        const exportB = await exportBP;
        await saveCP;
        assert.equal(exportB.ok, true);
        assert.equal(exportB.copiedToClipboard, true);
        assert.equal(clipboardLog.length, 1);

        // P1-3: Clipboard path MUST be an immutable snapshot, NOT mutable captures/<id>/exported.mp4
        const libExportPath = p12Store.getExportedTargetPath(p12Item.id, ".mp4")!;
        assert.notEqual(
          clipboardLog[0],
          libExportPath,
          "P1-3: In-library clipboard delivery MUST use an immutable snapshot path",
        );
        // Re-export C (mutating library exported.mp4) and verify earlier clipboard snapshot is untouched
        const exportC = await p12Manager.exportVideo({
          itemId: p12Item.id,
          preset: "mp4-original",
          mode: "library",
        });
        assert.equal(exportC.ok, true);
        assert.equal(await readFile(libExportPath, "utf8"), "UNREDACTED_C_BYTES");
        assert.equal(
          await readFile(clipboardLog[0]!, "utf8"),
          "REDACTED_B_BYTES",
          "P1-3: Earlier clipboard snapshot MUST remain immutable after library re-export",
        );

        // 2) Round-16 P1-4: `.clipboard-cache` pruning MUST NEVER delete unrelated files or follow symlink cacheDir
        const cacheDir = join(p12Base, ".clipboard-cache");
        await mkdir(cacheDir, { recursive: true });
        for (let i = 0; i < 20; i += 1) {
          await writeFile(
            join(cacheDir, `unrelated-user-${String(i).padStart(2, "0")}.txt`),
            "KEEP",
          );
        }
        const copyRes = await p12Manager.copyVideoItem(p12Item.id);
        assert.equal(copyRes.ok, true);
        // Give fire-and-forget cache prune a tick to finish
        await new Promise((r) => setTimeout(r, 40));
        const cacheEntries = await readdir(cacheDir);
        const unrelatedRemaining = cacheEntries.filter((name) =>
          name.startsWith("unrelated-user-"),
        );
        assert.equal(
          unrelatedRemaining.length,
          20,
          "P1-4: Clipboard cache pruning MUST NEVER delete unrelated files",
        );

        if (process.platform !== "win32") {
          // Symlink `.clipboard-cache` -> external dir with 20 files MUST NOT touch external dir
          const extCacheTarget = join(workDir, "ext-cache-victim");
          await mkdir(extCacheTarget, { recursive: true });
          for (let i = 0; i < 20; i += 1) {
            await writeFile(
              join(
                extCacheTarget,
                `snap-clip-victim-00000000-0000-4000-8000-${String(i).padStart(12, "0")}.mp4`,
              ),
              "VICTIM",
            );
          }
          await rm(cacheDir, { recursive: true, force: true });
          await symlink(extCacheTarget, cacheDir);
          const symlinkCopyRes = await p12Manager.copyVideoItem(p12Item.id);
          assert.equal(symlinkCopyRes.ok, true);
          await new Promise((r) => setTimeout(r, 40));
          const extAfter = await readdir(extCacheTarget);
          assert.equal(
            extAfter.length,
            20,
            "P1-4: Symlinked .clipboard-cache MUST NOT traverse or delete files in external target",
          );
          assert.ok(
            !clipboardLog.at(-1)!.startsWith(cacheDir),
            "P1-4: Symlinked .clipboard-cache MUST fall back away from symlinked dir",
          );
        }
        p12Manager.dispose();

        // 3) Round-16 P1-5: Save-As external lock key MUST stay stable when overwriting a symlink
        if (process.platform !== "win32") {
          const p15Base = join(workDir, "p15-symlink-saveas");
          const p15Store = new CaptureLibraryStore({
            baseDir: p15Base,
            now: () => clock.nowMs,
            statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
          });
          await p15Store.init();
          const itemA = await p15Store.createVideoItem(makeVideoOpts());
          const itemB = await p15Store.createVideoItem(makeVideoOpts());
          const origTarget = join(workDir, "original-target.mp4");
          const commonLink = join(workDir, "common-link.mp4");
          await writeFile(origTarget, Buffer.from("ORIGINAL"));
          await symlink(origTarget, commonLink);

          let releaseARecord!: () => void;
          let aEnteredRecord!: () => void;
          const aRecordGate = new Promise<void>((r) => {
            aEnteredRecord = r;
          });
          const origRecord = p15Store.recordExportedVariant.bind(p15Store);
          p15Store.recordExportedVariant = async (id, src, opts) => {
            if (id === itemA.id) {
              aEnteredRecord();
              await new Promise<void>((r) => {
                releaseARecord = r;
              });
            }
            return origRecord(id, src, opts);
          };

          const p15Backend = new MockRecordingBackend();
          p15Backend.startTranscode = (config, reqJobId) => {
            const jobId = reqJobId ?? `p15-${Math.random()}`;
            const done = (async () => {
              await writeFile(
                config.outputPath,
                Buffer.from(config.inputPath.includes(itemA.id) ? "BYTES_A" : "BYTES_B"),
              );
              return {
                type: "done" as const,
                outputPath: config.outputPath,
                durationMs: 2_000,
                width: 640,
                height: 360,
                sizeBytes: 7,
                format: "mp4-original" as const,
              };
            })();
            return { jobId, onEvent: () => () => undefined, cancel: () => undefined, done };
          };
          const p15Host = createMockHost();
          p15Host.host.showSaveVideoDialog = async () => commonLink;
          const p15Manager = new RecordingManager({
            backend: p15Backend,
            libraryStore: p15Store,
            preferencesStore: new MemoryRecordingPreferencesStore(),
            host: p15Host.host,
            now: () => clock.nowMs,
          });

          const exportAP = p15Manager.exportVideo({
            itemId: itemA.id,
            preset: "mp4-original",
            mode: "save",
          });
          await aRecordGate;
          // At this point A has already renamed over `commonLink` (replacing the symlink with a regular file)
          // and is paused before library staging. Start B to the same `commonLink`: B MUST wait!
          let bDone = false;
          const exportBSymP = p15Manager
            .exportVideo({ itemId: itemB.id, preset: "mp4-original", mode: "save" })
            .then((res) => {
              bDone = true;
              return res;
            });
          await new Promise((r) => setTimeout(r, 40));
          assert.equal(
            bDone,
            false,
            "P1-5: Save-As B MUST stay serialized behind A even after A replaces symlink commonLink",
          );
          releaseARecord();
          const [resA, resB] = await Promise.all([exportAP, exportBSymP]);
          assert.equal(resA.ok, true);
          assert.equal(
            resA.warning,
            undefined,
            "P1-5: A MUST stage its own BYTES_A without conflict",
          );
          assert.equal(resB.ok, true);
          assert.equal(
            await readFile(p15Store.getExportedTargetPath(itemA.id, ".mp4")!, "utf8"),
            "BYTES_A",
          );
          assert.equal(
            await readFile(p15Store.getExportedTargetPath(itemB.id, ".mp4")!, "utf8"),
            "BYTES_B",
          );
          p15Manager.dispose();
        }

        // 4) Round-16 P1-6: Explicit `variant: "primary"` MUST NOT bypass hash verification via symlink exported.mp4 -> raw.mp4
        if (process.platform !== "win32") {
          const p16Store = new CaptureLibraryStore({
            baseDir: join(workDir, "p16-primary-symlink"),
            now: () => clock.nowMs,
            statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
          });
          await p16Store.init();
          const p16Item = await p16Store.createVideoItem(makeVideoOpts());
          const p16Manager = new RecordingManager({
            backend: new MockRecordingBackend(),
            libraryStore: p16Store,
            preferencesStore: new MemoryRecordingPreferencesStore(),
            host: createMockHost().host,
            now: () => clock.nowMs,
          });
          const p16ExportedSrc = join(workDir, "p16-exp.mp4");
          await writeFile(p16ExportedSrc, Buffer.from("EXPORTED_GOOD"));
          await p16Store.recordExportedVariant(p16Item.id, p16ExportedSrc, {
            mediaKind: "video",
            moveSource: false,
          });
          const p16ExportedPath = p16Store.getExportedTargetPath(p16Item.id, ".mp4")!;
          const p16RawPath = (await p16Store.resolveMediaFilePath(p16Item.id, "raw"))!;
          // Pin exported.mp4 via `.exported-invalidated` (`pin:exported.mp4:<ts>`) so
          // `getPrimaryMediaFilePath()` returns `exported.mp4`, then replace `exported.mp4`
          // with a symlink pointing to `raw.mp4`.
          await writeFile(
            join(dirname(p16ExportedPath), ".exported-invalidated"),
            `preserve:exported.mp4:${clock.nowMs + 100}`,
            "utf8",
          );
          assert.equal(await p16Store.getPrimaryMediaFilePath(p16Item.id), p16ExportedPath);
          await rm(p16ExportedPath, { force: true });
          await symlink(p16RawPath, p16ExportedPath);
          assert.equal(
            await p16Manager.resolveVerifiedVideoMediaPath(p16Item.id, "primary"),
            null,
            "P1-6: Symlinked pinned exported.mp4 -> raw.mp4 MUST fail closed under variant:'primary'",
          );
          p16Manager.dispose();
        }

        // 5) Round-16 P2-5: Reopened 1.5x speed-edited video returns verifiedExportPath so Studio
        // hydrates lastExported and enables direct drag (`needsExportSync === false`).
        const p25Store = new CaptureLibraryStore({
          baseDir: join(workDir, "p25-speed-reopen"),
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await p25Store.init();
        const p25Item = await p25Store.createVideoItem(makeVideoOpts());
        const speedBaseDoc = (await p25Store.getVideoDocument(p25Item.id, { strict: true }))!
          .document;
        const speed15Doc = {
          ...speedBaseDoc,
          clips: speedBaseDoc.clips.map((c) => ({ ...c, speed: 1.5 as const })),
        };
        await p25Store.saveVideoDocument(p25Item.id, speed15Doc);
        const p25Backend = new MockRecordingBackend();
        p25Backend.startTranscode = (config, reqJobId) => {
          const jobId = reqJobId ?? "p25-tx";
          const done = (async () => {
            await writeFile(config.outputPath, Buffer.from("SPEED_1_5X_EXPORT"));
            return {
              type: "done" as const,
              outputPath: config.outputPath,
              durationMs: 1_333,
              width: 640,
              height: 360,
              sizeBytes: 17,
              format: "mp4-original" as const,
            };
          })();
          return { jobId, onEvent: () => () => undefined, cancel: () => undefined, done };
        };
        const p25Manager = new RecordingManager({
          backend: p25Backend,
          libraryStore: p25Store,
          preferencesStore: new MemoryRecordingPreferencesStore(),
          host: createMockHost().host,
          now: () => clock.nowMs,
        });
        const p25Export = await p25Manager.exportVideo({
          itemId: p25Item.id,
          preset: "mp4-original",
          mode: "library",
        });
        assert.equal(p25Export.ok, true);

        // Simulate Studio reopen via manager.getVideoDocument()
        const reopened = await p25Manager.getVideoDocument(p25Item.id, { strict: true });
        assert.ok(
          reopened?.verifiedExportPath,
          "P2-5: Reopened speed video MUST include verifiedExportPath",
        );
        const initialExported = resolveInitialExportedArtifact(
          reopened!.document,
          reopened!.verifiedExportPath,
          reopened!.item.byteSize,
          reopened!.verifiedExportPreset,
        );
        const syncState = computeVideoExportSyncState(reopened!.document, initialExported);
        assert.equal(syncState.edited, true);
        assert.equal(syncState.activeExportMatchesDoc, true);
        assert.equal(
          syncState.needsExportSync,
          false,
          "P2-5: Reopened speed-edited video with verified export MUST render draggable proxy (needsExportSync === false)",
        );

        // Tampering with exported.mp4 on disk MUST omit verifiedExportPath (fail closed)
        await writeFile(reopened!.verifiedExportPath!, Buffer.from("TAMPERED"));
        const tamperedReopen = await p25Manager.getVideoDocument(p25Item.id, { strict: true });
        assert.equal(tamperedReopen?.verifiedExportPath, undefined);
        p25Manager.dispose();

        // 6) Round-16 P2-2: Slow 360ms staging cleanup after 10ms child exit MUST NOT consume the
        // 250ms process-reap slice inside flushForQuit(3000) and wrongly return quit-blocked-lingering.
        const p22Store = new CaptureLibraryStore({
          baseDir: join(workDir, "p22-quit-budget"),
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await p22Store.init();
        let delayDiscardMs = 0;
        const origDiscard = p22Store.discardStagingSession.bind(p22Store);
        p22Store.discardStagingSession = async (stagingId, opts) => {
          if (delayDiscardMs > 0) {
            await new Promise((r) => setTimeout(r, delayDiscardMs));
          }
          return origDiscard(stagingId, opts);
        };
        let releaseChildExit:
          | ((r: { readonly code: number | null; readonly signal: NodeJS.Signals | null }) => void)
          | null = null;
        let childAlive = false;
        let allowReap = false;
        let handleRef: MockRecordingSessionHandle | null = null;
        const p22Backend: RecordingBackend = Object.assign(new MockRecordingBackend(), {
          hasActiveChildProcesses: () => childAlive,
          reapLingeringProcesses: async (): Promise<boolean> => {
            if (!childAlive) return true;
            if (!allowReap) return false;
            await new Promise((r) => setTimeout(r, 10));
            childAlive = false;
            releaseChildExit?.({ code: 0, signal: null });
            return true;
          },
        });
        const origStartP22 = p22Backend.startRecording.bind(p22Backend);
        p22Backend.startRecording = async (config, opts) => {
          childAlive = true;
          const inner = (await origStartP22(config, opts)) as MockRecordingSessionHandle;
          handleRef = inner;
          const exitPromise = new Promise<{
            readonly code: number | null;
            readonly signal: NodeJS.Signals | null;
          }>((resolve) => {
            releaseChildExit = resolve;
          });
          inner.waitForExit = () => exitPromise;
          return inner;
        };
        const p22Manager = new RecordingManager({
          backend: p22Backend,
          libraryStore: p22Store,
          preferencesStore: new MemoryRecordingPreferencesStore(),
          host: createMockHost().host,
          now: () => clock.nowMs,
        });
        await p22Manager.startSelection();
        await p22Manager.begin({
          sessionId: p22Manager.getStateSnapshot().sessionId ?? undefined,
          target: regionTarget,
          format: "mp4",
          fps: 30,
          countdownSeconds: 0,
          audio: { captureSystemAudio: false, captureMicrophone: false, microphoneDeviceId: null },
        });
        handleRef!.emit({
          type: "stopped",
          sessionId: handleRef!.sessionId,
          outputPath: rawSrc,
          posterPath: posterSrc,
          durationMs: 0,
          width: 640,
          height: 360,
          fps: 30,
          codec: "h264",
          sizeBytes: 0,
          hasSystemAudio: false,
          hasMicAudio: false,
          aborted: true,
        });
        await waitForCondition(() => p22Manager.getStateSnapshot().phase === "idle", 4_000);
        assert.equal(p22Manager.isBusy(), true);
        allowReap = true;
        delayDiscardMs = 360;
        const quitRes = await p22Manager.flushForQuit(3_000);
        assert.deepEqual(
          quitRes,
          { ok: true, remainingProcesses: false },
          "P2-2: 360ms staging cleanup after 10ms child exit MUST succeed within flushForQuit(3000)",
        );
        assert.equal(p22Manager.isBusy(), false);
        p22Manager.dispose();
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    },
  );

  it("closes Round-16 storage mixed-backups, incomplete ENOENT rebuild, indexLoadFailed recovery, staging symlink bounds & sub-ms contract (P1-7..P1-10, P2-1, P2-6)", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-r16-storage-"));
    const clock = { nowMs: Date.parse("2026-12-17T08:30:00.000Z") };
    const rawSrc = join(workDir, "raw-src.mp4");
    const posterSrc = join(workDir, "poster-src.jpg");
    await writeFile(rawSrc, Buffer.from("RAW_VIDEO_SRC"));
    await writeFile(posterSrc, Buffer.from("POSTER_JPG"));
    const makeVideoOpts = () => ({
      mediaKind: "video" as const,
      sourceVideoPath: rawSrc,
      sourcePosterPath: posterSrc,
      moveSource: false,
      width: 640,
      height: 360,
      durationMs: 2_000,
      fps: 30,
      codec: "h264" as const,
      hasSystemAudio: false,
      hasMicAudio: false,
    });

    try {
      // 1) Round-16 P1-7: Mixed legacy + uncommitted timestamped file/marker backups MUST preserve
      // rollback evidence and fail closed (NEVER delete backups and expose uncommitted live B).
      const p17Dir = join(workDir, "p17-mixed-backups");
      const p17Store = new CaptureLibraryStore({
        baseDir: p17Dir,
        now: () => clock.nowMs,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p17Store.init();
      const itemFileMix = await p17Store.createVideoItem(makeVideoOpts());
      const itemMarkerMix = await p17Store.createVideoItem(makeVideoOpts());
      const expSrcA = join(workDir, "exp-a.mp4");
      await writeFile(expSrcA, Buffer.from("COMMITTED_A"));
      await p17Store.recordExportedVariant(itemFileMix.id, expSrcA, {
        mediaKind: "video",
        moveSource: false,
      });
      await p17Store.recordExportedVariant(itemMarkerMix.id, expSrcA, {
        mediaKind: "video",
        moveSource: false,
      });
      const committedTs = clock.nowMs;
      const fileMixDir = join(p17Dir, "captures", itemFileMix.id);
      const txFileBak = join(fileMixDir, `.exported.mp4.${committedTs + 100}.tx1.bak`);
      const legacyFileBak = join(fileMixDir, ".exported.mp4.legacy.bak");
      await writeFile(join(fileMixDir, "exported.mp4"), Buffer.from("UNCOMMITTED_B"));
      await writeFile(txFileBak, Buffer.from("COMMITTED_A"));
      await writeFile(legacyFileBak, Buffer.from("OLDER_LEGACY"));

      const markerMixDir = join(p17Dir, "captures", itemMarkerMix.id);
      const txMarkerBak = join(markerMixDir, `.exported-invalidated.${committedTs + 100}.tx1.bak`);
      const legacyMarkerBak = join(markerMixDir, ".exported-invalidated.legacy.bak");
      await writeFile(join(markerMixDir, "exported.mp4"), Buffer.from("UNCOMMITTED_B"));
      await writeFile(
        join(markerMixDir, ".exported-invalidated"),
        `pin:exported.mp4:${committedTs + 100}`,
      );
      await writeFile(txMarkerBak, `invalidated:${committedTs}`);
      await writeFile(legacyMarkerBak, `invalidated:${committedTs - 500}`);

      const p17Restarted = new CaptureLibraryStore({
        baseDir: p17Dir,
        now: () => clock.nowMs + 500,
        statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
      });
      await p17Restarted.init();
      assert.equal(
        await p17Restarted.resolveExportedFilePath(itemFileMix.id),
        null,
        "P1-7: Mixed legacy + timestamped file backups MUST fail closed instead of exposing uncommitted B",
      );
      assert.equal(
        existsSync(txFileBak),
        true,
        "P1-7: Timestamped file rollback backup MUST be preserved",
      );
      assert.equal(existsSync(legacyFileBak), true, "P1-7: Legacy file backup MUST be preserved");
      assert.equal(
        await p17Restarted.resolveExportedFilePath(itemMarkerMix.id),
        null,
        "P1-7: Mixed legacy + timestamped marker backups MUST fail closed instead of exposing uncommitted B",
      );
      assert.equal(
        existsSync(txMarkerBak),
        true,
        "P1-7: Timestamped marker rollback backup MUST be preserved",
      );
      assert.equal(
        existsSync(legacyMarkerBak),
        true,
        "P1-7: Legacy marker backup MUST be preserved",
      );

      // 2) Round-16 P1-8: Missing index.json rebuild with transient unreadable `.protected-starred`
      // or `raw.mp4` MUST NOT delete expired starred video or cement a partial index.json!
      if (process.platform !== "win32") {
        const p18StarDir = join(workDir, "p18-starred-rebuild");
        const p18StarStore = new CaptureLibraryStore({
          baseDir: p18StarDir,
          recordingMaxAgeDays: 1,
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await p18StarStore.init();
        const starredItem = await p18StarStore.createVideoItem({
          ...makeVideoOpts(),
          starred: true,
        });
        const starredDir = join(p18StarDir, "captures", starredItem.id);
        const starredMarker = join(starredDir, ".protected-starred");
        const oldDate = new Date(clock.nowMs - 5 * 24 * 60 * 60 * 1000);
        await utimes(join(starredDir, "raw.mp4"), oldDate, oldDate);
        await rm(join(p18StarDir, "index.json"), { force: true });
        await chmod(starredMarker, 0o000);
        try {
          const rebuilt = new CaptureLibraryStore({
            baseDir: p18StarDir,
            recordingMaxAgeDays: 1,
            now: () => clock.nowMs,
            statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
          });
          await rebuilt.init();
          assert.equal(
            existsSync(join(starredDir, "raw.mp4")),
            true,
            "P1-8: Unreadable .protected-starred during ENOENT rebuild MUST NOT delete expired starred video",
          );
          assert.equal(
            existsSync(join(p18StarDir, "index.json")),
            false,
            "P1-8: Incomplete ENOENT rebuild MUST NOT persist partial/empty index.json",
          );
        } finally {
          await chmod(starredMarker, 0o644);
        }

        // Two videos on disk, item 2 raw.mp4 transiently unreadable -> MUST NOT persist 1-item index
        const p18PairDir = join(workDir, "p18-pair-rebuild");
        const p18PairStore = new CaptureLibraryStore({
          baseDir: p18PairDir,
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await p18PairStore.init();
        const v1 = await p18PairStore.createVideoItem(makeVideoOpts());
        const v2 = await p18PairStore.createVideoItem(makeVideoOpts());
        await rm(join(p18PairDir, "index.json"), { force: true });
        const v2Raw = join(p18PairDir, "captures", v2.id, "raw.mp4");
        await chmod(v2Raw, 0o000);
        try {
          const partialRebuild = new CaptureLibraryStore({
            baseDir: p18PairDir,
            now: () => clock.nowMs,
            statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
          });
          await partialRebuild.init();
          assert.equal(
            existsSync(join(p18PairDir, "index.json")),
            false,
            "P1-8: Transiently unreadable item during rebuild MUST NOT persist partial index.json",
          );
        } finally {
          await chmod(v2Raw, 0o644);
        }
        const fullRebuild = new CaptureLibraryStore({
          baseDir: p18PairDir,
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await fullRebuild.init();
        assert.deepEqual(
          fullRebuild
            .listItems()
            .map((i) => i.id)
            .toSorted(),
          [v1.id, v2.id].toSorted(),
          "P1-8: Next restart MUST recover ALL videos once transient read error clears",
        );

        // 3) Round-16 P1-9: Transient indexLoadFailed self-heals on createVideoItem(moveSource:true),
        // AND persistent unreadable index fails BEFORE moving staging raw.mp4 (never orphans raw.mp4).
        const p19Dir = join(workDir, "p19-index-recover");
        const p19Seed = new CaptureLibraryStore({
          baseDir: p19Dir,
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await p19Seed.init();
        const existingItem = await p19Seed.createVideoItem(makeVideoOpts());
        const indexPath19 = join(p19Dir, "index.json");
        await chmod(indexPath19, 0o000);
        const p19Store = new CaptureLibraryStore({
          baseDir: p19Dir,
          now: () => clock.nowMs + 1_000,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await p19Store.init();

        // Subcase A: index still unreadable -> createVideoItem(moveSource:true) throws BEFORE moving raw.mp4
        const stagingPersist = await p19Store.createStagingSession("stay-in-staging");
        await writeFile(stagingPersist.rawVideoPath, Buffer.from("KEEP_IN_STAGING"));
        await assert.rejects(() =>
          p19Store.createVideoItem({
            ...makeVideoOpts(),
            sourceVideoPath: stagingPersist.rawVideoPath,
            moveSource: true,
          }),
        );
        assert.equal(
          existsSync(stagingPersist.rawVideoPath),
          true,
          "P1-9: Persistent unreadable index MUST NOT move raw.mp4 out of .staging/",
        );
        assert.equal(
          (await p19Store.listRecoverableStagingDirs()).some((r) => r.id === "stay-in-staging"),
          true,
        );

        // Subcase B: transient index error clears -> createVideoItem(moveSource:true) reloads index & keeps both items!
        await chmod(indexPath19, 0o644);
        const createdAfterHeal = await p19Store.createVideoItem({
          ...makeVideoOpts(),
          sourceVideoPath: stagingPersist.rawVideoPath,
          moveSource: true,
        });
        const p19Final = new CaptureLibraryStore({
          baseDir: p19Dir,
          now: () => clock.nowMs + 2_000,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await p19Final.init();
        assert.deepEqual(
          p19Final
            .listItems()
            .map((i) => i.id)
            .toSorted(),
          [existingItem.id, createdAfterHeal.id].toSorted(),
          "P1-9: Transient indexLoadFailed MUST self-heal and preserve both existing and new recordings",
        );

        // 4) Round-16 P1-10: Staging symlinks (raw.mp4, win-parts, .staging root, sibling marker)
        const p110Dir = join(workDir, "p110-staging-bounds");
        const p110Store = new CaptureLibraryStore({
          baseDir: p110Dir,
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await p110Store.init();
        const extSecretFile = join(workDir, "external-secret.mp4");
        await writeFile(extSecretFile, Buffer.from("DO NOT TOUCH"));
        const extWinParts = join(workDir, "external-win-parts");
        await mkdir(extWinParts, { recursive: true });
        await writeFile(join(extWinParts, "part-000.mp4"), Buffer.from("EXT_PART"));

        const symRawSess = await p110Store.createStagingSession("sym-raw");
        await symlink(extSecretFile, symRawSess.rawVideoPath);
        const symPartsSess = await p110Store.createStagingSession("sym-parts");
        await symlink(extWinParts, join(symPartsSess.dirPath, "win-parts"));
        await p110Store.createStagingSession("sym-sibling");
        await symlink(extSecretFile, join(p110Dir, ".staging", ".discarded-sym-sibling"));
        await p110Store.markStagingDiscarded("sym-sibling");
        assert.equal(
          await readFile(extSecretFile, "utf8"),
          "DO NOT TOUCH",
          "P1-10: Symlinked sibling discard marker MUST NOT overwrite external target",
        );

        const listed110 = await p110Store.listRecoverableStagingDirs();
        assert.equal(
          listed110.some((r) => r.id === "sym-raw" || r.id === "sym-parts"),
          false,
          "P1-10: Symlinked raw.mp4 and win-parts MUST NOT be listed as recoverable staging media",
        );
        assert.equal(await p110Store.hasRecoverableStagingMedia("sym-raw"), false);
        assert.equal(await p110Store.hasRecoverableStagingMedia("sym-parts"), false);

        // Symlinked `.staging` root pointing to external dir with `.discarded-dir-victim`
        const symRootBase = join(workDir, "p110-sym-root");
        const extStagingVictim = join(workDir, "ext-staging-victim");
        await mkdir(join(extStagingVictim, ".discarded-dir-victim"), { recursive: true });
        await writeFile(join(extStagingVictim, ".discarded-dir-victim", "keep.txt"), "ALIVE");
        await mkdir(symRootBase, { recursive: true });
        await symlink(extStagingVictim, join(symRootBase, ".staging"));
        const symRootStore = new CaptureLibraryStore({
          baseDir: symRootBase,
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await symRootStore.init();
        assert.equal(
          existsSync(join(extStagingVictim, ".discarded-dir-victim", "keep.txt")),
          true,
          "P1-10: Symlinked .staging root MUST NOT allow cleanup to traverse/delete external dirs",
        );
      }

      // 5) Round-16 P2-6: Core & Storage share exact >= 1ms positive duration contract
      for (const subMs of [0.49, 0.5, 0.75, 0.999]) {
        const v1Sub = {
          version: 1 as const,
          source: {
            durationMs: subMs,
            width: 640,
            height: 360,
            fps: 30,
            codec: "h264",
            hasSystemAudio: false,
            hasMicAudio: false,
            byteSize: 100,
          },
          trim: { startMs: 0, endMs: subMs },
          cutSegments: [],
          audio: { mute: false },
          exportPreset: "mp4-original" as const,
        };
        const v2Sub = {
          version: 2 as const,
          source: {
            durationMs: subMs,
            width: 640,
            height: 360,
            fps: 30,
            codec: "h264",
            hasSystemAudio: false,
            hasMicAudio: false,
            byteSize: 100,
          },
          clips: [{ id: "c1", sourceStartMs: 0, sourceEndMs: subMs, speed: 1, mute: false }],
          audio: { mute: false },
          globalEffects: {
            backdrop: { preset: "none", padding: 0, cornerRadius: 0, shadow: "none" },
            aspectRatio: "original",
            cursor: { mode: "none", size: 1, smoothing: "none", clickRipple: false },
            autoZoom: { enabled: false, scale: 1.5, holdMs: 400 },
          },
          effects: [],
          exportPreset: "mp4-original" as const,
        };
        assert.equal(isVideoProjectDocumentV1(v1Sub), false, `Core V1 reject ${subMs}ms`);
        assert.equal(isVideoProjectDocumentV2(v2Sub), false, `Core V2 reject ${subMs}ms`);
        assert.equal(isValidVideoProjectDocument(v1Sub), false, `Storage V1 reject ${subMs}ms`);
        assert.equal(isValidVideoProjectDocument(v2Sub), false, `Storage V2 reject ${subMs}ms`);
      }
      for (const validMs of [1, 1.5]) {
        const v1Valid = {
          version: 1 as const,
          source: {
            durationMs: validMs,
            width: 640,
            height: 360,
            fps: 30,
            codec: "h264",
            hasSystemAudio: false,
            hasMicAudio: false,
            byteSize: 100,
          },
          trim: { startMs: 0, endMs: validMs },
          cutSegments: [],
          audio: { mute: false },
          exportPreset: "mp4-original" as const,
        };
        const v2Valid = {
          version: 2 as const,
          source: {
            durationMs: validMs,
            width: 640,
            height: 360,
            fps: 30,
            codec: "h264",
            hasSystemAudio: false,
            hasMicAudio: false,
            byteSize: 100,
          },
          clips: [{ id: "c1", sourceStartMs: 0, sourceEndMs: validMs, speed: 1, mute: false }],
          audio: { mute: false },
          globalEffects: {
            backdrop: { preset: "none", padding: 0, cornerRadius: 0, shadow: "none" },
            aspectRatio: "original",
            cursor: { mode: "none", size: 1, smoothing: "none", clickRipple: false },
            autoZoom: { enabled: false, scale: 1.5, holdMs: 400 },
          },
          effects: [],
          exportPreset: "mp4-original" as const,
        };
        assert.equal(isVideoProjectDocumentV1(v1Valid), true, `Core V1 accept ${validMs}ms`);
        assert.equal(isVideoProjectDocumentV2(v2Valid), true, `Core V2 accept ${validMs}ms`);
        assert.equal(isValidVideoProjectDocument(v1Valid), true, `Storage V1 accept ${validMs}ms`);
        assert.equal(isValidVideoProjectDocument(v2Valid), true, `Storage V2 accept ${validMs}ms`);
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("closes Round-17 manager regressions: stale-doc export lock, case-insensitive external path eviction, verifiedExportPreset, GIF lock-verified auto-copy, failedStagingCleanups quit guard, and symlink staging recovery rejection", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-manager-r17-"));
    try {
      const clock = { nowMs: 1_770_000_000_000 };
      const dummySrcDir = join(workDir, "src");
      await mkdir(dummySrcDir, { recursive: true });
      let dummySeq = 0;
      const makeVideoOpts = async () => {
        dummySeq += 1;
        const vPath = join(dummySrcDir, `raw-${dummySeq}.mp4`);
        const pPath = join(dummySrcDir, `poster-${dummySeq}.jpg`);
        await writeFile(vPath, Buffer.alloc(1024, 0x30 + (dummySeq % 10)));
        await writeFile(pPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        return {
          sourceVideoPath: vPath,
          sourcePosterPath: pPath,
          moveSource: false,
          width: 640,
          height: 360,
          durationMs: 2_000,
          fps: 30,
          codec: "h264",
          hasSystemAudio: false,
          hasMicAudio: false,
        };
      };

      // 1) Stale-doc exportVideo aborts via itemDocSaveSeq instead of overwriting newer saveVideoDocument
      {
        const baseDir = join(workDir, "r17-stale-doc");
        const store = new CaptureLibraryStore({
          baseDir,
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await store.init();
        const item = await store.createVideoItem(await makeVideoOpts());
        const loaded = (await store.getVideoDocument(item.id, { strict: true }))!;
        const oldDoc = loaded.document;
        const redactedDoc = {
          ...oldDoc,
          effects: [
            {
              id: "r17-redact",
              kind: "redact" as const,
              clipId: oldDoc.clips[0]!.id,
              sourceStartMs: 0,
              sourceEndMs: 2_000,
              enabled: true,
              origin: "manual" as const,
              rect: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 },
              mode: "solid" as const,
              intensity: 1,
            },
          ],
        };
        let transcodeCalls = 0;
        const backend = new MockRecordingBackend();
        backend.startTranscode = () => {
          transcodeCalls += 1;
          throw new Error("should not run transcode for stale document");
        };
        const manager = new RecordingManager({
          backend,
          libraryStore: store,
          preferencesStore: new MemoryRecordingPreferencesStore(),
          host: createMockHost().host,
          now: () => clock.nowMs,
        });

        let releaseLock!: () => void;
        let lockHeld!: () => void;
        const lockHeldP = new Promise<void>((r) => {
          lockHeld = r;
        });
        const outerLockP = store.withItemLock(item.id, async () => {
          lockHeld();
          await new Promise<void>((r) => {
            releaseLock = r;
          });
        });
        await lockHeldP;

        // Start exportVideo with oldDoc (blocks on itemLock), then save redactedDoc (bumps itemDocSaveSeq)
        const exportP = manager.exportVideo({
          itemId: item.id,
          preset: "mp4-original",
          mode: "library",
          document: oldDoc,
        });
        await flushMicrotasks();
        const saveP = manager.saveVideoDocument(item.id, redactedDoc);
        await flushMicrotasks();
        releaseLock();
        await outerLockP;

        const [exportRes, saveRes] = await Promise.all([exportP, saveP]);
        assert.equal(saveRes.ok, true);
        assert.equal(exportRes.ok, false);
        assert.equal(exportRes.staleDocument, true);
        assert.equal(transcodeCalls, 0);
        const onDisk = (await store.getVideoDocument(item.id, { strict: true }))!;
        assert.equal(
          onDisk.document.effects.some((e) => e.id === "r17-redact"),
          true,
          "Round-17: Stale exportVideo MUST NOT overwrite newer redacted video.json",
        );
        manager.dispose();
      }

      // 2) verifiedExportPreset persistence across reload + case-insensitive external path eviction
      {
        const baseDir = join(workDir, "r17-preset-and-case");
        const extOutDir = join(workDir, "r17-ext-out");
        await mkdir(extOutDir, { recursive: true });
        const store = new CaptureLibraryStore({
          baseDir,
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await store.init();
        const itemA = await store.createVideoItem(await makeVideoOpts());
        const itemB = await store.createVideoItem(await makeVideoOpts());
        const backend = new MockRecordingBackend();
        backend.startTranscode = (config, reqJobId) => {
          const jobId = reqJobId ?? "r17-tx";
          const done = (async () => {
            await writeFile(config.outputPath, Buffer.from(`OUT-${jobId}`));
            return {
              type: "done" as const,
              outputPath: config.outputPath,
              durationMs: 2_000,
              width: 640,
              height: 360,
              sizeBytes: 16,
              format: config.format,
            };
          })();
          return { jobId, onEvent: () => () => undefined, cancel: () => undefined, done };
        };
        const saveQueue = [join(extOutDir, "SharedOut.mp4"), join(extOutDir, "sharedout.mp4")];
        const mockHost = createMockHost();
        mockHost.host.showSaveVideoDialog = async () => saveQueue.shift() ?? null;
        const manager = new RecordingManager({
          backend,
          libraryStore: store,
          preferencesStore: new MemoryRecordingPreferencesStore(),
          host: mockHost.host,
          now: () => clock.nowMs,
        });

        // Library export records verifiedExportPreset and survives reload
        const libPr = await manager.exportVideo({
          itemId: itemA.id,
          preset: "mp4-pr-10mb",
          mode: "library",
        });
        assert.equal(libPr.ok, true);
        const docWithPreset = await manager.getVideoDocument(itemA.id);
        assert.equal(docWithPreset?.verifiedExportPreset, "mp4-pr-10mb");

        const reloadedStore = new CaptureLibraryStore({
          baseDir,
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await reloadedStore.init();
        const reloadedManager = new RecordingManager({
          backend,
          libraryStore: reloadedStore,
          preferencesStore: new MemoryRecordingPreferencesStore(),
          host: createMockHost().host,
          now: () => clock.nowMs,
        });
        const reloadedDoc = await reloadedManager.getVideoDocument(itemA.id);
        assert.equal(
          reloadedDoc?.verifiedExportPreset,
          "mp4-pr-10mb",
          "Round-17: verifiedExportPreset MUST survive reload via index.json exportedPresets",
        );
        reloadedManager.dispose();

        // Save itemA -> SharedOut.mp4, then itemB -> sharedout.mp4 (same file on case-insensitive FS)
        const saveA = await manager.exportVideo({
          itemId: itemA.id,
          preset: "mp4-original",
          mode: "save",
        });
        assert.equal(saveA.ok, true);
        assert.equal(manager.getLatestExportedPath(itemA.id), join(extOutDir, "SharedOut.mp4"));
        assert.equal(manager.getLatestExportedPreset(itemA.id), "mp4-original");

        // Probe whether extOutDir is actually case-insensitive on the host OS
        const sameInodeOnCaseFlip = await Promise.all([
          stat(join(extOutDir, "SharedOut.mp4")),
          stat(join(extOutDir, "sharedout.mp4")),
        ])
          .then(([a, b]) => a.dev === b.dev && a.ino === b.ino)
          .catch(() => false);

        const saveB = await manager.exportVideo({
          itemId: itemB.id,
          preset: "mp4-pr-10mb",
          mode: "save",
        });
        assert.equal(saveB.ok, true);
        if (sameInodeOnCaseFlip) {
          assert.equal(
            manager.getLatestExportedPath(itemA.id),
            null,
            "Round-17: Case-variant overwrite on case-insensitive FS MUST evict itemA cached path",
          );
          assert.equal(manager.getLatestExportedPreset(itemA.id), undefined);
        }
        assert.equal(manager.getLatestExportedPreset(itemB.id), "mp4-pr-10mb");
        manager.dispose();
      }

      // 3) GIF stop auto-copy checks video.json digest inside itemLock (skips stale unredacted GIF if mutated concurrently)
      {
        const baseDir = join(workDir, "r17-gif-copy");
        const store = new CaptureLibraryStore({
          baseDir,
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await store.init();
        const backend = new MockRecordingBackend();
        backend.startTranscode = (config, reqJobId) => {
          const jobId = reqJobId ?? "gif-tx";
          const done = (async () => {
            await writeFile(config.outputPath, Buffer.from("GIF89a-UNREDACTED"));
            return {
              type: "done" as const,
              outputPath: config.outputPath,
              durationMs: 1_000,
              width: 320,
              height: 240,
              sizeBytes: 17,
              format: "gif-compact" as const,
            };
          })();
          return { jobId, onEvent: () => () => undefined, cancel: () => undefined, done };
        };
        const prefs = new MemoryRecordingPreferencesStore({
          format: "gif",
          countdownSeconds: 0,
        });
        const mockHost = createMockHost();
        let manager!: RecordingManager;
        let mutateOnCreated = true;
        let concurrentSaveP: Promise<unknown> | null = null;
        mockHost.host.notifyCaptureCreated = (createdItem) => {
          if (mutateOnCreated) {
            // Acquire itemLock synchronously before GIF auto-copy queues its lock, and save a redaction
            concurrentSaveP = store.withItemLock(createdItem.id, async (lockToken) => {
              const docRes = await store.getVideoDocument(createdItem.id, {
                strict: true,
                lockToken,
              });
              if (!docRes) return;
              await store.saveVideoDocument(
                createdItem.id,
                {
                  ...docRes.document,
                  effects: [
                    {
                      id: "gif-redact",
                      kind: "redact",
                      clipId: docRes.document.clips[0]!.id,
                      sourceStartMs: 0,
                      sourceEndMs: 1_000,
                      enabled: true,
                      origin: "manual",
                      rect: { x: 0, y: 0, width: 1, height: 1 },
                      mode: "solid",
                      intensity: 1,
                    },
                  ],
                },
                { lockToken },
              );
            });
          }
        };
        manager = new RecordingManager({
          backend,
          libraryStore: store,
          preferencesStore: prefs,
          host: mockHost.host,
          now: () => clock.nowMs,
        });

        // Case A: Concurrent redaction mutation -> unredacted GIF MUST NOT be copied to clipboard
        backend.autoEmitStoppedOnStop = false;
        await manager.startSelection();
        assert.equal(
          (
            await manager.begin({
              target: SAMPLE_REGION,
              format: "gif",
              fps: 30,
              countdownSeconds: 0,
              audio: {
                captureSystemAudio: false,
                captureMicrophone: false,
                microphoneDeviceId: null,
              },
            })
          ).ok,
          true,
        );
        const handleA = backend.lastSession!;
        const stopAP = manager.stop();
        await flushMicrotasks();
        await writeFile(handleA.config.outputPath, Buffer.alloc(512, 0x22));
        await writeFile(handleA.config.posterPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        handleA.emit({
          type: "stopped",
          sessionId: handleA.sessionId,
          outputPath: handleA.config.outputPath,
          posterPath: handleA.config.posterPath,
          durationMs: 1_000,
          width: 320,
          height: 240,
          fps: 15,
          codec: "h264",
          sizeBytes: 512,
          hasSystemAudio: false,
          hasMicAudio: false,
          aborted: false,
        });
        handleA.finishProcess(0);
        const stopARes = await stopAP;
        if (concurrentSaveP) await concurrentSaveP;
        assert.equal(stopARes.ok, true);
        assert.equal(
          backend.copiedFiles.length,
          0,
          "Round-17: Stale unredacted GIF MUST NOT be auto-copied when video.json changed concurrently",
        );

        // Case B: Unmodified GIF -> isolated verified GIF copy IS copied to clipboard
        mutateOnCreated = false;
        await manager.startSelection();
        assert.equal(
          (
            await manager.begin({
              target: SAMPLE_REGION,
              format: "gif",
              fps: 30,
              countdownSeconds: 0,
              audio: {
                captureSystemAudio: false,
                captureMicrophone: false,
                microphoneDeviceId: null,
              },
            })
          ).ok,
          true,
        );
        const handleB = backend.lastSession!;
        const stopBP = manager.stop();
        await flushMicrotasks();
        await writeFile(handleB.config.outputPath, Buffer.alloc(512, 0x23));
        await writeFile(handleB.config.posterPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        handleB.emit({
          type: "stopped",
          sessionId: handleB.sessionId,
          outputPath: handleB.config.outputPath,
          posterPath: handleB.config.posterPath,
          durationMs: 1_000,
          width: 320,
          height: 240,
          fps: 15,
          codec: "h264",
          sizeBytes: 512,
          hasSystemAudio: false,
          hasMicAudio: false,
          aborted: false,
        });
        handleB.finishProcess(0);
        const stopBRes = await stopBP;
        assert.equal(stopBRes.ok, true);
        assert.equal(backend.copiedFiles.length, 1);
        manager.dispose();
      }

      // 4) failedStagingCleanups keeps isBusy() true and blocks flushForQuit() until cleanup/marking succeeds
      {
        const baseDir = join(workDir, "r17-failed-staging-quit");
        const store = new CaptureLibraryStore({
          baseDir,
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await store.init();
        const backend = new MockRecordingBackend();
        const prefs = new MemoryRecordingPreferencesStore({
          countdownSeconds: 0,
        });
        const manager = new RecordingManager({
          backend,
          libraryStore: store,
          preferencesStore: prefs,
          host: createMockHost().host,
          now: () => clock.nowMs,
        });

        await manager.startSelection();
        assert.equal(
          (
            await manager.begin({
              target: SAMPLE_REGION,
              format: "mp4",
              fps: 30,
              countdownSeconds: 0,
              audio: {
                captureSystemAudio: false,
                captureMicrophone: false,
                microphoneDeviceId: null,
              },
            })
          ).ok,
          true,
        );
        const handle = backend.lastSession!;

        let failCleanup = true;
        const origDiscard = store.discardStagingSession.bind(store);
        const origMark = store.markStagingDiscarded.bind(store);
        store.discardStagingSession = async (stagingId: string) => {
          if (failCleanup) {
            throw new Error("EACCES simulated discard failure");
          }
          return origDiscard(stagingId);
        };
        store.markStagingDiscarded = async (stagingId: string) => {
          if (failCleanup) {
            return false;
          }
          return origMark(stagingId);
        };

        const abortP = manager.discard(true);
        await flushMicrotasks();
        handle.finishProcess(0);
        const abortRes = await abortP;
        assert.equal(abortRes.ok, false);
        assert.equal(
          manager.isBusy(),
          true,
          "Round-17: failedStagingCleanups MUST keep manager.isBusy() true",
        );

        const blockedQuit = await manager.flushForQuit(150);
        assert.equal(
          blockedQuit.ok,
          false,
          "Round-17: flushForQuit MUST NOT report ok:true while staging discard failed without durable marker",
        );

        failCleanup = false;
        const cleanQuit = await manager.flushForQuit(300);
        assert.equal(cleanQuit.ok, true);
        assert.equal(manager.isBusy(), false);
      }

      // 5) recoverRecording validates staging source via libraryStore and rejects symlinked raw.mp4 before calling backend
      {
        const baseDir = join(workDir, "r17-recover-sym");
        const store = new CaptureLibraryStore({
          baseDir,
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await store.init();
        const staging = await store.createStagingSession("r17-sym-rec");
        const externalTarget = join(workDir, "ext-rec-target.mp4");
        await writeFile(externalTarget, Buffer.alloc(1024, 0x55));
        await symlink(externalTarget, staging.rawVideoPath);

        let backendRecoverCalls = 0;
        const backend = new MockRecordingBackend();
        backend.recoverRecording = async () => {
          backendRecoverCalls += 1;
          return { ok: true, recovered: true, durationMs: 1_000, sizeBytes: 1024 };
        };
        const manager = new RecordingManager({
          backend,
          libraryStore: store,
          preferencesStore: new MemoryRecordingPreferencesStore(),
          host: createMockHost().host,
          now: () => clock.nowMs,
        });
        const recRes = await manager.recoverRecording(staging.stagingId);
        assert.equal(recRes.ok, false);
        assert.equal(
          backendRecoverCalls,
          0,
          "Round-17: Symlinked staging raw.mp4 MUST be rejected before invoking backend.recoverRecording",
        );
        manager.dispose();
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("closes Round-18 launch-cancel discard tracking, identical-doc save/export, macOS Unicode lock, and Studio preset sync regressions (P1-6, P2-1, P2-2, P2-7)", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-mgr-r18-"));
    try {
      const clock = new FakeClock();

      // 1) P1-6: Aborting during startRecording() while staging cleanup & tombstone fail MUST track
      // failedStagingCleanups, report discard().ok === false, keep isBusy() === true, and block quit.
      {
        const baseDir = join(workDir, "r18-p1-6-launch");
        const store = new CaptureLibraryStore({
          baseDir,
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await store.init();
        const backend = new MockRecordingBackend();
        let enteredStart!: () => void;
        const enteredStartPromise = new Promise<void>((resolve) => {
          enteredStart = resolve;
        });
        backend.startRecording = async (_config, options) => {
          enteredStart();
          return new Promise<RecordingSessionHandle>((_resolve, reject) => {
            const onAbort = () => reject(new Error("launch aborted by user"));
            if (options?.signal?.aborted) {
              onAbort();
              return;
            }
            options?.signal?.addEventListener("abort", onAbort, { once: true });
          });
        };

        let failCleanup = true;
        const origDiscard = store.discardStagingSession.bind(store);
        const origMark = store.markStagingDiscarded.bind(store);
        store.discardStagingSession = async (stagingId: string) => {
          if (failCleanup) {
            throw new Error("EACCES launch discard failed");
          }
          return origDiscard(stagingId);
        };
        store.markStagingDiscarded = async (stagingId: string) => {
          if (failCleanup) {
            return false;
          }
          return origMark(stagingId);
        };

        const manager = new RecordingManager({
          backend,
          libraryStore: store,
          preferencesStore: new MemoryRecordingPreferencesStore({ countdownSeconds: 0 }),
          host: createMockHost().host,
          now: () => clock.nowMs,
        });
        await manager.init();
        await manager.startSelection();
        const beginPromise = manager.begin({
          target: SAMPLE_REGION,
          format: "mp4",
          fps: 30,
          countdownSeconds: 0,
          audio: {
            captureSystemAudio: false,
            captureMicrophone: false,
            microphoneDeviceId: null,
          },
        });
        await enteredStartPromise;

        const discardRes = await manager.discard(true);
        await beginPromise;
        assert.equal(
          discardRes.ok,
          false,
          "Round-18 P1-6: discard() during launch MUST report ok:false when staging cleanup fails",
        );
        assert.equal(
          manager.isBusy(),
          true,
          "Round-18 P1-6: failed launch staging cleanup MUST keep manager.isBusy() true",
        );
        const blockedQuit = await manager.flushForQuit(150);
        assert.equal(
          blockedQuit.ok,
          false,
          "Round-18 P1-6: flushForQuit() MUST block while launch staging cleanup remains failed",
        );

        failCleanup = false;
        const cleanQuit = await manager.flushForQuit(300);
        assert.equal(cleanQuit.ok, true);
        assert.equal(manager.isBusy(), false);
      }

      // 1b) P1-6 secondary: discardRecoverableRecording() and full recoverRecording() cleanup failures
      // MUST also register in failedStagingCleanups and block quit until cleanup succeeds.
      {
        const baseDir = join(workDir, "r18-p1-6-rec");
        const store = new CaptureLibraryStore({
          baseDir,
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await store.init();
        const staging = await store.createStagingSession("r18-rec-discard-fail");
        await writeFile(staging.rawVideoPath, Buffer.from("STAGING-RAW"));

        let failCleanup = true;
        const origDiscard = store.discardStagingSession.bind(store);
        const origMark = store.markStagingDiscarded.bind(store);
        store.discardStagingSession = async (stagingId: string) => {
          if (failCleanup) {
            throw new Error("EACCES recoverable discard failed");
          }
          return origDiscard(stagingId);
        };
        store.markStagingDiscarded = async (stagingId: string) => {
          if (failCleanup) {
            return false;
          }
          return origMark(stagingId);
        };

        const manager = new RecordingManager({
          backend: new MockRecordingBackend(),
          libraryStore: store,
          preferencesStore: new MemoryRecordingPreferencesStore(),
          host: createMockHost().host,
          now: () => clock.nowMs,
        });
        const discardRec = await manager.discardRecoverableRecording(staging.stagingId);
        assert.equal(discardRec.ok, false);
        assert.equal(manager.isBusy(), true);
        assert.equal((await manager.flushForQuit(150)).ok, false);

        failCleanup = false;
        assert.equal((await manager.flushForQuit(300)).ok, true);
        assert.equal(manager.isBusy(), false);
      }

      // 2) P2-1: Identical-document auto-save while exportVideo() waits for itemLock MUST NOT
      // cancel the export as staleDocument, whereas a content-changing save MUST still cancel it.
      {
        const baseDir = join(workDir, "r18-p2-1-same-doc");
        const store = new CaptureLibraryStore({
          baseDir,
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await store.init();
        const srcVideo = join(workDir, "r18-p2-1-src.mp4");
        await writeFile(srcVideo, Buffer.from("RAW-P2-1-VIDEO"));
        const item = await store.createVideoItem({
          sourceVideoPath: srcVideo,
          moveSource: false,
          width: 640,
          height: 360,
          durationMs: 3_000,
          fps: 30,
          codec: "h264",
          hasSystemAudio: false,
          hasMicAudio: false,
        });
        const loaded = await store.getVideoDocument(item.id);
        assert.ok(loaded);

        const backend = new MockRecordingBackend();
        const manager = new RecordingManager({
          backend,
          libraryStore: store,
          preferencesStore: new MemoryRecordingPreferencesStore(),
          host: createMockHost().host,
          now: () => clock.nowMs,
        });

        let releasePreLock!: () => void;
        let lockHeld!: () => void;
        const lockHeldPromise = new Promise<void>((resolve) => {
          lockHeld = resolve;
        });
        const holdLock = store.withItemLock(item.id, async () => {
          lockHeld();
          await new Promise<void>((resolve) => {
            releasePreLock = resolve;
          });
        });
        await lockHeldPromise;

        const sameDocExportP = manager.exportVideo({
          itemId: item.id,
          preset: "mp4-original",
          mode: "copy",
          document: loaded.document,
        });
        await flushMicrotasks();
        // Auto-save fires with identical document while export is queued on itemLock
        const sameDocSaveP = manager.saveVideoDocument(item.id, structuredClone(loaded.document));
        releasePreLock();
        await holdLock;
        const [sameExportRes, sameSaveRes] = await Promise.all([sameDocExportP, sameDocSaveP]);
        assert.equal(sameSaveRes.ok, true);
        assert.equal(
          sameExportRes.ok,
          true,
          `Round-18 P2-1: Identical-document auto-save MUST NOT cancel queued export (got ${JSON.stringify(sameExportRes)})`,
        );
        assert.equal(sameExportRes.staleDocument, undefined);

        // Contrast: content-changing save while export waits on itemLock MUST still return staleDocument: true
        let releasePreLock2!: () => void;
        let lockHeld2!: () => void;
        const lockHeldPromise2 = new Promise<void>((resolve) => {
          lockHeld2 = resolve;
        });
        const holdLock2 = store.withItemLock(item.id, async () => {
          lockHeld2();
          await new Promise<void>((resolve) => {
            releasePreLock2 = resolve;
          });
        });
        await lockHeldPromise2;

        const staleExportP = manager.exportVideo({
          itemId: item.id,
          preset: "mp4-original",
          mode: "copy",
          document: loaded.document,
        });
        await flushMicrotasks();
        const changedSaveP = manager.saveVideoDocument(item.id, {
          ...loaded.document,
          audio: { mute: true },
        });
        releasePreLock2();
        await holdLock2;
        const [staleExportRes, changedSaveRes] = await Promise.all([staleExportP, changedSaveP]);
        assert.equal(changedSaveRes.ok, true);
        assert.equal(staleExportRes.ok, false);
        assert.equal(staleExportRes.staleDocument, true);
        manager.dispose();
      }

      // 3) P2-2: macOS NFC vs NFD + case-folded non-existent output paths MUST share the same external lock
      if (process.platform === "darwin") {
        const baseDir = join(workDir, "r18-p2-2-unicode");
        const store = new CaptureLibraryStore({
          baseDir,
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await store.init();
        const manager = new RecordingManager({
          backend: new MockRecordingBackend(),
          libraryStore: store,
          preferencesStore: new MemoryRecordingPreferencesStore(),
          host: createMockHost().host,
          now: () => clock.nowMs,
        });
        const unicodeDir = join(workDir, "r18-unicode-out");
        await mkdir(unicodeDir, { recursive: true });
        const nfcPath = join(unicodeDir, "Caf\u00e9-Clip.mp4");
        const nfdUpperPath = join(unicodeDir, "CAFE\u0301-clip.mp4");
        const withExternalPathLock = (
          manager as unknown as {
            withExternalPathLock: <T>(p: string, fn: () => Promise<T>) => Promise<T>;
          }
        ).withExternalPathLock.bind(manager);

        let active = 0;
        let peak = 0;
        await Promise.all([
          withExternalPathLock(nfcPath, async () => {
            active += 1;
            peak = Math.max(peak, active);
            await new Promise((resolve) => setTimeout(resolve, 25));
            active -= 1;
          }),
          withExternalPathLock(nfdUpperPath, async () => {
            active += 1;
            peak = Math.max(peak, active);
            await new Promise((resolve) => setTimeout(resolve, 25));
            active -= 1;
          }),
        ]);
        assert.equal(
          peak,
          1,
          "Round-18 P2-2: macOS NFC and NFD case-equivalent non-existent paths MUST serialize on one external lock",
        );
        manager.dispose();
      }

      // 4) P2-7: End-to-end Manager + Studio export preset sync across all 3 Codex scenarios
      {
        const baseDir = join(workDir, "r18-p2-7-preset");
        const store = new CaptureLibraryStore({
          baseDir,
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await store.init();
        const srcVideo = join(workDir, "r18-p2-7-src.mp4");
        await writeFile(srcVideo, Buffer.from("RAW-P2-7-VIDEO"));
        const item = await store.createVideoItem({
          sourceVideoPath: srcVideo,
          moveSource: false,
          width: 1280,
          height: 720,
          durationMs: 4_000,
          fps: 30,
          codec: "h264",
          hasSystemAudio: false,
          hasMicAudio: false,
        });
        const loaded = await manager_getDocOrFail(store, item.id);

        const manager = new RecordingManager({
          backend: new MockRecordingBackend(),
          libraryStore: store,
          preferencesStore: new MemoryRecordingPreferencesStore(),
          host: createMockHost().host,
          now: () => clock.nowMs,
        });

        // 4a: Unedited mp4-original doc temporarily exported as mp4-pr-10mb
        const prExportRes = await manager.exportVideo({
          itemId: item.id,
          preset: "mp4-pr-10mb",
          mode: "copy",
          document: loaded.document,
        });
        assert.equal(prExportRes.ok, true);
        const hydratedAfterPr = await manager.getVideoDocument(item.id);
        assert.ok(hydratedAfterPr);
        assert.equal(hydratedAfterPr.verifiedExportPreset, "mp4-pr-10mb");
        const initialSnap = resolveInitialExportedArtifact(
          hydratedAfterPr.document,
          hydratedAfterPr.verifiedExportPath,
          1024,
          hydratedAfterPr.verifiedExportPreset,
        );
        assert.ok(initialSnap);
        const syncBeforeSwitch = computeVideoExportSyncState(hydratedAfterPr.document, initialSnap);
        assert.equal(syncBeforeSwitch.activeExportMatchesDoc, false);
        assert.equal(
          syncBeforeSwitch.needsExportSync,
          true,
          "Round-18 P2-7: Unedited mp4-original with PR export MUST require sync",
        );
        // Main-process drag verification MUST NOT return mismatched PR export for mp4-original doc
        assert.equal(await manager.resolveVerifiedVideoMediaPath(item.id), null);

        // 4b: Switch doc preset to mp4-pr-10mb & auto-save -> BOTH Studio and main process agree it is synced!
        const prDoc = { ...hydratedAfterPr.document, exportPreset: "mp4-pr-10mb" as const };
        const savedPrDoc = await manager.saveVideoDocument(item.id, prDoc);
        assert.equal(savedPrDoc.ok, true);
        const syncAfterSwitch = computeVideoExportSyncState(prDoc, initialSnap);
        assert.equal(syncAfterSwitch.activeExportMatchesDoc, true);
        assert.equal(syncAfterSwitch.needsExportSync, false);
        const verifiedPrPath = await manager.resolveVerifiedVideoMediaPath(item.id, "exported");
        assert.ok(
          verifiedPrPath,
          "Round-18 P2-7: Switching doc preset to mp4-pr-10mb after PR export MUST verify exported file cleanly",
        );

        // 4c: Legacy index exported.mp4 missing exportedPresets when doc preset is gif-compact
        const gifDoc = { ...prDoc, exportPreset: "gif-compact" as const };
        assert.equal((await manager.saveVideoDocument(item.id, gifDoc)).ok, true);
        const idxPath = join(baseDir, "index.json");
        const idxRaw = JSON.parse(await readFile(idxPath, "utf8")) as Record<string, unknown>;
        delete idxRaw.exportedPresets;
        await writeFile(idxPath, JSON.stringify(idxRaw, null, 2), "utf8");
        const reloadedStore = new CaptureLibraryStore({
          baseDir,
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await reloadedStore.init();
        const reloadedMgr = new RecordingManager({
          backend: new MockRecordingBackend(),
          libraryStore: reloadedStore,
          preferencesStore: new MemoryRecordingPreferencesStore(),
          host: createMockHost().host,
          now: () => clock.nowMs,
        });
        const gifHydrated = await reloadedMgr.getVideoDocument(item.id);
        assert.ok(gifHydrated);
        assert.equal(gifHydrated.verifiedExportPath, undefined);
        assert.equal(await reloadedMgr.resolveVerifiedVideoMediaPath(item.id), null);
        reloadedMgr.dispose();
        manager.dispose();
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("closes Round-19 in-flight staging cleanup quit guard, legacy cross-preset sync/copy parity & invalid recovery ID rejection (P1-9, P2-2, P2-3)", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-r19-manager-"));
    const clock = { nowMs: Date.parse("2026-12-17T10:00:00.000Z") };
    try {
      // 1) P1-9: In-flight discardRecoverableRecording() and recoverRecording() staging cleanup MUST
      // register in pendingStagingCleanups before any await so isBusy()=true and flushForQuit(100) waits!
      {
        const baseDir = join(workDir, "p19-inflight-cleanup");
        const store = new CaptureLibraryStore({
          baseDir,
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await store.init();
        const staging = await store.createStagingSession("r19-inflight-sess");
        await writeFile(staging.rawVideoPath, Buffer.from("STAGING_BYTES"));

        let discardEntered!: () => void;
        const discardEnteredP = new Promise<void>((r) => {
          discardEntered = r;
        });
        let releaseDiscard!: () => void;
        const releaseDiscardP = new Promise<void>((r) => {
          releaseDiscard = r;
        });
        const origDiscard = store.discardStagingSession.bind(store);
        const origMark = store.markStagingDiscarded.bind(store);
        store.discardStagingSession = async () => {
          discardEntered();
          await releaseDiscardP;
          return false;
        };
        store.markStagingDiscarded = async () => false;

        const manager = new RecordingManager({
          backend: new MockRecordingBackend(),
          libraryStore: store,
          preferencesStore: new MemoryRecordingPreferencesStore(),
          host: createMockHost().host,
          now: () => clock.nowMs,
        });

        const discardP = manager.discardRecoverableRecording(staging.stagingId);
        await discardEnteredP;
        assert.equal(
          manager.isBusy(),
          true,
          "Round-19 P1-9: Manager MUST report isBusy()=true while discard cleanup is in flight",
        );
        const quitDuringCleanup = await manager.flushForQuit(60);
        assert.equal(
          quitDuringCleanup.ok,
          false,
          "Round-19 P1-9: flushForQuit MUST NOT return ok: true while discard cleanup is still in flight",
        );

        releaseDiscard();
        const discardRes = await discardP;
        assert.equal(discardRes.ok, false);
        assert.equal(manager.isBusy(), true, "Failed cleanup MUST stay busy for retry");

        // Restore cleanup methods -> next flushForQuit retries and succeeds
        store.discardStagingSession = origDiscard;
        store.markStagingDiscarded = origMark;
        const quitAfterRetry = await manager.flushForQuit(500);
        assert.equal(quitAfterRetry.ok, true);
        assert.equal(manager.isBusy(), false);
        manager.dispose();
      }

      // 2) P2-3: Invalid recovery IDs ("", "../bad") MUST be rejected upfront without poisoning
      // failedStagingCleanups so flushForQuit() still succeeds cleanly.
      {
        const baseDir = join(workDir, "p23-invalid-id");
        const store = new CaptureLibraryStore({
          baseDir,
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await store.init();
        const manager = new RecordingManager({
          backend: new MockRecordingBackend(),
          libraryStore: store,
          preferencesStore: new MemoryRecordingPreferencesStore(),
          host: createMockHost().host,
          now: () => clock.nowMs,
        });

        assert.deepEqual(await manager.discardRecoverableRecording(""), { ok: false });
        assert.deepEqual(await manager.discardRecoverableRecording("../escape"), { ok: false });
        assert.equal(
          manager.isBusy(),
          false,
          "Round-19 P2-3: Invalid recovery ID MUST NOT poison failedStagingCleanups / isBusy()",
        );
        const quit1 = await manager.flushForQuit(100);
        const quit2 = await manager.flushForQuit(100);
        assert.equal(
          quit1.ok,
          true,
          "Round-19 P2-3: First flushForQuit MUST succeed after invalid discard ID",
        );
        assert.equal(
          quit2.ok,
          true,
          "Round-19 P2-3: Second flushForQuit MUST succeed after invalid discard ID",
        );
        manager.dispose();
      }

      // 3) P2-2: Legacy cross-preset metadata (exportedPresets="mp4-pr-10mb" paired with
      // original-preset digest in index.json while video.json is unedited mp4-original) MUST agree
      // across Studio hydration (verifiedExportStale=true -> needsExportSync=true), drag (null),
      // and copyVideoItem() (re-exports mp4-original instead of copying stale PR file).
      {
        const baseDir = join(workDir, "p22-legacy-cross-preset");
        const store = new CaptureLibraryStore({
          baseDir,
          now: () => clock.nowMs,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await store.init();
        const srcVideo = join(workDir, "p22-src.mp4");
        const prExportBytes = Buffer.from("LEGACY_PR_EXPORT_BYTES");
        await writeFile(srcVideo, Buffer.from("ORIGINAL_RAW_VIDEO_BYTES"));
        const item = await store.createVideoItem({
          sourceVideoPath: srcVideo,
          moveSource: false,
          width: 1280,
          height: 720,
          durationMs: 4_000,
          fps: 30,
          codec: "h264",
          hasSystemAudio: false,
          hasMicAudio: false,
        });
        const loaded = await manager_getDocOrFail(store, item.id);
        const origDigest = computeVideoDocumentDigest(loaded.document);
        const tempPrPath = join(workDir, "legacy-pr-temp.mp4");
        await writeFile(tempPrPath, prExportBytes);
        // Simulate parent-commit legacy cross-preset metadata: preset=mp4-pr-10mb + origDoc digest
        await store.recordExportedVariant(item.id, tempPrPath, {
          exportPreset: "mp4-pr-10mb",
          documentDigest: origDigest,
        });

        const reloadedStore = new CaptureLibraryStore({
          baseDir,
          now: () => clock.nowMs + 1_000,
          statfsFn: async () => ({ bavail: 10_000_000, bsize: 4096 }),
        });
        await reloadedStore.init();

        const transcodeFormats: string[] = [];
        const copiedBytes: string[] = [];
        const backend = new MockRecordingBackend();
        backend.startTranscode = (config, reqJobId) => {
          transcodeFormats.push(config.format);
          const jobId = reqJobId ?? "r19-p22-reexport";
          const done = (async () => {
            await writeFile(config.outputPath, Buffer.from("FRESH_ORIGINAL_REEXPORT"));
            return {
              type: "done" as const,
              outputPath: config.outputPath,
              durationMs: 4_000,
              width: 1280,
              height: 720,
              sizeBytes: 23,
              format: config.format,
            };
          })();
          return { jobId, onEvent: () => () => undefined, cancel: () => undefined, done };
        };
        backend.copyFileToClipboard = async (filePath) => {
          copiedBytes.push((await readFile(filePath)).toString("utf8"));
          return { ok: true };
        };

        const manager = new RecordingManager({
          backend,
          libraryStore: reloadedStore,
          preferencesStore: new MemoryRecordingPreferencesStore(),
          host: createMockHost().host,
          now: () => clock.nowMs + 2_000,
        });

        // 3a: Studio hydration reports verifiedExportStale=true -> needsExportSync=true
        const hydrated = await manager.getVideoDocument(item.id);
        assert.ok(hydrated);
        assert.equal(hydrated.verifiedExportPath, undefined);
        assert.equal(
          hydrated.verifiedExportStale,
          true,
          "Round-19 P2-2: Legacy cross-preset metadata MUST flag verifiedExportStale=true",
        );
        const snap = resolveInitialExportedArtifact(
          hydrated.document,
          hydrated.verifiedExportPath,
          1024,
          hydrated.verifiedExportPreset,
          hydrated.verifiedExportStale,
        );
        const sync = computeVideoExportSyncState(hydrated.document, snap);
        assert.equal(sync.activeExportMatchesDoc, false);
        assert.equal(
          sync.needsExportSync,
          true,
          "Round-19 P2-2: Studio MUST require export sync for legacy cross-preset conflict",
        );

        // 3b: Main-process drag returns null
        assert.equal(await manager.resolveVerifiedVideoMediaPath(item.id), null);

        // 3c: copyVideoItem() MUST NOT copy stale PR file — MUST trigger re-export for mp4-original!
        const copyRes = await manager.copyVideoItem(item.id);
        assert.equal(copyRes.ok, true);
        assert.deepEqual(
          transcodeFormats,
          ["faststart-remux"],
          "Round-19 P2-2: copyVideoItem MUST re-export original (faststart-remux) instead of copying legacy PR file",
        );
        assert.deepEqual(copiedBytes, ["FRESH_ORIGINAL_REEXPORT"]);
        manager.dispose();
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("forwards only shortcut keystrokes live and emits non-blocking Input Monitoring warning on macOS when denied", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-rec-w4-keystrokes-"));
    try {
      const store = new CaptureLibraryStore({ baseDir: workDir });
      await store.init();
      const clock = new FakeClock();
      const backend = new MockRecordingBackend();
      backend.inputMonitoringPermission = "denied";
      const prefs = new MemoryRecordingPreferencesStore();
      await prefs.update({ keystrokeOverlay: true });
      const hostCtx = createMockHost();

      const manager = new RecordingManager({
        backend,
        libraryStore: store,
        preferencesStore: prefs,
        host: hostCtx.host,
        now: () => clock.nowMs,
        timers: clock.adapter,
      });

      const selectRes = await manager.startSelection();
      assert.equal(selectRes.ok, true);
      const beginRes = await manager.begin({
        sessionId: manager.getStateSnapshot().sessionId ?? undefined,
        target: {
          kind: "region",
          displayId: 1,
          localRect: { x: 100, y: 100, width: 640, height: 360 },
          scaleFactor: 2,
        },
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: {
          captureSystemAudio: false,
          captureMicrophone: false,
          microphoneDeviceId: null,
        },
      });
      assert.equal(beginRes.ok, true);
      assert.equal(backend.startedConfigs[0]?.captureKeystrokes, true);
      await flushMicrotasks();

      if (process.platform === "darwin") {
        assert.ok(
          hostCtx.toasts.some(
            (t) =>
              t.id === "input-monitoring-required" &&
              t.tone === "warning" &&
              t.action?.id === "open-settings",
          ),
          "macOS recording with keystrokeOverlay=true and denied Input Monitoring must emit non-blocking warning toast",
        );
      }

      const session = backend.lastSession;
      assert.ok(session);
      // Plain typed characters MUST NOT be broadcast live; shortcuts MUST be broadcast
      session.emit({ type: "keystroke", elapsedMs: 120, label: "p", isShortcut: false });
      session.emit({ type: "keystroke", elapsedMs: 180, label: "a", isShortcut: false });
      session.emit({ type: "keystroke", elapsedMs: 250, label: "⌘K", isShortcut: true });
      session.emit({ type: "keystroke", elapsedMs: 310, label: "s", isShortcut: false });
      session.emit({ type: "keystroke", elapsedMs: 420, label: "⇧⌘P", isShortcut: true });

      assert.deepEqual(hostCtx.keystrokes, [
        { elapsedMs: 250, label: "⌘K", isShortcut: true },
        { elapsedMs: 420, label: "⇧⌘P", isShortcut: true },
      ]);

      await manager.stop();
      manager.dispose();

      // Granted Input Monitoring MUST NOT emit the permission warning toast
      backend.inputMonitoringPermission = "granted";
      const grantedHost = createMockHost();
      const manager2 = new RecordingManager({
        backend,
        libraryStore: store,
        preferencesStore: prefs,
        host: grantedHost.host,
        now: () => clock.nowMs,
        timers: clock.adapter,
      });
      assert.equal((await manager2.startSelection()).ok, true);
      assert.equal(
        (
          await manager2.begin({
            sessionId: manager2.getStateSnapshot().sessionId ?? undefined,
            target: {
              kind: "region",
              displayId: 1,
              localRect: { x: 100, y: 100, width: 640, height: 360 },
              scaleFactor: 2,
            },
            format: "mp4",
            fps: 30,
            countdownSeconds: 0,
            audio: {
              captureSystemAudio: false,
              captureMicrophone: false,
              microphoneDeviceId: null,
            },
          })
        ).ok,
        true,
      );
      await flushMicrotasks();
      assert.equal(
        grantedHost.toasts.some((t) => t.id === "input-monitoring-required"),
        false,
      );
      await manager2.stop();
      manager2.dispose();
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("forwards live click events when effects are active, suppresses in raw preset, and mounts fullscreen overlay", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-rec-live-clicks-"));
    try {
      const store = new CaptureLibraryStore({ baseDir: workDir });
      await store.init();
      const clock = new FakeClock();
      const backend = new MockRecordingBackend();
      const prefs = new MemoryRecordingPreferencesStore();
      const hostCtx = createMockHost();

      const manager = new RecordingManager({
        backend,
        libraryStore: store,
        preferencesStore: prefs,
        host: hostCtx.host,
        now: () => clock.nowMs,
        timers: clock.adapter,
      });

      assert.equal((await manager.startSelection()).ok, true);
      const beginRes = await manager.begin({
        sessionId: manager.getStateSnapshot().sessionId ?? undefined,
        target: {
          kind: "fullscreen",
          displayId: 1,
          bounds: { x: 0, y: 0, width: 1440, height: 900 },
          scaleFactor: 2,
        },
        format: "mp4",
        fps: 30,
        countdownSeconds: 0,
        audio: {
          captureSystemAudio: false,
          captureMicrophone: false,
          microphoneDeviceId: null,
        },
      });
      assert.equal(beginRes.ok, true);
      // Fullscreen recording mounts click-through overlay for live ripples/keystrokes
      assert.deepEqual(hostCtx.borderRect, { x: 0, y: 0, width: 1440, height: 900 });

      const session = backend.lastSession;
      assert.ok(session);
      session.emit({ type: "click", elapsedMs: 420, x: 0.4, y: 0.5, button: "left" });
      session.emit({ type: "click", elapsedMs: 900, x: 0.7, y: 0.25, button: "right" });
      assert.deepEqual(hostCtx.clicks, [
        { elapsedMs: 420, x: 0.4, y: 0.5, button: "left" },
        { elapsedMs: 900, x: 0.7, y: 0.25, button: "right" },
      ]);

      // Raw preset suppresses live click feedback
      await prefs.update({
        defaultEffects: {
          preset: "raw",
          backdropPreset: "none",
          cursorEnhanced: false,
          clickRipple: false,
          autoZoom: false,
        },
      });
      session.emit({ type: "click", elapsedMs: 1200, x: 0.3, y: 0.3, button: "left" });
      assert.equal(hostCtx.clicks.length, 2);

      await manager.stop();
      manager.dispose();
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });
});

async function manager_getDocOrFail(store: CaptureLibraryStore, itemId: string) {
  const doc = await store.getVideoDocument(itemId);
  assert.ok(doc);
  return doc;
}
