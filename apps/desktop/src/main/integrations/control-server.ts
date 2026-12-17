import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import {
  isSafeControlItemId,
  type ControlCaptureMode,
  type ControlItemSummary,
  type ControlProtocolCommand,
  type ControlProtocolRequest,
  type ControlProtocolResponse,
  type ControlStatusPayload,
  type MediaKind,
} from "@snap/core";
import { isWindowsPipePath } from "./socket-path";

export const MAX_CONTROL_LINE_BYTES = 64 * 1024;
const STALE_PROBE_TIMEOUT_MS = 250;
const OVERFLOW_CLOSE_FALLBACK_MS = 1_000;
const NEWLINE_BYTE = 0x0a;
const MAX_REQUEST_ID_LENGTH = 128;
const MAX_QUERY_LENGTH = 256;
const MAX_LIST_LIMIT = 200;

const VALID_CAPTURE_MODES = new Set<ControlCaptureMode>([
  "area",
  "fullscreen",
  "window",
  "scroll",
  "repeat-last",
]);
const VALID_INITIAL_ACTIONS = new Set(["default", "ocr", "scroll"]);
const VALID_OCR_MODES = new Set(["smart", "code"]);
const VALID_LIST_KINDS = new Set<MediaKind | "all">(["image", "video", "gif", "all"]);

export interface ControlCaptureResult {
  readonly ok: boolean;
  readonly needsPermission?: boolean;
  readonly error?: string;
}

export interface ControlOcrResult {
  readonly ok: boolean;
  readonly itemId?: string;
  readonly text?: string;
  readonly lineCount?: number;
  readonly error?: string;
}

export interface ControlActionResult {
  readonly ok: boolean;
  readonly itemId?: string;
  readonly pinId?: string;
  readonly error?: string;
}

export interface ControlServerHandlers {
  getStatus(socketPath: string): Promise<ControlStatusPayload> | ControlStatusPayload;
  capture(options: {
    readonly mode?: ControlCaptureMode;
    readonly initialAction?: "default" | "ocr" | "scroll";
  }): Promise<ControlCaptureResult>;
  ocr(options: {
    readonly itemId?: string;
    readonly mode?: "smart" | "code";
  }): Promise<ControlOcrResult>;
  list(options: {
    readonly query?: string;
    readonly limit?: number;
    readonly kind?: MediaKind | "all";
  }): Promise<readonly ControlItemSummary[]> | readonly ControlItemSummary[];
  get(itemId: string): Promise<ControlItemSummary | null> | ControlItemSummary | null;
  open(itemId: string): Promise<ControlActionResult>;
  pin(itemId: string): Promise<ControlActionResult>;
}

export interface ControlServerOptions {
  readonly socketPath: string | (() => string);
  readonly handlers: ControlServerHandlers;
  readonly probeTimeoutMs?: number;
  readonly log?: (level: "info" | "warn" | "error", message: string) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getErrnoCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

export type ControlRequestValidationResult =
  | { readonly ok: true; readonly request: ControlProtocolRequest }
  | { readonly ok: false; readonly id?: string; readonly error: string };

export function validateControlProtocolRequest(raw: unknown): ControlRequestValidationResult {
  if (!isRecord(raw)) {
    return { ok: false, error: "请求体必须是 JSON 对象" };
  }

  let id: string | undefined;
  if (raw.id !== undefined) {
    if (
      typeof raw.id !== "string" ||
      raw.id.length === 0 ||
      raw.id.length > MAX_REQUEST_ID_LENGTH
    ) {
      return { ok: false, error: "请求 id 无效" };
    }
    id = raw.id;
  }

  const cmd = raw.command;
  if (!isRecord(cmd) || typeof cmd.action !== "string") {
    return { ...(id ? { id } : {}), ok: false, error: "缺少有效的 command.action" };
  }

  let validatedCommand: ControlProtocolCommand;
  switch (cmd.action) {
    case "status": {
      validatedCommand = { action: "status" };
      break;
    }
    case "capture": {
      let mode: ControlCaptureMode | undefined;
      if (cmd.mode !== undefined) {
        if (
          typeof cmd.mode !== "string" ||
          !VALID_CAPTURE_MODES.has(cmd.mode as ControlCaptureMode)
        ) {
          return {
            ...(id ? { id } : {}),
            ok: false,
            error: `不支持的捕获模式：${String(cmd.mode)}`,
          };
        }
        mode = cmd.mode as ControlCaptureMode;
      }
      let initialAction: "default" | "ocr" | "scroll" | undefined;
      if (cmd.initialAction !== undefined) {
        if (
          typeof cmd.initialAction !== "string" ||
          !VALID_INITIAL_ACTIONS.has(cmd.initialAction)
        ) {
          return {
            ...(id ? { id } : {}),
            ok: false,
            error: `不支持的捕获动作：${String(cmd.initialAction)}`,
          };
        }
        initialAction = cmd.initialAction as "default" | "ocr" | "scroll";
      }
      validatedCommand = {
        action: "capture",
        ...(mode ? { mode } : {}),
        ...(initialAction ? { initialAction } : {}),
      };
      break;
    }
    case "ocr": {
      let itemId: string | undefined;
      if (cmd.itemId !== undefined) {
        if (!isSafeControlItemId(cmd.itemId)) {
          return { ...(id ? { id } : {}), ok: false, error: "无效的素材 ID" };
        }
        itemId = cmd.itemId;
      }
      let mode: "smart" | "code" | undefined;
      if (cmd.mode !== undefined) {
        if (typeof cmd.mode !== "string" || !VALID_OCR_MODES.has(cmd.mode)) {
          return {
            ...(id ? { id } : {}),
            ok: false,
            error: `不支持的 OCR 模式：${String(cmd.mode)}`,
          };
        }
        mode = cmd.mode as "smart" | "code";
      }
      validatedCommand = {
        action: "ocr",
        ...(itemId ? { itemId } : {}),
        ...(mode ? { mode } : {}),
      };
      break;
    }
    case "list": {
      let query: string | undefined;
      if (cmd.query !== undefined) {
        if (typeof cmd.query !== "string" || cmd.query.length > MAX_QUERY_LENGTH) {
          return { ...(id ? { id } : {}), ok: false, error: "查询关键字无效或过长" };
        }
        query = cmd.query;
      }
      let limit: number | undefined;
      if (cmd.limit !== undefined) {
        if (typeof cmd.limit !== "number" || !Number.isFinite(cmd.limit) || cmd.limit <= 0) {
          return { ...(id ? { id } : {}), ok: false, error: "limit 必须是正整数" };
        }
        limit = Math.min(MAX_LIST_LIMIT, Math.max(1, Math.floor(cmd.limit)));
      }
      let kind: MediaKind | "all" | undefined;
      if (cmd.kind !== undefined) {
        if (typeof cmd.kind !== "string" || !VALID_LIST_KINDS.has(cmd.kind as MediaKind | "all")) {
          return {
            ...(id ? { id } : {}),
            ok: false,
            error: `不支持的素材类型：${String(cmd.kind)}`,
          };
        }
        kind = cmd.kind as MediaKind | "all";
      }
      validatedCommand = {
        action: "list",
        ...(query !== undefined ? { query } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(kind ? { kind } : {}),
      };
      break;
    }
    case "get":
    case "open":
    case "pin": {
      if (!isSafeControlItemId(cmd.itemId)) {
        return { ...(id ? { id } : {}), ok: false, error: "缺少或无效的素材 ID" };
      }
      validatedCommand = { action: cmd.action, itemId: cmd.itemId };
      break;
    }
    default:
      return { ...(id ? { id } : {}), ok: false, error: `不支持的命令：${cmd.action}` };
  }

  return {
    ok: true,
    request: {
      ...(id ? { id } : {}),
      command: validatedCommand,
    },
  };
}

function isWindowsNamedPipe(socketPath: string): boolean {
  return process.platform === "win32" && isWindowsPipePath(socketPath);
}

type SocketProbeOutcome = "alive" | "stale" | "error";

function probeUnixSocket(socketPath: string, timeoutMs: number): Promise<SocketProbeOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome: SocketProbeOutcome, conn: Socket): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      conn.removeAllListeners();
      conn.on("error", () => undefined);
      conn.destroy();
      resolve(outcome);
    };

    const conn = createConnection({ path: socketPath });
    const timer = setTimeout(() => {
      finish("error", conn);
    }, timeoutMs);

    conn.once("connect", () => {
      finish("alive", conn);
    });
    conn.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED" || error.code === "ENOENT") {
        finish("stale", conn);
        return;
      }
      finish("error", conn);
    });
  });
}

function writeJsonLine(socket: Socket, response: ControlProtocolResponse): void {
  if (socket.destroyed || !socket.writable) return;
  try {
    socket.write(`${JSON.stringify(response)}\n`);
  } catch {
    // Client closed before write completed
  }
}

export class ControlServer {
  private readonly getSocketPathFn: () => string;
  private readonly handlers: ControlServerHandlers;
  private readonly probeTimeoutMs: number;
  private readonly log: (level: "info" | "warn" | "error", message: string) => void;
  private server: Server | null = null;
  private activeSocketPath: string | null = null;
  private ownedSocket = false;
  private readonly clients = new Set<Socket>();
  private lifecycleQueue: Promise<void> = Promise.resolve();

  constructor(options: ControlServerOptions) {
    const rawSocketPath = options.socketPath;
    this.getSocketPathFn =
      typeof rawSocketPath === "function" ? rawSocketPath : () => rawSocketPath;
    this.handlers = options.handlers;
    this.probeTimeoutMs = options.probeTimeoutMs ?? STALE_PROBE_TIMEOUT_MS;
    this.log = options.log ?? (() => undefined);
  }

  getSocketPath(): string {
    return this.activeSocketPath ?? this.getSocketPathFn();
  }

  isListening(): boolean {
    return this.server !== null && this.server.listening;
  }

  start(): Promise<boolean> {
    return this.enqueueLifecycle(() => this.startInternal());
  }

  stop(): Promise<void> {
    return this.enqueueLifecycle(() => this.stopInternal());
  }

  setEnabled(enabled: boolean): Promise<boolean> {
    return this.enqueueLifecycle(async () => {
      if (enabled) {
        return this.startInternal();
      }
      await this.stopInternal();
      return false;
    });
  }

  private enqueueLifecycle<T>(task: () => Promise<T>): Promise<T> {
    const run = this.lifecycleQueue.then(task, task);
    this.lifecycleQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async startInternal(): Promise<boolean> {
    if (this.server && this.server.listening) {
      return true;
    }

    const socketPath = this.getSocketPathFn();
    const isPipe = isWindowsNamedPipe(socketPath);

    if (!isPipe) {
      await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 });
      let existingStat: Awaited<ReturnType<typeof lstat>> | null = null;
      try {
        existingStat = await lstat(socketPath);
      } catch (error) {
        if (getErrnoCode(error) !== "ENOENT") {
          this.log("warn", `control-server lstat failed for ${socketPath}: ${String(error)}`);
          return false;
        }
      }

      if (existingStat) {
        if (!existingStat.isSocket()) {
          this.log("error", `control-server refusing to overwrite non-socket path: ${socketPath}`);
          return false;
        }
        const probe = await probeUnixSocket(socketPath, this.probeTimeoutMs);
        if (probe === "alive") {
          this.log(
            "warn",
            `control-server detected live peer on ${socketPath}; skipping duplicate bind`,
          );
          return false;
        }
        if (probe === "error") {
          this.log(
            "warn",
            `control-server could not verify stale socket ${socketPath}; refusing to unlink`,
          );
          return false;
        }
        try {
          await unlink(socketPath);
        } catch (error) {
          if (getErrnoCode(error) !== "ENOENT") {
            this.log("warn", `control-server failed to remove stale socket: ${String(error)}`);
            return false;
          }
        }
      }
    }

    const server = createServer({ allowHalfOpen: true }, (socket) => {
      this.handleClientSocket(socket);
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => {
          server.off("listening", onListening);
          reject(error);
        };
        const onListening = (): void => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        if (!isPipe && process.platform !== "win32") {
          const prevUmask = process.umask(0o177);
          try {
            server.listen(socketPath);
          } finally {
            process.umask(prevUmask);
          }
        } else {
          server.listen(socketPath);
        }
      });
    } catch (error) {
      server.close();
      this.log("warn", `control-server failed to listen on ${socketPath}: ${String(error)}`);
      return false;
    }

    this.server = server;
    this.activeSocketPath = socketPath;
    this.ownedSocket = !isPipe;

    if (!isPipe) {
      try {
        const boundStat = await lstat(socketPath);
        if (!boundStat.isSocket()) {
          this.ownedSocket = false;
          throw new Error("bound path is not a Unix socket");
        }
        if ((boundStat.mode & 0o777) !== 0o600) {
          await chmod(socketPath, 0o600);
        }
      } catch (error) {
        this.log("error", `control-server chmod 0600 failed on ${socketPath}: ${String(error)}`);
        await this.stopInternal();
        return false;
      }
    }

    server.on("error", (error) => {
      this.log("error", `control-server runtime error: ${error.message}`);
    });

    this.log("info", `control-server listening on ${socketPath}`);
    return true;
  }

  private async stopInternal(): Promise<void> {
    const server = this.server;
    const socketPath = this.activeSocketPath;
    const owned = this.ownedSocket;
    this.server = null;
    this.activeSocketPath = null;
    this.ownedSocket = false;

    for (const client of this.clients) {
      client.destroy();
    }
    this.clients.clear();

    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }

    if (owned && socketPath && !isWindowsNamedPipe(socketPath)) {
      await unlink(socketPath).catch(() => undefined);
    }
  }

  private handleClientSocket(socket: Socket): void {
    this.clients.add(socket);
    let buffer: Buffer = Buffer.alloc(0);
    let closedForOverflow = false;
    let processingChain: Promise<void> = Promise.resolve();

    const enqueueLine = (rawLine: string): void => {
      processingChain = processingChain.then(async () => {
        if (socket.destroyed) return;
        const response = await this.dispatchRawLine(rawLine);
        writeJsonLine(socket, response);
      });
    };

    const enqueueOverflowAndClose = (): void => {
      if (closedForOverflow) return;
      closedForOverflow = true;
      buffer = Buffer.alloc(0);
      processingChain = processingChain.then(() => {
        if (socket.destroyed) return;
        writeJsonLine(socket, { ok: false, error: "请求体超过 64 KB 限制" });
        let destroyed = false;
        const destroySocket = (): void => {
          if (destroyed) return;
          destroyed = true;
          clearTimeout(fallbackTimer);
          if (!socket.destroyed) {
            socket.destroy();
          }
        };
        const fallbackTimer = setTimeout(destroySocket, OVERFLOW_CLOSE_FALLBACK_MS);
        fallbackTimer.unref?.();
        socket.once("close", () => clearTimeout(fallbackTimer));
        socket.once("finish", destroySocket);
        if (socket.writable) {
          socket.end();
        } else {
          destroySocket();
        }
      });
    };

    socket.on("data", (chunk: Buffer | string) => {
      if (closedForOverflow) return;
      const incoming = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      buffer = buffer.length === 0 ? incoming : Buffer.concat([buffer, incoming]);

      for (;;) {
        const newlineIdx = buffer.indexOf(NEWLINE_BYTE);
        if (newlineIdx === -1) {
          if (buffer.length > MAX_CONTROL_LINE_BYTES) {
            enqueueOverflowAndClose();
          }
          return;
        }

        const lineBytes = buffer.subarray(0, newlineIdx);
        buffer = buffer.subarray(newlineIdx + 1);

        if (lineBytes.length > MAX_CONTROL_LINE_BYTES) {
          enqueueOverflowAndClose();
          return;
        }

        const lineText = lineBytes.toString("utf8").trim();
        if (lineText.length > 0) {
          enqueueLine(lineText);
        }
      }
    });

    socket.on("end", () => {
      if (!closedForOverflow && buffer.length > 0) {
        if (buffer.length > MAX_CONTROL_LINE_BYTES) {
          enqueueOverflowAndClose();
        } else {
          const trailing = buffer.toString("utf8").trim();
          buffer = Buffer.alloc(0);
          if (trailing.length > 0) {
            enqueueLine(trailing);
          }
        }
      }
      processingChain = processingChain.finally(() => {
        if (!socket.destroyed && socket.writable) {
          socket.end();
        }
      });
    });

    socket.on("error", () => {
      // Peer disconnected abruptly; ignore per-socket error
    });

    socket.on("close", () => {
      this.clients.delete(socket);
    });
  }

  private async dispatchRawLine(rawLine: string): Promise<ControlProtocolResponse> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      return { ok: false, error: "JSON 解析失败" };
    }

    const validated = validateControlProtocolRequest(parsed);
    if (!validated.ok) {
      return {
        ...(validated.id ? { id: validated.id } : {}),
        ok: false,
        error: validated.error,
      };
    }

    const { id, command } = validated.request;
    try {
      switch (command.action) {
        case "status": {
          const status = await this.handlers.getStatus(this.getSocketPath());
          return { ...(id ? { id } : {}), ok: true, data: status };
        }
        case "capture": {
          const result = await this.handlers.capture({
            ...(command.mode ? { mode: command.mode } : {}),
            ...(command.initialAction ? { initialAction: command.initialAction } : {}),
          });
          if (!result.ok) {
            return {
              ...(id ? { id } : {}),
              ok: false,
              data: result,
              error: result.error ?? "捕获未能启动",
            };
          }
          return { ...(id ? { id } : {}), ok: true, data: result };
        }
        case "ocr": {
          const result = await this.handlers.ocr({
            ...(command.itemId ? { itemId: command.itemId } : {}),
            ...(command.mode ? { mode: command.mode } : {}),
          });
          if (!result.ok) {
            return {
              ...(id ? { id } : {}),
              ok: false,
              data: result,
              error: result.error ?? "OCR 识别失败",
            };
          }
          return { ...(id ? { id } : {}), ok: true, data: result };
        }
        case "list": {
          const items = await this.handlers.list({
            ...(command.query !== undefined ? { query: command.query } : {}),
            ...(command.limit !== undefined ? { limit: command.limit } : {}),
            ...(command.kind ? { kind: command.kind } : {}),
          });
          return { ...(id ? { id } : {}), ok: true, data: { items } };
        }
        case "get": {
          const item = await this.handlers.get(command.itemId);
          if (!item) {
            return { ...(id ? { id } : {}), ok: false, error: `未找到素材：${command.itemId}` };
          }
          return { ...(id ? { id } : {}), ok: true, data: item };
        }
        case "open": {
          const result = await this.handlers.open(command.itemId);
          if (!result.ok) {
            return {
              ...(id ? { id } : {}),
              ok: false,
              error: result.error ?? `无法打开素材：${command.itemId}`,
            };
          }
          return { ...(id ? { id } : {}), ok: true, data: result };
        }
        case "pin": {
          const result = await this.handlers.pin(command.itemId);
          if (!result.ok) {
            return {
              ...(id ? { id } : {}),
              ok: false,
              error: result.error ?? `无法贴图：${command.itemId}`,
            };
          }
          return { ...(id ? { id } : {}), ok: true, data: result };
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log("error", `control-server handler error (${command.action}): ${message}`);
      return { ...(id ? { id } : {}), ok: false, error: message };
    }
  }
}
