import {
  DEFAULT_RECORDING_EFFECTS,
  type FramePresetId,
  type RecordingCountdownSeconds,
  type RecordingDefaultEffectsConfig,
  type RecordingDefaultEffectsPreset,
  type RecordingFormat,
  type RecordingFps,
  type RecordingPreferences,
} from "@snap/core";
import { AudioLevelMeter, Kbd, Separator, cn } from "@snap/design";
import {
  AlertCircleIcon,
  CheckIcon,
  ChevronDownIcon,
  MicIcon,
  MicOffIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  Volume2Icon,
  VolumeXIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef } from "react";
import type { AudioDevicesSnapshot } from "../../../shared/ipc";

export type PreRecordPopoverKind = "mic" | "effects" | "advanced" | null;

const EFFECTS_PRESET_ITEMS: readonly {
  readonly id: RecordingDefaultEffectsPreset;
  readonly label: string;
  readonly shortLabel: string;
  readonly hint: string;
}[] = [
  { id: "demo-pro", label: "演示增强", shortLabel: "增强", hint: "画框 · 平滑光标 · 点击缩放" },
  {
    id: "clean-frame",
    label: "简洁画框",
    shortLabel: "画框",
    hint: "画框 · 平滑光标 · 不自动缩放",
  },
  { id: "raw", label: "纯净原画", shortLabel: "原画", hint: "无画框 · 原始坐标矢量光标" },
] as const;

const BACKDROP_QUICK_ITEMS: readonly { readonly id: FramePresetId; readonly label: string }[] = [
  { id: "pr-compact", label: "深灰紧凑" },
  { id: "presentation-16-9", label: "16:9 演示" },
  { id: "light-card", label: "浅色卡片" },
  { id: "none", label: "无画框" },
] as const;

export interface PreRecordDockProps {
  readonly left: number;
  readonly top: number;
  readonly viewportHeight: number;
  readonly isDragging: boolean;
  readonly starting: boolean;
  readonly prefs: RecordingPreferences;
  readonly audioDevices: AudioDevicesSnapshot | null;
  readonly micTestActive: boolean;
  readonly micTestRms: number;
  readonly micTestError: string | null;
  readonly openPopover: PreRecordPopoverKind;
  readonly onOpenPopoverChange: (next: PreRecordPopoverKind) => void;
  readonly onUpdatePrefs: (patch: Partial<RecordingPreferences>) => void;
  readonly onToggleMicTest: () => void;
  readonly onBegin: () => void;
  readonly onCancel: () => void;
  readonly onMeasureSize: (size: { readonly width: number; readonly height: number }) => void;
}

export function PreRecordDock({
  left,
  top,
  viewportHeight,
  isDragging,
  starting,
  prefs,
  audioDevices,
  micTestActive,
  micTestRms,
  micTestError,
  openPopover,
  onOpenPopoverChange,
  onUpdatePrefs,
  onToggleMicTest,
  onBegin,
  onCancel,
  onMeasureSize,
}: PreRecordDockProps) {
  const dockRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = dockRef.current;
    if (!el) return;
    const notify = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        onMeasureSize({ width: Math.ceil(rect.width), height: Math.ceil(rect.height) });
      }
    };
    notify();
    const observer = new ResizeObserver(notify);
    observer.observe(el);
    return () => observer.disconnect();
  }, [onMeasureSize]);

  const isGif = prefs.format === "gif";
  const isSilent = isGif || (!prefs.captureSystemAudio && !prefs.captureMicrophone);
  const openAbove = top > viewportHeight - 260;
  const showEchoHint = Boolean(
    audioDevices?.echoRisk || (prefs.captureSystemAudio && prefs.captureMicrophone),
  );
  const inputDevices = audioDevices?.inputs ?? [];

  function setFormat(format: RecordingFormat) {
    if (prefs.format === format) return;
    onUpdatePrefs({ format });
  }

  function setFps(fps: RecordingFps) {
    if (prefs.fps === fps) return;
    onUpdatePrefs({ fps });
  }

  function setCountdown(countdownSeconds: RecordingCountdownSeconds) {
    if (prefs.countdownSeconds === countdownSeconds) return;
    onUpdatePrefs({ countdownSeconds });
  }

  const defaultEffects: RecordingDefaultEffectsConfig =
    prefs.defaultEffects ?? DEFAULT_RECORDING_EFFECTS;
  const activeEffectMeta =
    EFFECTS_PRESET_ITEMS.find((item) => item.id === defaultEffects.preset) ??
    EFFECTS_PRESET_ITEMS[0]!;

  function updateDefaultEffects(patch: Partial<RecordingDefaultEffectsConfig>) {
    onUpdatePrefs({
      defaultEffects: {
        ...defaultEffects,
        ...patch,
      },
    });
  }

  function selectEffectsPreset(preset: RecordingDefaultEffectsPreset) {
    if (preset === "demo-pro") {
      updateDefaultEffects({
        preset: "demo-pro",
        backdropPreset:
          defaultEffects.backdropPreset === "none" ? "pr-compact" : defaultEffects.backdropPreset,
        cursorEnhanced: true,
        clickRipple: true,
        autoZoom: true,
      });
    } else if (preset === "clean-frame") {
      updateDefaultEffects({
        preset: "clean-frame",
        backdropPreset:
          defaultEffects.backdropPreset === "none" ? "pr-compact" : defaultEffects.backdropPreset,
        cursorEnhanced: true,
        clickRipple: true,
        autoZoom: false,
      });
    } else {
      updateDefaultEffects({
        preset: "raw",
        backdropPreset: "none",
        cursorEnhanced: false,
        clickRipple: false,
        autoZoom: false,
      });
    }
  }

  return (
    <div
      ref={dockRef}
      onPointerDown={(e) => e.stopPropagation()}
      className="fixed z-30 flex h-10 max-w-[calc(100vw-24px)] items-center gap-1 rounded-xl bg-popover p-1 text-popover-foreground whitespace-nowrap shadow-[var(--shadow-overlay)] transition-opacity duration-150"
      style={{
        left: `${left}px`,
        top: `${top}px`,
        opacity: isDragging ? 0.25 : 1,
        pointerEvents: isDragging ? "none" : "auto",
      }}
    >
      {/* Format Segmented Toggle: MP4 | GIF */}
      <div
        role="radiogroup"
        aria-label="录制格式 (G 切换)"
        className="inline-flex h-8 shrink-0 items-center gap-0.5 rounded-lg border border-border bg-muted p-0.5"
      >
        {(["mp4", "gif"] as const).map((fmt) => {
          const active = prefs.format === fmt;
          return (
            <button
              key={fmt}
              type="button"
              role="radio"
              aria-checked={active}
              title={`切换格式 ${fmt.toUpperCase()} (G)`}
              onClick={() => setFormat(fmt)}
              className={cn(
                "inline-flex h-6.5 shrink-0 items-center justify-center rounded-md px-2 font-mono text-[11px] font-medium uppercase transition-colors",
                active
                  ? "bg-card text-foreground shadow-[var(--shadow-btn-secondary)]"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {fmt}
            </button>
          );
        })}
      </div>

      <Separator orientation="vertical" className="mx-0.5 h-5 shrink-0" />

      {/* System Audio Toggle (A) */}
      <button
        type="button"
        aria-pressed={prefs.captureSystemAudio && !isGif}
        disabled={isGif}
        title={isGif ? "GIF 动图不包含音轨" : "开关系统音频 (A)"}
        onClick={() => onUpdatePrefs({ captureSystemAudio: !prefs.captureSystemAudio })}
        className={cn(
          "inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border px-2 text-xs font-medium transition-colors disabled:pointer-events-none disabled:opacity-45",
          prefs.captureSystemAudio && !isGif
            ? "border-border bg-secondary text-foreground shadow-[var(--shadow-btn-secondary)]"
            : "border-transparent text-muted-foreground hover:bg-muted hover:text-foreground",
        )}
      >
        {prefs.captureSystemAudio && !isGif ? (
          <Volume2Icon className="size-3.5 shrink-0" />
        ) : (
          <VolumeXIcon className="size-3.5 shrink-0" />
        )}
        <span>系统音</span>
        <Kbd>A</Kbd>
      </button>

      {/* Microphone Split Control (M + Read-Only Device Popover) */}
      <div className="relative flex shrink-0 items-center">
        <button
          type="button"
          aria-pressed={prefs.captureMicrophone && !isGif}
          disabled={isGif}
          title={isGif ? "GIF 动图不包含音轨" : "开关麦克风 (M)"}
          onClick={() => onUpdatePrefs({ captureMicrophone: !prefs.captureMicrophone })}
          className={cn(
            "inline-flex h-8 shrink-0 items-center gap-1 rounded-l-lg border border-r-0 px-2 text-xs font-medium transition-colors disabled:pointer-events-none disabled:opacity-45",
            prefs.captureMicrophone && !isGif
              ? "border-border bg-secondary text-foreground shadow-[var(--shadow-btn-secondary)]"
              : "border-transparent text-muted-foreground hover:bg-muted hover:text-foreground",
          )}
        >
          {prefs.captureMicrophone && !isGif ? (
            <MicIcon className="size-3.5 shrink-0" />
          ) : (
            <MicOffIcon className="size-3.5 shrink-0" />
          )}
          <span>麦克风</span>
          <Kbd>M</Kbd>
        </button>
        <button
          type="button"
          aria-label="选择麦克风设备与测试"
          aria-expanded={openPopover === "mic"}
          disabled={isGif}
          title="选择麦克风设备与测试"
          onClick={() => onOpenPopoverChange(openPopover === "mic" ? null : "mic")}
          className={cn(
            "inline-flex h-8 w-5 shrink-0 items-center justify-center rounded-r-lg border transition-colors disabled:pointer-events-none disabled:opacity-45",
            openPopover === "mic" || (prefs.captureMicrophone && !isGif)
              ? "border-border bg-secondary text-foreground"
              : "border-transparent text-muted-foreground hover:bg-muted hover:text-foreground",
          )}
        >
          <ChevronDownIcon className="size-3 shrink-0" />
        </button>

        {openPopover === "mic" && !isGif ? (
          <div
            onPointerDown={(e) => e.stopPropagation()}
            className={cn(
              "absolute left-0 z-40 flex w-64 flex-col gap-2 rounded-xl bg-popover p-2.5 text-xs text-popover-foreground whitespace-normal shadow-[var(--shadow-overlay)]",
              openAbove ? "bottom-full mb-2" : "top-full mt-2",
            )}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-foreground">麦克风设备（只读列表）</span>
              <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                {inputDevices.length} 台
              </span>
            </div>

            <div className="flex max-h-36 flex-col gap-0.5 overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              <button
                type="button"
                onClick={() => onUpdatePrefs({ microphoneDeviceId: null })}
                className={cn(
                  "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left transition-colors",
                  prefs.microphoneDeviceId === null
                    ? "bg-secondary font-medium text-foreground"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground",
                )}
              >
                <span className="min-w-0 truncate">系统默认麦克风</span>
                {prefs.microphoneDeviceId === null ? (
                  <CheckIcon className="size-3.5 shrink-0 text-foreground" />
                ) : null}
              </button>

              {inputDevices.map((dev) => {
                const selected = prefs.microphoneDeviceId === dev.id;
                return (
                  <button
                    key={dev.id}
                    type="button"
                    onClick={() => onUpdatePrefs({ microphoneDeviceId: dev.id })}
                    className={cn(
                      "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left transition-colors",
                      selected
                        ? "bg-secondary font-medium text-foreground"
                        : "text-muted-foreground hover:bg-muted hover:text-foreground",
                    )}
                  >
                    <span className="min-w-0 truncate">{dev.name}</span>
                    <span className="flex shrink-0 items-center gap-1">
                      {dev.isDefault ? (
                        <span className="rounded-sm bg-muted px-1 py-0.5 font-mono text-[9px] text-muted-foreground">
                          默认
                        </span>
                      ) : null}
                      {selected ? (
                        <CheckIcon className="size-3.5 shrink-0 text-foreground" />
                      ) : null}
                    </span>
                  </button>
                );
              })}

              {inputDevices.length === 0 ? (
                <span className="px-2 py-1 text-[11px] text-muted-foreground">
                  未检测到额外输入设备
                </span>
              ) : null}
            </div>

            <Separator />

            {/* Explicit Active Mic Test Trigger (never auto-opens mic) */}
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={onToggleMicTest}
                className={cn(
                  "inline-flex h-6.5 shrink-0 items-center gap-1.5 rounded-md border px-2 text-[11px] font-medium transition-colors",
                  micTestActive
                    ? "border-destructive/40 bg-destructive/10 text-destructive"
                    : "border-border bg-card text-foreground shadow-[var(--shadow-btn-secondary)] hover:bg-muted",
                )}
              >
                <MicIcon className="size-3 shrink-0" />
                <span>{micTestActive ? "停止测试" : "测试麦克风"}</span>
              </button>
              <AudioLevelMeter level={micTestRms} active={micTestActive} />
            </div>

            {micTestError ? (
              <div className="flex items-start gap-1.5 rounded-md bg-destructive/10 px-2 py-1 text-[11px] text-destructive">
                <AlertCircleIcon className="mt-0.5 size-3 shrink-0" />
                <span>{micTestError}</span>
              </div>
            ) : null}

            {showEchoHint ? (
              <div className="flex items-start gap-1.5 rounded-md bg-warning-soft px-2 py-1 text-[11px] text-warning">
                <AlertCircleIcon className="mt-0.5 size-3 shrink-0" />
                <span>系统音与麦克风同开可能产生扬声器回声，建议佩戴耳机。</span>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Explicit Silent Indicator when both audio channels are off */}
      {isSilent ? (
        <span className="inline-flex h-6 shrink-0 items-center rounded-md bg-muted px-1.5 text-[11px] text-muted-foreground">
          {isGif ? "GIF 无声" : "无声录制"}
        </span>
      ) : null}

      {/* Post-Record Base Effects Preset Popover */}
      <div className="relative flex shrink-0 items-center">
        <button
          type="button"
          aria-expanded={openPopover === "effects"}
          title={`录后自动特效：${activeEffectMeta.label}（${activeEffectMeta.hint}）`}
          onClick={() => onOpenPopoverChange(openPopover === "effects" ? null : "effects")}
          className={cn(
            "inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border px-2 text-xs font-medium transition-colors",
            openPopover === "effects"
              ? "border-border bg-secondary text-foreground"
              : defaultEffects.preset !== "raw"
                ? "border-border/60 bg-muted/60 text-foreground hover:bg-muted"
                : "border-transparent text-muted-foreground hover:bg-muted hover:text-foreground",
          )}
        >
          <SparklesIcon className="size-3.5 shrink-0" />
          <span>{activeEffectMeta.shortLabel}</span>
          <ChevronDownIcon className="size-3 shrink-0" />
        </button>

        {openPopover === "effects" ? (
          <div
            onPointerDown={(e) => e.stopPropagation()}
            className={cn(
              "absolute right-0 z-40 flex w-64 flex-col gap-2.5 rounded-xl bg-popover p-2.5 text-xs text-popover-foreground whitespace-normal shadow-[var(--shadow-overlay)]",
              openAbove ? "bottom-full mb-2" : "top-full mt-2",
            )}
          >
            <div className="flex flex-col gap-1">
              <span className="font-medium text-foreground">录后基础特效</span>
              <div
                role="radiogroup"
                aria-label="录后基础特效预设"
                className="grid grid-cols-3 gap-1 rounded-lg border border-border bg-muted p-0.5"
              >
                {EFFECTS_PRESET_ITEMS.map((item) => {
                  const active = defaultEffects.preset === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      onClick={() => selectEffectsPreset(item.id)}
                      className={cn(
                        "h-6 rounded-md text-[11px] font-medium transition-colors",
                        active
                          ? "bg-card text-foreground shadow-[var(--shadow-btn-secondary)]"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>
              <span className="text-[10px] text-muted-foreground">{activeEffectMeta.hint}</span>
            </div>

            {defaultEffects.preset !== "raw" ? (
              <>
                <div className="flex flex-col gap-1">
                  <span className="font-medium text-foreground">展示画框</span>
                  <div className="grid grid-cols-2 gap-1">
                    {BACKDROP_QUICK_ITEMS.map((frame) => {
                      const active = defaultEffects.backdropPreset === frame.id;
                      return (
                        <button
                          key={frame.id}
                          type="button"
                          onClick={() => updateDefaultEffects({ backdropPreset: frame.id })}
                          className={cn(
                            "h-6 rounded-md border px-2 text-[11px] font-medium transition-colors",
                            active
                              ? "border-foreground/30 bg-secondary text-foreground"
                              : "border-border bg-card/50 text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {frame.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="flex flex-col gap-1.5 border-t border-border pt-2">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={defaultEffects.cursorEnhanced}
                    onClick={() =>
                      updateDefaultEffects({
                        cursorEnhanced: !defaultEffects.cursorEnhanced,
                        clickRipple: !defaultEffects.cursorEnhanced,
                      })
                    }
                    className="flex items-center justify-between gap-2 rounded-md px-1 py-0.5 text-left hover:bg-muted"
                  >
                    <span className="text-[11px] text-foreground">光标平滑与点击波纹</span>
                    <span
                      className={cn(
                        "inline-flex size-4 items-center justify-center rounded border",
                        defaultEffects.cursorEnhanced
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-border bg-muted text-transparent",
                      )}
                    >
                      <CheckIcon className="size-3" />
                    </span>
                  </button>

                  <button
                    type="button"
                    role="switch"
                    aria-checked={defaultEffects.autoZoom}
                    onClick={() =>
                      updateDefaultEffects({
                        autoZoom: !defaultEffects.autoZoom,
                        preset: !defaultEffects.autoZoom ? "demo-pro" : "clean-frame",
                      })
                    }
                    className="flex items-center justify-between gap-2 rounded-md px-1 py-0.5 text-left hover:bg-muted"
                  >
                    <span className="text-[11px] text-foreground">点击自动聚焦缩放</span>
                    <span
                      className={cn(
                        "inline-flex size-4 items-center justify-center rounded border",
                        defaultEffects.autoZoom
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-border bg-muted text-transparent",
                      )}
                    >
                      <CheckIcon className="size-3" />
                    </span>
                  </button>
                </div>
              </>
            ) : null}

            <span className="text-[10px] leading-relaxed text-muted-foreground">
              录制期无损保存原片与光标轨迹，停录后可随时微调或一键还原。
            </span>
          </div>
        ) : null}
      </div>

      {/* Advanced Popover (30/60fps · 0s/3s countdown) */}
      <div className="relative flex shrink-0 items-center">
        <button
          type="button"
          aria-expanded={openPopover === "advanced"}
          title="帧率与倒计时设置"
          onClick={() => onOpenPopoverChange(openPopover === "advanced" ? null : "advanced")}
          className={cn(
            "inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border px-2 text-xs font-medium transition-colors",
            openPopover === "advanced"
              ? "border-border bg-secondary text-foreground"
              : "border-transparent text-muted-foreground hover:bg-muted hover:text-foreground",
          )}
        >
          <SlidersHorizontalIcon className="size-3.5 shrink-0" />
          <span>高级</span>
          <ChevronDownIcon className="size-3 shrink-0" />
        </button>

        {openPopover === "advanced" ? (
          <div
            onPointerDown={(e) => e.stopPropagation()}
            className={cn(
              "absolute right-0 z-40 flex w-56 flex-col gap-2.5 rounded-xl bg-popover p-2.5 text-xs text-popover-foreground whitespace-normal shadow-[var(--shadow-overlay)]",
              openAbove ? "bottom-full mb-2" : "top-full mt-2",
            )}
          >
            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between">
                <span className="font-medium text-foreground">帧率</span>
                {isGif ? (
                  <span className="font-mono text-[10px] text-muted-foreground">
                    GIF 固定 10fps
                  </span>
                ) : null}
              </div>
              <div
                role="radiogroup"
                aria-label="录制帧率"
                className="grid grid-cols-2 gap-1 rounded-lg border border-border bg-muted p-0.5"
              >
                {([30, 60] as const).map((fps) => (
                  <button
                    key={fps}
                    type="button"
                    role="radio"
                    aria-checked={prefs.fps === fps}
                    disabled={isGif}
                    onClick={() => setFps(fps)}
                    className={cn(
                      "h-6 rounded-md font-mono text-[11px] font-medium tabular-nums transition-colors disabled:opacity-45",
                      prefs.fps === fps
                        ? "bg-card text-foreground shadow-[var(--shadow-btn-secondary)]"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {fps} fps
                  </button>
                ))}
              </div>
            </div>

            <div className="flex flex-col gap-1">
              <span className="font-medium text-foreground">开录倒计时</span>
              <div
                role="radiogroup"
                aria-label="开录倒计时"
                className="grid grid-cols-2 gap-1 rounded-lg border border-border bg-muted p-0.5"
              >
                {([0, 3] as const).map((sec) => (
                  <button
                    key={sec}
                    type="button"
                    role="radio"
                    aria-checked={prefs.countdownSeconds === sec}
                    onClick={() => setCountdown(sec)}
                    className={cn(
                      "h-6 rounded-md font-mono text-[11px] font-medium tabular-nums transition-colors",
                      prefs.countdownSeconds === sec
                        ? "bg-card text-foreground shadow-[var(--shadow-btn-secondary)]"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {sec === 0 ? "0s 立即" : "3s 倒计时"}
                  </button>
                ))}
              </div>
            </div>
          </div>
        ) : null}
      </div>

      <Separator orientation="vertical" className="mx-0.5 h-5 shrink-0" />

      <button
        type="button"
        aria-label="取消录屏选区"
        title="取消 (Esc)"
        onClick={onCancel}
        className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
      >
        <XIcon className="size-4" />
      </button>

      {/* Primary Record CTA with 6px Destructive Dot */}
      <button
        type="button"
        disabled={starting}
        onClick={onBegin}
        className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-primary px-2.5 text-xs font-medium text-primary-foreground shadow-[var(--shadow-btn-primary)] hover:opacity-90 disabled:pointer-events-none disabled:opacity-50"
      >
        <span className="size-1.5 shrink-0 rounded-full bg-destructive" aria-hidden="true" />
        <span>录制</span>
        <Kbd className="bg-primary-foreground/15 text-primary-foreground">⏎</Kbd>
      </button>
    </div>
  );
}
