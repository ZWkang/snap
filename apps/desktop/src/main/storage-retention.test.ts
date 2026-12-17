import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { CaptureLibraryStore } from "./storage";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAADklEQVR4nGNgGAWjAAQAAAYAAT7q4rQAAAAASUVORK5CYII=",
  "base64",
);

describe("CaptureLibraryStore image retention policy", () => {
  it("supports maxAgeDays=0 (infinite age), runtime policy tightening, and starred protection", async () => {
    const dir = await mkdtemp(join(tmpdir(), "snap-retention-test-"));
    let clockMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    try {
      const store = new CaptureLibraryStore({
        baseDir: dir,
        maxAgeDays: 0,
        maxItems: 500,
        now: () => clockMs,
      });
      await store.init();

      const oldest = await store.createItem({
        pngBuffer: TINY_PNG,
        width: 100,
        height: 80,
        scaleFactor: 1,
        savedPath: null,
      });

      clockMs += 10 * 24 * 60 * 60 * 1000;
      const starredOld = await store.createItem({
        pngBuffer: TINY_PNG,
        width: 100,
        height: 80,
        scaleFactor: 1,
        savedPath: null,
      });
      await store.toggleStar(starredOld.id);

      clockMs += 30 * 24 * 60 * 60 * 1000; // now day 40: oldest is 40d old, starredOld is 30d old
      const recent1 = await store.createItem({
        pngBuffer: TINY_PNG,
        width: 100,
        height: 80,
        scaleFactor: 1,
        savedPath: null,
      });
      clockMs += 1000;
      const recent2 = await store.createItem({
        pngBuffer: TINY_PNG,
        width: 100,
        height: 80,
        scaleFactor: 1,
        savedPath: null,
      });

      // With maxAgeDays=0, even 40-day-old item is preserved
      assert.equal(store.listItems().length, 4);
      const statsInfinite = await store.getStorageStats();
      assert.equal(statsInfinite.imageRetentionDays, 0);
      assert.equal(statsInfinite.imageRetentionMaxItems, 500);

      // Tighten age to 7 days: removes oldest (40d old), keeps starredOld (starred) and recent1/2
      const agePrune = await store.updateImageRetentionPolicy({ maxAgeDays: 7 });
      assert.equal(agePrune.removedCount, 1);
      assert.deepEqual(agePrune.removedIds, [oldest.id]);
      assert.equal(store.getItem(oldest.id), null);
      assert.ok(store.getItem(starredOld.id));
      assert.ok(store.getItem(recent1.id));
      assert.ok(store.getItem(recent2.id));

      // Starred items do NOT count against non-starred maxItems (1 starred + 2 unstarred <= 2 unstarred cap)
      const noPruneAtTwo = await store.updateImageRetentionPolicy({ maxItems: 2 });
      assert.equal(noPruneAtTwo.removedCount, 0);
      assert.equal(store.listItems().length, 3);

      // Update recent1 so recent1 is newer in LRU (`updatedAt`) than recent2, then tighten cap to 1:
      // LRU eviction should remove recent2 (older updatedAt) and keep recent1 + starredOld
      clockMs += 5000;
      await store.updateSavedPath(recent1.id, "/tmp/recent1.png");
      const countPrune = await store.updateImageRetentionPolicy({ maxItems: 1 });
      assert.equal(countPrune.removedCount, 1);
      assert.deepEqual(countPrune.removedIds, [recent2.id]);
      assert.equal(store.getItem(recent2.id), null);
      assert.ok(store.getItem(starredOld.id));
      assert.ok(store.getItem(recent1.id));

      const statsTight = await store.getStorageStats();
      assert.equal(statsTight.imageRetentionDays, 7);
      assert.equal(statsTight.imageRetentionMaxItems, 1);

      // Reopen store with configureImageRetentionPolicy BEFORE init(): must preserve items beyond 30d default
      clockMs += 60 * 24 * 60 * 60 * 1000; // jump 60 days ahead
      const reopened = new CaptureLibraryStore({
        baseDir: dir,
        now: () => clockMs,
      });
      reopened.configureImageRetentionPolicy({ maxAgeDays: 0, maxItems: 1000 });
      await reopened.init();
      assert.ok(reopened.getItem(recent1.id));
      assert.ok(reopened.getItem(starredOld.id));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
