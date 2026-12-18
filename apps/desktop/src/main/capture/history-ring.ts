import type { Rect } from "@snap/core";

export interface HistoryDisplayFrame {
  readonly displayId: number;
  readonly buffer: Buffer;
  readonly mimeType: "image/bmp" | "image/png";
  readonly width: number;
  readonly height: number;
  readonly scaleFactor: number;
  readonly physicalWidth: number;
  readonly physicalHeight: number;
}

interface CaptureHistorySessionEntry {
  readonly sessionId: string;
  readonly capturedAt: number;
  readonly frames: ReadonlyMap<number, HistoryDisplayFrame>;
  readonly totalBytes: number;
  committedDisplayId: number | null;
  committedRect: Rect | null;
}

export interface HistoryReplayLookup {
  readonly offset: number;
  readonly totalCount: number;
  readonly capturedAt: number;
  readonly frame: HistoryDisplayFrame;
  readonly committedRect: Rect | null;
}

export interface CaptureHistoryRingOptions {
  readonly maxEntries?: number;
  readonly maxTotalBytes?: number;
}

const DEFAULT_MAX_ENTRIES = 6; // 1 current live session + up to 5 historical sessions
const DEFAULT_MAX_TOTAL_BYTES = 128 * 1024 * 1024; // 128 MB hard memory cap

export class CaptureHistoryRing {
  private readonly entries: CaptureHistorySessionEntry[] = [];
  private totalBytes = 0;
  private readonly maxEntries: number;
  private readonly maxTotalBytes: number;

  constructor(options: CaptureHistoryRingOptions = {}) {
    this.maxEntries = Math.max(2, Math.floor(options.maxEntries ?? DEFAULT_MAX_ENTRIES));
    this.maxTotalBytes = Math.max(
      1024 * 1024,
      Math.floor(options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES),
    );
  }

  pushSession(
    sessionId: string,
    frames: readonly HistoryDisplayFrame[],
    capturedAt = Date.now(),
  ): void {
    if (!sessionId || frames.length === 0) return;

    const existingIdx = this.entries.findIndex((e) => e.sessionId === sessionId);
    if (existingIdx !== -1) {
      const removed = this.entries.splice(existingIdx, 1)[0];
      if (removed) this.totalBytes -= removed.totalBytes;
    }

    const frameMap = new Map<number, HistoryDisplayFrame>();
    let entryBytes = 0;
    for (const frame of frames) {
      frameMap.set(frame.displayId, frame);
      entryBytes += frame.buffer.byteLength;
    }

    this.entries.push({
      sessionId,
      capturedAt,
      frames: frameMap,
      totalBytes: entryBytes,
      committedDisplayId: null,
      committedRect: null,
    });
    this.totalBytes += entryBytes;

    // Evict oldest entries while preserving at least the newest session if it fits or is sole entry
    while (
      this.entries.length > 1 &&
      (this.entries.length > this.maxEntries || this.totalBytes > this.maxTotalBytes)
    ) {
      const evicted = this.entries.shift();
      if (evicted) {
        this.totalBytes -= evicted.totalBytes;
      }
    }
  }

  recordCommittedSelection(sessionId: string, displayId: number, rect: Rect): void {
    const entry = this.entries.find((e) => e.sessionId === sessionId);
    if (!entry) return;
    entry.committedDisplayId = displayId;
    entry.committedRect = {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.max(1, Math.round(rect.width)),
      height: Math.max(1, Math.round(rect.height)),
    };
  }

  private listOlderForDisplay(
    currentSessionId: string,
    displayId: number,
  ): readonly CaptureHistorySessionEntry[] {
    const result: CaptureHistorySessionEntry[] = [];
    for (let i = this.entries.length - 1; i >= 0; i -= 1) {
      const entry = this.entries[i];
      if (!entry || entry.sessionId === currentSessionId) continue;
      if (entry.frames.has(displayId)) {
        result.push(entry);
      }
    }
    return result;
  }

  countOlderForDisplay(currentSessionId: string, displayId: number): number {
    return this.listOlderForDisplay(currentSessionId, displayId).length;
  }

  /**
   * Retrieves the `offset`-th older snapshot (1 = most recent previous session) for `displayId`.
   */
  getOlderSnapshot(
    currentSessionId: string,
    displayId: number,
    offset: number,
  ): HistoryReplayLookup | null {
    if (!Number.isInteger(offset) || offset < 1) return null;
    const older = this.listOlderForDisplay(currentSessionId, displayId);
    const totalCount = older.length;
    if (offset > totalCount) return null;
    const target = older[offset - 1];
    if (!target) return null;
    const frame = target.frames.get(displayId);
    if (!frame) return null;
    return {
      offset,
      totalCount,
      capturedAt: target.capturedAt,
      frame,
      committedRect: target.committedDisplayId === displayId ? target.committedRect : null,
    };
  }

  getTotalBytes(): number {
    return this.totalBytes;
  }

  clear(): void {
    this.entries.length = 0;
    this.totalBytes = 0;
  }
}
