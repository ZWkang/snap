import { execFile } from "node:child_process";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildPostExportHookEnv,
  expandPostExportHookArgs,
  type AppPreferences,
  type PostExportHookContext,
} from "@snap/core";
import type { PostExportHookTestResult } from "../../shared/ipc";

const DEFAULT_MAX_CONCURRENT_HOOKS = 2;
const MAX_QUEUED_HOOKS = 64;
const MAX_BUFFER_BYTES = 1024 * 1024;
const MAX_STDERR_CHARS = 500;

// Valid 1x1 transparent PNG used for Settings "test run" verification.
const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

export type PostExportHookPreferences = Pick<
  AppPreferences,
  | "postExportHookEnabled"
  | "postExportHookCommand"
  | "postExportHookArgs"
  | "postExportHookTimeoutMs"
>;

export interface PostExportHookRunnerOptions {
  readonly getPreferences: () => PostExportHookPreferences;
  readonly maxConcurrent?: number;
  readonly tmpDir?: string;
  readonly log?: (level: "info" | "warn" | "error", message: string) => void;
}

interface ExecResult {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly stderr: string;
  readonly error?: string;
}

function truncateText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}…`;
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile();
  } catch {
    return false;
  }
}

function runCommandNoShell(
  command: string,
  args: readonly string[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): Promise<ExecResult> {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    execFile(
      command,
      [...args],
      {
        shell: false,
        timeout: timeoutMs,
        maxBuffer: MAX_BUFFER_BYTES,
        windowsHide: true,
        env,
        encoding: "utf8",
      },
      (error, _stdout, stderr) => {
        const durationMs = Math.max(0, Date.now() - startedAt);
        const stderrText = truncateText(typeof stderr === "string" ? stderr : "", MAX_STDERR_CHARS);
        if (!error) {
          resolve({
            ok: true,
            exitCode: 0,
            durationMs,
            stderr: stderrText,
          });
          return;
        }

        const err = error as NodeJS.ErrnoException & {
          killed?: boolean;
          signal?: NodeJS.Signals | null;
          code?: string | number;
        };
        const numericCode = typeof err.code === "number" ? err.code : null;
        let message: string;
        if (err.killed && err.signal) {
          message = `Hook 执行超时（超过 ${Math.round(timeoutMs / 1000)}s，信号 ${err.signal}）`;
        } else if (err.code === "ENOENT") {
          message = `找不到可执行文件：${command}`;
        } else if (err.code === "EACCES") {
          message = `没有执行权限：${command}`;
        } else if (numericCode !== null) {
          message = `Hook 返回非零退出码 ${numericCode}`;
        } else {
          message = err.message || "Hook 执行失败";
        }

        resolve({
          ok: false,
          exitCode: numericCode,
          durationMs,
          stderr: stderrText,
          error: message,
        });
      },
    );
  });
}

export class PostExportHookRunner {
  private readonly getPreferences: () => PostExportHookPreferences;
  private readonly maxConcurrent: number;
  private readonly tmpDir: string;
  private readonly log: (level: "info" | "warn" | "error", message: string) => void;
  private activeCount = 0;
  private readonly queue: Array<() => Promise<void>> = [];
  private idleResolvers: Array<() => void> = [];

  constructor(options: PostExportHookRunnerOptions) {
    this.getPreferences = options.getPreferences;
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT_HOOKS);
    this.tmpDir = options.tmpDir ?? tmpdir();
    this.log = options.log ?? (() => undefined);
  }

  fire(context: PostExportHookContext): void {
    const prefs = this.getPreferences();
    const command = prefs.postExportHookCommand.trim();
    if (!prefs.postExportHookEnabled || command.length === 0) {
      return;
    }

    if (this.queue.length >= MAX_QUEUED_HOOKS) {
      this.log(
        "warn",
        `post-export-hook queue full (${MAX_QUEUED_HOOKS}); dropping hook for ${context.itemId}`,
      );
      return;
    }

    const args = [...prefs.postExportHookArgs];
    const timeoutMs = prefs.postExportHookTimeoutMs;
    this.queue.push(async () => {
      if (!(await isRegularFile(context.filePath))) {
        this.log(
          "warn",
          `post-export-hook skipped: file does not exist or is not regular (${context.filePath})`,
        );
        return;
      }

      const resolvedArgs = expandPostExportHookArgs(args, context);
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ...buildPostExportHookEnv(context),
      };

      const result = await runCommandNoShell(command, resolvedArgs, timeoutMs, env);
      if (!result.ok) {
        const stderrNote = result.stderr ? ` stderr=${JSON.stringify(result.stderr)}` : "";
        this.log(
          "warn",
          `post-export-hook failed (${command}, ${result.durationMs}ms): ${result.error ?? "unknown"}${stderrNote}`,
        );
      } else {
        this.log("info", `post-export-hook succeeded (${command}, ${result.durationMs}ms)`);
      }
    });

    this.pumpQueue();
  }

  async testRun(samplePath?: string): Promise<PostExportHookTestResult> {
    const prefs = this.getPreferences();
    const command = prefs.postExportHookCommand.trim();
    if (command.length === 0) {
      return { ok: false, error: "请先配置 Hook 可执行文件路径" };
    }

    let tempDir: string | null = null;
    let targetPath = samplePath?.trim() ?? "";

    try {
      if (targetPath) {
        if (!(await isRegularFile(targetPath))) {
          return { ok: false, error: `测试文件不存在或不是普通文件：${targetPath}` };
        }
      } else {
        tempDir = await mkdtemp(join(this.tmpDir, "snap-hook-test-"));
        targetPath = join(tempDir, "snap-hook-test.png");
        await writeFile(targetPath, Buffer.from(SAMPLE_PNG_BASE64, "base64"));
      }

      const context: PostExportHookContext = {
        filePath: targetPath,
        itemId: "snap-hook-test",
        mediaKind: "image",
        format: "png",
        appName: "snap",
      };
      const resolvedArgs = expandPostExportHookArgs(prefs.postExportHookArgs, context);
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ...buildPostExportHookEnv(context),
      };

      const result = await runCommandNoShell(
        command,
        resolvedArgs,
        prefs.postExportHookTimeoutMs,
        env,
      );
      return {
        ok: result.ok,
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        ...(result.stderr ? { stderr: result.stderr } : {}),
        ...(result.error ? { error: result.error } : {}),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, error: message };
    } finally {
      if (tempDir) {
        await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  waitForIdle(): Promise<void> {
    if (this.activeCount === 0 && this.queue.length === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.idleResolvers.push(resolve);
    });
  }

  private pumpQueue(): void {
    while (this.activeCount < this.maxConcurrent && this.queue.length > 0) {
      const task = this.queue.shift();
      if (!task) break;
      this.activeCount += 1;
      void task()
        .catch((error) => {
          this.log("error", `post-export-hook unexpected error: ${String(error)}`);
        })
        .finally(() => {
          this.activeCount -= 1;
          this.pumpQueue();
          if (this.activeCount === 0 && this.queue.length === 0) {
            const resolvers = this.idleResolvers;
            this.idleResolvers = [];
            for (const resolve of resolvers) {
              resolve();
            }
          }
        });
    }
  }
}
