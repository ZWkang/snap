#!/usr/bin/env bun
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import type { Readable, Writable } from "node:stream";
import { isSafeControlItemId, normalizeMediaKind, type MediaKind } from "../../core/src/index";
import { resolveDefaultLibraryDir } from "./socket-path";

const SERVER_NAME = "snap-mcp";
const SERVER_VERSION = "0.1.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18"]);

export const MAX_MCP_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_INDEX_FILE_BYTES = 32 * 1024 * 1024;
export const MAX_RPC_MESSAGE_BYTES = 1024 * 1024;
const MAX_OCR_TEXT_CHARS = 32_768;
const MAX_LIST_LIMIT = 100;
const DEFAULT_LIST_LIMIT = 20;
const RECENT_RESOURCE_URI = "snap://captures/recent";
const ITEM_RESOURCE_PREFIX = "snap://captures/";

const ALLOWED_LIBRARY_FILENAMES = new Set([
  "rendered.png",
  "raw.png",
  "poster.jpg",
  "raw.mp4",
  "exported.mp4",
  "exported.gif",
]);

interface JsonRpcRequest {
  readonly jsonrpc?: unknown;
  readonly id?: string | number | null;
  readonly method?: unknown;
  readonly params?: unknown;
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

interface StoredCaptureRecord {
  readonly id: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly mediaKind: MediaKind;
  readonly width: number;
  readonly height: number;
  readonly scaleFactor: number;
  readonly byteSize: number;
  readonly starred: boolean;
  readonly savedPath: string | null;
  readonly appName?: string;
  readonly windowTitle?: string;
  readonly ocrText?: string;
  readonly tags: readonly string[];
  readonly durationMs?: number;
}

interface VerifiedAssetPaths {
  readonly rendered?: string;
  readonly raw?: string;
  readonly poster?: string;
  readonly video?: string;
  readonly exported?: string;
}

interface LoadedLibraryIndex {
  readonly items: readonly StoredCaptureRecord[];
  readonly warning?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n...[truncated ${text.length - maxChars} chars]`;
}

function isPathInsideRoot(realRoot: string, realCandidate: string): boolean {
  const rel = relative(realRoot, realCandidate);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

async function resolveSafeLibraryRoot(libraryDir: string): Promise<string | null> {
  try {
    const realRoot = await realpath(libraryDir);
    const info = await stat(realRoot);
    return info.isDirectory() ? realRoot : null;
  } catch {
    return null;
  }
}

export async function resolveSafeLibraryFile(
  libraryDir: string,
  itemId: string,
  fileName: string,
): Promise<{ readonly path: string; readonly size: number } | null> {
  if (!isSafeControlItemId(itemId) || !ALLOWED_LIBRARY_FILENAMES.has(fileName)) {
    return null;
  }
  const realRoot = await resolveSafeLibraryRoot(libraryDir);
  if (!realRoot) return null;

  const candidate = join(realRoot, "captures", itemId, fileName);
  try {
    const realTarget = await realpath(candidate);
    if (!isPathInsideRoot(realRoot, realTarget)) {
      return null;
    }
    const info = await stat(realTarget);
    if (!info.isFile()) return null;
    return { path: realTarget, size: info.size };
  } catch {
    return null;
  }
}

function parseCaptureRecord(raw: unknown): StoredCaptureRecord | null {
  if (!isRecord(raw) || !isSafeControlItemId(raw.id)) {
    return null;
  }
  const createdAt = typeof raw.createdAt === "string" ? raw.createdAt : "";
  const updatedAt = typeof raw.updatedAt === "string" ? raw.updatedAt : createdAt;
  const mediaKind = normalizeMediaKind(raw.mediaKind);
  const width = typeof raw.width === "number" && Number.isFinite(raw.width) ? raw.width : 0;
  const height = typeof raw.height === "number" && Number.isFinite(raw.height) ? raw.height : 0;
  const scaleFactor =
    typeof raw.scaleFactor === "number" && Number.isFinite(raw.scaleFactor) ? raw.scaleFactor : 1;
  const byteSize =
    typeof raw.byteSize === "number" && Number.isFinite(raw.byteSize) ? raw.byteSize : 0;
  const starred = raw.starred === true;
  const savedPath = typeof raw.savedPath === "string" ? raw.savedPath : null;
  const tags = Array.isArray(raw.tags)
    ? raw.tags.filter((entry): entry is string => typeof entry === "string")
    : [];

  return {
    id: raw.id,
    createdAt,
    updatedAt,
    mediaKind,
    width,
    height,
    scaleFactor,
    byteSize,
    starred,
    savedPath,
    ...(typeof raw.appName === "string" && raw.appName ? { appName: raw.appName } : {}),
    ...(typeof raw.windowTitle === "string" && raw.windowTitle
      ? { windowTitle: raw.windowTitle }
      : {}),
    ...(typeof raw.ocrText === "string" && raw.ocrText
      ? { ocrText: truncateText(raw.ocrText, MAX_OCR_TEXT_CHARS) }
      : {}),
    tags,
    ...(typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs)
      ? { durationMs: raw.durationMs }
      : {}),
  };
}

function compareNewestFirst(a: StoredCaptureRecord, b: StoredCaptureRecord): number {
  const createdDiff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
  if (Number.isFinite(createdDiff) && createdDiff !== 0) {
    return createdDiff;
  }
  const updatedDiff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  if (Number.isFinite(updatedDiff) && updatedDiff !== 0) {
    return updatedDiff;
  }
  return b.id.localeCompare(a.id);
}

async function readLibraryIndex(
  libraryDir: string,
  logError: (msg: string) => void,
): Promise<LoadedLibraryIndex> {
  const realRoot = await resolveSafeLibraryRoot(libraryDir);
  if (!realRoot) {
    return { items: [] };
  }

  const indexPath = join(realRoot, "index.json");
  let realIndexPath: string;
  try {
    realIndexPath = await realpath(indexPath);
    if (!isPathInsideRoot(realRoot, realIndexPath)) {
      logError("index.json resolves outside library directory; refusing to read");
      return { items: [], warning: "index.json path rejected" };
    }
    const info = await stat(realIndexPath);
    if (!info.isFile()) {
      return { items: [] };
    }
    if (info.size > MAX_INDEX_FILE_BYTES) {
      logError(`index.json exceeds ${MAX_INDEX_FILE_BYTES} bytes limit`);
      return { items: [], warning: "index.json exceeds size limit" };
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      return { items: [] };
    }
    logError(`failed to inspect index.json: ${String(error)}`);
    return { items: [], warning: "failed to inspect index.json" };
  }

  let rawText: string;
  try {
    rawText = await readFile(realIndexPath, "utf8");
  } catch (error) {
    logError(`failed to read index.json: ${String(error)}`);
    return { items: [], warning: "failed to read index.json" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    logError("index.json contains corrupt JSON; returning empty capture list (read-only)");
    return { items: [], warning: "index.json is corrupt JSON" };
  }

  const rawItems =
    isRecord(parsed) && Array.isArray(parsed.items)
      ? parsed.items
      : Array.isArray(parsed)
        ? parsed
        : null;
  if (!rawItems) {
    logError("index.json does not contain an items array; returning empty list");
    return { items: [], warning: "index.json schema invalid" };
  }

  const items: StoredCaptureRecord[] = [];
  for (const entry of rawItems) {
    const record = parseCaptureRecord(entry);
    if (record) items.push(record);
  }
  items.sort(compareNewestFirst);
  return { items };
}

function matchesQuery(item: StoredCaptureRecord, needleLower: string): boolean {
  if (item.id.toLowerCase().includes(needleLower)) return true;
  if (item.ocrText && item.ocrText.toLowerCase().includes(needleLower)) return true;
  if (item.appName && item.appName.toLowerCase().includes(needleLower)) return true;
  if (item.windowTitle && item.windowTitle.toLowerCase().includes(needleLower)) return true;
  if (item.mediaKind.includes(needleLower)) return true;
  return item.tags.some((tag) => tag.toLowerCase().includes(needleLower));
}

function extractOcrSnippets(text: string, needleLower: string, maxSnippets = 3): readonly string[] {
  const lower = text.toLowerCase();
  const snippets: string[] = [];
  let fromIndex = 0;
  while (snippets.length < maxSnippets) {
    const matchIndex = lower.indexOf(needleLower, fromIndex);
    if (matchIndex === -1) break;
    const start = Math.max(0, matchIndex - 60);
    const end = Math.min(text.length, matchIndex + needleLower.length + 100);
    const prefix = start > 0 ? "…" : "";
    const suffix = end < text.length ? "…" : "";
    snippets.push(`${prefix}${text.slice(start, end).replace(/\s+/g, " ").trim()}${suffix}`);
    fromIndex = matchIndex + Math.max(1, needleLower.length);
  }
  return snippets;
}

async function resolveVerifiedItemPaths(
  libraryDir: string,
  item: StoredCaptureRecord,
): Promise<VerifiedAssetPaths> {
  const isVideo = item.mediaKind === "video" || item.mediaKind === "gif";
  if (isVideo) {
    const [poster, video, exportedGif, exportedMp4] = await Promise.all([
      resolveSafeLibraryFile(libraryDir, item.id, "poster.jpg"),
      resolveSafeLibraryFile(libraryDir, item.id, "raw.mp4"),
      resolveSafeLibraryFile(libraryDir, item.id, "exported.gif"),
      resolveSafeLibraryFile(libraryDir, item.id, "exported.mp4"),
    ]);
    const exported =
      item.mediaKind === "gif" ? (exportedGif ?? exportedMp4) : (exportedMp4 ?? exportedGif);
    return {
      ...(poster ? { poster: poster.path } : {}),
      ...(video ? { video: video.path } : {}),
      ...(exported ? { exported: exported.path } : {}),
    };
  }
  const [rendered, raw] = await Promise.all([
    resolveSafeLibraryFile(libraryDir, item.id, "rendered.png"),
    resolveSafeLibraryFile(libraryDir, item.id, "raw.png"),
  ]);
  return {
    ...(rendered ? { rendered: rendered.path } : {}),
    ...(raw ? { raw: raw.path } : {}),
  };
}

function clampLimit(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return DEFAULT_LIST_LIMIT;
  }
  return Math.max(1, Math.min(MAX_LIST_LIMIT, Math.floor(raw)));
}

const READ_ONLY_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const MCP_TOOLS = [
  {
    name: "list_captures",
    description:
      "List local snap captures from library/index.json (read-only, works even when snap Desktop is closed).",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Optional case-insensitive filter across ID, OCR text, appName, windowTitle, and tags.",
        },
        kind: {
          type: "string",
          enum: ["image", "video", "gif", "all"],
          description: "Optional media kind filter (default: all).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_LIST_LIMIT,
          description: "Maximum number of captures to return (default: 20, max: 100).",
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  },
  {
    name: "get_capture",
    description:
      "Get full metadata, OCR text, tags, and verified local file paths for a single capture item (read-only).",
    inputSchema: {
      type: "object",
      properties: {
        itemId: {
          type: "string",
          description: "Capture item ID from list_captures or search_ocr.",
        },
      },
      required: ["itemId"],
      additionalProperties: false,
    },
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  },
  {
    name: "search_ocr",
    description:
      "Search OCR text, appName, windowTitle, and tags across local captures and return matching snippets (read-only).",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Non-empty search text.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_LIST_LIMIT,
          description: "Maximum number of matching captures to return (default: 20, max: 100).",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  },
  {
    name: "read_capture_image",
    description: "Read a capture image as a base64 image content block (read-only, max 8 MB).",
    inputSchema: {
      type: "object",
      properties: {
        itemId: {
          type: "string",
          description: "Capture item ID.",
        },
        variant: {
          type: "string",
          enum: ["rendered", "raw"],
          description: "Image variant to read (default: rendered).",
        },
      },
      required: ["itemId"],
      additionalProperties: false,
    },
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  },
] as const;

export interface SnapMcpServerOptions {
  readonly libraryDir: string;
  readonly logError?: (message: string) => void;
}

export class SnapMcpServer {
  private readonly libraryDir: string;
  private readonly logError: (message: string) => void;

  constructor(options: SnapMcpServerOptions) {
    this.libraryDir = options.libraryDir;
    this.logError =
      options.logError ?? ((message: string) => process.stderr.write(`[snap-mcp] ${message}\n`));
  }

  async handleMessage(raw: unknown): Promise<JsonRpcResponse | null> {
    if (!isRecord(raw)) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" },
      };
    }

    const req = raw as JsonRpcRequest;
    const hasId = "id" in req && req.id !== undefined;
    const id: string | number | null =
      typeof req.id === "string" || typeof req.id === "number" || req.id === null ? req.id : null;

    if (typeof req.method !== "string" || req.method.length === 0) {
      if (!hasId) return null;
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32600, message: "Invalid Request: missing method" },
      };
    }

    // Notifications (no id) must never produce a JSON-RPC response
    if (!hasId) {
      return null;
    }

    try {
      const result = await this.dispatchMethod(req.method, req.params);
      return { jsonrpc: "2.0", id, result };
    } catch (error) {
      if (error instanceof RpcError) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: error.code, message: error.message },
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      this.logError(`internal error handling ${req.method}: ${message}`);
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: `Internal error: ${message}` },
      };
    }
  }

  private async dispatchMethod(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case "initialize": {
        const clientVersion =
          isRecord(params) && typeof params.protocolVersion === "string"
            ? params.protocolVersion
            : DEFAULT_PROTOCOL_VERSION;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(clientVersion)
          ? clientVersion
          : DEFAULT_PROTOCOL_VERSION;
        return {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
          },
          serverInfo: {
            name: SERVER_NAME,
            version: SERVER_VERSION,
          },
        };
      }

      case "ping":
        return {};

      case "tools/list":
        return { tools: MCP_TOOLS };

      case "tools/call": {
        if (!isRecord(params) || typeof params.name !== "string") {
          throw new RpcError(-32602, "Invalid params: missing tool name");
        }
        const args = isRecord(params.arguments) ? params.arguments : {};
        return this.callTool(params.name, args);
      }

      case "resources/list": {
        const { items } = await readLibraryIndex(this.libraryDir, this.logError);
        const resources = [
          {
            uri: RECENT_RESOURCE_URI,
            name: "Recent Captures",
            description: "Summary of the most recent local snap captures (JSON).",
            mimeType: "application/json",
          },
          ...items.slice(0, DEFAULT_LIST_LIMIT).map((item) => ({
            uri: `${ITEM_RESOURCE_PREFIX}${item.id}`,
            name: item.appName ? `${item.appName} (${item.id})` : `${item.mediaKind} (${item.id})`,
            description: item.windowTitle ?? `Captured at ${item.createdAt}`,
            mimeType: "application/json",
          })),
        ];
        return { resources };
      }

      case "resources/templates/list":
        return {
          resourceTemplates: [
            {
              uriTemplate: "snap://captures/{itemId}",
              name: "Capture Metadata & OCR",
              description: "Metadata, OCR text, and verified paths for a local capture item.",
              mimeType: "application/json",
            },
          ],
        };

      case "resources/read": {
        if (!isRecord(params) || typeof params.uri !== "string") {
          throw new RpcError(-32602, "Invalid params: missing resource uri");
        }
        return this.readResource(params.uri);
      }

      default:
        throw new RpcError(-32601, `Method not found: ${method}`);
    }
  }

  private async callTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ readonly content: readonly unknown[]; readonly isError?: boolean }> {
    switch (name) {
      case "list_captures": {
        const kind =
          typeof args.kind === "string" &&
          (args.kind === "image" ||
            args.kind === "video" ||
            args.kind === "gif" ||
            args.kind === "all")
            ? args.kind
            : "all";
        const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
        const limit = clampLimit(args.limit);
        const { items, warning } = await readLibraryIndex(this.libraryDir, this.logError);

        let filtered = items;
        if (kind !== "all") {
          filtered = filtered.filter((item) => item.mediaKind === kind);
        }
        if (query) {
          filtered = filtered.filter((item) => matchesQuery(item, query));
        }

        const slice = filtered.slice(0, limit).map((item) => ({
          id: item.id,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
          mediaKind: item.mediaKind,
          width: item.width,
          height: item.height,
          scaleFactor: item.scaleFactor,
          byteSize: item.byteSize,
          starred: item.starred,
          ...(item.appName ? { appName: item.appName } : {}),
          ...(item.windowTitle ? { windowTitle: item.windowTitle } : {}),
          ...(item.ocrText ? { ocrPreview: truncateText(item.ocrText, 240) } : {}),
          tags: item.tags,
          ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
        }));

        const payload = {
          totalMatched: filtered.length,
          returned: slice.length,
          ...(warning ? { warning } : {}),
          items: slice,
        };
        return {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        };
      }

      case "get_capture": {
        const itemId = args.itemId;
        if (!isSafeControlItemId(itemId)) {
          return toolError("Invalid itemId: rejected by path-safety validation");
        }
        const { items } = await readLibraryIndex(this.libraryDir, this.logError);
        const item = items.find((entry) => entry.id === itemId);
        if (!item) {
          return toolError(`Capture not found: ${itemId}`);
        }
        const files = await resolveVerifiedItemPaths(this.libraryDir, item);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ...item, files }, null, 2),
            },
          ],
        };
      }

      case "search_ocr": {
        const rawQuery = typeof args.query === "string" ? args.query.trim() : "";
        if (!rawQuery) {
          return toolError("search_ocr requires a non-empty query string");
        }
        const needleLower = rawQuery.toLowerCase();
        const limit = clampLimit(args.limit);
        const { items, warning } = await readLibraryIndex(this.libraryDir, this.logError);

        const matches: Array<Record<string, unknown>> = [];
        for (const item of items) {
          const matchedFields: string[] = [];
          const snippets: string[] = [];
          if (item.ocrText && item.ocrText.toLowerCase().includes(needleLower)) {
            matchedFields.push("ocrText");
            snippets.push(...extractOcrSnippets(item.ocrText, needleLower));
          }
          if (item.appName && item.appName.toLowerCase().includes(needleLower)) {
            matchedFields.push("appName");
          }
          if (item.windowTitle && item.windowTitle.toLowerCase().includes(needleLower)) {
            matchedFields.push("windowTitle");
          }
          if (item.tags.some((tag) => tag.toLowerCase().includes(needleLower))) {
            matchedFields.push("tags");
          }
          if (matchedFields.length === 0) continue;

          matches.push({
            id: item.id,
            createdAt: item.createdAt,
            mediaKind: item.mediaKind,
            ...(item.appName ? { appName: item.appName } : {}),
            ...(item.windowTitle ? { windowTitle: item.windowTitle } : {}),
            tags: item.tags,
            matchedFields,
            snippets,
          });
          if (matches.length >= limit) break;
        }

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  query: rawQuery,
                  count: matches.length,
                  ...(warning ? { warning } : {}),
                  matches,
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      case "read_capture_image": {
        const itemId = args.itemId;
        if (!isSafeControlItemId(itemId)) {
          return toolError("Invalid itemId: rejected by path-safety validation");
        }
        const variant = args.variant === "raw" ? "raw" : "rendered";
        const { items } = await readLibraryIndex(this.libraryDir, this.logError);
        const item = items.find((entry) => entry.id === itemId);
        if (!item) {
          return toolError(`Capture not found: ${itemId}`);
        }

        const isVideo = item.mediaKind === "video" || item.mediaKind === "gif";
        if (isVideo && variant === "raw") {
          return toolError(
            "raw variant is only available for image captures; use variant='rendered' for video posters",
          );
        }

        const fileName = isVideo ? "poster.jpg" : variant === "raw" ? "raw.png" : "rendered.png";
        const mimeType = isVideo ? "image/jpeg" : "image/png";
        const resolved = await resolveSafeLibraryFile(this.libraryDir, itemId, fileName);
        if (!resolved) {
          return toolError(
            `Image file unavailable or failed path containment check: ${itemId}/${fileName}`,
          );
        }
        if (resolved.size > MAX_MCP_IMAGE_BYTES) {
          return toolError(
            `Image size (${resolved.size} bytes) exceeds ${MAX_MCP_IMAGE_BYTES} byte limit`,
          );
        }

        const bytes = await readFile(resolved.path);
        if (bytes.byteLength > MAX_MCP_IMAGE_BYTES) {
          return toolError(
            `Image size (${bytes.byteLength} bytes) exceeds ${MAX_MCP_IMAGE_BYTES} byte limit`,
          );
        }
        return {
          content: [
            {
              type: "image",
              data: bytes.toString("base64"),
              mimeType,
            },
          ],
        };
      }

      default:
        throw new RpcError(-32602, `Unknown tool: ${name}`);
    }
  }

  private async readResource(uri: string): Promise<{
    readonly contents: readonly {
      readonly uri: string;
      readonly mimeType: string;
      readonly text: string;
    }[];
  }> {
    if (uri === RECENT_RESOURCE_URI) {
      const { items, warning } = await readLibraryIndex(this.libraryDir, this.logError);
      const summary = {
        count: items.length,
        ...(warning ? { warning } : {}),
        items: items.slice(0, DEFAULT_LIST_LIMIT),
      };
      return {
        contents: [
          {
            uri,
            mimeType: "application/json",
            text: JSON.stringify(summary, null, 2),
          },
        ],
      };
    }

    if (uri.startsWith(ITEM_RESOURCE_PREFIX)) {
      const rawId = uri.slice(ITEM_RESOURCE_PREFIX.length);
      if (!isSafeControlItemId(rawId)) {
        throw new RpcError(-32602, "Invalid capture resource URI");
      }
      const { items } = await readLibraryIndex(this.libraryDir, this.logError);
      const item = items.find((entry) => entry.id === rawId);
      if (!item) {
        throw new RpcError(-32002, `Capture resource not found: ${rawId}`);
      }
      const files = await resolveVerifiedItemPaths(this.libraryDir, item);
      return {
        contents: [
          {
            uri,
            mimeType: "application/json",
            text: JSON.stringify({ ...item, files }, null, 2),
          },
        ],
      };
    }

    throw new RpcError(-32602, `Unsupported resource URI: ${uri}`);
  }

  serveStreams(input: Readable, output: Writable): Promise<void> {
    return new Promise((resolve) => {
      let buffer: Buffer = Buffer.alloc(0);
      let discardingLine = false;
      let processingChain: Promise<void> = Promise.resolve();

      const enqueuePayload = (rawJson: string): void => {
        processingChain = processingChain.then(async () => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(rawJson);
          } catch {
            const parseErr: JsonRpcResponse = {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32700, message: "Parse error" },
            };
            output.write(`${JSON.stringify(parseErr)}\n`);
            return;
          }
          const response = await this.handleMessage(parsed);
          if (response) {
            output.write(`${JSON.stringify(response)}\n`);
          }
        });
      };

      const enqueueOversizedError = (): void => {
        this.logError("incoming JSON-RPC message exceeded 1 MB limit; dropping line");
        processingChain = processingChain.then(() => {
          const errResp: JsonRpcResponse = {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: "Message exceeds maximum size limit" },
          };
          output.write(`${JSON.stringify(errResp)}\n`);
        });
      };

      const processBuffer = (): void => {
        for (;;) {
          if (discardingLine) {
            const newlineIdx = buffer.indexOf(0x0a);
            if (newlineIdx === -1) {
              buffer = Buffer.alloc(0);
              return;
            }
            buffer = buffer.subarray(newlineIdx + 1);
            discardingLine = false;
            continue;
          }

          const newlineIdx = buffer.indexOf(0x0a);
          if (newlineIdx === -1) {
            if (buffer.length > MAX_RPC_MESSAGE_BYTES) {
              buffer = Buffer.alloc(0);
              discardingLine = true;
              enqueueOversizedError();
            }
            return;
          }

          const lineBytes = buffer.subarray(0, newlineIdx);
          buffer = buffer.subarray(newlineIdx + 1);

          if (lineBytes.length > MAX_RPC_MESSAGE_BYTES) {
            enqueueOversizedError();
            continue;
          }

          const line = lineBytes.toString("utf8").trim();
          if (line.length > 0) {
            enqueuePayload(line);
          }
        }
      };

      input.on("data", (chunk: Buffer | string) => {
        const incoming = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        if (discardingLine) {
          const newlineIdx = incoming.indexOf(0x0a);
          if (newlineIdx === -1) {
            return;
          }
          discardingLine = false;
          const rest = incoming.subarray(newlineIdx + 1);
          if (rest.length === 0) {
            return;
          }
          buffer = rest;
        } else {
          buffer = buffer.length === 0 ? incoming : Buffer.concat([buffer, incoming]);
        }
        processBuffer();
      });

      input.on("end", () => {
        if (discardingLine) {
          buffer = Buffer.alloc(0);
          discardingLine = false;
        } else if (buffer.length > 0) {
          if (buffer.length > MAX_RPC_MESSAGE_BYTES) {
            buffer = Buffer.alloc(0);
            enqueueOversizedError();
          } else {
            const trailing = buffer.toString("utf8").trim();
            buffer = Buffer.alloc(0);
            if (trailing.length > 0) {
              enqueuePayload(trailing);
            }
          }
        }
        void processingChain.finally(() => resolve());
      });

      input.on("error", (error) => {
        this.logError(`stdin error: ${error.message}`);
        void processingChain.finally(() => resolve());
      });
    });
  }
}

class RpcError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

function toolError(message: string): {
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
  readonly isError: true;
} {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

export function parseMcpServerArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): { readonly help: boolean; readonly libraryDir: string } {
  let libraryDir: string | undefined;
  let help = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "-h" || token === "--help") {
      help = true;
    } else if (token === "--library-dir") {
      const next = argv[i + 1];
      if (next) {
        libraryDir = next;
        i += 1;
      }
    } else if (token.startsWith("--library-dir=")) {
      const value = token.slice("--library-dir=".length);
      if (value) libraryDir = value;
    }
  }
  return {
    help,
    libraryDir: libraryDir ?? resolveDefaultLibraryDir({ env }),
  };
}

if (import.meta.main) {
  const parsed = parseMcpServerArgs(process.argv.slice(2));
  if (parsed.help) {
    process.stderr.write(
      "snap-mcp — Local read-only MCP stdio server for snap library\n\nUsage:\n  bun run mcp [--library-dir <path>]\n",
    );
    process.exit(0);
  }
  const server = new SnapMcpServer({ libraryDir: parsed.libraryDir });
  await server.serveStreams(process.stdin, process.stdout);
}
