import {
  WORKSPACE_NAME,
  isVideoAsset,
  normalizeMediaKind,
  type FramePresetId,
  type SnapDocument,
  type VideoProjectDocument,
} from "@snap/core";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Kbd,
  MotionProvider,
  PermissionGuideModal,
  Separator,
  ThemeSwitcher,
  Toaster,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
  toast,
  useTheme,
} from "@snap/design";
import {
  CameraIcon,
  CommandIcon,
  CrosshairIcon,
  Loader2Icon,
  Maximize2Icon,
  PanelLeftCloseIcon,
  PanelLeftOpenIcon,
  RefreshCwIcon,
  ScanTextIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  SparklesIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import type {
  CaptureItemSummary,
  CapturePermissions,
  RecoverableRecordingInfo,
  StorageQuotaStats,
} from "../../shared/ipc";
import { formatByteSizeCompact } from "./lib/format-media";
import { CommandPalette, type StudioCommandAction } from "./studio/CommandPalette";
import { LibrarySidebar } from "./studio/LibrarySidebar";
import { StudioEditor, type StudioEditorHandle } from "./studio/StudioEditor";
import type { VideoStudioHandle, VideoStudioStateMeta } from "./studio/VideoStudioWorkspace";

type ActiveWorkspaceState =
  | {
      readonly kind: "image";
      readonly item: CaptureItemSummary;
      readonly document: SnapDocument;
    }
  | {
      readonly kind: "video";
      readonly item: CaptureItemSummary;
      readonly document: VideoProjectDocument;
    };

const WELCOME_SHORTCUTS: readonly { readonly label: string; readonly key: string }[] = [
  { label: "区域 / 智能窗口截屏", key: "⌃⇧A" },
  { label: "区域 / 窗口录屏", key: "⌃⇧V" },
  { label: "框选离线 OCR 识字", key: "⌃⇧O" },
  { label: "全屏直复剪贴板", key: "⌃⇧F" },
  { label: "显隐所有置顶贴图", key: "⌃⇧H" },
  { label: "全局命令面板", key: "⌘K" },
] as const;

export function App() {
  const { preference, resolved, setPreference } = useTheme("system");
  const [permissions, setPermissions] = useState<CapturePermissions | null>(null);
  const [items, setItems] = useState<readonly CaptureItemSummary[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [activeId, setActiveId] = useState<string | null>(null);
  const [activeWorkspace, setActiveWorkspace] = useState<ActiveWorkspaceState | null>(null);
  const [loadingDoc, setLoadingDoc] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [commandOpen, setCommandOpen] = useState(false);
  const [permissionGuideOpen, setPermissionGuideOpen] = useState(false);
  const [permissionListening, setPermissionListening] = useState(false);
  const [permissionGuidePinned, setPermissionGuidePinned] = useState(false);
  const [storageStats, setStorageStats] = useState<StorageQuotaStats | null>(null);
  const [pruningRecordings, setPruningRecordings] = useState(false);
  const [recoverableRecordings, setRecoverableRecordings] = useState<
    readonly RecoverableRecordingInfo[]
  >([]);
  const [recoveringId, setRecoveringId] = useState<string | null>(null);
  const [studioMeta, setStudioMeta] = useState<{
    readonly framePreset: FramePresetId;
    readonly hasPendingRedactions: boolean;
  }>({
    framePreset: "none",
    hasPendingRedactions: false,
  });
  const [videoMeta, setVideoMeta] = useState<VideoStudioStateMeta>({
    isMuted: false,
    exportPreset: "mp4-original",
    effectiveDurationMs: 0,
    gifDisabled: false,
    hasCutAnchor: false,
  });

  const studioRef = useRef<StudioEditorHandle | null>(null);
  const videoStudioRef = useRef<VideoStudioHandle | null>(null);
  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;
  const itemsRef = useRef(items);
  itemsRef.current = items;

  const isElectron = Boolean(window.desktop);
  const versions = window.desktop?.versions;

  const refreshStorageAndRecovery = useCallback(async () => {
    const desktop = window.desktop;
    if (!desktop) return;
    const [statsResult, recoverableResult] = await Promise.allSettled([
      desktop.studio.getStorageStats(),
      desktop.studio.listRecoverableRecordings(),
    ]);
    if (statsResult.status === "fulfilled") {
      setStorageStats(statsResult.value);
    }
    if (recoverableResult.status === "fulfilled") {
      setRecoverableRecordings(recoverableResult.value);
    }
  }, []);

  const refreshLibrary = useCallback(
    async (queryOverride?: string) => {
      if (!window.desktop) return;
      const query = queryOverride ?? searchQueryRef.current;
      const [perm, recent] = await Promise.all([
        window.desktop.capture.getPermissions(),
        window.desktop.studio.listRecent(query.trim() || undefined),
      ]);
      setPermissions(perm);
      setItems(recent);
      setActiveId((prev) => {
        if (prev && recent.some((entry) => entry.id === prev)) {
          return prev;
        }
        return recent[0]?.id ?? null;
      });
      void refreshStorageAndRecovery();
    },
    [refreshStorageAndRecovery],
  );

  // Refresh library on search change
  useEffect(() => {
    void refreshLibrary(searchQuery);
  }, [refreshLibrary, searchQuery]);

  // Subscribe to main-process studio events
  useEffect(() => {
    const desktop = window.desktop;
    if (!desktop) return;

    const unsubCreated = desktop.studio.onCaptureCreated((item) => {
      setItems((prev) => [item, ...prev.filter((existing) => existing.id !== item.id)]);
      setActiveId(item.id);
      void refreshStorageAndRecovery();
    });

    const unsubHistory = desktop.studio.onHistoryChanged(() => {
      void refreshLibrary();
    });

    const unsubOpen = desktop.studio.onOpenItem((itemId) => {
      setActiveId(itemId);
      void refreshLibrary();
    });

    const unsubPermission = desktop.capture.onPermissionRequired((perm) => {
      setPermissions(perm);
      void desktop.guide.open("intro");
    });

    return () => {
      unsubCreated();
      unsubHistory();
      unsubOpen();
      unsubPermission();
    };
  }, [refreshLibrary, refreshStorageAndRecovery]);

  // Load full SnapDocument (image) or VideoProjectDocument (video/gif) whenever activeId changes
  useEffect(() => {
    const desktop = window.desktop;
    if (!desktop || !activeId) {
      setActiveWorkspace(null);
      setLoadingDoc(false);
      return;
    }

    let cancelled = false;
    setLoadingDoc(true);
    const knownSummary = itemsRef.current.find((entry) => entry.id === activeId);
    const preferVideo = knownSummary ? isVideoAsset(knownSummary) : false;

    void (async () => {
      try {
        if (preferVideo) {
          const videoRes = await desktop.studio.getVideoDocument(activeId);
          if (cancelled) return;
          if (videoRes) {
            setActiveWorkspace({
              kind: "video",
              item: videoRes.item,
              document: videoRes.document,
            });
            return;
          }
        }

        const imageRes = await desktop.studio.getDocument(activeId);
        if (cancelled) return;
        if (imageRes && !isVideoAsset(imageRes.item)) {
          setActiveWorkspace({
            kind: "image",
            item: imageRes.item,
            document: imageRes.document,
          });
          return;
        }

        if (!preferVideo) {
          const videoRes = await desktop.studio.getVideoDocument(activeId);
          if (cancelled) return;
          if (videoRes) {
            setActiveWorkspace({
              kind: "video",
              item: videoRes.item,
              document: videoRes.document,
            });
            return;
          }
        }

        if (!cancelled) {
          setActiveWorkspace(null);
        }
      } finally {
        if (!cancelled) {
          setLoadingDoc(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [activeId]);

  // Global ⌘K shortcut when no StudioEditor is currently mounted
  useEffect(() => {
    if (activeWorkspace) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setCommandOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeWorkspace]);

  const handleStartCapture = useCallback(
    async (mode: "area" | "fullscreen" | "ocr") => {
      if (!window.desktop) {
        toast.error("请在 Electron 桌面端中触发屏幕捕获");
        return;
      }
      setCapturing(true);
      try {
        const result =
          mode === "ocr"
            ? await window.desktop.capture.start("area", "ocr")
            : await window.desktop.capture.start(mode, "default");
        if (result.needsPermission) {
          void window.desktop.guide.open("intro");
        } else if (!result.ok && result.error) {
          toast.error(result.error);
        } else if (mode === "fullscreen") {
          toast.success("已捕获当前显示器并写入剪贴板");
        }
        await refreshLibrary();
      } finally {
        setCapturing(false);
      }
    },
    [refreshLibrary],
  );

  const handleStartRecording = useCallback(async (format: "mp4" | "gif" = "mp4") => {
    if (!window.desktop) {
      toast.error("请在 Electron 桌面端中启动录屏");
      return;
    }
    setCapturing(true);
    try {
      const result = await window.desktop.recording.startSelection({ format });
      if (result.needsPermission) {
        void window.desktop.guide.open("intro");
      } else if (!result.ok && result.error) {
        toast.error(result.error);
      }
    } finally {
      setCapturing(false);
    }
  }, []);

  const handleToggleStar = useCallback(async (itemId: string) => {
    if (!window.desktop) return;
    const target = itemsRef.current.find((entry) => entry.id === itemId);
    const res = await window.desktop.studio.toggleStar(itemId);
    if (res.ok && res.starred !== undefined) {
      setItems((prev) =>
        prev.map((entry) =>
          entry.id === itemId ? { ...entry, starred: res.starred ?? entry.starred } : entry,
        ),
      );
      const retentionCopy =
        target && isVideoAsset(target)
          ? "已收藏（永久保留，不受 7 天 / 2 GB 清理）"
          : "已收藏（永久保留，不受 30 天清理）";
      toast.success(res.starred ? retentionCopy : "已取消收藏");
    }
  }, []);

  const handleDeleteItem = useCallback(
    async (itemId: string) => {
      if (!window.desktop) return;
      const res = await window.desktop.studio.deleteItem(itemId);
      if (res.ok) {
        setItems((prev) => {
          const next = prev.filter((entry) => entry.id !== itemId);
          setActiveId((curr) => (curr === itemId ? (next[0]?.id ?? null) : curr));
          return next;
        });
        void refreshStorageAndRecovery();
        toast.success("已从本地历史库删除");
      }
    },
    [refreshStorageAndRecovery],
  );

  const handlePruneRecordings = useCallback(async () => {
    if (!window.desktop || pruningRecordings) return;
    setPruningRecordings(true);
    try {
      const res = await window.desktop.studio.pruneRecordings();
      if (res.ok) {
        if (res.removedCount > 0) {
          toast.success(
            `已清理 ${res.removedCount} 条过期录屏，释放 ${formatByteSizeCompact(res.freedBytes)}`,
          );
        } else {
          toast("当前无可清理的过期非星标录屏");
        }
        await refreshLibrary();
      } else {
        toast.error("清理录屏失败");
      }
    } finally {
      setPruningRecordings(false);
    }
  }, [pruningRecordings, refreshLibrary]);

  const handleRecoverRecording = useCallback(
    async (recoverableId: string) => {
      if (!window.desktop || recoveringId) return;
      setRecoveringId(recoverableId);
      try {
        const res = await window.desktop.studio.recoverRecording(recoverableId);
        const recoveredItem = res.item;
        if (res.ok && recoveredItem) {
          setItems((prev) => [
            recoveredItem,
            ...prev.filter((entry) => entry.id !== recoveredItem.id),
          ]);
          setActiveId(recoveredItem.id);
          toast.success("已恢复异常中断录屏并入库");
        } else {
          toast.error(res.error ?? "恢复录屏失败，文件尾可能已损坏");
        }
        await refreshStorageAndRecovery();
      } finally {
        setRecoveringId(null);
      }
    },
    [recoveringId, refreshStorageAndRecovery],
  );

  const handleDiscardRecoverable = useCallback(
    async (recoverableId: string) => {
      if (!window.desktop || recoveringId) return;
      setRecoveringId(recoverableId);
      try {
        const res = await window.desktop.studio.discardRecoverableRecording(recoverableId);
        if (res.ok) {
          toast("已丢弃中断录屏缓存");
        }
        await refreshStorageAndRecovery();
      } finally {
        setRecoveringId(null);
      }
    },
    [recoveringId, refreshStorageAndRecovery],
  );

  const handleDocumentSaved = useCallback((updatedItem: CaptureItemSummary) => {
    setItems((prev) => prev.map((entry) => (entry.id === updatedItem.id ? updatedItem : entry)));
    setActiveWorkspace((prev) =>
      prev && prev.item.id === updatedItem.id ? { ...prev, item: updatedItem } : prev,
    );
  }, []);

  const handleOpenExtractedItem = useCallback(
    (extractedItem: CaptureItemSummary) => {
      setItems((prev) => [
        extractedItem,
        ...prev.filter((existing) => existing.id !== extractedItem.id),
      ]);
      setActiveId(extractedItem.id);
      void refreshStorageAndRecovery();
    },
    [refreshStorageAndRecovery],
  );

  const handleOpenPermissionGuide = useCallback(() => {
    if (window.desktop) {
      void window.desktop.guide.open("intro");
      return;
    }
    setPermissionGuideOpen(true);
  }, []);

  const handleExecuteCommand = useCallback(
    (action: StudioCommandAction) => {
      const studio = studioRef.current;
      const videoStudio = videoStudioRef.current;
      switch (action.type) {
        case "capture":
          void handleStartCapture(action.mode);
          break;
        case "record":
          void handleStartRecording(action.format);
          break;
        case "auto-redact":
          void studio?.runAutoRedact();
          break;
        case "burn-in":
          void studio?.burnInRedactions();
          break;
        case "ocr":
          void studio?.runOcr(action.mode);
          break;
        case "frame":
          studio?.setFramePreset(action.preset);
          break;
        case "copy":
          void studio?.copyImage("standard");
          break;
        case "copy-ai":
          void studio?.copyImage("ai-1568");
          break;
        case "copy-markdown":
          void studio?.copyMarkdownPath();
          break;
        case "pin":
          void studio?.pinCurrent();
          break;
        case "save":
          void studio?.savePng();
          break;
        case "video-toggle-play":
          videoStudio?.togglePlay();
          break;
        case "video-trim-start":
          videoStudio?.setTrimStartAtPlayhead();
          break;
        case "video-trim-end":
          videoStudio?.setTrimEndAtPlayhead();
          break;
        case "video-toggle-cut":
          videoStudio?.toggleCutAnchor();
          break;
        case "video-toggle-mute":
          videoStudio?.toggleMute();
          break;
        case "video-extract-frame":
          void videoStudio?.extractFrame(action.action);
          break;
        case "video-export":
          void videoStudio?.exportWithPreset(action.preset, action.mode);
          break;
        case "video-copy-path":
          void videoStudio?.copyVideoPath();
          break;
        case "video-quick-look":
          void videoStudio?.openQuickLook();
          break;
        case "prune-recordings":
          void handlePruneRecordings();
          break;
        case "toggle-pins":
          void window.desktop?.pin.toggleAll();
          break;
        case "open-permission-guide":
          handleOpenPermissionGuide();
          break;
        case "toggle-theme":
          setPreference(resolved === "dark" ? "light" : "dark");
          break;
      }
    },
    [
      handleOpenPermissionGuide,
      handlePruneRecordings,
      handleStartCapture,
      handleStartRecording,
      resolved,
      setPreference,
    ],
  );

  const needsScreenPermission =
    permissions && permissions.platform === "darwin" && permissions.screen !== "granted";
  const showSidebar =
    sidebarOpen &&
    (items.length > 0 || searchQuery.trim().length > 0 || recoverableRecordings.length > 0);

  const handlePermissionGuideOpenChange = useCallback((open: boolean) => {
    setPermissionGuideOpen(open);
    if (!open) {
      setPermissionListening(false);
      setPermissionGuidePinned(false);
      void window.desktop?.capture.setGuidePinned(false);
    }
  }, []);

  const handleRefreshPermissions = useCallback(async () => {
    if (!window.desktop) return;
    const latest = await window.desktop.capture.getPermissions();
    setPermissions(latest);
    if (latest.screen === "granted") {
      setPermissionListening(false);
      setPermissionGuidePinned(false);
      void window.desktop.capture.setGuidePinned(false);
      toast.success("已检测到 macOS「屏幕录制」权限生效");
    }
  }, []);

  const handleOpenPermissionSettings = useCallback(async () => {
    if (!window.desktop) {
      setPermissionListening(true);
      toast("浏览器预览模式：请在 Electron 桌面端打开 macOS 系统设置");
      return;
    }
    setPermissionListening(true);
    setPermissionGuidePinned(true);
    void window.desktop.capture.setGuidePinned(true);
    const updated = await window.desktop.capture.requestAndOpenPermissionSettings();
    setPermissions(updated);
    if (updated.screen === "granted") {
      setPermissionListening(false);
      setPermissionGuidePinned(false);
      void window.desktop.capture.setGuidePinned(false);
    }
  }, []);

  const handleToggleGuidePinned = useCallback(async () => {
    const next = !permissionGuidePinned;
    setPermissionGuidePinned(next);
    await window.desktop?.capture.setGuidePinned(next);
  }, [permissionGuidePinned]);

  const handleStartAppDrag = useCallback(() => {
    if (!window.desktop) {
      toast("请在 Electron 桌面端拖拽应用图标至 macOS 系统设置列表");
      return;
    }
    // Call startAppDrag synchronously first so macOS NSDraggingSession begins on the dragstart tick
    window.desktop.capture.startAppDrag();
    setPermissionListening(true);
  }, []);

  const handleRevealAppInFinder = useCallback(async () => {
    if (!window.desktop) {
      toast("浏览器预览模式：请在 Electron 桌面端定位应用包");
      return;
    }
    await window.desktop.capture.revealAppInFinder();
  }, []);

  const handleCopyAppPath = useCallback(async () => {
    const targetPath = permissions?.appBundlePath;
    if (!targetPath) {
      toast.error("未检测到 macOS .app 应用包路径");
      return;
    }
    if (window.desktop) {
      await window.desktop.clipboard.writeText(targetPath);
    } else if (navigator.clipboard) {
      await navigator.clipboard.writeText(targetPath);
    }
    toast.success("已复制 .app 路径（在系统设置点 + 后按 ⌘⇧G 粘贴即可）");
  }, [permissions?.appBundlePath]);

  // Live 800ms permission polling + focus re-check while the onboarding modal is open and awaiting grant
  useEffect(() => {
    if (!permissionGuideOpen || !needsScreenPermission || !window.desktop) return;

    const checkOnce = () => {
      void window.desktop?.capture.getPermissions().then((latest) => {
        setPermissions(latest);
        if (latest.screen === "granted") {
          setPermissionListening(false);
          setPermissionGuidePinned(false);
          void window.desktop?.capture.setGuidePinned(false);
          toast.success("已检测到 macOS「屏幕录制」权限生效");
        }
      });
    };

    const intervalId = window.setInterval(checkOnce, 800);
    window.addEventListener("focus", checkOnce);
    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener("focus", checkOnce);
    };
  }, [needsScreenPermission, permissionGuideOpen]);

  return (
    <MotionProvider>
      <TooltipProvider>
        <div className="flex h-screen flex-col overflow-hidden bg-background text-foreground">
          {/* 48px Vercel Pure Black / Solid 1px Hairline Top Shell Bar */}
          <header
            className="flex h-12 shrink-0 items-center justify-between gap-2 border-b bg-card px-3 pl-20"
            style={{ WebkitAppRegion: "drag" } as CSSProperties}
          >
            <div
              className="flex min-w-0 items-center gap-2"
              style={{ WebkitAppRegion: "no-drag" } as CSSProperties}
            >
              {items.length > 0 || searchQuery.trim().length > 0 ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        className="shrink-0"
                        aria-label={sidebarOpen ? "收起历史库" : "展开历史库"}
                        onClick={() => setSidebarOpen((open) => !open)}
                      >
                        {sidebarOpen ? (
                          <PanelLeftCloseIcon className="size-4" />
                        ) : (
                          <PanelLeftOpenIcon className="size-4" />
                        )}
                      </Button>
                    }
                  />
                  <TooltipContent>{sidebarOpen ? "收起历史库" : "展开历史库"}</TooltipContent>
                </Tooltip>
              ) : null}

              <CameraIcon className="size-4 shrink-0 text-foreground" />
              <span className="truncate text-sm font-semibold tracking-tight">
                {WORKSPACE_NAME}
              </span>

              {permissions ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        onClick={handleOpenPermissionGuide}
                        className="shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        aria-label="打开 macOS 权限引导"
                      >
                        <Badge
                          variant={needsScreenPermission ? "warning" : "positive"}
                          className="cursor-pointer whitespace-nowrap transition-opacity hover:opacity-85"
                        >
                          {needsScreenPermission ? (
                            <ShieldAlertIcon data-icon="inline-start" className="size-3" />
                          ) : (
                            <ShieldCheckIcon data-icon="inline-start" className="size-3" />
                          )}
                          <span className="hidden min-[860px]:inline">
                            {needsScreenPermission ? "需录屏权限" : "权限就绪"}
                          </span>
                        </Badge>
                      </button>
                    }
                  />
                  <TooltipContent>
                    {needsScreenPermission
                      ? "点击打开 macOS 权限引导"
                      : "查看 macOS 权限状态与引导"}
                  </TooltipContent>
                </Tooltip>
              ) : null}

              {permissions?.nativeOcrAvailable ? (
                <Badge
                  variant="secondary"
                  className="hidden shrink-0 whitespace-nowrap font-mono text-[11px] min-[980px]:inline-flex"
                >
                  <SparklesIcon data-icon="inline-start" className="size-3" />
                  Vision OCR
                </Badge>
              ) : null}
            </div>

            <div
              className="flex shrink-0 items-center gap-1.5 whitespace-nowrap"
              style={{ WebkitAppRegion: "no-drag" } as CSSProperties}
            >
              <Button
                size="sm"
                disabled={capturing}
                onClick={() => void handleStartCapture("area")}
              >
                <CrosshairIcon data-icon="inline-start" className="size-3.5" />
                <span className="hidden min-[900px]:inline">区域捕获</span>
                <span className="min-[900px]:hidden">捕获</span>
                <Kbd className="border-primary-foreground/25 bg-primary-foreground/15 text-current">
                  ⌃⇧A
                </Kbd>
              </Button>

              <Button
                size="sm"
                variant="outline"
                disabled={capturing}
                onClick={() => void handleStartRecording("mp4")}
              >
                <span
                  className="size-1.5 shrink-0 rounded-full bg-destructive"
                  aria-hidden="true"
                />
                <span>录屏</span>
                <Kbd className="hidden min-[980px]:inline-flex">⌃⇧V</Kbd>
              </Button>

              <Button
                size="sm"
                variant="outline"
                disabled={capturing}
                onClick={() => void handleStartCapture("ocr")}
              >
                <ScanTextIcon data-icon="inline-start" className="size-3.5" />
                <span>OCR</span>
                <Kbd className="hidden min-[1040px]:inline-flex">⌃⇧O</Kbd>
              </Button>

              <Button
                size="sm"
                variant="outline"
                disabled={capturing}
                className="hidden min-[960px]:inline-flex"
                onClick={() => void handleStartCapture("fullscreen")}
              >
                <Maximize2Icon data-icon="inline-start" className="size-3.5" />
                <span>全屏</span>
                <Kbd className="hidden min-[1100px]:inline-flex">⌃⇧F</Kbd>
              </Button>

              <Button
                size="sm"
                variant="outline"
                onClick={() => setCommandOpen(true)}
                aria-label="打开命令面板"
              >
                <CommandIcon data-icon="inline-start" className="size-3.5" />
                <Kbd>⌘K</Kbd>
              </Button>

              <Separator orientation="vertical" className="mx-0.5 h-5" />
              <ThemeSwitcher value={preference} onValueChange={setPreference} showLabels={false} />
            </div>
          </header>

          {/* macOS Screen Recording Permission Guard Banner */}
          {needsScreenPermission ? (
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b bg-card px-4 py-2.5 text-xs">
              <div className="flex min-w-0 items-center gap-2">
                <ShieldAlertIcon className="size-4 shrink-0 text-warning" />
                <span className="min-w-0 text-muted-foreground">
                  尚未授予
                  macOS「屏幕录制」权限，捕获可能仅返回桌面壁纸。开启后点击重启即可自动续捕。
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-2 whitespace-nowrap">
                <Button size="xs" variant="outline" onClick={handleOpenPermissionGuide}>
                  打开权限引导
                </Button>
                <Button
                  size="xs"
                  onClick={() => void window.desktop?.capture.relaunchForPermission()}
                >
                  <RefreshCwIcon data-icon="inline-start" className="size-3" />
                  授权后重启
                </Button>
              </div>
            </div>
          ) : null}

          {/* Main Workspace Body */}
          <div className="flex min-h-0 flex-1 overflow-hidden">
            {showSidebar ? (
              <LibrarySidebar
                items={items}
                activeId={activeId}
                searchQuery={searchQuery}
                storageStats={storageStats}
                pruningRecordings={pruningRecordings}
                recoverableRecordings={recoverableRecordings}
                recoveringId={recoveringId}
                onSearchChange={setSearchQuery}
                onSelectItem={setActiveId}
                onToggleStar={(id) => void handleToggleStar(id)}
                onDeleteItem={(id) => void handleDeleteItem(id)}
                onPruneRecordings={() => void handlePruneRecordings()}
                onRecoverRecording={(id) => void handleRecoverRecording(id)}
                onDiscardRecoverable={(id) => void handleDiscardRecoverable(id)}
              />
            ) : null}

            <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              {activeWorkspace ? (
                <StudioEditor
                  key={activeWorkspace.item.id}
                  item={activeWorkspace.item}
                  initialDocument={
                    activeWorkspace.kind === "image" ? activeWorkspace.document : undefined
                  }
                  initialVideoDocument={
                    activeWorkspace.kind === "video" ? activeWorkspace.document : undefined
                  }
                  onDocumentSaved={handleDocumentSaved}
                  onOpenExtractedItem={handleOpenExtractedItem}
                  onOpenCommandPalette={() => setCommandOpen(true)}
                  onTriggerCapture={(mode) => void handleStartCapture(mode)}
                  externalCommandRef={studioRef}
                  externalVideoCommandRef={videoStudioRef}
                  onStateMetaChange={setStudioMeta}
                  onVideoStateMetaChange={setVideoMeta}
                />
              ) : loadingDoc ? (
                <main
                  className="flex min-w-0 flex-1 flex-col items-center justify-center gap-2 overflow-hidden p-6 text-xs text-muted-foreground"
                  style={{
                    backgroundImage: "radial-gradient(var(--dot-grid) 1px, transparent 1px)",
                    backgroundSize: "16px 16px",
                  }}
                >
                  <Loader2Icon className="size-4 animate-spin" />
                  <span>正在载入素材工程...</span>
                </main>
              ) : (
                <>
                  <main
                    className="flex min-w-0 flex-1 flex-col items-center overflow-y-auto px-6 py-4"
                    style={{
                      backgroundImage: "radial-gradient(var(--dot-grid) 1px, transparent 1px)",
                      backgroundSize: "16px 16px",
                    }}
                  >
                    <Card className="my-auto w-full max-w-lg shrink-0 bg-card shadow-[var(--shadow-overlay)]">
                      <CardHeader className="pb-3">
                        <CardTitle className="text-base">
                          snap · Precision Capture & Annotation Studio
                        </CardTitle>
                        <CardDescription>
                          零感知冻屏捕获、智能窗口吸附、非破坏性矢量标注、离线 Vision
                          OCR、自动密钥脱敏与悬浮贴图。
                        </CardDescription>
                      </CardHeader>
                      <CardContent className="flex flex-col gap-3">
                        <Empty className="border bg-background py-3.5">
                          <EmptyHeader>
                            <EmptyMedia variant="icon">
                              <CrosshairIcon className="size-4" />
                            </EmptyMedia>
                            <EmptyTitle className="text-sm">尚无捕获画面</EmptyTitle>
                            <EmptyDescription>
                              {isElectron
                                ? "按 ⌃⇧A 冻屏截屏（Tab 切窗口 · R 标尺 · C 取色 · P 贴图 · O OCR），或按 ⌃⇧V 启动区域/窗口录屏。"
                                : "当前处于浏览器预览模式，请通过 bun run desktop:dev 启动 Electron 桌面端。"}
                            </EmptyDescription>
                          </EmptyHeader>
                        </Empty>

                        <div className="grid grid-cols-2 gap-2 text-xs">
                          {WELCOME_SHORTCUTS.map((row) => (
                            <div
                              key={row.label}
                              className="flex min-w-0 items-center justify-between gap-2 rounded-lg border bg-background px-2.5 py-1.5"
                            >
                              <span className="min-w-0 truncate text-muted-foreground">
                                {row.label}
                              </span>
                              <Kbd className="shrink-0">{row.key}</Kbd>
                            </div>
                          ))}
                        </div>
                      </CardContent>
                    </Card>
                  </main>

                  {/* 36px Bottom Status Rail (Welcome State) */}
                  <footer className="flex h-9 shrink-0 items-center justify-between gap-3 border-t bg-card px-3">
                    <div className="flex min-w-0 items-center gap-2 font-mono text-[11px] text-muted-foreground tabular-nums">
                      <span className="min-w-0 truncate">
                        {versions
                          ? `Electron ${versions.electron} · Chromium ${versions.chrome}`
                          : "Browser preview mode"}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2 font-mono text-[11px] text-muted-foreground tabular-nums whitespace-nowrap">
                      <span>2-2-1 Vercel Geist</span>
                      <Separator orientation="vertical" className="h-3.5" />
                      <span>{resolved === "dark" ? "Pure Black" : "Light"}</span>
                    </div>
                  </footer>
                </>
              )}
            </div>
          </div>

          <CommandPalette
            open={commandOpen}
            onOpenChange={setCommandOpen}
            hasActiveItem={Boolean(activeWorkspace)}
            activeMediaKind={
              activeWorkspace ? normalizeMediaKind(activeWorkspace.item.mediaKind) : null
            }
            hasRedactions={studioMeta.hasPendingRedactions}
            currentFramePreset={studioMeta.framePreset}
            isVideoMuted={videoMeta.isMuted}
            videoGifDisabled={videoMeta.gifDisabled}
            hasCutAnchor={videoMeta.hasCutAnchor}
            resolvedTheme={resolved}
            onExecute={handleExecuteCommand}
          />

          <PermissionGuideModal
            open={permissionGuideOpen}
            onOpenChange={handlePermissionGuideOpenChange}
            status={permissions?.screen ?? "not-determined"}
            appName={permissions?.appName ?? "snap"}
            appBundlePath={permissions?.appBundlePath ?? null}
            isPackaged={permissions?.isPackaged ?? true}
            listening={permissionListening}
            pinned={permissionGuidePinned}
            onOpenSettings={handleOpenPermissionSettings}
            onRelaunch={() => void window.desktop?.capture.relaunchForPermission()}
            onRefresh={handleRefreshPermissions}
            onTogglePinned={isElectron ? handleToggleGuidePinned : undefined}
            onStartAppDrag={isElectron ? handleStartAppDrag : undefined}
            onRevealAppInFinder={handleRevealAppInFinder}
            onCopyAppPath={handleCopyAppPath}
            onStartCapture={() => void handleStartCapture("area")}
          />
        </div>
        <Toaster position="bottom-right" />
      </TooltipProvider>
    </MotionProvider>
  );
}
