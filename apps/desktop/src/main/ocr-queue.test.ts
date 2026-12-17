import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { OcrResult } from "../shared/ipc";
import {
  BackgroundOcrQueue,
  isActiveRecordingPhase,
  selectOcrBackfillCandidates,
  type OcrBackfillCandidateItem,
} from "./ocr-queue";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await sleep(5);
  }
}

function okOcr(fullText: string): OcrResult {
  return {
    ok: true,
    engine: "macos-vision",
    fullText,
    lines: [],
  };
}

describe("BackgroundOcrQueue", () => {
  it("enforces strict concurrency=1, deduplicates itemIds, and reads PNG bytes lazily per item", async () => {
    let activeRecognizeCount = 0;
    let maxConcurrency = 0;
    const readOrder: string[] = [];
    const indexed: Array<{ itemId: string; fullText: string }> = [];

    const queue = new BackgroundOcrQueue({
      itemDelayMs: 0,
      backfillItemDelayMs: 0,
      readPngBytes: async (itemId) => {
        readOrder.push(itemId);
        // Should only read PNG right when processing this single item, never upfront for queued items
        assert.equal(activeRecognizeCount, 0);
        return Buffer.from(`png:${itemId}`);
      },
      recognize: async (pngBuffer) => {
        activeRecognizeCount += 1;
        maxConcurrency = Math.max(maxConcurrency, activeRecognizeCount);
        await sleep(15);
        activeRecognizeCount -= 1;
        return okOcr(`text:${pngBuffer.toString("utf8")}`);
      },
      onIndexed: (itemId, fullText) => {
        indexed.push({ itemId, fullText });
      },
    });

    try {
      assert.equal(queue.enqueue("item-1"), true);
      assert.equal(queue.enqueue("item-1"), false); // deduplicated
      assert.equal(queue.enqueue("item-2"), true);
      assert.equal(queue.enqueue("item-3"), true);
      assert.equal(queue.enqueue("item-2"), false); // deduplicated

      await waitFor(() => indexed.length === 3);

      assert.equal(maxConcurrency, 1);
      assert.deepEqual(readOrder, ["item-1", "item-2", "item-3"]);
      assert.deepEqual(indexed, [
        { itemId: "item-1", fullText: "text:png:item-1" },
        { itemId: "item-2", fullText: "text:png:item-2" },
        { itemId: "item-3", fullText: "text:png:item-3" },
      ]);
      assert.equal(queue.getPendingCount(), 0);
      assert.equal(queue.isRunning(), false);
    } finally {
      queue.dispose();
    }
  });

  it("pauses during active recording phases and resumes only after cooldown once idle", async () => {
    assert.equal(isActiveRecordingPhase("preparing"), true);
    assert.equal(isActiveRecordingPhase("selecting"), true);
    assert.equal(isActiveRecordingPhase("arranging"), true);
    assert.equal(isActiveRecordingPhase("countdown"), true);
    assert.equal(isActiveRecordingPhase("recording"), true);
    assert.equal(isActiveRecordingPhase("paused"), true);
    assert.equal(isActiveRecordingPhase("stopping"), true);
    assert.equal(isActiveRecordingPhase("finalizing"), true);
    assert.equal(isActiveRecordingPhase("idle"), false);
    assert.equal(isActiveRecordingPhase("failed"), false);

    const indexed: string[] = [];
    let isRecordingPredicate = false;

    const queue = new BackgroundOcrQueue({
      resumeCooldownMs: 60,
      itemDelayMs: 0,
      isPaused: () => isRecordingPredicate,
      readPngBytes: async (itemId) => Buffer.from(itemId),
      recognize: async (buf) => okOcr(buf.toString("utf8")),
      onIndexed: (itemId) => {
        indexed.push(itemId);
      },
    });

    try {
      queue.setRecordingPhase("recording");
      assert.equal(queue.isPaused(), true);
      queue.enqueue("rec-item-1");
      queue.enqueue("rec-item-2");

      await sleep(30);
      assert.deepEqual(indexed, []);
      assert.equal(queue.getPendingCount(), 2);

      // Returning to idle starts cooldown — items must NOT process immediately
      queue.setRecordingPhase("idle");
      assert.equal(queue.isPaused(), false);
      await sleep(20);
      assert.deepEqual(indexed, []);

      // Re-entering active recording during cooldown cancels resume
      queue.setRecordingPhase("countdown");
      await sleep(75);
      assert.deepEqual(indexed, []);

      // Back to idle and wait out cooldown
      queue.setRecordingPhase("idle");
      await waitFor(() => indexed.length === 2);
      assert.deepEqual(indexed, ["rec-item-1", "rec-item-2"]);

      // Also verify injected isPaused predicate blocks dequeue until resume()
      isRecordingPredicate = true;
      queue.enqueue("pred-item");
      await sleep(25);
      assert.deepEqual(indexed, ["rec-item-1", "rec-item-2"]);

      isRecordingPredicate = false;
      queue.resume(25);
      await waitFor(() => indexed.length === 3);
      assert.equal(indexed[2], "pred-item");
    } finally {
      queue.dispose();
    }
  });

  it("logs per-item OCR failures without stalling subsequent items or retrying bad items infinitely", async () => {
    const warnings: string[] = [];
    const errors: string[] = [];
    const attempts = new Map<string, number>();
    const indexed: string[] = [];

    const queue = new BackgroundOcrQueue({
      itemDelayMs: 0,
      logger: {
        warn: (msg) => warnings.push(msg),
        error: (msg) => errors.push(msg),
      },
      readPngBytes: async (itemId) => {
        attempts.set(itemId, (attempts.get(itemId) ?? 0) + 1);
        if (itemId === "missing-bytes") return null;
        if (itemId === "throw-read") throw new Error("disk EIO");
        return Buffer.from(itemId);
      },
      recognize: async (buf) => {
        const id = buf.toString("utf8");
        if (id === "ocr-error") {
          return {
            ok: false,
            engine: "macos-vision",
            fullText: "",
            lines: [],
            error: "corrupt png",
          };
        }
        if (id === "blank-image") {
          return okOcr("   ");
        }
        return okOcr(`indexed:${id}`);
      },
      onIndexed: (itemId) => {
        indexed.push(itemId);
      },
    });

    try {
      queue.enqueue("missing-bytes");
      queue.enqueue("throw-read");
      queue.enqueue("ocr-error");
      queue.enqueue("blank-image");
      queue.enqueue("healthy-item");

      await waitFor(() => indexed.includes("healthy-item") && !queue.isRunning());

      assert.deepEqual(indexed, ["healthy-item"]);
      assert.equal(queue.hasFailed("missing-bytes"), true);
      assert.equal(queue.hasFailed("throw-read"), true);
      assert.equal(queue.hasFailed("ocr-error"), true);
      assert.equal(queue.hasFailed("blank-image"), false);
      assert.ok(warnings.some((m) => m.includes("missing-bytes")));
      assert.ok(warnings.some((m) => m.includes("ocr-error") && m.includes("corrupt png")));
      assert.ok(errors.some((m) => m.includes("throw-read") && m.includes("disk EIO")));

      // Re-enqueuing failed items must be ignored (no infinite retry loop)
      assert.equal(queue.enqueue("ocr-error"), false);
      assert.equal(queue.enqueue("throw-read"), false);
      assert.equal(attempts.get("ocr-error"), 1);
      assert.equal(attempts.get("throw-read"), 1);
    } finally {
      queue.dispose();
    }
  });

  it("selects recent unindexed static images for lazy backfill (excluding video/GIF) and disposes cleanly", async () => {
    const libraryItems: OcrBackfillCandidateItem[] = [
      { id: "vid-1", mediaKind: "video" },
      { id: "gif-1", mediaKind: "gif" },
      { id: "img-indexed", mediaKind: "image", ocrText: "already indexed" },
      { id: "img-1", mediaKind: "image" },
      { id: "img-2" }, // legacy undefined mediaKind counts as static image
      { id: "img-3", mediaKind: "image", ocrText: "   " },
      { id: "img-4", mediaKind: "image" },
    ];
    assert.deepEqual(selectOcrBackfillCandidates(libraryItems, 2), ["img-1", "img-2"]);
    assert.deepEqual(selectOcrBackfillCandidates(libraryItems, 20), [
      "img-1",
      "img-2",
      "img-3",
      "img-4",
    ]);

    const indexed: string[] = [];
    const queue = new BackgroundOcrQueue({
      backfillDelayMs: 30,
      itemDelayMs: 0,
      backfillItemDelayMs: 0,
      readPngBytes: async (itemId) => Buffer.from(itemId),
      recognize: async (buf) => okOcr(`text:${buf.toString("utf8")}`),
      onIndexed: (itemId) => {
        indexed.push(itemId);
      },
    });

    try {
      queue.scheduleBackfill(() => selectOcrBackfillCandidates(libraryItems, 2));
      await sleep(10);
      assert.deepEqual(indexed, []);
      await waitFor(() => indexed.length === 2);
      assert.deepEqual(indexed, ["img-1", "img-2"]);
    } finally {
      queue.dispose();
    }

    // Verify dispose() cancels pending backfill timer and stops in-flight persistence
    const afterDisposeIndexed: string[] = [];
    let releaseInFlight: (() => void) | null = null;
    const disposableQueue = new BackgroundOcrQueue({
      backfillDelayMs: 40,
      itemDelayMs: 0,
      readPngBytes: async (itemId) => Buffer.from(itemId),
      recognize: async () =>
        new Promise<OcrResult>((resolve) => {
          releaseInFlight = () => resolve(okOcr("late-result"));
        }),
      onIndexed: (itemId) => {
        afterDisposeIndexed.push(itemId);
      },
    });

    disposableQueue.scheduleBackfill(() => ["backfill-cancelled"]);
    disposableQueue.enqueue("in-flight-item");
    await waitFor(() => releaseInFlight !== null);

    disposableQueue.dispose();
    assert.equal(disposableQueue.isDisposed(), true);
    assert.equal(disposableQueue.enqueue("after-dispose"), false);
    (releaseInFlight as (() => void) | null)?.();
    await sleep(60);
    assert.deepEqual(afterDisposeIndexed, []);
  });

  it("cancels queued or in-flight items cleanly when deleted or indexed interactively", async () => {
    const indexed: string[] = [];
    let releaseFirst: (() => void) | null = null;

    const queue = new BackgroundOcrQueue({
      itemDelayMs: 0,
      readPngBytes: async (itemId) => Buffer.from(itemId),
      recognize: async (buf) => {
        const id = buf.toString("utf8");
        if (id === "first") {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return okOcr(`ok:${id}`);
      },
      onIndexed: (itemId) => {
        indexed.push(itemId);
      },
    });

    try {
      queue.enqueue("first");
      queue.enqueue("second");
      queue.enqueue("third");
      await waitFor(() => releaseFirst !== null);

      assert.equal(queue.cancel("first"), true);
      assert.equal(queue.cancel("second"), true);
      (releaseFirst as (() => void) | null)?.();

      await waitFor(() => indexed.includes("third") && !queue.isRunning());
      assert.deepEqual(indexed, ["third"]);
    } finally {
      queue.dispose();
    }
  });

  it("allows immediate re-enqueue (and backfill) while a cancelled in-flight run for the same item is still settling", async () => {
    let releaseFirst: (() => void) | null = null;
    let recognizeCount = 0;
    const indexed: Array<{ itemId: string; fullText: string }> = [];

    const queue = new BackgroundOcrQueue({
      itemDelayMs: 0,
      backfillItemDelayMs: 0,
      readPngBytes: async (itemId) => Buffer.from(`png-v${recognizeCount + 1}:${itemId}`),
      recognize: async (buf) => {
        recognizeCount += 1;
        const callNum = recognizeCount;
        if (callNum === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return okOcr(`text-v${callNum}:${buf.toString("utf8")}`);
      },
      onIndexed: (itemId, fullText) => {
        indexed.push({ itemId, fullText });
      },
    });

    try {
      assert.equal(queue.enqueue("item-1"), true);
      await waitFor(() => releaseFirst !== null);

      assert.equal(queue.cancel("item-1"), true);
      assert.equal(queue.enqueue("item-1"), true);
      // Duplicate re-enqueue while already queued still deduplicates
      assert.equal(queue.enqueue("item-1"), false);

      (releaseFirst as (() => void) | null)?.();
      await waitFor(() => indexed.length === 1 && !queue.isRunning());

      assert.equal(recognizeCount, 2);
      assert.deepEqual(indexed, [{ itemId: "item-1", fullText: "text-v2:png-v2:item-1" }]);
      assert.equal(queue.getPendingCount(), 0);
    } finally {
      queue.dispose();
    }
  });

  it("re-queues without calling recognize when paused mid-readPngBytes", async () => {
    let releaseRead: ((buf: Buffer) => void) | null = null;
    let recognizeCalls = 0;
    let recognizeStartedWhilePaused = false;
    const indexed: string[] = [];

    const queue = new BackgroundOcrQueue({
      itemDelayMs: 0,
      resumeCooldownMs: 30,
      readPngBytes: async (itemId) => {
        if (!releaseRead) {
          return new Promise<Buffer>((resolve) => {
            releaseRead = resolve;
          });
        }
        return Buffer.from(`after-resume:${itemId}`);
      },
      recognize: async (buf) => {
        recognizeCalls += 1;
        if (queue.isPaused()) {
          recognizeStartedWhilePaused = true;
        }
        return okOcr(buf.toString("utf8"));
      },
      onIndexed: (itemId) => {
        indexed.push(itemId);
      },
    });

    try {
      queue.enqueue("item-1");
      await waitFor(() => releaseRead !== null);

      queue.setRecordingPhase("recording");
      assert.equal(queue.isPaused(), true);
      (releaseRead as ((buf: Buffer) => void) | null)?.(Buffer.from("during-recording"));
      await sleep(30);

      assert.equal(recognizeCalls, 0);
      assert.equal(recognizeStartedWhilePaused, false);
      assert.equal(queue.getPendingCount(), 1);
      assert.deepEqual(indexed, []);

      queue.setRecordingPhase("idle");
      await waitFor(() => indexed.length === 1 && !queue.isRunning());
      assert.equal(recognizeCalls, 1);
      assert.deepEqual(indexed, ["item-1"]);
    } finally {
      queue.dispose();
    }
  });

  it("does not poison failedItemIds or log errors when a cancelled in-flight run rejects", async () => {
    let rejectInFlight: ((err: Error) => void) | null = null;
    const errors: string[] = [];
    const indexed: string[] = [];
    let attempt = 0;

    const queue = new BackgroundOcrQueue({
      itemDelayMs: 0,
      logger: {
        warn: () => {},
        error: (msg) => errors.push(msg),
      },
      readPngBytes: async (itemId) => Buffer.from(itemId),
      recognize: async (buf) => {
        attempt += 1;
        if (attempt === 1) {
          return new Promise<OcrResult>((_resolve, reject) => {
            rejectInFlight = reject;
          });
        }
        return okOcr(`ok:${buf.toString("utf8")}`);
      },
      onIndexed: (itemId) => {
        indexed.push(itemId);
      },
    });

    try {
      queue.enqueue("deleted-item");
      await waitFor(() => rejectInFlight !== null);

      assert.equal(queue.cancel("deleted-item"), true);
      (rejectInFlight as ((err: Error) => void) | null)?.(new Error("ENOENT: file removed"));
      await waitFor(() => !queue.isRunning());

      assert.equal(queue.hasFailed("deleted-item"), false);
      assert.deepEqual(errors, []);
      assert.equal(queue.enqueue("deleted-item"), true);
      await waitFor(() => indexed.includes("deleted-item") && !queue.isRunning());
    } finally {
      queue.dispose();
    }
  });

  it("drains after cooldown when setRecordingPhase('idle') precedes isPaused predicate clearing, and still enforces cooldown when predicate stays paused longer", async () => {
    // Part A: predicate flips right after setRecordingPhase("idle")
    {
      let predicatePaused = true;
      const indexedAt: number[] = [];
      const startMs = Date.now();

      const queue = new BackgroundOcrQueue({
        resumeCooldownMs: 80,
        itemDelayMs: 0,
        isPaused: () => predicatePaused,
        readPngBytes: async (id) => Buffer.from(id),
        recognize: async (buf) => okOcr(buf.toString("utf8")),
        onIndexed: () => {
          indexedAt.push(Date.now() - startMs);
        },
      });

      try {
        queue.setRecordingPhase("recording");
        queue.enqueue("item-a");
        queue.setRecordingPhase("idle");
        predicatePaused = false;

        await waitFor(() => indexedAt.length === 1, 500);
        assert.ok(
          indexedAt[0]! >= 65,
          `Expected resume cooldown before draining, got ${indexedAt[0]}ms`,
        );
      } finally {
        queue.dispose();
      }
    }

    // Part B: predicate stays paused past initial cooldown; subsequent idle/enqueue MUST still apply cooldown
    {
      let predicatePaused = true;
      const indexedAt: number[] = [];

      const queue = new BackgroundOcrQueue({
        resumeCooldownMs: 80,
        itemDelayMs: 0,
        isPaused: () => predicatePaused,
        readPngBytes: async (id) => Buffer.from(id),
        recognize: async (buf) => okOcr(buf.toString("utf8")),
        onIndexed: () => {
          indexedAt.push(Date.now());
        },
      });

      try {
        queue.setRecordingPhase("recording");
        queue.enqueue("item-b");
        queue.setRecordingPhase("idle");

        await sleep(110);
        assert.deepEqual(indexedAt, []);

        predicatePaused = false;
        const triggerMs = Date.now();
        queue.setRecordingPhase("idle");
        await sleep(30);
        assert.deepEqual(indexedAt, [], "Must not bypass resume cooldown on second idle signal");

        await waitFor(() => indexedAt.length === 1, 500);
        assert.ok(
          indexedAt[0]! - triggerMs >= 65,
          `Expected >= 65ms cooldown after predicate cleared, got ${indexedAt[0]! - triggerMs}ms`,
        );
      } finally {
        queue.dispose();
      }
    }
  });

  it("ignores stale async scheduleBackfill collector completions superseded by a newer backfill or dispose", async () => {
    let releaseFirstCollector: ((ids: string[]) => void) | null = null;
    const indexed: string[] = [];

    const queue = new BackgroundOcrQueue({
      itemDelayMs: 0,
      backfillItemDelayMs: 0,
      readPngBytes: async (id) => Buffer.from(id),
      recognize: async (buf) => okOcr(buf.toString("utf8")),
      onIndexed: (id) => {
        indexed.push(id);
      },
    });

    try {
      queue.scheduleBackfill(
        () =>
          new Promise<string[]>((resolve) => {
            releaseFirstCollector = resolve;
          }),
        0,
      );
      await waitFor(() => releaseFirstCollector !== null);

      queue.scheduleBackfill(() => ["fresh-item"], 15);
      (releaseFirstCollector as ((ids: string[]) => void) | null)?.(["stale-superseded-item"]);

      await waitFor(() => indexed.includes("fresh-item") && !queue.isRunning());
      await sleep(30);
      assert.deepEqual(indexed, ["fresh-item"]);
    } finally {
      queue.dispose();
    }
  });
});
