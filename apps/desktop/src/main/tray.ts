import {
  DEFAULT_APP_HOTKEYS,
  type AppHotkeysConfig,
  type CaptureMode,
  type RecordingPhase,
} from "@snap/core";
import { Menu, nativeTheme, Tray, type MenuItemConstructorOptions } from "electron";
import type { CaptureDelaySeconds, CaptureInitialAction } from "../shared/ipc";
import { createRecordingTrayIcon, createTrayIcon } from "./icons";

export interface TrayCallbacks {
  readonly onCapture: (mode: CaptureMode, initialAction?: CaptureInitialAction) => void;
  readonly onRepeatLast: () => void;
  readonly onDelayedCapture: (delaySeconds: CaptureDelaySeconds) => void;
  readonly onCancelDelayedCapture: () => void;
  readonly onStartRecording: () => void;
  readonly onStopRecording: () => void;
  readonly onTogglePauseRecording: () => void;
  readonly onDiscardRecording: () => void;
  readonly onResumeArranging: () => void;
  readonly onCancelArranging: () => void;
  readonly onTogglePins: () => void;
  readonly onPinClipboard: () => void;
  readonly onReopenLastClosedPin: () => void;
  readonly onCloseAllPins: () => void;
  readonly onTogglePinClickThrough: () => void;
  readonly onUnlockAllPinClickThrough: () => void;
  readonly onOpenStudio: () => void;
  readonly onOpenSettings: () => void;
  readonly onQuit: () => void;
}

export interface TrayRecordingStatus {
  readonly phase: RecordingPhase;
  readonly elapsedMs: number;
}

export interface AppTrayController {
  readonly tray: Tray;
  updateRecordingStatus(status: TrayRecordingStatus): void;
  updateHotkeys(hotkeys: AppHotkeysConfig): void;
  updateLastStillSelectionAvailable(available: boolean): void;
  updateDelayCountdown(remainingSeconds: number): void;
  destroy(): void;
}

function formatDurationClock(elapsedMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  if (hours > 0) {
    return `${String(hours).padStart(2, "0")}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

export function createAppTray(
  callbacks: TrayCallbacks,
  initialHotkeys: AppHotkeysConfig = DEFAULT_APP_HOTKEYS,
): AppTrayController {
  const tray = new Tray(createTrayIcon());
  tray.setToolTip("snap · Precision Capture Studio");

  let hotkeys: AppHotkeysConfig = initialHotkeys;
  let hasLastStillSelection = false;
  let delayRemainingSeconds = 0;
  let currentPhase: RecordingPhase = "idle";
  let lastRenderedSecond = -1;
  let lastElapsedMs = 0;
  let lastIconVariant: "idle" | "recording" | "paused" = "idle";

  const buildIdleMenu = (): Menu =>
    Menu.buildFromTemplate([
      ...(delayRemainingSeconds > 0
        ? [
            {
              label: `延时截屏倒计时中（${delayRemainingSeconds}s）· 点击取消`,
              click: () => callbacks.onCancelDelayedCapture(),
            },
            { type: "separator" as const },
          ]
        : []),
      {
        label: "区域 / 窗口捕获",
        accelerator: hotkeys.area,
        click: () => callbacks.onCapture("area", "default"),
      },
      {
        label: "滚动长截图",
        accelerator: hotkeys.scroll,
        click: () => callbacks.onCapture("area", "scroll"),
      },
      {
        label: "重复上次截屏区域",
        accelerator: hotkeys.repeatLast,
        enabled: hasLastStillSelection,
        click: () => callbacks.onRepeatLast(),
      },
      {
        label: "延时截屏",
        submenu: [
          {
            label: "延时 3 秒截屏",
            click: () => callbacks.onDelayedCapture(3),
          },
          {
            label: "延时 5 秒截屏",
            click: () => callbacks.onDelayedCapture(5),
          },
        ],
      },
      {
        label: process.platform === "darwin" ? "区域 / 窗口录屏" : "区域 / 全屏录屏",
        accelerator: hotkeys.record,
        click: () => callbacks.onStartRecording(),
      },
      {
        label: "全屏直复剪贴板",
        accelerator: hotkeys.fullscreen,
        click: () => callbacks.onCapture("fullscreen", "default"),
      },
      {
        label: "框选 OCR 识字",
        accelerator: hotkeys.ocr,
        click: () => callbacks.onCapture("area", "ocr"),
      },
      { type: "separator" },
      {
        label: "贴图剪贴板内容（图 / 文 / 色）",
        accelerator: hotkeys.pinClipboard,
        click: () => callbacks.onPinClipboard(),
      },
      {
        label: "恢复上次关闭的贴图",
        click: () => callbacks.onReopenLastClosedPin(),
      },
      {
        label: "显隐所有悬浮贴图",
        accelerator: hotkeys.togglePins,
        click: () => callbacks.onTogglePins(),
      },
      {
        label: "关闭所有悬浮贴图",
        click: () => callbacks.onCloseAllPins(),
      },
      {
        label: "切换当前贴图鼠标穿透",
        accelerator: hotkeys.togglePinClickThrough,
        click: () => callbacks.onTogglePinClickThrough(),
      },
      {
        label: "解除所有贴图鼠标穿透",
        click: () => callbacks.onUnlockAllPinClickThrough(),
      },
      { type: "separator" },
      {
        label: "打开 snap Studio 与历史库",
        accelerator: hotkeys.openLibrary,
        click: () => callbacks.onOpenStudio(),
      },
      {
        label: "偏好设置…",
        accelerator: "CommandOrControl+,",
        click: () => callbacks.onOpenSettings(),
      },
      { type: "separator" },
      {
        label: "退出 snap",
        accelerator: "CommandOrControl+Q",
        click: () => callbacks.onQuit(),
      },
    ]);

  const buildActiveMenu = (phase: RecordingPhase, elapsedMs: number): Menu => {
    const clock = formatDurationClock(elapsedMs);
    const topItems: MenuItemConstructorOptions[] = [];

    if (phase === "recording" || phase === "paused") {
      topItems.push(
        {
          label: phase === "paused" ? `已暂停录屏 · ${clock}` : `正在录屏 · ${clock}`,
          enabled: false,
        },
        {
          label: "停止并保存录屏",
          accelerator: hotkeys.record,
          click: () => callbacks.onStopRecording(),
        },
        {
          label: phase === "paused" ? "继续录屏" : "暂停录屏",
          accelerator: hotkeys.pauseResume,
          click: () => callbacks.onTogglePauseRecording(),
        },
        {
          label: "放弃本次录屏",
          accelerator: hotkeys.discard,
          click: () => callbacks.onDiscardRecording(),
        },
      );
    } else if (phase === "arranging") {
      topItems.push(
        { label: "正在整理底窗…", enabled: false },
        {
          label: "继续录屏选区",
          accelerator: hotkeys.record,
          click: () => callbacks.onResumeArranging(),
        },
        {
          label: "取消录屏选区",
          click: () => callbacks.onCancelArranging(),
        },
      );
    } else if (phase === "finalizing") {
      topItems.push({ label: "正在封装录屏…", enabled: false });
    } else if (phase === "countdown") {
      topItems.push(
        { label: "录屏倒计时中…", enabled: false },
        {
          label: "跳过倒计时立即开录",
          accelerator: hotkeys.record,
          click: () => callbacks.onStartRecording(),
        },
      );
    }

    return Menu.buildFromTemplate([
      ...topItems,
      { type: "separator" },
      {
        label: "贴图剪贴板内容（图 / 文 / 色）",
        accelerator: hotkeys.pinClipboard,
        click: () => callbacks.onPinClipboard(),
      },
      {
        label: "恢复上次关闭的贴图",
        click: () => callbacks.onReopenLastClosedPin(),
      },
      {
        label: "显隐所有悬浮贴图",
        accelerator: hotkeys.togglePins,
        click: () => callbacks.onTogglePins(),
      },
      {
        label: "解除所有贴图鼠标穿透",
        click: () => callbacks.onUnlockAllPinClickThrough(),
      },
      {
        label: "关闭所有悬浮贴图",
        click: () => callbacks.onCloseAllPins(),
      },
      {
        label: "打开 snap Studio 与历史库",
        accelerator: hotkeys.openLibrary,
        click: () => callbacks.onOpenStudio(),
      },
      {
        label: "偏好设置…",
        accelerator: "CommandOrControl+,",
        click: () => callbacks.onOpenSettings(),
      },
      { type: "separator" },
      {
        label: "退出 snap",
        accelerator: "CommandOrControl+Q",
        click: () => callbacks.onQuit(),
      },
    ]);
  };

  const applyIcon = (phase: RecordingPhase, force = false): void => {
    const nextVariant: "idle" | "recording" | "paused" =
      phase === "recording" || phase === "finalizing" || phase === "countdown"
        ? "recording"
        : phase === "paused"
          ? "paused"
          : "idle";
    if (!force && nextVariant === lastIconVariant) {
      return;
    }
    lastIconVariant = nextVariant;
    if (nextVariant === "idle") {
      tray.setImage(createTrayIcon());
    } else {
      tray.setImage(createRecordingTrayIcon(nextVariant === "paused"));
    }
  };

  const handleThemeUpdated = (): void => {
    if (tray.isDestroyed()) return;
    if (lastIconVariant !== "idle" || process.platform !== "darwin") {
      applyIcon(currentPhase, true);
    }
  };

  nativeTheme.on("updated", handleThemeUpdated);
  tray.setContextMenu(buildIdleMenu());
  if (process.platform !== "darwin") {
    tray.on("click", () => {
      callbacks.onOpenStudio();
    });
  }

  return {
    tray,
    updateRecordingStatus(status: TrayRecordingStatus): void {
      if (tray.isDestroyed()) return;
      const wholeSecond = Math.max(0, Math.floor(status.elapsedMs / 1000));
      const phaseChanged = status.phase !== currentPhase;
      const secondChanged =
        (status.phase === "recording" || status.phase === "paused") &&
        wholeSecond !== lastRenderedSecond;

      if (!phaseChanged && !secondChanged) {
        return;
      }

      currentPhase = status.phase;
      lastRenderedSecond = wholeSecond;
      lastElapsedMs = status.elapsedMs;
      applyIcon(status.phase);

      // Strictly never call tray.setTitle() so menu bar never widens next to MacBook notch
      if (status.phase === "idle" || status.phase === "failed" || status.phase === "selecting") {
        tray.setToolTip(
          delayRemainingSeconds > 0
            ? `snap · 延时截屏倒计时 ${delayRemainingSeconds}s`
            : "snap · Precision Capture Studio",
        );
        tray.setContextMenu(buildIdleMenu());
        return;
      }

      const clock = formatDurationClock(status.elapsedMs);
      if (status.phase === "recording") {
        tray.setToolTip(`snap · 录屏中 ${clock}`);
      } else if (status.phase === "paused") {
        tray.setToolTip(`snap · 录屏已暂停 ${clock}`);
      } else if (status.phase === "finalizing") {
        tray.setToolTip("snap · 正在封装录屏…");
      } else {
        tray.setToolTip("snap · 录屏准备中");
      }
      tray.setContextMenu(buildActiveMenu(status.phase, status.elapsedMs));
    },
    updateHotkeys(nextHotkeys: AppHotkeysConfig): void {
      if (tray.isDestroyed()) return;
      hotkeys = nextHotkeys;
      if (currentPhase === "idle" || currentPhase === "failed" || currentPhase === "selecting") {
        tray.setContextMenu(buildIdleMenu());
      } else {
        tray.setContextMenu(buildActiveMenu(currentPhase, lastElapsedMs));
      }
    },
    updateLastStillSelectionAvailable(available: boolean): void {
      if (tray.isDestroyed() || hasLastStillSelection === available) return;
      hasLastStillSelection = available;
      if (currentPhase === "idle" || currentPhase === "failed" || currentPhase === "selecting") {
        tray.setContextMenu(buildIdleMenu());
      }
    },
    updateDelayCountdown(remainingSeconds: number): void {
      if (tray.isDestroyed()) return;
      const next = Math.max(0, Math.floor(remainingSeconds));
      if (delayRemainingSeconds === next) return;
      delayRemainingSeconds = next;
      if (currentPhase === "idle" || currentPhase === "failed" || currentPhase === "selecting") {
        tray.setToolTip(
          next > 0 ? `snap · 延时截屏倒计时 ${next}s` : "snap · Precision Capture Studio",
        );
        tray.setContextMenu(buildIdleMenu());
      }
    },
    destroy(): void {
      nativeTheme.removeListener("updated", handleThemeUpdated);
      if (!tray.isDestroyed()) {
        tray.destroy();
      }
    },
  };
}
