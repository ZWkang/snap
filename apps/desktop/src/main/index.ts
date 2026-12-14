import { fileURLToPath } from "node:url";
import { WORKSPACE_NAME } from "@snap/core";
import { app, BrowserWindow, ipcMain, nativeTheme } from "electron";
import { IPC_CHANNELS } from "../shared/ipc";

function createMainWindow(): BrowserWindow {
  const mainWindow = new BrowserWindow({
    width: 1080,
    height: 720,
    minWidth: 760,
    minHeight: 520,
    title: WORKSPACE_NAME,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#111113" : "#fafafa",
    show: false,
    webPreferences: {
      preload: fileURLToPath(new URL("../preload/index.cjs", import.meta.url)),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.once("ready-to-show", () => {
    mainWindow.show();
  });

  const rendererUrl = process.env.ELECTRON_RENDERER_URL;
  if (!app.isPackaged && rendererUrl) {
    void mainWindow.loadURL(rendererUrl);
  } else {
    void mainWindow.loadFile(fileURLToPath(new URL("../renderer/index.html", import.meta.url)));
  }

  return mainWindow;
}

function registerIpcHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.ping, () => `pong from ${WORKSPACE_NAME} main process`);
}

registerIpcHandlers();

void app.whenReady().then(() => {
  createMainWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
