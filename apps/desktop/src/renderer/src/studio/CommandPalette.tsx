import {
  DEFAULT_APP_HOTKEYS,
  isVideoAsset,
  type AppHotkeysConfig,
  type FramePresetId,
  type MediaKind,
  type RecordingDefaultEffectsPreset,
  type SettingsTabId,
  type VideoExportPreset,
} from "@snap/core";
import {
  Badge,
  CommandDialog,
  CommandEmpty,
  CommandFooter,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
  Kbd,
} from "@snap/design";
import {
  BotIcon,
  CameraIcon,
  CheckIcon,
  ChevronsDownIcon,
  ClipboardPasteIcon,
  ClockIcon,
  Code2Icon,
  CopyIcon,
  CrosshairIcon,
  DownloadIcon,
  EyeIcon,
  EyeOffIcon,
  FileCode2Icon,
  FilmIcon,
  FlameIcon,
  FolderOpenIcon,
  FrameIcon,
  HardDriveIcon,
  ImagePlusIcon,
  KeyboardIcon,
  LayersIcon,
  Link2Icon,
  Maximize2Icon,
  Minimize2Icon,
  MoonIcon,
  PinIcon,
  PlayIcon,
  RotateCcwIcon,
  ScanTextIcon,
  ScissorsIcon,
  SettingsIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  SkipBackIcon,
  SkipForwardIcon,
  SquareIcon,
  SunIcon,
  Table2Icon,
  VideoIcon,
  Volume2Icon,
  VolumeXIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import type { StudioWindowMode } from "../../../shared/ipc";
import { IS_MAC, PLATFORM_LABELS, formatKey } from "../lib/platform";

export type StudioCommandAction =
  | { readonly type: "capture"; readonly mode: "area" | "fullscreen" | "ocr" | "scroll" }
  | { readonly type: "capture-repeat-last" }
  | { readonly type: "capture-delayed"; readonly delaySeconds: 3 | 5 }
  | { readonly type: "pin-clipboard" }
  | { readonly type: "import-clipboard" }
  | { readonly type: "record"; readonly format: "mp4" | "gif" }
  | { readonly type: "record-retake-last" }
  | { readonly type: "auto-redact" }
  | { readonly type: "burn-in" }
  | { readonly type: "ocr"; readonly mode: "smart" | "code" }
  | { readonly type: "ocr-table"; readonly format: "markdown" | "tsv" }
  | { readonly type: "frame"; readonly preset: FramePresetId }
  | { readonly type: "copy" }
  | { readonly type: "copy-ai" }
  | { readonly type: "copy-markdown" }
  | { readonly type: "pin" }
  | { readonly type: "save" }
  | { readonly type: "video-toggle-play" }
  | { readonly type: "video-trim-start" }
  | { readonly type: "video-trim-end" }
  | { readonly type: "video-toggle-cut" }
  | {
      readonly type: "video-add-effect";
      readonly kind: "zoom" | "redact" | "spotlight" | "callout";
    }
  | { readonly type: "video-apply-preset"; readonly preset: RecordingDefaultEffectsPreset }
  | { readonly type: "video-toggle-mute" }
  | { readonly type: "video-extract-frame"; readonly action: "studio" | "pin" | "copy" }
  | {
      readonly type: "video-export";
      readonly preset?: VideoExportPreset;
      readonly mode: "save" | "copy";
    }
  | { readonly type: "video-copy-path" }
  | { readonly type: "video-reveal-in-finder" }
  | { readonly type: "video-quick-look" }
  | { readonly type: "window-expand-standard" }
  | { readonly type: "window-dismiss-review" }
  | { readonly type: "prune-recordings" }
  | { readonly type: "toggle-pins" }
  | { readonly type: "reopen-last-pin" }
  | { readonly type: "open-permission-guide" }
  | { readonly type: "open-settings"; readonly tab?: SettingsTabId }
  | { readonly type: "toggle-theme" };

export interface CommandPaletteProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly hasActiveItem: boolean;
  readonly activeMediaKind?: MediaKind | null;
  readonly hasRedactions?: boolean;
  readonly currentFramePreset?: FramePresetId;
  readonly isVideoMuted?: boolean;
  readonly hasVideoAudio?: boolean;
  readonly videoGifDisabled?: boolean;
  readonly hasCutAnchor?: boolean;
  readonly windowMode?: StudioWindowMode;
  readonly resolvedTheme?: "light" | "dark";
  readonly hotkeys?: AppHotkeysConfig;
  readonly hasLastStillSelection?: boolean;
  readonly onExecute: (action: StudioCommandAction) => void;
}

function CommandLabel({ title, hint }: { readonly title: string; readonly hint?: string }) {
  return (
    <span className="flex min-w-0 flex-1 items-baseline gap-2 overflow-hidden">
      <span className="max-w-full shrink-0 truncate">{title}</span>
      {hint ? (
        <span className="min-w-0 truncate text-xs text-muted-foreground/80">{hint}</span>
      ) : null}
    </span>
  );
}

function ActivePresetTag() {
  return (
    <Badge
      variant="signal"
      className="ml-auto shrink-0 gap-1 px-1.5 text-[11px] font-medium group-data-[selected=true]/command-item:bg-popover group-data-[selected=true]/command-item:ring-1 group-data-[selected=true]/command-item:ring-border"
    >
      <CheckIcon className="size-3" />
      当前
    </Badge>
  );
}

export function CommandPalette({
  open,
  onOpenChange,
  hasActiveItem,
  activeMediaKind = "image",
  hasRedactions = false,
  currentFramePreset = "none",
  isVideoMuted = false,
  hasVideoAudio = false,
  videoGifDisabled = false,
  hasCutAnchor = false,
  windowMode = "standard",
  resolvedTheme = "dark",
  hotkeys = DEFAULT_APP_HOTKEYS,
  hasLastStillSelection = false,
  onExecute,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const isVideoContext = Boolean(hasActiveItem && isVideoAsset(activeMediaKind));

  useEffect(() => {
    if (!open) {
      setQuery("");
    }
  }, [open]);

  function runAction(action: StudioCommandAction) {
    setQuery("");
    onOpenChange(false);
    onExecute(action);
  }

  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title="命令面板"
      description="搜索截屏、录屏、裁剪、脱敏、OCR 与导出命令"
    >
      <CommandInput
        value={query}
        onValueChange={setQuery}
        onClear={() => setQuery("")}
        placeholder={isVideoContext ? "搜索视频剪辑、导出或全局命令…" : "搜索命令、工具或导出…"}
      />
      <CommandList>
        <CommandEmpty>未找到匹配的命令</CommandEmpty>

        <CommandGroup heading="捕获">
          <CommandItem
            value="capture-area 区域冻屏捕获 area screenshot"
            onSelect={() => runAction({ type: "capture", mode: "area" })}
          >
            <CrosshairIcon />
            <CommandLabel title="区域冻屏捕获" />
            <CommandShortcut>
              <Kbd>{formatKey(hotkeys.area)}</Kbd>
            </CommandShortcut>
          </CommandItem>
          <CommandItem
            value="capture-scroll 滚动长截图 长图 拼接 scroll capture long screenshot"
            onSelect={() => runAction({ type: "capture", mode: "scroll" })}
          >
            <ChevronsDownIcon />
            <CommandLabel title="滚动长截图" hint="自动拼接整页" />
            <CommandShortcut>
              <Kbd>{formatKey(hotkeys.scroll)}</Kbd>
            </CommandShortcut>
          </CommandItem>
          <CommandItem
            value="capture-repeat-last 重复上次截屏区域 repeat last region"
            disabled={!hasLastStillSelection}
            onSelect={() => runAction({ type: "capture-repeat-last" })}
          >
            <RotateCcwIcon />
            <CommandLabel
              title="重复上次截屏区域"
              hint={hasLastStillSelection ? "一键直抓" : "尚无上次选区"}
            />
            <CommandShortcut>
              <Kbd>{formatKey(hotkeys.repeatLast)}</Kbd>
            </CommandShortcut>
          </CommandItem>
          <CommandItem
            value="capture-delay-3 延时 延迟 3 秒截屏 倒计时 timer delay 3s"
            onSelect={() => runAction({ type: "capture-delayed", delaySeconds: 3 })}
          >
            <ClockIcon />
            <CommandLabel title="延时 3 秒截屏" hint="捕获悬停/右键菜单" />
          </CommandItem>
          <CommandItem
            value="capture-delay-5 延时 延迟 5 秒截屏 倒计时 timer delay 5s"
            onSelect={() => runAction({ type: "capture-delayed", delaySeconds: 5 })}
          >
            <ClockIcon />
            <CommandLabel title="延时 5 秒截屏" hint="预留操作窗口" />
          </CommandItem>
          <CommandItem
            value="capture-record-video 区域窗口录屏 screen recording mp4 video"
            onSelect={() => runAction({ type: "record", format: "mp4" })}
          >
            <VideoIcon />
            <CommandLabel title={IS_MAC ? "区域 / 窗口录屏" : "区域 / 全屏录屏"} />
            <CommandShortcut>
              <Kbd>{formatKey(hotkeys.record)}</Kbd>
            </CommandShortcut>
          </CommandItem>
          <CommandItem
            value="capture-record-gif 录制 GIF 动图 record gif animation"
            onSelect={() => runAction({ type: "record", format: "gif" })}
          >
            <FilmIcon />
            <CommandLabel title="录制 GIF 动图" />
          </CommandItem>
          <CommandItem
            value="capture-retake-last 同选区重录 重新录制 retake last recording"
            onSelect={() => runAction({ type: "record-retake-last" })}
          >
            <RotateCcwIcon />
            <CommandLabel title="同选区重录" hint="沿用上次区域" />
          </CommandItem>
          <CommandItem
            value="capture-fullscreen 全屏捕获 fullscreen"
            onSelect={() => runAction({ type: "capture", mode: "fullscreen" })}
          >
            <Maximize2Icon />
            <CommandLabel title="全屏捕获并复制" />
            <CommandShortcut>
              <Kbd>{formatKey(hotkeys.fullscreen)}</Kbd>
            </CommandShortcut>
          </CommandItem>
          <CommandItem
            value="capture-ocr 框选文字识别 ocr capture"
            onSelect={() => runAction({ type: "capture", mode: "ocr" })}
          >
            <ScanTextIcon />
            <CommandLabel title="框选屏幕识字" hint="OCR / 二维码" />
            <CommandShortcut>
              <Kbd>{formatKey(hotkeys.ocr)}</Kbd>
            </CommandShortcut>
          </CommandItem>
          <CommandItem
            value="capture-pin-clipboard 贴图剪贴板图片 置顶剪贴板 pin clipboard image"
            onSelect={() => runAction({ type: "pin-clipboard" })}
          >
            <ClipboardPasteIcon />
            <CommandLabel title="贴图剪贴板图像" hint="直接置顶到屏幕" />
            <CommandShortcut>
              <Kbd>{formatKey(hotkeys.pinClipboard)}</Kbd>
            </CommandShortcut>
          </CommandItem>
          <CommandItem
            value="capture-import-clipboard 从剪贴板导入图片 import clipboard image studio"
            onSelect={() => runAction({ type: "import-clipboard" })}
          >
            <ImagePlusIcon />
            <CommandLabel title="从剪贴板导入图片" hint="导入历史库并编辑" />
          </CommandItem>
        </CommandGroup>

        <CommandSeparator />

        {isVideoContext ? (
          <>
            <CommandGroup heading="视频剪辑">
              <CommandItem
                value="video-play-pause 播放 暂停 play pause space"
                onSelect={() => runAction({ type: "video-toggle-play" })}
              >
                <PlayIcon />
                <CommandLabel title="播放 / 暂停" />
                <CommandShortcut>
                  <Kbd>Space</Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem
                value="video-trim-start 设为裁剪起点 trim in"
                onSelect={() => runAction({ type: "video-trim-start" })}
              >
                <SkipBackIcon />
                <CommandLabel title="设为裁剪起点" hint="当前播放头" />
                <CommandShortcut>
                  <Kbd>I</Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem
                value="video-trim-end 设为裁剪终点 trim out"
                onSelect={() => runAction({ type: "video-trim-end" })}
              >
                <SkipForwardIcon />
                <CommandLabel title="设为裁剪终点" hint="当前播放头" />
                <CommandShortcut>
                  <Kbd>O</Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem
                value="video-cut 中段删减 切除片段 cut segment"
                onSelect={() => runAction({ type: "video-toggle-cut" })}
              >
                <ScissorsIcon />
                <CommandLabel title={hasCutAnchor ? "完成中段删减标记" : "开始中段删减标记"} />
                <CommandShortcut>
                  <Kbd>C</Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem
                value="video-add-zoom 添加镜头缩放 局部放大 zoom"
                onSelect={() => runAction({ type: "video-add-effect", kind: "zoom" })}
              >
                <Maximize2Icon />
                <CommandLabel title="添加镜头缩放" hint="当前播放头" />
                <CommandShortcut>
                  <Kbd>Z</Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem
                value="video-add-redact 动态隐私遮罩 模糊 马赛克 redact blur"
                onSelect={() => runAction({ type: "video-add-effect", kind: "redact" })}
              >
                <EyeOffIcon className="text-warning" />
                <CommandLabel title="添加动态隐私遮罩" hint="模糊 / 马赛克" />
                <CommandShortcut>
                  <Kbd>R</Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem
                value="video-preset-raw 切换纯净原画 raw reset"
                onSelect={() => runAction({ type: "video-apply-preset", preset: "raw" })}
              >
                <RotateCcwIcon />
                <CommandLabel title="切换为纯净原画" hint="保留矢量光标" />
              </CommandItem>
              <CommandItem
                disabled={!hasVideoAudio}
                value="video-mute 静音 原声 toggle mute audio"
                onSelect={() => runAction({ type: "video-toggle-mute" })}
              >
                {isVideoMuted || !hasVideoAudio ? <VolumeXIcon /> : <Volume2Icon />}
                <CommandLabel
                  title={
                    !hasVideoAudio ? "静音导出" : isVideoMuted ? "恢复视频原声音轨" : "一键静音导出"
                  }
                  hint={!hasVideoAudio ? "无音频轨道" : isVideoMuted ? undefined : "移除音轨"}
                />
                <CommandShortcut>
                  <Kbd>M</Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem
                value="video-extract-studio 抽帧为截图 标注 extract frame studio"
                onSelect={() => runAction({ type: "video-extract-frame", action: "studio" })}
              >
                <CameraIcon />
                <CommandLabel title="抽帧为截图并编辑" />
              </CommandItem>
              <CommandItem
                value="video-extract-pin 抽帧 贴图 extract frame pin"
                onSelect={() => runAction({ type: "video-extract-frame", action: "pin" })}
              >
                <PinIcon />
                <CommandLabel title="抽帧钉为悬浮贴图" />
              </CommandItem>
              <CommandItem
                value="video-extract-copy 抽帧 复制图像 extract frame copy"
                onSelect={() => runAction({ type: "video-extract-frame", action: "copy" })}
              >
                <CopyIcon />
                <CommandLabel title="抽帧并复制图像" />
              </CommandItem>
              <CommandItem
                value="video-quicklook quicklook 原生预览 preview"
                onSelect={() => runAction({ type: "video-quick-look" })}
              >
                <EyeIcon />
                <CommandLabel
                  title={IS_MAC ? "QuickLook 预览" : PLATFORM_LABELS.quickPreview}
                  hint={IS_MAC ? "macOS" : undefined}
                />
              </CommandItem>
            </CommandGroup>

            <CommandSeparator />

            <CommandGroup heading="视频导出">
              <CommandItem
                value="video-export-original 导出 mp4 原画 保存 save"
                onSelect={() =>
                  runAction({ type: "video-export", preset: "mp4-original", mode: "save" })
                }
              >
                <DownloadIcon />
                <CommandLabel title="导出 MP4 原画" hint="保存至磁盘" />
                <CommandShortcut>
                  <Kbd>{formatKey("CommandOrControl+S")}</Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem
                value="video-export-pr 压缩 10mb pr compress github linear"
                onSelect={() =>
                  runAction({ type: "video-export", preset: "mp4-pr-10mb", mode: "copy" })
                }
              >
                <Minimize2Icon />
                <CommandLabel title="导出 PR 压缩版" hint="<10MB 并复制" />
              </CommandItem>
              <CommandItem
                disabled={videoGifDisabled}
                value="video-export-gif 导出 gif 动图 720px 10fps"
                onSelect={() =>
                  runAction({ type: "video-export", preset: "gif-compact", mode: "copy" })
                }
              >
                <FilmIcon />
                <CommandLabel title="导出 GIF 动图" hint="≤720px · 10fps" />
                {videoGifDisabled ? (
                  <Badge variant="warning" className="ml-auto shrink-0 font-mono text-[10px]">
                    超 30s
                  </Badge>
                ) : null}
              </CommandItem>
              <CommandItem
                value="video-export-copy 导出并复制文件 copy file clipboard"
                onSelect={() => runAction({ type: "video-export", mode: "copy" })}
              >
                <CopyIcon />
                <CommandLabel title="导出并复制文件" />
                <CommandShortcut>
                  <Kbd>{formatKey("CommandOrControl+C")}</Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem
                value="video-copy-path 复制视频路径 copy local path"
                onSelect={() => runAction({ type: "video-copy-path" })}
              >
                <Link2Icon />
                <CommandLabel title="复制本地文件路径" />
              </CommandItem>
              <CommandItem
                value="video-reveal-finder 在 Finder 中显示 reveal in finder explorer local file"
                onSelect={() => runAction({ type: "video-reveal-in-finder" })}
              >
                <FolderOpenIcon />
                <CommandLabel title={PLATFORM_LABELS.revealInFileManager} />
              </CommandItem>
            </CommandGroup>
          </>
        ) : (
          <>
            <CommandGroup heading="隐私与 OCR">
              <CommandItem
                disabled={!hasActiveItem}
                value="auto-redact 自动脱敏扫描 privacy api key token"
                onSelect={() => runAction({ type: "auto-redact" })}
              >
                <ShieldAlertIcon className="text-warning" />
                <CommandLabel title="自动脱敏扫描" hint="密钥 / Token / 邮箱" />
                <CommandShortcut>
                  <Kbd>{formatKey("CommandOrControl+Shift+X")}</Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem
                disabled={!hasActiveItem || !hasRedactions}
                value="burn-in 彻底烧录脱敏像素 irreversible redact"
                onSelect={() => runAction({ type: "burn-in" })}
              >
                <FlameIcon className="text-destructive" />
                <CommandLabel title="烧录脱敏像素" hint="原始像素不可恢复" />
                {hasRedactions ? (
                  <Badge variant="warning" className="ml-auto shrink-0 text-[11px]">
                    待烧录
                  </Badge>
                ) : null}
              </CommandItem>
              <CommandItem
                disabled={!hasActiveItem}
                value="ocr-smart 智能文字识别 smart ocr text"
                onSelect={() => runAction({ type: "ocr", mode: "smart" })}
              >
                <ScanTextIcon />
                <CommandLabel title="智能 OCR 识字并复制" />
              </CommandItem>
              <CommandItem
                disabled={!hasActiveItem}
                value="ocr-code 代码块识别 code block ocr"
                onSelect={() => runAction({ type: "ocr", mode: "code" })}
              >
                <Code2Icon />
                <CommandLabel title="代码块 OCR 识字" hint="保留缩进与符号" />
              </CommandItem>
              <CommandItem
                disabled={!hasActiveItem}
                value="ocr-table-markdown 复制识别表格 markdown table ocr 表格"
                onSelect={() => runAction({ type: "ocr-table", format: "markdown" })}
              >
                <Table2Icon />
                <CommandLabel title="复制识别表格 (Markdown)" hint="自动识别结构化表格" />
              </CommandItem>
              <CommandItem
                disabled={!hasActiveItem}
                value="ocr-table-tsv 复制识别表格 tsv excel spreadsheet table ocr 表格"
                onSelect={() => runAction({ type: "ocr-table", format: "tsv" })}
              >
                <Table2Icon />
                <CommandLabel title="复制识别表格 (TSV)" hint="可直接粘贴至电子表格" />
              </CommandItem>
            </CommandGroup>

            <CommandSeparator />

            <CommandGroup heading="展示包装">
              <CommandItem
                disabled={!hasActiveItem}
                value="frame-pr-compact 包装 PR Compact dark neutral"
                onSelect={() => runAction({ type: "frame", preset: "pr-compact" })}
              >
                <FrameIcon />
                <CommandLabel title="PR Compact" hint="紧凑暗色衬底" />
                {currentFramePreset === "pr-compact" ? <ActivePresetTag /> : null}
              </CommandItem>
              <CommandItem
                disabled={!hasActiveItem}
                value="frame-presentation-16-9 演示 16:9 presentation backdrop"
                onSelect={() => runAction({ type: "frame", preset: "presentation-16-9" })}
              >
                <LayersIcon />
                <CommandLabel title="Presentation 16:9" hint="演示画幅" />
                {currentFramePreset === "presentation-16-9" ? <ActivePresetTag /> : null}
              </CommandItem>
              <CommandItem
                disabled={!hasActiveItem}
                value="frame-light-card 浅色卡片 light card"
                onSelect={() => runAction({ type: "frame", preset: "light-card" })}
              >
                <SquareIcon />
                <CommandLabel title="Light Card" hint="浅色文档卡片" />
                {currentFramePreset === "light-card" ? <ActivePresetTag /> : null}
              </CommandItem>
              <CommandItem
                disabled={!hasActiveItem}
                value="frame-none 移除包装 remove frame raw"
                onSelect={() => runAction({ type: "frame", preset: "none" })}
              >
                <EyeOffIcon />
                <CommandLabel title="移除外框包装" hint="原始画幅" />
                {currentFramePreset === "none" ? <ActivePresetTag /> : null}
              </CommandItem>
            </CommandGroup>

            <CommandSeparator />

            <CommandGroup heading="导出与分享">
              <CommandItem
                disabled={!hasActiveItem}
                value="export-copy 复制图片 copy image clipboard"
                onSelect={() => runAction({ type: "copy" })}
              >
                <CopyIcon />
                <CommandLabel title="复制合成图像" />
                <CommandShortcut>
                  <Kbd>{formatKey("CommandOrControl+C")}</Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem
                disabled={!hasActiveItem}
                value="export-copy-ai 复制给 AI copy for ai 1568 agent token"
                onSelect={() => runAction({ type: "copy-ai" })}
              >
                <BotIcon />
                <CommandLabel title="复制给 AI" hint="≤1568px 视觉优化" />
                <CommandShortcut>
                  <Kbd>{formatKey("CommandOrControl+Shift+C")}</Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem
                disabled={!hasActiveItem}
                value="export-copy-markdown 复制路径 markdown path agent"
                onSelect={() => runAction({ type: "copy-markdown" })}
              >
                <FileCode2Icon />
                <CommandLabel title="复制路径 / Markdown 引用" />
                <CommandShortcut>
                  <Kbd>{formatKey("CommandOrControl+Alt+C")}</Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem
                disabled={!hasActiveItem}
                value="export-pin 贴图置顶 pin to screen float"
                onSelect={() => runAction({ type: "pin" })}
              >
                <PinIcon />
                <CommandLabel title="钉为悬浮贴图" />
                <CommandShortcut>
                  <Kbd>{formatKey("CommandOrControl+P")}</Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem
                disabled={!hasActiveItem}
                value="export-save 保存 png jpeg jpg 导出 save export file"
                onSelect={() => runAction({ type: "save" })}
              >
                <DownloadIcon />
                <CommandLabel title="保存图像至磁盘" hint="PNG / JPEG" />
                <CommandShortcut>
                  <Kbd>{formatKey("CommandOrControl+S")}</Kbd>
                </CommandShortcut>
              </CommandItem>
            </CommandGroup>
          </>
        )}

        <CommandSeparator />

        <CommandGroup heading="工作区与存储">
          {windowMode === "review" ? (
            <>
              <CommandItem
                value="window-expand-standard 展开标准 Studio 主窗 expand standard window"
                onSelect={() => runAction({ type: "window-expand-standard" })}
              >
                <Maximize2Icon />
                <CommandLabel title="展开标准 Studio 主窗" />
              </CommandItem>
              <CommandItem
                value="window-dismiss-review 收起检视浮窗 隐藏浮窗 dismiss review window"
                onSelect={() => runAction({ type: "window-dismiss-review" })}
              >
                <XIcon />
                <CommandLabel title="收起检视浮窗" />
                <CommandShortcut>
                  <Kbd>Esc</Kbd>
                </CommandShortcut>
              </CommandItem>
            </>
          ) : null}
          <CommandItem
            value="storage-prune 清理过期录屏 释放磁盘空间 prune recordings quota"
            onSelect={() => runAction({ type: "prune-recordings" })}
          >
            <HardDriveIcon />
            <CommandLabel title="清理过期录屏" hint="释放磁盘空间" />
          </CommandItem>
          <CommandItem
            value="workspace-toggle-pins 隐藏显示全部贴图 toggle all pins"
            onSelect={() => runAction({ type: "toggle-pins" })}
          >
            <PinIcon />
            <CommandLabel title="切换全部贴图显隐" />
            <CommandShortcut>
              <Kbd>{formatKey(hotkeys.togglePins)}</Kbd>
            </CommandShortcut>
          </CommandItem>
          <CommandItem
            value="workspace-reopen-pin 恢复上次关闭的贴图 重新打开贴图 reopen last closed pin"
            onSelect={() => runAction({ type: "reopen-last-pin" })}
          >
            <RotateCcwIcon />
            <CommandLabel title="恢复上次关闭的贴图" hint="最近 10 个" />
            <CommandShortcut>
              <Kbd>{formatKey("CommandOrControl+Shift+T")}</Kbd>
            </CommandShortcut>
          </CommandItem>
          <CommandItem
            value="workspace-settings 打开偏好设置 preferences settings 通用 外观 权限"
            onSelect={() => runAction({ type: "open-settings", tab: "general" })}
          >
            <SettingsIcon />
            <CommandLabel title="打开偏好设置" hint="外观、权限与启动" />
            <CommandShortcut>
              <Kbd>{formatKey("CommandOrControl+,")}</Kbd>
            </CommandShortcut>
          </CommandItem>
          <CommandItem
            value="workspace-settings-shortcuts 管理全局快捷键 hotkeys keybindings 冲突"
            onSelect={() => runAction({ type: "open-settings", tab: "shortcuts" })}
          >
            <KeyboardIcon />
            <CommandLabel title="管理全局快捷键" hint="自定义录制与冲突检测" />
          </CommandItem>
          <CommandItem
            value="workspace-settings-recording 录屏与音频测试 recording audio mic effects"
            onSelect={() => runAction({ type: "open-settings", tab: "recording" })}
          >
            <VideoIcon />
            <CommandLabel title="录屏与音频测试" hint="帧率、麦克风电平与特效" />
          </CommandItem>
          {IS_MAC ? (
            <CommandItem
              value="workspace-permission 权限引导 录屏权限 permission guide onboarding macos screen recording"
              onSelect={() => runAction({ type: "open-permission-guide" })}
            >
              <ShieldCheckIcon />
              <CommandLabel title="屏幕录制权限引导" hint="macOS" />
            </CommandItem>
          ) : null}
          <CommandItem
            value="workspace-toggle-theme 切换深浅外观 switch theme dark light"
            onSelect={() => runAction({ type: "toggle-theme" })}
          >
            {resolvedTheme === "dark" ? <SunIcon /> : <MoonIcon />}
            <CommandLabel title={resolvedTheme === "dark" ? "切换为浅色外观" : "切换为纯黑外观"} />
          </CommandItem>
        </CommandGroup>
      </CommandList>

      <CommandFooter>
        <span>{isVideoContext ? "视频剪辑" : hasActiveItem ? "图片编辑" : "全局命令"}</span>
        <div className="flex items-center gap-3">
          <span className="flex items-center gap-1">
            <Kbd className="h-4 border border-border/80 bg-popover px-1 text-[10px]">↑↓</Kbd>
            移动
          </span>
          <span className="flex items-center gap-1">
            <Kbd className="h-4 border border-border/80 bg-popover px-1 text-[10px]">↵</Kbd>
            执行
          </span>
          <span className="flex items-center gap-1">
            <Kbd className="h-4 border border-border/80 bg-popover px-1 text-[10px]">Esc</Kbd>
            关闭
          </span>
        </div>
      </CommandFooter>
    </CommandDialog>
  );
}
