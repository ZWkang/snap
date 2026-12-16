import {
  ANNOTATION_INKS,
  FRAME_PRESETS,
  VIDEO_CLIP_SPEEDS,
  hasUnexportedPrivacyProtections,
  type CalloutEffectBlock,
  type FramePresetId,
  type InkTokenId,
  type RecordingDefaultEffectsPreset,
  type RedactEffectBlock,
  type SpotlightEffectBlock,
  type VideoAspectRatio,
  type VideoClickRippleStyle,
  type VideoClip,
  type VideoClipSpeed,
  type VideoCursorMode,
  type VideoCursorSmoothing,
  type VideoEffectBlock,
  type VideoExportEstimate,
  type VideoExportPreset,
  type VideoProjectDocument,
  type VideoTelemetryData,
  type ZoomEffectBlock,
} from "@snap/core";
import {
  Button,
  Kbd,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Separator,
  Spinner,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  cn,
} from "@snap/design";
import {
  AlertTriangleIcon,
  ArrowUpRightIcon,
  CameraIcon,
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  DownloadIcon,
  EyeIcon,
  EyeOffIcon,
  FilmIcon,
  FocusIcon,
  FolderOpenIcon,
  GripVerticalIcon,
  ListOrderedIcon,
  MousePointer2Icon,
  PencilIcon,
  RotateCcwIcon,
  ScissorsIcon,
  ShieldCheckIcon,
  SparklesIcon,
  SquareIcon,
  Trash2Icon,
  TypeIcon,
  Volume2Icon,
  VolumeXIcon,
  XIcon,
  ZoomInIcon,
} from "lucide-react";
import type { CSSProperties, DragEvent } from "react";
import type { CaptureItemSummary } from "../../../shared/ipc";
import { formatByteSizeCompact, formatDurationPrecise } from "../lib/format-media";
import type { VideoTimelineSelection } from "./VideoTimelineV2";

export type CalloutQuickKind = "arrow" | "rect" | "text" | "step";

const PRESET_OPTIONS: readonly {
  readonly id: RecordingDefaultEffectsPreset;
  readonly label: string;
}[] = [
  { id: "demo-pro", label: "演示增强" },
  { id: "clean-frame", label: "简洁画框" },
  { id: "raw", label: "纯净原画" },
];

const BACKDROP_OPTIONS: readonly { readonly id: FramePresetId; readonly label: string }[] = [
  { id: "pr-compact", label: "深灰紧凑" },
  { id: "presentation-16-9", label: "16:9 演示" },
  { id: "light-card", label: "浅色卡片" },
  { id: "none", label: "无画框" },
];

const ASPECT_OPTIONS: readonly { readonly id: VideoAspectRatio; readonly label: string }[] = [
  { id: "auto", label: "原比例" },
  { id: "16:9", label: "16:9" },
  { id: "4:3", label: "4:3" },
  { id: "1:1", label: "1:1" },
];

const CURSOR_MODES: readonly {
  readonly id: VideoCursorMode;
  readonly label: string;
  readonly pillLabel: string;
}[] = [
  { id: "enhanced", label: "平滑增强", pillLabel: "光标增强" },
  { id: "native-position", label: "原样坐标", pillLabel: "原样光标" },
  { id: "hidden", label: "隐藏", pillLabel: "隐藏光标" },
];

const EXPORT_PRESET_SEGMENTS: readonly {
  readonly id: VideoExportPreset;
  readonly label: string;
  readonly shortLabel: string;
  readonly subtitle: string;
}[] = [
  {
    id: "mp4-original",
    label: "原画 MP4",
    shortLabel: "MP4 原画",
    subtitle: "原生分辨率 · 硬件编码",
  },
  {
    id: "mp4-pr-10mb",
    label: "PR <10M",
    shortLabel: "PR <10M",
    subtitle: "自动平衡码率适配 GitHub",
  },
  {
    id: "gif-compact",
    label: "动图 GIF",
    shortLabel: "GIF",
    subtitle: "≤720px · 10fps · 上限 30s",
  },
];

function SegmentedRow<T extends string | number>({
  options,
  value,
  onChange,
  ariaLabel,
  disabledIds,
}: {
  readonly options: readonly { readonly id: T; readonly label: string }[];
  readonly value: T;
  readonly onChange: (next: T) => void;
  readonly ariaLabel: string;
  readonly disabledIds?: ReadonlySet<T>;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className="grid gap-1 rounded-lg border border-border bg-muted p-0.5"
      style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
    >
      {options.map((opt) => {
        const active = opt.id === value;
        const disabled = disabledIds?.has(opt.id) ?? false;
        return (
          <button
            key={String(opt.id)}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={disabled}
            onClick={() => onChange(opt.id)}
            className={cn(
              "h-6 truncate rounded-md px-1 text-[11px] font-medium transition-colors disabled:pointer-events-none disabled:opacity-40",
              active
                ? "bg-card text-foreground shadow-[var(--shadow-btn-secondary)]"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Top Header Center Slot · 3 Quiet Global Style Popovers (Option A)         */
/* -------------------------------------------------------------------------- */

export interface VideoHeaderCenterControlsProps {
  readonly doc: VideoProjectDocument;
  readonly telemetry: VideoTelemetryData;
  readonly isGif: boolean;
  readonly hasAudio: boolean;
  readonly onApplyPreset: (preset: RecordingDefaultEffectsPreset) => void;
  readonly onChangeBackdrop: (preset: FramePresetId) => void;
  readonly onChangeAspectRatio: (ratio: VideoAspectRatio) => void;
  readonly onUpdateCursor: (
    patch: Partial<{
      readonly mode: VideoCursorMode;
      readonly scale: number;
      readonly smoothing: VideoCursorSmoothing;
      readonly clickRipple: VideoClickRippleStyle;
      readonly autoHideIdleMs: number;
    }>,
  ) => void;
  readonly onRegenerateAutoZoom: () => void;
  readonly onToggleGlobalMute: () => void;
}

export function VideoHeaderCenterControls({
  doc,
  telemetry,
  isGif,
  hasAudio,
  onApplyPreset,
  onChangeBackdrop,
  onChangeAspectRatio,
  onUpdateCursor,
  onRegenerateAutoZoom,
  onToggleGlobalMute,
}: VideoHeaderCenterControlsProps) {
  if (isGif) {
    return null;
  }

  const presetLabel =
    PRESET_OPTIONS.find((p) => p.id === doc.globalEffects.preset)?.label ?? "演示增强";
  const cursorLabel =
    CURSOR_MODES.find((c) => c.id === doc.globalEffects.cursor.mode)?.pillLabel ?? "光标增强";
  const hasTelemetryEvents = telemetry.clicks.length > 0 || telemetry.marks.length > 0;

  return (
    <div
      className="flex h-7.5 max-w-full items-center gap-0.5 rounded-lg border bg-background px-1 whitespace-nowrap"
      style={{ WebkitAppRegion: "no-drag" } as CSSProperties}
    >
      {/* 1. Style / Frame / Aspect Ratio Popover */}
      <Popover>
        <PopoverTrigger
          render={
            <button
              type="button"
              className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-[11.5px] font-medium text-foreground transition-colors hover:bg-muted data-[popup-open]:bg-secondary"
              title="画面风格、展示画框与输出画幅"
            >
              <SparklesIcon className="size-3 shrink-0 text-muted-foreground" />
              <span>{presetLabel}</span>
              <ChevronDownIcon className="size-3 shrink-0 text-muted-foreground" />
            </button>
          }
        />
        <PopoverContent align="center" sideOffset={8} className="w-64 gap-3 p-3 text-xs">
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-foreground">整体风格</span>
              {hasTelemetryEvents ? (
                <button
                  type="button"
                  onClick={onRegenerateAutoZoom}
                  className="inline-flex items-center gap-1 text-[10.5px] text-muted-foreground transition-colors hover:text-foreground"
                  title="按录制的点击和标记重新生成自动缩放段"
                >
                  <SparklesIcon className="size-3" />
                  <span>重算点击缩放</span>
                </button>
              ) : null}
            </div>
            <SegmentedRow
              ariaLabel="整体风格预设"
              options={PRESET_OPTIONS}
              value={doc.globalEffects.preset}
              onChange={onApplyPreset}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="font-medium text-foreground">展示画框</span>
            <div className="grid grid-cols-2 gap-1.5">
              {BACKDROP_OPTIONS.map((opt) => {
                const active = doc.globalEffects.backdrop.preset === opt.id;
                const spec = FRAME_PRESETS[opt.id];
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => onChangeBackdrop(opt.id)}
                    className={cn(
                      "flex h-6.5 items-center gap-1.5 rounded-md border px-2 text-[11px] font-medium transition-colors",
                      active
                        ? "border-foreground/40 bg-secondary text-foreground"
                        : "border-border bg-background/50 text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <span
                      className="size-3 shrink-0 rounded-sm border border-border"
                      style={{
                        background:
                          spec.background === "transparent"
                            ? "repeating-conic-gradient(#52525b 0% 25%, #27272a 0% 50%) 50% / 6px 6px"
                            : spec.background,
                      }}
                    />
                    <span className="truncate">{opt.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="font-medium text-foreground">输出画幅</span>
            <SegmentedRow
              ariaLabel="输出画幅比例"
              options={ASPECT_OPTIONS}
              value={doc.globalEffects.aspectRatio}
              onChange={onChangeAspectRatio}
            />
          </div>
        </PopoverContent>
      </Popover>

      <Separator orientation="vertical" className="mx-0.5 h-3.5" />

      {/* 2. Cursor & Click Feedback Popover (Progressive Disclosure) */}
      <Popover>
        <PopoverTrigger
          render={
            <button
              type="button"
              className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-[11.5px] font-medium text-foreground transition-colors hover:bg-muted data-[popup-open]:bg-secondary"
              title="矢量光标与点击反馈"
            >
              <MousePointer2Icon className="size-3 shrink-0 text-muted-foreground" />
              <span>{cursorLabel}</span>
              <ChevronDownIcon className="size-3 shrink-0 text-muted-foreground" />
            </button>
          }
        />
        <PopoverContent align="center" sideOffset={8} className="w-64 gap-2.5 p-3 text-xs">
          <div className="flex flex-col gap-1.5">
            <span className="font-medium text-foreground">光标模式</span>
            <SegmentedRow
              ariaLabel="光标模式"
              options={CURSOR_MODES}
              value={doc.globalEffects.cursor.mode}
              onChange={(mode) => onUpdateCursor({ mode })}
            />
          </div>

          {doc.globalEffects.cursor.mode === "enhanced" ? (
            <>
              <div className="flex flex-col gap-1">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-muted-foreground">光标缩放</span>
                  <span className="font-mono text-foreground tabular-nums">
                    {doc.globalEffects.cursor.scale.toFixed(2)}×
                  </span>
                </div>
                <input
                  type="range"
                  min={1}
                  max={2}
                  step={0.05}
                  value={doc.globalEffects.cursor.scale}
                  onChange={(e) => onUpdateCursor({ scale: Number(e.target.value) })}
                  className="h-1 w-full cursor-pointer accent-foreground"
                />
              </div>

              <div className="flex flex-col gap-1">
                <span className="text-[11px] text-muted-foreground">路径平滑</span>
                <SegmentedRow
                  ariaLabel="光标平滑模式"
                  options={[
                    { id: "gentle", label: "柔和" },
                    { id: "snappy", label: "干脆" },
                    { id: "none", label: "关闭" },
                  ]}
                  value={doc.globalEffects.cursor.smoothing}
                  onChange={(smoothing) => onUpdateCursor({ smoothing })}
                />
              </div>

              <div className="flex flex-col gap-1">
                <span className="text-[11px] text-muted-foreground">点击波纹</span>
                <SegmentedRow
                  ariaLabel="点击波纹样式"
                  options={[
                    { id: "ring", label: "光环" },
                    { id: "pulse", label: "脉冲" },
                    { id: "none", label: "关闭" },
                  ]}
                  value={doc.globalEffects.cursor.clickRipple}
                  onChange={(clickRipple) => onUpdateCursor({ clickRipple })}
                />
              </div>

              <button
                type="button"
                role="switch"
                aria-checked={doc.globalEffects.cursor.autoHideIdleMs > 0}
                onClick={() =>
                  onUpdateCursor({
                    autoHideIdleMs: doc.globalEffects.cursor.autoHideIdleMs > 0 ? 0 : 2500,
                  })
                }
                className="flex items-center justify-between rounded-md border border-border bg-background/40 px-2 py-1.5 text-[11px] hover:bg-muted"
              >
                <span className="text-foreground">静止 2.5s 自动淡出光标</span>
                <span
                  className={cn(
                    "inline-flex size-4 items-center justify-center rounded border",
                    doc.globalEffects.cursor.autoHideIdleMs > 0
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-muted text-transparent",
                  )}
                >
                  <CheckIcon className="size-3" />
                </span>
              </button>
            </>
          ) : null}
        </PopoverContent>
      </Popover>

      {/* 3. Global Mute Toggle (Only when audio exists) */}
      {hasAudio ? (
        <>
          <Separator orientation="vertical" className="mx-0.5 h-3.5" />
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-label={doc.audio.mute ? "取消全局静音" : "全局静音"}
                  aria-pressed={doc.audio.mute}
                  onClick={onToggleGlobalMute}
                  className={cn(
                    "inline-flex size-6 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-muted",
                    doc.audio.mute
                      ? "text-destructive"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {doc.audio.mute ? (
                    <VolumeXIcon className="size-3.5" />
                  ) : (
                    <Volume2Icon className="size-3.5" />
                  )}
                </button>
              }
            />
            <TooltipContent>
              <span>{doc.audio.mute ? "取消全局静音" : "全局静音"}</span>
              <Kbd>M</Kbd>
            </TooltipContent>
          </Tooltip>
        </>
      ) : null}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Top Header Right Slot · Unified Delivery Menu + Single Primary CTA        */
/* -------------------------------------------------------------------------- */

export interface VideoHeaderRightControlsProps {
  readonly item: CaptureItemSummary;
  readonly doc: VideoProjectDocument;
  readonly prEstimate: VideoExportEstimate;
  readonly originalEstimate: VideoExportEstimate;
  readonly gifEstimate: VideoExportEstimate;
  readonly needsExportSync: boolean;
  readonly exportJob: {
    readonly jobId: string;
    readonly preset: VideoExportPreset;
    readonly progress: number;
    readonly stage?: string;
  } | null;
  readonly copiedFlash: boolean;
  readonly extractingFrame: boolean;
  readonly retaking: boolean;
  readonly onChangeExportPreset: (preset: VideoExportPreset) => void;
  readonly onExport: (mode: "copy" | "save") => void;
  readonly onCancelExport: () => void;
  readonly onDragDeliveryStart: (e: DragEvent<HTMLDivElement>) => void;
  readonly onExtractFrame: () => void;
  readonly onRevealInFinder: () => void;
  readonly onRetake: () => void;
  readonly onResetAll: () => void;
}

export function VideoHeaderRightControls({
  item,
  doc,
  prEstimate,
  originalEstimate,
  gifEstimate,
  needsExportSync,
  exportJob,
  copiedFlash,
  extractingFrame,
  retaking,
  onChangeExportPreset,
  onExport,
  onCancelExport,
  onDragDeliveryStart,
  onExtractFrame,
  onRevealInFinder,
  onRetake,
  onResetAll,
}: VideoHeaderRightControlsProps) {
  const hasPrivacyProtections = hasUnexportedPrivacyProtections(doc);
  const activeEstimate =
    doc.exportPreset === "mp4-pr-10mb"
      ? prEstimate
      : doc.exportPreset === "gif-compact"
        ? gifEstimate
        : originalEstimate;
  const activeSpecMeta =
    EXPORT_PRESET_SEGMENTS.find((s) => s.id === doc.exportPreset) ?? EXPORT_PRESET_SEGMENTS[0]!;
  const disabledPresets = gifEstimate.gifTooLong
    ? new Set<VideoExportPreset>(["gif-compact"])
    : undefined;
  const primaryBlocked = doc.exportPreset === "gif-compact" && activeEstimate.gifTooLong;

  return (
    <div className="flex shrink-0 items-center gap-1.5">
      {/* Export Spec & Delivery Menu Popover */}
      <Popover>
        <PopoverTrigger
          render={
            <Button
              size="xs"
              variant="outline"
              className="h-7 gap-1 px-2 font-mono text-[11px] tabular-nums"
              title="导出规格、拖拽交付与更多操作"
            >
              <span>{activeSpecMeta.shortLabel}</span>
              <span className="hidden text-muted-foreground min-[960px]:inline">
                · {formatByteSizeCompact(activeEstimate.estimatedBytes)}
              </span>
              <ChevronDownIcon className="size-3 text-muted-foreground" />
            </Button>
          }
        />
        <PopoverContent align="end" sideOffset={8} className="w-64 gap-2.5 p-2.5 text-xs">
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <span className="font-medium text-foreground">导出规格</span>
              <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                约 {formatByteSizeCompact(activeEstimate.estimatedBytes)}
              </span>
            </div>
            <SegmentedRow
              ariaLabel="导出规格"
              options={EXPORT_PRESET_SEGMENTS}
              value={doc.exportPreset}
              onChange={onChangeExportPreset}
              disabledIds={disabledPresets}
            />
            <span className="text-[10px] text-muted-foreground">{activeSpecMeta.subtitle}</span>
            {doc.exportPreset === "gif-compact" && gifEstimate.gifWarnLong ? (
              <div className="flex items-start gap-1.5 rounded-md bg-warning/10 px-2 py-1.5 text-[10px] text-warning">
                <AlertTriangleIcon className="mt-0.5 size-3 shrink-0" />
                <span>
                  {gifEstimate.gifTooLong
                    ? "有效时长超过 30 秒，请拆删片段或提速后再导出 GIF。"
                    : "超过 15 秒的动图文件较大，可提速或改用 PR 压缩。"}
                </span>
              </div>
            ) : null}
          </div>

          {/* Privacy-guarded Drag-out Delivery Strip */}
          {needsExportSync ? (
            <button
              type="button"
              disabled={Boolean(exportJob) || primaryBlocked}
              onClick={() => onExport("copy")}
              className={cn(
                "flex items-center gap-2 rounded-lg border border-dashed p-2 text-left transition-colors hover:bg-muted/60 disabled:opacity-50",
                hasPrivacyProtections
                  ? "border-warning/60 bg-warning/5"
                  : "border-border bg-background/40",
              )}
            >
              <ShieldCheckIcon
                className={cn(
                  "size-3.5 shrink-0",
                  hasPrivacyProtections ? "text-warning" : "text-muted-foreground",
                )}
              />
              <div className="flex min-w-0 flex-col">
                <span className="text-[11px] font-medium text-foreground">
                  {hasPrivacyProtections ? "含隐私遮罩/删减 · 先合成" : "点此合成后解锁文件拖出"}
                </span>
                <span className="text-[10px] text-muted-foreground">
                  合成完成自动复制并可拖入 GitHub / Slack
                </span>
              </div>
            </button>
          ) : (
            <div
              draggable
              onDragStart={onDragDeliveryStart}
              className="flex cursor-grab items-center gap-2 rounded-lg border border-border bg-background/60 p-2 transition-colors hover:border-foreground/40 active:cursor-grabbing"
            >
              <GripVerticalIcon className="size-3.5 shrink-0 text-muted-foreground" />
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-[11px] font-medium text-foreground">
                  拖出成片到 GitHub / Slack / 访达
                </span>
                <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                  {formatDurationPrecise(activeEstimate.effectiveDurationMs)} ·{" "}
                  {formatByteSizeCompact(activeEstimate.estimatedBytes)}
                </span>
              </div>
            </div>
          )}

          <Separator />

          {/* Secondary Delivery Actions */}
          <div className="flex flex-col gap-0.5">
            <button
              type="button"
              disabled={Boolean(exportJob)}
              onClick={() => onExport("save")}
              className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-[11.5px] text-foreground transition-colors hover:bg-muted disabled:opacity-45"
            >
              <span className="inline-flex items-center gap-2">
                <DownloadIcon className="size-3.5 text-muted-foreground" />
                <span>另存为文件</span>
              </span>
              <Kbd>⌘S</Kbd>
            </button>
            <button
              type="button"
              disabled={extractingFrame}
              onClick={onExtractFrame}
              className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-[11.5px] text-foreground transition-colors hover:bg-muted disabled:opacity-45"
            >
              <span className="inline-flex items-center gap-2">
                <CameraIcon className="size-3.5 text-muted-foreground" />
                <span>{extractingFrame ? "抽帧中…" : "抽取当前帧精修"}</span>
              </span>
              <Kbd>F</Kbd>
            </button>
            <button
              type="button"
              onClick={onRevealInFinder}
              className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-[11.5px] text-foreground transition-colors hover:bg-muted"
            >
              <span className="inline-flex items-center gap-2">
                <FolderOpenIcon className="size-3.5 text-muted-foreground" />
                <span>在访达中显示</span>
              </span>
            </button>
            {item.recordingTarget ? (
              <button
                type="button"
                disabled={retaking}
                onClick={onRetake}
                className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-[11.5px] text-foreground transition-colors hover:bg-muted disabled:opacity-45"
              >
                <span className="inline-flex items-center gap-2">
                  <RotateCcwIcon className="size-3.5 text-muted-foreground" />
                  <span>{retaking ? "准备重录…" : "重录同一区域"}</span>
                </span>
              </button>
            ) : null}
          </div>

          <Separator />

          <button
            type="button"
            onClick={onResetAll}
            className="flex w-full items-center justify-center rounded-md px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-destructive"
          >
            重置全部剪辑与特效
          </button>
        </PopoverContent>
      </Popover>

      {/* Single Primary CTA (or live export progress pill) */}
      {exportJob ? (
        <div className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border bg-secondary px-2 text-[11px] font-medium text-foreground">
          <Spinner className="size-3" />
          <span className="font-mono tabular-nums">{Math.round(exportJob.progress * 100)}%</span>
          <button
            type="button"
            onClick={onCancelExport}
            aria-label="取消导出"
            title="取消导出"
            className="inline-flex size-4 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <XIcon className="size-3" />
          </button>
        </div>
      ) : (
        <Button
          size="xs"
          className="h-7 gap-1.5 px-2.5 text-xs font-medium"
          disabled={primaryBlocked}
          onClick={() => onExport("copy")}
        >
          {copiedFlash ? (
            <>
              <CheckIcon className="size-3.5" />
              <span>已复制</span>
            </>
          ) : (
            <>
              <CopyIcon className="size-3.5" />
              <span>复制成片</span>
              <Kbd className="bg-primary-foreground/15 text-primary-foreground">⌘C</Kbd>
            </>
          )}
        </Button>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  On-Demand Contextual Right Drawer (248px · Hidden when nothing selected)  */
/* -------------------------------------------------------------------------- */

export interface VideoInspectorPanelProps {
  readonly doc: VideoProjectDocument;
  readonly selection: VideoTimelineSelection;
  readonly hasAudio: boolean;
  readonly calloutToolKind: CalloutQuickKind;
  readonly onClose: () => void;
  readonly onSplitAtPlayhead: () => void;
  readonly onAddCalloutKind: (kind: CalloutQuickKind) => void;
  readonly onUpdateClip: (
    clipId: string,
    patch: {
      readonly speed?: VideoClipSpeed;
      readonly mute?: boolean;
      readonly transitionIn?: "none" | "fade";
    },
  ) => void;
  readonly onDeleteClip: (clipId: string) => void;
  readonly onUpdateEffect: (
    effectId: string,
    updater: (effect: VideoEffectBlock) => VideoEffectBlock,
  ) => void;
  readonly onDeleteEffect: (effectId: string) => void;
}

export function VideoInspectorPanel({
  doc,
  selection,
  hasAudio,
  calloutToolKind,
  onClose,
  onSplitAtPlayhead,
  onAddCalloutKind,
  onUpdateClip,
  onDeleteClip,
  onUpdateEffect,
  onDeleteEffect,
}: VideoInspectorPanelProps) {
  const selectedClip: VideoClip | null =
    selection.kind === "clip" ? (doc.clips.find((c) => c.id === selection.clipId) ?? null) : null;
  const selectedEffect: VideoEffectBlock | null =
    selection.kind === "effect"
      ? (doc.effects.find((e) => e.id === selection.effectId) ?? null)
      : null;

  // Option A: Zero right sidebar when viewing the whole video; drawer opens ONLY on Clip/Effect selection.
  if (!selectedClip && !selectedEffect) {
    return null;
  }

  const clipIndex = selectedClip ? doc.clips.findIndex((c) => c.id === selectedClip.id) : -1;
  const canDelete = selectedEffect ? true : doc.clips.length > 1;

  const headerTitle = selectedEffect
    ? selectedEffect.kind === "zoom"
      ? "镜头缩放"
      : selectedEffect.kind === "redact"
        ? "隐私遮罩"
        : selectedEffect.kind === "spotlight"
          ? "聚光聚焦"
          : "矢量标注"
    : `视频片段 ${clipIndex >= 0 ? clipIndex + 1 : ""}`.trim();

  const HeaderIcon = selectedEffect
    ? selectedEffect.kind === "zoom"
      ? ZoomInIcon
      : selectedEffect.kind === "redact"
        ? EyeOffIcon
        : selectedEffect.kind === "spotlight"
          ? FocusIcon
          : PencilIcon
    : FilmIcon;

  return (
    <aside
      aria-label="选中项属性抽屉"
      className="flex w-[248px] shrink-0 flex-col overflow-hidden border-l bg-card"
    >
      {/* Crisp Contextual Drawer Header */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b px-3">
        <div className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-foreground">
          <HeaderIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate">{headerTitle}</span>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {selectedEffect ? (
            <Button
              size="icon-xs"
              variant="ghost"
              className="size-6"
              title={selectedEffect.enabled ? "暂时停用此特效" : "启用此特效"}
              aria-label={selectedEffect.enabled ? "暂时停用此特效" : "启用此特效"}
              onClick={() =>
                onUpdateEffect(selectedEffect.id, (prev) => ({ ...prev, enabled: !prev.enabled }))
              }
            >
              {selectedEffect.enabled ? (
                <EyeIcon className="size-3.5" />
              ) : (
                <EyeOffIcon className="size-3.5 text-muted-foreground" />
              )}
            </Button>
          ) : null}
          {canDelete ? (
            <Button
              size="icon-xs"
              variant="ghost"
              className="size-6 text-muted-foreground hover:text-destructive"
              title="删除选中项 (Delete)"
              aria-label="删除选中项"
              onClick={() => {
                if (selectedEffect) {
                  onDeleteEffect(selectedEffect.id);
                } else if (selectedClip) {
                  onDeleteClip(selectedClip.id);
                }
              }}
            >
              <Trash2Icon className="size-3.5" />
            </Button>
          ) : null}
          <Button
            size="icon-xs"
            variant="ghost"
            className="size-6 text-muted-foreground hover:text-foreground"
            title="收起面板 (Esc)"
            aria-label="收起面板"
            onClick={onClose}
          >
            <XIcon className="size-3.5" />
          </Button>
        </div>
      </div>

      {/* Focused Drawer Body */}
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-x-hidden overflow-y-auto p-3 text-xs [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {selectedEffect ? (
          <>
            <div className="flex items-center justify-between rounded-md border border-border bg-background/50 px-2.5 py-1.5 font-mono text-[10.5px] text-muted-foreground tabular-nums">
              <span>作用区间</span>
              <span className="text-foreground">
                {formatDurationPrecise(selectedEffect.sourceStartMs)} –{" "}
                {formatDurationPrecise(selectedEffect.sourceEndMs)}
              </span>
            </div>

            {selectedEffect.kind === "zoom" ? (
              <ZoomInspectorBody
                effect={selectedEffect}
                onUpdate={(updater) => onUpdateEffect(selectedEffect.id, updater)}
              />
            ) : selectedEffect.kind === "redact" ? (
              <RedactInspectorBody
                effect={selectedEffect}
                onUpdate={(updater) => onUpdateEffect(selectedEffect.id, updater)}
              />
            ) : selectedEffect.kind === "spotlight" ? (
              <SpotlightInspectorBody
                effect={selectedEffect}
                onUpdate={(updater) => onUpdateEffect(selectedEffect.id, updater)}
              />
            ) : (
              <CalloutInspectorBody
                effect={selectedEffect}
                calloutToolKind={calloutToolKind}
                onAddCalloutKind={onAddCalloutKind}
                onUpdate={(updater) => onUpdateEffect(selectedEffect.id, updater)}
              />
            )}
          </>
        ) : selectedClip ? (
          <ClipBlockInspector
            clip={selectedClip}
            hasAudio={hasAudio}
            onSplit={onSplitAtPlayhead}
            onUpdate={(patch) => onUpdateClip(selectedClip.id, patch)}
          />
        ) : null}
      </div>
    </aside>
  );
}

function ClipBlockInspector({
  clip,
  hasAudio,
  onSplit,
  onUpdate,
}: {
  readonly clip: VideoClip;
  readonly hasAudio: boolean;
  readonly onSplit: () => void;
  readonly onUpdate: (patch: {
    readonly speed?: VideoClipSpeed;
    readonly mute?: boolean;
    readonly transitionIn?: "none" | "fade";
  }) => void;
}) {
  const srcDur = Math.max(0, clip.sourceEndMs - clip.sourceStartMs);
  const effectiveDur = Math.round(srcDur / clip.speed);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between rounded-md border border-border bg-background/50 px-2.5 py-1.5 font-mono text-[10.5px] text-muted-foreground tabular-nums">
        <span>
          {formatDurationPrecise(clip.sourceStartMs)} – {formatDurationPrecise(clip.sourceEndMs)}
        </span>
        <span className="text-foreground">成片 {formatDurationPrecise(effectiveDur)}</span>
      </div>

      <div className="flex flex-col gap-1.5">
        <span className="font-medium text-foreground">片段倍速</span>
        <SegmentedRow
          ariaLabel="视频片段倍速"
          options={VIDEO_CLIP_SPEEDS.map((s) => ({ id: s, label: `${s}×` }))}
          value={clip.speed}
          onChange={(speed) => onUpdate({ speed })}
        />
      </div>

      {hasAudio ? (
        <button
          type="button"
          role="switch"
          aria-checked={clip.mute}
          onClick={() => onUpdate({ mute: !clip.mute })}
          className="flex items-center justify-between rounded-md border border-border bg-background/40 px-2.5 py-1.5 text-[11px] hover:bg-muted"
        >
          <span className="text-foreground">此片段静音</span>
          <span className="font-mono text-[10px] text-muted-foreground">
            {clip.mute ? "已静音" : "有声"}
          </span>
        </button>
      ) : null}

      <button
        type="button"
        role="switch"
        aria-checked={clip.transitionIn === "fade"}
        onClick={() => onUpdate({ transitionIn: clip.transitionIn === "fade" ? "none" : "fade" })}
        className="flex items-center justify-between rounded-md border border-border bg-background/40 px-2.5 py-1.5 text-[11px] hover:bg-muted"
      >
        <span className="text-foreground">片段开头轻柔淡入</span>
        <span className="font-mono text-[10px] text-muted-foreground">
          {clip.transitionIn === "fade" ? "开启" : "关闭"}
        </span>
      </button>

      <Separator />

      <Button
        size="xs"
        variant="outline"
        className="h-7 w-full gap-1.5 text-[11px]"
        onClick={onSplit}
      >
        <ScissorsIcon className="size-3" />
        <span>在播放头拆分</span>
        <Kbd>B</Kbd>
      </Button>
    </div>
  );
}

function ZoomInspectorBody({
  effect,
  onUpdate,
}: {
  readonly effect: ZoomEffectBlock;
  readonly onUpdate: (updater: (prev: VideoEffectBlock) => VideoEffectBlock) => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between text-[11px]">
          <span className="text-muted-foreground">放大倍率</span>
          <span className="font-mono text-foreground tabular-nums">{effect.scale.toFixed(2)}×</span>
        </div>
        <input
          type="range"
          min={1.2}
          max={3.0}
          step={0.05}
          value={effect.scale}
          onChange={(e) => {
            const scale = Number(e.target.value);
            onUpdate((prev) => (prev.kind === "zoom" ? { ...prev, scale } : prev));
          }}
          className="h-1 w-full cursor-pointer accent-foreground"
        />
      </div>

      <div className="flex flex-col gap-1">
        <span className="text-[11px] text-muted-foreground">追踪焦点</span>
        <SegmentedRow
          ariaLabel="镜头焦点模式"
          options={[
            { id: "fixed-point", label: "固定焦点" },
            { id: "follow-cursor", label: "跟随光标" },
          ]}
          value={effect.focusMode}
          onChange={(focusMode) =>
            onUpdate((prev) => (prev.kind === "zoom" ? { ...prev, focusMode } : prev))
          }
        />
      </div>

      <div className="flex flex-col gap-1">
        <span className="text-[11px] text-muted-foreground">推拉缓动</span>
        <SegmentedRow
          ariaLabel="缩放缓动曲线"
          options={[
            { id: "smooth", label: "柔和电影" },
            { id: "snappy", label: "利落干脆" },
          ]}
          value={effect.easing}
          onChange={(easing) =>
            onUpdate((prev) => (prev.kind === "zoom" ? { ...prev, easing } : prev))
          }
        />
      </div>

      <p className="text-[10.5px] leading-relaxed text-muted-foreground">
        在视频画面直接点击或拖拽白色准星即可重设焦点；边缘自动防黑边夹紧。
      </p>
    </div>
  );
}

function RedactInspectorBody({
  effect,
  onUpdate,
}: {
  readonly effect: RedactEffectBlock;
  readonly onUpdate: (updater: (prev: VideoEffectBlock) => VideoEffectBlock) => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <span className="text-[11px] text-muted-foreground">脱敏方式</span>
        <SegmentedRow
          ariaLabel="脱敏遮罩方式"
          options={[
            { id: "blur", label: "高斯模糊" },
            { id: "mosaic", label: "马赛克" },
            { id: "solid", label: "实心遮挡" },
          ]}
          value={effect.mode}
          onChange={(mode) =>
            onUpdate((prev) => (prev.kind === "redact" ? { ...prev, mode } : prev))
          }
        />
      </div>

      {effect.mode !== "solid" ? (
        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between text-[11px]">
            <span className="text-muted-foreground">
              {effect.mode === "mosaic" ? "像素块粒度" : "模糊强度"}
            </span>
            <span className="font-mono text-foreground tabular-nums">{effect.intensity}px</span>
          </div>
          <input
            type="range"
            min={6}
            max={36}
            step={1}
            value={effect.intensity}
            onChange={(e) => {
              const intensity = Number(e.target.value);
              onUpdate((prev) => (prev.kind === "redact" ? { ...prev, intensity } : prev));
            }}
            className="h-1 w-full cursor-pointer accent-foreground"
          />
        </div>
      ) : null}

      <p className="text-[10.5px] leading-relaxed text-muted-foreground">
        遮罩锚定源视频坐标，随镜头缩放严密跟随；在画面拖拽虚线框或四角可实时调整。
      </p>
    </div>
  );
}

function SpotlightInspectorBody({
  effect,
  onUpdate,
}: {
  readonly effect: SpotlightEffectBlock;
  readonly onUpdate: (updater: (prev: VideoEffectBlock) => VideoEffectBlock) => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between text-[11px]">
          <span className="text-muted-foreground">暗角压暗</span>
          <span className="font-mono text-foreground tabular-nums">
            {Math.round(effect.dimOpacity * 100)}%
          </span>
        </div>
        <input
          type="range"
          min={0.2}
          max={0.85}
          step={0.05}
          value={effect.dimOpacity}
          onChange={(e) => {
            const dimOpacity = Number(e.target.value);
            onUpdate((prev) => (prev.kind === "spotlight" ? { ...prev, dimOpacity } : prev));
          }}
          className="h-1 w-full cursor-pointer accent-foreground"
        />
      </div>

      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between text-[11px]">
          <span className="text-muted-foreground">镂空圆角</span>
          <span className="font-mono text-foreground tabular-nums">{effect.radius}px</span>
        </div>
        <input
          type="range"
          min={0}
          max={28}
          step={2}
          value={effect.radius}
          onChange={(e) => {
            const radius = Number(e.target.value);
            onUpdate((prev) => (prev.kind === "spotlight" ? { ...prev, radius } : prev));
          }}
          className="h-1 w-full cursor-pointer accent-foreground"
        />
      </div>
    </div>
  );
}

const CALLOUT_QUICK_TOOLS: readonly {
  readonly id: CalloutQuickKind;
  readonly label: string;
  readonly icon: typeof ArrowUpRightIcon;
}[] = [
  { id: "arrow", label: "箭头", icon: ArrowUpRightIcon },
  { id: "rect", label: "方框", icon: SquareIcon },
  { id: "text", label: "文字", icon: TypeIcon },
  { id: "step", label: "步骤", icon: ListOrderedIcon },
];

function CalloutInspectorBody({
  effect,
  calloutToolKind,
  onAddCalloutKind,
  onUpdate,
}: {
  readonly effect: CalloutEffectBlock;
  readonly calloutToolKind: CalloutQuickKind;
  readonly onAddCalloutKind: (kind: CalloutQuickKind) => void;
  readonly onUpdate: (updater: (prev: VideoEffectBlock) => VideoEffectBlock) => void;
}) {
  const ann = effect.annotation;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <span className="text-[11px] text-muted-foreground">快速新建标注</span>
        <div className="grid grid-cols-4 gap-1 rounded-lg border border-border bg-muted p-0.5">
          {CALLOUT_QUICK_TOOLS.map((tool) => {
            const Icon = tool.icon;
            const active = calloutToolKind === tool.id;
            return (
              <button
                key={tool.id}
                type="button"
                onClick={() => onAddCalloutKind(tool.id)}
                className={cn(
                  "inline-flex h-6 items-center justify-center gap-0.5 rounded-md text-[10.5px] font-medium transition-colors",
                  active
                    ? "bg-card text-foreground shadow-[var(--shadow-btn-secondary)]"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <Icon className="size-3 shrink-0" />
                <span>{tool.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        <span className="text-[11px] text-muted-foreground">标注墨水色</span>
        <div className="flex items-center gap-1.5">
          {ANNOTATION_INKS.map((ink) => {
            const active = ann.ink === ink.id;
            return (
              <button
                key={ink.id}
                type="button"
                title={ink.label}
                aria-label={ink.label}
                onClick={() =>
                  onUpdate((prev) =>
                    prev.kind === "callout"
                      ? { ...prev, annotation: { ...prev.annotation, ink: ink.id as InkTokenId } }
                      : prev,
                  )
                }
                className={cn(
                  "size-5 rounded-full border transition-transform",
                  active
                    ? "scale-110 ring-2 ring-foreground ring-offset-1 ring-offset-card"
                    : "border-border",
                )}
                style={{ backgroundColor: ink.hex }}
              />
            );
          })}
        </div>
      </div>

      {ann.type === "text" ? (
        <div className="flex flex-col gap-1">
          <span className="text-[11px] text-muted-foreground">注释内容</span>
          <input
            type="text"
            value={ann.text}
            onChange={(e) => {
              const text = e.target.value;
              onUpdate((prev) =>
                prev.kind === "callout" && prev.annotation.type === "text"
                  ? { ...prev, annotation: { ...prev.annotation, text } }
                  : prev,
              );
            }}
            className="h-7 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-foreground"
          />
        </div>
      ) : null}

      {ann.type === "step" ? (
        <div className="flex flex-col gap-1">
          <span className="text-[11px] text-muted-foreground">步骤编号</span>
          <input
            type="number"
            min={1}
            max={99}
            value={ann.stepNumber}
            onChange={(e) => {
              const stepNumber = Math.max(1, Math.min(99, Number(e.target.value) || 1));
              onUpdate((prev) =>
                prev.kind === "callout" && prev.annotation.type === "step"
                  ? { ...prev, annotation: { ...prev.annotation, stepNumber } }
                  : prev,
              );
            }}
            className="h-7 w-20 rounded-md border border-border bg-background px-2 font-mono text-xs text-foreground outline-none focus:border-foreground"
          />
        </div>
      ) : null}

      <div className="flex flex-col gap-1">
        <span className="text-[11px] text-muted-foreground">线宽</span>
        <SegmentedRow
          ariaLabel="标注线宽"
          options={[
            { id: 2, label: "细" },
            { id: 3.5, label: "中" },
            { id: 5, label: "粗" },
          ]}
          value={ann.strokeWidth <= 2.5 ? 2 : ann.strokeWidth >= 4.5 ? 5 : 3.5}
          onChange={(strokeWidth) =>
            onUpdate((prev) =>
              prev.kind === "callout"
                ? { ...prev, annotation: { ...prev.annotation, strokeWidth } }
                : prev,
            )
          }
        />
      </div>
    </div>
  );
}
