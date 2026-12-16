import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { Rect } from "@snap/core";
import { app, BrowserWindow, screen, type Rectangle, type WebContents } from "electron";
import { IPC_CHANNELS, type PinWindowState } from "../shared/ipc";
import { collectCgWindowIds } from "./recording/window-id";

const MAX_PIN_WINDOWS = 16;
const MIN_PIN_DIMENSION = 160;
const MAX_PIN_DIMENSION = 1600;
const MIN_SHORT_DIMENSION = 48;
const MIN_OPACITY = 0.15;
const MAX_OPACITY = 1;
const CASCADE_STEP_PX = 24;
const CASCADE_MODULO = 6;

export interface CreatePinInput {
  readonly itemId: string;
  readonly imageUrl: string;
  readonly width: number;
  readonly height: number;
  readonly scaleFactor: number;
  readonly bounds?: Rect;
}

export interface UpdatePinPatch {
  readonly opacity?: number;
  readonly zoom?: number;
  readonly clickThrough?: boolean;
}

interface PinEntry {
  readonly pinId: string;
  readonly window: BrowserWindow;
  readonly baseWidth: number;
  readonly baseHeight: number;
  state: PinWindowState;
  loaded: boolean;
  shown: boolean;
  savedBounds: Rectangle | null;
  resizingProgrammatically: boolean;
}

function clampNumber(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

function computeProportionalSize(
  baseWidth: number,
  baseHeight: number,
  zoom: number,
  maxCap = MAX_PIN_DIMENSION,
): { readonly width: number; readonly height: number; readonly effectiveZoom: number } {
  const safeBaseW = Math.max(1, baseWidth);
  const safeBaseH = Math.max(1, baseHeight);
  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const effectiveMax = clampNumber(maxCap, MIN_PIN_DIMENSION, MAX_PIN_DIMENSION);

  let targetW = safeBaseW * safeZoom;
  let targetH = safeBaseH * safeZoom;

  const maxEdge = Math.max(targetW, targetH);
  if (maxEdge > effectiveMax) {
    const scaleDown = effectiveMax / maxEdge;
    targetW *= scaleDown;
    targetH *= scaleDown;
  }

  const minCheckEdge = Math.max(targetW, targetH);
  if (minCheckEdge < MIN_PIN_DIMENSION) {
    const scaleUp = MIN_PIN_DIMENSION / minCheckEdge;
    targetW *= scaleUp;
    targetH *= scaleUp;
  }

  const width = Math.round(clampNumber(targetW, MIN_SHORT_DIMENSION, effectiveMax));
  const height = Math.round(clampNumber(targetH, MIN_SHORT_DIMENSION, effectiveMax));
  const effectiveZoom = computeEffectiveZoom(safeBaseW, safeBaseH, width, height);
  return { width, height, effectiveZoom };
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
} {
  const logicalW = Math.max(1, Math.round(input.width));
  const logicalH = Math.max(1, Math.round(input.height));

  if (input.bounds) {
    const sourceW = input.bounds.width > 0 ? input.bounds.width : logicalW;
    const sourceH = input.bounds.height > 0 ? input.bounds.height : logicalH;
    const sized = computeProportionalSize(sourceW, sourceH, 1);
    return {
      x: Math.round(input.bounds.x),
      y: Math.round(input.bounds.y),
      width: sized.width,
      height: sized.height,
      baseWidth: sized.width,
      baseHeight: sized.height,
    };
  }

  const cursorPoint = screen.getCursorScreenPoint();
  const workArea = screen.getDisplayNearestPoint(cursorPoint).workArea;
  const maxFitW = Math.max(MIN_PIN_DIMENSION, Math.round(workArea.width * 0.72));
  const maxFitH = Math.max(MIN_PIN_DIMENSION, Math.round(workArea.height * 0.72));
  const maxCap = Math.min(MAX_PIN_DIMENSION, maxFitW, maxFitH);

  const sized = computeProportionalSize(logicalW, logicalH, 1, maxCap);
  const cascadeOffset = (existingCount % CASCADE_MODULO) * CASCADE_STEP_PX;
  const centeredX = workArea.x + Math.round((workArea.width - sized.width) / 2) + cascadeOffset;
  const centeredY = workArea.y + Math.round((workArea.height - sized.height) / 2) + cascadeOffset;

  const x = Math.round(
    clampNumber(
      centeredX,
      workArea.x,
      Math.max(workArea.x, workArea.x + workArea.width - sized.width),
    ),
  );
  const y = Math.round(
    clampNumber(
      centeredY,
      workArea.y,
      Math.max(workArea.y, workArea.y + workArea.height - sized.height),
    ),
  );

  return {
    x,
    y,
    width: sized.width,
    height: sized.height,
    baseWidth: sized.width,
    baseHeight: sized.height,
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

function applyMacPinWindowBehavior(win: BrowserWindow): void {
  if (process.platform === "darwin") {
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    win.setAlwaysOnTop(true, "floating");
  }
}

export class PinManager {
  private readonly pins = new Map<string, PinEntry>();
  private readonly creationOrder: string[] = [];
  private readonly mruOrder: string[] = [];

  getWindowIds(): readonly number[] {
    return collectCgWindowIds(Array.from(this.pins.values(), (entry) => entry.window));
  }

  createPin(input: CreatePinInput): PinWindowState {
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

    const win = new BrowserWindow({
      x: initial.x,
      y: initial.y,
      width: initial.width,
      height: initial.height,
      minWidth: MIN_SHORT_DIMENSION,
      minHeight: MIN_SHORT_DIMENSION,
      maxWidth: MAX_PIN_DIMENSION,
      maxHeight: MAX_PIN_DIMENSION,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      hasShadow: true,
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

    applyMacPinWindowBehavior(win);
    if (initial.baseWidth > 0 && initial.baseHeight > 0) {
      win.setAspectRatio(initial.baseWidth / initial.baseHeight);
    }

    const state: PinWindowState = {
      pinId,
      itemId: input.itemId,
      imageUrl: input.imageUrl,
      width: initial.width,
      height: initial.height,
      scaleFactor: safeScale,
      opacity: 1,
      zoom: 1,
      clickThrough: false,
    };

    const entry: PinEntry = {
      pinId,
      window: win,
      baseWidth: initial.baseWidth,
      baseHeight: initial.baseHeight,
      state,
      loaded: false,
      shown: false,
      savedBounds: null,
      resizingProgrammatically: false,
    };

    this.pins.set(pinId, entry);
    this.creationOrder.push(pinId);
    this.touchPin(pinId);

    win.once("ready-to-show", () => {
      if (win.isDestroyed() || entry.shown) return;
      entry.shown = true;
      win.show();
    });

    win.webContents.once("did-finish-load", () => {
      if (win.isDestroyed()) return;
      entry.loaded = true;
      win.webContents.send(IPC_CHANNELS.pinInit, entry.state);
      if (!entry.shown) {
        entry.shown = true;
        win.show();
      }
    });

    win.on("focus", () => {
      this.touchPin(pinId);
    });

    win.on("moved", () => {
      this.touchPin(pinId);
    });

    win.on("resized", () => {
      this.touchPin(pinId);
      if (entry.resizingProgrammatically || win.isDestroyed()) return;
      const bounds = win.getBounds();
      const nextZoom = computeEffectiveZoom(
        entry.baseWidth,
        entry.baseHeight,
        bounds.width,
        bounds.height,
      );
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
    return state;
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

    if (patch.opacity !== undefined && Number.isFinite(patch.opacity)) {
      nextOpacity = Number(clampNumber(patch.opacity, MIN_OPACITY, MAX_OPACITY).toFixed(3));
      win.setOpacity(nextOpacity);
    }

    if (patch.zoom !== undefined && Number.isFinite(patch.zoom) && patch.zoom > 0) {
      const sized = computeProportionalSize(entry.baseWidth, entry.baseHeight, patch.zoom);
      nextWidth = sized.width;
      nextHeight = sized.height;
      nextZoom = sized.effectiveZoom;

      const currentBounds = win.getBounds();
      const nextX = Math.round(currentBounds.x + (currentBounds.width - nextWidth) / 2);
      const nextY = Math.round(currentBounds.y + (currentBounds.height - nextHeight) / 2);

      entry.resizingProgrammatically = true;
      try {
        win.setBounds({ x: nextX, y: nextY, width: nextWidth, height: nextHeight }, false);
        if (entry.savedBounds && !win.isVisible()) {
          entry.savedBounds = { x: nextX, y: nextY, width: nextWidth, height: nextHeight };
        }
      } finally {
        entry.resizingProgrammatically = false;
      }
    }

    if (patch.clickThrough !== undefined) {
      nextClickThrough = patch.clickThrough;
      win.setIgnoreMouseEvents(nextClickThrough, { forward: true });
    }

    const nextState: PinWindowState = {
      ...entry.state,
      opacity: nextOpacity,
      width: nextWidth,
      height: nextHeight,
      zoom: nextZoom,
      clickThrough: nextClickThrough,
    };

    entry.state = nextState;
    this.touchPin(pinId);

    if (entry.loaded && !win.isDestroyed()) {
      win.webContents.send(IPC_CHANNELS.pinStateChanged, nextState);
    }

    return nextState;
  }

  closePin(pinId: string): void {
    const entry = this.pins.get(pinId);
    if (!entry) return;
    this.pins.delete(pinId);
    this.removeFromOrder(this.creationOrder, pinId);
    this.removeFromOrder(this.mruOrder, pinId);
    if (!entry.window.isDestroyed()) {
      entry.window.close();
    }
  }

  getStateForWebContents(sender: WebContents): PinWindowState | null {
    const entry = this.findEntryByWebContents(sender);
    if (!entry || entry.window.isDestroyed()) return null;
    entry.loaded = true;
    if (!entry.shown) {
      entry.shown = true;
      entry.window.show();
    }
    return entry.state;
  }

  movePinBy(sender: WebContents, dx: number, dy: number): void {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    const entry = this.findEntryByWebContents(sender);
    if (!entry || entry.window.isDestroyed()) return;
    const win = entry.window;
    const bounds = win.getBounds();
    const nextX = Math.round(bounds.x + dx);
    const nextY = Math.round(bounds.y + dy);
    if (nextX === bounds.x && nextY === bounds.y) return;

    entry.resizingProgrammatically = true;
    try {
      win.setBounds({ x: nextX, y: nextY, width: bounds.width, height: bounds.height }, false);
    } finally {
      entry.resizingProgrammatically = false;
    }
    this.touchPin(entry.pinId);
  }

  closeByWebContents(sender: WebContents): void {
    const entry = this.findEntryByWebContents(sender);
    if (entry) {
      this.closePin(entry.pinId);
      return;
    }
    const win = BrowserWindow.fromWebContents(sender);
    if (win && !win.isDestroyed()) {
      win.close();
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
        entry.resizingProgrammatically = true;
        try {
          win.setBounds(entry.savedBounds, false);
        } finally {
          entry.resizingProgrammatically = false;
        }
      }
      entry.shown = true;
      win.showInactive();
      applyMacPinWindowBehavior(win);
      win.setOpacity(entry.state.opacity);
      win.setIgnoreMouseEvents(entry.state.clickThrough, { forward: true });
    }
  }

  toggleActiveClickThrough(): void {
    const targetPinId = this.findActivePinId();
    if (!targetPinId) return;
    const entry = this.pins.get(targetPinId);
    if (!entry || entry.window.isDestroyed()) return;
    this.updatePin(targetPinId, { clickThrough: !entry.state.clickThrough });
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

  private findActivePinId(): string | null {
    for (let i = this.mruOrder.length - 1; i >= 0; i -= 1) {
      const id = this.mruOrder[i];
      if (!id) continue;
      const entry = this.pins.get(id);
      if (entry && !entry.window.isDestroyed()) {
        return id;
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
