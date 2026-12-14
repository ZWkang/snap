import { randomUUID } from "node:crypto";
import { protocol } from "electron";
import type { CaptureLibraryStore } from "./storage";

export const MEDIA_SCHEME = "snap-media";

export interface StoredFrame {
  readonly buffer: Buffer;
  readonly mimeType: string;
  readonly nonce: string;
}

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
}

export function registerMediaSchemePrivileges(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: MEDIA_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
      },
    },
  ]);
}

export function installMediaProtocol(
  sessionStore: SessionFrameStore,
  libraryStore: CaptureLibraryStore,
): void {
  protocol.handle(MEDIA_SCHEME, async (request) => {
    const url = new URL(request.url);
    const segments = url.pathname.split("/").filter(Boolean);

    if (url.hostname === "session" && segments.length === 3 && segments[1] === "display") {
      const sessionId = decodeURIComponent(segments[0] ?? "");
      const displayId = Number(segments[2]);
      const nonce = url.searchParams.get("t");
      const frame = sessionStore.getSessionFrame(sessionId, displayId, nonce);
      if (!frame) {
        return new Response("Not found", { status: 404 });
      }
      return new Response(new Uint8Array(frame.buffer), {
        status: 200,
        headers: {
          "Content-Type": frame.mimeType,
          "Cache-Control": "no-store",
        },
      });
    }

    if (
      url.hostname === "item" &&
      (segments.length === 1 || (segments.length === 2 && segments[1] === "raw"))
    ) {
      const itemId = decodeURIComponent(segments[0] ?? "");
      const variant = segments[1] === "raw" ? "raw" : "rendered";
      const pngBuffer = await libraryStore.readImageBuffer(itemId, variant);
      if (!pngBuffer) {
        return new Response("Not found", { status: 404 });
      }
      return new Response(new Uint8Array(pngBuffer), {
        status: 200,
        headers: {
          "Content-Type": "image/png",
          "Cache-Control": "no-store",
        },
      });
    }

    return new Response("Bad request", { status: 400 });
  });
}
