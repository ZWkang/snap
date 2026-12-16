import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckIcon,
  CopyIcon,
  CrosshairIcon,
  ExternalLinkIcon,
  FolderOpenIcon,
  GripVerticalIcon,
  LockIcon,
  MonitorIcon,
  RefreshCwIcon,
  ScanTextIcon,
  ShieldCheckIcon,
  XIcon,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useRef, useState, type CSSProperties, type DragEvent } from "react";
import { cn } from "../../lib/utils";
import { LiveBeacon } from "../motion/LiveStatus";
import { SPRING_SNAPPY, TRANSITION_FAST } from "../motion/presets";
import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";
import { Separator } from "../ui/separator";

export type CompanionGuidePhase = "intro" | "companion" | "granted";
export type CompanionDockSide = "center" | "right" | "left";

export interface PermissionCompanionCardProps {
  readonly phase: CompanionGuidePhase;
  readonly dockSide?: CompanionDockSide;
  readonly appName?: string;
  readonly appBundlePath?: string | null;
  readonly isPackaged?: boolean;
  /** Enables Electron frameless window drag region on the header bar */
  readonly windowDragRegion?: boolean;
  readonly onStartFlow: () => void | Promise<void>;
  readonly onReopenSettings?: () => void | Promise<void>;
  readonly onStartAppDrag?: () => void;
  readonly onRevealAppInFinder?: () => void | Promise<void>;
  readonly onCopyAppPath?: () => void | Promise<void>;
  readonly onRelaunch: () => void | Promise<void>;
  readonly onSkipToStudio: () => void | Promise<void>;
  readonly onCompleteToCapture: () => void | Promise<void>;
  readonly onClose: () => void | Promise<void>;
  readonly className?: string;
}

const CAPABILITY_PILLS: readonly {
  readonly label: string;
  readonly icon: typeof CrosshairIcon;
}[] = [
  { label: "冻屏捕获", icon: CrosshairIcon },
  { label: "窗口吸附", icon: MonitorIcon },
  { label: "离线 OCR", icon: ScanTextIcon },
] as const;

interface AppRegionStyle extends CSSProperties {
  WebkitAppRegion?: "drag" | "no-drag";
}

const DRAG_STYLE: AppRegionStyle = { WebkitAppRegion: "drag" };
const NO_DRAG_STYLE: AppRegionStyle = { WebkitAppRegion: "no-drag" };

function SnapEmblem({ className }: { readonly className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cn("size-5", className)}
    >
      <path d="M4 9V6a2 2 0 0 1 2-2h3" />
      <path d="M15 4h3a2 2 0 0 1 2 2v3" />
      <path d="M20 15v3a2 2 0 0 1-2 2h-3" />
      <path d="M9 20H6a2 2 0 0 1-2-2v-3" />
      <circle cx="12" cy="12" r="2" fill="currentColor" stroke="none" />
    </svg>
  );
}

/**
 * Progressive single-focus macOS Screen Recording onboarding card.
 * Designed for a dedicated compact window that docks flush beside System Settings.
 */
export function PermissionCompanionCard({
  phase,
  dockSide = "center",
  appName = "snap",
  appBundlePath = null,
  isPackaged = true,
  windowDragRegion = false,
  onStartFlow,
  onReopenSettings,
  onStartAppDrag,
  onRevealAppInFinder,
  onCopyAppPath,
  onRelaunch,
  onSkipToStudio,
  onCompleteToCapture,
  onClose,
  className,
}: PermissionCompanionCardProps) {
  const [dragging, setDragging] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const bundleLabel = `${appName}.app`;
  const showLeftArrow = dockSide === "right";
  const showRightArrow = dockSide === "left";

  function handleDragStart(event: DragEvent<HTMLDivElement>) {
    if (onStartAppDrag) {
      event.preventDefault();
      onStartAppDrag();
      return;
    }
    setDragging(true);
    event.dataTransfer.effectAllowed = "copy";
    event.dataTransfer.setData("text/plain", appBundlePath ?? bundleLabel);
  }

  function handleCopyPath() {
    if (!onCopyAppPath) return;
    void onCopyAppPath();
    setCopiedPath(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedPath(false);
    }, 1600);
  }

  return (
    <div
      className={cn(
        "flex h-full w-full flex-col overflow-hidden rounded-2xl border bg-popover text-popover-foreground shadow-[var(--shadow-overlay)]",
        className,
      )}
    >
      {/* 40px Compact Top Bar */}
      <header
        style={windowDragRegion ? DRAG_STYLE : undefined}
        className="flex h-10 shrink-0 items-center justify-between gap-2 border-b bg-card px-3.5 select-none"
      >
        <div className="flex min-w-0 items-center gap-2">
          {phase === "companion" ? (
            <>
              <LiveBeacon tone="warning" active />
              <span className="truncate text-xs font-medium text-foreground">等待 macOS 授权</span>
            </>
          ) : phase === "granted" ? (
            <>
              <LiveBeacon tone="positive" active={false} />
              <span className="truncate text-xs font-medium text-positive">权限已就绪</span>
            </>
          ) : (
            <>
              <SnapEmblem className="size-3.5 shrink-0 text-foreground" />
              <span className="truncate text-xs font-semibold tracking-tight text-foreground">
                snap
              </span>
            </>
          )}
        </div>

        <button
          type="button"
          style={windowDragRegion ? NO_DRAG_STYLE : undefined}
          onClick={() => void onClose()}
          aria-label="关闭权限引导"
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <XIcon className="size-3.5" />
        </button>
      </header>

      {/* Single-Focus Progressive Stage */}
      <div className="flex min-h-0 flex-1 flex-col p-4">
        <AnimatePresence mode="wait" initial={false}>
          {phase === "intro" ? (
            <motion.div
              key="intro"
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6 }}
              transition={TRANSITION_FAST}
              className="flex min-h-0 flex-1 flex-col justify-between gap-4"
            >
              <div className="flex flex-1 flex-col items-center justify-center gap-3.5 text-center">
                <div className="flex size-12 items-center justify-center rounded-2xl border bg-card shadow-[var(--shadow-card)]">
                  <SnapEmblem className="size-6 text-foreground" />
                </div>

                <div className="flex flex-col gap-1.5 px-1">
                  <h2 className="text-base font-semibold tracking-tight text-foreground">
                    允许 {appName} 捕获屏幕
                  </h2>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    macOS 需要「屏幕录制」权限才能读取窗口像素。所有截图与 OCR
                    均在本机离线处理，绝不上传云端。
                  </p>
                </div>

                <div className="flex flex-wrap items-center justify-center gap-1.5">
                  {CAPABILITY_PILLS.map((cap) => {
                    const Icon = cap.icon;
                    return (
                      <span
                        key={cap.label}
                        className="inline-flex items-center gap-1 rounded-md border bg-card px-2 py-0.5 text-[11px] whitespace-nowrap text-muted-foreground"
                      >
                        <Icon className="size-3 shrink-0 text-foreground" />
                        <span>{cap.label}</span>
                      </span>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <Button size="default" className="w-full" onClick={() => void onStartFlow()}>
                  <span>前往系统设置开启</span>
                  <ArrowRightIcon data-icon="inline-end" className="size-4" />
                </Button>

                <button
                  type="button"
                  onClick={() => void onSkipToStudio()}
                  className="mx-auto py-1 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
                >
                  暂不开启，先进入工作台
                </button>
              </div>
            </motion.div>
          ) : phase === "companion" ? (
            <motion.div
              key="companion"
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6 }}
              transition={TRANSITION_FAST}
              className="flex min-h-0 flex-1 flex-col justify-between gap-3.5"
            >
              {/* Spatial Direction Header pointing straight at adjacent System Settings */}
              <div className="flex flex-col gap-3">
                <div className="flex items-center justify-center gap-2 rounded-lg border bg-card px-3 py-2 text-xs font-medium text-foreground">
                  {showLeftArrow ? (
                    <motion.span
                      animate={{ x: [0, -4, 0] }}
                      transition={{ duration: 1.4, repeat: Number.POSITIVE_INFINITY }}
                      className="inline-flex shrink-0"
                    >
                      <ArrowLeftIcon className="size-3.5" />
                    </motion.span>
                  ) : null}
                  <span className="truncate">
                    {dockSide === "left"
                      ? "拖入右侧「录屏与系统录音」列表"
                      : dockSide === "right"
                        ? "拖入左侧「录屏与系统录音」列表"
                        : "拖入「录屏与系统录音」列表"}
                  </span>
                  {showRightArrow ? (
                    <motion.span
                      animate={{ x: [0, 4, 0] }}
                      transition={{ duration: 1.4, repeat: Number.POSITIVE_INFINITY }}
                      className="inline-flex shrink-0"
                    >
                      <ArrowRightIcon className="size-3.5" />
                    </motion.span>
                  ) : null}
                </div>

                {/* Hero Draggable .app Tile */}
                <div
                  draggable
                  onDragStart={handleDragStart}
                  onDragEnd={() => setDragging(false)}
                  title={`按住拖入 macOS 系统设置「录屏与系统录音」列表${appBundlePath ? `\n${appBundlePath}` : ""}`}
                  className={cn(
                    "group flex min-w-0 cursor-grab items-center gap-3 rounded-xl border border-dashed bg-card p-3 transition-colors select-none active:cursor-grabbing",
                    dragging
                      ? "border-positive bg-positive-soft"
                      : "border-foreground/30 hover:border-foreground/65 hover:bg-muted/60",
                  )}
                >
                  <GripVerticalIcon className="size-4 shrink-0 text-muted-foreground/65 transition-colors group-hover:text-foreground" />

                  <div className="flex size-11 shrink-0 items-center justify-center rounded-xl border bg-background text-foreground shadow-[var(--shadow-card)]">
                    <SnapEmblem className="size-5" />
                  </div>

                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate font-mono text-sm font-semibold text-foreground">
                      {bundleLabel}
                    </span>
                    <span className="truncate text-[11px] text-muted-foreground">
                      按住直接拖过去松手
                    </span>
                  </div>
                </div>

                {/* Crisp 2-Step Action Strip */}
                <div className="flex flex-col gap-2 rounded-xl border bg-background p-3 text-xs">
                  <div className="flex min-w-0 items-start gap-2">
                    <span className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded border bg-card font-mono text-[10px] font-semibold text-foreground tabular-nums">
                      1
                    </span>
                    <span className="min-w-0 leading-snug text-muted-foreground">
                      列表若未显示 <span className="font-medium text-foreground">{appName}</span>
                      ，按住上方图标拖入即可
                    </span>
                  </div>

                  <div className="flex min-w-0 items-start gap-2">
                    <span className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded border bg-card font-mono text-[10px] font-semibold text-foreground tabular-nums">
                      2
                    </span>
                    <span className="min-w-0 leading-snug text-muted-foreground">
                      打开右侧开关，系统弹窗选{" "}
                      <span className="font-medium text-foreground">「退出并重新打开」</span>
                    </span>
                  </div>

                  {!isPackaged ? (
                    <div className="mt-0.5 flex items-center gap-1.5 border-t pt-2 text-[11px] text-warning">
                      <LockIcon className="size-3 shrink-0" />
                      <span className="min-w-0 truncate">
                        开发态：弹窗请点「稍后」，再点下方重启按钮
                      </span>
                    </div>
                  ) : (
                    <div className="mt-0.5 flex items-start gap-1.5 border-t pt-2 text-[11px] text-muted-foreground">
                      <LockIcon className="mt-0.5 size-3 shrink-0" />
                      <span className="min-w-0 leading-snug">
                        若列表已有 {appName} 仍无效，先选中点左下角 − 移除再拖入
                      </span>
                    </div>
                  )}
                </div>
              </div>

              {/* Single Footer Action + Quiet Fallback Links */}
              <div className="flex flex-col gap-2.5">
                <Button
                  size="sm"
                  variant="outline"
                  className="w-full"
                  onClick={() => void onRelaunch()}
                >
                  <RefreshCwIcon data-icon="inline-start" className="size-3.5" />
                  <span>已开启？点击重启生效</span>
                </Button>

                <Separator />

                <div className="flex items-center justify-center gap-3 text-[11px] text-muted-foreground whitespace-nowrap">
                  {onRevealAppInFinder ? (
                    <button
                      type="button"
                      onClick={() => void onRevealAppInFinder()}
                      className="inline-flex items-center gap-1 transition-colors hover:text-foreground"
                    >
                      <FolderOpenIcon className="size-3 shrink-0" />
                      <span>显示文件</span>
                    </button>
                  ) : null}

                  {onCopyAppPath && appBundlePath ? (
                    <button
                      type="button"
                      onClick={handleCopyPath}
                      className="inline-flex items-center gap-1 transition-colors hover:text-foreground"
                    >
                      {copiedPath ? (
                        <CheckIcon className="size-3 shrink-0 text-positive" />
                      ) : (
                        <CopyIcon className="size-3 shrink-0" />
                      )}
                      <span>{copiedPath ? "已复制路径" : "复制路径"}</span>
                    </button>
                  ) : null}

                  {onReopenSettings ? (
                    <button
                      type="button"
                      onClick={() => void onReopenSettings()}
                      className="inline-flex items-center gap-1 transition-colors hover:text-foreground"
                    >
                      <ExternalLinkIcon className="size-3 shrink-0" />
                      <span>打开设置</span>
                    </button>
                  ) : null}
                </div>
              </div>
            </motion.div>
          ) : (
            <motion.div
              key="granted"
              initial={{ opacity: 0, scale: 0.96 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.96 }}
              transition={SPRING_SNAPPY}
              className="flex min-h-0 flex-1 flex-col justify-between gap-4"
            >
              <div className="flex flex-1 flex-col items-center justify-center gap-3.5 text-center">
                <div className="flex size-12 items-center justify-center rounded-2xl border border-positive/35 bg-positive-soft text-positive">
                  <ShieldCheckIcon className="size-6" />
                </div>

                <div className="flex flex-col gap-1">
                  <h2 className="text-base font-semibold tracking-tight text-foreground">
                    屏幕录制权限已就绪
                  </h2>
                  <p className="text-xs text-muted-foreground">
                    随时按 <Kbd className="mx-0.5">⌃⇧A</Kbd> 发起零延迟冻屏捕获
                  </p>
                </div>

                <div className="flex flex-wrap items-center justify-center gap-1.5">
                  {CAPABILITY_PILLS.map((cap) => {
                    const Icon = cap.icon;
                    return (
                      <span
                        key={cap.label}
                        className="inline-flex items-center gap-1 rounded-md border bg-card px-2 py-0.5 text-[11px] whitespace-nowrap text-foreground"
                      >
                        <Icon className="size-3 shrink-0 text-positive" />
                        <span>{cap.label}</span>
                      </span>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <Button
                  size="default"
                  className="w-full"
                  onClick={() => void onCompleteToCapture()}
                >
                  <CrosshairIcon data-icon="inline-start" className="size-4" />
                  <span>开始首次捕获</span>
                  <Kbd className="border-white/25 bg-white/15 text-current">⌃⇧A</Kbd>
                </Button>

                <button
                  type="button"
                  onClick={() => void onSkipToStudio()}
                  className="mx-auto py-1 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
                >
                  进入工作台
                </button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
}
