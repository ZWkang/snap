import type { FramePresetId } from "@snap/core";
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
  Code2Icon,
  CopyIcon,
  CrosshairIcon,
  DownloadIcon,
  EyeOffIcon,
  FileCode2Icon,
  FlameIcon,
  FrameIcon,
  LayersIcon,
  Maximize2Icon,
  MoonIcon,
  PinIcon,
  ScanTextIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  SquareIcon,
  SunIcon,
} from "lucide-react";

export type StudioCommandAction =
  | { readonly type: "capture"; readonly mode: "area" | "fullscreen" | "ocr" }
  | { readonly type: "auto-redact" }
  | { readonly type: "burn-in" }
  | { readonly type: "ocr"; readonly mode: "smart" | "code" }
  | { readonly type: "frame"; readonly preset: FramePresetId }
  | { readonly type: "copy" }
  | { readonly type: "copy-ai" }
  | { readonly type: "copy-markdown" }
  | { readonly type: "pin" }
  | { readonly type: "save" }
  | { readonly type: "toggle-pins" }
  | { readonly type: "open-permission-guide" }
  | { readonly type: "toggle-theme" };

export interface CommandPaletteProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly hasActiveItem: boolean;
  readonly hasRedactions?: boolean;
  readonly currentFramePreset?: FramePresetId;
  readonly resolvedTheme?: "light" | "dark";
  readonly onExecute: (action: StudioCommandAction) => void;
}

export function CommandPalette({
  open,
  onOpenChange,
  hasActiveItem,
  hasRedactions = false,
  currentFramePreset = "none",
  resolvedTheme = "dark",
  onExecute,
}: CommandPaletteProps) {
  function runAction(action: StudioCommandAction) {
    onOpenChange(false);
    onExecute(action);
  }

  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title="命令面板"
      description="搜索捕获、脱敏、OCR、包装与导出命令"
      className="border bg-popover shadow-[var(--shadow-overlay)]"
    >
      <CommandInput placeholder="搜索命令：捕获、脱敏、OCR、包装、复制给 AI..." />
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

        <CommandSeparator />

        <CommandGroup heading="工作区 (Workspace)">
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
