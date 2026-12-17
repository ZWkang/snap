#!/usr/bin/env bun
import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import {
  isSafeControlItemId,
  type ControlCaptureMode,
  type ControlItemSummary,
  type ControlProtocolCommand,
  type ControlProtocolResponse,
  type ControlStatusPayload,
  type MediaKind,
} from "../../core/src/index";
import { resolveControlSocketPath } from "./socket-path";

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;

const VALID_CAPTURE_MODES = new Set<ControlCaptureMode>([
  "area",
  "fullscreen",
  "window",
  "scroll",
  "repeat-last",
]);
const VALID_CAPTURE_ACTIONS = new Set(["default", "ocr", "scroll"]);
const VALID_OCR_MODES = new Set(["smart", "code"]);
const VALID_LIST_KINDS = new Set<MediaKind | "all">(["image", "video", "gif", "all"]);

export const CLI_HELP_TEXT = `snap — Local control CLI for snap Desktop

Usage:
  snap [options] <command> [args]

Global options:
  --json                 Output raw JSON response
  --socket <path>        Override control socket / named pipe path
  -h, --help             Show this help message

Commands:
  status                 Show snap Desktop status and socket info
  capture [options]      Start a capture session
                         --mode area|fullscreen|window|scroll|repeat-last
                         --action default|ocr|scroll
  ocr [<itemId>]         Run OCR interactively or on an existing capture
                         --mode smart|code
  list [options]         List recent captures in the local library
                         --query <text>  --limit <n>  --kind image|video|gif|all
  get <itemId>           Show metadata and OCR text for a capture
  open <itemId>          Open a capture in snap Studio
  pin <itemId>           Pin a capture as an always-on-top floating window
`;

export type ParsedCliArgs =
  | { readonly ok: true; readonly kind: "help" }
  | {
      readonly ok: true;
      readonly kind: "command";
      readonly json: boolean;
      readonly socketPath?: string;
      readonly command: ControlProtocolCommand;
    }
  | {
      readonly ok: false;
      readonly json: boolean;
      readonly error: string;
    };

function consumeFlagValue(
  argv: readonly string[],
  index: number,
  flagName: string,
): { readonly value: string; readonly nextIndex: number } | { readonly error: string } {
  const token = argv[index] ?? "";
  const eqIndex = token.indexOf("=");
  if (eqIndex !== -1) {
    const value = token.slice(eqIndex + 1);
    if (!value) {
      return { error: `参数 ${flagName} 不能为空` };
    }
    return { value, nextIndex: index };
  }
  const next = argv[index + 1];
  if (next === undefined) {
    return { error: `参数 ${flagName} 缺少取值` };
  }
  return { value: next, nextIndex: index + 1 };
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let json = false;
  let socketPath: string | undefined;
  let showHelp = false;
  const remaining: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--json") {
      json = true;
      continue;
    }
    if (token === "-h" || token === "--help") {
      showHelp = true;
      continue;
    }
    if (token === "--socket" || token.startsWith("--socket=")) {
      const consumed = consumeFlagValue(argv, i, "--socket");
      if ("error" in consumed) {
        return { ok: false, json, error: consumed.error };
      }
      socketPath = consumed.value;
      i = consumed.nextIndex;
      continue;
    }
    remaining.push(token);
  }

  if (showHelp || remaining.length === 0) {
    return { ok: true, kind: "help" };
  }

  const subcommand = remaining[0]!;
  const args = remaining.slice(1);

  switch (subcommand) {
    case "help":
      return { ok: true, kind: "help" };

    case "status": {
      if (args.length > 0) {
        return { ok: false, json, error: `status 不接受额外参数：${args[0]}` };
      }
      return {
        ok: true,
        kind: "command",
        json,
        ...(socketPath ? { socketPath } : {}),
        command: { action: "status" },
      };
    }

    case "capture": {
      let mode: ControlCaptureMode | undefined;
      let initialAction: "default" | "ocr" | "scroll" | undefined;
      for (let i = 0; i < args.length; i += 1) {
        const token = args[i]!;
        if (token === "--mode" || token.startsWith("--mode=")) {
          const consumed = consumeFlagValue(args, i, "--mode");
          if ("error" in consumed) return { ok: false, json, error: consumed.error };
          if (!VALID_CAPTURE_MODES.has(consumed.value as ControlCaptureMode)) {
            return { ok: false, json, error: `不支持的捕获模式：${consumed.value}` };
          }
          mode = consumed.value as ControlCaptureMode;
          i = consumed.nextIndex;
        } else if (token === "--action" || token.startsWith("--action=")) {
          const consumed = consumeFlagValue(args, i, "--action");
          if ("error" in consumed) return { ok: false, json, error: consumed.error };
          if (!VALID_CAPTURE_ACTIONS.has(consumed.value)) {
            return { ok: false, json, error: `不支持的捕获动作：${consumed.value}` };
          }
          initialAction = consumed.value as "default" | "ocr" | "scroll";
          i = consumed.nextIndex;
        } else {
          return { ok: false, json, error: `capture 不支持的参数：${token}` };
        }
      }
      return {
        ok: true,
        kind: "command",
        json,
        ...(socketPath ? { socketPath } : {}),
        command: {
          action: "capture",
          ...(mode ? { mode } : {}),
          ...(initialAction ? { initialAction } : {}),
        },
      };
    }

    case "ocr": {
      let itemId: string | undefined;
      let mode: "smart" | "code" | undefined;
      for (let i = 0; i < args.length; i += 1) {
        const token = args[i]!;
        if (token === "--mode" || token.startsWith("--mode=")) {
          const consumed = consumeFlagValue(args, i, "--mode");
          if ("error" in consumed) return { ok: false, json, error: consumed.error };
          if (!VALID_OCR_MODES.has(consumed.value)) {
            return { ok: false, json, error: `不支持的 OCR 模式：${consumed.value}` };
          }
          mode = consumed.value as "smart" | "code";
          i = consumed.nextIndex;
        } else if (token.startsWith("-")) {
          return { ok: false, json, error: `ocr 不支持的参数：${token}` };
        } else if (itemId === undefined) {
          if (!isSafeControlItemId(token)) {
            return { ok: false, json, error: `无效的素材 ID：${token}` };
          }
          itemId = token;
        } else {
          return { ok: false, json, error: `ocr 不接受多余的位置参数：${token}` };
        }
      }
      return {
        ok: true,
        kind: "command",
        json,
        ...(socketPath ? { socketPath } : {}),
        command: {
          action: "ocr",
          ...(itemId ? { itemId } : {}),
          ...(mode ? { mode } : {}),
        },
      };
    }

    case "list": {
      let query: string | undefined;
      let limit: number | undefined;
      let kind: MediaKind | "all" | undefined;
      for (let i = 0; i < args.length; i += 1) {
        const token = args[i]!;
        if (token === "--query" || token.startsWith("--query=")) {
          const consumed = consumeFlagValue(args, i, "--query");
          if ("error" in consumed) return { ok: false, json, error: consumed.error };
          query = consumed.value;
          i = consumed.nextIndex;
        } else if (token === "--limit" || token.startsWith("--limit=")) {
          const consumed = consumeFlagValue(args, i, "--limit");
          if ("error" in consumed) return { ok: false, json, error: consumed.error };
          const parsedNum = Number(consumed.value);
          if (!Number.isInteger(parsedNum) || parsedNum <= 0) {
            return { ok: false, json, error: `--limit 必须是正整数：${consumed.value}` };
          }
          limit = parsedNum;
          i = consumed.nextIndex;
        } else if (token === "--kind" || token.startsWith("--kind=")) {
          const consumed = consumeFlagValue(args, i, "--kind");
          if ("error" in consumed) return { ok: false, json, error: consumed.error };
          if (!VALID_LIST_KINDS.has(consumed.value as MediaKind | "all")) {
            return { ok: false, json, error: `不支持的素材类型：${consumed.value}` };
          }
          kind = consumed.value as MediaKind | "all";
          i = consumed.nextIndex;
        } else {
          return { ok: false, json, error: `list 不支持的参数：${token}` };
        }
      }
      return {
        ok: true,
        kind: "command",
        json,
        ...(socketPath ? { socketPath } : {}),
        command: {
          action: "list",
          ...(query !== undefined ? { query } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(kind ? { kind } : {}),
        },
      };
    }

    case "get":
    case "open":
    case "pin": {
      if (args.length !== 1) {
        return { ok: false, json, error: `用法：snap ${subcommand} <itemId>` };
      }
      const itemId = args[0]!;
      if (!isSafeControlItemId(itemId)) {
        return { ok: false, json, error: `无效的素材 ID：${itemId}` };
      }
      return {
        ok: true,
        kind: "command",
        json,
        ...(socketPath ? { socketPath } : {}),
        command: { action: subcommand, itemId },
      };
    }

    default:
      return {
        ok: false,
        json,
        error: `未知命令：${subcommand}（运行 \`snap --help\` 查看可用子命令）`,
      };
  }
}

export function sendControlRequest(
  socketPath: string,
  command: ControlProtocolCommand,
  timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
): Promise<ControlProtocolResponse> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let buffer: Buffer = Buffer.alloc(0);

    const client = createConnection({ path: socketPath });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      client.destroy();
      reject(new Error(`控制通道请求超时（${Math.round(timeoutMs / 1000)}s）：${socketPath}`));
    }, timeoutMs);

    const finishResolve = (response: ControlProtocolResponse): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.destroy();
      resolve(response);
    };

    const finishReject = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.destroy();
      reject(error);
    };

    client.once("connect", () => {
      const payload = `${JSON.stringify({ id: randomUUID(), command })}\n`;
      client.end(payload);
    });

    client.on("data", (chunk: Buffer | string) => {
      const incoming = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      buffer = buffer.length === 0 ? incoming : Buffer.concat([buffer, incoming]);
      if (buffer.length > MAX_RESPONSE_BYTES) {
        finishReject(new Error("服务端响应超过 1 MB 上限"));
        return;
      }
      const newlineIdx = buffer.indexOf(0x0a);
      if (newlineIdx !== -1) {
        const line = buffer.subarray(0, newlineIdx).toString("utf8").trim();
        try {
          finishResolve(JSON.parse(line) as ControlProtocolResponse);
        } catch {
          finishReject(new Error("无法解析服务端返回的 JSON 响应"));
        }
      }
    });

    client.once("end", () => {
      if (settled) return;
      const line = buffer.toString("utf8").trim();
      if (!line) {
        finishReject(new Error("控制通道连接已关闭但未返回数据"));
        return;
      }
      try {
        finishResolve(JSON.parse(line) as ControlProtocolResponse);
      } catch {
        finishReject(new Error("无法解析服务端返回的 JSON 响应"));
      }
    });

    client.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ECONNREFUSED") {
        finishReject(
          new Error(
            `无法连接到 snap 本地控制通道（${socketPath}）。请确认 snap 桌面端已运行，且已在「设置 → 集成与自动化」中开启本地 CLI 控制通道。`,
          ),
        );
        return;
      }
      finishReject(new Error(`连接 snap 控制通道失败：${error.message}`));
    });
  });
}

function formatHumanOutput(command: ControlProtocolCommand, data: unknown): string {
  switch (command.action) {
    case "status": {
      const status = data as ControlStatusPayload;
      return [
        `${status.appName} v${status.version} (${status.platform}, pid ${status.pid})`,
        `Socket:  ${status.socketPath}`,
        `Library: ${status.libraryDir} (${status.itemCount} items)`,
        `CLI:     ${status.cliSocketEnabled ? "enabled" : "disabled"}`,
        `URL:     ${status.urlSchemeEnabled ? "enabled" : "disabled"}`,
      ].join("\n");
    }
    case "list": {
      const items = ((data as { items?: readonly ControlItemSummary[] })?.items ??
        (Array.isArray(data)
          ? (data as readonly ControlItemSummary[])
          : [])) as readonly ControlItemSummary[];
      if (items.length === 0) {
        return "没有匹配的素材。";
      }
      return items
        .map((item) => {
          const title = item.appName || item.windowTitle || item.mediaKind;
          return `${item.id}\t${item.mediaKind}\t${item.width}x${item.height}\t${item.createdAt}\t${title}`;
        })
        .join("\n");
    }
    case "get": {
      const item = data as ControlItemSummary;
      const lines = [
        `ID:      ${item.id}`,
        `Kind:    ${item.mediaKind} (${item.width}x${item.height} @${item.scaleFactor}x)`,
        `Created: ${item.createdAt}`,
      ];
      if (item.appName) lines.push(`App:     ${item.appName}`);
      if (item.windowTitle) lines.push(`Window:  ${item.windowTitle}`);
      if (item.filePath) lines.push(`File:    ${item.filePath}`);
      if (item.savedPath) lines.push(`Saved:   ${item.savedPath}`);
      if (item.tags.length > 0) lines.push(`Tags:    ${item.tags.join(", ")}`);
      if (item.ocrText) lines.push(`OCR:\n${item.ocrText}`);
      return lines.join("\n");
    }
    case "ocr": {
      const payload = data as { text?: string; itemId?: string };
      if (typeof payload?.text === "string") {
        return payload.text;
      }
      return payload?.itemId ? `OCR 已完成：${payload.itemId}` : "已触发 OCR";
    }
    case "capture":
      return `已启动捕获（${command.mode ?? "area"}）`;
    case "open":
      return `已在 Studio 打开素材：${command.itemId}`;
    case "pin":
      return `已贴图置顶：${command.itemId}`;
  }
}

export interface RunCliIO {
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

export async function runCli(argv: readonly string[], io: RunCliIO = {}): Promise<number> {
  const writeOut = io.stdout ?? ((text: string) => process.stdout.write(text));
  const writeErr = io.stderr ?? ((text: string) => process.stderr.write(text));

  const parsed = parseCliArgs(argv);
  if (!parsed.ok) {
    if (parsed.json) {
      writeErr(`${JSON.stringify({ ok: false, error: parsed.error }, null, 2)}\n`);
    } else {
      writeErr(`Error: ${parsed.error}\n`);
    }
    return 1;
  }

  if (parsed.kind === "help") {
    writeOut(CLI_HELP_TEXT);
    return 0;
  }

  const socketPath = parsed.socketPath ?? resolveControlSocketPath({ env: io.env });
  try {
    const response = await sendControlRequest(socketPath, parsed.command, io.timeoutMs);
    if (!response.ok) {
      const message = response.error ?? "命令执行失败";
      if (parsed.json) {
        writeErr(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
      } else {
        writeErr(`Error: ${message}\n`);
      }
      return 1;
    }

    if (parsed.json) {
      writeOut(`${JSON.stringify(response.data ?? null, null, 2)}\n`);
    } else {
      writeOut(`${formatHumanOutput(parsed.command, response.data)}\n`);
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (parsed.json) {
      writeErr(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
    } else {
      writeErr(`Error: ${message}\n`);
    }
    return 1;
  }
}

if (import.meta.main) {
  const exitCode = await runCli(process.argv.slice(2));
  process.exit(exitCode);
}
