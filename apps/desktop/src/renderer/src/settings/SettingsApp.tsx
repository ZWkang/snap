import {
  DEFAULT_APP_HOTKEYS,
  DEFAULT_APP_PREFERENCES,
  DEFAULT_RECORDING_EFFECTS,
  DEFAULT_RECORDING_PREFERENCES,
  RECORDING_LIMITS,
  formatAcceleratorMac,
  formatCaptureFileName,
  type AppHotkeyId,
  type AppPreferences,
  type AppPreferencesPatch,
  type FramePresetId,
  type ImageExportFormat,
  type ImageExportScale,
  type OcrMode,
  type PinWheelMode,
  type RecordingCountdownSeconds,
  type RecordingDefaultEffectsPreset,
  type RecordingFormat,
  type RecordingFps,
  type RecordingPreferences,
  type RedactStyle,
  type SensitiveCategory,
  type SettingsTabId,
  type WindowSnapClickBehavior,
} from "@snap/core";
import {
  AudioLevelMeter,
  Badge,
  Button,
  Input,
  Kbd,
  MotionProvider,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Spinner,
  Switch,
  ThemeSwitcher,
  Toaster,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
  cn,
  toast,
  useTheme,
} from "@snap/design";
import {
  AlertTriangleIcon,
  CameraIcon,
  CheckIcon,
  FolderOpenIcon,
  HardDriveIcon,
  KeyboardIcon,
  MicIcon,
  RotateCcwIcon,
  SearchIcon,
  SettingsIcon,
  ShieldCheckIcon,
  SquareIcon,
  TerminalIcon,
  Trash2Icon,
  VideoIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type {
  AudioDevicesSnapshot,
  HotkeyRegistrationMap,
  RecoverableRecordingInfo,
  SettingsStateSnapshot,
  StorageQuotaStats,
} from "../../../shared/ipc";
import { formatByteSizeCompact, formatDurationClock } from "../lib/format-media";
import {
  formatMicDbfs,
  startMicLevelMonitor,
  type MicLevelMonitorHandle,
} from "../lib/mic-level-monitor";
import { IS_MAC } from "../lib/platform";
import { IntegrationsSettingsTab } from "./IntegrationsSettingsTab";
import {
  SegmentedControl,
  SettingsRow,
  SettingsSection,
  keyboardEventToAccelerator,
} from "./SettingsPrimitives";

interface NavItemDef {
  readonly id: SettingsTabId;
  readonly label: string;
  readonly subtitle: string;
  readonly icon: typeof SettingsIcon;
  readonly keywords: string;
}

const NAV_ITEMS: readonly NavItemDef[] = [
  {
    id: "general",
    label: "通用",
    subtitle: "外观主题、启动行为、预览浮卡与 macOS 权限",
    icon: SettingsIcon,
    keywords:
      "外观 主题 theme dark light system 浅色 深色 跟随系统 开机 自动启动 菜单栏 静默 预览 浮卡 芯片 preview chip card 权限 屏幕录制 麦克风 Vision OCR",
  },
  {
    id: "shortcuts",
    label: "快捷键",
    subtitle: "9 组常驻全局热键与 3 组录屏态动态热键",
    icon: KeyboardIcon,
    keywords:
      "快捷键 热键 hotkey shortcut 冲突 截屏 录屏 全屏 OCR 长截图 滚动 scroll long 重复 repeat repeatLast 贴图 pin 穿透 历史库 暂停 高光 放弃 重置 reset",
  },
  {
    id: "capture",
    label: "捕获与隐私",
    subtitle: "窗口吸附、导出格式、保存目录、画框、贴图、OCR 与 7 类脱敏",
    icon: CameraIcon,
    keywords:
      "捕获 截屏 png jpeg jpg 格式 format 质量 quality 压缩 尺寸 倍率 1x 2x retina ai 1568 剪贴板 窗口吸附 控件 辅助功能 element snap ax 单击 直接复制 window snap click select direct instant-copy 保存 目录 save 命名 模板 template {app} 画框 frame 悬浮贴图 pin 透明度 opacity 滚轮 OCR code smart 二维码 qr 表格 table markdown tsv 脱敏 redact 隐私 API Key JWT 私钥 邮箱 手机 IPv4 烧录 burn-in",
  },
  {
    id: "recording",
    label: "录屏与音频",
    subtitle: "录屏编码参数、麦克风电平测试与默认特效",
    icon: VideoIcon,
    keywords:
      "录屏 mp4 gif 帧率 fps 30 60 倒计时 countdown 系统音频 麦克风 mic 设备 电平 测试 meter 回声 特效 演示增强 光标 自动缩放 按键 快捷键 浮层 keystroke 输入监控 贴图 空间 HUD",
  },
  {
    id: "storage",
    label: "存储与恢复",
    subtitle: "本地历史库配额、保留策略、过期清理、崩溃恢复与诊断日志",
    icon: HardDriveIcon,
    keywords:
      "存储 storage 磁盘 配额 quota 清理 prune 保留 retention 周期 上限 永久 7天 30天 90天 100条 300条 500条 1000条 2GB 崩溃 恢复 recover 历史库 目录 日志 Finder runtime log",
  },
  {
    id: "integrations",
    label: "开发者与集成",
    subtitle: "本地 CLI 控制通道、snap:// 唤起、导出后置 Hook 与只读 MCP",
    icon: TerminalIcon,
    keywords:
      "开发者 集成 integration cli socket pipe 命令行 url scheme snap:// 唤起 hook post-export 脚本 自动化 mcp agent claude codex 只读",
  },
] as const;

interface ShortcutMetaDef {
  readonly id: AppHotkeyId;
  readonly group: "global" | "dynamic";
  readonly label: string;
  readonly description: string;
}

const SHORTCUT_DEFS: readonly ShortcutMetaDef[] = [
  {
    id: "area",
    group: "global",
    label: "区域 / 智能窗口截屏",
    description: "冻屏捕获并自动吸附可见窗口边界",
  },
  {
    id: "fullscreen",
    group: "global",
    label: "全屏直复剪贴板",
    description: "截取当前主屏并直接写入系统剪贴板",
  },
  {
    id: "ocr",
    group: "global",
    label: "框选离线 OCR 识字",
    description: "调用 macOS Vision 本地识别选区文字",
  },
  {
    id: "scroll",
    group: "global",
    label: "滚动长截图",
    description: "框选滚动区域并自动向下拼接整页长图",
  },
  {
    id: "repeatLast",
    group: "global",
    label: "重复上次截屏区域",
    description: "按上一次截屏选区直接抓取，无需重新拉框",
  },
  {
    id: "record",
    group: "global",
    label: "开始 / 停止屏幕录制",
    description: "拉起 ScreenCaptureKit 选区或结束当前录制",
  },
  {
    id: "pinClipboard",
    group: "global",
    label: "贴图剪贴板图片",
    description: "将当前剪贴板中的图片直接置顶为悬浮贴图",
  },
  {
    id: "togglePins",
    group: "global",
    label: "显隐所有悬浮贴图",
    description: "一键隐藏或恢复桌面全部置顶贴图",
  },
  {
    id: "togglePinClickThrough",
    group: "global",
    label: "切换当前贴图鼠标穿透",
    description: "穿透模式下点击将直接落到底层窗口",
  },
  {
    id: "openLibrary",
    group: "global",
    label: "打开 snap Studio 与历史库",
    description: "唤起主编辑窗与最近捕获记录",
  },
  {
    id: "pauseResume",
    group: "dynamic",
    label: "暂停 / 继续录屏",
    description: "仅录屏会话活跃时动态注册",
  },
  {
    id: "markHighlight",
    group: "dynamic",
    label: "标记高光时间点",
    description: "在视频时间线插入高光书签以便后续裁剪",
  },
  {
    id: "discard",
    group: "dynamic",
    label: "放弃本次录屏",
    description: "录屏超过 3 秒时需二次确认防误触",
  },
] as const;

const FRAME_PRESET_CARDS: readonly {
  readonly id: FramePresetId;
  readonly label: string;
  readonly hint: string;
}[] = [
  { id: "none", label: "无画框", hint: "原始像素 1:1" },
  { id: "pr-compact", label: "深灰紧凑", hint: "24px · #141416" },
  { id: "presentation-16-9", label: "16:9 演示", hint: "40px · #0a0a0a" },
  { id: "light-card", label: "浅色卡片", hint: "28px · #f4f4f5" },
] as const;

const PRIVACY_CATEGORY_DEFS: readonly {
  readonly id: SensitiveCategory;
  readonly label: string;
  readonly sample: string;
}[] = [
  { id: "api-key", label: "API Key / Token", sample: "sk- · ghp_ · AKIA · xox · Bearer" },
  { id: "jwt", label: "JWT 令牌", sample: "eyJ[header].[payload].[sig]" },
  { id: "private-key", label: "SSH / PEM 私钥头", sample: "PEM / OpenSSH 私钥头区块" },
  { id: "env-secret", label: ".env 密钥赋值", sample: "*_SECRET= / *_TOKEN= / *_KEY=" },
  { id: "email", label: "电子邮箱", sample: "name@company.com" },
  { id: "phone", label: "手机号 / 国际电话", sample: "138-****-**** · +1 (415)…" },
  { id: "ipv4", label: "IPv4 地址", sample: "10.0.x.x · 192.168.x.x" },
] as const;

const EFFECTS_PRESET_CARDS: readonly {
  readonly id: RecordingDefaultEffectsPreset;
  readonly label: string;
  readonly hint: string;
}[] = [
  { id: "demo-pro", label: "演示增强", hint: "深灰画框 · 平滑光标 · 自动点击缩放" },
  { id: "clean-frame", label: "简洁画框", hint: "深灰画框 · 平滑光标 · 不自动缩放" },
  { id: "raw", label: "纯净原画", hint: "无画框 · 保留原始画面与光标" },
] as const;

const DEFAULT_HOTKEY_STATUS: HotkeyRegistrationMap = {
  area: true,
  fullscreen: true,
  ocr: true,
  scroll: true,
  repeatLast: true,
  record: true,
  pinClipboard: true,
  togglePins: true,
  togglePinClickThrough: true,
  openLibrary: true,
  pauseResume: true,
  markHighlight: true,
  discard: true,
};

function formatPermissionBadge(state: string): {
  readonly label: string;
  readonly variant: "positive" | "warning" | "destructive" | "secondary";
} {
  if (state === "granted") return { label: "已授权", variant: "positive" };
  if (state === "denied" || state === "restricted") return { label: "未授权", variant: "warning" };
  return { label: "待授权", variant: "secondary" };
}

function findDuplicateHotkeyOwner(
  hotkeys: AppPreferences["hotkeys"],
  targetId: AppHotkeyId,
  candidateAccel: string,
): ShortcutMetaDef | null {
  for (const def of SHORTCUT_DEFS) {
    if (def.id !== targetId && hotkeys[def.id] === candidateAccel) {
      return def;
    }
  }
  return null;
}

export function SettingsApp() {
  const { preference, resolved, setPreference } = useTheme("system");

  const [activeTab, setActiveTab] = useState<SettingsTabId>("general");
  const [searchQuery, setSearchQuery] = useState("");
  const [settingsSnap, setSettingsSnap] = useState<SettingsStateSnapshot | null>(null);
  const [recordingPrefs, setRecordingPrefs] = useState<RecordingPreferences>(
    DEFAULT_RECORDING_PREFERENCES,
  );
  const [audioDevices, setAudioDevices] = useState<AudioDevicesSnapshot | null>(null);
  const [storageStats, setStorageStats] = useState<StorageQuotaStats | null>(null);
  const [recoverable, setRecoverable] = useState<readonly RecoverableRecordingInfo[]>([]);
  const [recordingShortcutId, setRecordingShortcutId] = useState<AppHotkeyId | null>(null);
  const [micTesting, setMicTesting] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [micDbfs, setMicDbfs] = useState<number | null>(null);
  const [pruning, setPruning] = useState(false);
  const [recoveringId, setRecoveringId] = useState<string | null>(null);
  const [templateDraft, setTemplateDraft] = useState(DEFAULT_APP_PREFERENCES.fileNameTemplate);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const templateInputRef = useRef<HTMLInputElement | null>(null);
  const micMonitorRef = useRef<MicLevelMonitorHandle | null>(null);
  const micTestSeqRef = useRef(0);
  const micTestingRef = useRef(false);
  micTestingRef.current = micTesting;
  const audioDevicesRef = useRef<AudioDevicesSnapshot | null>(null);
  audioDevicesRef.current = audioDevices;

  const prefs: AppPreferences = settingsSnap?.preferences ?? DEFAULT_APP_PREFERENCES;
  const hotkeyStatus: HotkeyRegistrationMap = settingsSnap?.hotkeyStatus ?? DEFAULT_HOTKEY_STATUS;
  const versions = window.desktop?.versions;

  const stopMicTest = useCallback(() => {
    micTestSeqRef.current += 1;
    micMonitorRef.current?.stop();
    micMonitorRef.current = null;
    setMicTesting(false);
    setMicLevel(0);
    setMicDbfs(null);
    void window.desktop?.recording.testMicStop();
  }, []);

  const refreshSettingsState = useCallback(async () => {
    const desktop = window.desktop;
    if (!desktop) return;
    try {
      const snap = await desktop.settings.getState();
      if (snap) {
        setSettingsSnap(snap);
        setPreference(snap.preferences.theme);
      }
    } catch {
      // Ignore transient state fetch errors
    }
  }, [setPreference]);

  const mountedRef = useRef(true);
  const storageRefreshSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refreshStorage = useCallback(async () => {
    const desktop = window.desktop;
    if (!desktop) return;
    const seq = ++storageRefreshSeqRef.current;
    const [statsRes, recRes] = await Promise.allSettled([
      desktop.studio.getStorageStats(),
      desktop.studio.listRecoverableRecordings(),
    ]);
    if (!mountedRef.current || seq !== storageRefreshSeqRef.current) return;
    if (statsRes.status === "fulfilled") setStorageStats(statsRes.value);
    if (recRes.status === "fulfilled") setRecoverable(recRes.value);
  }, []);

  const refreshAudioDevices = useCallback(async () => {
    const desktop = window.desktop;
    if (!desktop) return;
    try {
      const snap = await desktop.recording.listAudioDevices();
      setAudioDevices(snap);
    } catch {
      // Ignore transient device enumeration failures
    }
  }, []);

  useEffect(() => {
    const desktop = window.desktop;
    if (!desktop) return;

    let cancelled = false;
    void (async () => {
      const [sRes, rRes] = await Promise.allSettled([
        desktop.settings.getState(),
        desktop.recording.getPreferences(),
      ]);
      if (cancelled) return;
      if (sRes.status === "fulfilled" && sRes.value) {
        setSettingsSnap(sRes.value);
        setPreference(sRes.value.preferences.theme);
        setTemplateDraft(sRes.value.preferences.fileNameTemplate);
      }
      if (rRes.status === "fulfilled" && rRes.value) {
        setRecordingPrefs(rRes.value);
      }
      await Promise.all([refreshStorage(), refreshAudioDevices()]);
    })();

    const unsubChanged = desktop.settings.onChanged((next) => {
      setSettingsSnap(next);
      setPreference(next.preferences.theme);
      if (document.activeElement !== templateInputRef.current) {
        setTemplateDraft(next.preferences.fileNameTemplate);
      }
    });
    const unsubNav = desktop.settings.onNavigate((tab) => {
      setSearchQuery("");
      setActiveTab(tab);
      setRecordingShortcutId(null);
    });
    const unsubRecPrefs = desktop.recording.onPreferencesChanged((next) => {
      setRecordingPrefs(next);
    });
    const unsubHistory = desktop.studio.onHistoryChanged(() => {
      void refreshStorage();
    });

    const onWindowFocus = () => {
      void refreshSettingsState();
      void refreshAudioDevices();
      void refreshStorage();
    };
    const onWindowBlur = () => {
      setRecordingShortcutId(null);
    };
    window.addEventListener("focus", onWindowFocus);
    window.addEventListener("blur", onWindowBlur);

    return () => {
      cancelled = true;
      unsubChanged();
      unsubNav();
      unsubRecPrefs();
      unsubHistory();
      window.removeEventListener("focus", onWindowFocus);
      window.removeEventListener("blur", onWindowBlur);
      micTestSeqRef.current += 1;
      micMonitorRef.current?.stop();
      micMonitorRef.current = null;
      void desktop.recording.testMicStop();
      void desktop.settings.setHotkeyCapturePaused(false);
    };
  }, [refreshAudioDevices, refreshSettingsState, refreshStorage, setPreference]);

  // Pause global shortcuts while recording a new hotkey so existing bindings don't fire
  useEffect(() => {
    void window.desktop?.settings.setHotkeyCapturePaused(Boolean(recordingShortcutId));
  }, [recordingShortcutId]);

  const matchedNavTabs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return null;
    return NAV_ITEMS.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.subtitle.toLowerCase().includes(q) ||
        item.keywords.toLowerCase().includes(q),
    );
  }, [searchQuery]);

  // Stop mic test when switching away from recording tab (unless shown via search) or switching format to GIF
  useEffect(() => {
    const recordingVisible =
      activeTab === "recording" || Boolean(matchedNavTabs?.some((t) => t.id === "recording"));
    if (micTesting && (!recordingVisible || recordingPrefs.format === "gif")) {
      stopMicTest();
    }
  }, [activeTab, matchedNavTabs, micTesting, recordingPrefs.format, stopMicTest]);

  const updateAppPrefs = useCallback(
    async (
      patch: AppPreferencesPatch,
      feedback?: string,
    ): Promise<SettingsStateSnapshot | null> => {
      if (patch.theme) {
        setPreference(patch.theme);
      }
      if (!window.desktop) {
        let localNext: SettingsStateSnapshot | null = null;
        setSettingsSnap((prev) => {
          localNext = {
            preferences: {
              ...(prev?.preferences ?? DEFAULT_APP_PREFERENCES),
              ...patch,
              hotkeys: {
                ...(prev?.preferences.hotkeys ?? DEFAULT_APP_HOTKEYS),
                ...patch.hotkeys,
              },
            },
            hotkeyStatus: prev?.hotkeyStatus ?? DEFAULT_HOTKEY_STATUS,
            permissions: prev?.permissions ?? {
              screen: "granted",
              microphone: "granted",
              nativeOcrAvailable: true,
              isPackaged: true,
              appName: "snap",
            },
            paths: prev?.paths ?? {
              libraryDir: "~/Library/Application Support/snap/library",
              runtimeLogPath: "~/Library/Application Support/snap/runtime.log",
              defaultSaveDir: "~/Pictures/snap",
            },
          };
          return localNext;
        });
        if (feedback) toast.success(feedback);
        return localNext;
      }
      const next = await window.desktop.settings.update(patch);
      setSettingsSnap(next);
      if (feedback) {
        toast.success(feedback);
      }
      return next;
    },
    [setPreference],
  );

  const updateRecordingPrefs = useCallback(
    async (patch: Partial<RecordingPreferences>, feedback?: string) => {
      if (!window.desktop) {
        setRecordingPrefs((prev) => ({ ...prev, ...patch }));
        if (feedback) toast.success(feedback);
        return;
      }
      const next = await window.desktop.recording.updatePreferences(patch);
      setRecordingPrefs(next);
      if (feedback) toast.success(feedback);
    },
    [],
  );

  // Global keyboard shortcuts inside Settings window (⌘F search, Esc cancel, live hotkey capture)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (recordingShortcutId) {
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "Escape") {
          setRecordingShortcutId(null);
          return;
        }
        const accel = keyboardEventToAccelerator(event);
        if (!accel) return;
        const targetId = recordingShortcutId;
        setRecordingShortcutId(null);
        if (accel === prefs.hotkeys[targetId]) {
          return;
        }
        const duplicateOwner = findDuplicateHotkeyOwner(prefs.hotkeys, targetId, accel);
        if (duplicateOwner) {
          toast.warning(
            `${formatAcceleratorMac(accel)} 已被「${duplicateOwner.label}」占用，请更换组合键`,
          );
          return;
        }
        void updateAppPrefs({ hotkeys: { [targetId]: accel } }).then((next) => {
          if (next && !next.hotkeyStatus[targetId]) {
            toast.warning(`${formatAcceleratorMac(accel)} 已被系统或其他应用占用，请更换组合键`);
          } else {
            toast.success(`快捷键已设为 ${formatAcceleratorMac(accel)}`);
          }
        });
        return;
      }

      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      } else if (event.key === "Escape" && searchQuery) {
        event.preventDefault();
        setSearchQuery("");
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [prefs.hotkeys, recordingShortcutId, searchQuery, updateAppPrefs]);

  const conflictIds = useMemo(
    () => (Object.keys(DEFAULT_APP_HOTKEYS) as AppHotkeyId[]).filter((id) => !hotkeyStatus[id]),
    [hotkeyStatus],
  );

  const startMicTestForDevice = useCallback(
    async (deviceId: string | null) => {
      const desktop = window.desktop;
      const seq = ++micTestSeqRef.current;
      micMonitorRef.current?.stop();
      micMonitorRef.current = null;
      setMicLevel(0);
      setMicDbfs(null);

      if (!desktop) {
        setMicTesting(true);
        setMicLevel(0.65);
        setMicDbfs(-21);
        return;
      }

      const res = await desktop.recording.testMicStart(deviceId);
      void refreshSettingsState();
      if (micTestSeqRef.current !== seq) {
        void desktop.recording.testMicStop();
        return;
      }
      if (!res.ok) {
        setMicTesting(false);
        setMicLevel(0);
        setMicDbfs(null);
        toast.error(res.error ?? "无法开启麦克风电平测试");
        return;
      }

      setMicTesting(true);
      const selectedName = deviceId
        ? (audioDevicesRef.current?.inputs.find((dev) => dev.id === deviceId)?.name ?? null)
        : null;
      micMonitorRef.current = startMicLevelMonitor({
        coreAudioDeviceName: selectedName,
        onSample: ({ level, displayDbfs }) => {
          if (micTestSeqRef.current === seq) {
            setMicLevel(level);
            setMicDbfs(displayDbfs);
          }
        },
        onError: (message) => {
          if (micTestSeqRef.current !== seq) return;
          stopMicTest();
          toast.error(message);
        },
      });
    },
    [refreshSettingsState, stopMicTest],
  );

  const handleToggleMicTest = useCallback(async () => {
    if (micTestingRef.current) {
      stopMicTest();
      return;
    }
    await startMicTestForDevice(recordingPrefs.microphoneDeviceId);
  }, [recordingPrefs.microphoneDeviceId, startMicTestForDevice, stopMicTest]);

  const handlePruneRecordings = useCallback(async () => {
    if (!window.desktop || pruning) return;
    setPruning(true);
    try {
      const res = await window.desktop.studio.pruneRecordings();
      await refreshStorage();
      if (res.removedCount > 0) {
        toast.success(
          `已清理 ${res.removedCount} 条过期录屏，释放 ${formatByteSizeCompact(res.freedBytes)}`,
        );
      } else {
        toast("当前没有超过保留期的非星标录屏");
      }
    } finally {
      setPruning(false);
    }
  }, [pruning, refreshStorage]);

  const handleRecoverRecording = useCallback(
    async (id: string) => {
      if (!window.desktop || recoveringId) return;
      setRecoveringId(id);
      try {
        const res = await window.desktop.studio.recoverRecording(id);
        await refreshStorage();
        if (res.ok) {
          toast.success("已恢复录屏至 Studio 历史库");
        } else {
          toast.error(res.error ?? "恢复录屏失败");
        }
      } finally {
        setRecoveringId(null);
      }
    },
    [recoveringId, refreshStorage],
  );

  const handleDiscardRecoverable = useCallback(
    async (id: string) => {
      if (!window.desktop) return;
      await window.desktop.studio.discardRecoverableRecording(id);
      await refreshStorage();
      toast("已丢弃异常录屏暂存");
    },
    [refreshStorage],
  );

  const handleResetAllHotkeys = useCallback(async () => {
    setRecordingShortcutId(null);
    if (!window.desktop) {
      await updateAppPrefs({ hotkeys: { ...DEFAULT_APP_HOTKEYS } }, "全部快捷键已恢复默认");
      return;
    }
    const next = await window.desktop.settings.resetHotkeys();
    setSettingsSnap(next);
    const failedCount = (Object.keys(DEFAULT_APP_HOTKEYS) as AppHotkeyId[]).filter(
      (id) => next.hotkeyStatus[id] === false,
    ).length;
    if (failedCount > 0) {
      toast.warning(`已恢复默认，但有 ${failedCount} 项快捷键与其他应用冲突`);
    } else {
      toast.success("全部快捷键已恢复默认并重新注册");
    }
  }, [updateAppPrefs]);

  const handleChooseSaveDir = useCallback(async () => {
    if (!window.desktop) {
      toast("请在 Electron 桌面端选择保存目录");
      return;
    }
    const res = await window.desktop.settings.chooseSaveDir();
    if (!res.cancelled && res.path) {
      toast.success("已更新默认保存目录");
    }
  }, []);

  const handleEffectsPresetChange = useCallback(
    (preset: RecordingDefaultEffectsPreset) => {
      const base = recordingPrefs.defaultEffects ?? DEFAULT_RECORDING_EFFECTS;
      if (preset === "demo-pro") {
        void updateRecordingPrefs({
          defaultEffects: {
            ...base,
            preset,
            backdropPreset: "pr-compact",
            cursorEnhanced: true,
            clickRipple: true,
            autoZoom: true,
          },
        });
      } else if (preset === "clean-frame") {
        void updateRecordingPrefs({
          defaultEffects: {
            ...base,
            preset,
            backdropPreset: "pr-compact",
            cursorEnhanced: true,
            clickRipple: true,
            autoZoom: false,
          },
        });
      } else {
        void updateRecordingPrefs({
          defaultEffects: {
            ...base,
            preset,
            backdropPreset: "none",
            cursorEnhanced: false,
            clickRipple: false,
            autoZoom: false,
          },
        });
      }
    },
    [recordingPrefs.defaultEffects, updateRecordingPrefs],
  );

  const renderGeneralTab = () => {
    const screenPerm = formatPermissionBadge(settingsSnap?.permissions.screen ?? "granted");
    const micPerm = formatPermissionBadge(settingsSnap?.permissions.microphone ?? "not-determined");
    const accessibilityPerm = formatPermissionBadge(
      settingsSnap?.permissions.accessibility ?? "denied",
    );
    const ocrReady = settingsSnap?.permissions.nativeOcrAvailable ?? true;

    return (
      <div className="flex flex-col gap-4">
        <SettingsSection title="外观与启动">
          <SettingsRow
            label="外观主题"
            description="纯黑深色 (#000000) 与浅色 (#fafafa) 自动同步至所有悬浮窗与 Studio"
            control={
              <ThemeSwitcher
                size="compact"
                showLabels
                value={preference}
                resolved={resolved}
                onValueChange={(next) => void updateAppPrefs({ theme: next })}
              />
            }
          />
          <SettingsRow
            label="登录 macOS 时自动启动"
            description="系统登录后自动拉起后台托盘并注册全局捕获热键"
            control={
              <Switch
                checked={prefs.launchAtLogin}
                aria-label="登录 macOS 时自动启动"
                onCheckedChange={(checked) => void updateAppPrefs({ launchAtLogin: checked })}
              />
            }
          />
          <SettingsRow
            label="启动后静默常驻菜单栏"
            description="仅显示顶部菜单栏图标，不主动弹出 Studio 编辑主窗"
            control={
              <Switch
                checked={prefs.silentMenuBarOnLaunch}
                aria-label="启动后静默常驻菜单栏"
                onCheckedChange={(checked) =>
                  void updateAppPrefs({ silentMenuBarOnLaunch: checked })
                }
              />
            }
          />
        </SettingsSection>

        <SettingsSection title="浮动预览浮卡">
          <SettingsRow
            label="捕获完成后显示快捷预览浮卡"
            description={`截图停留 4 秒、录屏停留 ${Math.round(RECORDING_LIMITS.previewChipDurationMs / 1000)} 秒，悬停自动暂停；支持拖拽至网页或一键贴图、OCR`}
            control={
              <Switch
                checked={prefs.showPreviewChip}
                aria-label="捕获完成后显示快捷预览浮卡"
                onCheckedChange={(checked) => void updateAppPrefs({ showPreviewChip: checked })}
              />
            }
          />
        </SettingsSection>

        <SettingsSection
          title="macOS 权限与本地引擎"
          action={
            <Button
              size="xs"
              variant="outline"
              onClick={() => void window.desktop?.guide.open("intro")}
            >
              <ShieldCheckIcon data-icon="inline-start" className="size-3" />
              <span>打开权限引导</span>
            </Button>
          }
        >
          <SettingsRow
            label="屏幕录制"
            description="ScreenCaptureKit 像素读取、窗口吸附与系统音频内录"
            control={
              <div className="flex items-center gap-2">
                {settingsSnap?.permissions.screen !== "granted" ? (
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => void window.desktop?.settings.openSystemPrivacy("screen")}
                  >
                    去系统设置
                  </Button>
                ) : null}
                <Badge variant={screenPerm.variant} className="h-5 px-2 text-[10.5px]">
                  {screenPerm.label}
                </Badge>
              </div>
            }
          />
          <SettingsRow
            label="麦克风"
            description="仅主动测试电平或录屏开麦时按需采集，空闲零驻留"
            control={
              <div className="flex items-center gap-2">
                {settingsSnap?.permissions.microphone !== "granted" ? (
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => void window.desktop?.settings.openSystemPrivacy("microphone")}
                  >
                    系统隐私设置
                  </Button>
                ) : null}
                <Badge variant={micPerm.variant} className="h-5 px-2 text-[10.5px]">
                  {micPerm.label}
                </Badge>
              </div>
            }
          />
          {IS_MAC ? (
            <SettingsRow
              label="辅助功能（控件级吸附）"
              description="可选权限；授予后可在截屏时自动识别并吸附窗口内的按钮、输入框与局部容器"
              control={
                <div className="flex items-center gap-2">
                  {settingsSnap?.permissions.accessibility !== "granted" ? (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() =>
                        void window.desktop?.settings.openSystemPrivacy("accessibility")
                      }
                    >
                      系统隐私设置
                    </Button>
                  ) : null}
                  <Badge variant={accessibilityPerm.variant} className="h-5 px-2 text-[10.5px]">
                    {accessibilityPerm.label}
                  </Badge>
                </div>
              }
            />
          ) : null}
          <SettingsRow
            label="Vision OCR 引擎"
            description="macOS Vision 本地离线识字与敏感数据扫描，零云端上传"
            control={
              <Badge
                variant={ocrReady ? "secondary" : "warning"}
                className="h-5 px-2 font-mono text-[10.5px]"
              >
                {ocrReady ? "本地离线" : "未就绪"}
              </Badge>
            }
          />
        </SettingsSection>
      </div>
    );
  };

  const renderShortcutRow = (def: ShortcutMetaDef) => {
    const accel = prefs.hotkeys[def.id];
    const defaultAccel = DEFAULT_APP_HOTKEYS[def.id];
    const isRecording = recordingShortcutId === def.id;
    const hasConflict = !hotkeyStatus[def.id];
    const duplicateOwner = hasConflict
      ? findDuplicateHotkeyOwner(prefs.hotkeys, def.id, accel)
      : null;
    const isModified = accel !== defaultAccel;

    return (
      <SettingsRow
        key={def.id}
        label={def.label}
        description={
          isRecording
            ? "直接按下含修饰键（⌃ / ⌥ / ⇧ / ⌘）的组合键，按 Esc 取消"
            : hasConflict
              ? duplicateOwner
                ? `与「${duplicateOwner.label}」键位重复，请点击右侧键帽重新录制`
                : "已被 macOS 系统或其他应用占用，请点击右侧键帽重新录制"
              : def.description
        }
        tone={isRecording ? "active" : hasConflict ? "warning" : "default"}
        badge={
          hasConflict ? (
            <Badge variant="warning" className="h-5 px-1.5 text-[10.5px]">
              <AlertTriangleIcon className="size-3" />
              <span>冲突</span>
            </Badge>
          ) : isModified ? (
            <Badge variant="secondary" className="h-5 px-1.5 text-[10.5px]">
              已自定义
            </Badge>
          ) : null
        }
        control={
          <div className="flex items-center gap-1.5">
            {isModified ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      className="size-7 text-muted-foreground hover:text-foreground"
                      aria-label={`恢复 ${def.label} 默认快捷键`}
                      onClick={() => {
                        const resetDuplicateOwner = findDuplicateHotkeyOwner(
                          prefs.hotkeys,
                          def.id,
                          defaultAccel,
                        );
                        if (resetDuplicateOwner) {
                          toast.warning(
                            `${formatAcceleratorMac(defaultAccel)} 已被「${resetDuplicateOwner.label}」占用，请先调整该快捷键`,
                          );
                          return;
                        }
                        void updateAppPrefs({ hotkeys: { [def.id]: defaultAccel } }).then(
                          (next) => {
                            if (next && !next.hotkeyStatus[def.id]) {
                              toast.warning(
                                `已恢复默认 ${formatAcceleratorMac(defaultAccel)}，但与其他应用冲突`,
                              );
                            } else {
                              toast.success(`已恢复默认 ${formatAcceleratorMac(defaultAccel)}`);
                            }
                          },
                        );
                      }}
                    >
                      <RotateCcwIcon className="size-3" />
                    </Button>
                  }
                />
                <TooltipContent>恢复默认 {formatAcceleratorMac(defaultAccel)}</TooltipContent>
              </Tooltip>
            ) : null}

            <button
              type="button"
              onClick={() => setRecordingShortcutId(isRecording ? null : def.id)}
              className={cn(
                "inline-flex h-7 items-center justify-center rounded-md border px-2.5 text-xs font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                isRecording
                  ? "min-w-28 border-foreground bg-card text-foreground ring-2 ring-ring/30"
                  : hasConflict
                    ? "min-w-20 border-warning bg-warning-soft font-mono text-warning"
                    : "min-w-20 border-border bg-secondary font-mono text-foreground shadow-[var(--shadow-btn-secondary)] hover:border-ring hover:bg-card",
              )}
            >
              {isRecording ? "按下组合键…" : formatAcceleratorMac(accel)}
            </button>
          </div>
        }
      />
    );
  };

  const renderShortcutsTab = () => {
    const globalDefs = SHORTCUT_DEFS.filter((d) => d.group === "global");
    const dynamicDefs = SHORTCUT_DEFS.filter((d) => d.group === "dynamic");

    return (
      <div className="flex flex-col gap-4">
        {conflictIds.length > 0 ? (
          <div className="flex items-center gap-2 rounded-lg border border-warning/30 bg-warning-soft px-3 py-2 text-xs text-warning">
            <AlertTriangleIcon className="size-3.5 shrink-0" />
            <span>检测到 {conflictIds.length} 项快捷键注册冲突，点击对应键帽即可重新录制。</span>
          </div>
        ) : null}

        <SettingsSection
          title={`常驻全局快捷键 (${globalDefs.length})`}
          action={
            <Button size="xs" variant="ghost" onClick={() => void handleResetAllHotkeys()}>
              <RotateCcwIcon data-icon="inline-start" className="size-3" />
              <span>恢复全部默认</span>
            </Button>
          }
        >
          {globalDefs.map(renderShortcutRow)}
        </SettingsSection>

        <SettingsSection
          title={`录屏态动态热键 (${dynamicDefs.length})`}
          action={
            <span className="text-[11px] text-muted-foreground">
              仅录屏或暂停期间临时接管，结束后释放
            </span>
          }
        >
          {dynamicDefs.map(renderShortcutRow)}
        </SettingsSection>
      </div>
    );
  };

  const renderCaptureTab = () => {
    const enabledSet = new Set(prefs.enabledPrivacyCategories);
    const activeSaveDir =
      prefs.saveDirectory ?? settingsSnap?.paths.defaultSaveDir ?? "~/Pictures/snap";

    const togglePrivacyCategory = (cat: SensitiveCategory) => {
      const next = enabledSet.has(cat)
        ? prefs.enabledPrivacyCategories.filter((c) => c !== cat)
        : [...prefs.enabledPrivacyCategories, cat];
      void updateAppPrefs({ enabledPrivacyCategories: next });
    };

    return (
      <div className="flex flex-col gap-4">
        <SettingsSection title="截屏后动作与保存路径">
          <SettingsRow
            label="窗口吸附单击行为"
            description={
              prefs.windowSnapClickBehavior === "instant-copy"
                ? `单击高亮窗口直接复制，按住 ${IS_MAC ? "⌘" : "Ctrl"} 单击则进入选中微调`
                : `单击高亮窗口先选中再选动作，按住 ${IS_MAC ? "⌘" : "Ctrl"} 单击可极速直复`
            }
            control={
              <SegmentedControl<WindowSnapClickBehavior>
                ariaLabel="窗口吸附单击行为"
                value={prefs.windowSnapClickBehavior}
                options={[
                  { value: "select", label: "先选中再操作" },
                  { value: "instant-copy", label: "单击直接复制" },
                ]}
                onValueChange={(val) => void updateAppPrefs({ windowSnapClickBehavior: val })}
              />
            }
          />
          {IS_MAC ? (
            <SettingsRow
              label="窗口内控件级智能吸附"
              description={
                settingsSnap?.permissions.accessibility === "granted"
                  ? "悬停时自动吸附窗口内的按钮、工具栏与区块，滚轮可在控件与整窗层级间切换"
                  : "需在「通用」中授予 macOS 辅助功能权限；未授权时自动平滑回退到整窗吸附"
              }
              control={
                <div className="flex items-center gap-2">
                  {prefs.elementSnapEnabled &&
                  settingsSnap?.permissions.accessibility !== "granted" ? (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() =>
                        void window.desktop?.settings.openSystemPrivacy("accessibility")
                      }
                    >
                      去授权
                    </Button>
                  ) : null}
                  <Switch
                    checked={prefs.elementSnapEnabled}
                    aria-label="窗口内控件级智能吸附"
                    onCheckedChange={(checked) =>
                      void updateAppPrefs({ elementSnapEnabled: checked })
                    }
                  />
                </div>
              }
            />
          ) : null}
          <SettingsRow
            label="自动复制到剪贴板"
            description="截屏确认后立即写入 PNG 图像，可直接 ⌘V 粘贴"
            control={
              <Switch
                checked={prefs.autoCopyOnCapture}
                aria-label="自动复制到剪贴板"
                onCheckedChange={(checked) => void updateAppPrefs({ autoCopyOnCapture: checked })}
              />
            }
          />
          <SettingsRow
            label="同时导出文件到本地目录"
            description="除内置历史库外，按下方格式自动同步落盘一份至指定目录"
            control={
              <Switch
                checked={prefs.autoSaveToFolder}
                aria-label="同时导出文件到本地目录"
                onCheckedChange={(checked) => void updateAppPrefs({ autoSaveToFolder: checked })}
              />
            }
          />
          <SettingsRow
            label="默认输出尺寸"
            description={
              prefs.exportScale === "1x"
                ? "在 Retina 屏自动降为 1x 逻辑像素，贴到聊天工具或文档不会显得过大（历史库仍保留无损原图）"
                : prefs.exportScale === "ai-1568"
                  ? "长边上限 1568px，兼顾阅读清晰度与对话/文档上传体积（历史库仍保留无损原图）"
                  : "保持显示器原始物理分辨率（Retina 2x）输出，保留最高清晰度"
            }
            control={
              <SegmentedControl<ImageExportScale>
                ariaLabel="默认输出尺寸"
                value={prefs.exportScale}
                options={[
                  { value: "original", label: "原图" },
                  { value: "1x", label: "1x 标准" },
                  { value: "ai-1568", label: "AI 1568px" },
                ]}
                onValueChange={(val) => void updateAppPrefs({ exportScale: val })}
              />
            }
          />
          <SettingsRow
            label="默认导出格式"
            description={
              prefs.exportFormat === "jpeg"
                ? "JPEG 体积更小，适合文档、邮件与聊天工具发送（剪贴板仍保持无损 PNG）"
                : "PNG 无损保留清晰文字边缘与透明画框（另存为弹窗仍可随时切 JPEG）"
            }
            control={
              <SegmentedControl<ImageExportFormat>
                ariaLabel="默认导出格式"
                value={prefs.exportFormat}
                options={[
                  { value: "png", label: "PNG 无损" },
                  { value: "jpeg", label: "JPEG 轻量" },
                ]}
                onValueChange={(val) => void updateAppPrefs({ exportFormat: val })}
              />
            }
          />
          {prefs.exportFormat === "jpeg" ? (
            <SettingsRow
              label="JPEG 压缩质量"
              description="更高画质体积稍大；92% 兼顾代码文字锐度与小体积"
              control={
                <SegmentedControl<number>
                  ariaLabel="JPEG 压缩质量"
                  value={prefs.exportQuality <= 78 ? 75 : prefs.exportQuality <= 88 ? 85 : 92}
                  options={[
                    { value: 75, label: "75%" },
                    { value: 85, label: "85%" },
                    { value: 92, label: "92%" },
                  ]}
                  onValueChange={(val) => void updateAppPrefs({ exportQuality: val })}
                />
              }
            />
          ) : null}
          <SettingsRow
            label="默认导出目录"
            description="支持手动保存 (⌘S) 与自动落盘目录"
            control={
              <div className="flex items-center gap-1.5">
                <span
                  title={activeSaveDir}
                  className="inline-flex h-7 max-w-52 items-center gap-1.5 truncate rounded-md border bg-secondary px-2 font-mono text-[11px] text-foreground"
                >
                  <FolderOpenIcon className="size-3 shrink-0 text-muted-foreground" />
                  <span className="truncate">{activeSaveDir}</span>
                </span>
                <Button size="xs" variant="outline" onClick={() => void handleChooseSaveDir()}>
                  更改
                </Button>
              </div>
            }
          />
          <SettingsRow
            label="文件命名模板"
            description={`预览：${formatCaptureFileName(templateDraft, new Date(), { appName: "Safari", format: prefs.exportFormat })} · 支持 {yyyyMMdd}、{HHmmss}、{app}`}
            control={
              <div className="flex items-center gap-1.5">
                <Input
                  ref={templateInputRef}
                  value={templateDraft}
                  onChange={(e) => setTemplateDraft(e.target.value)}
                  onBlur={() => {
                    const trimmed = templateDraft.trim();
                    if (!trimmed) {
                      setTemplateDraft(prefs.fileNameTemplate);
                      return;
                    }
                    if (trimmed !== prefs.fileNameTemplate) {
                      void updateAppPrefs({ fileNameTemplate: trimmed }, "命名模板已保存").then(
                        (next) => {
                          if (next) setTemplateDraft(next.preferences.fileNameTemplate);
                        },
                      );
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      (e.target as HTMLInputElement).blur();
                    }
                  }}
                  aria-label="文件命名模板"
                  className="h-7 w-52 font-mono text-[11.5px]"
                />
              </div>
            }
          />
        </SettingsSection>

        <SettingsSection title="默认画框预设与悬浮贴图">
          <SettingsRow
            vertical
            label="Studio 截图默认画框预设"
            description="保持内外圆角嵌套比例 (inner = outer − padding)"
          >
            <div className="grid grid-cols-4 gap-2">
              {FRAME_PRESET_CARDS.map((card) => {
                const active = prefs.defaultFramePreset === card.id;
                return (
                  <button
                    key={card.id}
                    type="button"
                    onClick={() => void updateAppPrefs({ defaultFramePreset: card.id })}
                    className={cn(
                      "flex flex-col gap-1.5 rounded-lg border p-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                      active
                        ? "border-foreground bg-secondary"
                        : "border-border bg-background hover:border-ring/60",
                    )}
                  >
                    <div
                      className={cn(
                        "flex h-9 items-center justify-center overflow-hidden rounded-sm border border-border",
                        card.id === "light-card"
                          ? "bg-[#f4f4f5]"
                          : card.id === "presentation-16-9"
                            ? "bg-[#0a0a0a]"
                            : card.id === "pr-compact"
                              ? "bg-[#141416]"
                              : "bg-muted",
                      )}
                    >
                      <div
                        className={cn(
                          card.id === "none"
                            ? "size-full bg-[#1b1b1f]"
                            : card.id === "light-card"
                              ? "h-5 w-2/3 rounded-[3px] border border-black/15 bg-white shadow-xs"
                              : "h-5 w-2/3 rounded-[3px] border border-white/15 bg-[#1f1f23]",
                        )}
                      />
                    </div>
                    <span className="text-[11.5px] font-medium text-foreground">{card.label}</span>
                    <span className="font-mono text-[10.5px] text-muted-foreground">
                      {card.hint}
                    </span>
                  </button>
                );
              })}
            </div>
          </SettingsRow>
          <SettingsRow
            label="悬浮贴图默认不透明度"
            description="新建置顶悬浮贴图的初始透明度，支持随时滚轮微调"
            control={
              <SegmentedControl<number>
                ariaLabel="悬浮贴图默认不透明度"
                value={prefs.defaultPinOpacity}
                options={[
                  { value: 1, label: "100%" },
                  { value: 0.85, label: "85%" },
                  { value: 0.7, label: "70%" },
                ]}
                onValueChange={(val) => void updateAppPrefs({ defaultPinOpacity: val })}
              />
            }
          />
          <SettingsRow
            label="悬浮贴图滚轮行为"
            description="贴图悬停时按住 ⌥ 可临时切换另一调节模式"
            control={
              <SegmentedControl<PinWheelMode>
                ariaLabel="悬浮贴图滚轮行为"
                value={prefs.pinWheelMode}
                options={[
                  { value: "zoom", label: "缩放窗口" },
                  { value: "opacity", label: "调节透明度" },
                ]}
                onValueChange={(val) => void updateAppPrefs({ pinWheelMode: val })}
              />
            }
          />
        </SettingsSection>

        <SettingsSection
          title="离线 OCR 与自动隐私脱敏"
          action={
            <Badge variant="secondary" className="font-mono text-[11px] tabular-nums">
              已启用 {prefs.enabledPrivacyCategories.length} / {PRIVACY_CATEGORY_DEFS.length} 类
            </Badge>
          }
        >
          <SettingsRow
            label="默认 OCR 识别模式"
            description="全部本地 Vision 引擎执行；代码模式保留缩进与等宽结构"
            control={
              <SegmentedControl<OcrMode>
                ariaLabel="OCR 默认识别模式"
                value={prefs.defaultOcrMode}
                options={[
                  { value: "smart", label: "智能排版" },
                  { value: "code", label: "代码等宽" },
                ]}
                onValueChange={(val) => void updateAppPrefs({ defaultOcrMode: val })}
              />
            }
          />
          <SettingsRow
            label="默认脱敏遮罩样式"
            description="Studio 脱敏工具与一键智能脱敏默认应用的遮罩类型"
            control={
              <SegmentedControl<RedactStyle>
                ariaLabel="默认脱敏样式"
                value={prefs.defaultRedactStyle}
                options={[
                  { value: "solid", label: "纯黑" },
                  { value: "mosaic", label: "马赛克" },
                  { value: "blur", label: "模糊" },
                ]}
                onValueChange={(val) => void updateAppPrefs({ defaultRedactStyle: val })}
              />
            }
          />
          <SettingsRow
            vertical
            label="自动检测敏感数据类型"
            description="在 Studio 点击「智能脱敏」时仅标记以下启用的敏感类别"
          >
            <div className="divide-y divide-border overflow-hidden rounded-lg border bg-background">
              {PRIVACY_CATEGORY_DEFS.map((cat) => {
                const checked = enabledSet.has(cat.id);
                return (
                  <div
                    key={cat.id}
                    className="flex items-center justify-between gap-3 px-2.5 py-1.5"
                  >
                    <div className="flex min-w-0 flex-1 items-baseline gap-2">
                      <span className="shrink-0 text-xs font-medium text-foreground">
                        {cat.label}
                      </span>
                      <span className="min-w-0 truncate font-mono text-[10.5px] text-muted-foreground">
                        {cat.sample}
                      </span>
                    </div>
                    <Switch
                      size="sm"
                      checked={checked}
                      aria-label={cat.label}
                      onCheckedChange={() => togglePrivacyCategory(cat.id)}
                    />
                  </div>
                );
              })}
            </div>
          </SettingsRow>
          <SettingsRow
            label="导出前提醒永久烧录脱敏层"
            description="将脱敏区域不可逆烧录至源像素，防止原图信息残留"
            control={
              <Switch
                checked={prefs.remindBurnInRedactions}
                aria-label="导出前提醒永久烧录脱敏层"
                onCheckedChange={(checked) =>
                  void updateAppPrefs({ remindBurnInRedactions: checked })
                }
              />
            }
          />
        </SettingsSection>
      </div>
    );
  };

  const renderRecordingTab = () => {
    const isGif = recordingPrefs.format === "gif";
    const inputs = audioDevices?.inputs ?? [];
    const defaultInput = inputs.find((dev) => dev.isDefault) ?? null;
    const defaultMicLabel = defaultInput ? `系统默认（${defaultInput.name}）` : "系统默认麦克风";
    const savedMicId = recordingPrefs.microphoneDeviceId;
    const matchedInput = savedMicId ? inputs.find((dev) => dev.id === savedMicId) : null;
    const hasDisconnectedSavedMic = Boolean(savedMicId && !matchedInput && audioDevices);
    const activeMicId = savedMicId ?? "__default__";
    const selectedMicLabel =
      activeMicId === "__default__"
        ? defaultMicLabel
        : matchedInput
          ? matchedInput.name
          : audioDevices
            ? `已断开（${savedMicId}）`
            : "加载设备中…";
    const micSelectItems: Record<string, string> = {
      __default__: defaultMicLabel,
      ...Object.fromEntries(inputs.map((dev) => [dev.id, dev.name])),
      ...(hasDisconnectedSavedMic && savedMicId ? { [savedMicId]: `已断开（${savedMicId}）` } : {}),
    };
    const showEchoHint =
      !isGif &&
      Boolean(
        audioDevices?.echoRisk ||
        (recordingPrefs.captureSystemAudio && recordingPrefs.captureMicrophone),
      );
    const activeEffectPreset =
      recordingPrefs.defaultEffects?.preset ?? DEFAULT_RECORDING_EFFECTS.preset;
    const dbDisplay = micTesting ? formatMicDbfs(micDbfs) : "空闲";
    const dbToneClass =
      !micTesting || micDbfs === null
        ? "text-muted-foreground"
        : micDbfs >= -6
          ? "text-destructive"
          : micDbfs >= -15
            ? "text-warning"
            : "text-foreground";

    return (
      <div className="flex flex-col gap-4">
        <SettingsSection
          title="默认录制参数"
          action={
            <span className="text-[11px] text-muted-foreground">与录前悬浮控制条双向同步</span>
          }
        >
          <SettingsRow
            label="默认输出格式"
            description={
              isGif
                ? "GIF 动图限制最大宽 720px、10fps、最长 30 秒且不含音轨"
                : "MP4 采用 macOS VideoToolbox 硬件编码，画质与体积均衡"
            }
            control={
              <SegmentedControl<RecordingFormat>
                ariaLabel="录制格式"
                value={recordingPrefs.format}
                options={[
                  { value: "mp4", label: "MP4" },
                  { value: "gif", label: "GIF" },
                ]}
                onValueChange={(val) => void updateRecordingPrefs({ format: val })}
              />
            }
          />
          <SettingsRow
            label="视频帧率"
            description={
              isGif ? "GIF 格式自动锁定为 10 fps 以控制文件体积" : "60 fps 适合高刷界面与动效演示"
            }
            control={
              isGif ? (
                <Badge variant="secondary" className="font-mono text-[11px] tabular-nums">
                  GIF 固定 10 fps
                </Badge>
              ) : (
                <SegmentedControl<RecordingFps>
                  ariaLabel="录制帧率"
                  value={recordingPrefs.fps}
                  options={[
                    { value: 30, label: "30 fps" },
                    { value: 60, label: "60 fps" },
                  ]}
                  onValueChange={(val) => void updateRecordingPrefs({ fps: val })}
                />
              )
            }
          />
          <SettingsRow
            label="录前倒计时"
            description="倒计时期间再按录屏热键可跳过等待立即开录"
            control={
              <SegmentedControl<RecordingCountdownSeconds>
                ariaLabel="录前倒计时"
                value={recordingPrefs.countdownSeconds}
                options={[
                  { value: 3, label: "3 秒" },
                  { value: 0, label: "立即开录" },
                ]}
                onValueChange={(val) => void updateRecordingPrefs({ countdownSeconds: val })}
              />
            }
          />
        </SettingsSection>

        <SettingsSection
          title="音频采集与麦克风测试"
          action={isGif ? <Badge variant="secondary">GIF 模式已静音</Badge> : undefined}
        >
          <SettingsRow
            label="采集系统音频"
            description="通过 ScreenCaptureKit 原生内录应用与系统声音，无需虚拟声卡"
            control={
              <Switch
                disabled={isGif}
                checked={!isGif && recordingPrefs.captureSystemAudio}
                aria-label="采集系统音频"
                onCheckedChange={(checked) =>
                  void updateRecordingPrefs({ captureSystemAudio: checked })
                }
              />
            }
          />
          <SettingsRow
            label="采集麦克风"
            description="与系统音频混音写入，录完后可在 Video Studio 一键静音导出"
            control={
              <Switch
                disabled={isGif}
                checked={!isGif && recordingPrefs.captureMicrophone}
                aria-label="采集麦克风"
                onCheckedChange={(checked) =>
                  void updateRecordingPrefs({ captureMicrophone: checked })
                }
              />
            }
          />
          <SettingsRow
            label="麦克风输入设备"
            description="选择默认解说设备，支持直接进行下方实时电平自检"
            control={
              <Select
                disabled={isGif}
                value={activeMicId}
                items={micSelectItems}
                onValueChange={(val) => {
                  if (!val) return;
                  const nextDeviceId = val === "__default__" ? null : val;
                  void updateRecordingPrefs({ microphoneDeviceId: nextDeviceId });
                  if (micTestingRef.current) {
                    void startMicTestForDevice(nextDeviceId);
                  }
                }}
              >
                <SelectTrigger size="sm" className="w-56 text-xs">
                  <SelectValue placeholder="系统默认麦克风">{selectedMicLabel}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="__default__">{defaultMicLabel}</SelectItem>
                    {inputs.map((dev) => (
                      <SelectItem key={dev.id} value={dev.id}>
                        {dev.name}
                      </SelectItem>
                    ))}
                    {hasDisconnectedSavedMic && savedMicId ? (
                      <SelectItem value={savedMicId}>已断开（{savedMicId}）</SelectItem>
                    ) : null}
                  </SelectGroup>
                </SelectContent>
              </Select>
            }
          />
          <SettingsRow
            label="输入电平自检"
            description="仅测试期间短时采集音频，切换分页或关闭设置窗时自动释放"
            control={
              <div className="flex items-center gap-2">
                <AudioLevelMeter level={micLevel} active={micTesting} bars={14} />
                <span
                  className={cn(
                    "w-14 shrink-0 text-right font-mono text-[11px] whitespace-nowrap tabular-nums",
                    dbToneClass,
                  )}
                >
                  {dbDisplay}
                </span>
                <Button
                  size="xs"
                  variant={micTesting ? "default" : "outline"}
                  disabled={isGif}
                  onClick={() => void handleToggleMicTest()}
                >
                  {micTesting ? (
                    <SquareIcon data-icon="inline-start" className="size-3" />
                  ) : (
                    <MicIcon data-icon="inline-start" className="size-3" />
                  )}
                  <span>{micTesting ? "停止" : "测试"}</span>
                </Button>
              </div>
            }
          />
          {showEchoHint ? (
            <div className="border-t border-border px-3.5 py-2.5">
              <div className="flex items-center gap-2 rounded-lg border border-warning/30 bg-warning-soft px-3 py-2 text-[11.5px] text-warning">
                <AlertTriangleIcon className="size-3.5 shrink-0" />
                <span>
                  同时开启系统音频与麦克风时，外放声音可能串入回声；建议佩戴耳机或使用指向麦克风。
                </span>
              </div>
            </div>
          ) : null}
        </SettingsSection>

        <SettingsSection title="默认视频特效与录屏过程">
          <SettingsRow
            vertical
            label="新建录屏工程默认效果预设"
            description="非破坏性写入时间线，录完后仍可在 Video Studio 中随时开关或微调"
          >
            <div className="grid grid-cols-3 gap-2">
              {EFFECTS_PRESET_CARDS.map((card) => {
                const active = activeEffectPreset === card.id;
                return (
                  <button
                    key={card.id}
                    type="button"
                    onClick={() => handleEffectsPresetChange(card.id)}
                    className={cn(
                      "flex flex-col gap-1 rounded-lg border p-2.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                      active
                        ? "border-foreground bg-secondary"
                        : "border-border bg-background hover:border-ring/60",
                    )}
                  >
                    <span className="text-xs font-medium text-foreground">{card.label}</span>
                    <span className="text-[11px] leading-snug text-muted-foreground">
                      {card.hint}
                    </span>
                  </button>
                );
              })}
            </div>
          </SettingsRow>
          <SettingsRow
            label="录屏时自动排除所有悬浮贴图"
            description="参考提词或对照图在屏幕保持可见，但不会录入最终视频画面"
            control={
              <Switch
                checked={recordingPrefs.excludePins}
                aria-label="录屏时自动排除悬浮贴图"
                onCheckedChange={(checked) => void updateRecordingPrefs({ excludePins: checked })}
              />
            }
          />
          <SettingsRow
            label="切换 macOS 空间时自动暂停"
            description="避免误录私密桌面或聊天窗口，切回后可手动继续"
            control={
              <Switch
                checked={recordingPrefs.autoPauseOnSpaceChange}
                aria-label="切换空间时自动暂停"
                onCheckedChange={(checked) =>
                  void updateRecordingPrefs({ autoPauseOnSpaceChange: checked })
                }
              />
            }
          />
          <SettingsRow
            label="录屏按键可视化浮层"
            description={
              IS_MAC
                ? "录屏时在画面底部实时显示快捷键（密码输入自动屏蔽）；需授予 macOS「输入监控」权限"
                : "录屏时在画面底部实时显示快捷键（密码输入自动屏蔽）；Windows 原生低层键盘监听即开即用"
            }
            control={
              <div className="flex items-center gap-2">
                {recordingPrefs.keystrokeOverlay && window.desktop?.platform === "darwin" ? (
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() =>
                      void window.desktop?.settings.openSystemPrivacy("input-monitoring")
                    }
                  >
                    输入监控权限
                  </Button>
                ) : null}
                <Switch
                  checked={recordingPrefs.keystrokeOverlay}
                  aria-label="录屏按键可视化浮层"
                  onCheckedChange={(checked) =>
                    void updateRecordingPrefs({ keystrokeOverlay: checked })
                  }
                />
              </div>
            }
          />
          <SettingsRow
            label="录屏 HUD 默认收起为紧凑状态条"
            description="最小化遮挡画面，悬停时自动展开暂停与高光标记按钮"
            control={
              <Switch
                checked={recordingPrefs.hudCollapsedByDefault}
                aria-label="录屏 HUD 默认收起"
                onCheckedChange={(checked) =>
                  void updateRecordingPrefs({ hudCollapsedByDefault: checked })
                }
              />
            }
          />
        </SettingsSection>
      </div>
    );
  };

  const renderStorageTab = () => {
    const recBytes = storageStats?.recordingBytes ?? 0;
    const imgBytes = storageStats?.imageBytes ?? 0;
    const stagingBytes = recoverable.reduce((sum, r) => sum + r.byteSize, 0);
    const totalBytes = recBytes + imgBytes + stagingBytes;
    const quotaBytes = storageStats?.recordingQuotaBytes ?? RECORDING_LIMITS.retentionMaxBytes;
    const quotaPct = Math.min(100, Math.round((recBytes / Math.max(1, quotaBytes)) * 100));
    const recWidthPct =
      recBytes > 0 ? Math.min(100, Math.max(1.2, (recBytes / Math.max(1, quotaBytes)) * 100)) : 0;
    const imgWidthPct =
      imgBytes > 0
        ? Math.min(100 - recWidthPct, Math.max(1.2, (imgBytes / Math.max(1, quotaBytes)) * 100))
        : 0;
    const stgWidthPct =
      stagingBytes > 0
        ? Math.min(
            100 - recWidthPct - imgWidthPct,
            Math.max(1.5, (stagingBytes / Math.max(1, quotaBytes)) * 100),
          )
        : 0;

    return (
      <div className="flex flex-col gap-4">
        <SettingsSection
          title="本地历史库磁盘占用"
          action={
            <span
              className={cn(
                "font-mono text-[11px] tabular-nums",
                quotaPct >= 80 ? "text-warning" : "text-muted-foreground",
              )}
            >
              录屏配额 {formatByteSizeCompact(recBytes)} / {formatByteSizeCompact(quotaBytes)} (
              {quotaPct}%)
            </span>
          }
        >
          <div className="flex flex-col gap-3 px-3.5 py-3">
            <div className="flex items-baseline justify-between gap-3">
              <div className="flex items-baseline gap-2">
                <span className="font-mono text-xl font-semibold tracking-tight text-foreground tabular-nums">
                  {formatByteSizeCompact(totalBytes)}
                </span>
                <span className="text-[11.5px] text-muted-foreground">
                  总本机占用（{storageStats?.imageCount ?? 0} 张截图 ·{" "}
                  {storageStats?.recordingCount ?? 0} 条录屏）
                </span>
              </div>
              <Button
                size="xs"
                variant="outline"
                disabled={pruning}
                onClick={() => void handlePruneRecordings()}
              >
                {pruning ? (
                  <Spinner className="size-3" />
                ) : (
                  <Trash2Icon data-icon="inline-start" className="size-3" />
                )}
                <span>清理过期录屏</span>
              </Button>
            </div>

            <div
              className="flex h-2.5 w-full gap-px overflow-hidden rounded-full border bg-secondary"
              aria-label="存储配额分布"
            >
              {recWidthPct > 0 ? (
                <span className="bg-foreground" style={{ width: `${recWidthPct.toFixed(1)}%` }} />
              ) : null}
              {imgWidthPct > 0 ? (
                <span
                  className="bg-foreground/35"
                  style={{ width: `${imgWidthPct.toFixed(1)}%` }}
                />
              ) : null}
              {stgWidthPct > 0 ? (
                <span className="bg-warning" style={{ width: `${stgWidthPct.toFixed(1)}%` }} />
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] text-muted-foreground tabular-nums">
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-[2px] bg-foreground" />
                录屏素材 {formatByteSizeCompact(recBytes)}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-[2px] bg-foreground/35" />
                截屏与标注 {formatByteSizeCompact(imgBytes)}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-[2px] bg-warning" />
                待恢复暂存 {formatByteSizeCompact(stagingBytes)}
              </span>
            </div>
          </div>

          <SettingsRow
            label="截图历史自动清理周期"
            description="星标收藏的截图与标注工程永不自动清理"
            control={
              <SegmentedControl<number>
                ariaLabel="截图历史自动清理周期"
                value={prefs.imageRetentionDays}
                options={[
                  { value: 7, label: "7 天" },
                  { value: 30, label: "30 天" },
                  { value: 90, label: "90 天" },
                  { value: 0, label: "永久" },
                ]}
                onValueChange={(val) =>
                  void updateAppPrefs({ imageRetentionDays: val })
                    .then(() => {
                      void refreshStorage();
                    })
                    .catch(() => {
                      toast.error("更新保留周期失败");
                    })
                }
              />
            }
          />
          <SettingsRow
            label="非星标截图保留上限"
            description="超出上限时优先清理最久未访问的非星标截图"
            control={
              <SegmentedControl<number>
                ariaLabel="非星标截图保留上限"
                value={prefs.imageRetentionMaxItems}
                options={[
                  { value: 100, label: "100 条" },
                  { value: 300, label: "300 条" },
                  { value: 500, label: "500 条" },
                  { value: 1000, label: "1000 条" },
                ]}
                onValueChange={(val) =>
                  void updateAppPrefs({ imageRetentionMaxItems: val })
                    .then(() => {
                      void refreshStorage();
                    })
                    .catch(() => {
                      toast.error("更新保留上限失败");
                    })
                }
              />
            }
          />
          <SettingsRow
            label="录屏自动清理与磁盘保护阈值"
            description="磁盘剩余 < 500 MB 时拒绝新录屏；< 300 MB 时强制安全停录保存"
            control={
              <Badge variant="secondary" className="font-mono text-[11px] tabular-nums">
                {storageStats?.recordingRetentionDays ?? RECORDING_LIMITS.retentionMaxAgeDays} 天 ·{" "}
                {formatByteSizeCompact(quotaBytes)}
              </Badge>
            }
          />
        </SettingsSection>

        <SettingsSection
          title="异常中断录屏恢复"
          action={
            <Badge
              variant={recoverable.length > 0 ? "warning" : "positive"}
              className="font-mono text-[11px] tabular-nums"
            >
              {recoverable.length > 0 ? `${recoverable.length} 条可恢复` : "队列清空"}
            </Badge>
          }
        >
          {recoverable.length > 0 ? (
            recoverable.map((rec) => {
              const busy = recoveringId === rec.id;
              return (
                <SettingsRow
                  key={rec.id}
                  label="异常中断录屏暂存"
                  description={`创建于 ${new Date(rec.createdAt).toLocaleString()}`}
                  badge={
                    <Badge variant="warning" className="font-mono text-[10.5px] tabular-nums">
                      {rec.estimatedDurationMs
                        ? `${formatDurationClock(rec.estimatedDurationMs)} · `
                        : ""}
                      {formatByteSizeCompact(rec.byteSize)}
                    </Badge>
                  }
                  control={
                    <div className="flex items-center gap-1.5">
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={Boolean(recoveringId)}
                        onClick={() => void handleDiscardRecoverable(rec.id)}
                      >
                        丢弃
                      </Button>
                      <Button
                        size="xs"
                        variant="default"
                        disabled={Boolean(recoveringId)}
                        onClick={() => void handleRecoverRecording(rec.id)}
                      >
                        {busy ? <Spinner className="size-3" /> : null}
                        <span>恢复至历史库</span>
                      </Button>
                    </div>
                  }
                />
              );
            })
          ) : (
            <SettingsRow
              label="暂无待恢复录屏"
              description="如遇强制退出或断电，未封装的 ScreenCaptureKit 暂存会自动出现在此处"
              control={
                <Badge variant="positive" className="gap-1">
                  <CheckIcon className="size-3" />
                  <span>状态健康</span>
                </Badge>
              }
            />
          )}
        </SettingsSection>

        <SettingsSection title="本地目录与诊断">
          <SettingsRow
            label="历史库存储目录"
            description={
              settingsSnap?.paths.libraryDir ?? "~/Library/Application Support/snap/library"
            }
            control={
              <Button
                size="xs"
                variant="outline"
                onClick={() => void window.desktop?.settings.revealPath("library")}
              >
                <FolderOpenIcon data-icon="inline-start" className="size-3" />
                <span>在 Finder 中显示</span>
              </Button>
            }
          />
          <SettingsRow
            label="运行诊断日志与环境版本"
            description={
              versions
                ? `Electron ${versions.electron} · Chromium ${versions.chrome} · Node ${versions.node}`
                : "Browser preview mode"
            }
            control={
              <Button
                size="xs"
                variant="outline"
                onClick={() => void window.desktop?.settings.revealPath("runtime-log")}
              >
                <TerminalIcon data-icon="inline-start" className="size-3" />
                <span>定位 runtime.log</span>
              </Button>
            }
          />
        </SettingsSection>
      </div>
    );
  };

  const renderTabContent = (tabId: SettingsTabId) => {
    switch (tabId) {
      case "shortcuts":
        return renderShortcutsTab();
      case "capture":
        return renderCaptureTab();
      case "recording":
        return renderRecordingTab();
      case "storage":
        return renderStorageTab();
      case "integrations":
        return (
          <IntegrationsSettingsTab
            preferences={prefs}
            settingsSnap={settingsSnap}
            onUpdatePreferences={updateAppPrefs}
          />
        );
      default:
        return renderGeneralTab();
    }
  };

  const activeNavMeta = NAV_ITEMS.find((item) => item.id === activeTab) ?? NAV_ITEMS[0]!;
  const allPermsReady =
    (settingsSnap?.permissions.screen ?? "granted") === "granted" &&
    (settingsSnap?.permissions.microphone ?? "granted") !== "denied";

  return (
    <MotionProvider>
      <TooltipProvider>
        <div className="flex h-screen w-screen overflow-hidden bg-background text-foreground select-none">
          {/* Left 206px Task-Oriented Sidebar */}
          <aside className="flex w-[206px] shrink-0 flex-col border-r border-sidebar-border bg-sidebar">
            {/* Top 44px macOS traffic-light drag safe zone (matches right header h-11) */}
            <div
              className="flex h-11 shrink-0 items-center justify-end px-3.5"
              style={{ WebkitAppRegion: "drag" } as CSSProperties}
            >
              <span className="text-[11.5px] font-medium text-muted-foreground">snap 设置</span>
            </div>

            {/* Search Filter Input (⌘F) */}
            <div className="px-2.5 pb-2.5">
              <div className="relative flex items-center">
                <SearchIcon className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground" />
                <Input
                  ref={searchInputRef}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="搜索设置"
                  aria-label="搜索设置"
                  className="h-7.5 bg-card pr-9 pl-7.5 text-xs"
                />
                {searchQuery ? (
                  <button
                    type="button"
                    aria-label="清空搜索"
                    onClick={() => setSearchQuery("")}
                    className="absolute right-2 inline-flex size-4 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground"
                  >
                    <XIcon className="size-3" />
                  </button>
                ) : (
                  <Kbd className="pointer-events-none absolute right-2 h-4.5 border border-border/70 px-1 text-[10px]">
                    ⌘F
                  </Kbd>
                )}
              </div>
            </div>

            {/* 5 Grouped Nav Items */}
            <nav
              className="flex flex-1 flex-col gap-0.5 overflow-y-auto px-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
              aria-label="设置分组"
            >
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const active = !matchedNavTabs && activeTab === item.id;
                const showShortcutConflicts = item.id === "shortcuts" && conflictIds.length > 0;
                const showRecoverableDot = item.id === "storage" && recoverable.length > 0;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setSearchQuery("");
                      setActiveTab(item.id);
                      setRecordingShortcutId(null);
                    }}
                    className={cn(
                      "flex h-8 w-full items-center gap-2 rounded-md border px-2.5 text-left text-[12.5px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                      active
                        ? "border-border bg-card text-foreground shadow-[var(--shadow-card)]"
                        : "border-transparent text-muted-foreground hover:bg-sidebar-accent hover:text-foreground",
                    )}
                  >
                    <Icon className="size-3.5 shrink-0" />
                    <span className="min-w-0 flex-1 truncate">{item.label}</span>
                    {showShortcutConflicts ? (
                      <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-sm bg-warning-soft px-1 font-mono text-[10px] font-medium text-warning tabular-nums">
                        {conflictIds.length}
                      </span>
                    ) : null}
                    {showRecoverableDot ? (
                      <span
                        className="size-1.5 shrink-0 rounded-full bg-warning"
                        title="有待恢复录屏"
                      />
                    ) : null}
                  </button>
                );
              })}
            </nav>

            {/* Bottom Compact Health & Version Footer */}
            <div className="flex shrink-0 flex-col gap-1 border-t border-sidebar-border px-3 py-2.5">
              <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                <span
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    allPermsReady ? "bg-positive" : "bg-warning",
                  )}
                />
                <span className="truncate">
                  {allPermsReady ? "录屏与本地引擎就绪" : "部分 macOS 权限待开启"}
                </span>
              </div>
              <div className="flex items-center justify-between font-mono text-[10.5px] text-muted-foreground tabular-nums">
                <span>snap Desktop</span>
                <span>{settingsSnap?.permissions.isPackaged ? "已打包" : "Dev"}</span>
              </div>
            </div>
          </aside>

          {/* Right Scrollable Settings Surface */}
          <main className="flex min-w-0 flex-1 flex-col bg-background">
            <header
              className="flex h-11 shrink-0 items-center justify-between gap-3 border-b bg-card px-5"
              style={{ WebkitAppRegion: "drag" } as CSSProperties}
            >
              <div className="flex min-w-0 items-baseline gap-2">
                <h1 className="shrink-0 text-[13.5px] font-semibold tracking-tight text-foreground">
                  {matchedNavTabs ? "搜索结果" : activeNavMeta.label}
                </h1>
                <span className="min-w-0 truncate text-[11.5px] text-muted-foreground">
                  {matchedNavTabs ? `匹配「${searchQuery.trim()}」` : activeNavMeta.subtitle}
                </span>
              </div>
            </header>

            <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-5 py-4.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              {matchedNavTabs ? (
                matchedNavTabs.length > 0 ? (
                  matchedNavTabs.map((tab) => (
                    <div key={tab.id} className="flex flex-col gap-3">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-semibold text-foreground">{tab.label}</span>
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => {
                            setSearchQuery("");
                            setActiveTab(tab.id);
                          }}
                        >
                          仅看此分页
                        </Button>
                      </div>
                      {renderTabContent(tab.id)}
                    </div>
                  ))
                ) : (
                  <div className="flex items-center justify-between rounded-xl border bg-card px-4 py-3.5 shadow-[var(--shadow-card)]">
                    <div className="flex flex-col gap-0.5">
                      <span className="text-xs font-medium text-foreground">
                        未找到匹配「{searchQuery.trim()}」的设置项
                      </span>
                      <span className="text-[11.5px] text-muted-foreground">
                        试试搜索：快捷键、OCR、脱敏、麦克风、配额或主题
                      </span>
                    </div>
                    <Button size="xs" variant="outline" onClick={() => setSearchQuery("")}>
                      清空搜索
                    </Button>
                  </div>
                )
              ) : (
                renderTabContent(activeTab)
              )}
            </div>
          </main>
        </div>
        <Toaster theme={resolved} position="bottom-right" closeButton />
      </TooltipProvider>
    </MotionProvider>
  );
}
