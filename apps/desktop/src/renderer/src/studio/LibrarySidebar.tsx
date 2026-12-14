import {
  Button,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Input,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  cn,
} from "@snap/design";
import {
  ImagesIcon,
  LayersIcon,
  ScanTextIcon,
  SearchIcon,
  ShieldCheckIcon,
  StarIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useMemo, useState } from "react";
import type { CaptureItemSummary } from "../../../shared/ipc";

type FilterMode = "all" | "starred";

export interface LibrarySidebarProps {
  readonly items: readonly CaptureItemSummary[];
  readonly activeId: string | null;
  readonly searchQuery: string;
  readonly onSearchChange: (query: string) => void;
  readonly onSelectItem: (itemId: string) => void;
  readonly onToggleStar: (itemId: string) => void;
  readonly onDeleteItem: (itemId: string) => void;
}

interface OcrSnippet {
  readonly before: string;
  readonly match: string;
  readonly after: string;
}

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
  onSearchChange,
  onSelectItem,
  onToggleStar,
  onDeleteItem,
}: LibrarySidebarProps) {
  const [filter, setFilter] = useState<FilterMode>("all");

  const starredCount = useMemo(
    () => items.reduce((count, item) => (item.starred ? count + 1 : count), 0),
    [items],
  );

  const visibleItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return items.filter((item) => {
      if (filter === "starred" && !item.starred) return false;
      if (!q) return true;
      const haystack = [
        item.ocrText ?? "",
        item.appName ?? "",
        item.windowTitle ?? "",
        `${item.width}x${item.height}`,
        ...item.tags,
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [items, filter, searchQuery]);

  return (
    <aside className="flex w-56 shrink-0 flex-col overflow-hidden border-r border-sidebar-border bg-sidebar text-sidebar-foreground">
      {/* Search + Filter Header */}
      <div className="flex shrink-0 flex-col gap-2 border-b border-sidebar-border p-2.5">
        <div className="relative flex min-w-0 items-center">
          <SearchIcon className="pointer-events-none absolute left-2.5 size-3.5 shrink-0 text-muted-foreground" />
          <Input
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="搜索 OCR 文字或应用..."
            aria-label="搜索捕获库"
            className="h-7 bg-background pr-7 pl-7 text-xs"
          />
          {searchQuery ? (
            <button
              type="button"
              aria-label="清除搜索"
              onClick={() => onSearchChange("")}
              className="absolute right-1.5 inline-flex size-4 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <XIcon className="size-3" />
            </button>
          ) : null}
        </div>

        <div className="flex items-center gap-1 rounded-lg border border-sidebar-border bg-background/60 p-0.5">
          <button
            type="button"
            onClick={() => setFilter("all")}
            className={cn(
              "inline-flex h-6 min-w-0 flex-1 shrink-0 items-center justify-center gap-1 rounded-md px-2 text-xs font-medium whitespace-nowrap transition-colors",
              filter === "all"
                ? "bg-card text-foreground shadow-[var(--shadow-btn-secondary)]"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <span>全部</span>
            <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
              {items.length}
            </span>
          </button>
          <button
            type="button"
            onClick={() => setFilter("starred")}
            className={cn(
              "inline-flex h-6 min-w-0 flex-1 shrink-0 items-center justify-center gap-1 rounded-md px-2 text-xs font-medium whitespace-nowrap transition-colors",
              filter === "starred"
                ? "bg-card text-foreground shadow-[var(--shadow-btn-secondary)]"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <StarIcon className="size-3 shrink-0" />
            <span>星标</span>
            <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
              {starredCount}
            </span>
          </button>
        </div>
      </div>

      {/* Capture Cards List */}
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-2.5">
        {visibleItems.length === 0 ? (
          <Empty className="border bg-background/50 px-3 py-6">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <ImagesIcon className="size-4" />
              </EmptyMedia>
              <EmptyTitle className="text-xs">
                {searchQuery.trim()
                  ? "未找到匹配截图"
                  : filter === "starred"
                    ? "暂无星标截图"
                    : "捕获库为空"}
              </EmptyTitle>
              <EmptyDescription className="text-[11px]">
                {searchQuery.trim()
                  ? "尝试更短的 OCR 关键词或切换过滤条件。"
                  : "捕获后将自动归档为非破坏 .snap 工程。"}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          visibleItems.map((item) => {
            const selected = item.id === activeId;
            const ocrSnippet = extractOcrHitSnippet(item.ocrText, searchQuery);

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
                  onClick={() => onSelectItem(item.id)}
                  className="flex w-full min-w-0 flex-col gap-1.5 p-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {/* Non-cropped Thumbnail */}
                  <div className="relative flex h-20 w-full items-center justify-center overflow-hidden rounded-sm border bg-muted/40">
                    <img
                      src={item.imageUrl}
                      alt={`Capture ${item.width}x${item.height}`}
                      loading="lazy"
                      className="max-h-full max-w-full object-contain"
                    />

                    {/* Tiny status indicators (top-left) */}
                    {item.burnedInRedactions || item.hasAnnotations ? (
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
                      </div>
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

                {/* Hover Star & Delete Actions (sibling to select button to avoid nested buttons) */}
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
                          aria-label="删除截图"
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
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
}
