import {
  isVideoAsset,
  type FramePresetId,
  type MediaKind,
  type RecordingDefaultEffectsPreset,
  type VideoExportPreset,
} from "@snap/core";
import {
  Badge,
  CommandDialog,
  CommandEmpty,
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
  ShieldAlertIcon,
  ShieldCheckIcon,
  SkipBackIcon,
  SkipForwardIcon,
  SquareIcon,
  SunIcon,
  VideoIcon,
  Volume2Icon,
  VolumeXIcon,
  XIcon,
} from "lucide-react";
import type { StudioWindowMode } from "../../../shared/ipc";

export type StudioCommandAction =
  | { readonly type: "capture"; readonly mode: "area" | "fullscreen" | "ocr" }
  | { readonly type: "record"; readonly format: "mp4" | "gif" }
  | { readonly type: "record-retake-last" }
  | { readonly type: "auto-redact" }
  | { readonly type: "burn-in" }
  | { readonly type: "ocr"; readonly mode: "smart" | "code" }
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
  | { readonly type: "open-permission-guide" }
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
  readonly onExecute: (action: StudioCommandAction) => void;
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
  onExecute,
}: CommandPaletteProps) {
  const isVideoContext = Boolean(hasActiveItem && isVideoAsset(activeMediaKind));

  function runAction(action: StudioCommandAction) {
    onOpenChange(false);
    onExecute(action);
  }

  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title="命令面板"
      description="搜索截屏、录屏、裁剪、脱敏、OCR 与导出命令"
      className="border bg-popover shadow-[var(--shadow-overlay)]"
    >
      <CommandInput
        placeholder={
          isVideoContext
            ? "搜索命令：录屏、裁剪、静音、抽帧、PR 压缩、GIF…"
            : "搜索命令：截屏、录屏、脱敏、OCR、包装、复制给 AI…"
        }
      />
      <CommandList className="max-h-96">
        <CommandEmpty className="py-8 text-xs text-muted-foreground">未找到匹配的命令</CommandEmpty>

        <CommandGroup heading="捕获 (Capture)">
          <CommandItem
            value="capture-area 区域冻屏捕获 area screenshot"
            onSelect={() => runAction({ type: "capture", mode: "area" })}
          >
            <CrosshairIcon className="size-4 shrink-0" />
            <span className="min-w-0 flex-1 truncate">区域冻屏捕获</span>
            <CommandShortcut className="shrink-0">
              <Kbd>⌃⇧A</Kbd>
            </CommandShortcut>
          </CommandItem>
          <CommandItem
            value="capture-record-video 区域窗口录屏 screen recording mp4 video"
            onSelect={() => runAction({ type: "record", format: "mp4" })}
          >
            <VideoIcon className="size-4 shrink-0" />
            <span className="min-w-0 flex-1 truncate">区域/窗口录屏</span>
            <CommandShortcut className="shrink-0">
              <Kbd>⌃⇧V</Kbd>
            </CommandShortcut>
          </CommandItem>
          <CommandItem
            value="capture-record-gif 录制 GIF 动图 record gif animation"
            onSelect={() => runAction({ type: "record", format: "gif" })}
          >
            <FilmIcon className="size-4 shrink-0" />
            <span className="min-w-0 flex-1 truncate">录制 GIF 动图</span>
          </CommandItem>
          <CommandItem
            value="capture-retake-last 同选区重录 重新录制 retake last recording"
            onSelect={() => runAction({ type: "record-retake-last" })}
          >
            <RotateCcwIcon className="size-4 shrink-0" />
            <span className="min-w-0 flex-1 truncate">同选区重录（沿用上次窗口/区域）</span>
          </CommandItem>
          <CommandItem
            value="capture-fullscreen 全屏捕获 fullscreen"
            onSelect={() => runAction({ type: "capture", mode: "fullscreen" })}
          >
            <Maximize2Icon className="size-4 shrink-0" />
            <span className="min-w-0 flex-1 truncate">全屏捕获并复制</span>
            <CommandShortcut className="shrink-0">
              <Kbd>⌃⇧F</Kbd>
            </CommandShortcut>
          </CommandItem>
          <CommandItem
            value="capture-ocr 框选文字识别 ocr capture"
            onSelect={() => runAction({ type: "capture", mode: "ocr" })}
          >
            <ScanTextIcon className="size-4 shrink-0" />
            <span className="min-w-0 flex-1 truncate">框选屏幕提取文字 (OCR)</span>
            <CommandShortcut className="shrink-0">
              <Kbd>⌃⇧O</Kbd>
            </CommandShortcut>
          </CommandItem>
        </CommandGroup>

        <CommandSeparator />

        {isVideoContext ? (
          <>
            <CommandGroup heading="视频轻剪辑 (Video Edit)">
              <CommandItem
                value="video-play-pause 播放 暂停 play pause space"
                onSelect={() => runAction({ type: "video-toggle-play" })}
              >
                <PlayIcon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">播放 / 暂停</span>
                <CommandShortcut className="shrink-0">
                  <Kbd>Space</Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem
                value="video-trim-start 设为裁剪起点 trim in"
                onSelect={() => runAction({ type: "video-trim-start" })}
              >
                <SkipBackIcon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">将当前播放头设为裁剪起点</span>
                <CommandShortcut className="shrink-0">
                  <Kbd>I</Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem
                value="video-trim-end 设为裁剪终点 trim out"
                onSelect={() => runAction({ type: "video-trim-end" })}
              >
                <SkipForwardIcon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">将当前播放头设为裁剪终点</span>
                <CommandShortcut className="shrink-0">
                  <Kbd>O</Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem
                value="video-cut 中段删减 切除片段 cut segment"
                onSelect={() => runAction({ type: "video-toggle-cut" })}
              >
                <ScissorsIcon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">
                  {hasCutAnchor ? "完成标记中段删减区间" : "开始标记中段删减区间"}
                </span>
                <CommandShortcut className="shrink-0">
                  <Kbd>C</Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem
                value="video-add-zoom 添加镜头缩放 局部放大 zoom"
                onSelect={() => runAction({ type: "video-add-effect", kind: "zoom" })}
              >
                <Maximize2Icon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">在播放头添加镜头缩放段</span>
                <CommandShortcut className="shrink-0">
                  <Kbd>Z</Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem
                value="video-add-redact 动态隐私遮罩 模糊 马赛克 redact blur"
                onSelect={() => runAction({ type: "video-add-effect", kind: "redact" })}
              >
                <EyeOffIcon className="size-4 shrink-0 text-warning" />
                <span className="min-w-0 flex-1 truncate">添加动态隐私遮罩（模糊/马赛克）</span>
                <CommandShortcut className="shrink-0">
                  <Kbd>R</Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem
                value="video-preset-raw 切换纯净原画 raw reset"
                onSelect={() => runAction({ type: "video-apply-preset", preset: "raw" })}
              >
                <RotateCcwIcon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">一键切换为纯净原画（保留矢量光标）</span>
              </CommandItem>
              <CommandItem
                disabled={!hasVideoAudio}
                value="video-mute 静音 原声 toggle mute audio"
                onSelect={() => runAction({ type: "video-toggle-mute" })}
              >
                {isVideoMuted || !hasVideoAudio ? (
                  <VolumeXIcon className="size-4 shrink-0" />
                ) : (
                  <Volume2Icon className="size-4 shrink-0" />
                )}
                <span className="min-w-0 flex-1 truncate">
                  {!hasVideoAudio
                    ? "静音导出（无音频轨道）"
                    : isVideoMuted
                      ? "恢复视频原声音轨"
                      : "一键静音（导出移除音轨）"}
                </span>
                <CommandShortcut className="shrink-0">
                  <Kbd>M</Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem
                value="video-extract-studio 抽帧为截图 标注 extract frame studio"
                onSelect={() => runAction({ type: "video-extract-frame", action: "studio" })}
              >
                <CameraIcon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">抽帧为截图并在 Studio 打开标注</span>
              </CommandItem>
              <CommandItem
                value="video-extract-pin 抽帧 贴图 extract frame pin"
                onSelect={() => runAction({ type: "video-extract-frame", action: "pin" })}
              >
                <PinIcon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">抽取当前帧钉为悬浮贴图</span>
              </CommandItem>
              <CommandItem
                value="video-extract-copy 抽帧 复制图像 extract frame copy"
                onSelect={() => runAction({ type: "video-extract-frame", action: "copy" })}
              >
                <CopyIcon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">抽取当前帧图像至剪贴板</span>
              </CommandItem>
              <CommandItem
                value="video-quicklook quicklook 原生预览 preview"
                onSelect={() => runAction({ type: "video-quick-look" })}
              >
                <EyeIcon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">使用 macOS QuickLook 预览</span>
              </CommandItem>
            </CommandGroup>

            <CommandSeparator />

            <CommandGroup heading="视频导出与交付 (Video Export)">
              <CommandItem
                value="video-export-original 导出 mp4 原画 保存 save"
                onSelect={() =>
                  runAction({ type: "video-export", preset: "mp4-original", mode: "save" })
                }
              >
                <DownloadIcon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">导出 MP4 原画并保存</span>
                <CommandShortcut className="shrink-0">
                  <Kbd>⌘S</Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem
                value="video-export-pr 压缩 10mb pr compress github linear"
                onSelect={() =>
                  runAction({ type: "video-export", preset: "mp4-pr-10mb", mode: "copy" })
                }
              >
                <Minimize2Icon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">导出 PR 压缩 (&lt;10MB) 并复制文件</span>
              </CommandItem>
              <CommandItem
                disabled={videoGifDisabled}
                value="video-export-gif 导出 gif 动图 720px 10fps"
                onSelect={() =>
                  runAction({ type: "video-export", preset: "gif-compact", mode: "copy" })
                }
              >
                <FilmIcon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">
                  导出 GIF (≤720px · 10fps) 并复制文件
                </span>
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
                <CopyIcon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">导出并复制文件至剪贴板</span>
                <CommandShortcut className="shrink-0">
                  <Kbd>⌘C</Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem
                value="video-copy-path 复制视频路径 copy local path"
                onSelect={() => runAction({ type: "video-copy-path" })}
              >
                <Link2Icon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">复制视频本地路径</span>
              </CommandItem>
              <CommandItem
                value="video-reveal-finder 在 Finder 中显示 reveal in finder local file"
                onSelect={() => runAction({ type: "video-reveal-in-finder" })}
              >
                <FolderOpenIcon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">在 Finder 中显示</span>
              </CommandItem>
            </CommandGroup>
          </>
        ) : (
          <>
            <CommandGroup heading="隐私与 OCR (Privacy & OCR)">
              <CommandItem
                disabled={!hasActiveItem}
                value="auto-redact 自动脱敏扫描 privacy api key token"
                onSelect={() => runAction({ type: "auto-redact" })}
              >
                <ShieldAlertIcon className="size-4 shrink-0 text-warning" />
                <span className="min-w-0 flex-1 truncate">自动脱敏扫描（密钥 / Token / 邮箱）</span>
                <CommandShortcut className="shrink-0">
                  <Kbd>⌘⇧X</Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem
                disabled={!hasActiveItem || !hasRedactions}
                value="burn-in 彻底烧录脱敏像素 irreversible redact"
                onSelect={() => runAction({ type: "burn-in" })}
              >
                <FlameIcon className="size-4 shrink-0 text-destructive" />
                <span className="min-w-0 flex-1 truncate">彻底烧录脱敏像素（不可逆）</span>
                {hasRedactions ? (
                  <Badge variant="warning" className="ml-auto shrink-0 font-mono text-[10px]">
                    待烧录
                  </Badge>
                ) : null}
              </CommandItem>
              <CommandItem
                disabled={!hasActiveItem}
                value="ocr-smart 智能文字识别 smart ocr text"
                onSelect={() => runAction({ type: "ocr", mode: "smart" })}
              >
                <ScanTextIcon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">智能 OCR 提取文字并复制</span>
              </CommandItem>
              <CommandItem
                disabled={!hasActiveItem}
                value="ocr-code 代码块识别 code block ocr"
                onSelect={() => runAction({ type: "ocr", mode: "code" })}
              >
                <Code2Icon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">代码块 OCR 提取（保留缩进与符号）</span>
              </CommandItem>
            </CommandGroup>

            <CommandSeparator />

            <CommandGroup heading="展示包装 (Frame & Polish)">
              <CommandItem
                disabled={!hasActiveItem}
                value="frame-pr-compact 包装 PR Compact dark neutral"
                onSelect={() => runAction({ type: "frame", preset: "pr-compact" })}
              >
                <FrameIcon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">PR Compact（紧凑暗色衬底）</span>
                {currentFramePreset === "pr-compact" ? (
                  <Badge variant="secondary" className="ml-auto shrink-0 font-mono text-[10px]">
                    当前
                  </Badge>
                ) : null}
              </CommandItem>
              <CommandItem
                disabled={!hasActiveItem}
                value="frame-presentation-16-9 演示 16:9 presentation backdrop"
                onSelect={() => runAction({ type: "frame", preset: "presentation-16-9" })}
              >
                <LayersIcon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">Presentation 16:9（演示画幅）</span>
                {currentFramePreset === "presentation-16-9" ? (
                  <Badge variant="secondary" className="ml-auto shrink-0 font-mono text-[10px]">
                    当前
                  </Badge>
                ) : null}
              </CommandItem>
              <CommandItem
                disabled={!hasActiveItem}
                value="frame-light-card 浅色卡片 light card"
                onSelect={() => runAction({ type: "frame", preset: "light-card" })}
              >
                <SquareIcon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">Light Card（浅色文档卡片）</span>
                {currentFramePreset === "light-card" ? (
                  <Badge variant="secondary" className="ml-auto shrink-0 font-mono text-[10px]">
                    当前
                  </Badge>
                ) : null}
              </CommandItem>
              <CommandItem
                disabled={!hasActiveItem}
                value="frame-none 移除包装 remove frame raw"
                onSelect={() => runAction({ type: "frame", preset: "none" })}
              >
                <EyeOffIcon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">移除外框包装（原始画幅）</span>
                {currentFramePreset === "none" ? (
                  <Badge variant="secondary" className="ml-auto shrink-0 font-mono text-[10px]">
                    当前
                  </Badge>
                ) : null}
              </CommandItem>
            </CommandGroup>

            <CommandSeparator />

            <CommandGroup heading="导出与 Agent 交接 (Export & Agent Handoff)">
              <CommandItem
                disabled={!hasActiveItem}
                value="export-copy 复制图片 copy image clipboard"
                onSelect={() => runAction({ type: "copy" })}
              >
                <CopyIcon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">复制合成图像至剪贴板</span>
                <CommandShortcut className="shrink-0">
                  <Kbd>⌘C</Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem
                disabled={!hasActiveItem}
                value="export-copy-ai 复制给 AI copy for ai 1568 agent token"
                onSelect={() => runAction({ type: "copy-ai" })}
              >
                <BotIcon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">复制给 AI（≤1568px 视觉优化）</span>
                <CommandShortcut className="shrink-0">
                  <Kbd>⌘⇧C</Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem
                disabled={!hasActiveItem}
                value="export-copy-markdown 复制路径 markdown path agent"
                onSelect={() => runAction({ type: "copy-markdown" })}
              >
                <FileCode2Icon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">复制本地路径 / Markdown 引用</span>
                <CommandShortcut className="shrink-0">
                  <Kbd>⌘⌥C</Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem
                disabled={!hasActiveItem}
                value="export-pin 贴图置顶 pin to screen float"
                onSelect={() => runAction({ type: "pin" })}
              >
                <PinIcon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">钉为置顶悬浮贴图</span>
                <CommandShortcut className="shrink-0">
                  <Kbd>⌘P</Kbd>
                </CommandShortcut>
              </CommandItem>
              <CommandItem
                disabled={!hasActiveItem}
                value="export-save 保存 png save export file"
                onSelect={() => runAction({ type: "save" })}
              >
                <DownloadIcon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">保存 PNG 至磁盘</span>
                <CommandShortcut className="shrink-0">
                  <Kbd>⌘S</Kbd>
                </CommandShortcut>
              </CommandItem>
            </CommandGroup>
          </>
        )}

        <CommandSeparator />

        <CommandGroup heading="工作区与存储 (Workspace & Storage)">
          {windowMode === "review" ? (
            <>
              <CommandItem
                value="window-expand-standard 展开标准 Studio 主窗 expand standard window"
                onSelect={() => runAction({ type: "window-expand-standard" })}
              >
                <Maximize2Icon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">展开标准 Studio 主窗</span>
              </CommandItem>
              <CommandItem
                value="window-dismiss-review 收起检视浮窗 隐藏浮窗 dismiss review window"
                onSelect={() => runAction({ type: "window-dismiss-review" })}
              >
                <XIcon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">收起检视浮窗</span>
                <CommandShortcut className="shrink-0">
                  <Kbd>Esc</Kbd>
                </CommandShortcut>
              </CommandItem>
            </>
          ) : null}
          <CommandItem
            value="storage-prune 清理过期录屏 释放磁盘空间 prune recordings quota"
            onSelect={() => runAction({ type: "prune-recordings" })}
          >
            <HardDriveIcon className="size-4 shrink-0" />
            <span className="min-w-0 flex-1 truncate">清理过期录屏释放磁盘空间</span>
          </CommandItem>
          <CommandItem
            value="workspace-toggle-pins 隐藏显示全部贴图 toggle all pins"
            onSelect={() => runAction({ type: "toggle-pins" })}
          >
            <PinIcon className="size-4 shrink-0" />
            <span className="min-w-0 flex-1 truncate">切换全部悬浮贴图显隐</span>
            <CommandShortcut className="shrink-0">
              <Kbd>⌃⇧H</Kbd>
            </CommandShortcut>
          </CommandItem>
          <CommandItem
            value="workspace-permission 权限引导 录屏权限 permission guide onboarding macos screen recording"
            onSelect={() => runAction({ type: "open-permission-guide" })}
          >
            <ShieldCheckIcon className="size-4 shrink-0" />
            <span className="min-w-0 flex-1 truncate">macOS 屏幕录制权限引导</span>
          </CommandItem>
          <CommandItem
            value="workspace-toggle-theme 切换深浅外观 switch theme dark light"
            onSelect={() => runAction({ type: "toggle-theme" })}
          >
            {resolvedTheme === "dark" ? (
              <SunIcon className="size-4 shrink-0" />
            ) : (
              <MoonIcon className="size-4 shrink-0" />
            )}
            <span className="min-w-0 flex-1 truncate">
              {resolvedTheme === "dark" ? "切换为浅色外观 (Light)" : "切换为纯黑外观 (Dark #000)"}
            </span>
          </CommandItem>
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  );
}
