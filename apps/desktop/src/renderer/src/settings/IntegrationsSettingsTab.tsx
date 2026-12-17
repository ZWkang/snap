import type { AppPreferences, AppPreferencesPatch } from "@snap/core";
import {
  Badge,
  Button,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  Input,
  Spinner,
  Switch,
  Textarea,
  cn,
  toast,
} from "@snap/design";
import {
  AlertTriangleIcon,
  CheckIcon,
  CopyIcon,
  PlayIcon,
  ShieldCheckIcon,
  TerminalIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PostExportHookTestResult, SettingsStateSnapshot } from "../../../shared/ipc";
import { SettingsRow, SettingsSection } from "./SettingsPrimitives";

export interface IntegrationsSettingsTabProps {
  readonly preferences: AppPreferences;
  readonly settingsSnap: SettingsStateSnapshot | null;
  readonly onUpdatePreferences: (
    patch: AppPreferencesPatch,
    feedback?: string,
  ) => Promise<SettingsStateSnapshot | null>;
}

const HOOK_PLACEHOLDER_TOKENS = [
  { token: "{path}", hint: "导出文件路径" },
  { token: "{id}", hint: "素材 ID" },
  { token: "{kind}", hint: "媒体类型" },
  { token: "{format}", hint: "导出格式" },
  { token: "{app}", hint: "来源应用" },
] as const;

const URL_SCHEME_ACTIONS = [
  {
    action: "capture",
    example: "snap://capture?mode=area",
    description: "启动区域 / 全屏 / 窗口 / 长截图捕获（1.5s 冷却）",
  },
  {
    action: "ocr",
    example: "snap://ocr?mode=smart",
    description: "触发离线文字识别或对指定素材执行 OCR（1.5s 冷却）",
  },
  {
    action: "open",
    example: "snap://open?id=<itemId>",
    description: "在 Studio 中定位并打开历史素材",
  },
  {
    action: "pin",
    example: "snap://pin?id=<itemId>",
    description: "将指定素材以悬浮贴图置顶显示",
  },
  {
    action: "settings",
    example: "snap://settings?tab=integrations",
    description: "直接跳转到对应设置分组",
  },
] as const;

const CLI_EXAMPLES = [
  { label: "查看运行状态与通道", command: "bun run snap status" },
  { label: "导出最近素材列表 (JSON)", command: "bun run snap list --json" },
] as const;

function parseArgsLines(text: string): readonly string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(0, 32);
}

function areStringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

interface DesktopCopyButtonProps {
  readonly text: string;
  readonly label?: string;
  readonly copiedLabel?: string;
  readonly variant?: "outline" | "ghost";
  readonly size?: "xs" | "sm" | "default";
  readonly className?: string;
}

function DesktopCopyButton({
  text,
  label = "复制",
  copiedLabel = "已复制",
  variant = "outline",
  size = "xs",
  className,
}: DesktopCopyButtonProps) {
  const [copied, setCopied] = useState(false);
  const resetTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current);
      }
    };
  }, []);

  const handleCopy = useCallback(async () => {
    try {
      if (window.desktop?.clipboard?.writeText) {
        try {
          await window.desktop.clipboard.writeText(text);
        } catch (desktopErr) {
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
          } else {
            throw desktopErr;
          }
        }
      } else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        throw new Error("剪贴板不可用");
      }

      setCopied(true);
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current);
      }
      resetTimerRef.current = window.setTimeout(() => {
        resetTimerRef.current = null;
        setCopied(false);
      }, 1600);
    } catch {
      setCopied(false);
      toast.error("复制失败，请手动选中复制");
    }
  }, [text]);

  return (
    <Button
      type="button"
      variant={variant}
      size={size}
      onClick={() => void handleCopy()}
      className={className}
      aria-live="polite"
    >
      <span className="relative inline-flex size-3.5 items-center justify-center">
        {copied ? (
          <CheckIcon className="size-3.5 text-positive" />
        ) : (
          <CopyIcon className="size-3.5" />
        )}
      </span>
      <span>{copied ? copiedLabel : label}</span>
    </Button>
  );
}

export function IntegrationsSettingsTab({
  preferences,
  settingsSnap,
  onUpdatePreferences,
}: IntegrationsSettingsTabProps) {
  const persistedArgsText = preferences.postExportHookArgs.join("\n");
  const persistedTimeoutSec = String(Math.round(preferences.postExportHookTimeoutMs / 1000));

  const commandInputRef = useRef<HTMLInputElement | null>(null);
  const argsTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const timeoutInputRef = useRef<HTMLInputElement | null>(null);

  const [commandDraft, setCommandDraft] = useState(preferences.postExportHookCommand);
  const [argsDraft, setArgsDraft] = useState(persistedArgsText);
  const [timeoutSecDraft, setTimeoutSecDraft] = useState(persistedTimeoutSec);
  const [testingHook, setTestingHook] = useState(false);
  const [testResult, setTestResult] = useState<PostExportHookTestResult | null>(null);

  useEffect(() => {
    if (commandInputRef.current && document.activeElement === commandInputRef.current) return;
    setCommandDraft(preferences.postExportHookCommand);
  }, [preferences.postExportHookCommand]);

  useEffect(() => {
    if (argsTextareaRef.current && document.activeElement === argsTextareaRef.current) return;
    setArgsDraft(persistedArgsText);
  }, [persistedArgsText]);

  useEffect(() => {
    if (timeoutInputRef.current && document.activeElement === timeoutInputRef.current) return;
    setTimeoutSecDraft(persistedTimeoutSec);
  }, [persistedTimeoutSec]);

  const socketPath =
    settingsSnap?.paths.controlSocketPath ?? "~/Library/Application Support/snap/control.sock";
  const libraryDir = settingsSnap?.paths.libraryDir ?? "~/Library/Application Support/snap/library";
  const urlSchemeRegistered = settingsSnap?.permissions.urlSchemeRegistered;

  const mcpConfigJson = useMemo(
    () =>
      JSON.stringify(
        {
          mcpServers: {
            snap: {
              command: "bun",
              args: ["run", "mcp"],
              env: {
                SNAP_LIBRARY_DIR: libraryDir,
              },
            },
          },
        },
        null,
        2,
      ),
    [libraryDir],
  );

  const commitHookDrafts = useCallback(
    async (feedback?: string): Promise<boolean> => {
      const trimmedCommand = commandDraft.trim();
      const parsedArgs = parseArgsLines(argsDraft);
      const rawSec = Number(timeoutSecDraft);
      const clampedSec = Number.isFinite(rawSec)
        ? Math.max(1, Math.min(60, Math.round(rawSec)))
        : Math.round(preferences.postExportHookTimeoutMs / 1000);
      const nextTimeoutMs = clampedSec * 1000;

      setTimeoutSecDraft(String(clampedSec));

      const patch: AppPreferencesPatch = {
        ...(trimmedCommand !== preferences.postExportHookCommand
          ? { postExportHookCommand: trimmedCommand }
          : {}),
        ...(!areStringArraysEqual(parsedArgs, preferences.postExportHookArgs)
          ? { postExportHookArgs: parsedArgs }
          : {}),
        ...(nextTimeoutMs !== preferences.postExportHookTimeoutMs
          ? { postExportHookTimeoutMs: nextTimeoutMs }
          : {}),
      };

      if (Object.keys(patch).length > 0) {
        await onUpdatePreferences(patch, feedback);
        return true;
      }
      return false;
    },
    [
      argsDraft,
      commandDraft,
      onUpdatePreferences,
      preferences.postExportHookArgs,
      preferences.postExportHookCommand,
      preferences.postExportHookTimeoutMs,
      timeoutSecDraft,
    ],
  );

  const handleAppendToken = useCallback(
    (token: string) => {
      const trimmed = argsDraft.trimEnd();
      const nextText = trimmed.length > 0 ? `${trimmed}\n${token}` : token;
      setArgsDraft(nextText);
      const nextArgs = parseArgsLines(nextText);
      if (!areStringArraysEqual(nextArgs, preferences.postExportHookArgs)) {
        void onUpdatePreferences({ postExportHookArgs: nextArgs });
      }
    },
    [argsDraft, onUpdatePreferences, preferences.postExportHookArgs],
  );

  const handleTestHook = useCallback(async () => {
    if (testingHook) return;
    const trimmedCommand = commandDraft.trim();
    if (!trimmedCommand) {
      setTestResult({ ok: false, error: "请先填写可执行文件路径" });
      return;
    }
    setTestingHook(true);
    setTestResult(null);
    try {
      await commitHookDrafts();
      if (!window.desktop?.settings?.testPostExportHook) {
        setTestResult({ ok: false, error: "当前预览环境不支持本地进程测试" });
        return;
      }
      const res = await window.desktop.settings.testPostExportHook();
      setTestResult(res);
      if (res.ok) {
        toast.success(`Hook 测试通过（${res.durationMs ?? 0} ms）`);
      } else {
        toast.error(res.error ?? "Hook 测试失败");
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setTestResult({ ok: false, error: message });
      toast.error(message);
    } finally {
      setTestingHook(false);
    }
  }, [commandDraft, commitHookDrafts, testingHook]);

  const commandMissingWhileEnabled =
    preferences.postExportHookEnabled && commandDraft.trim().length === 0;

  return (
    <div className="flex flex-col gap-4">
      <SettingsSection
        title="本地 CLI 控制通道"
        action={
          <Badge variant={preferences.cliSocketEnabled ? "positive" : "secondary"}>
            {preferences.cliSocketEnabled ? "已启用" : "已停用"}
          </Badge>
        }
      >
        <SettingsRow
          label="开启本地 Socket / 命名管道控制服务"
          description="允许本机 snap CLI 查询状态、检索历史库、触发捕获与 OCR；通道文件权限限制为仅当前用户读写 (0600)"
          control={
            <Switch
              checked={preferences.cliSocketEnabled}
              aria-label="开启本地 CLI 控制通道"
              onCheckedChange={(checked) =>
                void onUpdatePreferences(
                  { cliSocketEnabled: checked },
                  checked ? "已开启本地 CLI 控制通道" : "已关闭本地 CLI 控制通道",
                )
              }
            />
          }
        />

        <SettingsRow
          label="通道路径"
          description="可通过环境变量 SNAP_CONTROL_SOCKET 覆盖默认路径"
          control={
            <div className="flex items-center gap-1.5">
              <span
                title={socketPath}
                className="inline-flex h-7 max-w-64 items-center gap-1.5 truncate rounded-md border bg-secondary px-2 font-mono text-[11px] text-foreground tabular-nums select-text"
              >
                <TerminalIcon className="size-3 shrink-0 text-muted-foreground" />
                <span className="truncate">{socketPath}</span>
              </span>
              <DesktopCopyButton
                size="xs"
                variant="outline"
                label="复制"
                copiedLabel="已复制"
                text={socketPath}
              />
            </div>
          }
        />

        <SettingsRow vertical label="CLI 常用命令" description="在项目终端或配置 PATH 后可直接执行">
          <div className="flex flex-col gap-1.5">
            {CLI_EXAMPLES.map((item) => (
              <div
                key={item.command}
                className="flex items-center justify-between gap-2 rounded-lg border bg-background px-2.5 py-1.5"
              >
                <div className="flex min-w-0 flex-1 items-baseline gap-2.5">
                  <code className="truncate font-mono text-[11.5px] text-foreground tabular-nums select-text">
                    {item.command}
                  </code>
                  <span className="shrink-0 text-[11px] text-muted-foreground">{item.label}</span>
                </div>
                <DesktopCopyButton
                  size="xs"
                  variant="ghost"
                  label="复制"
                  copiedLabel="已复制"
                  text={item.command}
                />
              </div>
            ))}
          </div>
        </SettingsRow>
      </SettingsSection>

      <SettingsSection
        title="snap:// URL Scheme 快捷唤起"
        action={
          <Badge
            variant={
              !preferences.urlSchemeEnabled
                ? "secondary"
                : urlSchemeRegistered === false
                  ? "warning"
                  : "positive"
            }
          >
            {!preferences.urlSchemeEnabled
              ? "已禁用"
              : urlSchemeRegistered === false
                ? "待打包注册"
                : "白名单保护中"}
          </Badge>
        }
      >
        <SettingsRow
          label="允许外部应用通过 snap:// 唤起"
          description="仅允许白名单内的安全动作；对截屏与 OCR 唤起强制施加 1.5 秒防抖冷却，拦截网页恶意连发"
          control={
            <Switch
              checked={preferences.urlSchemeEnabled}
              aria-label="允许 snap URL Scheme 唤起"
              onCheckedChange={(checked) =>
                void onUpdatePreferences(
                  { urlSchemeEnabled: checked },
                  checked ? "已允许 snap:// 快捷唤起" : "已禁用 snap:// 快捷唤起",
                )
              }
            />
          }
        />

        <SettingsRow
          vertical
          label="支持的安全动作白名单"
          description="不在白名单内的动词（如删除、写文件或未知参数）会被直接拒绝"
        >
          <div className="flex flex-col divide-y divide-border overflow-hidden rounded-lg border bg-background">
            {URL_SCHEME_ACTIONS.map((entry) => (
              <div
                key={entry.action}
                className="flex items-center justify-between gap-3 px-2.5 py-1.5"
              >
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <div className="flex items-center gap-2">
                    <Badge variant="outline" className="h-4.5 px-1.5 font-mono text-[10.5px]">
                      {entry.action}
                    </Badge>
                    <code className="truncate font-mono text-[11px] text-foreground select-text">
                      {entry.example}
                    </code>
                  </div>
                  <span className="text-[11px] text-muted-foreground">{entry.description}</span>
                </div>
                <DesktopCopyButton
                  size="xs"
                  variant="ghost"
                  label="复制"
                  copiedLabel="已复制"
                  text={entry.example}
                />
              </div>
            ))}
          </div>
        </SettingsRow>
      </SettingsSection>

      <SettingsSection
        title="导出后置 Hook（Post-Export Hook）"
        action={
          <Badge variant={preferences.postExportHookEnabled ? "signal" : "secondary"}>
            {preferences.postExportHookEnabled ? "已开启" : "默认关闭"}
          </Badge>
        }
      >
        <SettingsRow
          label="导出保存后自动执行本地程序"
          description="仅在导出文件落盘成功后异步触发（最多 2 个并发），失败不会影响正常导出；直接以 execFile 启动，绝不经过 Shell"
          control={
            <Switch
              checked={preferences.postExportHookEnabled}
              aria-label="开启导出后置 Hook"
              onCheckedChange={(checked) =>
                void onUpdatePreferences(
                  { postExportHookEnabled: checked },
                  checked ? "已开启导出后置 Hook" : "已关闭导出后置 Hook",
                )
              }
            />
          }
        />

        <SettingsRow
          vertical
          label="可执行文件与参数模板"
          description="直接填写程序绝对路径或 PATH 中的命令名，参数按行拆分独立传入，无需也不支持 Shell 管道与分号"
          tone={commandMissingWhileEnabled ? "warning" : "default"}
        >
          <div className="flex flex-col gap-3">
            <Field data-invalid={commandMissingWhileEnabled ? "true" : undefined}>
              <FieldLabel htmlFor="snap-hook-command" className="text-xs">
                可执行文件路径
              </FieldLabel>
              <Input
                ref={commandInputRef}
                id="snap-hook-command"
                value={commandDraft}
                aria-invalid={commandMissingWhileEnabled || undefined}
                placeholder="/opt/homebrew/bin/pngquant 或 /usr/local/bin/my-hook"
                onChange={(e) => setCommandDraft(e.target.value)}
                onBlur={() => void commitHookDrafts("Hook 配置已保存")}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    (e.target as HTMLInputElement).blur();
                  }
                }}
                className="h-8 font-mono text-xs"
              />
              {commandMissingWhileEnabled ? (
                <FieldError className="text-[11.5px]">
                  已开启后置 Hook，但尚未填写可执行文件路径
                </FieldError>
              ) : (
                <FieldDescription className="text-[11px]">
                  执行时自动注入环境变量
                  SNAP_EXPORT_PATH、SNAP_EXPORT_ITEM_ID、SNAP_EXPORT_KIND、SNAP_EXPORT_FORMAT、SNAP_EXPORT_APP
                </FieldDescription>
              )}
            </Field>

            <Field>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <FieldLabel htmlFor="snap-hook-args" className="text-xs">
                  参数列表（每行一个独立参数）
                </FieldLabel>
                <div className="flex flex-wrap items-center gap-1">
                  {HOOK_PLACEHOLDER_TOKENS.map((item) => (
                    <button
                      key={item.token}
                      type="button"
                      title={`插入 ${item.hint}`}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => handleAppendToken(item.token)}
                      className="inline-flex h-5 items-center rounded-sm border border-border bg-secondary px-1.5 font-mono text-[10.5px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 outline-none"
                    >
                      {item.token}
                    </button>
                  ))}
                </div>
              </div>
              <Textarea
                ref={argsTextareaRef}
                id="snap-hook-args"
                rows={3}
                value={argsDraft}
                placeholder={"--output\n{path}\n--tag={app}"}
                onChange={(e) => setArgsDraft(e.target.value)}
                onBlur={() => void commitHookDrafts("Hook 参数已保存")}
                className="min-h-20 font-mono text-xs md:text-xs leading-relaxed"
              />
              <FieldDescription className="text-[11px]">
                每行对应 argv 的一个元素，不经过 Shell 展开，路径含空格或特殊符号也安全无注入风险
              </FieldDescription>
            </Field>
          </div>
        </SettingsRow>

        <SettingsRow
          label="超时时长与测试运行"
          description="限制单次 Hook 最长运行时间（1–60 秒），测试运行会使用临时 1×1 PNG 并在结束后自动清理"
          control={
            <div className="flex items-center gap-2">
              <div className="flex items-center gap-1">
                <Input
                  ref={timeoutInputRef}
                  type="number"
                  min={1}
                  max={60}
                  step={1}
                  aria-label="Hook 超时秒数"
                  value={timeoutSecDraft}
                  onChange={(e) => setTimeoutSecDraft(e.target.value)}
                  onBlur={() => void commitHookDrafts()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      (e.target as HTMLInputElement).blur();
                    }
                  }}
                  className="h-7 w-16 text-right font-mono text-xs tabular-nums"
                />
                <span className="font-mono text-[11.5px] text-muted-foreground">s</span>
              </div>
              <Button
                size="xs"
                variant="outline"
                disabled={testingHook || commandDraft.trim().length === 0}
                onClick={() => void handleTestHook()}
              >
                {testingHook ? (
                  <Spinner className="size-3" />
                ) : (
                  <PlayIcon data-icon="inline-start" className="size-3" />
                )}
                <span>测试运行</span>
              </Button>
            </div>
          }
        />

        {testResult ? (
          <div className="flex flex-col gap-1.5 border-t border-border bg-muted/40 px-3.5 py-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={testResult.ok ? "positive" : "destructive"} className="gap-1">
                {testResult.ok ? (
                  <CheckIcon className="size-3" />
                ) : (
                  <AlertTriangleIcon className="size-3" />
                )}
                <span>{testResult.ok ? "测试通过" : "测试失败"}</span>
              </Badge>
              {testResult.exitCode !== undefined && testResult.exitCode !== null ? (
                <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                  exit {testResult.exitCode}
                </span>
              ) : null}
              {testResult.durationMs !== undefined ? (
                <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                  {testResult.durationMs} ms
                </span>
              ) : null}
              {testResult.error ? (
                <span className="text-[11.5px] text-destructive">{testResult.error}</span>
              ) : null}
            </div>
            {testResult.stderr ? (
              <pre
                className={cn(
                  "max-h-24 overflow-auto rounded-md border bg-background p-2 font-mono text-[11px] leading-snug text-muted-foreground select-text",
                  "[scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
                )}
              >
                {testResult.stderr}
              </pre>
            ) : null}
          </div>
        ) : null}
      </SettingsSection>

      <SettingsSection
        title="只读 MCP Server 配置"
        action={
          <Badge variant="secondary" className="gap-1">
            <ShieldCheckIcon className="size-3" />
            <span>本地只读 · 零云端上传</span>
          </Badge>
        }
      >
        <SettingsRow
          vertical
          label="AI Agent 接入配置（stdio JSON-RPC 2.0）"
          description="暴露 list_captures、get_capture、search_ocr、read_capture_image 四个只读工具与 snap://captures/* 资源；桌面端未运行时也可离线检索历史库"
        >
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-[11px] text-muted-foreground">
                入口：packages/cli/src/mcp.ts
              </span>
              <DesktopCopyButton
                size="xs"
                variant="outline"
                label="复制配置"
                copiedLabel="已复制"
                text={mcpConfigJson}
              />
            </div>
            <pre
              className={cn(
                "overflow-x-auto rounded-lg border bg-background p-3 font-mono text-[11.5px] leading-relaxed text-foreground tabular-nums select-text",
                "[scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
              )}
            >
              {mcpConfigJson}
            </pre>
          </div>
        </SettingsRow>
      </SettingsSection>
    </div>
  );
}
