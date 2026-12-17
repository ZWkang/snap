import {
  ANNOTATION_INKS,
  FRAME_PRESETS,
  VIDEO_CLIP_SPEEDS,
  computeVideoStageDimensions,
  hasUnexportedPrivacyProtections,
  hasVideoEdits,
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
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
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
  AlignCenterIcon,
  ArrowUpRightIcon,
  CameraIcon,
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  CrosshairIcon,
  DownloadIcon,
  EyeIcon,
  EyeOffIcon,
  FilmIcon,
  FocusIcon,
  FolderOpenIcon,
  GripVerticalIcon,
  ListOrderedIcon,
  MinusIcon,
  MousePointer2Icon,
  PencilIcon,
  PinIcon,
  PlusIcon,
  RotateCcwIcon,
  ScissorsIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  SquareIcon,
  Trash2Icon,
  TypeIcon,
  Volume2Icon,
  VolumeXIcon,
  XIcon,
  ZoomInIcon,
} from "lucide-react";
import { useEffect, useState, type CSSProperties, type DragEvent } from "react";
import type { CaptureItemSummary } from "../../../shared/ipc";
import { formatByteSizeCompact, formatDurationPrecise } from "../lib/format-media";
import { PLATFORM_LABELS, formatKey } from "../lib/platform";
import type { VideoTimelineSelection } from "./VideoTimelineV2";
import {
  CLIP_FADE_IN_DURATION_MS,
  centerCalloutAnnotation,
  computeNudgedEffectSourceEndMs,
  estimateCalloutSourceBounds,
  resolveClipTimeBasis,
  resolveEffectTimeBasis,
  resolveVideoCursorCapability,
  type ResolvedClipTimeBasis,
} from "./video-timeline-math";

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
    label: "MP4 原画",
    shortLabel: "MP4 原画",
    subtitle: "原生分辨率 · 硬件编码",
  },
  {
    id: "mp4-pr-10mb",
    label: "PR <10M",
    shortLabel: "PR <10M",
    subtitle: "自动控码率 · 适配 GitHub",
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
  readonly onUpdateKeystrokes?: (
    patch: Partial<{
      readonly enabled: boolean;
      readonly scope: "shortcuts-only" | "all";
      readonly position: "bottom-center" | "bottom-left" | "bottom-right";
    }>,
  ) => void;
  readonly onRegenerateAutoZoom: () => void;
  readonly onToggleGlobalMute: () => void;
  readonly extractingFrame?: boolean;
  readonly onExtractFrameAction?: (action: "studio" | "pin" | "copy") => void;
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
  onUpdateKeystrokes,
  onRegenerateAutoZoom,
  onToggleGlobalMute,
  extractingFrame = false,
  onExtractFrameAction,
}: VideoHeaderCenterControlsProps) {
  if (isGif) {
    return null;
  }

  const presetLabel =
    PRESET_OPTIONS.find((p) => p.id === doc.globalEffects.preset)?.label ?? "演示增强";
  const cursorCapability = resolveVideoCursorCapability(doc, telemetry);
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
              title={cursorCapability.pillTitle}
            >
              <MousePointer2Icon className="size-3 shrink-0 text-muted-foreground" />
              <span>{cursorCapability.pillLabel}</span>
              <ChevronDownIcon className="size-3 shrink-0 text-muted-foreground" />
            </button>
          }
        />
        <PopoverContent align="center" sideOffset={8} className="w-64 gap-2.5 p-3 text-xs">
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-foreground">光标模式</span>
              {!cursorCapability.canHideSystemCursor ? (
                <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                  已录入画面
                </span>
              ) : null}
            </div>
            {!cursorCapability.controlsUnavailable ? (
              <SegmentedRow
                ariaLabel="光标模式"
                options={CURSOR_MODES}
                value={doc.globalEffects.cursor.mode}
                disabledIds={cursorCapability.disabledModes}
                onChange={(mode) => onUpdateCursor({ mode })}
              />
            ) : null}
          </div>

          {cursorCapability.notice ? (
            <div
              className={cn(
                "flex items-start gap-1.5 rounded-md border px-2 py-1.5 text-[10.5px] leading-relaxed",
                cursorCapability.notice.tone === "warning"
                  ? "border-warning/35 bg-warning/10 text-foreground"
                  : "border-border/80 bg-muted/60 text-muted-foreground",
              )}
            >
              <AlertTriangleIcon
                className={cn(
                  "mt-0.5 size-3.5 shrink-0",
                  cursorCapability.notice.tone === "warning"
                    ? "text-warning"
                    : "text-muted-foreground",
                )}
              />
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="font-medium text-foreground">{cursorCapability.notice.title}</span>
                <span className="text-[10px] text-muted-foreground">
                  {cursorCapability.notice.detail}
                </span>
              </div>
            </div>
          ) : null}

          {cursorCapability.controlsUnavailable && doc.globalEffects.cursor.mode !== "hidden" ? (
            <button
              type="button"
              onClick={() => onUpdateCursor({ mode: "hidden" })}
              className="h-6.5 rounded-md border border-border/80 bg-background/60 px-2 text-[10.5px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              清除无效光标设置
            </button>
          ) : null}

          {doc.globalEffects.cursor.mode === "enhanced" && cursorCapability.hasCursorTrack ? (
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

          {onUpdateKeystrokes && (telemetry.keystrokes?.length ?? 0) > 0 ? (
            <div className="flex flex-col gap-2 border-t border-border pt-2.5">
              <button
                type="button"
                role="switch"
                aria-checked={Boolean(doc.globalEffects.keystrokes?.enabled)}
                onClick={() =>
                  onUpdateKeystrokes({
                    enabled: !doc.globalEffects.keystrokes?.enabled,
                  })
                }
                className="flex items-center justify-between rounded-md border border-border bg-background/40 px-2 py-1.5 text-[11px] hover:bg-muted"
              >
                <span className="font-medium text-foreground">
                  按键浮层（{telemetry.keystrokes?.length ?? 0} 条）
                </span>
                <span
                  className={cn(
                    "inline-flex size-4 items-center justify-center rounded border",
                    doc.globalEffects.keystrokes?.enabled
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-muted text-transparent",
                  )}
                >
                  <CheckIcon className="size-3" />
                </span>
              </button>
              {doc.globalEffects.keystrokes?.enabled ? (
                <>
                  <SegmentedRow
                    ariaLabel="按键展示范围"
                    options={[
                      { id: "shortcuts-only", label: "仅快捷键" },
                      { id: "all", label: "全部按键" },
                    ]}
                    value={doc.globalEffects.keystrokes.scope}
                    onChange={(scope) => onUpdateKeystrokes({ scope })}
                  />
                  <SegmentedRow
                    ariaLabel="按键浮层位置"
                    options={[
                      { id: "bottom-left", label: "左下" },
                      { id: "bottom-center", label: "底部居中" },
                      { id: "bottom-right", label: "右下" },
                    ]}
                    value={doc.globalEffects.keystrokes.position}
                    onChange={(position) => onUpdateKeystrokes({ position })}
                  />
                </>
              ) : null}
            </div>
          ) : null}
        </PopoverContent>
      </Popover>

      {/* 3. Frame Extraction Menu (Single-line aligned Chinese actions, safe small-window bounds) */}
      {onExtractFrameAction ? (
        <>
          <Separator orientation="vertical" className="mx-0.5 h-3.5" />
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <button
                  type="button"
                  disabled={extractingFrame}
                  aria-label="当前帧抽帧菜单"
                  title="抽取当前播放帧：进标注 / 贴图 / 复制 PNG"
                  className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-[11.5px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50 data-[popup-open]:bg-secondary"
                >
                  {extractingFrame ? (
                    <Spinner className="size-3 shrink-0" />
                  ) : (
                    <CameraIcon className="size-3 shrink-0 text-muted-foreground" />
                  )}
                  <span className="hidden min-[940px]:inline">抽帧</span>
                  <ChevronDownIcon className="size-3 shrink-0 text-muted-foreground" />
                </button>
              }
            />
            <DropdownMenuContent align="center" sideOffset={8} className="min-w-[13.5rem]">
              <DropdownMenuGroup>
                <DropdownMenuLabel>当前播放帧</DropdownMenuLabel>
                <DropdownMenuItem onClick={() => onExtractFrameAction("studio")}>
                  <PencilIcon className="text-muted-foreground" />
                  <span className="flex-1">抽当前帧进标注工作台</span>
                  <Kbd className="ml-3 shrink-0">F</Kbd>
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => onExtractFrameAction("pin")}>
                  <PinIcon className="text-muted-foreground" />
                  <span className="flex-1">抽当前帧为置顶贴图</span>
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => onExtractFrameAction("copy")}>
                  <CopyIcon className="text-muted-foreground" />
                  <span className="flex-1">复制当前帧 PNG 到剪贴板</span>
                </DropdownMenuItem>
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      ) : null}

      {/* 4. Global Mute Toggle (Only when audio exists) */}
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
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);

  useEffect(() => {
    if (!confirmReset) return;
    const timer = window.setTimeout(() => setConfirmReset(false), 3000);
    return () => window.clearTimeout(timer);
  }, [confirmReset]);

  const hasPrivacyProtections = hasUnexportedPrivacyProtections(doc);
  const hasEdits = hasVideoEdits(doc);
  const stage = computeVideoStageDimensions(doc);

  const presetEstimates: Record<VideoExportPreset, VideoExportEstimate> = {
    "mp4-original": originalEstimate,
    "mp4-pr-10mb": prEstimate,
    "gif-compact": gifEstimate,
  };
  const activeEstimate = presetEstimates[doc.exportPreset];
  const activeSpecMeta =
    EXPORT_PRESET_SEGMENTS.find((s) => s.id === doc.exportPreset) ?? EXPORT_PRESET_SEGMENTS[0]!;
  const primaryBlocked = doc.exportPreset === "gif-compact" && activeEstimate.gifTooLong;

  const closeMenu = () => {
    setMenuOpen(false);
    setConfirmReset(false);
  };

  return (
    <div className="flex shrink-0 items-center gap-1.5">
      {/* Export Spec & Delivery Menu Popover */}
      <Popover
        open={menuOpen}
        onOpenChange={(nextOpen) => {
          setMenuOpen(nextOpen);
          if (!nextOpen) setConfirmReset(false);
        }}
      >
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
        <PopoverContent align="end" sideOffset={8} className="w-[272px] gap-0 p-1.5 text-xs">
          {/* Zone 1 · Export Format Spec (All 3 live estimates scannable in one glance) */}
          <div className="flex items-center justify-between gap-2 px-2 pt-1 pb-1.5">
            <span className="text-[11px] font-medium text-muted-foreground">导出规格</span>
            <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
              {stage.stageWidth}×{stage.stageHeight} ·{" "}
              {formatDurationPrecise(activeEstimate.effectiveDurationMs)}
            </span>
          </div>

          <div role="radiogroup" aria-label="导出规格" className="flex flex-col gap-0.5">
            {EXPORT_PRESET_SEGMENTS.map((opt) => {
              const active = doc.exportPreset === opt.id;
              const est = presetEstimates[opt.id];
              const disabled = opt.id === "gif-compact" && est.gifTooLong;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={disabled}
                  onClick={() => onChangeExportPreset(opt.id)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors",
                    active
                      ? "bg-secondary text-foreground shadow-[inset_0_0_0_1px_var(--border)]"
                      : "text-foreground hover:bg-muted/70",
                    disabled && "cursor-not-allowed opacity-45 hover:bg-transparent",
                  )}
                >
                  <span className="inline-flex size-3.5 shrink-0 items-center justify-center">
                    {active ? <CheckIcon className="size-3.5 text-foreground" /> : null}
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="text-[12px] leading-tight font-medium text-foreground">
                      {opt.label}
                    </span>
                    <span className="mt-0.5 truncate text-[10.5px] leading-tight text-muted-foreground">
                      {opt.subtitle}
                    </span>
                  </span>
                  <span
                    className={cn(
                      "shrink-0 font-mono text-[11px] tabular-nums",
                      active ? "font-medium text-foreground" : "text-muted-foreground",
                    )}
                  >
                    {disabled ? "超 30s" : formatByteSizeCompact(est.estimatedBytes)}
                  </span>
                </button>
              );
            })}
          </div>

          {doc.exportPreset === "gif-compact" && gifEstimate.gifWarnLong ? (
            <div className="mt-1 flex items-center gap-1.5 rounded-md bg-warning-soft px-2 py-1 text-[10.5px] text-warning">
              <AlertTriangleIcon className="size-3 shrink-0" />
              <span>
                {gifEstimate.gifTooLong
                  ? "超过 30 秒无法导出 GIF，请先删减或提速"
                  : "超过 15 秒动图偏大，建议提速或改用 PR <10M"}
              </span>
            </div>
          ) : null}

          <Separator className="-mx-1.5 my-1.5 w-auto" />

          {/* Zone 2 · Delivery (Machined File Proxy + Save / Reveal) */}
          {needsExportSync ? (
            <button
              type="button"
              disabled={Boolean(exportJob) || primaryBlocked}
              onClick={() => {
                closeMenu();
                onExport("copy");
              }}
              className="mb-1 flex w-full items-center gap-2 rounded-md border border-border bg-muted/45 px-2 py-1.5 text-left transition-colors hover:bg-muted disabled:opacity-45"
            >
              {hasPrivacyProtections ? (
                <ShieldCheckIcon className="size-3.5 shrink-0 text-warning" />
              ) : (
                <SparklesIcon className="size-3.5 shrink-0 text-muted-foreground" />
              )}
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-[11.5px] leading-tight font-medium text-foreground">
                  {hasPrivacyProtections ? "需先合成脱敏成片" : "合成后支持拖出成片"}
                </span>
                <span className="mt-0.5 truncate text-[10px] leading-tight text-muted-foreground">
                  完成后自动复制并可拖入 PR / Slack
                </span>
              </span>
              <span className="shrink-0 rounded border border-border bg-card px-1.5 py-0.5 text-[10.5px] font-medium text-foreground shadow-[var(--shadow-btn-secondary)]">
                去合成
              </span>
            </button>
          ) : (
            <div
              draggable
              onDragStart={onDragDeliveryStart}
              className="group mb-1 flex cursor-grab items-center gap-2 rounded-md border border-border bg-muted/45 px-2 py-1.5 transition-colors hover:border-foreground/30 hover:bg-muted/75 active:cursor-grabbing"
            >
              <GripVerticalIcon className="size-3.5 shrink-0 text-muted-foreground/75 transition-colors group-hover:text-foreground" />
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-[11.5px] leading-tight font-medium text-foreground">
                  拖出成片文件
                </span>
                <span className="mt-0.5 truncate text-[10px] leading-tight text-muted-foreground">
                  {PLATFORM_LABELS.dragDestinations}
                </span>
              </div>
              <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground tabular-nums">
                {formatByteSizeCompact(activeEstimate.estimatedBytes)}
              </span>
            </div>
          )}

          <div className="flex flex-col gap-0.5">
            <button
              type="button"
              disabled={Boolean(exportJob)}
              onClick={() => {
                closeMenu();
                onExport("save");
              }}
              className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-[11.5px] text-foreground transition-colors hover:bg-muted disabled:opacity-45"
            >
              <span className="inline-flex items-center gap-2">
                <DownloadIcon className="size-3.5 shrink-0 text-muted-foreground" />
                <span>另存为文件</span>
              </span>
              <Kbd>{formatKey("CommandOrControl+S")}</Kbd>
            </button>
            <button
              type="button"
              onClick={() => {
                closeMenu();
                onRevealInFinder();
              }}
              className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-[11.5px] text-foreground transition-colors hover:bg-muted"
            >
              <span className="inline-flex items-center gap-2">
                <FolderOpenIcon className="size-3.5 shrink-0 text-muted-foreground" />
                <span>{PLATFORM_LABELS.revealInFileManager}</span>
              </span>
            </button>
          </div>

          <Separator className="-mx-1.5 my-1.5 w-auto" />

          {/* Zone 3 · Capture & Frame Actions */}
          <div className="flex flex-col gap-0.5">
            <button
              type="button"
              disabled={extractingFrame}
              onClick={() => {
                closeMenu();
                onExtractFrame();
              }}
              className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-[11.5px] text-foreground transition-colors hover:bg-muted disabled:opacity-45"
            >
              <span className="inline-flex items-center gap-2">
                <CameraIcon className="size-3.5 shrink-0 text-muted-foreground" />
                <span>{extractingFrame ? "抽帧中…" : "抽取当前帧精修"}</span>
              </span>
              <Kbd>F</Kbd>
            </button>
            {item.recordingTarget ? (
              <button
                type="button"
                disabled={retaking}
                onClick={() => {
                  closeMenu();
                  onRetake();
                }}
                className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-[11.5px] text-foreground transition-colors hover:bg-muted disabled:opacity-45"
              >
                <span className="inline-flex items-center gap-2">
                  <RotateCcwIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span>{retaking ? "准备重录…" : "重录同一区域"}</span>
                </span>
              </button>
            ) : null}
          </div>

          {hasEdits ? (
            <>
              <Separator className="-mx-1.5 my-1.5 w-auto" />
              <button
                type="button"
                onClick={() => {
                  if (!confirmReset) {
                    setConfirmReset(true);
                    return;
                  }
                  closeMenu();
                  onResetAll();
                }}
                className={cn(
                  "flex w-full items-center justify-between rounded-md px-2 py-1.5 text-[11.5px] transition-colors",
                  confirmReset
                    ? "bg-destructive/10 font-medium text-destructive"
                    : "text-muted-foreground hover:bg-muted hover:text-destructive",
                )}
              >
                <span className="inline-flex items-center gap-2">
                  {confirmReset ? (
                    <AlertTriangleIcon className="size-3.5 shrink-0 text-destructive" />
                  ) : (
                    <Trash2Icon className="size-3.5 shrink-0" />
                  )}
                  <span>{confirmReset ? "再次点击确认重置" : "重置全部剪辑与特效"}</span>
                </span>
                {confirmReset ? (
                  <span className="rounded bg-destructive/15 px-1.5 py-0.5 text-[10px] font-medium text-destructive">
                    确认
                  </span>
                ) : null}
              </button>
            </>
          ) : null}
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
              <Kbd className="bg-primary-foreground/15 text-primary-foreground">
                {formatKey("CommandOrControl+C")}
              </Kbd>
            </>
          )}
        </Button>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Structured Right Effects Panel (264px · Effects Entry + Active Inspector) */
/* -------------------------------------------------------------------------- */

type EffectKind = VideoEffectBlock["kind"];

const MIN_EFFECT_SPAN_MS = 200;
const RANGE_NUDGE_MS = 500;

const EFFECT_CATALOG: readonly {
  readonly kind: EffectKind;
  readonly label: string;
  readonly hint: string;
  readonly keycap: string;
  readonly icon: typeof ZoomInIcon;
  readonly privacyTone?: boolean;
}[] = [
  {
    kind: "zoom",
    label: "镜头缩放",
    hint: "局部推拉聚焦",
    keycap: "Z",
    icon: ZoomInIcon,
  },
  {
    kind: "redact",
    label: "隐私遮罩",
    hint: "模糊 / 马赛克",
    keycap: "R",
    icon: EyeOffIcon,
    privacyTone: true,
  },
  {
    kind: "spotlight",
    label: "聚光聚焦",
    hint: "压暗周遭主体",
    keycap: "S",
    icon: FocusIcon,
  },
  {
    kind: "callout",
    label: "矢量标注",
    hint: "箭头 / 框 / 文字",
    keycap: "A",
    icon: PencilIcon,
  },
];

function PrecisionRangeSlider({
  label,
  valueText,
  min,
  max,
  step,
  value,
  onChange,
  presets,
}: {
  readonly label: string;
  readonly valueText: string;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly value: number;
  readonly onChange: (next: number) => void;
  readonly presets?: readonly { readonly label: string; readonly value: number }[];
}) {
  const ratio = max > min ? Math.max(0, Math.min(1, (value - min) / (max - min))) : 0;

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between text-[11px]">
        <span className="text-muted-foreground">{label}</span>
        <span className="font-mono font-medium text-foreground tabular-nums">{valueText}</span>
      </div>

      <div className="relative flex h-4 items-center">
        <div className="pointer-events-none h-1 w-full overflow-hidden rounded-full bg-muted">
          <div
            className="h-full rounded-full bg-foreground/80"
            style={{ width: `${ratio * 100}%` }}
          />
        </div>
        <input
          type="range"
          min={min}
          max={max}
          step={step}
          value={value}
          aria-label={label}
          onChange={(e) => onChange(Number(e.target.value))}
          className="absolute inset-0 h-full w-full cursor-pointer appearance-none bg-transparent [&::-webkit-slider-runnable-track]:bg-transparent [&::-webkit-slider-thumb]:size-3 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:border [&::-webkit-slider-thumb]:border-foreground/30 [&::-webkit-slider-thumb]:bg-card [&::-webkit-slider-thumb]:shadow-sm [&::-webkit-slider-thumb]:transition-transform hover:[&::-webkit-slider-thumb]:scale-110"
        />
      </div>

      {presets && presets.length > 0 ? (
        <div className="grid grid-cols-3 gap-1">
          {presets.map((preset) => {
            const active = Math.abs(value - preset.value) < step * 0.51;
            return (
              <button
                key={preset.label}
                type="button"
                onClick={() => onChange(preset.value)}
                className={cn(
                  "h-5.5 rounded-md border px-1.5 text-[10.5px] font-medium whitespace-nowrap transition-colors tabular-nums",
                  active
                    ? "border-foreground/35 bg-secondary text-foreground"
                    : "border-border/75 bg-card/60 text-muted-foreground hover:border-foreground/25 hover:text-foreground",
                )}
              >
                {preset.label}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

function getEffectMeta(effect: VideoEffectBlock): {
  readonly title: string;
  readonly summary: string;
  readonly icon: typeof ZoomInIcon;
} {
  switch (effect.kind) {
    case "zoom":
      return {
        title: "镜头缩放",
        summary: `缩放 ${effect.scale.toFixed(1)}×`,
        icon: ZoomInIcon,
      };
    case "redact":
      return {
        title: "隐私遮罩",
        summary:
          effect.mode === "blur"
            ? `模糊 ${effect.intensity}px`
            : effect.mode === "mosaic"
              ? `马赛克 ${effect.intensity}px`
              : "实心遮挡",
        icon: EyeOffIcon,
      };
    case "spotlight":
      return {
        title: "聚光聚焦",
        summary: `聚光 ${Math.round(effect.dimOpacity * 100)}%`,
        icon: FocusIcon,
      };
    case "callout":
      return {
        title: "矢量标注",
        summary:
          effect.annotation.type === "arrow"
            ? "箭头标注"
            : effect.annotation.type === "rect"
              ? "方框标注"
              : effect.annotation.type === "step"
                ? `步骤 #${effect.annotation.stepNumber}`
                : effect.annotation.type === "text"
                  ? effect.annotation.text || "文字标注"
                  : "矢量标注",
        icon: PencilIcon,
      };
  }
}

function formatCompactSeconds(ms: number): string {
  const sec = Math.max(0, ms) / 1000;
  return `${sec.toFixed(sec >= 10 ? 1 : 2)}s`;
}

export interface VideoInspectorPanelProps {
  readonly doc: VideoProjectDocument;
  readonly selection: VideoTimelineSelection;
  readonly isOpen?: boolean;
  readonly playheadMs?: number;
  readonly hasAudio: boolean;
  readonly calloutToolKind: CalloutQuickKind;
  readonly onClose: () => void;
  readonly onAddEffect?: (kind: EffectKind) => void;
  readonly onSelectEffectLayer?: (effect: VideoEffectBlock) => void;
  readonly onJumpToEffectStart?: (effect: VideoEffectBlock) => void;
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
    historyOptions?: {
      readonly coalesceKey?: string;
      readonly coalesceWindowMs?: number;
    },
  ) => void;
  readonly onDeleteEffect: (effectId: string) => void;
}

export function VideoInspectorPanel({
  doc,
  selection,
  isOpen = false,
  playheadMs = 0,
  hasAudio,
  calloutToolKind,
  onClose,
  onAddEffect,
  onSelectEffectLayer,
  onJumpToEffectStart,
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

  if (!isOpen && !selectedClip && !selectedEffect) {
    return null;
  }

  const clipIndex = selectedClip ? doc.clips.findIndex((c) => c.id === selectedClip.id) : -1;
  const effectBasisById = new Map(
    doc.effects.map((eff) => [eff.id, resolveEffectTimeBasis(doc, eff)] as const),
  );
  const sortedEffects = doc.effects.toSorted((a, b) => {
    const aStart = effectBasisById.get(a.id)?.timelineStartMs ?? a.sourceStartMs;
    const bStart = effectBasisById.get(b.id)?.timelineStartMs ?? b.sourceStartMs;
    return aStart !== bStart ? aStart - bStart : a.sourceStartMs - b.sourceStartMs;
  });
  const effectCountByKind: Record<EffectKind, number> = {
    zoom: 0,
    redact: 0,
    spotlight: 0,
    callout: 0,
  };
  for (const eff of doc.effects) {
    effectCountByKind[eff.kind] += 1;
  }

  const selectedEffectBasis = selectedEffect
    ? (effectBasisById.get(selectedEffect.id) ?? null)
    : null;
  const selectedEffectClip =
    selectedEffectBasis?.clip ??
    (selectedEffect ? (doc.clips.find((c) => c.id === selectedEffect.clipId) ?? null) : null);
  const selectedClipBasis = selectedClip ? resolveClipTimeBasis(doc, selectedClip.id) : null;

  const nudgeEffectDuration = (effect: VideoEffectBlock, deltaTimelineMs: number) => {
    if (!selectedEffectClip) return;
    const nextEnd = computeNudgedEffectSourceEndMs({
      effect,
      clip: selectedEffectClip,
      deltaTimelineMs,
      minTimelineSpanMs: MIN_EFFECT_SPAN_MS,
    });
    if (nextEnd === effect.sourceEndMs) return;
    onUpdateEffect(effect.id, (prev) => ({
      ...prev,
      sourceEndMs: nextEnd,
    }));
  };

  return (
    <aside
      aria-label="特效与属性面板"
      className="flex w-[264px] shrink-0 flex-col overflow-hidden border-l bg-card"
    >
      {/* Unified Drawer Header */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b px-3">
        <div className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-foreground">
          <SlidersHorizontalIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate">特效与属性</span>
          {doc.effects.length > 0 ? (
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] font-medium text-muted-foreground tabular-nums">
              {doc.effects.length}
            </span>
          ) : null}
        </div>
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

      {/* Two-Zone Structured Body: 1) Effects Entry & Layer Stack  2) Selected Parameters */}
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-x-hidden overflow-y-auto p-3 text-xs [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {/* Zone 1 · Effects Entry Library */}
        {onAddEffect ? (
          <section aria-label="效果入口" className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold tracking-tight text-foreground">
                效果入口
              </span>
              <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                插至 {formatDurationPrecise(playheadMs)}
              </span>
            </div>

            <div className="grid grid-cols-2 gap-1.5">
              {EFFECT_CATALOG.map((entry) => {
                const Icon = entry.icon;
                const count = effectCountByKind[entry.kind];
                const isSelectedKind = selectedEffect?.kind === entry.kind;
                return (
                  <button
                    key={entry.kind}
                    type="button"
                    onClick={() => onAddEffect(entry.kind)}
                    title={`在当前播放头添加${entry.label} (${entry.keycap})`}
                    className={cn(
                      "group flex flex-col gap-1 rounded-lg border px-2 py-1.5 text-left transition-colors",
                      isSelectedKind
                        ? entry.privacyTone
                          ? "border-warning/60 bg-warning/10"
                          : "border-foreground/35 bg-secondary/75"
                        : "border-border/80 bg-background/55 hover:border-foreground/30 hover:bg-muted/60",
                    )}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="inline-flex min-w-0 items-center gap-1.5">
                        <Icon
                          className={cn(
                            "size-3.5 shrink-0",
                            entry.privacyTone ? "text-warning" : "text-foreground/80",
                          )}
                        />
                        <span className="truncate text-[11.5px] font-medium text-foreground">
                          {entry.label}
                        </span>
                      </span>
                      {count > 0 ? (
                        <span className="shrink-0 rounded bg-muted px-1 font-mono text-[9.5px] text-muted-foreground tabular-nums">
                          {count}
                        </span>
                      ) : (
                        <Kbd className="h-4 px-1 text-[9px]">{entry.keycap}</Kbd>
                      )}
                    </div>
                    <span className="truncate text-[10px] text-muted-foreground">{entry.hint}</span>
                  </button>
                );
              })}
            </div>
          </section>
        ) : null}

        {/* Zone 1B · Active Stacked Effects Layer Switcher */}
        {sortedEffects.length > 0 ? (
          <section aria-label="当前效果层" className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium text-muted-foreground">当前效果层</span>
              <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                {sortedEffects.filter((e) => e.enabled).length}/{sortedEffects.length} 启用
              </span>
            </div>

            <div className="flex max-h-[120px] flex-col gap-0.5 overflow-y-auto rounded-lg border border-border/80 bg-background/45 p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              {sortedEffects.map((effect) => {
                const meta = getEffectMeta(effect);
                const Icon = meta.icon;
                const isSelected = selectedEffect?.id === effect.id;
                const isRedact = effect.kind === "redact";
                const basis = effectBasisById.get(effect.id) ?? null;
                const displayDurationMs =
                  basis?.timelineDurationMs ??
                  Math.max(0, effect.sourceEndMs - effect.sourceStartMs);
                const rowTitle = basis
                  ? basis.differsFromSource
                    ? `成片 ${formatDurationPrecise(basis.timelineStartMs)} – ${formatDurationPrecise(basis.timelineEndMs)} · 源 ${formatDurationPrecise(basis.sourceStartMs)} – ${formatDurationPrecise(basis.sourceEndMs)}`
                    : `成片 ${formatDurationPrecise(basis.timelineStartMs)} – ${formatDurationPrecise(basis.timelineEndMs)}`
                  : undefined;
                return (
                  <div
                    key={effect.id}
                    className={cn(
                      "group flex h-7 items-center gap-1 rounded-md px-1.5 transition-colors",
                      isSelected
                        ? isRedact
                          ? "bg-warning/15 text-foreground"
                          : "bg-secondary text-foreground"
                        : "text-foreground/85 hover:bg-muted/70",
                    )}
                  >
                    <button
                      type="button"
                      title={rowTitle}
                      onClick={() => onSelectEffectLayer?.(effect)}
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                    >
                      <Icon
                        className={cn(
                          "size-3 shrink-0",
                          !effect.enabled
                            ? "text-muted-foreground/60"
                            : isRedact
                              ? "text-warning"
                              : "text-muted-foreground",
                        )}
                      />
                      <span
                        className={cn(
                          "min-w-0 flex-1 truncate text-[11px] font-medium",
                          !effect.enabled && "text-muted-foreground line-through",
                        )}
                      >
                        {meta.summary}
                      </span>
                      <span className="shrink-0 font-mono text-[9.5px] text-muted-foreground tabular-nums">
                        {formatCompactSeconds(displayDurationMs)}
                      </span>
                    </button>

                    <button
                      type="button"
                      title={effect.enabled ? "暂时停用" : "重新启用"}
                      aria-label={effect.enabled ? "暂时停用此效果" : "重新启用此效果"}
                      onClick={() =>
                        onUpdateEffect(effect.id, (prev) => ({ ...prev, enabled: !prev.enabled }))
                      }
                      className={cn(
                        "inline-flex size-5 shrink-0 items-center justify-center rounded transition-colors hover:bg-background/80",
                        effect.enabled
                          ? "text-muted-foreground hover:text-foreground"
                          : "text-muted-foreground/50 hover:text-foreground",
                      )}
                    >
                      {effect.enabled ? (
                        <EyeIcon className="size-3" />
                      ) : (
                        <EyeOffIcon className="size-3" />
                      )}
                    </button>

                    <button
                      type="button"
                      title="删除此效果"
                      aria-label="删除此效果"
                      onClick={() => onDeleteEffect(effect.id)}
                      className="inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground/70 opacity-0 transition-opacity hover:bg-background/80 hover:text-destructive group-hover:opacity-100 focus-visible:opacity-100"
                    >
                      <Trash2Icon className="size-3" />
                    </button>
                  </div>
                );
              })}
            </div>
          </section>
        ) : null}

        <div className="h-px shrink-0 bg-border/80" />

        {/* Zone 2 · Selected Item Parameter Inspector */}
        <section aria-label="选中项参数" className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold tracking-tight text-foreground">
              {selectedEffect ? "选中效果参数" : selectedClip ? "选中片段参数" : "当前参数"}
            </span>
            {selectedEffect && !selectedEffect.enabled ? (
              <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                已停用
              </span>
            ) : null}
          </div>

          {selectedEffect ? (
            <div className="flex flex-col gap-3 rounded-lg border border-border/85 bg-background/55 p-2.5">
              {/* Selected Effect Header */}
              {(() => {
                const meta = getEffectMeta(selectedEffect);
                const Icon = meta.icon;
                return (
                  <div className="flex items-center justify-between gap-2 border-b border-border/70 pb-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <Icon
                        className={cn(
                          "size-3.5 shrink-0",
                          selectedEffect.kind === "redact"
                            ? "text-warning"
                            : "text-muted-foreground",
                        )}
                      />
                      <span className="truncate text-xs font-semibold text-foreground">
                        {meta.title}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        className="size-6"
                        title={selectedEffect.enabled ? "暂时停用此特效" : "启用此特效"}
                        aria-label={selectedEffect.enabled ? "暂时停用此特效" : "启用此特效"}
                        onClick={() =>
                          onUpdateEffect(selectedEffect.id, (prev) => ({
                            ...prev,
                            enabled: !prev.enabled,
                          }))
                        }
                      >
                        {selectedEffect.enabled ? (
                          <EyeIcon className="size-3.5" />
                        ) : (
                          <EyeOffIcon className="size-3.5 text-muted-foreground" />
                        )}
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        className="size-6 text-muted-foreground hover:text-destructive"
                        title="删除选中特效 (Delete)"
                        aria-label="删除选中特效"
                        onClick={() => onDeleteEffect(selectedEffect.id)}
                      >
                        <Trash2Icon className="size-3.5" />
                      </Button>
                    </div>
                  </div>
                );
              })()}

              {/* Group A · Interactive Time Range (Unified on Output / 成片 Time, with explicit source reference when trimmed or sped up) */}
              {(() => {
                const tlStartMs =
                  selectedEffectBasis?.timelineStartMs ?? selectedEffect.sourceStartMs;
                const tlEndMs = selectedEffectBasis?.timelineEndMs ?? selectedEffect.sourceEndMs;
                const tlDurMs =
                  selectedEffectBasis?.timelineDurationMs ??
                  Math.max(0, selectedEffect.sourceEndMs - selectedEffect.sourceStartMs);
                const shrinkTargetEnd = selectedEffectClip
                  ? computeNudgedEffectSourceEndMs({
                      effect: selectedEffect,
                      clip: selectedEffectClip,
                      deltaTimelineMs: -RANGE_NUDGE_MS,
                      minTimelineSpanMs: MIN_EFFECT_SPAN_MS,
                    })
                  : selectedEffect.sourceEndMs;
                const extendTargetEnd = selectedEffectClip
                  ? computeNudgedEffectSourceEndMs({
                      effect: selectedEffect,
                      clip: selectedEffectClip,
                      deltaTimelineMs: RANGE_NUDGE_MS,
                      minTimelineSpanMs: MIN_EFFECT_SPAN_MS,
                    })
                  : selectedEffect.sourceEndMs;

                return (
                  <div className="flex flex-col gap-1.5 rounded-md border border-border/70 bg-card/70 p-2">
                    <div className="flex items-center justify-between gap-1 text-[10.5px]">
                      <span className="text-muted-foreground">成片区间</span>
                      <span className="font-mono text-foreground tabular-nums">
                        {formatDurationPrecise(tlStartMs)} – {formatDurationPrecise(tlEndMs)}
                      </span>
                    </div>
                    {selectedEffectBasis?.differsFromSource ? (
                      <div className="flex items-center justify-between gap-1 text-[10px]">
                        <span className="text-muted-foreground/85">源视频时间</span>
                        <span className="font-mono text-muted-foreground tabular-nums">
                          {formatDurationPrecise(selectedEffectBasis.sourceStartMs)} –{" "}
                          {formatDurationPrecise(selectedEffectBasis.sourceEndMs)}
                        </span>
                      </div>
                    ) : null}
                    <div className="flex items-center justify-between gap-1">
                      <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                        持续 {formatCompactSeconds(tlDurMs)}
                      </span>
                      <div className="flex items-center gap-1">
                        {onJumpToEffectStart ? (
                          <button
                            type="button"
                            onClick={() => onJumpToEffectStart(selectedEffect)}
                            className="h-5 rounded border border-border/75 bg-background px-1.5 text-[10px] text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground"
                            title="将播放头定位到此效果起点"
                          >
                            跳至起点
                          </button>
                        ) : null}
                        <button
                          type="button"
                          onClick={() => nudgeEffectDuration(selectedEffect, -RANGE_NUDGE_MS)}
                          disabled={shrinkTargetEnd === selectedEffect.sourceEndMs}
                          title="缩短成片时长 0.5 秒"
                          aria-label="缩短成片时长 0.5 秒"
                          className="inline-flex size-5 items-center justify-center rounded border border-border/75 bg-background text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground disabled:opacity-40"
                        >
                          <MinusIcon className="size-2.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => nudgeEffectDuration(selectedEffect, RANGE_NUDGE_MS)}
                          disabled={extendTargetEnd === selectedEffect.sourceEndMs}
                          title="延长成片时长 0.5 秒"
                          aria-label="延长成片时长 0.5 秒"
                          className="inline-flex size-5 items-center justify-center rounded border border-border/75 bg-background text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground disabled:opacity-40"
                        >
                          <PlusIcon className="size-2.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })()}

              {/* Group B · Effect-Specific Parameter Controls */}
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
                  sourceWidth={doc.source.width || 1280}
                  sourceHeight={doc.source.height || 720}
                  calloutToolKind={calloutToolKind}
                  onAddCalloutKind={onAddCalloutKind}
                  onUpdate={(updater, historyOptions) =>
                    onUpdateEffect(selectedEffect.id, updater, historyOptions)
                  }
                />
              )}
            </div>
          ) : selectedClip ? (
            <div className="flex flex-col gap-3 rounded-lg border border-border/85 bg-background/55 p-2.5">
              <div className="flex items-center justify-between gap-2 border-b border-border/70 pb-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  <FilmIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate text-xs font-semibold text-foreground">
                    {`视频片段 ${clipIndex >= 0 ? clipIndex + 1 : ""}`.trim()}
                  </span>
                </div>
                {doc.clips.length > 1 ? (
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    className="size-6 text-muted-foreground hover:text-destructive"
                    title="删除此片段 (Delete)"
                    aria-label="删除此片段"
                    onClick={() => onDeleteClip(selectedClip.id)}
                  >
                    <Trash2Icon className="size-3.5" />
                  </Button>
                ) : null}
              </div>

              <ClipBlockInspector
                clip={selectedClip}
                timeBasis={selectedClipBasis}
                hasAudio={hasAudio}
                onSplit={onSplitAtPlayhead}
                onUpdate={(patch) => onUpdateClip(selectedClip.id, patch)}
              />
            </div>
          ) : (
            <div className="rounded-lg border border-dashed border-border bg-background/40 px-3 py-4 text-center">
              <p className="text-[11.5px] font-medium text-foreground">尚未选中效果或片段</p>
              <p className="mt-1 text-[10.5px] leading-relaxed text-muted-foreground">
                点击上方「效果入口」即可在播放头插入特效，或点选效果层与时间轴片段调整参数。
              </p>
            </div>
          )}
        </section>
      </div>
    </aside>
  );
}

function RegionSummaryGroup({
  title,
  rect,
  hint,
  onCenter,
}: {
  readonly title: string;
  readonly rect: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly hint: string;
  readonly onCenter: () => void;
}) {
  return (
    <div className="flex flex-col gap-1.5 border-t border-border/70 pt-2.5">
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-medium text-muted-foreground">{title}</span>
        <button
          type="button"
          onClick={onCenter}
          className="inline-flex h-5 items-center gap-1 rounded border border-border/75 bg-card px-1.5 text-[10px] font-medium text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground"
        >
          <AlignCenterIcon className="size-2.5" />
          <span>居中</span>
        </button>
      </div>
      <div className="grid grid-cols-2 gap-1.5 font-mono text-[10.5px] tabular-nums">
        <div className="flex items-center justify-between rounded border border-border/65 bg-card/70 px-2 py-1">
          <span className="text-muted-foreground">起点</span>
          <span className="text-foreground">
            {Math.round(rect.x * 100)}%, {Math.round(rect.y * 100)}%
          </span>
        </div>
        <div className="flex items-center justify-between rounded border border-border/65 bg-card/70 px-2 py-1">
          <span className="text-muted-foreground">尺寸</span>
          <span className="text-foreground">
            {Math.round(rect.width * 100)}% × {Math.round(rect.height * 100)}%
          </span>
        </div>
      </div>
      <p className="text-[10px] leading-relaxed text-muted-foreground">{hint}</p>
    </div>
  );
}

function ClipBlockInspector({
  clip,
  timeBasis,
  hasAudio,
  onSplit,
  onUpdate,
}: {
  readonly clip: VideoClip;
  readonly timeBasis: ResolvedClipTimeBasis | null;
  readonly hasAudio: boolean;
  readonly onSplit: () => void;
  readonly onUpdate: (patch: {
    readonly speed?: VideoClipSpeed;
    readonly mute?: boolean;
    readonly transitionIn?: "none" | "fade";
  }) => void;
}) {
  const srcDur = Math.max(0, clip.sourceEndMs - clip.sourceStartMs);
  const effectiveDur = timeBasis?.timelineDurationMs ?? Math.round(srcDur / clip.speed);
  const tlStart = timeBasis?.timelineStartMs ?? 0;
  const tlEnd = timeBasis?.timelineEndMs ?? effectiveDur;
  const fadeDurationMs = Math.min(CLIP_FADE_IN_DURATION_MS, effectiveDur);
  const fadeDurationSecLabel = `${(CLIP_FADE_IN_DURATION_MS / 1000).toFixed(1)}s`;
  const fadeRangeLabel = `${formatDurationPrecise(tlStart)} – ${formatDurationPrecise(tlStart + fadeDurationMs)}`;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1 rounded-md border border-border/70 bg-card/70 px-2 py-1.5 text-[10.5px]">
        <div className="flex items-center justify-between gap-1">
          <span className="text-muted-foreground">成片区间</span>
          <span className="font-mono text-foreground tabular-nums">
            {formatDurationPrecise(tlStart)} – {formatDurationPrecise(tlEnd)}
          </span>
        </div>
        {timeBasis?.differsFromSource ? (
          <div className="flex items-center justify-between gap-1 text-[10px]">
            <span className="text-muted-foreground/85">源视频时间</span>
            <span className="font-mono text-muted-foreground tabular-nums">
              {formatDurationPrecise(clip.sourceStartMs)} –{" "}
              {formatDurationPrecise(clip.sourceEndMs)}
            </span>
          </div>
        ) : null}
        <div className="flex items-center justify-between gap-1 font-mono text-[10px] text-muted-foreground tabular-nums">
          <span>成片时长</span>
          <span className="text-foreground">{formatDurationPrecise(effectiveDur)}</span>
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        <span className="text-[11px] text-muted-foreground">片段倍速</span>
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
          className="flex items-center justify-between rounded-md border border-border/75 bg-card/70 px-2.5 py-1.5 text-[11px] transition-colors hover:bg-muted"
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
        title={`仅作用于画面不透明度（成片 ${fadeRangeLabel}，时长 ${fadeDurationSecLabel}），不影响音频`}
        onClick={() => onUpdate({ transitionIn: clip.transitionIn === "fade" ? "none" : "fade" })}
        className="flex items-center justify-between gap-2 rounded-md border border-border/75 bg-card/70 px-2.5 py-1.5 text-left transition-colors hover:bg-muted"
      >
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="text-[11px] leading-tight text-foreground">片段开头画面淡入</span>
          <span className="text-[10px] leading-tight text-muted-foreground">
            仅画面 · 前 {fadeDurationSecLabel}（不含音频）
          </span>
        </span>
        <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
          {clip.transitionIn === "fade" ? "开启" : "关闭"}
        </span>
      </button>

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
      <PrecisionRangeSlider
        label="放大倍率"
        valueText={`${effect.scale.toFixed(2)}×`}
        min={1.2}
        max={3.0}
        step={0.05}
        value={effect.scale}
        onChange={(scale) => onUpdate((prev) => (prev.kind === "zoom" ? { ...prev, scale } : prev))}
        presets={[
          { label: "1.5×", value: 1.5 },
          { label: "2.0×", value: 2.0 },
          { label: "2.5×", value: 2.5 },
        ]}
      />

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

      {effect.focusMode === "fixed-point" ? (
        <div className="flex flex-col gap-1.5 border-t border-border/70 pt-2.5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] text-muted-foreground">焦点位置</span>
            <button
              type="button"
              onClick={() =>
                onUpdate((prev) =>
                  prev.kind === "zoom" ? { ...prev, anchor: { x: 0.5, y: 0.5 } } : prev,
                )
              }
              className="inline-flex h-5 items-center gap-1 rounded border border-border/75 bg-card px-1.5 text-[10px] font-medium text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground"
            >
              <CrosshairIcon className="size-2.5" />
              <span>回正中心</span>
            </button>
          </div>
          <div className="flex items-center justify-between rounded border border-border/65 bg-card/70 px-2 py-1 font-mono text-[10.5px] tabular-nums">
            <span className="text-muted-foreground">坐标</span>
            <span className="text-foreground">
              X {Math.round(effect.anchor.x * 100)}% · Y {Math.round(effect.anchor.y * 100)}%
            </span>
          </div>
        </div>
      ) : null}

      <p className="text-[10px] leading-relaxed text-muted-foreground">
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
        <PrecisionRangeSlider
          label={effect.mode === "mosaic" ? "像素块粒度" : "模糊强度"}
          valueText={`${effect.intensity}px`}
          min={6}
          max={36}
          step={1}
          value={effect.intensity}
          onChange={(intensity) =>
            onUpdate((prev) => (prev.kind === "redact" ? { ...prev, intensity } : prev))
          }
          presets={[
            { label: "轻 10px", value: 10 },
            { label: "中 18px", value: 18 },
            { label: "强 28px", value: 28 },
          ]}
        />
      ) : null}

      <RegionSummaryGroup
        title="遮罩区域"
        rect={effect.rect}
        hint="遮罩锚定源视频坐标，随镜头缩放严密跟随；在画面拖拽虚线框或四角调整。"
        onCenter={() =>
          onUpdate((prev) =>
            prev.kind === "redact"
              ? {
                  ...prev,
                  rect: {
                    ...prev.rect,
                    x: Math.max(0, (1 - prev.rect.width) / 2),
                    y: Math.max(0, (1 - prev.rect.height) / 2),
                  },
                }
              : prev,
          )
        }
      />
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
      <PrecisionRangeSlider
        label="暗角压暗"
        valueText={`${Math.round(effect.dimOpacity * 100)}%`}
        min={0.2}
        max={0.85}
        step={0.05}
        value={effect.dimOpacity}
        onChange={(dimOpacity) =>
          onUpdate((prev) => (prev.kind === "spotlight" ? { ...prev, dimOpacity } : prev))
        }
        presets={[
          { label: "柔和 40%", value: 0.4 },
          { label: "标准 60%", value: 0.6 },
          { label: "深暗 80%", value: 0.8 },
        ]}
      />

      <PrecisionRangeSlider
        label="镂空圆角"
        valueText={`${effect.radius}px`}
        min={0}
        max={28}
        step={2}
        value={effect.radius}
        onChange={(radius) =>
          onUpdate((prev) => (prev.kind === "spotlight" ? { ...prev, radius } : prev))
        }
        presets={[
          { label: "直角 0", value: 0 },
          { label: "微圆 12", value: 12 },
          { label: "卡片 22", value: 22 },
        ]}
      />

      <RegionSummaryGroup
        title="聚光区域"
        rect={effect.rect}
        hint="在画布直接拖拽聚光框或四角手柄即可调整位置与范围。"
        onCenter={() =>
          onUpdate((prev) =>
            prev.kind === "spotlight"
              ? {
                  ...prev,
                  rect: {
                    ...prev.rect,
                    x: Math.max(0, (1 - prev.rect.width) / 2),
                    y: Math.max(0, (1 - prev.rect.height) / 2),
                  },
                }
              : prev,
          )
        }
      />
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

type EffectUpdateHistoryOptions = {
  readonly coalesceKey?: string;
  readonly coalesceWindowMs?: number;
};

let calloutTextEditSessionSeq = 0;
let activeCalloutTextEdit: { readonly effectId: string; readonly key: string } | null = null;

function getOrStartCalloutTextEditKey(effectId: string): string {
  if (activeCalloutTextEdit && activeCalloutTextEdit.effectId === effectId) {
    return activeCalloutTextEdit.key;
  }
  calloutTextEditSessionSeq += 1;
  const key = `callout-text:${effectId}:${calloutTextEditSessionSeq}`;
  activeCalloutTextEdit = { effectId, key };
  return key;
}

function resetCalloutTextEditKey(effectId?: string): void {
  if (!effectId || activeCalloutTextEdit?.effectId === effectId) {
    activeCalloutTextEdit = null;
  }
}

function CalloutInspectorBody({
  effect,
  sourceWidth,
  sourceHeight,
  calloutToolKind,
  onAddCalloutKind,
  onUpdate,
}: {
  readonly effect: CalloutEffectBlock;
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  readonly calloutToolKind: CalloutQuickKind;
  readonly onAddCalloutKind: (kind: CalloutQuickKind) => void;
  readonly onUpdate: (
    updater: (prev: VideoEffectBlock) => VideoEffectBlock,
    historyOptions?: EffectUpdateHistoryOptions,
  ) => void;
}) {
  const ann = effect.annotation;
  const safeW = Math.max(16, sourceWidth);
  const safeH = Math.max(16, sourceHeight);
  const bounds = estimateCalloutSourceBounds(ann);
  const posXPercent = Math.round(((bounds.x + bounds.width / 2) / safeW) * 100);
  const posYPercent = Math.round(((bounds.y + bounds.height / 2) / safeH) * 100);
  const stageDragHint =
    ann.type === "arrow" || ann.type === "line"
      ? "在画面直接拖拽箭头平移，或拖拽两端圆点调整方向与长度。"
      : ann.type === "rect" || ann.type === "ellipse"
        ? "在画面直接拖拽方框或四角手柄即可调整位置与大小。"
        : "在画面直接拖拽虚线框即可调整位置。";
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
        <>
          <div className="flex flex-col gap-1">
            <span className="text-[11px] text-muted-foreground">注释内容</span>
            <input
              type="text"
              value={ann.text}
              onFocus={() => {
                resetCalloutTextEditKey(effect.id);
                getOrStartCalloutTextEditKey(effect.id);
              }}
              onBlur={() => {
                resetCalloutTextEditKey(effect.id);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  resetCalloutTextEditKey(effect.id);
                }
              }}
              onChange={(e) => {
                const text = e.target.value;
                onUpdate(
                  (prev) =>
                    prev.kind === "callout" && prev.annotation.type === "text"
                      ? { ...prev, annotation: { ...prev.annotation, text } }
                      : prev,
                  {
                    coalesceKey: getOrStartCalloutTextEditKey(effect.id),
                    coalesceWindowMs: Number.POSITIVE_INFINITY,
                  },
                );
              }}
              className="h-7 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-foreground"
            />
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-[11px] text-muted-foreground">文字字号</span>
            <SegmentedRow
              ariaLabel="文字标注字号"
              options={[
                { id: 18, label: "小" },
                { id: 28, label: "中" },
                { id: 40, label: "大" },
              ]}
              value={ann.fontSize <= 22 ? 18 : ann.fontSize >= 34 ? 40 : 28}
              onChange={(fontSize) =>
                onUpdate((prev) =>
                  prev.kind === "callout" && prev.annotation.type === "text"
                    ? { ...prev, annotation: { ...prev.annotation, fontSize } }
                    : prev,
                )
              }
            />
          </div>
        </>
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
              onUpdate(
                (prev) =>
                  prev.kind === "callout" && prev.annotation.type === "step"
                    ? { ...prev, annotation: { ...prev.annotation, stepNumber } }
                    : prev,
                { coalesceKey: `callout-step:${effect.id}`, coalesceWindowMs: 1200 },
              );
            }}
            className="h-7 w-20 rounded-md border border-border bg-background px-2 font-mono text-xs text-foreground outline-none focus:border-foreground"
          />
        </div>
      ) : null}

      {ann.type !== "text" ? (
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
      ) : null}

      <div className="flex flex-col gap-1.5 rounded-md border border-border/70 bg-card/70 p-2">
        <div className="flex items-center justify-between gap-1">
          <span className="text-[10.5px] text-muted-foreground">标注位置</span>
          <button
            type="button"
            onClick={() =>
              onUpdate((prev) =>
                prev.kind === "callout"
                  ? {
                      ...prev,
                      annotation: centerCalloutAnnotation(prev.annotation, safeW, safeH),
                    }
                  : prev,
              )
            }
            className="inline-flex h-5 items-center gap-1 rounded border border-border/75 bg-background px-1.5 text-[10px] text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground"
            title="将标注居中到画面中心"
          >
            <AlignCenterIcon className="size-2.5" />
            <span>居中</span>
          </button>
        </div>
        <div className="grid grid-cols-2 gap-1.5 font-mono text-[10px] text-muted-foreground tabular-nums">
          <div className="flex items-center justify-between rounded bg-background/70 px-1.5 py-0.5">
            <span>X</span>
            <span className="text-foreground">{posXPercent}%</span>
          </div>
          <div className="flex items-center justify-between rounded bg-background/70 px-1.5 py-0.5">
            <span>Y</span>
            <span className="text-foreground">{posYPercent}%</span>
          </div>
        </div>
        <p className="text-[10px] leading-relaxed text-muted-foreground">{stageDragHint}</p>
      </div>
    </div>
  );
}
