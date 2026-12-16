import { randomUUID } from "node:crypto";
import { createReadStream, type ReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { extname } from "node:path";

export const MEDIA_SCHEME = "snap-media";

export const ALLOWED_MEDIA_VARIANTS = [
  "rendered",
  "raw",
  "frame",
  "video",
  "poster",
  "exported",
] as const;

export type MediaVariant = (typeof ALLOWED_MEDIA_VARIANTS)[number];

const MEDIA_VARIANT_SET: ReadonlySet<string> = new Set(ALLOWED_MEDIA_VARIANTS);

export interface StoredFrame {
  readonly buffer: Buffer;
  readonly mimeType: string;
  readonly nonce: string;
}

export interface MediaFileResolver {
  resolveMediaFilePath(
    itemId: string,
    variant: MediaVariant,
  ): Promise<string | null> | string | null;
}

export interface ParsedByteRange {
  readonly start: number;
  readonly end: number;
}

export type ByteRangeParseResult =
  | { readonly kind: "none" }
  | { readonly kind: "single"; readonly range: ParsedByteRange }
  | { readonly kind: "unsatisfiable" };

export class SessionFrameStore {
  private readonly sessions = new Map<string, Map<number, StoredFrame>>();

  registerSessionFrame(
    sessionId: string,
    displayId: number,
    buffer: Buffer,
    mimeType: string,
  ): string {
    const nonce = randomUUID();
    let displayMap = this.sessions.get(sessionId);
    if (!displayMap) {
      displayMap = new Map<number, StoredFrame>();
      this.sessions.set(sessionId, displayMap);
    }
    displayMap.set(displayId, { buffer, mimeType, nonce });
    return `${MEDIA_SCHEME}://session/${encodeURIComponent(sessionId)}/display/${displayId}?t=${encodeURIComponent(nonce)}`;
  }

  clearSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  clearAllSessions(): void {
    this.sessions.clear();
  }

  getSessionFrame(sessionId: string, displayId: number, nonce: string | null): StoredFrame | null {
    const frame = this.sessions.get(sessionId)?.get(displayId);
    if (!frame || !nonce || frame.nonce !== nonce) {
      return null;
    }
    return frame;
  }

  getSessionFrameByDisplay(sessionId: string, displayId: number): StoredFrame | null {
    return this.sessions.get(sessionId)?.get(displayId) ?? null;
  }
}

export function isAllowedMediaVariant(value: string): value is MediaVariant {
  return MEDIA_VARIANT_SET.has(value);
}

export function buildWeakEtag(sizeBytes: number, mtimeMs: number): string {
  const safeSize = Math.max(0, Math.trunc(sizeBytes));
  const safeMtime = Math.max(0, Math.trunc(mtimeMs));
  return `W/"${safeSize.toString(16)}-${safeMtime.toString(16)}"`;
}

export function resolveMediaMimeType(filePath: string, variant: MediaVariant): string {
  const ext = extname(filePath).toLowerCase();
  switch (ext) {
    case ".mp4":
    case ".m4v":
      return "video/mp4";
    case ".mov":
      return "video/quicktime";
    case ".webm":
      return "video/webm";
    case ".gif":
      return "image/gif";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".png":
      return "image/png";
    case ".webp":
      return "image/webp";
    case ".bmp":
      return "image/bmp";
    default:
      if (variant === "video") return "video/mp4";
      if (variant === "poster") return "image/jpeg";
      if (variant === "exported") return "application/octet-stream";
      return "image/png";
  }
}

const SINGLE_RANGE_PATTERN = /^bytes=(\d*)-(\d*)$/i;

export function parseByteRangeHeader(
  rangeHeader: string | null,
  totalBytes: number,
): ByteRangeParseResult {
  if (!rangeHeader) {
    return { kind: "none" };
  }
  const trimmed = rangeHeader.trim();
  if (trimmed.length === 0) {
    return { kind: "none" };
  }

  if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
    return { kind: "unsatisfiable" };
  }

  // Multi-range requests (comma-separated) or malformed syntax are rejected cleanly with 416
  const match = SINGLE_RANGE_PATTERN.exec(trimmed);
  if (!match) {
    return { kind: "unsatisfiable" };
  }

  const startText = match[1] ?? "";
  const endText = match[2] ?? "";

  if (startText.length === 0 && endText.length === 0) {
    return { kind: "unsatisfiable" };
  }

  if (startText.length === 0) {
    // Suffix byte-range-spec: bytes=-N (last N bytes)
    const suffixLength = Number.parseInt(endText, 10);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return { kind: "unsatisfiable" };
    }
    const start = Math.max(0, totalBytes - suffixLength);
    return {
      kind: "single",
      range: { start, end: totalBytes - 1 },
    };
  }

  const start = Number.parseInt(startText, 10);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalBytes) {
    return { kind: "unsatisfiable" };
  }

  if (endText.length === 0) {
    return {
      kind: "single",
      range: { start, end: totalBytes - 1 },
    };
  }

  const rawEnd = Number.parseInt(endText, 10);
  if (!Number.isSafeInteger(rawEnd) || rawEnd < start) {
    return { kind: "unsatisfiable" };
  }

  const end = Math.min(rawEnd, totalBytes - 1);
  return {
    kind: "single",
    range: { start, end },
  };
}

export interface StreamFactoryOptions {
  readonly start?: number;
  readonly end?: number;
}

export type ReadStreamFactory = (filePath: string, options?: StreamFactoryOptions) => ReadStream;

export function readStreamToWebStream(
  fileStream: ReadStream,
  signal?: AbortSignal,
): ReadableStream<Uint8Array> {
  let closed = false;
  let onAbort: (() => void) | null = null;

  const detachAbortListener = (): void => {
    if (onAbort && signal) {
      signal.removeEventListener("abort", onAbort);
      onAbort = null;
    }
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const abortNow = (): void => {
        if (closed) return;
        closed = true;
        detachAbortListener();
        fileStream.destroy();
        try {
          controller.close();
        } catch {
          // Stream controller may already be closed or errored
        }
      };

      if (signal?.aborted) {
        abortNow();
        return;
      }

      if (signal) {
        onAbort = abortNow;
        signal.addEventListener("abort", onAbort, { once: true });
      }

      fileStream.on("data", (chunk: Buffer | string) => {
        if (closed) return;
        const bytes =
          typeof chunk === "string"
            ? new Uint8Array(Buffer.from(chunk))
            : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        try {
          controller.enqueue(bytes);
          if (controller.desiredSize !== null && controller.desiredSize <= 0) {
            fileStream.pause();
          }
        } catch {
          abortNow();
        }
      });

      fileStream.once("end", () => {
        if (closed) return;
        closed = true;
        detachAbortListener();
        try {
          controller.close();
        } catch {
          // Ignore if already closed
        }
      });

      fileStream.once("error", (error: Error) => {
        if (closed) return;
        closed = true;
        detachAbortListener();
        try {
          controller.error(error);
        } catch {
          // Ignore if already closed
        }
      });
    },
    pull() {
      if (!closed && fileStream.isPaused()) {
        fileStream.resume();
      }
    },
    cancel() {
      if (closed) return;
      closed = true;
      detachAbortListener();
      fileStream.destroy();
    },
  });
}

function safeDecodeURIComponent(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

export interface MediaProtocolHandlerOptions {
  readonly streamFactory?: ReadStreamFactory;
}

export function createMediaProtocolHandler(
  sessionStore: SessionFrameStore,
  libraryStore: MediaFileResolver,
  options: MediaProtocolHandlerOptions = {},
): (request: Request) => Promise<Response> {
  const openStream: ReadStreamFactory =
    options.streamFactory ??
    ((filePath, streamOpts) =>
      streamOpts ? createReadStream(filePath, streamOpts) : createReadStream(filePath));

  return async (request: Request): Promise<Response> => {
    const method = request.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { Allow: "GET, HEAD" },
      });
    }

    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return new Response("Bad request", { status: 400 });
    }

    const segments = url.pathname.split("/").filter(Boolean);

    if (url.hostname === "session" && segments.length === 3 && segments[1] === "display") {
      const sessionId = safeDecodeURIComponent(segments[0] ?? "");
      const displayId = Number(segments[2]);
      if (!sessionId || !Number.isFinite(displayId)) {
        return new Response("Bad request", { status: 400 });
      }
      const nonce = url.searchParams.get("t");
      const frame = sessionStore.getSessionFrame(sessionId, displayId, nonce);
      if (!frame) {
        return new Response("Not found", { status: 404 });
      }
      const headers = {
        "Content-Type": frame.mimeType,
        "Content-Length": String(frame.buffer.byteLength),
        "Cache-Control": "no-store",
      };
      if (method === "HEAD") {
        return new Response(null, { status: 200, headers });
      }
      return new Response(
        new Uint8Array(frame.buffer.buffer, frame.buffer.byteOffset, frame.buffer.byteLength),
        {
          status: 200,
          headers,
        },
      );
    }

    if (url.hostname === "item" && (segments.length === 1 || segments.length === 2)) {
      const itemId = safeDecodeURIComponent(segments[0] ?? "");
      if (!itemId) {
        return new Response("Bad request", { status: 400 });
      }

      let variant: MediaVariant = "rendered";
      if (segments.length === 2) {
        const rawVariant = safeDecodeURIComponent(segments[1] ?? "");
        if (!rawVariant || !isAllowedMediaVariant(rawVariant)) {
          return new Response("Bad request", { status: 400 });
        }
        variant = rawVariant;
      }

      const filePath = await libraryStore.resolveMediaFilePath(itemId, variant);
      if (!filePath) {
        return new Response("Not found", { status: 404 });
      }

      let fileStats: Awaited<ReturnType<typeof stat>>;
      try {
        fileStats = await stat(filePath);
      } catch {
        return new Response("Not found", { status: 404 });
      }

      if (!fileStats.isFile()) {
        return new Response("Not found", { status: 404 });
      }

      const totalBytes = fileStats.size;
      const etag = buildWeakEtag(totalBytes, fileStats.mtimeMs);
      const contentType = resolveMediaMimeType(filePath, variant);
      const rangeHeader = request.headers.get("range");

      if (!rangeHeader && request.headers.get("if-none-match") === etag) {
        return new Response(null, {
          status: 304,
          headers: {
            ETag: etag,
            "Accept-Ranges": "bytes",
            "Cache-Control": "no-cache",
          },
        });
      }

      const parsedRange = parseByteRangeHeader(rangeHeader, totalBytes);
      if (parsedRange.kind === "unsatisfiable") {
        return new Response(null, {
          status: 416,
          headers: {
            "Content-Range": `bytes */${totalBytes}`,
            "Accept-Ranges": "bytes",
            ETag: etag,
          },
        });
      }

      if (parsedRange.kind === "single") {
        const { start, end } = parsedRange.range;
        const contentLength = end - start + 1;
        const headers = {
          "Content-Type": contentType,
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes ${start}-${end}/${totalBytes}`,
          "Content-Length": String(contentLength),
          ETag: etag,
          "Cache-Control": "no-cache",
        };
        if (method === "HEAD") {
          return new Response(null, { status: 206, headers });
        }
        const stream = openStream(filePath, { start, end });
        const body = readStreamToWebStream(stream, request.signal);
        return new Response(body, { status: 206, headers });
      }

      const headers = {
        "Content-Type": contentType,
        "Accept-Ranges": "bytes",
        "Content-Length": String(totalBytes),
        ETag: etag,
        "Cache-Control": "no-cache",
      };
      if (method === "HEAD") {
        return new Response(null, { status: 200, headers });
      }
      if (totalBytes === 0) {
        return new Response(null, { status: 200, headers });
      }
      const stream = openStream(filePath);
      const body = readStreamToWebStream(stream, request.signal);
      return new Response(body, { status: 200, headers });
    }

    return new Response("Bad request", { status: 400 });
  };
}
