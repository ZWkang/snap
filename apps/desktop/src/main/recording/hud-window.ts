import { fileURLToPath } from "node:url";
import { placeExternalHud, RECORDING_LIMITS, type Rect, type Size } from "@snap/core";
import { app, BrowserWindow, screen } from "electron";
import {
  IPC_CHANNELS,
  type RecordingMeterPayload,
  type RecordingStateSnapshot,
  type RecordingToastPayload,
} from "../../shared/ipc";
import {
  DEFAULT_HUD_TOAST_DURATION_MS,
  MAX_HUD_TOAST_QUEUE,
  advanceHudToastQueue,
  computeHudToastQueueRemainingMs,
  dismissHudToast,
  enqueueHudToast,
  pruneExpiredHudToasts,
  type HudToastEntry,
} from "../../shared/hud-toast-queue";
import { clampHudRectToNearestDisplay } from "../studio-window-helpers";
import { getWindowCgWindowId } from "./window-id";

const ARRANGING_HUD_SIZE: Size = { width: 320, height: 44 };
const REGION_HUD_SIZE: Size = { width: 436, height: 44 };
const FULLSCREEN_PILL_SIZE: Size = { width: 216, height: 40 };
const COLLAPSED_PILL_SIZE: Size = { width: 68, height: 34 };
const TOAST_MIN_WIDTH = 340;
const TOAST_EXTRA_HEIGHT = 84;
const EDGE_MARGIN_PX = 12;
const REGION_HUD_GAP_PX = 10;

type HudDisplayMode =
  | "hidden"
  | "toast-only"
  | "arranging"
  | "region"
  | "fullscreen-pill"
  | "collapsed";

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
  } else if (process.platform === "win32") {
    win.setContentProtection(true);
  }
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

function getAllDisplayWorkAreas(): readonly Rect[] {
  const displays = screen.getAllDisplays();
  if (displays.length === 0) {
    return [{ x: 0, y: 0, width: 1440, height: 900 }];
  }
  return displays.map((d) => d.workArea);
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

function clampToastDurationMs(durationMs: number | undefined): number {
  return Math.max(1_000, Math.min(10_000, Math.round(durationMs ?? DEFAULT_HUD_TOAST_DURATION_MS)));
}

export class RecordingHudWindow {
  private window: BrowserWindow | null = null;
  private loaded = false;
  private rendererSubscribed = false;
  private needsFullToastReplay = false;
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
  private dragAnchor: {
    readonly windowX: number;
    readonly windowY: number;
    readonly baseX: number;
    readonly baseY: number;
    readonly cursorX: number;
    readonly cursorY: number;
  } | null = null;
  private activeToastTimer: ReturnType<typeof setTimeout> | null = null;
  private toastDeadlineMs = 0;
  private activeToasts: readonly HudToastEntry[] = [];
  private activeToastHeadStartedAtMs = 0;
  private toastSeq = 0;
  private discardBannerTimer: ReturnType<typeof setTimeout> | null = null;
  private hasActiveToast = false;
  private hasPersistentBanner = false;
  private pendingRendererToastReset = false;
  private pendingToastQueueReset = false;
  private pendingState: RecordingStateSnapshot | null = null;
  private pendingToasts: readonly HudToastEntry[] = [];

  showForArranging(snapshot: RecordingStateSnapshot, displayWorkArea: Rect): void {
    this.mode = "arranging";
    this.userDragged = false;
    this.dragAnchor = null;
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
    this.dragAnchor = null;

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

    const workAreas = getAllDisplayWorkAreas();
    const width = this.currentBounds.width;
    const height = this.currentBounds.height;
    const clamped = clampHudRectToNearestDisplay(
      {
        x: Math.round(this.currentBounds.x + dx),
        y: Math.round(this.currentBounds.y + dy),
        width,
        height,
      },
      workAreas,
      {
        allowHorizontalHalfBleed: true,
        minVisibleHeight: 36,
      },
    );
    const nextX = clamped.x;
    const nextY = clamped.y;
    const deltaX = nextX - this.currentBounds.x;
    const deltaY = nextY - this.currentBounds.y;
    const isExpanded = width !== this.baseBounds.width || height !== this.baseBounds.height;

    this.userDragged = true;
    this.baseBounds = clampHudRectToNearestDisplay(
      {
        x: Math.round(this.baseBounds.x + deltaX),
        y: Math.round(this.baseBounds.y + deltaY),
        width: this.baseBounds.width,
        height: this.baseBounds.height,
      },
      workAreas,
      isExpanded
        ? { margin: EDGE_MARGIN_PX }
        : {
            allowHorizontalHalfBleed: true,
            minVisibleHeight: 36,
          },
    );
    this.currentBounds = { x: nextX, y: nextY, width, height };
    this.window.setBounds({ x: nextX, y: nextY, width, height }, false);
  }

  beginDrag(): void {
    if (!this.window || this.window.isDestroyed() || this.mode === "hidden") return;
    const cursor = screen.getCursorScreenPoint();
    this.dragAnchor = {
      windowX: this.currentBounds.x,
      windowY: this.currentBounds.y,
      baseX: this.baseBounds.x,
      baseY: this.baseBounds.y,
      cursorX: cursor.x,
      cursorY: cursor.y,
    };
  }

  dragMove(): void {
    if (!this.window || this.window.isDestroyed() || this.mode === "hidden") return;
    const cursor = screen.getCursorScreenPoint();
    if (!this.dragAnchor) {
      this.beginDrag();
      return;
    }

    const rawDeltaX = Math.round(cursor.x - this.dragAnchor.cursorX);
    const rawDeltaY = Math.round(cursor.y - this.dragAnchor.cursorY);
    const workAreas = getAllDisplayWorkAreas();
    const width = this.currentBounds.width;
    const height = this.currentBounds.height;
    const clamped = clampHudRectToNearestDisplay(
      {
        x: Math.round(this.dragAnchor.windowX + rawDeltaX),
        y: Math.round(this.dragAnchor.windowY + rawDeltaY),
        width,
        height,
      },
      workAreas,
      {
        allowHorizontalHalfBleed: true,
        minVisibleHeight: 36,
      },
    );
    if (clamped.x === this.currentBounds.x && clamped.y === this.currentBounds.y) return;

    const appliedDeltaX = clamped.x - this.dragAnchor.windowX;
    const appliedDeltaY = clamped.y - this.dragAnchor.windowY;
    const isExpanded = width !== this.baseBounds.width || height !== this.baseBounds.height;

    this.userDragged = true;
    this.baseBounds = clampHudRectToNearestDisplay(
      {
        x: Math.round(this.dragAnchor.baseX + appliedDeltaX),
        y: Math.round(this.dragAnchor.baseY + appliedDeltaY),
        width: this.baseBounds.width,
        height: this.baseBounds.height,
      },
      workAreas,
      isExpanded
        ? { margin: EDGE_MARGIN_PX }
        : {
            allowHorizontalHalfBleed: true,
            minVisibleHeight: 36,
          },
    );
    this.currentBounds = { x: clamped.x, y: clamped.y, width, height };
    this.window.setBounds(this.currentBounds, false);
  }

  endDrag(): void {
    this.dragAnchor = null;
  }

  reclampToDisplays(): void {
    if (!this.window || this.window.isDestroyed() || this.mode === "hidden") return;
    const clampedBase = clampHudRectToNearestDisplay(this.baseBounds, getAllDisplayWorkAreas(), {
      margin: EDGE_MARGIN_PX,
    });
    this.applyFixedBounds(clampedBase, true);
  }

  pushState(snapshot: RecordingStateSnapshot): void {
    this.pendingState = snapshot;
    this.syncPersistentBanner(snapshot);
    const now = Date.now();
    const pruneQueue = (queue: readonly HudToastEntry[]): readonly HudToastEntry[] => {
      const pruned = pruneExpiredHudToasts(queue, now, snapshot.sessionId);
      return snapshot.discardConfirmExpiresAtMs === null
        ? dismissHudToast(pruned, "discard-confirm", now)
        : pruned;
    };
    const prevPendingCount = this.pendingToasts.length;
    this.pendingToasts = pruneQueue(this.pendingToasts);
    const pendingPruned = this.pendingToasts.length !== prevPendingCount;
    let activeChanged = false;
    if (this.activeToasts.length > 0) {
      const advanced = advanceHudToastQueue(
        this.activeToasts,
        this.activeToastHeadStartedAtMs,
        now,
      );
      const prevHeadSeq = advanced.queue[0]?.seq;
      const prunedActive = pruneQueue(advanced.queue);
      activeChanged =
        prunedActive.length !== this.activeToasts.length ||
        prunedActive[0]?.seq !== this.activeToasts[0]?.seq;
      this.activeToasts = prunedActive;
      this.activeToastHeadStartedAtMs =
        prunedActive.length === 0
          ? 0
          : prunedActive[0]?.seq === prevHeadSeq
            ? advanced.headStartedAtMs
            : now;
    }
    if (this.activeToastTimer !== null && (activeChanged || pendingPruned)) {
      const remainingMs = this.computeCombinedToastRemainingMs(now);
      if (remainingMs <= 0) {
        if (this.mode === "toast-only") {
          this.forceHide();
        } else {
          this.clearToastOnlyState();
          if (this.mode !== "hidden") {
            this.applyFixedBounds(this.baseBounds, false);
          }
        }
      } else {
        const computedDeadlineMs = now + remainingMs + 300;
        const nextDeadlineMs =
          this.toastDeadlineMs > 0
            ? Math.min(this.toastDeadlineMs, computedDeadlineMs)
            : computedDeadlineMs;
        this.scheduleToastWindowTimer(nextDeadlineMs, this.mode === "toast-only");
      }
    }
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
    const now = Date.now();
    if (toast.expiresAtMs !== undefined && now > toast.expiresAtMs) {
      return;
    }
    const toastDurationMs = clampToastDurationMs(toast.durationMs);
    const shouldResetQueue = Boolean(toast.resetQueue) || this.pendingRendererToastReset;
    this.pendingRendererToastReset = false;
    const normalizedToast: RecordingToastPayload = {
      ...toast,
      durationMs: toastDurationMs,
      ...(shouldResetQueue ? { resetQueue: true } : {}),
    };
    let remainingMs = 0;

    if (this.rendererSubscribed && this.window && !this.window.isDestroyed()) {
      this.pendingToasts = [];
      const advanced = advanceHudToastQueue(
        this.activeToasts,
        this.activeToastHeadStartedAtMs,
        now,
      );
      const prevHead = shouldResetQueue ? null : (advanced.queue[0] ?? null);
      const deliverySeq = ++this.toastSeq;
      const deliveredToast: RecordingToastPayload = {
        ...normalizedToast,
        deliverySeq,
      };
      const nextQueue = enqueueHudToast(
        advanced.queue,
        deliveredToast,
        deliverySeq,
        toastDurationMs,
        MAX_HUD_TOAST_QUEUE,
        now,
      );
      this.activeToasts = nextQueue;
      this.activeToastHeadStartedAtMs =
        nextQueue.length === 0
          ? 0
          : prevHead && nextQueue[0]?.seq === prevHead.seq
            ? advanced.headStartedAtMs
            : now;
      this.window.webContents.send(IPC_CHANNELS.recordingToast, deliveredToast);
      remainingMs = computeHudToastQueueRemainingMs(
        this.activeToasts,
        this.activeToastHeadStartedAtMs,
        now,
      );
    } else {
      if (shouldResetQueue) {
        this.pendingToastQueueReset = true;
        this.activeToasts = [];
        this.activeToastHeadStartedAtMs = 0;
      }
      const deliverySeq = ++this.toastSeq;
      const queuedToast: RecordingToastPayload = {
        ...normalizedToast,
        deliverySeq,
      };
      this.pendingToasts = enqueueHudToast(
        this.pendingToasts,
        queuedToast,
        deliverySeq,
        toastDurationMs,
        MAX_HUD_TOAST_QUEUE,
        now,
      );
      remainingMs = this.computeCombinedToastRemainingMs(now);
    }

    if (remainingMs <= 0) {
      return;
    }
    const nextDeadlineMs = now + remainingMs + 300;

    if (this.mode === "hidden" || this.mode === "toast-only") {
      const workAreas = getAllDisplayWorkAreas();
      const targetWorkArea = workAreas[0] ?? { x: 0, y: 0, width: 1440, height: 900 };
      const toastSize: Size = { width: TOAST_MIN_WIDTH, height: TOAST_EXTRA_HEIGHT + 8 };
      const bounds = computeTopRightBounds(toastSize, targetWorkArea);
      this.mode = "toast-only";
      this.hasActiveToast = false;
      this.applyFixedBounds(bounds, true);
      this.showWindowInactive();
      this.scheduleToastWindowTimer(nextDeadlineMs, true);
    } else if (this.window && !this.window.isDestroyed()) {
      this.expandForToastUntil(nextDeadlineMs);
    }
  }

  /**
   * Marks the HUD renderer as subscribed (called on `recording:get-state`) and replays any
   * unexpired pending toasts in FIFO order exactly once, preventing both cold-start drops and
   * duplicate sends.
   */
  flushPendingToast(sender?: Electron.WebContents): void {
    if (!this.window || this.window.isDestroyed()) return;
    if (sender && sender !== this.window.webContents) return;
    this.rendererSubscribed = true;
    const shouldReplayActive = this.needsFullToastReplay;
    const pendingResetsQueue = this.pendingToastQueueReset;
    this.needsFullToastReplay = false;
    this.pendingToastQueueReset = false;
    const now = Date.now();
    let queued = pruneExpiredHudToasts(this.pendingToasts, now, this.pendingState?.sessionId);
    if (this.pendingState?.discardConfirmExpiresAtMs === null) {
      queued = dismissHudToast(queued, "discard-confirm", now);
    }
    this.pendingToasts = [];
    // Advance and preserve existing active toasts so repeated getState() / flushPendingToast()
    // calls on the same page never wipe or shorten the currently displayed FIFO queue.
    const advanced = advanceHudToastQueue(this.activeToasts, this.activeToastHeadStartedAtMs, now);
    const prevHeadSeq = advanced.queue[0]?.seq;
    let survivingActive: readonly HudToastEntry[] = pendingResetsQueue
      ? []
      : pruneExpiredHudToasts(advanced.queue, now, this.pendingState?.sessionId);
    if (this.pendingState?.discardConfirmExpiresAtMs === null) {
      survivingActive = dismissHudToast(survivingActive, "discard-confirm", now);
    }

    let nextQueue: readonly HudToastEntry[];
    if (shouldReplayActive) {
      // Renderer reloaded (did-start-loading) with an empty toast queue: replay surviving active
      // toasts (with the head's remaining display duration) followed by pending toasts so main and
      // renderer stay 100% synchronized.
      const replaySources: Array<{
        readonly entry: HudToastEntry;
        readonly durationMs: number;
      }> = [];
      if (!pendingResetsQueue) {
        const survivingHeadStartedAtMs =
          survivingActive.length > 0 && survivingActive[0]?.seq === prevHeadSeq
            ? advanced.headStartedAtMs
            : now;
        for (let i = 0; i < survivingActive.length; i += 1) {
          const entry = survivingActive[i]!;
          if (entry.expiresAtMs !== undefined && now > entry.expiresAtMs) {
            continue;
          }
          const durationMs =
            i === 0
              ? computeHudToastQueueRemainingMs([entry], survivingHeadStartedAtMs, now)
              : entry.durationMs;
          if (durationMs <= 0) {
            continue;
          }
          replaySources.push({ entry, durationMs });
        }
      }
      for (const entry of queued) {
        if (entry.expiresAtMs !== undefined && now > entry.expiresAtMs) {
          continue;
        }
        replaySources.push({ entry, durationMs: entry.durationMs });
      }
      nextQueue = [];
      let isFirstSent = true;
      for (const { entry, durationMs } of replaySources) {
        const deliverySeq = ++this.toastSeq;
        const payload: RecordingToastPayload = {
          id: entry.id,
          deliverySeq,
          tone: entry.tone,
          title: entry.title,
          ...(entry.detail !== undefined ? { detail: entry.detail } : {}),
          durationMs,
          ...(entry.action !== undefined ? { action: entry.action } : {}),
          ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
          ...(entry.expiresAtMs !== undefined ? { expiresAtMs: entry.expiresAtMs } : {}),
          ...(isFirstSent ? { resetQueue: true } : {}),
        };
        isFirstSent = false;
        nextQueue = enqueueHudToast(
          nextQueue,
          payload,
          deliverySeq,
          durationMs,
          MAX_HUD_TOAST_QUEUE,
          now,
        );
        this.window.webContents.send(IPC_CHANNELS.recordingToast, payload);
      }
      this.activeToasts = nextQueue;
      this.activeToastHeadStartedAtMs = nextQueue.length === 0 ? 0 : now;
    } else {
      nextQueue = survivingActive;
      let isFirstQueued = true;
      for (const entry of queued) {
        if (entry.expiresAtMs !== undefined && now > entry.expiresAtMs) {
          continue;
        }
        const deliverySeq = entry.deliverySeq ?? ++this.toastSeq;
        const payload: RecordingToastPayload = {
          id: entry.id,
          deliverySeq,
          tone: entry.tone,
          title: entry.title,
          ...(entry.detail !== undefined ? { detail: entry.detail } : {}),
          durationMs: entry.durationMs,
          ...(entry.action !== undefined ? { action: entry.action } : {}),
          ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
          ...(entry.expiresAtMs !== undefined ? { expiresAtMs: entry.expiresAtMs } : {}),
          ...(pendingResetsQueue && isFirstQueued ? { resetQueue: true } : {}),
        };
        isFirstQueued = false;
        nextQueue = enqueueHudToast(
          nextQueue,
          payload,
          deliverySeq,
          entry.durationMs,
          MAX_HUD_TOAST_QUEUE,
          now,
        );
        this.window.webContents.send(IPC_CHANNELS.recordingToast, payload);
      }
      this.activeToasts = nextQueue;
      this.activeToastHeadStartedAtMs =
        nextQueue.length === 0
          ? 0
          : !pendingResetsQueue && prevHeadSeq !== undefined && nextQueue[0]?.seq === prevHeadSeq
            ? advanced.headStartedAtMs
            : now;
    }
    const remainingMs = computeHudToastQueueRemainingMs(
      this.activeToasts,
      this.activeToastHeadStartedAtMs,
      now,
    );
    if (remainingMs > 0 && this.mode !== "hidden") {
      const nextDeadlineMs = now + remainingMs + 300;
      if (this.mode === "toast-only") {
        this.scheduleToastWindowTimer(nextDeadlineMs, true);
      } else {
        this.expandForToastUntil(nextDeadlineMs);
      }
    }
  }

  /**
   * Synchronizes a manual or timer-driven toast dismissal from the HUD renderer back into the
   * main-process queue so a subsequent reload never replays an already-dismissed notification.
   */
  dismissToast(id: string, sender?: Electron.WebContents, deliverySeq?: number): void {
    if (!id) return;
    if (sender && this.window && !this.window.isDestroyed() && sender !== this.window.webContents) {
      return;
    }
    const now = Date.now();
    const advanced = advanceHudToastQueue(this.activeToasts, this.activeToastHeadStartedAtMs, now);
    const prevHeadSeq = advanced.queue[0]?.seq;
    const nextActive = dismissHudToast(advanced.queue, id, now, deliverySeq);
    this.pendingToasts = dismissHudToast(this.pendingToasts, id, now, deliverySeq);
    this.activeToasts = nextActive;
    this.activeToastHeadStartedAtMs =
      nextActive.length === 0
        ? 0
        : prevHeadSeq !== undefined && nextActive[0]?.seq === prevHeadSeq
          ? advanced.headStartedAtMs
          : now;

    const remainingMs = this.computeCombinedToastRemainingMs(now);
    if (remainingMs > 0 && this.mode !== "hidden") {
      const nextDeadlineMs = now + remainingMs + 300;
      if (this.mode === "toast-only") {
        this.scheduleToastWindowTimer(nextDeadlineMs, true);
      } else {
        this.expandForToastUntil(nextDeadlineMs);
      }
    } else if (this.activeToasts.length === 0 && this.pendingToasts.length === 0) {
      if (this.mode === "toast-only") {
        this.forceHide();
      } else {
        if (this.activeToastTimer !== null) {
          clearTimeout(this.activeToastTimer);
          this.activeToastTimer = null;
        }
        this.toastDeadlineMs = 0;
        this.hasActiveToast = false;
        if (this.mode !== "hidden") {
          this.applyFixedBounds(this.baseBounds, false);
        }
      }
    }
  }

  hide(): void {
    // Preserve an active standalone toast pill when async recording teardown calls hideHud()
    // right after emitToast() displayed a topology/failure alert.
    if (this.mode === "toast-only" && this.activeToastTimer !== null) {
      return;
    }
    this.forceHide();
  }

  private forceHide(): void {
    this.mode = "hidden";
    this.userDragged = false;
    this.dragAnchor = null;
    this.clearToastExpansion();
    this.pendingToasts = [];
    this.pendingToastQueueReset = false;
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

  getToastDeadlineMs(): number {
    return this.toastDeadlineMs;
  }

  destroy(): void {
    this.mode = "hidden";
    this.userDragged = false;
    this.dragAnchor = null;
    this.clearToastExpansion();
    this.pendingRendererToastReset = false;
    this.pendingState = null;
    this.pendingToasts = [];
    this.loaded = false;
    this.rendererSubscribed = false;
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
      case "toast-only":
        return { width: TOAST_MIN_WIDTH, height: TOAST_EXTRA_HEIGHT + 8 };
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
      // Keep the top-right anchor stable when collapsing/expanding after a user drag,
      // clamped strictly against the actual nearest display's workArea.
      const rightEdge = this.baseBounds.x + this.baseBounds.width;
      const candidateX = Math.round(rightEdge - size.width);
      return clampHudRectToNearestDisplay(
        { x: candidateX, y: this.baseBounds.y, width: size.width, height: size.height },
        getAllDisplayWorkAreas(),
        { margin: EDGE_MARGIN_PX },
      );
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

  private computeCombinedToastRemainingMs(now: number): number {
    const pendingRemainingMs =
      this.pendingToasts.length > 0
        ? computeHudToastQueueRemainingMs(this.pendingToasts, now, now)
        : 0;
    const includeActive =
      this.activeToasts.length > 0 &&
      (this.rendererSubscribed || (this.needsFullToastReplay && !this.pendingToastQueueReset));
    if (!includeActive) {
      return pendingRemainingMs;
    }
    const advanced = advanceHudToastQueue(this.activeToasts, this.activeToastHeadStartedAtMs, now);
    const activeRemainingMs = computeHudToastQueueRemainingMs(
      advanced.queue,
      advanced.headStartedAtMs,
      now,
    );
    return activeRemainingMs + pendingRemainingMs;
  }

  private scheduleToastWindowTimer(nextDeadlineMs: number, isToastOnly: boolean): void {
    this.toastDeadlineMs = nextDeadlineMs;
    if (this.activeToastTimer !== null) {
      clearTimeout(this.activeToastTimer);
      this.activeToastTimer = null;
    }
    const delayMs = Math.max(50, nextDeadlineMs - Date.now());
    this.activeToastTimer = setTimeout(() => {
      this.activeToastTimer = null;
      this.toastDeadlineMs = 0;
      this.activeToasts = [];
      this.activeToastHeadStartedAtMs = 0;
      if (isToastOnly) {
        if (this.mode === "toast-only") {
          this.forceHide();
        }
        return;
      }
      this.hasActiveToast = false;
      if (this.mode !== "hidden") {
        this.applyFixedBounds(this.baseBounds, false);
      }
    }, delayMs);
  }

  private expandForToastUntil(nextDeadlineMs: number): void {
    this.hasActiveToast = true;
    this.applyFixedBounds(this.baseBounds, false);
    this.scheduleToastWindowTimer(nextDeadlineMs, false);
  }

  private clearToastOnlyState(): void {
    if (this.activeToastTimer !== null) {
      clearTimeout(this.activeToastTimer);
      this.activeToastTimer = null;
    }
    this.toastDeadlineMs = 0;
    this.activeToasts = [];
    this.activeToastHeadStartedAtMs = 0;
    this.hasActiveToast = false;
    if (this.rendererSubscribed) {
      this.pendingRendererToastReset = true;
    }
  }

  private clearToastExpansion(): void {
    this.clearToastOnlyState();
    if (this.discardBannerTimer !== null) {
      clearTimeout(this.discardBannerTimer);
      this.discardBannerTimer = null;
    }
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
      ...(process.platform === "darwin" ? { hiddenInMissionControl: true } : {}),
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
    this.rendererSubscribed = false;
    this.needsFullToastReplay = false;
    this.window = win;

    win.webContents.on("did-start-loading", () => {
      if (this.window === win) {
        this.loaded = false;
        this.rendererSubscribed = false;
        this.needsFullToastReplay = true;
      }
    });

    win.webContents.on("did-finish-load", () => {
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
        this.rendererSubscribed = false;
        this.needsFullToastReplay = false;
        this.pendingToasts = [];
        this.clearToastExpansion();
        this.mode = "hidden";
      }
      if (!win.isDestroyed()) {
        win.destroy();
      }
    });

    win.on("closed", () => {
      if (this.window === win) {
        this.window = null;
        this.loaded = false;
        this.rendererSubscribed = false;
        this.needsFullToastReplay = false;
        this.pendingToasts = [];
        this.clearToastExpansion();
        this.mode = "hidden";
      }
    });

    loadHudRenderer(win);
    return win;
  }
}
