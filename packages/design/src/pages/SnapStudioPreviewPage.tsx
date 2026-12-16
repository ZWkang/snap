import {
  ArrowUpRightIcon,
  CameraIcon,
  CheckIcon,
  CircleIcon,
  CopyIcon,
  CropIcon,
  CrosshairIcon,
  DownloadIcon,
  FrameIcon,
  Grid2x2Icon,
  HighlighterIcon,
  LayersIcon,
  ListOrderedIcon,
  LockIcon,
  LockOpenIcon,
  LogOutIcon,
  MinusIcon,
  MousePointer2Icon,
  PencilIcon,
  PinIcon,
  PipetteIcon,
  PlusIcon,
  Redo2Icon,
  ScanTextIcon,
  SearchIcon,
  SettingsIcon,
  ShieldCheckIcon,
  SquareIcon,
  TypeIcon,
  Undo2Icon,
  XIcon,
} from "lucide-react";
import { motion } from "motion/react";
import { useState } from "react";
import { toast } from "sonner";
import { SPRING_SNAPPY } from "../components/motion/presets";
import { SlidingTabs } from "../components/motion/SlidingTabs";
import {
  PermissionCompanionCard,
  type CompanionGuidePhase,
} from "../components/snap/PermissionCompanionCard";
import {
  MacPermissionWalkthrough,
  PermissionGuideModal,
  type PermissionGuideStatus,
} from "../components/snap/PermissionGuide";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import { Kbd } from "../components/ui/kbd";
import { Separator } from "../components/ui/separator";
import { Tooltip, TooltipContent, TooltipTrigger } from "../components/ui/tooltip";
import { cn } from "../lib/utils";
import type { DesignPageProps } from "./index";

type PreviewTab = "studio" | "overlay" | "resident" | "permission" | "decisions";
type StudioTool =
  | "select"
  | "crop"
  | "arrow"
  | "rect"
  | "ellipse"
  | "text"
  | "blur"
  | "highlight"
  | "step";
type DarkToneChoice = "graphite" | "pure-black";
type HudMaterialChoice = "frosted" | "solid";
type InspectorChoice = "floating" | "sidebar";

interface InkSwatch {
  readonly id: string;
  readonly label: string;
  readonly cssVar: string;
  readonly hex: string;
  readonly halo: string;
  readonly fg: string;
}

const DEFAULT_INK: InkSwatch = {
  id: "crimson",
  label: "Crimson (Default)",
  cssVar: "var(--ink-crimson)",
  hex: "#e5484d",
  halo: "rgba(17, 17, 19, 0.58)",
  fg: "#ffffff",
};

const INK_SWATCHES: readonly InkSwatch[] = [
  DEFAULT_INK,
  {
    id: "amber",
    label: "Amber",
    cssVar: "var(--ink-amber)",
    hex: "#f59e0b",
    halo: "rgba(17, 17, 19, 0.58)",
    fg: "#171717",
  },
  {
    id: "emerald",
    label: "Emerald",
    cssVar: "var(--ink-emerald)",
    hex: "#10b981",
    halo: "rgba(17, 17, 19, 0.58)",
    fg: "#ffffff",
  },
  {
    id: "cobalt",
    label: "Cobalt",
    cssVar: "var(--ink-cobalt)",
    hex: "#2563eb",
    halo: "rgba(17, 17, 19, 0.58)",
    fg: "#ffffff",
  },
  {
    id: "violet",
    label: "Violet",
    cssVar: "var(--ink-violet)",
    hex: "#8b5cf6",
    halo: "rgba(17, 17, 19, 0.58)",
    fg: "#ffffff",
  },
  {
    id: "obsidian",
    label: "Obsidian",
    cssVar: "var(--ink-obsidian)",
    hex: "#171717",
    halo: "rgba(250, 250, 250, 0.88)",
    fg: "#ffffff",
  },
  {
    id: "chalk",
    label: "Chalk",
    cssVar: "var(--ink-chalk)",
    hex: "#fafafa",
    halo: "rgba(17, 17, 19, 0.72)",
    fg: "#171717",
  },
] as const;

const STUDIO_TOOLS: readonly {
  readonly id: StudioTool;
  readonly label: string;
  readonly keycap: string;
  readonly icon: typeof MousePointer2Icon;
}[] = [
  { id: "select", label: "选择对象", keycap: "V", icon: MousePointer2Icon },
  { id: "crop", label: "非破坏性裁切", keycap: "C", icon: CropIcon },
  { id: "arrow", label: "精准箭头", keycap: "A", icon: ArrowUpRightIcon },
  { id: "rect", label: "矩形框选", keycap: "R", icon: SquareIcon },
  { id: "ellipse", label: "椭圆框选", keycap: "O", icon: CircleIcon },
  { id: "text", label: "文字与代码注释", keycap: "T", icon: TypeIcon },
  { id: "blur", label: "马赛克与脱敏", keycap: "B", icon: Grid2x2Icon },
  { id: "highlight", label: "荧光高亮笔", keycap: "H", icon: HighlighterIcon },
  { id: "step", label: "递增步骤序号", keycap: "N", icon: ListOrderedIcon },
] as const;

const LOUPE_PIXELS: readonly string[] = Array.from({ length: 15 * 11 }, (_, idx) => {
  const r = Math.floor(idx / 15);
  const c = idx % 15;
  if (c >= 2 && c <= 5 && r >= 2 && r <= 3) return "#34d399";
  if ((c === 8 && r <= 6) || (r === 6 && c <= 8)) return "#3f3f46";
  if (c === 7 && r === 5) return "#18181b";
  if (c > 8 || r > 6) return "#0c0c0e";
  return "#141417";
});

const PREVIEW_TABS: readonly { value: PreviewTab; label: string }[] = [
  { value: "studio", label: "1. 精修工作室" },
  { value: "overlay", label: "2. 捕获蒙层" },
  { value: "resident", label: "3. 贴图与常驻" },
  { value: "permission", label: "4. 权限引导" },
  { value: "decisions", label: "5. 风格对比" },
];

const PERMISSION_APP_MODES: readonly {
  readonly id: "packaged" | "dev";
  readonly label: string;
  readonly appName: string;
}[] = [
  { id: "packaged", label: "正式包 (snap)", appName: "snap" },
  { id: "dev", label: "开发模式 (Electron)", appName: "Electron" },
] as const;

const COMPANION_PHASE_TABS: readonly {
  readonly id: CompanionGuidePhase;
  readonly label: string;
}[] = [
  { id: "intro", label: "① 开启前" },
  { id: "companion", label: "② 并排伴随" },
  { id: "granted", label: "③ 授权就绪" },
] as const;

const PERMISSION_CHOREOGRAPHY_NOTES: readonly {
  readonly step: string;
  readonly title: string;
  readonly detail: string;
}[] = [
  {
    step: "01",
    title: "独立窄条伴随浮窗，绝不遮挡系统设置",
    detail:
      "点击开启时隐藏大工作台，只留 332px 窄条浮窗自动贴靠在「系统设置」正旁边，视线与鼠标只需水平一划即可把 snap.app 拖进列表。",
  },
  {
    step: "02",
    title: "单焦点状态机，每一步只有 1 个主动作",
    detail:
      "去掉静态堆砌控件：开启前只留主按钮、伴随态聚焦拖拽卡片与 600ms 实时监听、授权通过自动闪现 0.9s 后无缝拉起首次截屏。",
  },
  {
    step: "03",
    title: "独立真 snap.app + 跨重启自动续接",
    detail:
      "通过 bun run desktop:app 生成带 com.snap.desktop 签名与图标的独立应用包；哪怕系统设置强杀重拉，也能读到待续标记直接进截屏。",
  },
] as const;

export function SnapStudioPreviewPage({ themeKey }: DesignPageProps) {
  const [activeTab, setActiveTab] = useState<PreviewTab>("studio");

  // Studio interactive state
  const [tool, setTool] = useState<StudioTool>("arrow");
  const [inkId, setInkId] = useState<string>("crimson");
  const [strokeWidth, setStrokeWidth] = useState<number>(3.5);
  const [haloEnabled, setHaloEnabled] = useState<boolean>(true);
  const [framed, setFramed] = useState<boolean>(true);
  const [dpi, setDpi] = useState<"1x" | "2x">("2x");
  const [zoom, setZoom] = useState<number>(100);
  const [copiedStudio, setCopiedStudio] = useState<boolean>(false);

  // Capture Overlay interactive state
  const [overlayTool, setOverlayTool] = useState<"none" | "rect" | "arrow" | "redact">("redact");
  const [copiedOverlay, setCopiedOverlay] = useState<boolean>(false);

  // Resident Pin interactive state
  const [pinOpacity, setPinOpacity] = useState<number>(1);
  const [pinClickThrough, setPinClickThrough] = useState<boolean>(false);

  // Permission onboarding interactive preview state
  const [companionPhase, setCompanionPhase] = useState<CompanionGuidePhase>("companion");
  const [permSim, setPermSim] = useState<"needs" | "listening" | "granted">("needs");
  const [permAppMode, setPermAppMode] = useState<"packaged" | "dev">("packaged");
  const [permModalOpen, setPermModalOpen] = useState<boolean>(false);
  const [permPinned, setPermPinned] = useState<boolean>(true);

  // Style Decision interactive picks (locked to user's 2-2-1 baseline)
  const [darkTone, setDarkTone] = useState<DarkToneChoice>("pure-black");
  const [hudMaterial, setHudMaterial] = useState<HudMaterialChoice>("solid");
  const [inspectorLayout, setInspectorLayout] = useState<InspectorChoice>("floating");

  const activeInk: InkSwatch = INK_SWATCHES.find((item) => item.id === inkId) ?? DEFAULT_INK;
  const isLightTheme = themeKey === "light";

  function handleStudioCopy() {
    setCopiedStudio(true);
    toast.success("已复制合成图像至剪贴板 (2560 × 1440 · Display P3)");
    window.setTimeout(() => setCopiedStudio(false), 1600);
  }

  function handleOverlayCopy() {
    setCopiedOverlay(true);
    toast.success("已极速复制选区 1280 × 720 @2x，焦点归还原窗口");
    window.setTimeout(() => setCopiedOverlay(false), 1600);
  }

  function cyclePinOpacity() {
    const next = pinOpacity === 1 ? 0.7 : pinOpacity === 0.7 ? 0.45 : 1;
    setPinOpacity(next);
  }

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-2xl font-medium tracking-tight">snap · Vercel Baseline v1</h2>
              <Badge variant="secondary" className="font-mono tabular-nums">
                {isLightTheme ? "Light" : "Dark · #000"}
              </Badge>
              <Badge variant="outline" className="font-mono text-[11px] tabular-nums">
                Solid 1px · Floating Pill
              </Badge>
            </div>
            <p className="max-w-2xl text-sm text-muted-foreground">
              已按 2-2-1 锁定 Vercel Geist 基线（纯黑 #000 + 实色 1px 发丝线浮层 +
              按需悬浮胶囊）：纯中性界面退居幕后，被截取的屏幕内容与画布
              <code className="mx-1 font-mono text-xs">--ink-*</code> 标注墨水成为唯一色彩主角。
            </p>
          </div>
          <SlidingTabs
            items={PREVIEW_TABS}
            value={activeTab}
            onValueChange={setActiveTab}
            className="max-w-full overflow-x-auto"
            aria-label="snap design preview views"
          />
        </div>
      </header>

      {/* TAB 1: ANNOTATION STUDIO */}
      {activeTab === "studio" ? (
        <section className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>
              点击顶轨切换 9 个单键工具（选 <Kbd>V</Kbd> 自动收起悬浮属性胶囊）；点击 7
              色墨水实时预览画布矢量变化，左侧切换 Light / Dark 可验证“双色域隔离”。
            </span>
            <span className="font-mono tabular-nums">48px Top Rail · 36px Status Rail</span>
          </div>

          <div className="overflow-hidden rounded-xl border bg-background shadow-[var(--shadow-overlay)]">
            {/* 48px Top Tool Rail (fits cleanly down to 640px with zero horizontal scrollbar) */}
            <div className="relative flex h-12 items-center justify-between gap-2 border-b bg-card px-3 xl:pl-16">
              <div className="absolute left-4 hidden items-center gap-2 xl:flex" aria-hidden="true">
                <span className="size-3 rounded-full bg-border" />
                <span className="size-3 rounded-full bg-border" />
                <span className="size-3 rounded-full bg-border" />
              </div>

              <div className="flex shrink-0 items-center gap-1 whitespace-nowrap">
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label="撤销"
                  onClick={() => toast("撤销上一步 (⌘Z)")}
                >
                  <Undo2Icon className="size-3.5" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label="重做"
                  onClick={() => toast("重做 (⌘⇧Z)")}
                >
                  <Redo2Icon className="size-3.5" />
                </Button>
                <Separator orientation="vertical" className="mx-0.5 h-4" />
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => toast.success("本地脱敏扫描完成：已遮罩 1 处 API Key")}
                >
                  <ShieldCheckIcon data-icon="inline-start" className="size-3.5 text-positive" />
                  <span className="hidden xl:inline">已脱敏</span>
                  <span className="font-mono tabular-nums">1</span>
                </Button>
              </div>

              {/* Center 9-Tool Track */}
              <div
                role="tablist"
                aria-label="Annotation tools"
                className="flex shrink-0 items-center gap-0.5 rounded-xl border bg-muted/80 p-1"
              >
                {STUDIO_TOOLS.map((item) => {
                  const Icon = item.icon;
                  const active = tool === item.id;
                  return (
                    <Tooltip key={item.id}>
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            role="tab"
                            aria-selected={active}
                            aria-label={`${item.label} (${item.keycap})`}
                            onClick={() => setTool(item.id)}
                            className={cn(
                              "relative inline-flex h-7 w-7 items-center justify-center rounded-lg transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring xl:w-8",
                              active
                                ? "text-foreground"
                                : "text-muted-foreground hover:text-foreground",
                            )}
                          >
                            {active ? (
                              <motion.span
                                layoutId="snap-studio-tool-pill"
                                transition={SPRING_SNAPPY}
                                className="absolute inset-0 rounded-lg border border-border/80 bg-card shadow-[var(--shadow-btn-secondary)]"
                              />
                            ) : null}
                            <Icon className="relative z-10 size-3.5" />
                            <span className="pointer-events-none absolute right-0.5 bottom-0 z-10 font-mono text-[8px] font-medium text-muted-foreground/75">
                              {item.keycap}
                            </span>
                          </button>
                        }
                      />
                      <TooltipContent>
                        <span className="flex items-center gap-1.5">
                          <span>{item.label}</span>
                          <Kbd>{item.keycap}</Kbd>
                        </span>
                      </TooltipContent>
                    </Tooltip>
                  );
                })}
              </div>

              <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
                <Button
                  variant={framed ? "secondary" : "outline"}
                  size="xs"
                  onClick={() => setFramed((v) => !v)}
                >
                  <FrameIcon data-icon="inline-start" className="size-3.5" />
                  包装
                </Button>
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => toast("已将当前画布钉为悬浮贴图 (⌘P)")}
                >
                  <PinIcon data-icon="inline-start" className="size-3.5" />
                  贴图
                </Button>
              </div>
            </div>

            {/* Canvas Stage with 16px Vercel dot grid */}
            <div
              className="relative flex min-h-[490px] items-center justify-center overflow-hidden p-8 pt-16"
              style={{
                backgroundImage: "radial-gradient(var(--dot-grid) 1px, transparent 1px)",
                backgroundSize: "16px 16px",
              }}
            >
              {/* On-Demand Floating Contextual Property Bar */}
              <motion.div
                initial={false}
                animate={{
                  opacity: tool === "select" ? 0 : 1,
                  y: tool === "select" ? -6 : 0,
                  scale: tool === "select" ? 0.96 : 1,
                }}
                transition={SPRING_SNAPPY}
                className={cn(
                  "absolute top-3 left-1/2 z-10 flex h-10 -translate-x-1/2 items-center gap-2.5 rounded-xl bg-popover px-2.5 whitespace-nowrap shadow-[var(--shadow-overlay)]",
                  tool === "select" && "pointer-events-none",
                )}
                style={{ backgroundColor: "var(--surface-glass-hud)" }}
              >
                <div
                  className="flex items-center gap-1.5"
                  role="radiogroup"
                  aria-label="Annotation ink swatches"
                >
                  {INK_SWATCHES.map((swatch) => {
                    const selected = swatch.id === activeInk.id;
                    return (
                      <button
                        key={swatch.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        aria-label={swatch.label}
                        onClick={() => setInkId(swatch.id)}
                        className={cn(
                          "size-4 rounded-full transition-transform active:scale-95 outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          selected && "ring-2 ring-foreground ring-offset-2 ring-offset-card",
                        )}
                        style={{
                          backgroundColor: swatch.cssVar,
                          boxShadow: "inset 0 0 0 1px rgba(128,128,128,0.28)",
                        }}
                      />
                    );
                  })}
                </div>

                <Separator orientation="vertical" className="h-4" />

                <div className="flex items-center gap-0.5 rounded-lg bg-muted p-0.5">
                  {[
                    { val: 2, dot: "size-1" },
                    { val: 3.5, dot: "size-1.5" },
                    { val: 5, dot: "size-2" },
                  ].map((s) => (
                    <button
                      key={s.val}
                      type="button"
                      aria-label={`Stroke ${s.val}px`}
                      onClick={() => setStrokeWidth(s.val)}
                      className={cn(
                        "inline-flex size-6 items-center justify-center rounded-md transition-colors",
                        strokeWidth === s.val
                          ? "bg-card shadow-[var(--shadow-btn-secondary)]"
                          : "hover:bg-card/50",
                      )}
                    >
                      <span className={cn("rounded-full bg-foreground", s.dot)} />
                    </button>
                  ))}
                </div>

                <Separator orientation="vertical" className="h-4" />

                <button
                  type="button"
                  onClick={() => setHaloEnabled((v) => !v)}
                  className={cn(
                    "inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs font-medium whitespace-nowrap transition-colors",
                    haloEnabled
                      ? "bg-signal-soft text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <CheckIcon className="size-3 shrink-0" />
                  <span>护边</span>
                </button>

                <Separator orientation="vertical" className="h-4" />

                <Badge variant="warning" className="font-mono text-[11px] tabular-nums">
                  Auto-Redact · 1
                </Badge>
              </motion.div>

              {/* Captured Screenshot Specimen (inside optional neutral presentation frame) */}
              <div
                className={cn(
                  "w-full max-w-[760px] transition-[padding,border-radius,background-color,box-shadow] duration-200",
                  framed
                    ? "rounded-2xl border bg-muted p-6 shadow-[var(--shadow-overlay)]"
                    : "rounded-none border bg-transparent p-0 shadow-[var(--shadow-card)]",
                )}
              >
                <div
                  className={cn(
                    "relative overflow-hidden border border-border",
                    framed ? "rounded-lg" : "rounded-none",
                  )}
                  style={{ backgroundColor: "#121215", color: "#e4e4e7" }}
                >
                  {/* Mock Captured Editor Window */}
                  <div
                    className="flex h-9 items-center justify-between border-b px-3.5 font-mono text-[11px]"
                    style={{
                      backgroundColor: "#18181c",
                      borderColor: "rgba(255,255,255,0.08)",
                      color: "#a1a1aa",
                    }}
                  >
                    <span>snap / apps/desktop/src/main/capture/backend.ts</span>
                    <span style={{ color: "#4cc38a" }}>PR #14 · Ready</span>
                  </div>

                  <div className="flex flex-col gap-3 p-5">
                    <div
                      className="overflow-x-auto rounded-lg border p-3.5 font-mono text-xs leading-7 whitespace-nowrap"
                      style={{
                        backgroundColor: "#0d0d10",
                        borderColor: "rgba(255,255,255,0.08)",
                      }}
                    >
                      <div className="flex gap-4">
                        <span
                          className="w-5 shrink-0 text-right tabular-nums"
                          style={{ color: "#52525b" }}
                        >
                          18
                        </span>
                        <span>
                          <span style={{ color: "#a78bfa" }}>export async function</span>{" "}
                          <span style={{ color: "#60a5fa" }}>captureFrames</span>(displays) {"{"}
                        </span>
                      </div>

                      {/* Line 19: DOM-anchored highlight frame + step badge 1 */}
                      <div
                        className="relative -mx-3.5 flex items-center gap-4 px-3.5"
                        style={{ backgroundColor: "rgba(16,185,129,0.12)" }}
                      >
                        <span
                          className="w-5 shrink-0 text-right tabular-nums"
                          style={{ color: "#52525b" }}
                        >
                          19
                        </span>
                        <span
                          className="relative inline-flex items-center rounded-md px-1.5"
                          style={{
                            boxShadow: haloEnabled
                              ? `0 0 0 ${strokeWidth}px ${activeInk.hex}, 0 0 0 ${strokeWidth + 2}px ${activeInk.halo}`
                              : `0 0 0 ${strokeWidth}px ${activeInk.hex}`,
                          }}
                        >
                          <span>
                            <span style={{ color: "#a78bfa" }}>const</span> frames ={" "}
                            <span style={{ color: "#a78bfa" }}>await</span> Promise.
                            <span style={{ color: "#60a5fa" }}>all</span>(displays.
                            <span style={{ color: "#60a5fa" }}>map</span>(grabBmp));
                          </span>
                          <span
                            aria-hidden="true"
                            className="ml-3 inline-flex size-5 shrink-0 items-center justify-center rounded-full font-mono text-[11px] font-semibold tabular-nums"
                            style={{
                              backgroundColor: activeInk.hex,
                              color: activeInk.fg,
                              boxShadow: haloEnabled ? `0 0 0 1.5px ${activeInk.halo}` : undefined,
                            }}
                          >
                            1
                          </span>
                        </span>
                      </div>

                      <div className="flex gap-4">
                        <span
                          className="w-5 shrink-0 text-right tabular-nums"
                          style={{ color: "#52525b" }}
                        >
                          20
                        </span>
                        <span>
                          <span style={{ color: "#a78bfa" }}>const</span> token = crypto.
                          <span style={{ color: "#60a5fa" }}>randomUUID</span>();
                        </span>
                      </div>

                      {/* Line 21: DOM-anchored irreversible redaction covering the exact secret span */}
                      <div className="flex items-center gap-4">
                        <span
                          className="w-5 shrink-0 text-right tabular-nums"
                          style={{ color: "#52525b" }}
                        >
                          21
                        </span>
                        <span className="inline-flex flex-wrap items-center gap-1">
                          <span>
                            <span style={{ color: "#a78bfa" }}>const</span> debugAuth =
                          </span>
                          <span className="relative inline-flex items-center">
                            <span style={{ color: "#34d399" }}>
                              &quot;sk-proj-9a8f4c12e7b0d55a19f0&quot;
                            </span>
                            <span
                              className="absolute inset-0 flex items-center justify-center rounded px-2 font-mono text-[10px] font-medium"
                              style={{
                                backgroundColor: "#171717",
                                border: "1px dashed rgba(245, 158, 11, 0.78)",
                                color: "#d4d4d8",
                              }}
                            >
                              REDACTED · API KEY
                            </span>
                          </span>
                          <span>;</span>
                        </span>
                      </div>

                      <div className="flex gap-4">
                        <span
                          className="w-5 shrink-0 text-right tabular-nums"
                          style={{ color: "#52525b" }}
                        >
                          22
                        </span>
                        <span>
                          <span style={{ color: "#a78bfa" }}>return</span> {"{"} token, colorSpace:{" "}
                          <span style={{ color: "#34d399" }}>&quot;display-p3&quot;</span> {"}"};
                        </span>
                      </div>
                    </div>

                    {/* Dedicated non-overlapping annotation lane pointing cleanly to Warm wakeup P95 */}
                    <div className="flex items-center gap-2.5 pl-16">
                      <svg
                        width="72"
                        height="26"
                        viewBox="0 0 72 26"
                        className="shrink-0 overflow-visible"
                        aria-hidden="true"
                      >
                        {haloEnabled ? (
                          <path
                            d="M 66 13 Q 34 11 10 23"
                            fill="none"
                            stroke={activeInk.halo}
                            strokeWidth={strokeWidth + 2}
                            strokeLinecap="round"
                          />
                        ) : null}
                        <path
                          d="M 66 13 Q 34 11 10 23"
                          fill="none"
                          stroke={activeInk.hex}
                          strokeWidth={strokeWidth}
                          strokeLinecap="round"
                        />
                        <polygon points="4,25 14,15 17,24" fill={activeInk.hex} />
                      </svg>
                      <span
                        aria-hidden="true"
                        className="inline-flex size-5 shrink-0 items-center justify-center rounded-full font-mono text-[11px] font-semibold tabular-nums"
                        style={{
                          backgroundColor: activeInk.hex,
                          color: activeInk.fg,
                          boxShadow: haloEnabled ? `0 0 0 1.5px ${activeInk.halo}` : undefined,
                        }}
                      >
                        2
                      </span>
                      <span
                        className="inline-flex h-6 items-center rounded-md px-2.5 font-mono text-[11px] font-medium whitespace-nowrap"
                        style={{
                          backgroundColor: "rgba(17, 17, 19, 0.92)",
                          border: "1px solid rgba(255, 255, 255, 0.16)",
                          color: "#fafafa",
                        }}
                      >
                        P95 &lt; 120ms · Zero flicker
                      </span>
                    </div>

                    <div className="grid grid-cols-3 gap-3">
                      {[
                        { label: "Warm wakeup P95", value: "88 ms", highlighted: true },
                        { label: "Idle resident RSS", value: "114 MB", highlighted: false },
                        { label: "Color profile", value: "Display P3", highlighted: false },
                      ].map((m) => (
                        <div
                          key={m.label}
                          className="flex flex-col gap-1 rounded-lg border px-3 py-2.5"
                          style={{
                            backgroundColor: "#17171b",
                            borderColor: m.highlighted ? activeInk.hex : "rgba(255,255,255,0.08)",
                          }}
                        >
                          <span className="text-[11px]" style={{ color: "#94949b" }}>
                            {m.label}
                          </span>
                          <span
                            className="font-mono text-sm font-semibold tabular-nums"
                            style={{ color: "#fafafa" }}
                          >
                            {m.value}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {/* 36px Bottom Status Rail */}
            <div className="flex h-9 items-center justify-between gap-3 border-t bg-card px-3">
              <div className="flex min-w-0 items-center gap-2.5">
                <div className="inline-flex h-6 shrink-0 items-center rounded-md border bg-background px-0.5">
                  <button
                    type="button"
                    aria-label="缩小"
                    onClick={() => setZoom((z) => Math.max(50, z - 25))}
                    className="inline-flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <MinusIcon className="size-3" />
                  </button>
                  <span className="px-1.5 font-mono text-[11px] font-medium tabular-nums">
                    {zoom}%
                  </span>
                  <button
                    type="button"
                    aria-label="放大"
                    onClick={() => setZoom((z) => Math.min(200, z + 25))}
                    className="inline-flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <PlusIcon className="size-3" />
                  </button>
                </div>
                <Separator orientation="vertical" className="h-4 shrink-0" />
                <span className="min-w-0 truncate font-mono text-[11px] text-muted-foreground tabular-nums">
                  2560 × 1440 px · 412 KB · Display P3
                </span>
              </div>

              <div className="flex shrink-0 items-center gap-2 whitespace-nowrap">
                <div className="inline-flex rounded-md border bg-muted p-0.5">
                  {(["1x", "2x"] as const).map((scale) => (
                    <button
                      key={scale}
                      type="button"
                      onClick={() => setDpi(scale)}
                      className={cn(
                        "h-5 rounded px-1.5 font-mono text-[11px] font-medium transition-colors",
                        dpi === scale
                          ? "bg-card text-foreground shadow-[var(--shadow-btn-secondary)]"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {scale}
                    </button>
                  ))}
                </div>

                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => toast("已归档为 .snap 非破坏工程并保存 PNG (⌘S)")}
                >
                  <DownloadIcon data-icon="inline-start" className="size-3" />
                  保存
                  <Kbd>⌘S</Kbd>
                </Button>

                <Button
                  size="xs"
                  onClick={handleStudioCopy}
                  className={cn(copiedStudio && "bg-positive text-white hover:bg-positive")}
                >
                  {copiedStudio ? (
                    <CheckIcon data-icon="inline-start" className="size-3" />
                  ) : (
                    <CopyIcon data-icon="inline-start" className="size-3" />
                  )}
                  {copiedStudio ? "已复制" : "复制图片"}
                  <Kbd className="border-white/25 bg-white/15 text-current">⌘C</Kbd>
                </Button>
              </div>
            </div>
          </div>
        </section>
      ) : null}

      {/* TAB 2: CAPTURE OVERLAY & PIXEL LOUPE */}
      {activeTab === "overlay" ? (
        <section className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>
              全屏冻屏捕获态：1px 双层对比度发丝线选区、8 点手柄、<code>15×11</code>{" "}
              奇数像素放大镜与磁吸毛玻璃操作坞。
            </span>
            <span className="font-mono tabular-nums">Scrim 46% · 15×11 Pixel Loupe</span>
          </div>

          <div
            className="relative h-[540px] overflow-hidden rounded-xl border shadow-[var(--shadow-overlay)]"
            style={{ backgroundColor: "#0e0e11" }}
          >
            {/* Mock frozen desktop app behind scrim */}
            <div
              className="absolute inset-8 flex flex-col overflow-hidden rounded-xl border border-white/10"
              style={{ backgroundColor: "#141417", color: "#d4d4d8" }}
            >
              <div
                className="flex h-9 items-center justify-between border-b border-white/10 px-4 font-mono text-[11px]"
                style={{ backgroundColor: "#18181c", color: "#a1a1aa" }}
              >
                <span>Cursor — snap / apps/desktop/src/main/capture/backend.ts</span>
                <span>main · +84 -12</span>
              </div>
              <div className="grid flex-1 grid-cols-[148px_1fr]">
                <div
                  className="flex flex-col gap-1 border-r border-white/10 p-3 text-xs"
                  style={{ backgroundColor: "#121215", color: "#8c8c96" }}
                >
                  <span className="truncate rounded-md px-2 py-1">packages/core</span>
                  <span className="truncate rounded-md px-2 py-1">packages/design</span>
                  <span className="truncate rounded-md bg-white/10 px-2 py-1 font-medium text-white">
                    capture/backend.ts
                  </span>
                  <span className="truncate rounded-md px-2 py-1">overlay/pool.ts</span>
                  <span className="truncate rounded-md px-2 py-1">protocol/media.ts</span>
                </div>
                <div className="flex min-w-0 flex-col gap-4 overflow-hidden p-4 font-mono text-xs leading-7">
                  <div className="flex min-w-0 items-center justify-between gap-2 border-b border-white/10 pb-2">
                    <span className="min-w-0 truncate font-sans text-sm font-medium text-white">
                      feat(desktop): prewarmed overlay &amp; snap-media
                    </span>
                    <span
                      className="shrink-0 rounded-full px-2 py-0.5 text-[11px] whitespace-nowrap"
                      style={{ backgroundColor: "rgba(76,195,138,0.14)", color: "#4cc38a" }}
                    >
                      Checks 6/6
                    </span>
                  </div>
                  <div
                    className="overflow-hidden rounded-lg border border-white/10 p-3.5 whitespace-nowrap"
                    style={{ backgroundColor: "#0d0d10" }}
                  >
                    <div className="truncate">
                      18 export async function captureFrames(displays) {"{"}
                    </div>
                    <div className="truncate" style={{ color: "#34d399" }}>
                      19 const frames = await Promise.all(displays.map(grabBmp));
                    </div>
                    <div className="truncate">20 const token = crypto.randomUUID();</div>
                    <div
                      className="flex items-center gap-1 whitespace-nowrap"
                      style={{ color: "#f87171" }}
                    >
                      <span>21 const key =</span>
                      <span className="relative inline-flex items-center">
                        <span>&quot;sk-proj-9a8f4c12e7b0&quot;</span>
                        {overlayTool === "redact" ? (
                          <span
                            className="absolute inset-0 flex items-center justify-center rounded px-2 font-mono text-[10px] font-medium whitespace-nowrap"
                            style={{
                              backgroundColor: "#171717",
                              border: "1px dashed rgba(245,158,11,0.8)",
                              color: "#d4d4d8",
                            }}
                          >
                            REDACTED · SECRET
                          </span>
                        ) : null}
                      </span>
                      <span>;</span>
                    </div>
                    <div className="truncate">
                      22 return {"{"} token, colorSpace: &quot;display-p3&quot; {"}"};
                    </div>
                    <div>23 {"}"}</div>
                  </div>
                </div>
              </div>
            </div>

            {/* SVG evenodd scrim leaving selection cutout crystal clear */}
            <svg
              className="pointer-events-none absolute inset-0 h-full w-full"
              viewBox="0 0 960 540"
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              <path
                fill="rgba(17, 17, 19, 0.48)"
                fillRule="evenodd"
                d="M0 0 H960 V540 H0 Z M228 96 H724 V358 H228 Z"
              />
            </svg>

            {/* Dual-contrast crosshair at bottom-right selection corner */}
            <div
              className="pointer-events-none absolute inset-x-0"
              style={{
                top: "66.3%",
                height: 2,
                borderTop: "1px solid rgba(255,255,255,0.62)",
                borderBottom: "1px solid rgba(17,17,19,0.45)",
              }}
            />
            <div
              className="pointer-events-none absolute inset-y-0"
              style={{
                left: "75.4%",
                width: 2,
                borderLeft: "1px solid rgba(255,255,255,0.62)",
                borderRight: "1px solid rgba(17,17,19,0.45)",
              }}
            />

            {/* Top mode helper bar (Solid 1px Hairline) */}
            <div className="absolute top-3 left-1/2 flex h-7 max-w-[calc(100%-24px)] -translate-x-1/2 items-center gap-2.5 overflow-hidden rounded-lg bg-popover px-3 text-[11px] whitespace-nowrap shadow-[var(--shadow-overlay)]">
              <span className="flex items-center gap-1 text-muted-foreground">
                <Kbd>Tab</Kbd> <strong className="font-medium text-foreground">区域框选</strong> /
                窗口吸附
              </span>
              <Separator orientation="vertical" className="h-3.5" />
              <span className="flex items-center gap-1 text-muted-foreground">
                <Kbd>Space</Kbd> 平移
              </span>
              <Separator orientation="vertical" className="h-3.5" />
              <span className="flex items-center gap-1 text-muted-foreground">
                <Kbd>C</Kbd> 吸色
              </span>
              <Separator orientation="vertical" className="h-3.5" />
              <span className="flex items-center gap-1 text-muted-foreground">
                <Kbd>Esc</Kbd> 退出
              </span>
            </div>

            {/* Dimension Pill */}
            <div
              className="absolute flex h-6 items-center gap-1.5 rounded-md px-2 font-mono text-xs font-medium tabular-nums"
              style={{
                left: "23.75%",
                top: "64px",
                backgroundColor: "var(--surface-optical-pill)",
                color: "#fafafa",
                boxShadow: "0 0 0 1px rgba(255,255,255,0.16), 0 4px 12px rgba(0,0,0,0.35)",
              }}
            >
              <span>1280 × 720</span>
              <span style={{ color: "#94949b" }}>@2x</span>
            </div>

            {/* Dual-contrast 1px selection frame + 8 handles */}
            <div
              className="pointer-events-none absolute"
              style={{
                left: "23.75%",
                top: "17.7%",
                width: "51.66%",
                height: "48.5%",
                border: "1px solid #ffffff",
                boxShadow: "0 0 0 1px rgba(17,17,19,0.72)",
              }}
            >
              {[
                "-left-1 -top-1",
                "left-1/2 -top-1 -translate-x-1/2",
                "-right-1 -top-1",
                "-right-1 top-1/2 -translate-y-1/2",
                "-right-1 -bottom-1",
                "left-1/2 -bottom-1 -translate-x-1/2",
                "-left-1 -bottom-1",
                "-left-1 top-1/2 -translate-y-1/2",
              ].map((pos) => (
                <span
                  key={pos}
                  className={cn("absolute size-2 rounded-[2px] border bg-white", pos)}
                  style={{ borderColor: "rgba(23,23,23,0.78)" }}
                />
              ))}
            </div>

            {/* Floating Capture Dock (Solid 1px Hairline, collision-safe spacing from right Loupe) */}
            <div
              className="absolute left-4 flex h-10 items-center gap-0.5 rounded-xl bg-popover p-1 whitespace-nowrap shadow-[var(--shadow-overlay)] xl:left-[23.75%] xl:gap-1"
              style={{
                top: "372px",
              }}
            >
              {(
                [
                  { id: "rect", icon: SquareIcon, label: "矩形" },
                  { id: "arrow", icon: ArrowUpRightIcon, label: "箭头" },
                  { id: "redact", icon: ShieldCheckIcon, label: "一键脱敏" },
                ] as const
              ).map((item) => {
                const Icon = item.icon;
                const active = overlayTool === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-label={item.label}
                    onClick={() => setOverlayTool(active ? "none" : item.id)}
                    className={cn(
                      "inline-flex size-8 items-center justify-center rounded-lg transition-colors",
                      active
                        ? "bg-signal-soft text-foreground ring-1 ring-border"
                        : "text-muted-foreground hover:bg-muted hover:text-foreground",
                    )}
                  >
                    <Icon className="size-4" />
                  </button>
                );
              })}

              <Separator orientation="vertical" className="mx-0.5 h-5" />

              <Button
                variant="ghost"
                size="xs"
                onClick={() => toast("Vision OCR 提取 6 行代码至剪贴板")}
              >
                <ScanTextIcon data-icon="inline-start" className="size-3.5" />
                OCR
              </Button>
              <Button variant="ghost" size="xs" onClick={() => toast("已创建无框悬浮贴图窗 (P)")}>
                <PinIcon data-icon="inline-start" className="size-3.5" />
                贴图
              </Button>
              <Button variant="ghost" size="xs" onClick={() => setActiveTab("studio")}>
                <PencilIcon data-icon="inline-start" className="size-3.5" />
                精修
              </Button>

              <Separator orientation="vertical" className="mx-0.5 h-5" />

              <Button
                size="xs"
                onClick={handleOverlayCopy}
                className={cn(copiedOverlay && "bg-positive text-white hover:bg-positive")}
              >
                {copiedOverlay ? (
                  <CheckIcon data-icon="inline-start" className="size-3" />
                ) : (
                  <CopyIcon data-icon="inline-start" className="size-3" />
                )}
                {copiedOverlay ? "已复制" : "复制"}
                <Kbd className="border-white/25 bg-white/15 text-current">⏎</Kbd>
              </Button>
            </div>

            {/* 15x11 Optical Pixel Loupe (Solid 1px Hairline, pinned cleanly to right edge) */}
            <div
              className="absolute right-4 flex w-32 flex-col gap-1.5 rounded-xl bg-popover p-1 shadow-[var(--shadow-overlay)]"
              style={{
                top: "374px",
              }}
            >
              <div className="relative grid h-[88px] w-[120px] grid-cols-[repeat(15,minmax(0,1fr))] overflow-hidden rounded-lg border">
                {LOUPE_PIXELS.map((bg, idx) => (
                  <span
                    key={idx}
                    style={{
                      backgroundColor: bg,
                      borderRight: "1px solid rgba(255,255,255,0.06)",
                      borderBottom: "1px solid rgba(255,255,255,0.06)",
                    }}
                  />
                ))}
                <span
                  className="pointer-events-none absolute"
                  style={{
                    left: "56px",
                    top: "40px",
                    width: "8px",
                    height: "8px",
                    border: "1px solid #ffffff",
                    boxShadow: "0 0 0 1px #111113",
                  }}
                />
              </div>
              <div className="flex flex-col gap-0.5 px-1 pb-0.5 font-mono text-[10px] font-medium tabular-nums">
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">POS</span>
                  <span>984, 524</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="inline-flex items-center gap-1">
                    <span
                      className="size-2.5 rounded-[2px] border"
                      style={{ backgroundColor: "#18181b" }}
                    />
                    <span>#18181B</span>
                  </span>
                  <Kbd>C</Kbd>
                </div>
              </div>
            </div>
          </div>
        </section>
      ) : null}

      {/* TAB 3: PIN WINDOW, MENUBAR POPOVER, PREVIEW CHIP & LIBRARY */}
      {activeTab === "resident" ? (
        <section className="grid grid-cols-1 gap-6 xl:grid-cols-[1.25fr_0.95fr]">
          {/* Left column: Floating Pin Window + Library OCR Card */}
          <div className="flex flex-col gap-6">
            <Card>
              <CardHeader>
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <CardTitle>Floating Pin Window（悬浮贴图窗）</CardTitle>
                    <CardDescription>
                      静息零边框，Hover 浮现毛玻璃控制胶囊；支持点击切换半透明叠图与鼠标穿透锁
                    </CardDescription>
                  </div>
                  <Badge variant="secondary" className="font-mono tabular-nums">
                    {pinClickThrough ? "Click-through ON" : "Interactive"}
                  </Badge>
                </div>
              </CardHeader>
              <CardContent>
                <div
                  className="relative flex flex-col items-center justify-center rounded-xl border p-6"
                  style={{
                    backgroundImage: "radial-gradient(var(--dot-grid) 1px, transparent 1px)",
                    backgroundSize: "16px 16px",
                  }}
                >
                  <div
                    className="relative w-full max-w-md overflow-hidden rounded-lg transition-opacity duration-150 shadow-[var(--shadow-overlay)]"
                    style={{ opacity: pinOpacity, backgroundColor: "#141418", color: "#ededed" }}
                  >
                    {/* Hover PinChrome Pill (Solid 1px Hairline) */}
                    <div className="absolute top-2.5 left-1/2 flex h-8 -translate-x-1/2 items-center gap-1 rounded-xl bg-popover p-1 text-popover-foreground whitespace-nowrap shadow-[var(--shadow-overlay)]">
                      <button
                        type="button"
                        onClick={cyclePinOpacity}
                        className="h-6 rounded-lg px-2 font-mono text-[11px] font-medium tabular-nums hover:bg-muted"
                      >
                        {Math.round(pinOpacity * 100)}%
                      </button>
                      <Separator orientation="vertical" className="h-3.5" />
                      <button
                        type="button"
                        aria-label="重置 1:1"
                        onClick={() => setPinOpacity(1)}
                        className="h-6 rounded-lg px-1.5 font-mono text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
                      >
                        1:1
                      </button>
                      <button
                        type="button"
                        aria-label="进精修"
                        onClick={() => setActiveTab("studio")}
                        className="inline-flex size-6 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
                      >
                        <PencilIcon className="size-3.5" />
                      </button>
                      <button
                        type="button"
                        aria-label="复制贴图"
                        onClick={() => toast.success("已复制贴图至剪贴板")}
                        className="inline-flex size-6 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
                      >
                        <CopyIcon className="size-3.5" />
                      </button>
                      <button
                        type="button"
                        aria-label="切换鼠标穿透"
                        onClick={() => setPinClickThrough((v) => !v)}
                        className={cn(
                          "inline-flex size-6 items-center justify-center rounded-lg transition-colors",
                          pinClickThrough
                            ? "bg-signal-soft text-foreground"
                            : "text-muted-foreground hover:bg-muted hover:text-foreground",
                        )}
                      >
                        {pinClickThrough ? (
                          <LockIcon className="size-3.5" />
                        ) : (
                          <LockOpenIcon className="size-3.5" />
                        )}
                      </button>
                      <button
                        type="button"
                        aria-label="关闭贴图"
                        onClick={() => toast("已关闭当前贴图（原图保留在 Library）")}
                        className="inline-flex size-6 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
                      >
                        <XIcon className="size-3.5" />
                      </button>
                    </div>

                    <div className="flex flex-col gap-3 px-5 pt-14 pb-5">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="min-w-0 truncate font-medium">
                          Figma Reference · Vercel Token Spec
                        </span>
                        <span
                          className="shrink-0 font-mono text-[11px] whitespace-nowrap tabular-nums"
                          style={{ color: "#94949b" }}
                        >
                          520 × 274 @2x
                        </span>
                      </div>
                      <div className="grid grid-cols-1 gap-2 font-mono text-[11px] sm:grid-cols-2">
                        {[
                          { name: "--background", hex: "#000000" },
                          { name: "--card", hex: "#0A0A0A" },
                          { name: "--ink-crimson", hex: "#E5484D" },
                          { name: "--positive", hex: "#4CC38A" },
                        ].map((t) => (
                          <div
                            key={t.name}
                            className="flex min-w-0 items-center justify-between gap-2 rounded-md border px-2.5 py-2"
                            style={{
                              backgroundColor: "#141416",
                              borderColor: "rgba(255,255,255,0.1)",
                            }}
                          >
                            <span className="min-w-0 truncate" style={{ color: "#a1a1aa" }}>
                              {t.name}
                            </span>
                            <span className="inline-flex shrink-0 items-center gap-1.5">
                              <span
                                className="size-3 rounded-[3px] border border-white/15"
                                style={{ backgroundColor: t.hex }}
                              />
                              <span>{t.hex}</span>
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
              </CardContent>
            </Card>

            {/* Capture Library Mini Card with Monochrome OCR Highlight */}
            <Card>
              <CardHeader>
                <CardTitle>Capture Library · 本地 FTS5 检索</CardTitle>
                <CardDescription>
                  单色 <code className="font-mono text-xs">bg-signal-soft</code> OCR
                  命中高亮（禁用荧光黄），卡片零裁切展示
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-3">
                <div className="flex h-8 items-center justify-between rounded-lg border bg-background px-2.5 text-xs">
                  <span className="flex items-center gap-2">
                    <SearchIcon className="size-3.5 text-muted-foreground" />
                    <span className="font-mono">display-p3</span>
                  </span>
                  <Kbd>⌘K</Kbd>
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {[
                    {
                      app: "Cursor · backend.ts",
                      title: "captureDisplayFrames",
                      meta: "2560×1440 · 412 KB · 16:48",
                      before: 'colorSpace: "',
                      hit: "display-p3",
                      after: '"',
                    },
                    {
                      app: "Figma · Design Tokens",
                      title: "Graphite HUD Contrast",
                      meta: "1440×900 · 284 KB · 15:12",
                      before: "OCR · ",
                      hit: "display-p3",
                      after: " ICC profile",
                    },
                  ].map((item) => (
                    <div
                      key={item.title}
                      className="flex flex-col gap-2 rounded-xl border bg-background p-2"
                    >
                      <div
                        className="flex h-16 flex-col justify-between rounded-sm border p-2 font-mono text-[10px]"
                        style={{ backgroundColor: "#141418", color: "#94949b" }}
                      >
                        <span>{item.app}</span>
                        <span style={{ color: "#4cc38a" }}>Non-destructive .snap</span>
                      </div>
                      <div className="flex min-w-0 flex-col gap-0.5 px-0.5">
                        <span className="truncate text-xs font-medium">{item.title}</span>
                        <span className="truncate font-mono text-[11px] text-muted-foreground tabular-nums">
                          {item.meta}
                        </span>
                      </div>
                      <div className="truncate rounded-md bg-muted px-2 py-1 font-mono text-[11px] text-muted-foreground">
                        {item.before}
                        <span className="rounded-[2px] bg-signal-soft px-0.5 font-medium text-foreground">
                          {item.hit}
                        </span>
                        {item.after}
                      </div>
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>
          </div>

          {/* Right column: Menubar Popover + Quick Preview Chip */}
          <div className="flex flex-col gap-6">
            <Card>
              <CardHeader>
                <CardTitle>Menubar Tray Popover（300px）</CardTitle>
                <CardDescription>默认 ⌃⇧ 零冲突热键 + 2×2 精密触发矩阵 + 最近 3 条</CardDescription>
              </CardHeader>
              <CardContent className="flex justify-center">
                <div className="flex w-[300px] max-w-full flex-col gap-3 rounded-xl bg-popover p-3 shadow-[var(--shadow-overlay)]">
                  <div className="flex items-center justify-between">
                    <span className="flex items-center gap-2 text-sm font-semibold">
                      <CameraIcon className="size-4" />
                      <span>snap</span>
                    </span>
                    <Button variant="ghost" size="icon-xs" aria-label="偏好设置">
                      <SettingsIcon className="size-3.5" />
                    </Button>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    {[
                      { icon: CrosshairIcon, label: "区域 / 窗口", key: "⌃⇧A" },
                      { icon: ScanTextIcon, label: "OCR 识字", key: "⌃⇧O" },
                      { icon: PipetteIcon, label: "屏幕取色", key: "⌃⇧C" },
                      { icon: PinIcon, label: "显隐贴图", key: "⌃⇧H" },
                    ].map((tile) => {
                      const Icon = tile.icon;
                      return (
                        <button
                          key={tile.label}
                          type="button"
                          onClick={() => toast(`触发动作：${tile.label} (${tile.key})`)}
                          className="flex h-14 flex-col justify-between rounded-lg border bg-card p-2.5 text-left shadow-[var(--shadow-btn-secondary)] transition-colors hover:bg-muted"
                        >
                          <span className="flex w-full items-center justify-between text-muted-foreground">
                            <Icon className="size-3.5" />
                            <Kbd>{tile.key}</Kbd>
                          </span>
                          <span className="text-xs font-medium text-foreground">{tile.label}</span>
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                      <span>最近捕获</span>
                      <span className="font-mono tabular-nums">3 / 128</span>
                    </div>
                    <div className="grid grid-cols-3 gap-1.5">
                      {["16:48", "15:12", "11:04"].map((t) => (
                        <div
                          key={t}
                          className="flex h-12 items-end rounded-md border p-1.5 font-mono text-[10px] tabular-nums"
                          style={{ backgroundColor: "#141418", color: "#94949b" }}
                        >
                          {t}
                        </div>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center justify-between border-t pt-2 text-xs text-muted-foreground">
                    <button
                      type="button"
                      className="inline-flex items-center gap-1.5 hover:text-foreground"
                    >
                      <LayersIcon className="size-3.5" />
                      <span>打开历史库</span>
                    </button>
                    <button
                      type="button"
                      className="inline-flex items-center gap-1 hover:text-foreground"
                    >
                      <LogOutIcon className="size-3.5" />
                      <span>退出</span>
                    </button>
                  </div>
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>Quick Preview Card（264px 无焦点预览浮卡）</CardTitle>
                <CardDescription>
                  截完右下角浮现，不抢 IDE 焦点，按住直接拖出 PNG 文件
                </CardDescription>
              </CardHeader>
              <CardContent className="flex justify-center">
                <div className="flex w-[264px] max-w-full flex-col gap-2 rounded-xl bg-popover p-2 shadow-[var(--shadow-overlay)]">
                  <div
                    className="relative flex h-[120px] flex-col justify-between rounded-sm border p-2.5 font-mono text-[10px]"
                    style={{ backgroundColor: "#121215", color: "#d4d4d8" }}
                  >
                    <Badge variant="positive" className="absolute top-2 right-2 text-[10px]">
                      <CheckIcon data-icon="inline-start" className="size-2.5" />
                      已复制
                    </Badge>
                    <span style={{ color: "#94949b" }}>backend.ts</span>
                    <span style={{ color: "#71717a" }}>按住直接拖入 GitHub PR / Cursor</span>
                  </div>
                  <div className="flex items-center justify-between font-mono text-[11px] text-muted-foreground tabular-nums">
                    <span>1280×720 · 284 KB</span>
                    <span className="flex items-center gap-1">
                      <Button variant="ghost" size="icon-xs" aria-label="贴图">
                        <PinIcon className="size-3" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label="进精修"
                        onClick={() => setActiveTab("studio")}
                      >
                        <PencilIcon className="size-3" />
                      </Button>
                      <Button variant="ghost" size="icon-xs" aria-label="关闭">
                        <XIcon className="size-3" />
                      </Button>
                    </span>
                  </div>
                  <div className="h-0.5 w-full overflow-hidden rounded-full bg-muted">
                    <div className="h-full w-2/3 bg-signal" />
                  </div>
                </div>
              </CardContent>
            </Card>
          </div>
        </section>
      ) : null}

      {/* TAB 4: MACOS PERMISSION ONBOARDING WALKTHROUGH */}
      {activeTab === "permission" ? (
        <section className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>
              独立 332px 并排伴随浮窗 + 单焦点 3 阶段状态机 + 独立真 snap.app 跨重启无缝续捕。
            </span>
            <div className="inline-flex items-center gap-0.5 rounded-lg border bg-muted p-0.5">
              {COMPANION_PHASE_TABS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setCompanionPhase(opt.id)}
                  className={cn(
                    "rounded-md px-2.5 py-1 text-[11px] font-medium whitespace-nowrap transition-colors",
                    companionPhase === opt.id
                      ? "bg-card text-foreground shadow-[var(--shadow-btn-secondary)]"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="grid gap-4 xl:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
            <Card className="bg-card shadow-[var(--shadow-card)]">
              <CardHeader className="gap-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <CardTitle className="text-sm">独立伴随引导浮窗（实机同款组件）</CardTitle>
                  <Badge variant="outline" className="font-mono text-[11px] tabular-nums">
                    {companionPhase === "companion"
                      ? "332 × 452 · Side Dock"
                      : "360 × 416 · Center"}
                  </Badge>
                </div>
                <CardDescription>
                  实机点击「前往系统设置开启」后，主窗自动隐藏，此浮窗自动停靠在
                  macOS「系统设置」正旁边。
                </CardDescription>
              </CardHeader>
              <CardContent className="flex items-center justify-center rounded-b-xl border-t bg-background p-6">
                <div
                  className={cn(
                    "w-full transition-all",
                    companionPhase === "companion"
                      ? "max-w-[332px] h-[440px]"
                      : "max-w-[360px] h-[404px]",
                  )}
                >
                  <PermissionCompanionCard
                    phase={companionPhase}
                    dockSide={companionPhase === "companion" ? "right" : "center"}
                    appName={permAppMode === "packaged" ? "snap" : "Electron"}
                    appBundlePath={
                      permAppMode === "packaged"
                        ? "/Applications/snap.app"
                        : "/Users/dev/snap/node_modules/electron/dist/Electron.app"
                    }
                    isPackaged={permAppMode === "packaged"}
                    onStartFlow={() => {
                      setCompanionPhase("companion");
                      toast("已模拟隐藏工作台并自动贴靠在系统设置右侧");
                    }}
                    onReopenSettings={() => {
                      toast("已模拟重新唤起「录屏与系统录音」并贴靠");
                    }}
                    onRevealAppInFinder={() => {
                      toast("已模拟在 Finder 中定位 snap.app");
                    }}
                    onCopyAppPath={() => {
                      toast.success("已复制 snap.app 路径");
                    }}
                    onRelaunch={() => {
                      setCompanionPhase("granted");
                      toast.success("已模拟跨重启校验通过并准备拉起首次截屏");
                    }}
                    onSkipToStudio={() => {
                      toast("已进入 snap 工作台");
                    }}
                    onCompleteToCapture={() => {
                      toast.success("已发起首次冻屏捕获 (⌃⇧A)");
                    }}
                    onClose={() => setCompanionPhase("intro")}
                  />
                </div>
              </CardContent>
            </Card>

            <div className="flex flex-col gap-4">
              <Card className="bg-card shadow-[var(--shadow-card)]">
                <CardHeader>
                  <CardTitle className="text-sm">连贯授权架构设计</CardTitle>
                  <CardDescription>
                    彻底解决大窗遮挡、控件堆砌、开发壳重启断线与授权失忆四大痛点。
                  </CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-2.5">
                  {PERMISSION_CHOREOGRAPHY_NOTES.map((item) => (
                    <div
                      key={item.step}
                      className="flex min-w-0 items-start gap-2.5 rounded-lg border bg-background p-2.5"
                    >
                      <span className="inline-flex h-5 shrink-0 items-center rounded border bg-card px-1.5 font-mono text-[10px] font-semibold text-foreground tabular-nums">
                        {item.step}
                      </span>
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <span className="truncate text-xs font-medium text-foreground">
                          {item.title}
                        </span>
                        <span className="text-[11px] leading-relaxed text-muted-foreground">
                          {item.detail}
                        </span>
                      </div>
                    </div>
                  ))}
                </CardContent>
              </Card>

              <Card className="bg-card shadow-[var(--shadow-card)]">
                <CardHeader className="gap-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <CardTitle className="text-sm">动作示意舞台（可选回放）</CardTitle>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <div className="inline-flex items-center gap-0.5 rounded-lg border bg-muted p-0.5">
                        {PERMISSION_APP_MODES.map((opt) => (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => setPermAppMode(opt.id)}
                            className={cn(
                              "rounded-md px-2 py-1 text-[11px] font-medium whitespace-nowrap transition-colors",
                              permAppMode === opt.id
                                ? "bg-card text-foreground shadow-[var(--shadow-btn-secondary)]"
                                : "text-muted-foreground hover:text-foreground",
                            )}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                      <Button size="xs" variant="outline" onClick={() => setPermModalOpen(true)}>
                        弹窗版
                      </Button>
                    </div>
                  </div>
                </CardHeader>
                <CardContent className="flex flex-col gap-3">
                  <MacPermissionWalkthrough
                    appName={permAppMode === "packaged" ? "snap" : "Electron"}
                    granted={permSim === "granted"}
                    listening={permSim === "listening"}
                  />
                </CardContent>
              </Card>
            </div>
          </div>
        </section>
      ) : null}

      {/* TAB 5: VERCEL STYLE DECISIONS COMPARISON */}
      {activeTab === "decisions" ? (
        <section className="flex flex-col gap-6">
          {/* Decision 1: Dark Surface Tone */}
          <Card>
            <CardHeader>
              <CardTitle>决策 1 · 暗色表面基调：Vercel 纯黑 #000 还是石墨 #111113？</CardTitle>
              <CardDescription>
                点击卡片对比纯黑终端截图在两种暗色画布底上的边缘清晰度与长时间注视舒适度
              </CardDescription>
            </CardHeader>
            <CardContent className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {(
                [
                  {
                    id: "graphite",
                    title: "B · Graphite Instrument (#111113 · 推荐)",
                    bg: "#111113",
                    card: "#18181b",
                    desc: "与现有 @snap/design 零改动一致；纯黑终端/IDE 截图放上画布后天然有清晰层级区分，长时使用更护眼。",
                  },
                  {
                    id: "pure-black",
                    title: "A · Vercel Web Pure Black (#000000)",
                    bg: "#000000",
                    card: "#0a0a0a",
                    desc: "最接近 Vercel 官网 OLED 极黑质感，对比极锐利；但编辑纯黑终端截图时更依赖 1px 亮描边区分边界。",
                  },
                ] as const
              ).map((opt) => {
                const selected = darkTone === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setDarkTone(opt.id)}
                    className={cn(
                      "flex flex-col gap-3 rounded-xl border p-4 text-left transition-colors",
                      selected
                        ? "border-foreground ring-1 ring-foreground"
                        : "border-border hover:border-foreground/40",
                    )}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-medium">{opt.title}</span>
                      <Badge
                        variant={selected ? "signal" : "secondary"}
                        className="font-mono text-[11px]"
                      >
                        {opt.bg}
                      </Badge>
                    </div>
                    <div
                      className="flex flex-col overflow-hidden rounded-lg border"
                      style={{ backgroundColor: opt.bg, borderColor: "rgba(255,255,255,0.12)" }}
                    >
                      <div
                        className="flex h-7 items-center justify-between border-b px-3 font-mono text-[10px]"
                        style={{
                          backgroundColor: opt.card,
                          borderColor: "rgba(255,255,255,0.1)",
                          color: "#94949b",
                        }}
                      >
                        <span>snap Studio</span>
                        <span>Card {opt.card}</span>
                      </div>
                      <div className="p-4">
                        <div
                          className="rounded-md border p-3 font-mono text-[11px] leading-6"
                          style={{
                            backgroundColor: "#050506",
                            borderColor: "rgba(255,255,255,0.12)",
                            color: "#d4d4d8",
                          }}
                        >
                          <div style={{ color: "#4cc38a" }}>✓ bun run check · 6 pass</div>
                          <div>纯黑终端截图在 {opt.bg} 画布上的边缘层次</div>
                        </div>
                      </div>
                    </div>
                    <p className="text-xs text-muted-foreground">{opt.desc}</p>
                  </button>
                );
              })}
            </CardContent>
          </Card>

          {/* Decision 2: HUD Material */}
          <Card>
            <CardHeader>
              <CardTitle>决策 2 · 悬浮工具坞材质：降饱和微磨砂 vs 纯实色发丝线</CardTitle>
              <CardDescription>
                实测跨纯白文档 (#FFFFFF) 与纯黑终端 (#09090B) 接缝处悬浮时的通透感与对比度
              </CardDescription>
            </CardHeader>
            <CardContent className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {(
                [
                  {
                    id: "frosted",
                    title: "A · Frosted HUD Glass (0.92 + Blur · 推荐)",
                    desc: "0.92 不透明度 + backdrop-blur + saturate(50%)：既有 macOS 浮层质感，极端纯白/纯黑底图下对比度仍 ≥ 4.65:1。",
                  },
                  {
                    id: "solid",
                    title: "B · Vercel Solid Hairline (100% Opaque)",
                    desc: "纯实色 #18181B + 1px 锐利细线，零模糊计算开销，与 Vercel Dashboard 网页端风格完全同构。",
                  },
                ] as const
              ).map((opt) => {
                const selected = hudMaterial === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setHudMaterial(opt.id)}
                    className={cn(
                      "flex flex-col gap-3 rounded-xl border p-4 text-left transition-colors",
                      selected
                        ? "border-foreground ring-1 ring-foreground"
                        : "border-border hover:border-foreground/40",
                    )}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-medium">{opt.title}</span>
                      <Badge variant={selected ? "signal" : "secondary"}>
                        {selected ? "已选" : "对比"}
                      </Badge>
                    </div>
                    <div className="relative grid h-32 grid-cols-2 overflow-hidden rounded-lg border">
                      <div
                        className="p-3 text-[10px]"
                        style={{ backgroundColor: "#ffffff", color: "#171717" }}
                      >
                        <div className="font-semibold">Pure White #FFF</div>
                        <div
                          className="mt-2 h-2 w-3/4 rounded"
                          style={{ backgroundColor: "#e5484d" }}
                        />
                      </div>
                      <div
                        className="p-3 font-mono text-[10px]"
                        style={{ backgroundColor: "#09090b", color: "#a1a1aa" }}
                      >
                        <div style={{ color: "#fafafa" }}>Pure Black #09090B</div>
                        <div
                          className="mt-2 h-2 w-3/4 rounded"
                          style={{ backgroundColor: "#2563eb" }}
                        />
                      </div>
                      <div
                        className={cn(
                          "absolute top-1/2 left-1/2 flex h-10 -translate-x-1/2 -translate-y-1/2 items-center gap-1 rounded-xl p-1 whitespace-nowrap",
                          opt.id === "frosted" ? "backdrop-blur-md backdrop-saturate-50" : "",
                        )}
                        style={{
                          backgroundColor: opt.id === "frosted" ? "rgba(24,24,27,0.92)" : "#18181b",
                          boxShadow:
                            opt.id === "frosted"
                              ? "0 0 0 1px rgba(255,255,255,0.12), 0 12px 28px rgba(0,0,0,0.5)"
                              : "0 0 0 1px rgba(255,255,255,0.18), 0 8px 20px rgba(0,0,0,0.45)",
                          color: "#ededed",
                        }}
                      >
                        <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg bg-white/10">
                          <ArrowUpRightIcon className="size-3.5" />
                        </span>
                        <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-white/70">
                          <ShieldCheckIcon className="size-3.5" />
                        </span>
                        <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-white/70">
                          <PinIcon className="size-3.5" />
                        </span>
                        <span
                          className="ml-1 inline-flex h-8 shrink-0 items-center gap-1 rounded-lg px-2.5 text-xs font-medium whitespace-nowrap"
                          style={{ backgroundColor: "#ededed", color: "#111113" }}
                        >
                          <CopyIcon className="size-3 shrink-0" />
                          <span>复制</span>
                        </span>
                      </div>
                    </div>
                    <p className="text-xs text-muted-foreground">{opt.desc}</p>
                  </button>
                );
              })}
            </CardContent>
          </Card>

          {/* Decision 3: Studio Inspector Layout */}
          <Card>
            <CardHeader>
              <CardTitle>决策 3 · 工作室属性条布局：按需悬浮胶囊 vs 可折叠右侧细轨</CardTitle>
              <CardDescription>决定 Studio 窗口画布面积占比与包装参数调节方式</CardDescription>
            </CardHeader>
            <CardContent className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {(
                [
                  {
                    id: "floating",
                    title: "A · 按需悬浮胶囊（100% 画布宽度 · 推荐）",
                    desc: "切回 V 选择工具且未选中对象时自动收起，单屏笔记本编辑宽代码截图零挤压。",
                  },
                  {
                    id: "sidebar",
                    title: "B · 可折叠右侧细线属性栏（220px）",
                    desc: "高频精调 PR 包装边距/圆角/阴影参数时更直觉，类似 Figma / CleanShot 习惯。",
                  },
                ] as const
              ).map((opt) => {
                const selected = inspectorLayout === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setInspectorLayout(opt.id)}
                    className={cn(
                      "flex flex-col gap-3 rounded-xl border p-4 text-left transition-colors",
                      selected
                        ? "border-foreground ring-1 ring-foreground"
                        : "border-border hover:border-foreground/40",
                    )}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-medium">{opt.title}</span>
                      <Badge variant={selected ? "signal" : "secondary"}>
                        {selected ? "已选" : "对比"}
                      </Badge>
                    </div>
                    <div className="grid h-36 overflow-hidden rounded-lg border bg-background">
                      {opt.id === "floating" ? (
                        <div className="relative flex items-center justify-center p-4 pt-10">
                          <div className="absolute top-2.5 flex h-6 items-center gap-1.5 rounded-lg border bg-card px-2.5 text-[10px]">
                            <span
                              className="size-2.5 rounded-full"
                              style={{ backgroundColor: "#e5484d" }}
                            />
                            <span
                              className="size-2.5 rounded-full"
                              style={{ backgroundColor: "#f59e0b" }}
                            />
                            <span
                              className="size-2.5 rounded-full"
                              style={{ backgroundColor: "#10b981" }}
                            />
                            <span className="font-mono text-muted-foreground">3.5px · 护边</span>
                          </div>
                          <div className="flex h-full w-full items-center justify-center rounded-md border bg-muted/40 font-mono text-[11px] text-muted-foreground">
                            100% 满宽画布工作台
                          </div>
                        </div>
                      ) : (
                        <div className="grid grid-cols-[1fr_116px]">
                          <div className="flex items-center justify-center p-3">
                            <div className="flex h-full w-full items-center justify-center rounded-md border bg-muted/40 font-mono text-[11px] text-muted-foreground">
                              画布工作台
                            </div>
                          </div>
                          <div className="flex flex-col gap-2 border-l bg-sidebar p-2.5 text-[10px] text-muted-foreground">
                            <span className="font-medium text-foreground">标注属性</span>
                            <div className="flex gap-1">
                              <span
                                className="size-2.5 rounded-full"
                                style={{ backgroundColor: "#e5484d" }}
                              />
                              <span
                                className="size-2.5 rounded-full"
                                style={{ backgroundColor: "#f59e0b" }}
                              />
                              <span
                                className="size-2.5 rounded-full"
                                style={{ backgroundColor: "#10b981" }}
                              />
                            </div>
                            <span className="rounded border bg-card px-1.5 py-0.5 font-mono">
                              Padding 28
                            </span>
                            <span className="rounded border bg-card px-1.5 py-0.5 font-mono">
                              Radius 12
                            </span>
                          </div>
                        </div>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground">{opt.desc}</p>
                  </button>
                );
              })}
            </CardContent>
          </Card>
        </section>
      ) : null}

      <PermissionGuideModal
        open={permModalOpen}
        onOpenChange={setPermModalOpen}
        status={(permSim === "granted" ? "granted" : "denied") as PermissionGuideStatus}
        appName={permAppMode === "packaged" ? "snap" : "Electron"}
        appBundlePath={
          permAppMode === "packaged"
            ? "/Applications/snap.app"
            : "/Users/dev/snap/node_modules/electron/dist/Electron.app"
        }
        isPackaged={permAppMode === "packaged"}
        listening={permSim === "listening"}
        pinned={permPinned}
        onOpenSettings={() => {
          setPermSim("listening");
          toast("已模拟跳转 macOS 系统设置并进入 800ms 实时监听");
        }}
        onRelaunch={() => {
          setPermSim("granted");
          toast.success("已模拟重启并完成授权校验");
        }}
        onRefresh={() => {
          setPermSim("granted");
          toast.success("已模拟检测到屏幕录制权限生效");
        }}
        onTogglePinned={() => {
          setPermPinned((prev) => !prev);
        }}
        onRevealAppInFinder={() => {
          toast(
            `已模拟在 Finder 中定位 ${permAppMode === "packaged" ? "snap.app" : "Electron.app"}`,
          );
        }}
        onCopyAppPath={() => {
          toast.success("已模拟复制 .app 路径（点系统设置 + 后 ⌘⇧G 粘贴）");
        }}
        onStartCapture={() => {
          toast.success("已发起第一次冻屏捕获 (⌃⇧A)");
        }}
      />
    </div>
  );
}
