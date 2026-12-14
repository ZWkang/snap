import {
  CameraIcon,
  CheckIcon,
  CopyIcon,
  CrosshairIcon,
  ExternalLinkIcon,
  FolderOpenIcon,
  GripVerticalIcon,
  LockIcon,
  MonitorIcon,
  MoveRightIcon,
  PauseIcon,
  PinIcon,
  PinOffIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  ScanTextIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  SparklesIcon,
  TerminalIcon,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useState, type DragEvent } from "react";
import { cn } from "../../lib/utils";
import { LiveBeacon, TextShimmer } from "../motion/LiveStatus";
import { SPRING_SMOOTH, SPRING_SNAPPY, TRANSITION_FAST } from "../motion/presets";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../ui/dialog";
import { Kbd } from "../ui/kbd";
import { Separator } from "../ui/separator";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";

export type PermissionGuideStatus =
  | "granted"
  | "denied"
  | "restricted"
  | "not-determined"
  | "unknown";

export type WalkthroughBeat = "drag" | "toggle" | "relaunch";

type DragSubPhase = "grab" | "carry" | "dropped";

interface BeatSpec {
  readonly id: WalkthroughBeat;
  readonly stepNumber: string;
  readonly shortLabel: string;
  readonly caption: string;
  readonly durationMs: number;
}

const DRAG_BEAT: BeatSpec = {
  id: "drag",
  stepNumber: "01",
  shortLabel: "拖入列表",
  caption: "将应用图标直接拖入录屏列表",
  durationMs: 2650,
};

const WALKTHROUGH_BEATS: readonly BeatSpec[] = [
  DRAG_BEAT,
  {
    id: "toggle",
    stepNumber: "02",
    shortLabel: "打开开关",
    caption: "打开右侧开关允许读取画面",
    durationMs: 1850,
  },
  {
    id: "relaunch",
    stepNumber: "03",
    shortLabel: "重启生效",
    caption: "点「退出并重新打开」或返回续捕",
    durationMs: 2200,
  },
] as const;

const UNLOCKED_CAPABILITIES: readonly {
  readonly label: string;
  readonly icon: typeof CrosshairIcon;
}[] = [
  { label: "零延迟冻屏捕获", icon: CrosshairIcon },
  { label: "智能窗口吸附", icon: MonitorIcon },
  { label: "离线 Vision OCR", icon: ScanTextIcon },
] as const;

function getBeatSpec(beat: WalkthroughBeat): BeatSpec {
  return WALKTHROUGH_BEATS.find((item) => item.id === beat) ?? DRAG_BEAT;
}

function getNextBeat(beat: WalkthroughBeat): WalkthroughBeat {
  if (beat === "drag") return "toggle";
  if (beat === "toggle") return "relaunch";
  return "drag";
}

function resolvePointerTarget(
  beat: WalkthroughBeat,
  dragPhase: DragSubPhase,
): { readonly left: string; readonly top: number } {
  if (beat === "drag") {
    if (dragPhase === "grab") {
      return { left: "58px", top: 72 };
    }
    return { left: "calc(100% - 160px)", top: 88 };
  }
  if (beat === "toggle") {
    return { left: "calc(100% - 33px)", top: 91 };
  }
  return { left: "calc(100% - 108px)", top: 100 };
}

function MacVectorCursor({ pressing }: { readonly pressing: boolean }) {
  return (
    <motion.svg
      width="18"
      height="22"
      viewBox="0 0 18 22"
      fill="none"
      aria-hidden="true"
      animate={{ scale: pressing ? 0.86 : 1 }}
      transition={SPRING_SNAPPY}
      className="drop-shadow-[0_2px_6px_rgba(0,0,0,0.45)]"
    >
      <path
        d="M2.2 1.8L2.2 16.9L5.9 13.4L8.6 19.6L11.2 18.4L8.5 12.2L13.7 12.2L2.2 1.8Z"
        fill="#0a0a0a"
        stroke="#fafafa"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
    </motion.svg>
  );
}

export interface MacPermissionWalkthroughProps {
  readonly appName?: string;
  readonly granted?: boolean;
  readonly listening?: boolean;
  readonly activeBeat?: WalkthroughBeat;
  readonly onBeatChange?: (beat: WalkthroughBeat) => void;
  readonly autoPlay?: boolean;
  readonly className?: string;
}

/**
 * Choreographed two-zone miniature macOS walkthrough illustration:
 * Beat 01: Grab the .app icon from snap's guide and drag it into the System Settings list (when missing).
 * Beat 02: Flip the newly added row's toggle switch ON.
 * Beat 03: Confirm the macOS "Quit & Reopen" sheet to apply TCC changes.
 */
export function MacPermissionWalkthrough({
  appName = "snap",
  granted = false,
  listening = false,
  activeBeat,
  onBeatChange,
  autoPlay = true,
  className,
}: MacPermissionWalkthroughProps) {
  const [internalBeat, setInternalBeat] = useState<WalkthroughBeat>("drag");
  const [playing, setPlaying] = useState(autoPlay);
  const [dragPhase, setDragPhase] = useState<DragSubPhase>("grab");
  const [clickedInBeat, setClickedInBeat] = useState(false);
  const [rippleKey, setRippleKey] = useState(0);

  const beat = activeBeat ?? internalBeat;
  const spec = getBeatSpec(beat);
  const bundleLabel = `${appName}.app`;

  const setBeat = (next: WalkthroughBeat) => {
    setInternalBeat(next);
    onBeatChange?.(next);
  };

  // Drive internal choreography within each beat
  useEffect(() => {
    if (granted) {
      setClickedInBeat(false);
      setDragPhase("dropped");
      return;
    }

    setClickedInBeat(false);

    if (beat === "drag") {
      setDragPhase("grab");
      const carryTimer = window.setTimeout(() => {
        setDragPhase("carry");
      }, 420);
      const dropTimer = window.setTimeout(() => {
        setDragPhase("dropped");
        setRippleKey((n) => n + 1);
      }, 1580);
      return () => {
        window.clearTimeout(carryTimer);
        window.clearTimeout(dropTimer);
      };
    }

    setDragPhase("dropped");
    const delayMs = beat === "toggle" ? 420 : 560;
    const pressTimer = window.setTimeout(() => {
      setClickedInBeat(true);
      setRippleKey((n) => n + 1);
    }, delayMs);

    return () => {
      window.clearTimeout(pressTimer);
    };
  }, [beat, granted]);

  // Auto-advance choreographed loop while playing and not yet granted
  useEffect(() => {
    if (granted || !playing) return;

    const timer = window.setTimeout(() => {
      setBeat(getNextBeat(beat));
    }, spec.durationMs);

    return () => {
      window.clearTimeout(timer);
    };
  }, [beat, granted, playing, spec.durationMs]);

  const pointerTarget = resolvePointerTarget(beat, dragPhase);
  const isCarryingGhost = !granted && beat === "drag" && dragPhase === "carry";
  const isHoveringDropZone = isCarryingGhost;
  const isRowInserted = granted || beat !== "drag" || dragPhase === "dropped";
  const isSwitchOn = granted || beat === "relaunch" || (beat === "toggle" && clickedInBeat);
  const showRelaunchSheet = !granted && beat === "relaunch";
  const isRelaunchConfirmed = showRelaunchSheet && clickedInBeat;
  const isPressingNow =
    !granted &&
    ((beat === "drag" && (dragPhase === "grab" || dragPhase === "carry")) ||
      (beat === "toggle" && clickedInBeat) ||
      (beat === "relaunch" && clickedInBeat));
  const showRipple =
    !granted &&
    ((beat === "drag" && dragPhase === "dropped") ||
      (beat === "toggle" && clickedInBeat) ||
      (beat === "relaunch" && clickedInBeat));

  return (
    <div
      className={cn(
        "@container relative flex flex-col overflow-hidden rounded-xl border bg-background",
        className,
      )}
    >
      {/* Animated Two-Zone Drag-to-Add Stage */}
      <div
        className="relative flex h-[194px] w-full items-center justify-center overflow-hidden px-3 py-2.5"
        style={{
          backgroundImage: "radial-gradient(var(--dot-grid) 1px, transparent 1px)",
          backgroundSize: "14px 14px",
        }}
      >
        {/* Top-left Live Status Chip */}
        <div className="pointer-events-none absolute top-2 left-3 z-20 flex items-center gap-1.5 rounded-md border bg-popover px-2 py-0.5 text-[11px] shadow-[var(--shadow-card)]">
          {granted ? (
            <>
              <LiveBeacon active={false} tone="positive" />
              <span className="font-medium text-positive whitespace-nowrap">系统授权已生效</span>
            </>
          ) : listening ? (
            <>
              <LiveBeacon active tone="warning" />
              <TextShimmer active className="text-[11px] font-medium whitespace-nowrap">
                正在监听系统授权状态...
              </TextShimmer>
            </>
          ) : (
            <>
              <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                {spec.stepNumber}
              </span>
              <span className="text-muted-foreground whitespace-nowrap">拖拽授权示意</span>
            </>
          )}
        </div>

        {/* Top-right Play / Replay Controls */}
        {!granted ? (
          <div className="absolute top-2 right-3 z-20 flex items-center gap-1">
            <button
              type="button"
              onClick={() => setPlaying((prev) => !prev)}
              aria-label={playing ? "暂停引导动画" : "播放引导动画"}
              className="inline-flex size-6 items-center justify-center rounded-md border bg-popover text-muted-foreground shadow-[var(--shadow-card)] transition-colors hover:bg-muted hover:text-foreground"
            >
              {playing ? <PauseIcon className="size-3" /> : <PlayIcon className="size-3" />}
            </button>
            <button
              type="button"
              onClick={() => {
                setPlaying(true);
                setBeat("drag");
              }}
              aria-label="重播引导动画"
              className="inline-flex size-6 items-center justify-center rounded-md border bg-popover text-muted-foreground shadow-[var(--shadow-card)] transition-colors hover:bg-muted hover:text-foreground"
            >
              <RotateCcwIcon className="size-3" />
            </button>
          </div>
        ) : null}

        {/* Unified Two-Zone Choreography Container (476x142) */}
        <div className="relative mt-5 flex h-[142px] w-[476px] max-w-full shrink-0 items-stretch gap-2 select-none">
          {/* LEFT ZONE: Miniature snap Guide Card holding the draggable .app icon */}
          <div className="flex w-[116px] shrink-0 flex-col justify-between rounded-lg border bg-card p-2 shadow-[var(--shadow-card)]">
            <div className="flex items-center justify-between gap-1 text-[10px] text-muted-foreground">
              <span className="truncate font-medium text-foreground">snap 引导</span>
              <GripVerticalIcon className="size-2.5 shrink-0" />
            </div>

            <div
              className={cn(
                "flex flex-col items-center justify-center gap-1 rounded-md border border-dashed bg-background px-1.5 py-2 transition-opacity",
                isCarryingGhost
                  ? "border-foreground/30 opacity-40"
                  : beat === "drag"
                    ? "border-foreground/55 opacity-100"
                    : "border-border opacity-80",
              )}
            >
              <span className="inline-flex size-8 items-center justify-center rounded-lg border bg-primary text-primary-foreground shadow-[var(--shadow-card)]">
                <CameraIcon className="size-4" />
              </span>
              <span className="max-w-full truncate font-mono text-[10px] font-medium text-foreground">
                {bundleLabel}
              </span>
            </div>

            <span className="truncate text-center text-[9px] text-muted-foreground">
              {beat === "drag" ? "按住拖入右侧" : "已加入列表"}
            </span>
          </div>

          {/* CENTER CONNECTOR: Dashed Drag Trajectory */}
          <div className="flex w-5 shrink-0 flex-col items-center justify-center gap-0.5">
            <motion.div
              animate={{
                x: isCarryingGhost ? [0, 3, 0] : 0,
                opacity: beat === "drag" ? 1 : 0.35,
              }}
              transition={{ duration: 0.9, repeat: isCarryingGhost ? Number.POSITIVE_INFINITY : 0 }}
              className="text-foreground"
            >
              <MoveRightIcon className="size-4" />
            </motion.div>
          </div>

          {/* RIGHT ZONE: Miniature macOS System Settings Window */}
          <div className="relative flex min-w-0 flex-1 flex-col overflow-hidden rounded-lg border bg-card shadow-[var(--shadow-overlay)]">
            {/* Miniature Title Bar (24px) */}
            <div className="flex h-6 shrink-0 items-center justify-between gap-2 border-b bg-sidebar px-2.5">
              <div className="flex shrink-0 items-center gap-1" aria-hidden="true">
                <span className="size-1.5 rounded-full bg-border" />
                <span className="size-1.5 rounded-full bg-border" />
                <span className="size-1.5 rounded-full bg-border" />
              </div>
              <div className="flex min-w-0 items-center gap-1 text-[10px] text-muted-foreground">
                <LockIcon className="size-2.5 shrink-0" />
                <span className="truncate font-medium text-foreground">
                  隐私与安全性 › 录屏与系统录音
                </span>
              </div>
              <MonitorIcon className="size-2.5 shrink-0 text-muted-foreground" />
            </div>

            {/* Miniature List Body */}
            <div className="flex min-h-0 flex-1 flex-col gap-1 p-1.5">
              <div className="flex h-3 shrink-0 items-center justify-between px-1 text-[9px] text-muted-foreground">
                <span className="truncate">允许以下应用程序录制屏幕内容</span>
                <span className="shrink-0 font-mono">macOS</span>
              </div>

              {/* Drop-Target List Box */}
              <div
                className={cn(
                  "relative flex min-h-0 flex-1 flex-col gap-[3px] rounded-md border p-1 transition-colors",
                  isHoveringDropZone
                    ? "border-dashed border-foreground/75 bg-signal-soft/50"
                    : "border-border bg-background/60",
                )}
              >
                {/* Drop badge while dragging over */}
                <AnimatePresence>
                  {isHoveringDropZone ? (
                    <motion.span
                      key="drop-pill"
                      initial={{ opacity: 0, y: -3 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0 }}
                      transition={TRANSITION_FAST}
                      className="pointer-events-none absolute top-1 right-1 z-10 inline-flex items-center gap-0.5 rounded bg-positive px-1.5 py-0.5 text-[9px] font-medium text-white shadow-xs"
                    >
                      <PlusIcon className="size-2.5" />
                      松手添加
                    </motion.span>
                  ) : null}
                </AnimatePresence>

                {/* Existing Row 1: Terminal */}
                <div className="flex h-6 shrink-0 items-center justify-between gap-2 rounded px-1.5 text-[10px] text-muted-foreground opacity-65">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="inline-flex size-3.5 shrink-0 items-center justify-center rounded border bg-muted">
                      <TerminalIcon className="size-2" />
                    </span>
                    <span className="truncate">Terminal</span>
                  </div>
                  <span className="inline-flex h-3 w-5.5 shrink-0 items-center rounded-full border bg-muted p-0.5">
                    <span className="size-2 rounded-full bg-background" />
                  </span>
                </div>

                {/* Dynamically Inserted Target App Row */}
                <AnimatePresence initial={false}>
                  {isRowInserted ? (
                    <motion.div
                      key="inserted-app-row"
                      initial={{ opacity: 0, y: -5, scale: 0.96 }}
                      animate={{ opacity: 1, y: 0, scale: 1 }}
                      exit={{ opacity: 0, scale: 0.96 }}
                      transition={SPRING_SNAPPY}
                      className={cn(
                        "flex h-7 shrink-0 items-center justify-between gap-2 rounded-md border px-2 text-[11px] transition-colors",
                        isSwitchOn
                          ? "border-positive/40 bg-positive-soft"
                          : "border-foreground/45 bg-secondary shadow-[var(--shadow-card)]",
                      )}
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="inline-flex size-4 shrink-0 items-center justify-center rounded border bg-primary text-primary-foreground">
                          <CameraIcon className="size-2.5" />
                        </span>
                        <span className="truncate font-medium text-foreground">{appName}</span>
                        {beat === "drag" ? (
                          <span className="shrink-0 rounded bg-positive-soft px-1 text-[9px] font-medium text-positive">
                            已添加
                          </span>
                        ) : null}
                      </div>

                      {/* Animated macOS Toggle Switch */}
                      <div
                        className={cn(
                          "relative inline-flex h-4 w-7 shrink-0 items-center rounded-full border p-0.5 transition-colors duration-200",
                          isSwitchOn ? "border-positive bg-positive" : "border-input bg-muted",
                        )}
                      >
                        <motion.span
                          layout
                          transition={SPRING_SNAPPY}
                          className={cn(
                            "size-2.5 rounded-full bg-white shadow-xs",
                            isSwitchOn ? "ml-auto" : "ml-0",
                          )}
                        />
                      </div>
                    </motion.div>
                  ) : (
                    <motion.div
                      key="missing-placeholder"
                      initial={{ opacity: 0 }}
                      animate={{ opacity: 1 }}
                      exit={{ opacity: 0 }}
                      transition={TRANSITION_FAST}
                      className={cn(
                        "flex h-7 shrink-0 items-center justify-center rounded-md border border-dashed text-[10px] transition-colors",
                        isHoveringDropZone
                          ? "border-positive/60 bg-positive-soft/40 font-medium text-positive"
                          : "border-border text-muted-foreground/70",
                      )}
                    >
                      {isHoveringDropZone
                        ? `将「${bundleLabel}」放到此处`
                        : `列表中尚无「${appName}」`}
                    </motion.div>
                  )}
                </AnimatePresence>

                {/* Existing Row 3: Raycast */}
                <div className="flex h-5.5 shrink-0 items-center justify-between gap-2 rounded px-1.5 text-[10px] text-muted-foreground opacity-55">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="inline-flex size-3.5 shrink-0 items-center justify-center rounded border bg-muted">
                      <SparklesIcon className="size-2" />
                    </span>
                    <span className="truncate">Raycast</span>
                  </div>
                  <span className="inline-flex h-3 w-5.5 shrink-0 items-center justify-end rounded-full border border-border bg-muted p-0.5">
                    <span className="size-2 rounded-full bg-foreground/50" />
                  </span>
                </div>
              </div>
            </div>

            {/* Beat 3: Miniature macOS "退出并重新打开" Confirmation Sheet */}
            <AnimatePresence>
              {showRelaunchSheet ? (
                <motion.div
                  key="relaunch-sheet"
                  initial={{ opacity: 0, scale: 0.94, y: -6 }}
                  animate={{ opacity: 1, scale: 1, y: 0 }}
                  exit={{ opacity: 0, scale: 0.96, y: -4 }}
                  transition={SPRING_SNAPPY}
                  className="absolute inset-0 z-10 flex items-center justify-center bg-black/35 p-2.5"
                >
                  <div className="flex w-[224px] flex-col gap-2 rounded-lg border bg-popover p-2.5 shadow-[var(--shadow-overlay)]">
                    <div className="flex items-start gap-2">
                      <span className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-md border bg-primary text-primary-foreground">
                        <CameraIcon className="size-3" />
                      </span>
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <span className="truncate text-[11px] font-semibold text-foreground">
                          「{appName}」需重新打开以生效
                        </span>
                        <span className="text-[10px] leading-tight text-muted-foreground">
                          录屏权限将在应用重新启动后立即生效。
                        </span>
                      </div>
                    </div>
                    <div className="flex items-center justify-end gap-1.5 pt-0.5">
                      <span className="inline-flex h-5 items-center rounded border bg-secondary px-2 text-[10px] text-muted-foreground whitespace-nowrap">
                        稍后
                      </span>
                      <span
                        className={cn(
                          "inline-flex h-5 items-center gap-1 rounded px-2 text-[10px] font-medium whitespace-nowrap transition-colors",
                          isRelaunchConfirmed
                            ? "bg-positive text-white"
                            : "bg-primary text-primary-foreground",
                        )}
                      >
                        {isRelaunchConfirmed ? <CheckIcon className="size-2.5" /> : null}
                        {isRelaunchConfirmed ? "已确认" : "退出并重新打开"}
                      </span>
                    </div>
                  </div>
                </motion.div>
              ) : null}
            </AnimatePresence>
          </div>

          {/* Granted Verified Overlay (covers full two-zone stage cleanly) */}
          <AnimatePresence>
            {granted ? (
              <motion.div
                key="granted-overlay"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={TRANSITION_FAST}
                className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 rounded-lg border bg-card/98 p-4 text-center shadow-[var(--shadow-overlay)]"
              >
                <motion.div
                  initial={{ scale: 0.72, opacity: 0 }}
                  animate={{ scale: 1, opacity: 1 }}
                  transition={SPRING_SNAPPY}
                  className="inline-flex size-9 items-center justify-center rounded-full border border-positive/35 bg-positive-soft text-positive"
                >
                  <ShieldCheckIcon className="size-5" />
                </motion.div>
                <div className="flex flex-col gap-0.5">
                  <span className="text-xs font-semibold text-foreground">屏幕录制权限已就绪</span>
                  <span className="text-[11px] text-muted-foreground">
                    已解锁全部 macOS 原生捕屏与视觉能力
                  </span>
                </div>
                <div className="flex flex-wrap items-center justify-center gap-1.5">
                  {UNLOCKED_CAPABILITIES.map((cap) => {
                    const Icon = cap.icon;
                    return (
                      <span
                        key={cap.label}
                        className="inline-flex items-center gap-1 rounded-md border bg-background px-2 py-0.5 text-[10px] text-foreground whitespace-nowrap"
                      >
                        <Icon className="size-2.5 text-positive" />
                        {cap.label}
                      </span>
                    );
                  })}
                </div>
              </motion.div>
            ) : null}
          </AnimatePresence>

          {/* Choreographed Vector Pointer, Floating Ghost .app Icon & Click Ripple */}
          {!granted ? (
            <>
              {/* Click / Drop Ripple Pulse */}
              <AnimatePresence>
                {showRipple ? (
                  <motion.span
                    key={`ripple-${rippleKey}`}
                    initial={{ scale: 0.35, opacity: 0.72 }}
                    animate={{ scale: 1.9, opacity: 0 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.55, ease: [0.22, 1, 0.36, 1] }}
                    className="pointer-events-none absolute z-20 size-7 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-foreground"
                    style={{ left: pointerTarget.left, top: pointerTarget.top }}
                  />
                ) : null}
              </AnimatePresence>

              {/* macOS Pointer Cursor (+ Ghost .app Icon Badge during Drag-to-Add) */}
              <motion.div
                aria-hidden="true"
                initial={{ left: "34px", top: 96, opacity: 0 }}
                animate={{
                  left: pointerTarget.left,
                  top: pointerTarget.top - 2,
                  opacity: 1,
                }}
                transition={SPRING_SMOOTH}
                className="pointer-events-none absolute z-30 -ml-0.5"
              >
                {/* Floating Ghost .app Drag Preview attached to cursor during Beat 1 carry */}
                <AnimatePresence>
                  {isCarryingGhost ? (
                    <motion.div
                      key="drag-ghost"
                      initial={{ opacity: 0, scale: 0.8 }}
                      animate={{ opacity: 0.96, scale: 1 }}
                      exit={{ opacity: 0, scale: 0.72 }}
                      transition={SPRING_SNAPPY}
                      className="absolute -top-6 -left-5 flex items-center gap-1 rounded-lg border bg-popover px-1.5 py-1 shadow-[var(--shadow-overlay)]"
                    >
                      <span className="inline-flex size-5 items-center justify-center rounded-md bg-primary text-primary-foreground">
                        <CameraIcon className="size-3" />
                      </span>
                      <span className="font-mono text-[9px] font-medium text-foreground whitespace-nowrap">
                        {bundleLabel}
                      </span>
                      <span className="absolute -top-1.5 -right-1.5 inline-flex size-3.5 items-center justify-center rounded-full bg-positive text-white shadow-xs">
                        <PlusIcon className="size-2.5" />
                      </span>
                    </motion.div>
                  ) : null}
                </AnimatePresence>

                <MacVectorCursor pressing={isPressingNow} />
              </motion.div>
            </>
          ) : null}
        </div>
      </div>

      {/* Synchronized Interactive 3-Step Strip */}
      <div className="flex flex-col gap-1.5 border-t bg-card px-3 py-2 @[460px]:flex-row @[460px]:items-center @[460px]:justify-between">
        <div className="flex shrink-0 items-center gap-1">
          {WALKTHROUGH_BEATS.map((item) => {
            const active = !granted && beat === item.id;
            const completed =
              granted ||
              (beat === "toggle" && item.id === "drag") ||
              (beat === "relaunch" && (item.id === "drag" || item.id === "toggle"));
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setPlaying(false);
                  setBeat(item.id);
                }}
                className={cn(
                  "inline-flex h-6 items-center gap-1 rounded-md border px-2 text-[11px] whitespace-nowrap transition-colors",
                  active
                    ? "border-foreground/35 bg-signal-soft font-medium text-foreground"
                    : completed
                      ? "border-positive/30 bg-positive-soft text-positive"
                      : "border-transparent bg-transparent text-muted-foreground hover:bg-muted hover:text-foreground",
                )}
              >
                {completed ? (
                  <CheckIcon className="size-3 shrink-0" />
                ) : (
                  <span className="font-mono text-[10px] tabular-nums">{item.stepNumber}</span>
                )}
                <span>{item.shortLabel}</span>
              </button>
            );
          })}
        </div>

        <span className="min-w-0 text-[11px] leading-snug text-muted-foreground @[460px]:truncate @[460px]:text-right">
          {granted ? "捕获通道已通过 macOS 校验" : spec.caption}
        </span>
      </div>
    </div>
  );
}

export interface PermissionGuideModalProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly status: PermissionGuideStatus;
  readonly appName?: string;
  readonly appBundlePath?: string | null;
  readonly isPackaged?: boolean;
  readonly listening?: boolean;
  readonly pinned?: boolean;
  readonly onOpenSettings: () => void | Promise<void>;
  readonly onRelaunch: () => void | Promise<void>;
  readonly onRefresh?: () => void | Promise<void>;
  readonly onTogglePinned?: () => void | Promise<void>;
  readonly onStartAppDrag?: () => void;
  readonly onRevealAppInFinder?: () => void | Promise<void>;
  readonly onCopyAppPath?: () => void | Promise<void>;
  readonly onStartCapture?: () => void | Promise<void>;
}

/**
 * Full 2-2-1 Vercel Geist macOS Screen Recording Permission Onboarding Modal.
 * Features a real native draggable .app tile that drops directly into System Settings,
 * paired with a choreographed 3-beat walkthrough. Fits cleanly down to 780x540.
 */
export function PermissionGuideModal({
  open,
  onOpenChange,
  status,
  appName = "snap",
  appBundlePath = null,
  isPackaged = true,
  listening = false,
  pinned = false,
  onOpenSettings,
  onRelaunch,
  onRefresh,
  onTogglePinned,
  onStartAppDrag,
  onRevealAppInFinder,
  onCopyAppPath,
  onStartCapture,
}: PermissionGuideModalProps) {
  const [draggingApp, setDraggingApp] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);

  const granted = status === "granted";
  const bundleLabel = `${appName}.app`;

  function handleDragStart(event: DragEvent<HTMLDivElement>) {
    setDraggingApp(true);
    if (onStartAppDrag) {
      event.preventDefault();
      onStartAppDrag();
      window.setTimeout(() => setDraggingApp(false), 1200);
      return;
    }
    event.dataTransfer.effectAllowed = "copy";
    event.dataTransfer.setData("text/plain", appBundlePath ?? `/Applications/${bundleLabel}`);
  }

  async function handleCopyPathClick() {
    if (!onCopyAppPath) return;
    await onCopyAppPath();
    setCopiedPath(true);
    window.setTimeout(() => setCopiedPath(false), 1500);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton
        className="max-h-[calc(100vh-2rem)] w-[calc(100%-2rem)] gap-3 overflow-y-auto border bg-popover p-4 shadow-[var(--shadow-overlay)] backdrop-blur-none sm:max-w-[580px]"
      >
        <DialogHeader className="gap-1 pr-7">
          <div className="flex min-w-0 items-center gap-2">
            <span
              className={cn(
                "inline-flex size-6 shrink-0 items-center justify-center rounded-md border",
                granted
                  ? "border-positive/35 bg-positive-soft text-positive"
                  : "border-warning/35 bg-warning-soft text-warning",
              )}
            >
              {granted ? (
                <ShieldCheckIcon className="size-3.5" />
              ) : (
                <ShieldAlertIcon className="size-3.5" />
              )}
            </span>
            <DialogTitle className="min-w-0 truncate text-sm font-semibold tracking-tight">
              {granted ? "macOS 屏幕录制权限已就绪" : "拖入并开启 macOS「屏幕录制」权限"}
            </DialogTitle>
            <Badge
              variant={granted ? "positive" : listening ? "warning" : "secondary"}
              className="shrink-0 whitespace-nowrap"
            >
              {granted ? "已授权" : listening ? "监听中" : "需授权"}
            </Badge>
          </div>
          <DialogDescription className="text-xs leading-relaxed">
            {granted
              ? "snap 已获得屏幕像素读取权限，所有截屏、取色与离线 Vision OCR 均在本地完成。"
              : "若列表中尚未出现应用，可直接把下方应用图标拖进系统设置「录屏与系统录音」列表。"}
          </DialogDescription>
        </DialogHeader>

        {/* Choreographed Drag-to-Add macOS System Settings Walkthrough */}
        <MacPermissionWalkthrough appName={appName} granted={granted} listening={listening} />

        {/* Real Native Draggable .app Dock (or Verified Assurance Bar) */}
        {!granted ? (
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-xl border bg-card p-2">
            {/* Native macOS Draggable .app Icon Chip */}
            <div
              draggable
              onDragStart={handleDragStart}
              onDragEnd={() => setDraggingApp(false)}
              title={
                appBundlePath
                  ? `按住拖拽 ${bundleLabel} 至系统设置「录屏与系统录音」列表 (${appBundlePath})`
                  : `按住拖拽 ${bundleLabel} 至系统设置「录屏与系统录音」列表`
              }
              className={cn(
                "flex min-w-0 flex-1 cursor-grab items-center gap-2 rounded-lg border border-dashed bg-background px-2.5 py-1.5 transition-colors select-none active:cursor-grabbing",
                draggingApp
                  ? "border-positive bg-positive-soft/40"
                  : "border-foreground/35 hover:border-foreground/65 hover:bg-secondary/60",
              )}
            >
              <GripVerticalIcon className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-md border bg-primary text-primary-foreground shadow-[var(--shadow-card)]">
                <CameraIcon className="size-3.5" />
              </span>
              <div className="flex min-w-0 flex-1 flex-col">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate font-mono text-xs font-semibold text-foreground">
                    {bundleLabel}
                  </span>
                  <span className="shrink-0 rounded bg-signal-soft px-1.5 py-0.5 text-[10px] font-medium text-foreground whitespace-nowrap">
                    {draggingApp ? "拖向系统设置列表..." : "按住拖入列表"}
                  </span>
                </div>
                <span className="truncate text-[11px] text-muted-foreground">
                  {!isPackaged
                    ? "开发模式宿主包 · 拖进系统设置列表或点 + 添加"
                    : "按住拖进「录屏与系统录音」列表松手即可"}
                </span>
              </div>
            </div>

            {/* Quick Fallback Tools: Finder Reveal, Copy Path, Pin Floating */}
            <div className="flex shrink-0 items-center gap-1 whitespace-nowrap">
              {onRevealAppInFinder ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        size="icon-sm"
                        variant="outline"
                        aria-label={`在 Finder 中显示 ${bundleLabel}`}
                        onClick={() => void onRevealAppInFinder()}
                      >
                        <FolderOpenIcon className="size-3.5" />
                      </Button>
                    }
                  />
                  <TooltipContent>在 Finder 中显示 {bundleLabel}</TooltipContent>
                </Tooltip>
              ) : null}

              {onCopyAppPath ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        size="icon-sm"
                        variant="outline"
                        aria-label={`复制 ${bundleLabel} 路径`}
                        onClick={() => void handleCopyPathClick()}
                      >
                        {copiedPath ? (
                          <CheckIcon className="size-3.5 text-positive" />
                        ) : (
                          <CopyIcon className="size-3.5" />
                        )}
                      </Button>
                    }
                  />
                  <TooltipContent>复制路径（点系统设置 + 后按 ⌘⇧G 粘贴）</TooltipContent>
                </Tooltip>
              ) : null}

              {onTogglePinned ? (
                <Button
                  size="xs"
                  variant={pinned ? "secondary" : "outline"}
                  className="h-7 shrink-0 whitespace-nowrap"
                  onClick={() => void onTogglePinned()}
                >
                  {pinned ? (
                    <PinIcon data-icon="inline-start" className="size-3" />
                  ) : (
                    <PinOffIcon data-icon="inline-start" className="size-3" />
                  )}
                  {pinned ? "已置顶" : "置顶"}
                </Button>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="flex min-w-0 items-center justify-between gap-2 rounded-lg border bg-card px-3 py-2 text-[11px] text-muted-foreground">
            <div className="flex min-w-0 items-center gap-1.5">
              <LockIcon className="size-3.5 shrink-0 text-positive" />
              <span className="min-w-0 truncate">
                可随时按 ⌃⇧A 发起冻屏捕获，或在系统设置中管理此权限。
              </span>
            </div>
          </div>
        )}

        <Separator />

        {/* Footer Action Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
            {onRefresh && !granted ? (
              <Button size="sm" variant="ghost" onClick={() => void onRefresh()}>
                <RefreshCwIcon data-icon="inline-start" className="size-3.5" />
                刷新状态
              </Button>
            ) : (
              <Button size="sm" variant="ghost" onClick={() => void onOpenSettings()}>
                <ExternalLinkIcon data-icon="inline-start" className="size-3.5" />
                系统设置
              </Button>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2 whitespace-nowrap">
            {granted ? (
              <>
                <Button size="sm" variant="outline" onClick={() => onOpenChange(false)}>
                  完成
                </Button>
                {onStartCapture ? (
                  <Button
                    size="sm"
                    onClick={() => {
                      onOpenChange(false);
                      void onStartCapture();
                    }}
                  >
                    <CrosshairIcon data-icon="inline-start" className="size-3.5" />
                    开始捕获
                    <Kbd className="border-white/25 bg-white/15 text-current">⌃⇧A</Kbd>
                  </Button>
                ) : null}
              </>
            ) : (
              <>
                <Button size="sm" variant="outline" onClick={() => void onRelaunch()}>
                  <RefreshCwIcon data-icon="inline-start" className="size-3.5" />
                  已开启 · 重启续捕
                </Button>
                <Button size="sm" onClick={() => void onOpenSettings()}>
                  <ExternalLinkIcon data-icon="inline-start" className="size-3.5" />
                  {listening ? "再次打开系统设置" : "打开系统设置"}
                </Button>
              </>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
