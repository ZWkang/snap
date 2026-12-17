import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { DEFAULT_APP_PREFERENCES } from "@snap/core";
import { FileAppPreferencesStore, MemoryAppPreferencesStore } from "./app-preferences";

const tempDirs: string[] = [];

async function createTempFilePath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "snap-app-prefs-"));
  tempDirs.push(dir);
  return join(dir, "app-preferences.json");
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("FileAppPreferencesStore", () => {
  it("falls back to defaults when file does not exist or contains corrupt JSON", async () => {
    const filePath = await createTempFilePath();
    const store = new FileAppPreferencesStore(filePath);
    assert.deepEqual(await store.load(), DEFAULT_APP_PREFERENCES);

    await writeFile(filePath, "{broken-json", "utf8");
    const reloadStore = new FileAppPreferencesStore(filePath);
    assert.deepEqual(await reloadStore.load(), DEFAULT_APP_PREFERENCES);
  });

  it("persists updates atomically and reloads normalized preferences", async () => {
    const filePath = await createTempFilePath();
    const store = new FileAppPreferencesStore(filePath);
    await store.load();

    const updated = await store.update({
      theme: "dark",
      launchAtLogin: true,
      hotkeys: { record: "Alt+Shift+V" },
      defaultRedactStyle: "mosaic",
      enabledPrivacyCategories: ["api-key", "private-key"],
    });

    assert.equal(updated.theme, "dark");
    assert.equal(updated.hotkeys.record, "Alt+Shift+V");

    const reloaded = new FileAppPreferencesStore(filePath);
    const loaded = await reloaded.load();
    assert.deepEqual(loaded, updated);
  });

  it("supports MemoryAppPreferencesStore updates in tests", async () => {
    const mem = new MemoryAppPreferencesStore({ theme: "light" });
    assert.equal(mem.get().theme, "light");
    const next = await mem.update({ showPreviewChip: false });
    assert.equal(next.showPreviewChip, false);
    assert.equal(next.theme, "light");
  });
});
