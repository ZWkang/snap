import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { Rect } from "@snap/core";
import {
  app,
  BrowserWindow,
  nativeImage,
  screen,
  type Rectangle,
  type WebContents,
} from "electron";
import {
  IPC_CHANNELS,
  PIN_MAX_OPACITY,
  PIN_MAX_ZOOM,
  PIN_MIN_OPACITY,
  PIN_MIN_ZOOM,
  type PinActionFeedbackPayload,
  type PinSourceKind,
  type PinUpdatePatch,
  type PinWindowState,
} from "../shared/ipc";
import {
  isQuarterTurnRotation,
  normalizePinRotation,
  type PinRotation,
} from "../shared/pin-transform";
import { createAppDragIcon } from "./icons";
import {
  PIN_COLLAPSED_THUMBNAIL_SIZE,
  clampBoundsToWorkArea,
  computeAnchoredDragBounds,
  computeCollapsedThumbnailBounds,
  computeExpandedPinBounds,
  computePinProportionalSize,
  computeRotatedPinLayout,
  selectPinForClickThroughToggle,
  type PinDisplayArea,
  type PinDragAnchor,
} from "./pin-bounds";
import { collectCgWindowIds } from "./recording/window-id";
import { canDecodeAsDragIconBuffer } from "./studio-window-helpers";

const MAX_PIN_WINDOWS = 16;
const MAX_CLOSED_PIN_HISTORY = 10;

export interface ClosedPinSnapshot {
  readonly itemId: string;
  readonly bounds: Rect;
  readonly opacity: number;
  readonly rotation?: PinRotation;
  readonly flipX?: boolean;
  readonly flipY?: boolean;
  readonly sourceKind?: PinSourceKind;
  readonly sourceText?: string;
  readonly colorHex?: string;
}
const MIN_PIN_DIMENSION = 160;
const MAX_PIN_DIMENSION = 1600;
const MIN_SHORT_DIMENSION = 48;
const CASCADE_STEP_PX = 24;
const CASCADE_MODULO = 6;

export interface CreatePinInput {
  readonly itemId: string;
  readonly imageUrl: string;
  readonly width: number;
  readonly height: number;
  readonly scaleFactor: number;
  readonly bounds?: Rect;
  readonly initialOpacity?: number;
  readonly initialRotation?: PinRotation;
  readonly initialFlipX?: boolean;
  readonly initialFlipY?: boolean;
  readonly sourceKind?: PinSourceKind;
  readonly sourceText?: string;
  readonly colorHex?: string;
}

export interface CreatePinResult {
  readonly state: PinWindowState;
  readonly deduplicated: boolean;
}

export type UpdatePinPatch = PinUpdatePatch;

export interface RefreshPinItemInput {
  readonly id: string;
  readonly imageUrl: string;
  readonly width: number;
  readonly height: number;
  readonly scaleFactor: number;
}

interface PinEntry {
  readonly pinId: string;
  readonly window: BrowserWindow;
  baseWidth: number;
  baseHeight: number;
  baseAspectRatio: number;
  aspectRatio: number;
  state: PinWindowState;
  loaded: boolean;
  shown: boolean;
  savedBounds: Rectangle | null;
  expandedSize: { readonly width: number; readonly height: number } | null;
  dragAnchor: PinDragAnchor | null;
  resizingProgrammatically: boolean;
}

function clampNumber(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

function getAllDisplayAreas(): PinDisplayArea[] {
  return screen.getAllDisplays().map((display) => ({
    bounds: display.bounds,
    workArea: display.workArea,
  }));
}

function computeEffectiveZoom(
  baseWidth: number,
  baseHeight: number,
  width: number,
  height: number,
): number {
  const baseMax = Math.max(baseWidth, baseHeight, 1);
  const currentMax = Math.max(width, height, 1);
  return Number((currentMax / baseMax).toFixed(3));
}

function computeProportionalSize(
  baseWidth: number,
  baseHeight: number,
  aspectRatio: number,
  zoom: number,
  maxWidth = MAX_PIN_DIMENSION,
  maxHeight = MAX_PIN_DIMENSION,
): { readonly width: number; readonly height: number; readonly effectiveZoom: number } {
  return computePinProportionalSize({
    baseWidth,
    baseHeight,
    aspectRatio,
    zoom,
    maxWidth: clampNumber(maxWidth, MIN_PIN_DIMENSION, MAX_PIN_DIMENSION),
    maxHeight: clampNumber(maxHeight, MIN_PIN_DIMENSION, MAX_PIN_DIMENSION),
    minLongestEdge: MIN_PIN_DIMENSION,
    minShortEdge: MIN_SHORT_DIMENSION,
  });
}

function computeInitialBounds(
  input: CreatePinInput,
  existingCount: number,
): {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly baseWidth: number;
  readonly baseHeight: number;
  readonly aspectRatio: number;
} {
  const logicalW = Math.max(1, Math.round(input.width));
  const logicalH = Math.max(1, Math.round(input.height));

  if (input.bounds) {
    const sourceW = input.bounds.width > 0 ? input.bounds.width : logicalW;
    const sourceH = input.bounds.height > 0 ? input.bounds.height : logicalH;
    const aspectRatio = sourceW / Math.max(1, sourceH);
    const targetDisplay = screen.getDisplayMatching({
      x: Math.round(input.bounds.x),
      y: Math.round(input.bounds.y),
      width: Math.max(1, Math.round(sourceW)),
      height: Math.max(1, Math.round(sourceH)),
    });
    const maxW = Math.min(
      MAX_PIN_DIMENSION,
      Math.max(MIN_PIN_DIMENSION, targetDisplay.workArea.width),
    );
    const maxH = Math.min(
      MAX_PIN_DIMENSION,
      Math.max(MIN_PIN_DIMENSION, targetDisplay.workArea.height),
    );
    const sized = computeProportionalSize(sourceW, sourceH, aspectRatio, 1, maxW, maxH);
    const clamped = clampBoundsToWorkArea(
      {
        x: Math.round(input.bounds.x),
        y: Math.round(input.bounds.y),
        width: sized.width,
        height: sized.height,
      },
      targetDisplay.workArea,
    );
    return {
      x: clamped.x,
      y: clamped.y,
      width: clamped.width,
      height: clamped.height,
      baseWidth: clamped.width,
      baseHeight: clamped.height,
      aspectRatio,
    };
  }

  const aspectRatio = logicalW / Math.max(1, logicalH);
  const cursorPoint = screen.getCursorScreenPoint();
  const workArea = screen.getDisplayNearestPoint(cursorPoint).workArea;
  const maxFitW = Math.min(
    MAX_PIN_DIMENSION,
    Math.max(MIN_PIN_DIMENSION, Math.round(workArea.width * 0.72)),
  );
  const maxFitH = Math.min(
    MAX_PIN_DIMENSION,
    Math.max(MIN_PIN_DIMENSION, Math.round(workArea.height * 0.72)),
  );

  const sized = computeProportionalSize(logicalW, logicalH, aspectRatio, 1, maxFitW, maxFitH);
  const cascadeOffset = (existingCount % CASCADE_MODULO) * CASCADE_STEP_PX;
  const centeredX = workArea.x + Math.round((workArea.width - sized.width) / 2) + cascadeOffset;
  const centeredY = workArea.y + Math.round((workArea.height - sized.height) / 2) + cascadeOffset;

  const clamped = clampBoundsToWorkArea(
    {
      x: centeredX,
      y: centeredY,
      width: sized.width,
      height: sized.height,
    },
    workArea,
  );

  return {
    x: clamped.x,
    y: clamped.y,
    width: clamped.width,
    height: clamped.height,
    baseWidth: clamped.width,
    baseHeight: clamped.height,
    aspectRatio,
  };
}

function loadPinRenderer(win: BrowserWindow): void {
  const rendererUrl = process.env.ELECTRON_RENDERER_URL;
  const fallbackFile = fileURLToPath(new URL("../renderer/pin.html", import.meta.url));
  if (!app.isPackaged && rendererUrl) {
    const pinUrl = new URL("pin.html", rendererUrl.endsWith("/") ? rendererUrl : `${rendererUrl}/`);
    void win.loadURL(pinUrl.toString()).catch(() => {
      if (!win.isDestroyed()) {
        void win.loadFile(fallbackFile);
      }
    });
  } else {
    void win.loadFile(fallbackFile);
  }
}

function applyPinWindowBehavior(win: BrowserWindow): void {
  if (process.platform === "darwin") {
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    win.setAlwaysOnTop(true, "floating");
  } else {
    win.setAlwaysOnTop(true, "floating");
  }
}

export class PinManager {
  private readonly pins = new Map<string, PinEntry>();
  private readonly creationOrder: string[] = [];
  private readonly mruOrder: string[] = [];
  private readonly closedHistory: ClosedPinSnapshot[] = [];
  private captureExcluded = false;

  getClosedPinCount(): number {
    return this.closedHistory.length;
  }

  popLastClosedPin(): ClosedPinSnapshot | null {
    return this.closedHistory.pop() ?? null;
  }

  removeClosedHistoryForItem(itemId: string): void {
    for (let i = this.closedHistory.length - 1; i >= 0; i -= 1) {
      if (this.closedHistory[i]?.itemId === itemId) {
        this.closedHistory.splice(i, 1);
      }
    }
  }

  private recordClosedSnapshot(entry: PinEntry): void {
    const rawBounds = !entry.window.isDestroyed()
      ? entry.window.getBounds()
      : (entry.savedBounds ?? {
          x: 0,
          y: 0,
          width: entry.state.width,
          height: entry.state.height,
        });
    // Deduplicate same itemId so reopening cycles distinct pins
    this.removeClosedHistoryForItem(entry.state.itemId);
    const recordWidth =
      entry.state.collapsed && entry.expandedSize ? entry.expandedSize.width : rawBounds.width;
    const recordHeight =
      entry.state.collapsed && entry.expandedSize ? entry.expandedSize.height : rawBounds.height;
    this.closedHistory.push({
      itemId: entry.state.itemId,
      bounds: {
        x: rawBounds.x,
        y: rawBounds.y,
        width: recordWidth,
        height: recordHeight,
      },
      opacity: entry.state.opacity,
      rotation: entry.state.rotation,
      flipX: entry.state.flipX,
      flipY: entry.state.flipY,
      ...(entry.state.sourceKind ? { sourceKind: entry.state.sourceKind } : {}),
      ...(entry.state.sourceText !== undefined ? { sourceText: entry.state.sourceText } : {}),
      ...(entry.state.colorHex !== undefined ? { colorHex: entry.state.colorHex } : {}),
    });
    if (this.closedHistory.length > MAX_CLOSED_PIN_HISTORY) {
      this.closedHistory.shift();
    }
  }

  getWindowIds(): readonly number[] {
    return collectCgWindowIds(Array.from(this.pins.values(), (entry) => entry.window));
  }

  setCaptureExcluded(excluded: boolean): void {
    this.captureExcluded = excluded;
    if (process.platform !== "win32") return;
    for (const entry of this.pins.values()) {
      if (!entry.window.isDestroyed()) {
        entry.window.setContentProtection(excluded);
      }
    }
  }

  getPinCount(): number {
    return this.pins.size;
  }

  getEntry(
    pinId: string,
  ): { readonly window: BrowserWindow; readonly state: PinWindowState } | null {
    const entry = this.pins.get(pinId);
    if (!entry || entry.window.isDestroyed()) return null;
    return { window: entry.window, state: entry.state };
  }

  createPin(input: CreatePinInput): CreatePinResult {
    // Fix #2: Deduplicate by itemId — surface & highlight existing pin instead of stacking windows
    const existing = this.findEntryByItemId(input.itemId);
    if (existing && !existing.window.isDestroyed()) {
      const win = existing.window;
      if (!win.isVisible()) {
        if (existing.savedBounds) {
          const targetDisplay = screen.getDisplayMatching(existing.savedBounds);
          const restored = clampBoundsToWorkArea(existing.savedBounds, targetDisplay.workArea);
          existing.resizingProgrammatically = true;
          try {
            win.setBounds(restored, false);
          } finally {
            existing.resizingProgrammatically = false;
          }
        }
        existing.shown = true;
        win.showInactive();
        applyPinWindowBehavior(win);
        win.setOpacity(existing.state.opacity);
        win.setIgnoreMouseEvents(existing.state.clickThrough, { forward: true });
      } else {
        win.moveTop();
      }

      if (existing.state.collapsed) {
        this.updatePin(existing.pinId, { collapsed: false });
      }
      if (!existing.state.sourceKind || existing.state.sourceKind === "image") {
        this.refreshItemPins({
          id: input.itemId,
          imageUrl: input.imageUrl,
          width: input.width,
          height: input.height,
          scaleFactor: input.scaleFactor > 0 ? input.scaleFactor : existing.state.scaleFactor,
        });
      }

      const nextPulse = (existing.state.pulseToken ?? 0) + 1;
      existing.state = {
        ...existing.state,
        imageUrl: input.imageUrl,
        scaleFactor: input.scaleFactor > 0 ? input.scaleFactor : existing.state.scaleFactor,
        pulseToken: nextPulse,
      };
      this.touchPin(existing.pinId);
      if (existing.loaded && !win.isDestroyed()) {
        win.webContents.send(IPC_CHANNELS.pinStateChanged, existing.state);
      }
      return { state: existing.state, deduplicated: true };
    }

    while (this.pins.size >= MAX_PIN_WINDOWS) {
      const oldestPinId = this.creationOrder.shift();
      if (!oldestPinId) break;
      const oldest = this.pins.get(oldestPinId);
      this.pins.delete(oldestPinId);
      this.removeFromOrder(this.mruOrder, oldestPinId);
      if (oldest && !oldest.window.isDestroyed()) {
        oldest.window.destroy();
      }
    }

    const pinId = randomUUID();
    const initial = computeInitialBounds(input, this.pins.size);
    const safeScale = input.scaleFactor > 0 ? input.scaleFactor : 1;

    const initialRotation = normalizePinRotation(input.initialRotation ?? 0);
    const initialFlipX = Boolean(input.initialFlipX);
    const initialFlipY = Boolean(input.initialFlipY);
    const initialQuarterTurn = isQuarterTurnRotation(initialRotation);
    const initialAspect = initialQuarterTurn
      ? 1 / Math.max(0.01, initial.aspectRatio)
      : initial.aspectRatio;
    const initialBounds = initialQuarterTurn
      ? computeRotatedPinLayout({
          currentBounds: {
            x: initial.x,
            y: initial.y,
            width: initial.width,
            height: initial.height,
          },
          baseWidth: initial.baseWidth,
          baseHeight: initial.baseHeight,
          baseAspectRatio: initial.aspectRatio,
          zoom: 1,
          rotation: initialRotation,
          workArea: screen.getDisplayMatching({
            x: initial.x,
            y: initial.y,
            width: initial.width,
            height: initial.height,
          }).workArea,
          maxDimension: MAX_PIN_DIMENSION,
          minLongestEdge: MIN_PIN_DIMENSION,
          minShortEdge: MIN_SHORT_DIMENSION,
        }).bounds
      : {
          x: initial.x,
          y: initial.y,
          width: initial.width,
          height: initial.height,
        };

    const win = new BrowserWindow({
      x: initialBounds.x,
      y: initialBounds.y,
      width: initialBounds.width,
      height: initialBounds.height,
      minWidth: MIN_SHORT_DIMENSION,
      minHeight: MIN_SHORT_DIMENSION,
      maxWidth: MAX_PIN_DIMENSION,
      maxHeight: MAX_PIN_DIMENSION,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      // Disable native AppKit shadow on transparent frameless windows so programmatic setBounds
      // zoom (e.g. 100% -> 110%) never leaves stale translucent gray shadow bands around the edges.
      hasShadow: false,
      alwaysOnTop: true,
      resizable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      acceptFirstMouse: true,
      show: false,
      webPreferences: {
        preload: fileURLToPath(new URL("../preload/index.cjs", import.meta.url)),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    applyPinWindowBehavior(win);
    if (process.platform === "win32" && this.captureExcluded) {
      win.setContentProtection(true);
    }
    if (initialAspect > 0) {
      win.setAspectRatio(initialAspect);
    }

    const resolvedOpacity = clampNumber(
      typeof input.initialOpacity === "number" && Number.isFinite(input.initialOpacity)
        ? input.initialOpacity
        : 1,
      PIN_MIN_OPACITY,
      PIN_MAX_OPACITY,
    );

    const state: PinWindowState = {
      pinId,
      itemId: input.itemId,
      imageUrl: input.imageUrl,
      width: initialBounds.width,
      height: initialBounds.height,
      scaleFactor: safeScale,
      opacity: resolvedOpacity,
      zoom: 1,
      clickThrough: false,
      rotation: initialRotation,
      flipX: initialFlipX,
      flipY: initialFlipY,
      collapsed: false,
      ...(input.sourceKind ? { sourceKind: input.sourceKind } : {}),
      ...(input.sourceText !== undefined ? { sourceText: input.sourceText } : {}),
      ...(input.colorHex !== undefined ? { colorHex: input.colorHex } : {}),
      pulseToken: 0,
    };

    const entry: PinEntry = {
      pinId,
      window: win,
      baseWidth: initial.baseWidth,
      baseHeight: initial.baseHeight,
      baseAspectRatio: initial.aspectRatio,
      aspectRatio: initialAspect,
      state,
      loaded: false,
      shown: false,
      savedBounds: null,
      expandedSize: null,
      dragAnchor: null,
      resizingProgrammatically: false,
    };

    this.pins.set(pinId, entry);
    this.creationOrder.push(pinId);
    this.touchPin(pinId);

    // Fix #5: Use showInactive() so creating a floating pin never steals focus from IDE/terminal
    const showPinInactively = () => {
      if (win.isDestroyed() || entry.shown) return;
      entry.shown = true;
      win.showInactive();
      applyPinWindowBehavior(win);
      if (entry.state.opacity < 1) {
        win.setOpacity(entry.state.opacity);
      }
    };

    win.once("ready-to-show", showPinInactively);

    win.webContents.once("did-finish-load", () => {
      if (win.isDestroyed()) return;
      entry.loaded = true;
      win.webContents.send(IPC_CHANNELS.pinInit, entry.state);
      showPinInactively();
    });

    win.on("focus", () => {
      this.touchPin(pinId);
    });

    win.on("moved", () => {
      this.touchPin(pinId);
    });

    win.on("resized", () => {
      this.touchPin(pinId);
      if (entry.resizingProgrammatically || win.isDestroyed() || entry.state.collapsed) return;
      const bounds = win.getBounds();
      const quarterTurn = isQuarterTurnRotation(entry.state.rotation);
      const effBaseW = quarterTurn ? entry.baseHeight : entry.baseWidth;
      const effBaseH = quarterTurn ? entry.baseWidth : entry.baseHeight;
      const nextZoom = computeEffectiveZoom(effBaseW, effBaseH, bounds.width, bounds.height);
      entry.state = {
        ...entry.state,
        width: bounds.width,
        height: bounds.height,
        zoom: nextZoom,
      };
      if (entry.loaded) {
        win.webContents.send(IPC_CHANNELS.pinStateChanged, entry.state);
      }
    });

    win.on("closed", () => {
      this.pins.delete(pinId);
      this.removeFromOrder(this.creationOrder, pinId);
      this.removeFromOrder(this.mruOrder, pinId);
    });

    loadPinRenderer(win);
    return { state, deduplicated: false };
  }

  /**
   * Fix #2 (part 2): Live-sync open pins whenever Studio saves annotations or burns in redactions.
   */
  refreshItemPins(item: RefreshPinItemInput): void {
    const logicalW = Math.max(1, Math.round(item.width));
    const logicalH = Math.max(1, Math.round(item.height));

    for (const entry of this.pins.values()) {
      if (entry.window.isDestroyed() || entry.state.itemId !== item.id) {
        continue;
      }
      const win = entry.window;
      const currentBounds = win.getBounds();
      const targetDisplay = screen.getDisplayMatching(currentBounds);
      const workArea = targetDisplay.workArea;

      const prevBaseAspect = entry.baseAspectRatio;
      const nextBaseAspect = logicalW / Math.max(1, logicalH);
      let nextWidth = entry.state.width;
      let nextHeight = entry.state.height;
      let nextZoom = entry.state.zoom;

      if (Math.abs(prevBaseAspect - nextBaseAspect) > 0.005) {
        const maxFitW = Math.min(
          MAX_PIN_DIMENSION,
          Math.max(MIN_PIN_DIMENSION, Math.round(workArea.width * 0.72)),
        );
        const maxFitH = Math.min(
          MAX_PIN_DIMENSION,
          Math.max(MIN_PIN_DIMENSION, Math.round(workArea.height * 0.72)),
        );
        const baseSized = computeProportionalSize(
          logicalW,
          logicalH,
          nextBaseAspect,
          1,
          maxFitW,
          maxFitH,
        );
        entry.baseWidth = baseSized.width;
        entry.baseHeight = baseSized.height;
        entry.baseAspectRatio = nextBaseAspect;

        const rotated = computeRotatedPinLayout({
          currentBounds,
          baseWidth: entry.baseWidth,
          baseHeight: entry.baseHeight,
          baseAspectRatio: entry.baseAspectRatio,
          zoom: entry.state.zoom,
          rotation: entry.state.rotation,
          workArea,
          maxDimension: MAX_PIN_DIMENSION,
          minLongestEdge: MIN_PIN_DIMENSION,
          minShortEdge: MIN_SHORT_DIMENSION,
        });
        entry.aspectRatio = rotated.aspectRatio;
        if (entry.state.collapsed) {
          entry.expandedSize = { width: rotated.bounds.width, height: rotated.bounds.height };
        } else {
          win.setAspectRatio(rotated.aspectRatio);
          nextWidth = rotated.bounds.width;
          nextHeight = rotated.bounds.height;
          nextZoom = rotated.effectiveZoom;

          entry.resizingProgrammatically = true;
          try {
            win.setBounds(rotated.bounds, false);
            if (entry.savedBounds && !win.isVisible()) {
              entry.savedBounds = rotated.bounds;
            }
          } finally {
            entry.resizingProgrammatically = false;
          }
        }
      }

      entry.state = {
        ...entry.state,
        imageUrl: item.imageUrl,
        scaleFactor: item.scaleFactor > 0 ? item.scaleFactor : entry.state.scaleFactor,
        width: nextWidth,
        height: nextHeight,
        zoom: nextZoom,
      };
      if (entry.loaded && !win.isDestroyed()) {
        win.webContents.send(IPC_CHANNELS.pinStateChanged, entry.state);
      }
    }
  }

  updatePin(pinId: string, patch: UpdatePinPatch): PinWindowState | null {
    const entry = this.pins.get(pinId);
    if (!entry || entry.window.isDestroyed()) {
      return null;
    }

    const win = entry.window;
    let nextOpacity = entry.state.opacity;
    let nextWidth = entry.state.width;
    let nextHeight = entry.state.height;
    let nextZoom = entry.state.zoom;
    let nextClickThrough = entry.state.clickThrough;
    let nextRotation = entry.state.rotation;
    let nextFlipX = entry.state.flipX;
    let nextFlipY = entry.state.flipY;
    let nextCollapsed = entry.state.collapsed;

    if (patch.opacity !== undefined && Number.isFinite(patch.opacity)) {
      nextOpacity = Number(clampNumber(patch.opacity, PIN_MIN_OPACITY, PIN_MAX_OPACITY).toFixed(3));
      win.setOpacity(nextOpacity);
    }

    if (patch.flipX !== undefined) {
      nextFlipX = Boolean(patch.flipX);
    }
    if (patch.flipY !== undefined) {
      nextFlipY = Boolean(patch.flipY);
    }

    const applyBoundsProgrammatically = (bounds: Rectangle): void => {
      entry.resizingProgrammatically = true;
      try {
        win.setBounds(bounds, false);
        if (entry.savedBounds && !win.isVisible()) {
          entry.savedBounds = bounds;
        }
      } finally {
        entry.resizingProgrammatically = false;
      }
    };

    if (patch.collapsed !== undefined && patch.collapsed !== entry.state.collapsed) {
      nextCollapsed = patch.collapsed;
      const currentBounds = win.getBounds();
      const targetDisplay = screen.getDisplayMatching(currentBounds);
      const workArea = targetDisplay.workArea;

      if (nextCollapsed) {
        entry.expandedSize = { width: currentBounds.width, height: currentBounds.height };
        const collapsedBounds = computeCollapsedThumbnailBounds(
          currentBounds,
          workArea,
          PIN_COLLAPSED_THUMBNAIL_SIZE,
        );
        win.setResizable(false);
        win.setAspectRatio(1);
        applyBoundsProgrammatically(collapsedBounds);
        nextWidth = collapsedBounds.width;
        nextHeight = collapsedBounds.height;
      } else {
        const rotatedLayout = computeRotatedPinLayout({
          currentBounds,
          baseWidth: entry.baseWidth,
          baseHeight: entry.baseHeight,
          baseAspectRatio: entry.baseAspectRatio,
          zoom: nextZoom,
          rotation: nextRotation,
          workArea,
          maxDimension: MAX_PIN_DIMENSION,
          minLongestEdge: MIN_PIN_DIMENSION,
          minShortEdge: MIN_SHORT_DIMENSION,
        });
        const targetSize = entry.expandedSize ?? {
          width: rotatedLayout.bounds.width,
          height: rotatedLayout.bounds.height,
        };
        const restoredBounds = computeExpandedPinBounds(currentBounds, targetSize, workArea);
        entry.aspectRatio = rotatedLayout.aspectRatio;
        win.setResizable(true);
        win.setAspectRatio(rotatedLayout.aspectRatio);
        applyBoundsProgrammatically(restoredBounds);
        entry.expandedSize = null;
        nextWidth = restoredBounds.width;
        nextHeight = restoredBounds.height;
      }
    }

    if (patch.rotation !== undefined) {
      const normalizedRotation = normalizePinRotation(patch.rotation);
      if (normalizedRotation !== nextRotation) {
        const prevQuarter = isQuarterTurnRotation(nextRotation);
        const nextQuarter = isQuarterTurnRotation(normalizedRotation);
        nextRotation = normalizedRotation;
        if (prevQuarter !== nextQuarter) {
          const currentBounds = win.getBounds();
          const targetDisplay = screen.getDisplayMatching(currentBounds);
          const workArea = targetDisplay.workArea;
          const rotated = computeRotatedPinLayout({
            currentBounds,
            baseWidth: entry.baseWidth,
            baseHeight: entry.baseHeight,
            baseAspectRatio: entry.baseAspectRatio,
            zoom: nextZoom,
            rotation: nextRotation,
            workArea,
            maxDimension: MAX_PIN_DIMENSION,
            minLongestEdge: MIN_PIN_DIMENSION,
            minShortEdge: MIN_SHORT_DIMENSION,
          });
          entry.aspectRatio = rotated.aspectRatio;
          if (nextCollapsed) {
            entry.expandedSize = { width: rotated.bounds.width, height: rotated.bounds.height };
          } else {
            win.setAspectRatio(rotated.aspectRatio);
            applyBoundsProgrammatically(rotated.bounds);
            nextWidth = rotated.bounds.width;
            nextHeight = rotated.bounds.height;
            nextZoom = rotated.effectiveZoom;
          }
        }
      }
    }

    if (
      !nextCollapsed &&
      patch.zoom !== undefined &&
      Number.isFinite(patch.zoom) &&
      patch.zoom > 0
    ) {
      const clampedZoom = clampNumber(patch.zoom, PIN_MIN_ZOOM, PIN_MAX_ZOOM);
      const currentBounds = win.getBounds();
      const targetDisplay = screen.getDisplayMatching(currentBounds);
      const workArea = targetDisplay.workArea;
      const rotated = computeRotatedPinLayout({
        currentBounds,
        baseWidth: entry.baseWidth,
        baseHeight: entry.baseHeight,
        baseAspectRatio: entry.baseAspectRatio,
        zoom: clampedZoom,
        rotation: nextRotation,
        workArea,
        maxDimension: MAX_PIN_DIMENSION,
        minLongestEdge: MIN_PIN_DIMENSION,
        minShortEdge: MIN_SHORT_DIMENSION,
      });
      nextWidth = rotated.bounds.width;
      nextHeight = rotated.bounds.height;
      nextZoom = rotated.effectiveZoom;
      applyBoundsProgrammatically(rotated.bounds);
    }

    if (patch.clickThrough !== undefined) {
      nextClickThrough = patch.clickThrough;
      win.setIgnoreMouseEvents(nextClickThrough, { forward: true });
      if (nextClickThrough && win.isFocused()) {
        win.blur();
      }
    }

    const nextState: PinWindowState = {
      ...entry.state,
      opacity: nextOpacity,
      width: nextWidth,
      height: nextHeight,
      zoom: nextZoom,
      clickThrough: nextClickThrough,
      rotation: nextRotation,
      flipX: nextFlipX,
      flipY: nextFlipY,
      collapsed: nextCollapsed,
    };

    entry.state = nextState;
    this.touchPin(pinId);

    if (entry.loaded && !win.isDestroyed()) {
      win.webContents.send(IPC_CHANNELS.pinStateChanged, nextState);
    }

    return nextState;
  }

  sendActionFeedback(pinId: string, payload: PinActionFeedbackPayload): void {
    const entry = this.pins.get(pinId);
    if (!entry || !entry.loaded || entry.window.isDestroyed()) return;
    entry.window.webContents.send(IPC_CHANNELS.pinActionFeedback, payload);
  }

  closePin(pinId: string, options?: { readonly recordHistory?: boolean }): void {
    const entry = this.pins.get(pinId);
    if (!entry) return;
    if (options?.recordHistory !== false) {
      this.recordClosedSnapshot(entry);
    }
    this.pins.delete(pinId);
    this.removeFromOrder(this.creationOrder, pinId);
    this.removeFromOrder(this.mruOrder, pinId);
    if (!entry.window.isDestroyed()) {
      entry.window.close();
    }
  }

  closeByItemId(itemId: string, options?: { readonly recordHistory?: boolean }): boolean {
    const matchingPinIds: string[] = [];
    for (const entry of this.pins.values()) {
      if (entry.state.itemId === itemId) {
        matchingPinIds.push(entry.pinId);
      }
    }
    for (const pinId of matchingPinIds) {
      this.closePin(pinId, options);
    }
    if (options?.recordHistory === false) {
      this.removeClosedHistoryForItem(itemId);
    }
    return matchingPinIds.length > 0;
  }

  startNativeFileDrag(pinId: string, filePath: string, previewPngBuffer: Buffer | null): boolean {
    const entry = this.pins.get(pinId);
    if (!entry || entry.window.isDestroyed()) return false;
    let icon = canDecodeAsDragIconBuffer(previewPngBuffer)
      ? nativeImage.createFromBuffer(Buffer.from(previewPngBuffer))
      : nativeImage.createEmpty();
    if (icon.isEmpty()) {
      icon = createAppDragIcon();
    }
    if (icon.isEmpty()) {
      return false;
    }
    const size = icon.getSize();
    const maxEdge = 96;
    if (size.width > maxEdge || size.height > maxEdge) {
      const scale = maxEdge / Math.max(size.width, size.height);
      icon = icon.resize({
        width: Math.max(16, Math.round(size.width * scale)),
        height: Math.max(16, Math.round(size.height * scale)),
        quality: "good",
      });
    }
    if (icon.isEmpty()) {
      return false;
    }
    entry.window.webContents.startDrag({ file: filePath, icon });
    return true;
  }

  getStateForWebContents(sender: WebContents): PinWindowState | null {
    const entry = this.findEntryByWebContents(sender);
    if (!entry || entry.window.isDestroyed()) return null;
    entry.loaded = true;
    if (!entry.shown) {
      entry.shown = true;
      entry.window.showInactive();
      applyPinWindowBehavior(entry.window);
    }
    return entry.state;
  }

  /**
   * Fix #1: Anchored drag using native global DIP cursor coordinates (zero mixed-DPI drift)
   * with workArea boundary guards across single & multi-display setups.
   */
  beginDrag(sender: WebContents): void {
    const entry = this.findEntryByWebContents(sender);
    if (!entry || entry.window.isDestroyed()) return;
    const bounds = entry.window.getBounds();
    const cursor = screen.getCursorScreenPoint();
    entry.dragAnchor = {
      windowX: bounds.x,
      windowY: bounds.y,
      cursorX: cursor.x,
      cursorY: cursor.y,
    };
    this.touchPin(entry.pinId);
  }

  dragMove(sender: WebContents): void {
    const entry = this.findEntryByWebContents(sender);
    if (!entry || entry.window.isDestroyed()) return;
    const win = entry.window;
    const bounds = win.getBounds();
    const cursor = screen.getCursorScreenPoint();
    if (!entry.dragAnchor) {
      entry.dragAnchor = {
        windowX: bounds.x,
        windowY: bounds.y,
        cursorX: cursor.x,
        cursorY: cursor.y,
      };
      return;
    }

    const nextBounds = computeAnchoredDragBounds({
      anchor: entry.dragAnchor,
      cursor,
      size: { width: bounds.width, height: bounds.height },
      displays: getAllDisplayAreas(),
    });
    if (nextBounds.x === bounds.x && nextBounds.y === bounds.y) return;

    entry.resizingProgrammatically = true;
    try {
      win.setBounds(nextBounds, false);
    } finally {
      entry.resizingProgrammatically = false;
    }
    this.touchPin(entry.pinId);
  }

  endDrag(sender: WebContents): void {
    const entry = this.findEntryByWebContents(sender);
    if (!entry || entry.window.isDestroyed()) return;
    entry.dragAnchor = null;

    // Settle cleanly inside the nearest display's workArea (protects against uneven monitor edges)
    const win = entry.window;
    const bounds = win.getBounds();
    const cursor = screen.getCursorScreenPoint();
    const targetDisplay = screen.getDisplayNearestPoint(cursor);
    const settled = clampBoundsToWorkArea(bounds, targetDisplay.workArea);
    if (settled.x !== bounds.x || settled.y !== bounds.y) {
      entry.resizingProgrammatically = true;
      try {
        win.setBounds(settled, false);
      } finally {
        entry.resizingProgrammatically = false;
      }
    }
  }

  movePinBy(sender: WebContents, dx: number, dy: number): void {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    const entry = this.findEntryByWebContents(sender);
    if (!entry || entry.window.isDestroyed()) return;
    const win = entry.window;
    const bounds = win.getBounds();
    const raw = {
      x: Math.round(bounds.x + dx),
      y: Math.round(bounds.y + dy),
      width: bounds.width,
      height: bounds.height,
    };
    const targetDisplay = screen.getDisplayMatching(raw);
    const clamped = clampBoundsToWorkArea(raw, targetDisplay.workArea);
    if (clamped.x === bounds.x && clamped.y === bounds.y) return;

    entry.resizingProgrammatically = true;
    try {
      win.setBounds(clamped, false);
    } finally {
      entry.resizingProgrammatically = false;
    }
    this.touchPin(entry.pinId);
  }

  closeByWebContents(sender: WebContents): void {
    const entry = this.findEntryByWebContents(sender);
    if (entry) {
      this.closePin(entry.pinId);
    }
  }

  closeAll(): void {
    const entries = [...this.pins.values()];
    this.pins.clear();
    this.creationOrder.length = 0;
    this.mruOrder.length = 0;
    for (const entry of entries) {
      if (!entry.window.isDestroyed()) {
        entry.window.close();
      }
    }
  }

  toggleAllVisibility(): void {
    const activeEntries: PinEntry[] = [];
    for (const entry of this.pins.values()) {
      if (!entry.window.isDestroyed()) {
        activeEntries.push(entry);
      }
    }
    if (activeEntries.length === 0) return;

    const anyVisible = activeEntries.some((entry) => entry.window.isVisible());

    if (anyVisible) {
      for (const entry of activeEntries) {
        if (entry.window.isVisible()) {
          entry.savedBounds = entry.window.getBounds();
          entry.window.hide();
        }
      }
      return;
    }

    for (const entry of activeEntries) {
      const win = entry.window;
      if (entry.savedBounds) {
        const targetDisplay = screen.getDisplayMatching(entry.savedBounds);
        const restored = clampBoundsToWorkArea(entry.savedBounds, targetDisplay.workArea);
        entry.resizingProgrammatically = true;
        try {
          win.setBounds(restored, false);
        } finally {
          entry.resizingProgrammatically = false;
        }
      }
      entry.shown = true;
      win.showInactive();
      applyPinWindowBehavior(win);
      win.setOpacity(entry.state.opacity);
      win.setIgnoreMouseEvents(entry.state.clickThrough, { forward: true });
    }
  }

  /**
   * Fix #4: Hit-test cursor against open pins (including click-through pins) before MRU fallback.
   */
  toggleActiveClickThrough(): void {
    const candidates = this.mruOrder
      .map((id) => this.pins.get(id))
      .filter((entry): entry is PinEntry => Boolean(entry && !entry.window.isDestroyed()))
      .map((entry) => ({
        pinId: entry.pinId,
        visible: entry.window.isVisible(),
        clickThrough: entry.state.clickThrough,
        bounds: entry.window.getBounds(),
      }));

    const cursor = screen.getCursorScreenPoint();
    const targetPinId = selectPinForClickThroughToggle(candidates, cursor);
    if (!targetPinId) return;
    const entry = this.pins.get(targetPinId);
    if (!entry || entry.window.isDestroyed()) return;
    this.updatePin(targetPinId, { clickThrough: !entry.state.clickThrough });
  }

  unlockAllClickThrough(): number {
    let unlocked = 0;
    for (const entry of this.pins.values()) {
      if (!entry.window.isDestroyed() && entry.state.clickThrough) {
        this.updatePin(entry.pinId, { clickThrough: false });
        unlocked += 1;
      }
    }
    return unlocked;
  }

  destroyAll(): void {
    for (const entry of this.pins.values()) {
      if (!entry.window.isDestroyed()) {
        entry.window.destroy();
      }
    }
    this.pins.clear();
    this.creationOrder.length = 0;
    this.mruOrder.length = 0;
  }

  private findEntryByWebContents(sender: WebContents): PinEntry | null {
    for (const entry of this.pins.values()) {
      if (!entry.window.isDestroyed() && entry.window.webContents.id === sender.id) {
        return entry;
      }
    }
    return null;
  }

  private findEntryByItemId(itemId: string): PinEntry | null {
    for (let i = this.mruOrder.length - 1; i >= 0; i -= 1) {
      const id = this.mruOrder[i];
      if (!id) continue;
      const entry = this.pins.get(id);
      if (entry && !entry.window.isDestroyed() && entry.state.itemId === itemId) {
        return entry;
      }
    }
    return null;
  }

  private touchPin(pinId: string): void {
    this.removeFromOrder(this.mruOrder, pinId);
    this.mruOrder.push(pinId);
  }

  private removeFromOrder(list: string[], pinId: string): void {
    const index = list.indexOf(pinId);
    if (index !== -1) {
      list.splice(index, 1);
    }
  }
}
