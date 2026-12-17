import { isGifAsset, isVideoAsset } from "@snap/core";
import {
  Button,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Input,
  SlidingTabs,
  Spinner,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  cn,
} from "@snap/design";
import {
  AlertTriangleIcon,
  CheckIcon,
  CheckSquareIcon,
  DownloadIcon,
  HardDriveIcon,
  ImagesIcon,
  LayersIcon,
  PlayIcon,
  ScanTextIcon,
  ScissorsIcon,
  SearchIcon,
  ShieldCheckIcon,
  StarIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  CaptureItemSummary,
  RecoverableRecordingInfo,
  StorageQuotaStats,
} from "../../../shared/ipc";
import { formatByteSizeCompact, formatDurationClock } from "../lib/format-media";
import { formatKey } from "../lib/platform";

type FilterMode = "all" | "image" | "video" | "starred";

export interface LibrarySidebarProps {
  readonly items: readonly CaptureItemSummary[];
  readonly activeId: string | null;
  readonly searchQuery: string;
  readonly storageStats?: StorageQuotaStats | null;
  readonly pruningRecordings?: boolean;
  readonly recoverableRecordings?: readonly RecoverableRecordingInfo[];
  readonly recoveringId?: string | null;
  readonly onSearchChange: (query: string) => void;
  readonly onSelectItem: (itemId: string) => void;
  readonly onToggleStar: (itemId: string) => void;
  readonly onDeleteItem: (itemId: string) => void;
  readonly onBatchDelete?: (itemIds: readonly string[]) => Promise<boolean>;
  readonly onBatchExport?: (itemIds: readonly string[]) => Promise<void> | void;
  readonly onPruneRecordings?: () => void;
  readonly onRecoverRecording?: (recoverableId: string) => void;
  readonly onDiscardRecoverable?: (recoverableId: string) => void;
}

interface OcrSnippet {
  readonly before: string;
  readonly match: string;
  readonly after: string;
}

const FILTER_TABS: readonly { readonly id: FilterMode; readonly label: string }[] = [
  { id: "all", label: "全部" },
  { id: "image", label: "图片" },
  { id: "video", label: "录屏" },
  { id: "starred", label: "星标" },
] as const;

function formatCaptureTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }
  return date.toLocaleDateString([], { month: "2-digit", day: "2-digit" });
}

function extractOcrHitSnippet(ocrText: string | undefined, query: string): OcrSnippet | null {
  const trimmed = query.trim();
  if (!trimmed || !ocrText) return null;
  const compact = ocrText.replace(/\s+/g, " ").trim();
  const idx = compact.toLowerCase().indexOf(trimmed.toLowerCase());
  if (idx < 0) return null;

  const start = Math.max(0, idx - 14);
  const end = Math.min(compact.length, idx + trimmed.length + 22);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < compact.length ? "…" : "";
  return {
    before: `${prefix}${compact.slice(start, idx)}`,
    match: compact.slice(idx, idx + trimmed.length),
    after: `${compact.slice(idx + trimmed.length, end)}${suffix}`,
  };
}

export function LibrarySidebar({
  items,
  activeId,
  searchQuery,
  storageStats = null,
  pruningRecordings = false,
  recoverableRecordings = [],
  recoveringId = null,
  onSearchChange,
  onSelectItem,
  onToggleStar,
  onDeleteItem,
  onBatchDelete,
  onBatchExport,
  onPruneRecordings,
  onRecoverRecording,
  onDiscardRecoverable,
}: LibrarySidebarProps) {
  const [filter, setFilter] = useState<FilterMode>("all");
  const [appFilter, setAppFilter] = useState<string>("all");
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [confirmBatchDelete, setConfirmBatchDelete] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const distinctApps = useMemo(() => {
    const countsByApp = new Map<string, number>();
    for (const item of items) {
      const name = item.appName?.trim();
      if (!name) continue;
      countsByApp.set(name, (countsByApp.get(name) ?? 0) + 1);
    }
    return Array.from(countsByApp.entries())
      .toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 12);
  }, [items]);

  // Reset appFilter cleanly if selected app no longer exists in library
  useEffect(() => {
    if (appFilter !== "all" && !distinctApps.some(([name]) => name === appFilter)) {
      setAppFilter("all");
    }
  }, [appFilter, distinctApps]);

  const counts = useMemo(() => {
    let image = 0;
    let video = 0;
    let starred = 0;
    for (const item of items) {
      if (isVideoAsset(item)) {
        video += 1;
      } else {
        image += 1;
      }
      if (item.starred) {
        starred += 1;
      }
    }
    return { all: items.length, image, video, starred };
  }, [items]);

  const filterTabItems = useMemo(
    () =>
      FILTER_TABS.map((tab) => ({
        value: tab.id,
        label: tab.label,
        tooltip: (
          <span className="font-mono tabular-nums">
            {tab.label} ({counts[tab.id]})
          </span>
        ),
      })),
    [counts],
  );

  const visibleItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return items.filter((item) => {
      const video = isVideoAsset(item);
      if (filter === "image" && video) return false;
      if (filter === "video" && !video) return false;
      if (filter === "starred" && !item.starred) return false;
      if (appFilter !== "all" && (item.appName?.trim() ?? "") !== appFilter) return false;
      if (!q) return true;
      const gif = isGifAsset(item);
      const formatTokens = gif
        ? "gif 动图 录屏"
        : video
          ? "mp4 video 视频 录屏"
          : "png image 图片 截图";
      const haystack = [
        item.ocrText ?? "",
        item.appName ?? "",
        item.windowTitle ?? "",
        item.codec ?? "",
        formatTokens,
        `${item.width}x${item.height}`,
        ...item.tags,
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [items, filter, appFilter, searchQuery]);

  const visibleIdSet = useMemo(() => new Set(visibleItems.map((item) => item.id)), [visibleItems]);

  // Prune selected IDs that are no longer visible under active filters or search
  useEffect(() => {
    if (selectedIds.size === 0) return;
    let changed = false;
    const next = new Set<string>();
    for (const id of selectedIds) {
      if (visibleIdSet.has(id)) {
        next.add(id);
      } else {
        changed = true;
      }
    }
    if (changed) {
      setSelectedIds(next);
      setConfirmBatchDelete(false);
    }
  }, [visibleIdSet, selectedIds]);

  const toggleSelectMode = () => {
    setSelectMode((prev) => {
      if (prev) {
        setSelectedIds(new Set());
        setConfirmBatchDelete(false);
      }
      return !prev;
    });
  };

  const toggleItemSelected = (id: string) => {
    setConfirmBatchDelete(false);
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const handleToggleSelectAllVisible = () => {
    setConfirmBatchDelete(false);
    const allVisibleSelected =
      visibleItems.length > 0 && visibleItems.every((item) => selectedIds.has(item.id));
    if (allVisibleSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(visibleItems.map((item) => item.id)));
    }
  };

  const handleRunBatchExport = async () => {
    if (!onBatchExport || selectedIds.size === 0 || batchBusy) return;
    const targetIds = Array.from(selectedIds).filter((id) => visibleIdSet.has(id));
    if (targetIds.length === 0) return;
    setBatchBusy(true);
    try {
      await onBatchExport(targetIds);
    } finally {
      setBatchBusy(false);
    }
  };

  const handleRunBatchDelete = async () => {
    if (!onBatchDelete || selectedIds.size === 0 || batchBusy) return;
    if (!confirmBatchDelete) {
      setConfirmBatchDelete(true);
      return;
    }
    const targetIds = Array.from(selectedIds).filter((id) => visibleIdSet.has(id));
    if (targetIds.length === 0) {
      setConfirmBatchDelete(false);
      return;
    }
    setBatchBusy(true);
    try {
      const succeeded = await onBatchDelete(targetIds);
      setConfirmBatchDelete(false);
      if (succeeded) {
        setSelectedIds(new Set());
        setSelectMode(false);
      }
    } finally {
      setBatchBusy(false);
    }
  };

  const firstRecoverable = recoverableRecordings[0] ?? null;
  const quotaRatio =
    storageStats && storageStats.recordingQuotaBytes > 0
      ? storageStats.recordingBytes / storageStats.recordingQuotaBytes
      : 0;
  const quotaWarning = Boolean(storageStats?.diskLowWarning || quotaRatio >= 0.8);

  return (
    <aside className="flex w-56 shrink-0 flex-col overflow-hidden border-r border-sidebar-border bg-sidebar text-sidebar-foreground">
      {/* Cold-Start Non-Blocking Recoverable Recording Banner */}
      {firstRecoverable ? (
        <div className="flex shrink-0 flex-col gap-1.5 border-b border-sidebar-border bg-warning-soft/60 p-2">
          <div className="flex items-start gap-1.5 text-[11px] leading-snug">
            <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0 text-warning" />
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="font-medium text-foreground">
                检测到异常中断录屏
                {recoverableRecordings.length > 1 ? ` (${recoverableRecordings.length})` : ""}
              </span>
              <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                {formatByteSizeCompact(firstRecoverable.byteSize)}
                {firstRecoverable.estimatedDurationMs
                  ? ` · ${formatDurationClock(firstRecoverable.estimatedDurationMs)}`
                  : ""}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="secondary"
              disabled={recoveringId === firstRecoverable.id}
              onClick={() => onRecoverRecording?.(firstRecoverable.id)}
              className="h-5.5 flex-1 px-1.5 text-[11px]"
            >
              {recoveringId === firstRecoverable.id ? <Spinner className="size-2.5" /> : null}
              <span>恢复入库</span>
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={recoveringId === firstRecoverable.id}
              onClick={() => onDiscardRecoverable?.(firstRecoverable.id)}
              className="h-5.5 px-2 text-[11px]"
            >
              丢弃
            </Button>
          </div>
        </div>
      ) : null}

      {/* Search + Multi-Select Toggle + 4 Equal-Width Segmented Filters + Source App Chips */}
      <div className="flex shrink-0 flex-col gap-2 border-b border-sidebar-border p-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <div className="group/search relative flex min-w-0 flex-1 items-center">
            <SearchIcon
              strokeWidth={1.85}
              className="pointer-events-none absolute left-2.5 size-3 shrink-0 text-muted-foreground/75 transition-colors group-focus-within/search:text-foreground"
            />
            <Input
              ref={searchInputRef}
              value={searchQuery}
              onChange={(e) => onSearchChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Escape") return;
                e.preventDefault();
                e.stopPropagation();
                if (searchQuery) {
                  onSearchChange("");
                } else {
                  e.currentTarget.blur();
                }
              }}
              placeholder="搜索应用、文字或格式"
              aria-label="搜索捕获库"
              className={cn(
                "h-7 rounded-[7px] border-black/[0.08] bg-card pl-7 text-xs text-foreground shadow-[0_1px_1.5px_rgba(0,0,0,0.03)] transition-[background-color,border-color,box-shadow] placeholder:text-muted-foreground hover:border-black/[0.14] focus-visible:border-black/[0.24] focus-visible:ring-2 focus-visible:ring-ring/15 dark:border-white/[0.09] dark:bg-white/[0.045] dark:shadow-[inset_0_1px_1px_rgba(0,0,0,0.4)] dark:hover:border-white/[0.16] dark:hover:bg-white/[0.06] dark:focus-visible:border-white/[0.24] dark:focus-visible:bg-white/[0.07] dark:focus-visible:ring-white/[0.08]",
                searchQuery ? "pr-7" : "pr-2.5",
              )}
            />
            {searchQuery ? (
              <button
                type="button"
                aria-label="清除搜索"
                onClick={() => {
                  onSearchChange("");
                  searchInputRef.current?.focus();
                }}
                className="absolute right-1.5 inline-flex size-4 items-center justify-center rounded-[4px] text-muted-foreground/80 transition-colors hover:bg-muted hover:text-foreground active:scale-95"
              >
                <XIcon className="size-3" strokeWidth={2} />
              </button>
            ) : null}
          </div>

          {(onBatchDelete || onBatchExport) && items.length > 0 ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={selectMode ? "退出批量多选" : "批量多选管理"}
                    aria-pressed={selectMode}
                    onClick={toggleSelectMode}
                    className={cn(
                      "inline-flex h-7 shrink-0 items-center justify-center gap-1 rounded-[7px] border px-2 text-[11px] font-medium transition-colors",
                      selectMode
                        ? "border-foreground bg-foreground text-background"
                        : "border-border bg-card text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <CheckSquareIcon className="size-3 shrink-0" />
                    <span>{selectMode ? "完成" : "多选"}</span>
                  </button>
                }
              />
              <TooltipContent side="bottom">
                {selectMode ? "退出批量选择模式" : "多选批量导出或删除素材"}
              </TooltipContent>
            </Tooltip>
          ) : null}
        </div>

        <SlidingTabs
          size="compact"
          fullWidth
          value={filter}
          onValueChange={setFilter}
          aria-label="素材类型筛选"
          items={filterTabItems}
        />

        {distinctApps.length >= 2 ? (
          <div
            role="tablist"
            aria-label="按来源应用筛选"
            className="flex items-center gap-1 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            <button
              type="button"
              role="tab"
              aria-selected={appFilter === "all"}
              onClick={() => setAppFilter("all")}
              className={cn(
                "h-5.5 shrink-0 rounded-md px-2 text-[10.5px] font-medium whitespace-nowrap transition-colors",
                appFilter === "all"
                  ? "bg-foreground text-background"
                  : "bg-muted/70 text-muted-foreground hover:text-foreground",
              )}
            >
              全部应用
            </button>
            {distinctApps.map(([appName, count]) => {
              const active = appFilter === appName;
              return (
                <button
                  key={appName}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setAppFilter(active ? "all" : appName)}
                  className={cn(
                    "inline-flex h-5.5 max-w-28 shrink-0 items-center gap-1 rounded-md px-2 text-[10.5px] font-medium whitespace-nowrap transition-colors",
                    active
                      ? "bg-foreground text-background"
                      : "bg-muted/70 text-muted-foreground hover:text-foreground",
                  )}
                >
                  <span className="truncate">{appName}</span>
                  <span className="font-mono text-[9.5px] opacity-70 tabular-nums">{count}</span>
                </button>
              );
            })}
          </div>
        ) : null}
      </div>

      {/* Capture Cards List */}
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-x-hidden overflow-y-auto p-2.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {visibleItems.length === 0 ? (
          <Empty className="border bg-background/50 px-3 py-6">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <ImagesIcon className="size-4" />
              </EmptyMedia>
              <EmptyTitle className="text-xs">
                {searchQuery.trim()
                  ? "未找到匹配素材"
                  : filter === "starred"
                    ? "暂无星标素材"
                    : filter === "video"
                      ? "暂无录屏素材"
                      : filter === "image"
                        ? "暂无截屏素材"
                        : "捕获库为空"}
              </EmptyTitle>
              <EmptyDescription className="text-[11px]">
                {searchQuery.trim()
                  ? "尝试更短的关键词、应用名或格式（mp4/gif/png）。"
                  : `按 ${formatKey("Control+Shift+A")} 截屏或 ${formatKey("Control+Shift+V")} 录屏后将自动归档。`}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          visibleItems.map((item) => {
            const selected = selectMode ? selectedIds.has(item.id) : item.id === activeId;
            const video = isVideoAsset(item);
            const gif = isGifAsset(item);
            const ocrSnippet = extractOcrHitSnippet(item.ocrText, searchQuery);
            const thumbSrc = video ? (item.posterUrl ?? item.imageUrl) : item.imageUrl;

            return (
              <div
                key={item.id}
                className={cn(
                  "group relative flex flex-col rounded-lg border transition-colors",
                  selected
                    ? "border-foreground/50 bg-card shadow-[var(--shadow-card)]"
                    : "border-border bg-background hover:bg-card",
                )}
              >
                <button
                  type="button"
                  onClick={() => (selectMode ? toggleItemSelected(item.id) : onSelectItem(item.id))}
                  className="flex w-full min-w-0 flex-col gap-1.5 p-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {/* Non-cropped Thumbnail */}
                  <div className="relative flex h-20 w-full items-center justify-center overflow-hidden rounded-sm border bg-muted/40">
                    {selectMode ? (
                      <span
                        aria-hidden="true"
                        className={cn(
                          "pointer-events-none absolute top-1.5 right-1.5 z-10 inline-flex size-4 items-center justify-center rounded border transition-colors",
                          selected
                            ? "border-foreground bg-foreground text-background"
                            : "border-border bg-popover/90 text-transparent",
                        )}
                      >
                        <CheckIcon className="size-2.5" strokeWidth={2.5} />
                      </span>
                    ) : null}
                    <img
                      src={thumbSrc}
                      alt={`Capture ${item.width}x${item.height}`}
                      loading="lazy"
                      className="max-h-full max-w-full object-contain"
                    />

                    {/* Tiny status indicators (top-left) */}
                    {item.burnedInRedactions || item.hasAnnotations || item.hasVideoEdits ? (
                      <div className="pointer-events-none absolute top-1 left-1 flex items-center gap-1">
                        {item.burnedInRedactions ? (
                          <span
                            title="已烧录脱敏"
                            className="inline-flex size-4 items-center justify-center rounded-sm border bg-popover text-positive shadow-[var(--shadow-card)]"
                          >
                            <ShieldCheckIcon className="size-2.5" />
                          </span>
                        ) : null}
                        {item.hasAnnotations ? (
                          <span
                            title="包含矢量标注"
                            className="inline-flex size-4 items-center justify-center rounded-sm border bg-popover text-foreground shadow-[var(--shadow-card)]"
                          >
                            <LayersIcon className="size-2.5" />
                          </span>
                        ) : null}
                        {item.hasVideoEdits ? (
                          <span
                            title="包含裁剪编辑"
                            className="inline-flex size-4 items-center justify-center rounded-sm border bg-popover text-foreground shadow-[var(--shadow-card)]"
                          >
                            <ScissorsIcon className="size-2.5" />
                          </span>
                        ) : null}
                      </div>
                    ) : null}

                    {/* 18px Optical Duration Badge for Video / GIF */}
                    {video ? (
                      <span className="pointer-events-none absolute right-1 bottom-1 inline-flex h-[18px] items-center gap-1 rounded-sm bg-optical-pill px-1.5 font-mono text-[10px] leading-none font-medium text-optical-pill-foreground tabular-nums">
                        {gif ? (
                          <span>GIF {formatDurationClock(item.durationMs ?? 0)}</span>
                        ) : (
                          <>
                            <PlayIcon className="size-2.5 shrink-0 fill-current" />
                            <span>{formatDurationClock(item.durationMs ?? 0)}</span>
                          </>
                        )}
                      </span>
                    ) : null}
                  </div>

                  {/* Metadata Row: strict min-w-0 truncate */}
                  <div className="flex w-full min-w-0 items-center justify-between gap-2 font-mono text-[11px] tabular-nums">
                    <span className="min-w-0 truncate text-foreground">
                      {item.width}×{item.height}
                    </span>
                    <span className="shrink-0 whitespace-nowrap text-muted-foreground">
                      {formatCaptureTime(item.createdAt)}
                    </span>
                  </div>

                  {/* OCR Keyword Hit Highlight (monochrome bg-signal-soft) or App Context */}
                  {ocrSnippet ? (
                    <div className="flex w-full min-w-0 items-center gap-1 text-[11px] text-muted-foreground">
                      <ScanTextIcon className="size-3 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 truncate">
                        {ocrSnippet.before}
                        <mark className="rounded-xs bg-signal-soft px-0.5 font-medium text-foreground">
                          {ocrSnippet.match}
                        </mark>
                        {ocrSnippet.after}
                      </span>
                    </div>
                  ) : item.appName ? (
                    <span className="w-full min-w-0 truncate text-[11px] text-muted-foreground">
                      {item.appName}
                    </span>
                  ) : null}
                </button>

                {/* Hover Star & Delete Actions (hidden in multi-select mode) */}
                {!selectMode ? (
                  <div
                    className={cn(
                      "absolute top-2.5 right-2.5 flex items-center gap-0.5 rounded-md border bg-popover p-0.5 shadow-[var(--shadow-card)] transition-opacity",
                      item.starred
                        ? "opacity-100"
                        : "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100",
                    )}
                  >
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            aria-label={item.starred ? "取消星标" : "设为星标"}
                            onClick={(e) => {
                              e.stopPropagation();
                              onToggleStar(item.id);
                            }}
                            className={cn(
                              "size-5",
                              item.starred ? "text-warning" : "text-muted-foreground",
                            )}
                          >
                            <StarIcon className={cn("size-3", item.starred && "fill-current")} />
                          </Button>
                        }
                      />
                      <TooltipContent>{item.starred ? "取消星标" : "星标收藏"}</TooltipContent>
                    </Tooltip>

                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            aria-label={video ? "删除录屏" : "删除截图"}
                            onClick={(e) => {
                              e.stopPropagation();
                              onDeleteItem(item.id);
                            }}
                            className="size-5 text-muted-foreground hover:text-destructive"
                          >
                            <Trash2Icon className="size-3" />
                          </Button>
                        }
                      />
                      <TooltipContent>删除</TooltipContent>
                    </Tooltip>
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>

      {/* Batch Multi-Select Action Bar */}
      {selectMode ? (
        <div className="flex shrink-0 items-center justify-between gap-1.5 border-t border-sidebar-border bg-card px-2.5 py-2 text-[11px]">
          <button
            type="button"
            onClick={handleToggleSelectAllVisible}
            className="text-muted-foreground tabular-nums transition-colors hover:text-foreground"
          >
            {visibleItems.length > 0 && visibleItems.every((item) => selectedIds.has(item.id))
              ? "取消全选"
              : `全选 (${visibleItems.length})`}
          </button>
          <div className="flex items-center gap-1">
            {onBatchExport ? (
              <Button
                size="xs"
                variant="outline"
                disabled={selectedIds.size === 0 || batchBusy}
                onClick={() => void handleRunBatchExport()}
                className="h-6 px-2 text-[11px] tabular-nums"
              >
                <DownloadIcon className="mr-1 size-3" />
                导出{selectedIds.size > 0 ? ` (${selectedIds.size})` : ""}
              </Button>
            ) : null}
            {onBatchDelete ? (
              <Button
                size="xs"
                variant={confirmBatchDelete ? "destructive" : "ghost"}
                disabled={selectedIds.size === 0 || batchBusy}
                onClick={() => void handleRunBatchDelete()}
                className={cn(
                  "h-6 px-2 text-[11px] tabular-nums",
                  !confirmBatchDelete && "text-destructive hover:bg-destructive/10",
                )}
              >
                <Trash2Icon className="mr-1 size-3" />
                {confirmBatchDelete ? `确认删 ${selectedIds.size} 项` : "删除"}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Bottom 28px Recording Disk Quota Bar */}
      <div className="flex h-7 shrink-0 items-center justify-between gap-1.5 border-t border-sidebar-border bg-sidebar px-2.5">
        <div
          className={cn(
            "flex min-w-0 items-center gap-1 font-mono text-[10.5px] tabular-nums",
            quotaWarning ? "text-warning" : "text-muted-foreground",
          )}
          title={
            storageStats
              ? `非星标录屏保留 ${storageStats.recordingRetentionDays} 天或 ${formatByteSizeCompact(storageStats.recordingQuotaBytes)}`
              : "录屏磁盘配额"
          }
        >
          <HardDriveIcon className="size-3 shrink-0" />
          <span className="min-w-0 truncate">
            录屏 {formatByteSizeCompact(storageStats?.recordingBytes ?? 0)} /{" "}
            {formatByteSizeCompact(storageStats?.recordingQuotaBytes ?? 2 * 1024 * 1024 * 1024)}
          </span>
        </div>

        <button
          type="button"
          disabled={pruningRecordings || !onPruneRecordings}
          onClick={() => onPruneRecordings?.()}
          className="inline-flex h-5 shrink-0 items-center gap-1 rounded-sm px-1.5 text-[10.5px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-45"
        >
          {pruningRecordings ? <Spinner className="size-2.5" /> : null}
          <span>清理</span>
        </button>
      </div>
    </aside>
  );
}
