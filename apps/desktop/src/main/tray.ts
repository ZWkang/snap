import { Menu, Tray } from "electron";
import type { CaptureMode } from "@snap/core";
import { DEFAULT_HOTKEYS } from "../shared/ipc";
import { createTrayIcon } from "./icons";

export interface TrayCallbacks {
  readonly onCapture: (mode: CaptureMode, initialAction?: "default" | "ocr") => void;
  readonly onTogglePins: () => void;
  readonly onTogglePinClickThrough: () => void;
  readonly onOpenStudio: () => void;
  readonly onQuit: () => void;
}

export function createAppTray(callbacks: TrayCallbacks): Tray {
  const tray = new Tray(createTrayIcon());
  tray.setToolTip("snap · Precision Capture Studio");

  const menu = Menu.buildFromTemplate([
    {
      label: "区域 / 窗口捕获",
      accelerator: DEFAULT_HOTKEYS.area,
      click: () => callbacks.onCapture("area", "default"),
    },
    {
      label: "全屏直复剪贴板",
      accelerator: DEFAULT_HOTKEYS.fullscreen,
      click: () => callbacks.onCapture("fullscreen", "default"),
    },
    {
      label: "框选 OCR 识字",
      accelerator: DEFAULT_HOTKEYS.ocr,
      click: () => callbacks.onCapture("area", "ocr"),
    },
    { type: "separator" },
    {
      label: "显隐所有悬浮贴图",
      accelerator: DEFAULT_HOTKEYS.togglePins,
      click: () => callbacks.onTogglePins(),
    },
    {
      label: "切换当前贴图鼠标穿透",
      accelerator: DEFAULT_HOTKEYS.togglePinClickThrough,
      click: () => callbacks.onTogglePinClickThrough(),
    },
    { type: "separator" },
    {
      label: "打开 snap Studio 与历史库",
      accelerator: DEFAULT_HOTKEYS.openLibrary,
      click: () => callbacks.onOpenStudio(),
    },
    { type: "separator" },
    {
      label: "退出 snap",
      accelerator: "CommandOrControl+Q",
      click: () => callbacks.onQuit(),
    },
  ]);

  tray.setContextMenu(menu);
  return tray;
}
