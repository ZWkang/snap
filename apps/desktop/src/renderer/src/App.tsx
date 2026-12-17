import {
  DEFAULT_APP_PREFERENCES,
  WORKSPACE_NAME,
  isVideoAsset,
  normalizeMediaKind,
  type AppPreferences,
  type FramePresetId,
  type SettingsTabId,
  type SnapDocument,
  type VideoExportPreset,
  type VideoProjectDocument,
  type VideoTelemetryData,
} from "@snap/core";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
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
  ArrowLeftIcon,
  CameraIcon,
  ChevronDownIcon,
  ChevronsDownIcon,
  ClipboardPasteIcon,
  ClockIcon,
  CrosshairIcon,
  ImagePlusIcon,
  Loader2Icon,
  Maximize2Icon,
  PanelLeftCloseIcon,
  PanelLeftOpenIcon,
  PinIcon,
  PlusIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  ScanTextIcon,
  SettingsIcon,
  ShieldAlertIcon,
  VideoIcon,
  Volume2Icon,
  VolumeXIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import type {
  CaptureDelaySeconds,
  CaptureDelayStateSnapshot,
  CaptureItemSummary,
  CapturePermissions,
  LastStillSelection,
  RecoverableRecordingInfo,
  StorageQuotaStats,
  StudioWindowMode,
} from "../../shared/ipc";
import { formatByteSizeCompact } from "./lib/format-media";
import { IS_MAC, formatKey } from "./lib/platform";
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
      readonly telemetry?: VideoTelemetryData;
      readonly verifiedExportPath?: string;
      readonly verifiedExportPreset?: VideoExportPreset;
      readonly verifiedExportStale?: boolean;
    };

const DEFAULT_STUDIO_META: {
  readonly framePreset: FramePresetId;
  readonly hasPendingRedactions: boolean;
} = {
  framePreset: "none",
  hasPendingRedactions: false,
};

const DEFAULT_VIDEO_META: VideoStudioStateMeta = {
  isMuted: false,
  hasAudio: false,
  exportPreset: "mp4-original",
  effectiveDurationMs: 0,
  gifDisabled: false,
  hasCutAnchor: false,
};

function hasOpenMenuOrDialog(): boolean {
  if (typeof document === "undefined") return false;
  const nodes = document.querySelectorAll(
    '[role="menu"], [role="dialog"], [data-slot="popover-content"]',
  );
  for (const node of nodes) {
    if (node instanceof HTMLElement && !node.hidden && !node.hasAttribute("data-closed")) {
      return true;
    }
  }
  return false;
}

export function App() {
  const { preference, resolved, setPreference } = useTheme("system");
  const [permissions, setPermissions] = useState<CapturePermissions | null>(null);
  const [appPreferences, setAppPreferences] = useState<AppPreferences>(DEFAULT_APP_PREFERENCES);
  const [items, setItems] = useState<readonly CaptureItemSummary[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [activeId, setActiveId] = useState<string | null>(null);
  const [activeWorkspace, setActiveWorkspace] = useState<ActiveWorkspaceState | null>(null);
  const [loadingDoc, setLoadingDoc] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [lastStillSelection, setLastStillSelection] = useState<LastStillSelection | null>(null);
  const [delayState, setDelayState] = useState<CaptureDelayStateSnapshot | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [windowMode, setWindowMode] = useState<StudioWindowMode>("standard");
  const [commandOpen, setCommandOpen] = useState(false);
  const [headerUndoSlot, setHeaderUndoSlot] = useState<HTMLDivElement | null>(null);
  const [headerCenterSlot, setHeaderCenterSlot] = useState<HTMLDivElement | null>(null);
  const [headerRightSlot, setHeaderRightSlot] = useState<HTMLDivElement | null>(null);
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
  }>(DEFAULT_STUDIO_META);
  const [videoMeta, setVideoMeta] = useState<VideoStudioStateMeta>(DEFAULT_VIDEO_META);
  const [extractedFrameOrigin, setExtractedFrameOrigin] = useState<{
    readonly imageItemId: string;
    readonly videoItemId: string;
  } | null>(null);

  const studioRef = useRef<StudioEditorHandle | null>(null);
  const videoStudioRef = useRef<VideoStudioHandle | null>(null);
  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;
  const refreshSeqRef = useRef(0);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const activeWorkspaceRef = useRef(activeWorkspace);
  activeWorkspaceRef.current = activeWorkspace;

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
      const trimmedQuery = query.trim();
      const seq = ++refreshSeqRef.current;
      const [perm, recent] = await Promise.all([
        window.desktop.capture.getPermissions(),
        window.desktop.studio.listRecent(trimmedQuery || undefined),
      ]);
      if (seq !== refreshSeqRef.current) return;
      setPermissions(perm);
      setItems(recent);
      setActiveId((prev) => {
        if (prev && recent.some((entry) => entry.id === prev)) {
          return prev;
        }
        // Keep the active item open while a search query filters the sidebar list
        if (prev && trimmedQuery.length > 0) {
          return prev;
        }
        return recent[0]?.id ?? null;
      });
      void refreshStorageAndRecovery();
    },
    [refreshStorageAndRecovery],
  );

  // Refresh library on search change (immediate when cleared/initial, debounced while typing)
  useEffect(() => {
    if (searchQuery.trim().length === 0) {
      void refreshLibrary(searchQuery);
      return;
    }
    const timer = window.setTimeout(() => {
      void refreshLibrary(searchQuery);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [refreshLibrary, searchQuery]);

  // Subscribe to main-process studio events and pull initial window state to eliminate creation IPC races
  useEffect(() => {
    const desktop = window.desktop;
    if (!desktop) return;

    let cancelled = false;
    let receivedLiveMode = false;
    let receivedLiveOpen = false;
    let receivedLiveDelay = false;
    let receivedLiveSelection = false;

    const unsubCreated = desktop.studio.onCaptureCreated((item) => {
      receivedLiveOpen = true;
      if (searchQueryRef.current.length > 0) {
        searchQueryRef.current = "";
        setSearchQuery("");
      }
      setItems((prev) => [item, ...prev.filter((existing) => existing.id !== item.id)]);
      setActiveId(item.id);
      void refreshStorageAndRecovery();
      void desktop.capture
        .getLastSelection()
        .then((sel) => {
          if (!cancelled) {
            setLastStillSelection(sel);
          }
        })
        .catch(() => undefined);
    });

    const unsubHistory = desktop.studio.onHistoryChanged(() => {
      void refreshLibrary();
    });

    const unsubOpen = desktop.studio.onOpenItem((payload) => {
      receivedLiveOpen = true;
      if (searchQueryRef.current.length > 0) {
        searchQueryRef.current = "";
        setSearchQuery("");
      }
      if (typeof payload === "string") {
        setActiveId(payload);
      } else {
        setActiveId(payload.itemId);
        if (payload.mode) {
          receivedLiveMode = true;
          setWindowMode(payload.mode);
        }
        if (payload.collapseSidebar) {
          setSidebarOpen(false);
        }
      }
      void refreshLibrary("");
    });

    const unsubWindowMode = desktop.studio.onWindowModeChanged((mode) => {
      receivedLiveMode = true;
      setWindowMode(mode);
      if (mode === "review") {
        setSidebarOpen(false);
      }
    });

    const unsubPermission = desktop.capture.onPermissionRequired((perm) => {
      setPermissions(perm);
      void desktop.guide.open("intro");
    });

    const unsubDelay = desktop.capture.onDelayStateChanged((next) => {
      receivedLiveDelay = true;
      setDelayState(next);
    });

    const unsubLastSelection = desktop.capture.onLastSelectionChanged((sel) => {
      receivedLiveSelection = true;
      setLastStillSelection(sel);
    });

    const unsubSettings = desktop.settings.onChanged((snapshot) => {
      setAppPreferences(snapshot.preferences);
      setPreference(snapshot.preferences.theme);
    });

    void desktop.capture
      .getDelayState()
      .then((state) => {
        if (!cancelled && !receivedLiveDelay && state) {
          setDelayState(state);
        }
      })
      .catch(() => {
        // Ignore if delay state query is unavailable in browser preview
      });

    void desktop.capture
      .getLastSelection()
      .then((sel) => {
        if (!cancelled && !receivedLiveSelection) {
          setLastStillSelection(sel);
        }
      })
      .catch(() => {
        // Ignore if last selection query is unavailable in browser preview
      });

    void desktop.settings
      .getState()
      .then((snapshot) => {
        if (cancelled || !snapshot) return;
        setAppPreferences(snapshot.preferences);
        setPreference(snapshot.preferences.theme);
      })
      .catch(() => {
        // Ignore if settings pull is unavailable in browser preview
      });

    void desktop.studio
      .getWindowState()
      .then((state) => {
        if (cancelled || !state) return;
        if (!receivedLiveMode) {
          setWindowMode(state.mode);
          if (state.mode === "review") {
            setSidebarOpen(false);
          }
        }
        if (!receivedLiveOpen && state.pendingOpenItem) {
          setActiveId(state.pendingOpenItem.itemId);
          if (state.pendingOpenItem.mode && !receivedLiveMode) {
            setWindowMode(state.pendingOpenItem.mode);
          }
          if (state.pendingOpenItem.collapseSidebar) {
            setSidebarOpen(false);
          }
          void refreshLibrary();
        }
      })
      .catch(() => {
        // Ignore if window state pull is unavailable in browser preview
      });

    return () => {
      cancelled = true;
      unsubCreated();
      unsubHistory();
      unsubOpen();
      unsubWindowMode();
      unsubPermission();
      unsubDelay();
      unsubLastSelection();
      unsubSettings();
    };
  }, [refreshLibrary, refreshStorageAndRecovery, setPreference]);

  // Reset cross-asset metadata cleanly when switching away from video or image workspace
  useEffect(() => {
    if (activeWorkspace?.kind !== "video") {
      setVideoMeta(DEFAULT_VIDEO_META);
    }
    if (activeWorkspace?.kind !== "image") {
      setStudioMeta(DEFAULT_STUDIO_META);
    }
  }, [activeWorkspace?.kind]);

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
              ...(videoRes.telemetry ? { telemetry: videoRes.telemetry } : {}),
              ...(videoRes.verifiedExportPath
                ? { verifiedExportPath: videoRes.verifiedExportPath }
                : {}),
              ...(videoRes.verifiedExportPreset
                ? { verifiedExportPreset: videoRes.verifiedExportPreset }
                : {}),
              ...(videoRes.verifiedExportStale
                ? { verifiedExportStale: videoRes.verifiedExportStale }
                : {}),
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
              ...(videoRes.telemetry ? { telemetry: videoRes.telemetry } : {}),
              ...(videoRes.verifiedExportPath
                ? { verifiedExportPath: videoRes.verifiedExportPath }
                : {}),
              ...(videoRes.verifiedExportPreset
                ? { verifiedExportPreset: videoRes.verifiedExportPreset }
                : {}),
              ...(videoRes.verifiedExportStale
                ? { verifiedExportStale: videoRes.verifiedExportStale }
                : {}),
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

  // Esc quickly dismisses floating review mode back to the underlying desktop/browser
  useEffect(() => {
    if (windowMode !== "review") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (commandOpen || permissionGuideOpen || videoMeta.hasCutAnchor) return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
      ) {
        return;
      }
      if (hasOpenMenuOrDialog()) return;
      event.preventDefault();
      void window.desktop?.studio.dismissReview();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [commandOpen, permissionGuideOpen, videoMeta.hasCutAnchor, windowMode]);

  // Global ⌘, opens independent Settings window; ⌘⇧T reopens last closed pin; ⌘V imports clipboard image on empty welcome screen
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      if (!mod) return;
      const key = event.key.toLowerCase();
      if (key === ",") {
        event.preventDefault();
        void window.desktop?.settings.open();
        return;
      }
      const target = event.target;
      const editable =
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
      if (editable || hasOpenMenuOrDialog()) return;
      if (key === "t" && event.shiftKey && !event.altKey) {
        event.preventDefault();
        void window.desktop?.pin.reopenLast().then((res) => {
          if (res?.ok) {
            toast.success("已恢复最近关闭的贴图");
          } else if (res?.error) {
            toast(res.error);
          }
        });
        return;
      }
      if (key === "v" && !event.shiftKey && !event.altKey && !activeWorkspaceRef.current) {
        event.preventDefault();
        void window.desktop?.studio.importClipboardImage().then((res) => {
          if (res?.ok && res.item) {
            const imported = res.item;
            setItems((prev) => [imported, ...prev.filter((entry) => entry.id !== imported.id)]);
            setActiveId(imported.id);
            void refreshStorageAndRecovery();
            toast.success("已从剪贴板导入图片");
          } else if (res?.error) {
            toast.error(res.error);
          }
        });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [refreshStorageAndRecovery]);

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

  const handleThemePreferenceChange = useCallback(
    (next: "light" | "dark" | "system") => {
      setPreference(next);
      void window.desktop?.settings.update({ theme: next });
    },
    [setPreference],
  );

  const handleOpenSettings = useCallback((tab?: SettingsTabId) => {
    if (!window.desktop) {
      toast("请在 Electron 桌面端中打开独立设置窗口");
      return;
    }
    void window.desktop.settings.open(tab);
  }, []);

  const handleStartCapture = useCallback(
    async (mode: "area" | "fullscreen" | "ocr" | "scroll") => {
      if (!window.desktop) {
        toast.error("请在 Electron 桌面端中触发屏幕捕获");
        return;
      }
      setCapturing(true);
      try {
        const result =
          mode === "ocr"
            ? await window.desktop.capture.start("area", "ocr")
            : mode === "scroll"
              ? await window.desktop.capture.start("area", "scroll")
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

  const handleRepeatLastCapture = useCallback(async () => {
    if (!window.desktop) {
      toast.error("请在 Electron 桌面端中重复上次截屏");
      return;
    }
    setCapturing(true);
    try {
      const result = await window.desktop.capture.repeatLast();
      if (result.needsPermission) {
        void window.desktop.guide.open("intro");
      } else if (!result.ok && result.error) {
        toast.error(result.error);
      } else if (result.ok && !appPreferences.showPreviewChip) {
        toast.success("已重复上次选区截屏");
      }
      await refreshLibrary();
    } finally {
      setCapturing(false);
    }
  }, [appPreferences.showPreviewChip, refreshLibrary]);

  const handleStartDelayedCapture = useCallback(async (delaySeconds: CaptureDelaySeconds) => {
    if (!window.desktop) {
      toast.error("请在 Electron 桌面端中启动延时截屏");
      return;
    }
    const result = await window.desktop.capture.startDelayed(delaySeconds, "area", "default");
    if (result.needsPermission) {
      void window.desktop.guide.open("intro");
    } else if (!result.ok && result.error) {
      toast.error(result.error);
    }
  }, []);

  const handleCancelDelayedCapture = useCallback(() => {
    void window.desktop?.capture.cancelDelayed();
  }, []);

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

  const handleToggleStar = useCallback(
    async (itemId: string) => {
      if (!window.desktop) return;
      const target = itemsRef.current.find((entry) => entry.id === itemId);
      const res = await window.desktop.studio.toggleStar(itemId);
      if (res.ok && res.starred !== undefined) {
        setItems((prev) =>
          prev.map((entry) =>
            entry.id === itemId ? { ...entry, starred: res.starred ?? entry.starred } : entry,
          ),
        );
        const imagePolicyCopy =
          appPreferences.imageRetentionDays > 0
            ? `已收藏（永久保留，不受 ${appPreferences.imageRetentionDays} 天 / ${appPreferences.imageRetentionMaxItems} 条清理）`
            : `已收藏（永久保留，不受 ${appPreferences.imageRetentionMaxItems} 条上限清理）`;
        const retentionCopy =
          target && isVideoAsset(target)
            ? "已收藏（永久保留，不受 7 天 / 2 GB 清理）"
            : imagePolicyCopy;
        toast.success(res.starred ? retentionCopy : "已取消收藏");
      }
    },
    [appPreferences.imageRetentionDays, appPreferences.imageRetentionMaxItems],
  );

  const handleDeleteItem = useCallback(
    async (itemId: string) => {
      if (!window.desktop) return;
      const res = await window.desktop.studio.deleteItem(itemId);
      if (res.ok) {
        const nextItems = itemsRef.current.filter((entry) => entry.id !== itemId);
        setItems((prev) => prev.filter((entry) => entry.id !== itemId));
        setActiveId((curr) => (curr === itemId ? (nextItems[0]?.id ?? null) : curr));
        setExtractedFrameOrigin((prev) =>
          prev && (prev.imageItemId === itemId || prev.videoItemId === itemId) ? null : prev,
        );
        void refreshStorageAndRecovery();
        toast.success("已从本地历史库删除");
      }
    },
    [refreshStorageAndRecovery],
  );

  const handleBatchDelete = useCallback(
    async (itemIds: readonly string[]): Promise<boolean> => {
      if (!window.desktop || itemIds.length === 0) return false;
      try {
        const res = await window.desktop.studio.batchDelete(itemIds);
        const deletedIds = res.deletedIds;
        const deletedCount = deletedIds ? deletedIds.length : res.deletedCount;
        const failedCount = res.failedCount ?? Math.max(0, itemIds.length - deletedCount);

        if (deletedCount > 0) {
          const optimisticDeletedIds =
            deletedIds ?? (failedCount === 0 && deletedCount === itemIds.length ? itemIds : null);
          if (optimisticDeletedIds) {
            const deletedSet = new Set(optimisticDeletedIds);
            const remaining = itemsRef.current.filter((entry) => !deletedSet.has(entry.id));
            setItems((prev) => prev.filter((entry) => !deletedSet.has(entry.id)));
            setActiveId((curr) =>
              curr && deletedSet.has(curr) ? (remaining[0]?.id ?? null) : curr,
            );
            setExtractedFrameOrigin((prev) =>
              prev && (deletedSet.has(prev.imageItemId) || deletedSet.has(prev.videoItemId))
                ? null
                : prev,
            );
          }
          if (!optimisticDeletedIds || failedCount > 0) {
            void refreshLibrary();
          }
          void refreshStorageAndRecovery();
          if (failedCount > 0) {
            toast.warning(
              `已删除 ${deletedCount} 条素材，另有 ${failedCount} 条未能删除（可能正在使用中）`,
            );
            return false;
          }
          toast.success(`已批量删除 ${deletedCount} 条素材`);
          return true;
        }
        toast.error("批量删除失败");
        return false;
      } catch {
        toast.error("批量删除失败");
        return false;
      }
    },
    [refreshLibrary, refreshStorageAndRecovery],
  );

  const handleBatchExport = useCallback(async (itemIds: readonly string[]) => {
    if (!window.desktop || itemIds.length === 0) return;
    try {
      const res = await window.desktop.studio.batchExport(itemIds);
      if (res.cancelled) return;
      if (res.ok && res.exportedCount > 0) {
        const revealTarget = res.firstExportedPath;
        const skipped = res.skippedCount ?? 0;
        const message =
          skipped > 0
            ? `已批量导出 ${res.exportedCount} 个文件，跳过 ${skipped} 个`
            : `已批量导出 ${res.exportedCount} 个文件`;
        const showToast = skipped > 0 ? toast.warning : toast.success;
        if (revealTarget) {
          showToast(message, {
            action: {
              label: "打开目录",
              onClick: () => void window.desktop?.studio.revealPath(revealTarget),
            },
          });
        } else {
          showToast(message);
        }
      } else {
        toast.error(res.error ?? "批量导出失败");
      }
    } catch {
      toast.error("批量导出失败");
    }
  }, []);

  const handleImportClipboardImage = useCallback(async () => {
    if (!window.desktop) {
      toast.error("请在 Electron 桌面端中导入剪贴板图片");
      return;
    }
    const res = await window.desktop.studio.importClipboardImage();
    if (res.ok && res.item) {
      const imported = res.item;
      setItems((prev) => [imported, ...prev.filter((entry) => entry.id !== imported.id)]);
      setActiveId(imported.id);
      void refreshStorageAndRecovery();
      toast.success("已从剪贴板导入图片");
    } else {
      toast.error(res.error ?? "剪贴板中没有可用图片");
    }
  }, [refreshStorageAndRecovery]);

  const handlePinClipboardImage = useCallback(async () => {
    if (!window.desktop) {
      toast.error("请在 Electron 桌面端中贴图剪贴板图片");
      return;
    }
    const res = await window.desktop.pin.pinClipboardImage();
    if (res.ok) {
      toast.success("已将剪贴板图片钉为置顶贴图");
      void refreshLibrary();
    } else {
      toast.error(res.error ?? "剪贴板中没有可用图片");
    }
  }, [refreshLibrary]);

  const handleReopenLastClosedPin = useCallback(async () => {
    if (!window.desktop) return;
    const res = await window.desktop.pin.reopenLast();
    if (res.ok) {
      toast.success("已恢复最近关闭的贴图");
    } else {
      toast(res.error ?? "暂无可恢复的已关闭贴图");
    }
  }, []);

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
          if (res.partial) {
            toast.warning("已部分恢复录屏并入库", {
              description: res.quarantinedPath
                ? "检测到受损分段，原始素材已归档保留供排查，不再重复提示恢复"
                : "检测到受损分段，仅恢复了可用片段，原始素材已保留供排查",
              duration: 6000,
            });
          } else {
            toast.success("已恢复异常中断录屏并入库");
          }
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
      const currentWorkspace = activeWorkspaceRef.current;
      if (currentWorkspace?.kind === "video") {
        setExtractedFrameOrigin({
          imageItemId: extractedItem.id,
          videoItemId: currentWorkspace.item.id,
        });
      }
      setItems((prev) => [
        extractedItem,
        ...prev.filter((existing) => existing.id !== extractedItem.id),
      ]);
      setActiveId(extractedItem.id);
      void refreshStorageAndRecovery();
    },
    [refreshStorageAndRecovery],
  );

  const handleDismissReview = useCallback(() => {
    void window.desktop?.studio.dismissReview();
  }, []);

  const handleExpandStandard = useCallback(() => {
    void window.desktop?.studio.expandStandard();
  }, []);

  const handleRetakeLastRecording = useCallback(async () => {
    const desktop = window.desktop;
    if (!desktop) {
      toast.error("请在 Electron 桌面端中重新录制");
      return;
    }
    const res = await desktop.recording.retakeLast();
    if (res.needsPermission) {
      void desktop.guide.open("intro");
    } else if (!res.ok && res.error) {
      toast.error(res.error);
    }
  }, []);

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
        case "capture-repeat-last":
          void handleRepeatLastCapture();
          break;
        case "capture-delayed":
          void handleStartDelayedCapture(action.delaySeconds);
          break;
        case "pin-clipboard":
          void handlePinClipboardImage();
          break;
        case "import-clipboard":
          void handleImportClipboardImage();
          break;
        case "record":
          void handleStartRecording(action.format);
          break;
        case "record-retake-last":
          if (videoStudio) {
            void videoStudio.retakeLast();
          } else {
            void handleRetakeLastRecording();
          }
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
        case "ocr-table":
          void studio?.copyOcrTable(action.format);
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
        case "video-add-effect":
          videoStudio?.addEffectAtPlayhead?.(action.kind);
          break;
        case "video-apply-preset":
          videoStudio?.applyEffectPreset?.(action.preset);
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
        case "video-reveal-in-finder":
          void videoStudio?.revealInFinder();
          break;
        case "video-quick-look":
          void videoStudio?.openQuickLook();
          break;
        case "window-expand-standard":
          handleExpandStandard();
          break;
        case "window-dismiss-review":
          handleDismissReview();
          break;
        case "prune-recordings":
          void handlePruneRecordings();
          break;
        case "toggle-pins":
          void window.desktop?.pin.toggleAll();
          break;
        case "reopen-last-pin":
          void handleReopenLastClosedPin();
          break;
        case "open-permission-guide":
          handleOpenPermissionGuide();
          break;
        case "open-settings":
          handleOpenSettings(action.tab);
          break;
        case "toggle-theme":
          handleThemePreferenceChange(resolved === "dark" ? "light" : "dark");
          break;
      }
    },
    [
      handleDismissReview,
      handleExpandStandard,
      handleImportClipboardImage,
      handleOpenPermissionGuide,
      handleOpenSettings,
      handlePinClipboardImage,
      handlePruneRecordings,
      handleReopenLastClosedPin,
      handleRepeatLastCapture,
      handleRetakeLastRecording,
      handleStartCapture,
      handleStartDelayedCapture,
      handleStartRecording,
      handleThemePreferenceChange,
      resolved,
    ],
  );

  const needsScreenPermission =
    permissions && permissions.platform === "darwin" && permissions.screen !== "granted";
  const hasLibraryContent =
    items.length > 0 || searchQuery.trim().length > 0 || recoverableRecordings.length > 0;
  const showSidebar = sidebarOpen && hasLibraryContent;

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

  const isReviewMode = windowMode === "review";
  const useReviewChrome = isReviewMode && (Boolean(activeWorkspace) || loadingDoc);
  const activeVideoItem = activeWorkspace?.kind === "video" ? activeWorkspace.item : null;
  const activeImageItem = activeWorkspace?.kind === "image" ? activeWorkspace.item : null;
  const activeVideoHasAudio = Boolean(
    activeVideoItem &&
    (videoMeta.hasAudio || activeVideoItem.hasSystemAudio || activeVideoItem.hasMicAudio),
  );
  const activeVideoAudioLabel = activeVideoItem
    ? videoMeta.isMuted && activeVideoHasAudio
      ? "静音导出"
      : activeVideoItem.hasMicAudio && activeVideoItem.hasSystemAudio
        ? "麦 + 系统音"
        : activeVideoItem.hasMicAudio
          ? "麦克风"
          : activeVideoItem.hasSystemAudio
            ? "系统音"
            : activeVideoHasAudio
              ? "含音轨"
              : "无音轨"
    : null;
  const returnSourceVideoId =
    useReviewChrome &&
    activeImageItem &&
    extractedFrameOrigin?.imageItemId === activeImageItem.id &&
    items.some((entry) => entry.id === extractedFrameOrigin.videoItemId)
      ? extractedFrameOrigin.videoItemId
      : null;

  return (
    <MotionProvider>
      <TooltipProvider>
        <div className="flex h-screen flex-col overflow-hidden bg-background text-foreground">
          {/* Unified 44px Single Top Bar (Scheme B: Left Capture/Undo · Center Contextual · Right Actions/⌘K/Theme) */}
          <header
            className={`grid h-11 shrink-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 border-b bg-card px-3 ${IS_MAC ? "pl-20" : "pl-3"}`}
            style={{ WebkitAppRegion: "drag" } as CSSProperties}
          >
            {/* Left Zone: Sidebar + Split New Capture (or Review Title) + Permission Warning + Undo/Redo Portal */}
            <div
              className="flex min-w-0 items-center gap-1.5"
              style={{ WebkitAppRegion: "no-drag" } as CSSProperties}
            >
              {hasLibraryContent ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        size="icon-xs"
                        variant={sidebarOpen && useReviewChrome ? "secondary" : "ghost"}
                        className="size-7 shrink-0"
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
                  <TooltipContent>
                    {sidebarOpen ? "收起历史库" : "原地展开历史库（不跳转窗口）"}
                  </TooltipContent>
                </Tooltip>
              ) : null}

              {useReviewChrome ? (
                activeVideoItem ? (
                  <>
                    <span className="size-2 shrink-0 rounded-full bg-positive" aria-hidden="true" />
                    <span className="truncate text-xs font-semibold tracking-tight text-foreground">
                      {activeVideoItem.appName ? `${activeVideoItem.appName} 录制` : "录屏快速检视"}
                    </span>
                    <Badge
                      variant="secondary"
                      className="hidden shrink-0 whitespace-nowrap font-mono text-[10.5px] tabular-nums sm:inline-flex"
                    >
                      {activeVideoItem.width}×{activeVideoItem.height} · {activeVideoItem.fps ?? 30}
                      fps
                    </Badge>
                    {activeVideoAudioLabel ? (
                      <Badge
                        variant={
                          activeVideoHasAudio && !videoMeta.isMuted ? "positive" : "secondary"
                        }
                        className="hidden shrink-0 whitespace-nowrap font-mono text-[10.5px] md:inline-flex"
                      >
                        {activeVideoHasAudio && !videoMeta.isMuted ? (
                          <Volume2Icon data-icon="inline-start" className="size-3" />
                        ) : (
                          <VolumeXIcon data-icon="inline-start" className="size-3" />
                        )}
                        <span>{activeVideoAudioLabel}</span>
                      </Badge>
                    ) : null}
                  </>
                ) : activeImageItem ? (
                  <>
                    {returnSourceVideoId ? (
                      <Button
                        size="xs"
                        variant="outline"
                        className="h-7 shrink-0"
                        onClick={() => {
                          setActiveId(returnSourceVideoId);
                          setExtractedFrameOrigin(null);
                        }}
                      >
                        <ArrowLeftIcon data-icon="inline-start" className="size-3" />
                        <span>返回原录屏</span>
                      </Button>
                    ) : null}
                    <CameraIcon className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="hidden truncate text-xs font-semibold tracking-tight text-foreground min-[960px]:inline">
                      {activeImageItem.appName ? `${activeImageItem.appName} 截图` : "截图快速检视"}
                    </span>
                  </>
                ) : (
                  <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                    <Loader2Icon className="size-3.5 shrink-0 animate-spin" />
                    <span className="truncate">正在载入素材…</span>
                  </div>
                )
              ) : (
                <>
                  {!activeWorkspace && !loadingDoc ? (
                    <div className="mr-1 flex shrink-0 items-center gap-1.5">
                      <CameraIcon className="size-4 shrink-0 text-foreground" />
                      <span className="text-sm font-semibold tracking-tight">{WORKSPACE_NAME}</span>
                    </div>
                  ) : null}

                  {/* Split New Capture Button (replaces 4 crowded top buttons) */}
                  <div className="inline-flex shrink-0 items-center">
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={capturing}
                            onClick={() => void handleStartCapture("area")}
                            className="h-7 rounded-r-none border-r-0 px-2"
                          >
                            <PlusIcon data-icon="inline-start" className="size-3.5" />
                            <span>新建</span>
                          </Button>
                        }
                      />
                      <TooltipContent>
                        <span>区域 / 窗口截屏</span>
                        <Kbd>{formatKey(appPreferences.hotkeys.area)}</Kbd>
                      </TooltipContent>
                    </Tooltip>

                    <DropdownMenu>
                      <DropdownMenuTrigger
                        render={
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={capturing}
                            aria-label="选择捕获模式"
                            className="h-7 w-6 rounded-l-none px-0"
                          >
                            <ChevronDownIcon className="size-3" />
                          </Button>
                        }
                      />
                      <DropdownMenuContent align="start" className="w-60">
                        <DropdownMenuGroup>
                          <DropdownMenuLabel>新建屏幕捕获</DropdownMenuLabel>
                          <DropdownMenuItem onClick={() => void handleStartCapture("area")}>
                            <CrosshairIcon className="size-3.5" />
                            <span>区域 / 窗口截屏</span>
                            <Kbd className="ml-auto">{formatKey(appPreferences.hotkeys.area)}</Kbd>
                          </DropdownMenuItem>
                          <DropdownMenuItem onClick={() => void handleStartCapture("scroll")}>
                            <ChevronsDownIcon className="size-3.5" />
                            <span>滚动长截图</span>
                            <Kbd className="ml-auto">
                              {formatKey(appPreferences.hotkeys.scroll)}
                            </Kbd>
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            disabled={!lastStillSelection}
                            onClick={() => void handleRepeatLastCapture()}
                          >
                            <RotateCcwIcon className="size-3.5" />
                            <span>重复上次截屏区域</span>
                            <Kbd className="ml-auto">
                              {formatKey(appPreferences.hotkeys.repeatLast)}
                            </Kbd>
                          </DropdownMenuItem>
                          <DropdownMenuItem onClick={() => void handleStartRecording("mp4")}>
                            <VideoIcon className="size-3.5 text-destructive" />
                            <span>{IS_MAC ? "区域 / 窗口录屏" : "区域 / 全屏录屏"}</span>
                            <Kbd className="ml-auto">
                              {formatKey(appPreferences.hotkeys.record)}
                            </Kbd>
                          </DropdownMenuItem>
                          <DropdownMenuItem onClick={() => void handleStartCapture("ocr")}>
                            <ScanTextIcon className="size-3.5" />
                            <span>框选屏幕 OCR 识字</span>
                            <Kbd className="ml-auto">{formatKey(appPreferences.hotkeys.ocr)}</Kbd>
                          </DropdownMenuItem>
                          <DropdownMenuItem onClick={() => void handleStartCapture("fullscreen")}>
                            <Maximize2Icon className="size-3.5" />
                            <span>全屏直复剪贴板</span>
                            <Kbd className="ml-auto">
                              {formatKey(appPreferences.hotkeys.fullscreen)}
                            </Kbd>
                          </DropdownMenuItem>
                        </DropdownMenuGroup>
                        <DropdownMenuSeparator />
                        <DropdownMenuGroup>
                          <DropdownMenuLabel>延时截屏</DropdownMenuLabel>
                          <DropdownMenuItem onClick={() => void handleStartDelayedCapture(3)}>
                            <ClockIcon className="size-3.5" />
                            <span>延时 3 秒截屏</span>
                          </DropdownMenuItem>
                          <DropdownMenuItem onClick={() => void handleStartDelayedCapture(5)}>
                            <ClockIcon className="size-3.5" />
                            <span>延时 5 秒截屏</span>
                          </DropdownMenuItem>
                        </DropdownMenuGroup>
                        <DropdownMenuSeparator />
                        <DropdownMenuGroup>
                          <DropdownMenuLabel>剪贴板与贴图</DropdownMenuLabel>
                          <DropdownMenuItem onClick={() => void handlePinClipboardImage()}>
                            <ClipboardPasteIcon className="size-3.5" />
                            <span>贴图剪贴板图像</span>
                            <Kbd className="ml-auto">
                              {formatKey(appPreferences.hotkeys.pinClipboard)}
                            </Kbd>
                          </DropdownMenuItem>
                          <DropdownMenuItem onClick={() => void handleImportClipboardImage()}>
                            <ImagePlusIcon className="size-3.5" />
                            <span>从剪贴板导入图片</span>
                          </DropdownMenuItem>
                          <DropdownMenuItem onClick={() => void handleReopenLastClosedPin()}>
                            <PinIcon className="size-3.5" />
                            <span>恢复上次关闭的贴图</span>
                            <Kbd className="ml-auto">{formatKey("CommandOrControl+Shift+T")}</Kbd>
                          </DropdownMenuItem>
                        </DropdownMenuGroup>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>

                  {/* Surface permission badge ONLY when ungranted (zero noise when healthy) */}
                  {needsScreenPermission ? (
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
                              variant="warning"
                              className="cursor-pointer whitespace-nowrap transition-opacity hover:opacity-85"
                            >
                              <ShieldAlertIcon data-icon="inline-start" className="size-3" />
                              <span className="hidden min-[860px]:inline">需录屏权限</span>
                            </Badge>
                          </button>
                        }
                      />
                      <TooltipContent>点击打开 macOS 屏幕录制权限引导</TooltipContent>
                    </Tooltip>
                  ) : null}
                </>
              )}

              {/* Portal Slot: Active image Undo / Redo */}
              <div ref={setHeaderUndoSlot} className="flex shrink-0 items-center gap-1" />
            </div>

            {/* Center Zone: Contextual Inline Property Bar Portal (replaces floating canvas pill) */}
            <div className="flex min-w-0 items-center justify-center overflow-hidden">
              <div
                ref={setHeaderCenterSlot}
                className="flex max-w-full min-w-0 items-center justify-center"
              />
            </div>

            {/* Right Zone: Current-Image Actions Portal (OCR / Pin) + Unique ⌘K + Theme */}
            <div
              className="flex shrink-0 items-center gap-1.5 whitespace-nowrap"
              style={{ WebkitAppRegion: "no-drag" } as CSSProperties}
            >
              <div ref={setHeaderRightSlot} className="flex shrink-0 items-center gap-1.5" />

              {useReviewChrome ? (
                <>
                  {activeWorkspace ? (
                    <Separator orientation="vertical" className="mx-0.5 h-4" />
                  ) : null}
                  <Button
                    size="xs"
                    variant="outline"
                    className="h-7"
                    onClick={handleExpandStandard}
                    title="退出置顶浮窗，展开为标准 Studio 主窗"
                  >
                    <Maximize2Icon data-icon="inline-start" className="size-3" />
                    <span className="hidden min-[880px]:inline">展开标准窗</span>
                  </Button>

                  <Button
                    size="xs"
                    variant="ghost"
                    className="h-7"
                    onClick={handleDismissReview}
                    title="隐藏回原工作桌面（素材已自动落盘）"
                  >
                    <XIcon data-icon="inline-start" className="size-3" />
                    <span className="hidden min-[960px]:inline">收起</span>
                    <Kbd>Esc</Kbd>
                  </Button>

                  <Separator orientation="vertical" className="mx-0.5 h-4" />
                </>
              ) : (
                <Separator orientation="vertical" className="mx-0.5 h-4" />
              )}

              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      size="xs"
                      variant="ghost"
                      className="h-7 px-1 text-muted-foreground hover:text-foreground"
                      onClick={() => setCommandOpen(true)}
                      aria-label="打开命令面板"
                    >
                      <Kbd className="h-5 border border-border/70 bg-muted/75 px-1.5 font-mono text-[11px] text-current">
                        {formatKey("CommandOrControl+K")}
                      </Kbd>
                    </Button>
                  }
                />
                <TooltipContent side="bottom" sideOffset={6}>
                  <span>命令面板</span>
                  <Kbd>{formatKey("CommandOrControl+K")}</Kbd>
                </TooltipContent>
              </Tooltip>

              <ThemeSwitcher
                size="compact"
                value={preference}
                resolved={resolved}
                onValueChange={handleThemePreferenceChange}
                showLabels={false}
              />

              {!useReviewChrome ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        className="size-7 text-muted-foreground hover:text-foreground"
                        onClick={() => handleOpenSettings()}
                        aria-label="打开偏好设置"
                      >
                        <SettingsIcon className="size-3.5" />
                      </Button>
                    }
                  />
                  <TooltipContent side="bottom" sideOffset={6}>
                    <span>偏好设置</span>
                    <Kbd>⌘,</Kbd>
                  </TooltipContent>
                </Tooltip>
              ) : null}
            </div>
          </header>

          {/* Delayed Capture Active Countdown Banner */}
          {delayState?.active ? (
            <div
              role="status"
              aria-live="polite"
              className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b bg-card px-4 py-2 text-xs"
            >
              <div className="flex min-w-0 items-center gap-2">
                <ClockIcon className="size-4 shrink-0 text-primary" />
                <span className="min-w-0 text-foreground">
                  延时截屏倒计时中：将在{" "}
                  <span className="font-mono font-semibold tabular-nums">
                    {delayState.remainingSeconds}
                  </span>{" "}
                  秒后开始截屏
                </span>
              </div>
              <Button size="xs" variant="outline" onClick={handleCancelDelayedCapture}>
                取消延时
              </Button>
            </div>
          ) : null}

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
                  variant="secondary"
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
                onBatchDelete={handleBatchDelete}
                onBatchExport={handleBatchExport}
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
                  appPreferences={appPreferences}
                  initialDocument={
                    activeWorkspace.kind === "image" ? activeWorkspace.document : undefined
                  }
                  initialVideoDocument={
                    activeWorkspace.kind === "video" ? activeWorkspace.document : undefined
                  }
                  initialVideoTelemetry={
                    activeWorkspace.kind === "video" ? activeWorkspace.telemetry : undefined
                  }
                  initialVerifiedExportPath={
                    activeWorkspace.kind === "video"
                      ? activeWorkspace.verifiedExportPath
                      : undefined
                  }
                  initialVerifiedExportPreset={
                    activeWorkspace.kind === "video"
                      ? activeWorkspace.verifiedExportPreset
                      : undefined
                  }
                  initialVerifiedExportStale={
                    activeWorkspace.kind === "video"
                      ? activeWorkspace.verifiedExportStale
                      : undefined
                  }
                  onDocumentSaved={handleDocumentSaved}
                  onOpenExtractedItem={handleOpenExtractedItem}
                  onOpenCommandPalette={() => setCommandOpen((open) => !open)}
                  onTriggerCapture={(mode) => void handleStartCapture(mode)}
                  externalCommandRef={studioRef}
                  externalVideoCommandRef={videoStudioRef}
                  onStateMetaChange={setStudioMeta}
                  onVideoStateMetaChange={setVideoMeta}
                  headerSlots={{
                    undoSlot: headerUndoSlot,
                    centerSlot: headerCenterSlot,
                    rightSlot: headerRightSlot,
                  }}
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
                  <span>正在载入素材工程…</span>
                </main>
              ) : (
                <>
                  <main
                    className="flex min-w-0 flex-1 flex-col items-center overflow-x-hidden overflow-y-auto px-6 py-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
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
                          零感知冻屏捕获、智能窗口吸附、非破坏性矢量标注、离线文字识别、自动密钥脱敏与悬浮贴图。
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
                                ? `按 ${formatKey(appPreferences.hotkeys.area)} 冻屏截屏（Tab 切窗口 · L 长截图 · R 标尺 · C 取色 · P 贴图 · O OCR），或按 ${formatKey(appPreferences.hotkeys.record)} 启动${IS_MAC ? "区域/窗口录屏" : "区域/全屏录屏"}。`
                                : "当前处于浏览器预览模式，请通过 bun run desktop:dev 启动 Electron 桌面端。"}
                            </EmptyDescription>
                          </EmptyHeader>
                        </Empty>

                        <div className="grid grid-cols-2 gap-2 text-xs">
                          {[
                            {
                              label: "区域 / 智能窗口截屏",
                              key: formatKey(appPreferences.hotkeys.area),
                            },
                            {
                              label: "滚动长截图",
                              key: formatKey(appPreferences.hotkeys.scroll),
                            },
                            {
                              label: "重复上次截屏区域",
                              key: formatKey(appPreferences.hotkeys.repeatLast),
                            },
                            {
                              label: IS_MAC ? "区域 / 窗口录屏" : "区域 / 全屏录屏",
                              key: formatKey(appPreferences.hotkeys.record),
                            },
                            {
                              label: "框选离线 OCR 识字",
                              key: formatKey(appPreferences.hotkeys.ocr),
                            },
                            {
                              label: "全屏直复剪贴板",
                              key: formatKey(appPreferences.hotkeys.fullscreen),
                            },
                            {
                              label: "显隐所有置顶贴图",
                              key: formatKey(appPreferences.hotkeys.togglePins),
                            },
                            { label: "全局命令面板", key: formatKey("CommandOrControl+K") },
                          ].map((row) => (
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
                      <span>snap Studio</span>
                      <Separator orientation="vertical" className="h-3.5" />
                      <span>{resolved === "dark" ? "深色" : "浅色"}</span>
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
            hasVideoAudio={videoMeta.hasAudio}
            videoGifDisabled={videoMeta.gifDisabled}
            hasCutAnchor={videoMeta.hasCutAnchor}
            windowMode={windowMode}
            resolvedTheme={resolved}
            hotkeys={appPreferences.hotkeys}
            hasLastStillSelection={Boolean(lastStillSelection)}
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
        <Toaster theme={resolved} position="bottom-right" closeButton />
      </TooltipProvider>
    </MotionProvider>
  );
}
