import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { addCutSegment, setVideoMuted, setVideoTrim } from "@snap/core";
import { CaptureLibraryStore } from "../storage";

const DAY_MS = 24 * 60 * 60 * 1000;

async function writeDummyVideoFiles(
  dir: string,
  name: string,
  sizeBytes: number,
): Promise<{ readonly videoPath: string; readonly posterPath: string }> {
  const videoPath = join(dir, `${name}.mp4`);
  const posterPath = join(dir, `${name}.jpg`);
  await writeFile(videoPath, Buffer.alloc(sizeBytes, 0x2a));
  await writeFile(posterPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  return { videoPath, posterPath };
}

function makePngHeader(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

describe("CaptureLibraryStore v2 (videos, refCount locks, independent LRU, staging, Disk Guard)", () => {
  it("migrates v1 index.json to v2 and validates images via rendered.png and videos via raw.mp4", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-storage-v1-"));
    try {
      const legacyImageId = "legacy-img-1";
      const videoItemId = "vid-1";
      const missingVideoId = "vid-missing";

      await mkdir(join(workDir, "captures", legacyImageId), { recursive: true });
      await writeFile(join(workDir, "captures", legacyImageId, "rendered.png"), Buffer.from("png"));
      await mkdir(join(workDir, "captures", videoItemId), { recursive: true });
      await writeFile(join(workDir, "captures", videoItemId, "raw.mp4"), Buffer.from("mp4data"));
      await mkdir(join(workDir, "captures", missingVideoId), { recursive: true });

      const v1Index = {
        version: 1,
        items: [
          {
            id: legacyImageId,
            createdAt: "2026-12-10T00:00:00.000Z",
            updatedAt: "2026-12-10T00:00:00.000Z",
            width: 800,
            height: 600,
            scaleFactor: 2,
            byteSize: 3,
            imageUrl: "snap-media://item/legacy-img-1",
            rawImageUrl: "snap-media://item/legacy-img-1/raw",
            savedPath: null,
            starred: false,
            hasAnnotations: false,
            burnedInRedactions: false,
            tags: [],
          },
          {
            id: videoItemId,
            createdAt: "2026-12-11T00:00:00.000Z",
            updatedAt: "2026-12-11T00:00:00.000Z",
            width: 1280,
            height: 720,
            scaleFactor: 2,
            byteSize: 7,
            imageUrl: "snap-media://item/vid-1/poster",
            rawImageUrl: "snap-media://item/vid-1/poster",
            savedPath: null,
            starred: false,
            hasAnnotations: false,
            burnedInRedactions: false,
            tags: [],
            mediaKind: "video",
            durationMs: 4200,
          },
          {
            id: missingVideoId,
            createdAt: "2026-12-11T00:00:00.000Z",
            updatedAt: "2026-12-11T00:00:00.000Z",
            width: 1280,
            height: 720,
            scaleFactor: 1,
            byteSize: 10,
            imageUrl: "",
            rawImageUrl: "",
            savedPath: null,
            starred: false,
            hasAnnotations: false,
            burnedInRedactions: false,
            tags: [],
            mediaKind: "video",
          },
        ],
      };

      await writeFile(join(workDir, "index.json"), JSON.stringify(v1Index, null, 2), "utf8");

      const store = new CaptureLibraryStore({
        baseDir: workDir,
        now: () => Date.parse("2026-12-12T00:00:00.000Z"),
      });
      await store.init();

      const items = store.listItems();
      assert.equal(items.length, 2);

      const migratedImg = store.getItem(legacyImageId);
      assert.ok(migratedImg);
      assert.equal(migratedImg.mediaKind, "image");

      const migratedVid = store.getItem(videoItemId);
      assert.ok(migratedVid);
      assert.equal(migratedVid.mediaKind, "video");
      assert.ok(migratedVid.mediaUrl?.includes(`/item/${videoItemId}/video`));
      assert.ok(migratedVid.posterUrl?.includes(`/item/${videoItemId}/poster`));

      assert.equal(store.getItem(missingVideoId), null);

      const persistedRaw = JSON.parse(await readFile(join(workDir, "index.json"), "utf8")) as {
        version: number;
      };
      assert.equal(persistedRaw.version, 2);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("enforces independent recording LRU quota while strictly skipping refCount > 0 and starred items", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-storage-lru-"));
    const srcDir = await mkdtemp(join(tmpdir(), "snap-storage-src-"));
    try {
      let currentNow = Date.parse("2026-12-01T00:00:00.000Z");
      const store = new CaptureLibraryStore({
        baseDir: workDir,
        maxAgeDays: 30,
        maxItems: 500,
        recordingMaxAgeDays: 7,
        recordingMaxBytes: 1000,
        now: () => currentNow,
      });
      await store.init();

      // Create an image item that must remain unaffected by recording quota
      const img = await store.createItem({
        pngBuffer: Buffer.alloc(2048, 0x11),
        width: 400,
        height: 300,
        scaleFactor: 1,
        savedPath: null,
      });

      // Video 1 (oldest, 400B) — LOCKED with acquireItemRef
      currentNow += 1000;
      const f1 = await writeDummyVideoFiles(srcDir, "v1", 400);
      const v1 = await store.createVideoItem({
        sourceVideoPath: f1.videoPath,
        sourcePosterPath: f1.posterPath,
        width: 640,
        height: 360,
        durationMs: 2000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      assert.equal(store.acquireItemRef(v1.id), 1);

      // Video 2 (second oldest, 400B) — STARRED (never evicted)
      currentNow += 1000;
      const f2 = await writeDummyVideoFiles(srcDir, "v2", 400);
      const v2 = await store.createVideoItem({
        sourceVideoPath: f2.videoPath,
        sourcePosterPath: f2.posterPath,
        width: 640,
        height: 360,
        durationMs: 2000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      await store.toggleStar(v2.id);

      // Video 3 (third oldest, 400B) — unlocked, unstarred (eviction candidate)
      currentNow += 1000;
      const f3 = await writeDummyVideoFiles(srcDir, "v3", 400);
      const v3 = await store.createVideoItem({
        sourceVideoPath: f3.videoPath,
        sourcePosterPath: f3.posterPath,
        width: 640,
        height: 360,
        durationMs: 2000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });

      // Video 4 (newest, 500B) — pushes non-starred pool (v1:400 + v3:400 + v4:500 = 1300 > 1000)
      currentNow += 1000;
      const f4 = await writeDummyVideoFiles(srcDir, "v4", 500);
      const v4 = await store.createVideoItem({
        sourceVideoPath: f4.videoPath,
        sourcePosterPath: f4.posterPath,
        width: 640,
        height: 360,
        durationMs: 2000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });

      // v1 MUST survive (refCount = 1), v2 MUST survive (starred), v3 MUST be evicted, v4 survives, img survives
      assert.ok(store.getItem(img.id));
      assert.ok(store.getItem(v1.id));
      assert.ok(store.getItem(v2.id));
      assert.equal(store.getItem(v3.id), null);
      assert.ok(store.getItem(v4.id));

      // Release v1 lock and advance time past 7 days -> v1 and v4 expire, starred v2 and <30d img survive
      assert.equal(store.releaseItemRef(v1.id), 0);
      currentNow += 8 * DAY_MS;
      const pruned = await store.pruneRecordings();
      assert.equal(pruned.removedCount, 2);
      assert.equal(pruned.freedBytes, 900);
      assert.equal(store.getItem(v1.id), null);
      assert.equal(store.getItem(v4.id), null);
      assert.ok(store.getItem(v2.id));
      assert.ok(store.getItem(img.id));
    } finally {
      await rm(workDir, { recursive: true, force: true });
      await rm(srcDir, { recursive: true, force: true });
    }
  });

  it("persists VideoProjectDocument, tracks exported variants, staging recovery, and Disk Guard thresholds", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-storage-ops-"));
    const srcDir = await mkdtemp(join(tmpdir(), "snap-storage-ops-src-"));
    try {
      let fakeFreeBytes = 400 * 1024 * 1024; // 400 MB (<500MB refuse)
      const store = new CaptureLibraryStore({
        baseDir: workDir,
        statfsFn: async () => ({ bavail: fakeFreeBytes / 4096, bsize: 4096 }),
      });
      await store.init();

      // Disk Guard <500MB refuses start, <2GB warns, >=300MB does not force stop
      const disk400 = await store.checkDiskSpace();
      assert.equal(disk400.canStartRecording, false);
      assert.equal(disk400.lowSpaceWarning, true);
      assert.equal(disk400.mustForceStop, false);

      // Disk Guard <300MB triggers force stop
      fakeFreeBytes = 250 * 1024 * 1024;
      const disk250 = await store.checkDiskSpace();
      assert.equal(disk250.canStartRecording, false);
      assert.equal(disk250.mustForceStop, true);

      // Disk Guard 1.5GB allows start with warning
      fakeFreeBytes = 1500 * 1024 * 1024;
      const disk1500 = await store.checkDiskSpace();
      assert.equal(disk1500.canStartRecording, true);
      assert.equal(disk1500.lowSpaceWarning, true);
      assert.equal(disk1500.mustForceStop, false);

      // Create video item + edit video.json + record exported.gif
      const files = await writeDummyVideoFiles(srcDir, "demo", 1024);
      const created = await store.createVideoItem({
        sourceVideoPath: files.videoPath,
        sourcePosterPath: files.posterPath,
        width: 1280,
        height: 720,
        durationMs: 10_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: true,
        hasMicAudio: false,
      });

      const loaded = await store.getVideoDocument(created.id);
      assert.ok(loaded);
      assert.equal(loaded.document.version, 2);
      assert.equal(loaded.document.clips[0]?.sourceEndMs, 10_000);

      // Verify legacy v1 video.json on disk migrates losslessly to v2 on read
      const rawVideoFile = store.getVideoFilePath(created.id);
      assert.ok(rawVideoFile);
      const v1DocPath = join(rawVideoFile, "..", "video.json");
      await writeFile(
        v1DocPath,
        JSON.stringify({
          version: 1,
          source: loaded.document.source,
          trim: { startMs: 1000, endMs: 9000 },
          cutSegments: [{ startMs: 3000, endMs: 5000 }],
          audio: { mute: true },
          exportPreset: "mp4-pr-10mb",
        }),
      );
      const migratedV1 = await store.getVideoDocument(created.id);
      assert.ok(migratedV1);
      assert.equal(migratedV1.document.version, 2);
      assert.equal(migratedV1.document.clips.length, 2);
      assert.equal(migratedV1.document.clips[0]?.sourceStartMs, 1000);
      assert.equal(migratedV1.document.clips[0]?.sourceEndMs, 3000);
      assert.equal(migratedV1.document.clips[1]?.sourceStartMs, 5000);
      assert.equal(migratedV1.document.clips[1]?.sourceEndMs, 9000);
      assert.equal(migratedV1.document.audio.mute, true);

      const editedDoc = setVideoMuted(
        addCutSegment(setVideoTrim(loaded.document, { startMs: 1000, endMs: 9000 }), {
          startMs: 3000,
          endMs: 5000,
        }),
        true,
      );
      const savedItem = await store.saveVideoDocument(created.id, editedDoc);
      assert.ok(savedItem);
      assert.equal(savedItem.hasVideoEdits, true);

      const gifTemp = join(srcDir, "out.gif");
      await writeFile(gifTemp, Buffer.from("GIF89a..."));
      const recorded = await store.recordExportedVariant(created.id, gifTemp, {
        mediaKind: "gif",
        moveSource: true,
      });
      assert.ok(recorded);
      assert.equal(recorded.item.mediaKind, "gif");
      assert.ok(recorded.item.mediaUrl?.includes(`/item/${created.id}/exported?v=`));
      assert.equal(await store.resolveMediaFilePath(created.id, "exported"), recorded.exportedPath);
      assert.ok(store.getVideoFilePath(created.id)?.endsWith("raw.mp4"));

      // Subsequent metadata mutations (e.g. toggleStar) must keep GIF mediaUrl on /exported
      const starredGif = await store.toggleStar(created.id);
      assert.ok(starredGif?.mediaUrl?.includes(`/item/${created.id}/exported?v=`));

      // Creating a GIF item directly with sourceExportedPath also resolves mediaUrl to /exported
      const gifSrcFiles = await writeDummyVideoFiles(srcDir, "gif-direct", 512);
      const gifExportedSrc = join(srcDir, "direct.gif");
      await writeFile(gifExportedSrc, Buffer.from("GIF89aDIRECT"));
      const directGif = await store.createVideoItem({
        mediaKind: "gif",
        sourceVideoPath: gifSrcFiles.videoPath,
        sourcePosterPath: gifSrcFiles.posterPath,
        sourceExportedPath: gifExportedSrc,
        width: 640,
        height: 360,
        durationMs: 3_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      assert.ok(directGif.mediaUrl?.includes(`/item/${directGif.id}/exported?v=`));
      assert.ok(store.getVideoFilePath(directGif.id)?.endsWith("raw.mp4"));

      // Reloading a fresh store from disk preserves GIF /exported mediaUrl
      const reloaded = new CaptureLibraryStore({ baseDir: workDir });
      await reloaded.init();
      assert.ok(
        reloaded.getItem(created.id)?.mediaUrl?.includes(`/item/${created.id}/exported?v=`),
      );
      assert.ok(
        reloaded.getItem(directGif.id)?.mediaUrl?.includes(`/item/${directGif.id}/exported?v=`),
      );

      // Storage stats report exact breakdown
      const stats = await store.getStorageStats();
      assert.equal(stats.recordingCount, 2);
      assert.equal(stats.recordingBytes, 1024 + Buffer.from("GIF89aDIRECT").byteLength);
      assert.equal(stats.diskLowWarning, true);

      // Staging session management & active session filtering
      const sActive = await store.createStagingSession("session-active");
      const sOrphan = await store.createStagingSession("session-orphan");
      await writeFile(sActive.rawVideoPath, Buffer.alloc(128, 1));
      await writeFile(sOrphan.rawVideoPath, Buffer.alloc(256, 2));

      const recoverable = await store.listRecoverableStagingDirs(new Set(["session-active"]));
      assert.equal(recoverable.length, 1);
      assert.equal(recoverable[0]?.id, "session-orphan");
      assert.equal(recoverable[0]?.byteSize, 256);

      assert.equal(await store.discardStagingSession("session-orphan"), true);
      const afterDiscard = await store.listRecoverableStagingDirs(new Set(["session-active"]));
      assert.equal(afterDiscard.length, 0);
    } finally {
      await rm(workDir, { recursive: true, force: true });
      await rm(srcDir, { recursive: true, force: true });
    }
  });

  it("heals @2x image items whose physical pixel dimensions were saved as logical size without touching valid Retina captures", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-storage-heal-"));
    try {
      const store = new CaptureLibraryStore({ baseDir: workDir });
      await store.init();

      // 1) Damaged extracted video frame: physical 1820x982 stored as logical 1820x982 @2x
      const broken = await store.createItem({
        pngBuffer: makePngHeader(1820, 982),
        width: 1820,
        height: 982,
        scaleFactor: 2,
        savedPath: null,
      });

      // 2) Valid Retina screenshot: physical 1886x850 stored as logical 943x425 @2x
      const valid = await store.createItem({
        pngBuffer: makePngHeader(1886, 850),
        width: 943,
        height: 425,
        scaleFactor: 2,
        savedPath: null,
      });

      // Reload from disk -> init() heals damaged item and leaves valid Retina screenshot untouched
      const reloaded = new CaptureLibraryStore({ baseDir: workDir });
      await reloaded.init();

      const healedSummary = reloaded.getItem(broken.id);
      assert.equal(healedSummary?.width, 910);
      assert.equal(healedSummary?.height, 491);
      assert.equal(healedSummary?.scaleFactor, 2);

      const healedDoc = await reloaded.getDocument(broken.id);
      assert.equal(healedDoc?.document.source.width, 910);
      assert.equal(healedDoc?.document.source.height, 491);
      assert.equal(healedDoc?.document.cropRect.width, 910);
      assert.equal(healedDoc?.document.cropRect.height, 491);

      const validSummary = reloaded.getItem(valid.id);
      assert.equal(validSummary?.width, 943);
      assert.equal(validSummary?.height, 425);
      assert.equal(validSummary?.scaleFactor, 2);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("preserves corrupt index.json backup, rebuilds items from disk, blocks locked deleteItem, and serializes concurrent mutations", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-storage-safety-"));
    try {
      const store = new CaptureLibraryStore({ baseDir: workDir });
      await store.init();

      const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
      const created = await store.createItem({
        pngBuffer: png,
        width: 320,
        height: 200,
        scaleFactor: 2,
        savedPath: null,
        appName: "Terminal",
      });

      // deleteItem removes from index immediately but defers physical directory deletion until refCount drops to 0
      const lockedItem = await store.createItem({
        pngBuffer: png,
        width: 320,
        height: 200,
        scaleFactor: 2,
        savedPath: null,
      });
      store.acquireItemRef(lockedItem.id);
      assert.equal(await store.deleteItem(lockedItem.id), true);
      assert.equal(store.getItem(lockedItem.id), null);
      const lockedDir = join(workDir, "captures", lockedItem.id);
      assert.equal((await import("node:fs")).existsSync(lockedDir), true);
      store.releaseItemRef(lockedItem.id);
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal((await import("node:fs")).existsSync(lockedDir), false);

      // Concurrent saveDocument + updateOcrText + toggleStar preserve all updates without clobbering
      const loaded = await store.getDocument(created.id);
      assert.ok(loaded);
      await Promise.all([
        store.saveDocument(created.id, loaded.document, png),
        store.updateOcrText(created.id, "hello ocr"),
        store.toggleStar(created.id),
      ]);
      const merged = store.getItem(created.id);
      assert.ok(merged);
      assert.equal(merged.ocrText, "hello ocr");
      assert.equal(merged.starred, true);

      // Corrupt index.json is backed up and items are rebuilt from captures/* instead of wiped
      await writeFile(join(workDir, "index.json"), "{corrupt json", "utf8");
      const recoveredStore = new CaptureLibraryStore({ baseDir: workDir });
      await recoveredStore.init();
      assert.ok(recoveredStore.getItem(created.id));
      const rootFiles = await (await import("node:fs/promises")).readdir(workDir);
      assert.ok(rootFiles.some((name) => name.startsWith("index.json.corrupt.")));

      // Rejects malformed SnapDocument on saveDocument
      const badSave = await recoveredStore.saveDocument(
        created.id,
        {} as unknown as typeof loaded.document,
        png,
      );
      assert.equal(badSave, null);

      // getImageFilePath never returns raw.mp4 for video assets
      const srcDir = await mkdtemp(join(tmpdir(), "snap-storage-safety-vid-"));
      try {
        const videoFiles = await writeDummyVideoFiles(srcDir, "v1", 256);
        const videoItem = await recoveredStore.createVideoItem({
          sourceVideoPath: videoFiles.videoPath,
          sourcePosterPath: videoFiles.posterPath,
          width: 640,
          height: 360,
          durationMs: 2_000,
          fps: 30,
          codec: "h264",
          hasSystemAudio: false,
          hasMicAudio: false,
        });
        assert.equal(recoveredStore.getImageFilePath(videoItem.id, "raw"), null);
      } finally {
        await rm(srcDir, { recursive: true, force: true });
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });
});
