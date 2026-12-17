import { fileURLToPath } from "node:url";
import type { SettingsTabId } from "@snap/core";
import { app, BrowserWindow, nativeTheme, type WebContents } from "electron";
import { IPC_CHANNELS } from "../shared/ipc";

export interface SettingsWindowOptions {
  readonly onBeforeClose?: () => void;
  readonly onBlur?: () => void;
}

export class SettingsWindowManager {
  private win: BrowserWindow | null = null;
  private ready = false;
  private pendingTab: SettingsTabId | null = null;
  private readonly onBeforeClose?: () => void;
  private readonly onBlur?: () => void;

  constructor(options: SettingsWindowOptions = {}) {
    this.onBeforeClose = options.onBeforeClose;
    this.onBlur = options.onBlur;
  }

  open(tab?: SettingsTabId): void {
    if (tab) {
      this.pendingTab = tab;
    }

    if (this.win && !this.win.isDestroyed()) {
      if (this.win.isMinimized()) {
        this.win.restore();
      }
      this.win.show();
      if (process.platform === "darwin") {
        app.focus({ steal: true });
      }
      this.win.focus();
      if (tab && this.ready) {
        this.win.webContents.send(IPC_CHANNELS.settingsNavigate, tab);
        this.pendingTab = null;
      }
      return;
    }

    const win = new BrowserWindow({
      width: 780,
      height: 580,
      minWidth: 700,
      minHeight: 480,
      title: "snap 设置",
      titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
      trafficLightPosition: process.platform === "darwin" ? { x: 14, y: 15 } : undefined,
      backgroundColor: nativeTheme.shouldUseDarkColors ? "#000000" : "#fafafa",
      show: false,
      webPreferences: {
        preload: fileURLToPath(new URL("../preload/index.cjs", import.meta.url)),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    this.ready = false;
    this.win = win;

    win.once("ready-to-show", () => {
      if (win.isDestroyed()) return;
      this.ready = true;
      win.show();
      if (process.platform === "darwin") {
        app.focus({ steal: true });
      }
      win.focus();
      if (this.pendingTab) {
        win.webContents.send(IPC_CHANNELS.settingsNavigate, this.pendingTab);
        this.pendingTab = null;
      }
    });

    win.on("blur", () => {
      this.onBlur?.();
    });

    win.on("close", () => {
      this.onBeforeClose?.();
    });

    win.on("closed", () => {
      if (this.win === win) {
        this.win = null;
        this.ready = false;
        this.pendingTab = null;
      }
    });

    const rendererUrl = process.env.ELECTRON_RENDERER_URL;
    const fallbackFile = fileURLToPath(new URL("../renderer/settings.html", import.meta.url));
    if (!app.isPackaged && rendererUrl) {
      const targetUrl = new URL("settings.html", `${rendererUrl.replace(/\/$/, "")}/`).toString();
      void win.loadURL(targetUrl).catch(() => {
        if (!win.isDestroyed()) {
          void win.loadFile(fallbackFile);
        }
      });
    } else {
      void win.loadFile(fallbackFile);
    }
  }

  getWindow(): BrowserWindow | null {
    return this.win && !this.win.isDestroyed() ? this.win : null;
  }

  getWebContents(): WebContents | null {
    const win = this.getWindow();
    return win && !win.webContents.isDestroyed() ? win.webContents : null;
  }

  isVisible(): boolean {
    const win = this.getWindow();
    return Boolean(win && win.isVisible());
  }

  send(channel: string, payload: unknown): void {
    const wc = this.getWebContents();
    if (wc) {
      wc.send(channel, payload);
    }
  }

  destroy(): void {
    const win = this.getWindow();
    if (win) {
      win.destroy();
    }
    this.win = null;
    this.ready = false;
    this.pendingTab = null;
  }
}
