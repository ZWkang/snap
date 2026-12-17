import { isVideoAsset, type MediaKind } from "@snap/core";
import type { OcrResult } from "../shared/ipc";

export const DEFAULT_OCR_RESUME_COOLDOWN_MS = 1_500;
export const DEFAULT_OCR_BACKFILL_DELAY_MS = 5_000;
export const DEFAULT_OCR_BACKFILL_LIMIT = 20;
export const DEFAULT_OCR_ITEM_DELAY_MS = 150;
export const DEFAULT_OCR_BACKFILL_ITEM_DELAY_MS = 500;

const ACTIVE_RECORDING_PHASES: ReadonlySet<string> = new Set([
  "selecting",
  "arranging",
  "preparing",
  "countdown",
  "recording",
  "paused",
  "stopping",
  "finalizing",
]);

export function isActiveRecordingPhase(phase: string): boolean {
  return ACTIVE_RECORDING_PHASES.has(phase);
}

export interface OcrBackfillCandidateItem {
  readonly id: string;
  readonly mediaKind?: MediaKind;
  readonly ocrText?: string;
}

export function selectOcrBackfillCandidates(
  items: readonly OcrBackfillCandidateItem[],
  limit: number = DEFAULT_OCR_BACKFILL_LIMIT,
): readonly string[] {
  if (limit <= 0) {
    return [];
  }
  const candidates: string[] = [];
  for (const item of items) {
    if (candidates.length >= limit) {
      break;
    }
    if (!item.id || isVideoAsset(item)) {
      continue;
    }
    if (typeof item.ocrText === "string" && item.ocrText.trim().length > 0) {
      continue;
    }
    candidates.push(item.id);
  }
  return candidates;
}

export interface BackgroundOcrLogger {
  readonly warn: (message: string) => void;
  readonly error: (message: string) => void;
}

export interface BackgroundOcrQueueOptions {
  readonly recognize: (pngBuffer: Buffer, mode: "smart" | "code") => Promise<OcrResult>;
  readonly readPngBytes: (itemId: string) => Promise<Buffer | null>;
  readonly onIndexed: (itemId: string, fullText: string) => Promise<void> | void;
  readonly isPaused?: () => boolean;
  readonly logger?: BackgroundOcrLogger;
  readonly resumeCooldownMs?: number;
  readonly backfillDelayMs?: number;
  readonly itemDelayMs?: number;
  readonly backfillItemDelayMs?: number;
}

const DEFAULT_LOGGER: BackgroundOcrLogger = {
  warn: (message) => console.warn(message),
  error: (message) => console.error(message),
};

export class BackgroundOcrQueue {
  private readonly recognize: BackgroundOcrQueueOptions["recognize"];
  private readonly readPngBytes: BackgroundOcrQueueOptions["readPngBytes"];
  private readonly onIndexed: BackgroundOcrQueueOptions["onIndexed"];
  private readonly isPausedPredicate: () => boolean;
  private readonly logger: BackgroundOcrLogger;
  private readonly resumeCooldownMs: number;
  private readonly backfillDelayMs: number;
  private readonly itemDelayMs: number;
  private readonly backfillItemDelayMs: number;

  private readonly normalQueue: string[] = [];
  private readonly backfillQueue: string[] = [];
  private readonly queuedIds = new Set<string>();
  private readonly failedItemIds = new Set<string>();

  private running = false;
  private activeItemId: string | null = null;
  private cancelledActiveItemId: string | null = null;
  private pausedByRecording = false;
  private pendingResumeCooldownMs: number | null = null;
  private backfillGeneration = 0;
  private disposed = false;

  private drainTimer: ReturnType<typeof setTimeout> | null = null;
  private resumeTimer: ReturnType<typeof setTimeout> | null = null;
  private backfillTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: BackgroundOcrQueueOptions) {
    this.recognize = options.recognize;
    this.readPngBytes = options.readPngBytes;
    this.onIndexed = options.onIndexed;
    this.isPausedPredicate = options.isPaused ?? (() => false);
    this.logger = options.logger ?? DEFAULT_LOGGER;
    this.resumeCooldownMs = Math.max(0, options.resumeCooldownMs ?? DEFAULT_OCR_RESUME_COOLDOWN_MS);
    this.backfillDelayMs = Math.max(0, options.backfillDelayMs ?? DEFAULT_OCR_BACKFILL_DELAY_MS);
    this.itemDelayMs = Math.max(0, options.itemDelayMs ?? DEFAULT_OCR_ITEM_DELAY_MS);
    this.backfillItemDelayMs = Math.max(
      0,
      options.backfillItemDelayMs ?? DEFAULT_OCR_BACKFILL_ITEM_DELAY_MS,
    );
  }

  enqueue(itemId: string): boolean {
    if (
      this.disposed ||
      !itemId ||
      (this.activeItemId === itemId && this.cancelledActiveItemId !== itemId) ||
      this.queuedIds.has(itemId) ||
      this.failedItemIds.has(itemId)
    ) {
      return false;
    }
    this.normalQueue.push(itemId);
    this.queuedIds.add(itemId);
    this.scheduleDrain(0);
    return true;
  }

  cancel(itemId: string): boolean {
    if (!itemId) {
      return false;
    }
    let removed = false;
    this.failedItemIds.delete(itemId);
    if (this.queuedIds.delete(itemId)) {
      const normalIdx = this.normalQueue.indexOf(itemId);
      if (normalIdx >= 0) {
        this.normalQueue.splice(normalIdx, 1);
      }
      const backfillIdx = this.backfillQueue.indexOf(itemId);
      if (backfillIdx >= 0) {
        this.backfillQueue.splice(backfillIdx, 1);
      }
      removed = true;
    }
    if (this.activeItemId === itemId) {
      this.cancelledActiveItemId = itemId;
      removed = true;
    }
    return removed;
  }

  setRecordingPhase(phase: string): void {
    this.setPaused(isActiveRecordingPhase(phase));
  }

  setPaused(paused: boolean): void {
    if (this.disposed) {
      return;
    }
    if (paused) {
      this.pausedByRecording = true;
      this.pendingResumeCooldownMs = null;
      this.clearDrainTimer();
      this.clearResumeTimer();
      return;
    }
    const wasPaused = this.pausedByRecording;
    this.pausedByRecording = false;
    if (wasPaused) {
      this.scheduleResumeCooldown(this.resumeCooldownMs);
    } else if (this.resumeTimer === null) {
      if (this.pendingResumeCooldownMs !== null) {
        this.scheduleResumeCooldown(this.pendingResumeCooldownMs);
      } else {
        this.scheduleDrain(0);
      }
    }
  }

  pause(): void {
    this.setPaused(true);
  }

  resume(cooldownMs?: number): void {
    if (this.disposed) {
      return;
    }
    this.pausedByRecording = false;
    this.scheduleResumeCooldown(cooldownMs ?? this.resumeCooldownMs);
  }

  scheduleBackfill(
    collectItemIds: () => readonly string[] | Promise<readonly string[]>,
    delayMs?: number,
  ): void {
    if (this.disposed) {
      return;
    }
    this.clearBackfillTimer();
    const generation = ++this.backfillGeneration;
    const waitMs = Math.max(0, delayMs ?? this.backfillDelayMs);
    this.backfillTimer = setTimeout(() => {
      this.backfillTimer = null;
      if (this.disposed || generation !== this.backfillGeneration) {
        return;
      }
      void Promise.resolve()
        .then(() => collectItemIds())
        .then((ids) => {
          if (this.disposed || generation !== this.backfillGeneration) {
            return;
          }
          let added = 0;
          for (const itemId of ids) {
            if (
              !itemId ||
              (this.activeItemId === itemId && this.cancelledActiveItemId !== itemId) ||
              this.queuedIds.has(itemId) ||
              this.failedItemIds.has(itemId)
            ) {
              continue;
            }
            this.backfillQueue.push(itemId);
            this.queuedIds.add(itemId);
            added += 1;
          }
          if (added > 0) {
            this.scheduleDrain(0);
          }
        })
        .catch((error: unknown) => {
          if (this.disposed || generation !== this.backfillGeneration) {
            return;
          }
          const message = error instanceof Error ? error.message : String(error);
          this.logger.error(`[ocr-queue] Failed to collect backfill items: ${message}`);
        });
    }, waitMs);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.backfillGeneration += 1;
    this.pendingResumeCooldownMs = null;
    this.clearDrainTimer();
    this.clearResumeTimer();
    this.clearBackfillTimer();
    this.normalQueue.length = 0;
    this.backfillQueue.length = 0;
    this.queuedIds.clear();
    this.failedItemIds.clear();
    if (this.activeItemId !== null) {
      this.cancelledActiveItemId = this.activeItemId;
    }
  }

  getPendingCount(): number {
    return this.normalQueue.length + this.backfillQueue.length;
  }

  isRunning(): boolean {
    return this.running;
  }

  isPaused(): boolean {
    return this.isEffectivelyPaused();
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  hasFailed(itemId: string): boolean {
    return this.failedItemIds.has(itemId);
  }

  private isEffectivelyPaused(): boolean {
    return this.pausedByRecording || this.isPausedPredicate();
  }

  private clearDrainTimer(): void {
    if (this.drainTimer !== null) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
  }

  private clearResumeTimer(): void {
    if (this.resumeTimer !== null) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = null;
    }
  }

  private clearBackfillTimer(): void {
    if (this.backfillTimer !== null) {
      clearTimeout(this.backfillTimer);
      this.backfillTimer = null;
    }
  }

  private scheduleResumeCooldown(cooldownMs: number): void {
    this.clearDrainTimer();
    this.clearResumeTimer();
    const normalizedCooldownMs = Math.max(0, cooldownMs);
    if (this.disposed || this.pausedByRecording) {
      return;
    }
    if (this.isPausedPredicate()) {
      this.pendingResumeCooldownMs = normalizedCooldownMs;
      this.resumeTimer = setTimeout(() => {
        this.resumeTimer = null;
        if (this.disposed || this.pausedByRecording || this.isPausedPredicate()) {
          return;
        }
        this.pendingResumeCooldownMs = null;
        this.scheduleDrain(0);
      }, normalizedCooldownMs);
      return;
    }
    this.pendingResumeCooldownMs = null;
    if (normalizedCooldownMs <= 0) {
      this.scheduleDrain(0);
      return;
    }
    this.resumeTimer = setTimeout(() => {
      this.resumeTimer = null;
      if (this.disposed || this.pausedByRecording) {
        return;
      }
      if (this.isPausedPredicate()) {
        this.pendingResumeCooldownMs = normalizedCooldownMs;
        return;
      }
      this.scheduleDrain(0);
    }, normalizedCooldownMs);
  }

  private scheduleDrain(delayMs: number): void {
    if (
      this.disposed ||
      this.running ||
      this.isEffectivelyPaused() ||
      this.resumeTimer !== null ||
      this.drainTimer !== null
    ) {
      return;
    }
    if (this.normalQueue.length === 0 && this.backfillQueue.length === 0) {
      return;
    }
    if (this.pendingResumeCooldownMs !== null) {
      this.scheduleResumeCooldown(this.pendingResumeCooldownMs);
      return;
    }
    this.drainTimer = setTimeout(
      () => {
        this.drainTimer = null;
        void this.drainOne();
      },
      Math.max(0, delayMs),
    );
  }

  private async drainOne(): Promise<void> {
    if (this.disposed || this.running || this.isEffectivelyPaused() || this.resumeTimer !== null) {
      return;
    }

    const fromNormalQueue = this.normalQueue.length > 0;
    const itemId = fromNormalQueue ? this.normalQueue.shift() : this.backfillQueue.shift();
    if (!itemId) {
      return;
    }
    this.queuedIds.delete(itemId);

    this.running = true;
    this.activeItemId = itemId;
    this.cancelledActiveItemId = null;

    try {
      const pngBuffer = await this.readPngBytes(itemId);
      if (this.disposed || this.cancelledActiveItemId === itemId) {
        return;
      }
      if (this.isEffectivelyPaused() || this.resumeTimer !== null) {
        if (!this.queuedIds.has(itemId)) {
          if (fromNormalQueue) {
            this.normalQueue.unshift(itemId);
          } else {
            this.backfillQueue.unshift(itemId);
          }
          this.queuedIds.add(itemId);
        }
        return;
      }
      if (!pngBuffer || pngBuffer.byteLength === 0) {
        this.failedItemIds.add(itemId);
        this.logger.warn(`[ocr-queue] Skipping OCR for item ${itemId}: PNG bytes unavailable`);
        return;
      }

      const result = await this.recognize(pngBuffer, "smart");
      if (this.disposed || this.cancelledActiveItemId === itemId) {
        return;
      }
      if (!result.ok) {
        this.failedItemIds.add(itemId);
        this.logger.warn(
          `[ocr-queue] OCR failed for item ${itemId} (engine=${result.engine}): ${result.error ?? "unknown error"}`,
        );
        return;
      }

      if (result.fullText.trim().length > 0) {
        await this.onIndexed(itemId, result.fullText);
      }
    } catch (error) {
      if (!this.disposed && this.cancelledActiveItemId !== itemId) {
        this.failedItemIds.add(itemId);
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error(`[ocr-queue] Unexpected OCR error for item ${itemId}: ${message}`);
      }
    } finally {
      this.running = false;
      this.activeItemId = null;
      this.cancelledActiveItemId = null;
      if (!this.disposed && !this.isEffectivelyPaused() && this.resumeTimer === null) {
        const nextDelay = this.normalQueue.length > 0 ? this.itemDelayMs : this.backfillItemDelayMs;
        this.scheduleDrain(nextDelay);
      }
    }
  }
}
