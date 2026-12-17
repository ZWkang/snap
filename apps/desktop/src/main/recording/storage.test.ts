import assert from "node:assert/strict";
import { chmodSync, existsSync } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { addCutSegment, createSnapDocument, setVideoMuted, setVideoTrim } from "@snap/core";
import { BackgroundOcrQueue } from "../ocr-queue";
import { CaptureLibraryStore, isValidVideoProjectDocument, probeDiscardMarker } from "../storage";
import { scaleSnapDocumentToLogical } from "../storage/fs-safety";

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

  it("closes Round-17 storage hardening: concurrent init, index-first rollback, unrecovered move preservation, hardlink/symlink staging guards, and exportedPresets persistence", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-storage-r17-"));
    const restorePerms: string[] = [];
    try {
      // 1) Concurrent init() shares in-flight reload and preserves live items if index.json becomes unreadable
      const initBase = join(workDir, "init-concurrent");
      const store = new CaptureLibraryStore({ baseDir: initBase, maxItems: 1 });
      await store.init();
      const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
      const firstImg = await store.createItem({
        pngBuffer: png,
        width: 320,
        height: 200,
        scaleFactor: 1,
        savedPath: null,
      });
      const indexPath = join(initBase, "index.json");
      await chmod(indexPath, 0o000);
      restorePerms.push(indexPath);
      await Promise.all([store.init(), store.init()]);
      assert.ok(
        store.getItem(firstImg.id),
        "Round-17: Unreadable reload MUST NOT wipe existing live items in memory",
      );
      await assert.rejects(
        () =>
          store.createItem({
            pngBuffer: png,
            width: 320,
            height: 200,
            scaleFactor: 1,
            savedPath: null,
          }),
        /拒绝覆盖 index\.json/,
      );
      await chmod(indexPath, 0o644);
      await store.init();
      assert.ok(store.getItem(firstImg.id));

      // 2) Durable index-first rollback for createItem, deleteItem, and pruneRecordings when persistIndex fails
      const rollbackBase = join(workDir, "rollback-base");
      const rbStore = new CaptureLibraryStore({
        baseDir: rollbackBase,
        maxItems: 1,
        recordingMaxBytes: 1_000_000,
      });
      await rbStore.init();
      const keptImg = await rbStore.createItem({
        pngBuffer: png,
        width: 200,
        height: 200,
        scaleFactor: 1,
        savedPath: null,
      });
      const vidSrcDir = join(workDir, "rb-vid-src");
      await mkdir(vidSrcDir, { recursive: true });
      const dummyVid = await writeDummyVideoFiles(vidSrcDir, "rb-v1", 4096);
      const keptVid = await rbStore.createVideoItem({
        sourceVideoPath: dummyVid.videoPath,
        sourcePosterPath: dummyVid.posterPath,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });

      // Make rollbackBase read-only so persistIndex() fails while captures/ stays readable/writable
      await chmod(rollbackBase, 0o555);
      restorePerms.push(rollbackBase);

      await assert.rejects(() =>
        rbStore.createItem({
          pngBuffer: png,
          width: 200,
          height: 200,
          scaleFactor: 1,
          savedPath: null,
        }),
      );
      assert.ok(
        rbStore.getItem(keptImg.id),
        "createItem persist failure MUST restore evicted item",
      );
      assert.equal(existsSync(join(rollbackBase, "captures", keptImg.id, "rendered.png")), true);

      await assert.rejects(() => rbStore.deleteItem(keptImg.id));
      assert.ok(
        rbStore.getItem(keptImg.id),
        "deleteItem persist failure MUST restore deleted item",
      );
      assert.equal(existsSync(join(rollbackBase, "captures", keptImg.id, "rendered.png")), true);

      await assert.rejects(() => rbStore.pruneRecordings({ targetBytes: 0 }));
      assert.ok(
        rbStore.getItem(keptVid.id),
        "pruneRecordings persist failure MUST restore pruned video item",
      );
      assert.equal(existsSync(join(rollbackBase, "captures", keptVid.id, "raw.mp4")), true);
      await chmod(rollbackBase, 0o755);

      // 3) createVideoItem rollback preserves un-restored moved files inside itemDir instead of deleting them
      const moveBase = join(workDir, "move-rollback-base");
      const moveSrcDir = join(workDir, "move-src-dir");
      await mkdir(moveSrcDir, { recursive: true });
      const soleRawPath = join(moveSrcDir, "raw.mp4");
      const soleExportPath = join(moveSrcDir, "exported.gif");
      await writeFile(soleRawPath, Buffer.from("SOLE-RAW-BYTES"));
      await writeFile(soleExportPath, Buffer.from("GIF89a-SOLE"));
      let createVideoNowCalls = 0;
      let armedMoveFailure = false;
      const moveStore = new CaptureLibraryStore({
        baseDir: moveBase,
        now: () => {
          createVideoNowCalls += 1;
          if (armedMoveFailure && createVideoNowCalls === 2) {
            // Triggered AFTER moveSource moved raw.mp4 & exported.gif into itemDir, BEFORE persistIndex()
            chmodSync(moveSrcDir, 0o555);
            chmodSync(moveBase, 0o555);
            restorePerms.push(moveSrcDir, moveBase);
          }
          return 1_700_000_000_000 + createVideoNowCalls * 1000;
        },
      });
      await moveStore.init();
      createVideoNowCalls = 0;
      armedMoveFailure = true;
      const moveItemId = "r17-preserved-item";
      await assert.rejects(
        () =>
          moveStore.createVideoItem({
            id: moveItemId,
            mediaKind: "gif",
            sourceVideoPath: soleRawPath,
            sourceExportedPath: soleExportPath,
            moveSource: true,
            width: 320,
            height: 240,
            durationMs: 1_500,
            fps: 15,
            codec: "h264",
            hasSystemAudio: false,
            hasMicAudio: false,
          }),
        /部分素材未能回迁至暂存区/,
      );
      await chmod(moveSrcDir, 0o755);
      await chmod(moveBase, 0o755);
      assert.equal(moveStore.getItem(moveItemId), null);
      const preservedRaw = join(moveBase, "captures", moveItemId, "raw.mp4");
      assert.equal(existsSync(preservedRaw), true, "Unrecovered sole raw.mp4 MUST remain intact");
      assert.equal((await readFile(preservedRaw)).toString("utf8"), "SOLE-RAW-BYTES");
      assert.equal(
        existsSync(join(moveBase, "captures", moveItemId, "video.json")),
        false,
        "Generated video.json MUST be cleaned up during partial rollback",
      );

      // 4) Hardlinked .discarded marker rejection, symlinked .staging / raw.mp4 rejection, and exportedPresets persistence
      const secBase = join(workDir, "sec-base");
      const secStore = new CaptureLibraryStore({ baseDir: secBase });
      await secStore.init();

      const staging = await secStore.createStagingSession("r17-hardlink-sess");
      const victimFile = join(workDir, "hardlink-victim.txt");
      await writeFile(victimFile, "KEEP-ME-INTACT", "utf8");
      const markerPath = join(staging.dirPath, ".discarded");
      await link(victimFile, markerPath);
      await secStore.markStagingDiscarded(staging.stagingId);
      assert.equal(
        await readFile(victimFile, "utf8"),
        "KEEP-ME-INTACT",
        "Round-17: writeStagingMarkerSafely MUST NEVER truncate/overwrite a hardlinked marker (nlink > 1)",
      );

      // Symlinked raw.mp4 inside staging dir MUST NOT be treated as recoverable
      const symStaging = await secStore.createStagingSession("r17-sym-raw-sess");
      await symlink(victimFile, symStaging.rawVideoPath);
      assert.equal(await secStore.resolveRecoverableStagingSource(symStaging.stagingId), null);

      // Symlinked .staging root MUST be rejected by createStagingSession
      const symRootBase = join(workDir, "sym-root-create");
      const extDir = join(workDir, "ext-staging-target");
      await mkdir(symRootBase, { recursive: true });
      await mkdir(extDir, { recursive: true });
      await symlink(extDir, join(symRootBase, ".staging"));
      const symRootStore = new CaptureLibraryStore({ baseDir: symRootBase });
      await assert.rejects(
        () => symRootStore.createStagingSession("bad-session"),
        /暂存根目录无效/,
      );

      // exportedPresets persists across recordExportedVariant -> reload -> invalidateExportedVariant
      const presetSrcDir = join(workDir, "preset-src");
      await mkdir(presetSrcDir, { recursive: true });
      const presetVid = await writeDummyVideoFiles(presetSrcDir, "preset-v1", 2048);
      const presetItem = await secStore.createVideoItem({
        sourceVideoPath: presetVid.videoPath,
        sourcePosterPath: presetVid.posterPath,
        moveSource: false,
        width: 1280,
        height: 720,
        durationMs: 3_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      const prExportFile = join(presetSrcDir, "pr-out.mp4");
      await writeFile(prExportFile, Buffer.from("PR-MP4-BYTES"));
      const recRes = await secStore.recordExportedVariant(presetItem.id, prExportFile, {
        mediaKind: "video",
        exportPreset: "mp4-pr-10mb",
        moveSource: false,
      });
      assert.ok(recRes);
      assert.equal(secStore.getExportedPreset(presetItem.id), "mp4-pr-10mb");

      const reloadedSec = new CaptureLibraryStore({ baseDir: secBase });
      await reloadedSec.init();
      assert.equal(
        reloadedSec.getExportedPreset(presetItem.id),
        "mp4-pr-10mb",
        "Round-17: exportedPresets MUST survive CaptureLibraryStore reload via index.json",
      );
      await reloadedSec.invalidateExportedVariant(presetItem.id);
      assert.equal(reloadedSec.getExportedPreset(presetItem.id), undefined);

      // 5) Storage isValidVideoProjectDocument rejects sub-1ms fractional spans that round to >= 1ms
      const baseSrc = {
        durationMs: 1_000,
        width: 640,
        height: 360,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
        byteSize: 512,
      };
      assert.equal(
        isValidVideoProjectDocument({
          version: 1,
          source: baseSrc,
          trim: { startMs: 0.4, endMs: 0.8 },
          cutSegments: [],
          audio: { mute: false },
          exportPreset: "mp4-original",
        }),
        false,
      );
      assert.equal(
        isValidVideoProjectDocument({
          version: 2,
          source: baseSrc,
          clips: [{ id: "c1", sourceStartMs: 0.4, sourceEndMs: 0.8, speed: 1, mute: false }],
          audio: { mute: false },
          globalEffects: {
            backdrop: { preset: "none", padding: 0, cornerRadius: 0, shadow: "none" },
            aspectRatio: "auto",
            cursor: { mode: "hidden", size: 1, smoothing: "none", clickRipple: false },
            autoZoom: { enabled: false, scale: 1.5, holdMs: 400 },
          },
          effects: [],
          exportPreset: "mp4-original",
        }),
        false,
      );
    } finally {
      for (const p of restorePerms) {
        await chmod(p, 0o755).catch(() => undefined);
      }
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("closes Round-18 storage transaction, prune-lock, invalid-structure index, and hardlinked marker regressions (P1-4, P1-5, P1-7, P1-8)", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-storage-r18-"));
    try {
      // 1) P1-4: Concurrent deleteItem("A") + failing deleteItem("B") MUST NOT commit B's removal in A's write
      const txBase = join(workDir, "r18-tx-base");
      const txStore = new CaptureLibraryStore({ baseDir: txBase });
      await txStore.init();
      const itemA = await txStore.createItem({
        width: 100,
        height: 100,
        scaleFactor: 1,
        savedPath: null,
        pngBuffer: Buffer.from("PNG-A"),
      });
      const itemB = await txStore.createItem({
        width: 100,
        height: 100,
        scaleFactor: 1,
        savedPath: null,
        pngBuffer: Buffer.from("PNG-B"),
      });

      const txInternal = txStore as unknown as {
        writeCurrentIndexToDisk: () => Promise<void>;
      };
      const origWriteDisk = txInternal.writeCurrentIndexToDisk.bind(txStore);
      let diskWriteCount = 0;
      txInternal.writeCurrentIndexToDisk = async () => {
        diskWriteCount += 1;
        if (diskWriteCount === 1) {
          await new Promise((resolve) => setTimeout(resolve, 15));
          return origWriteDisk();
        }
        const err = new Error("ENOSPC simulated index write failure") as NodeJS.ErrnoException;
        err.code = "ENOSPC";
        throw err;
      };

      const [resA, resB] = await Promise.allSettled([
        txStore.deleteItem(itemA.id),
        txStore.deleteItem(itemB.id),
      ]);
      assert.equal(resA.status, "fulfilled");
      assert.equal(resB.status, "rejected");
      assert.equal(txStore.getItem(itemA.id), null);
      assert.ok(txStore.getItem(itemB.id), "Failed delete B MUST remain in memory");

      const txReloaded = new CaptureLibraryStore({ baseDir: txBase });
      await txReloaded.init();
      assert.equal(txReloaded.getItem(itemA.id), null);
      assert.ok(
        txReloaded.getItem(itemB.id),
        "Round-18 P1-4: Failed concurrent delete B MUST survive reload instead of being committed by A",
      );

      // 2) P1-5: pruneRecordings MUST skip items currently holding an active itemLock (e.g. saveVideoDocument)
      const pruneBase = join(workDir, "r18-prune-lock");
      const pruneSrcDir = join(workDir, "r18-prune-src");
      await mkdir(pruneSrcDir, { recursive: true });
      const pruneStore = new CaptureLibraryStore({ baseDir: pruneBase });
      await pruneStore.init();
      const vidFiles = await writeDummyVideoFiles(pruneSrcDir, "locked-vid", 4096);
      const lockedItem = await pruneStore.createVideoItem({
        sourceVideoPath: vidFiles.videoPath,
        sourcePosterPath: vidFiles.posterPath,
        moveSource: false,
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      });
      const loadedDoc = await pruneStore.getVideoDocument(lockedItem.id);
      assert.ok(loadedDoc);

      let releaseLock!: () => void;
      let lockEntered!: () => void;
      const lockEnteredPromise = new Promise<void>((resolve) => {
        lockEntered = resolve;
      });
      const saveUnderLock = pruneStore.withItemLock(lockedItem.id, async (lockToken) => {
        lockEntered();
        await new Promise<void>((resolve) => {
          releaseLock = resolve;
        });
        return pruneStore.saveVideoDocument(
          lockedItem.id,
          { ...loadedDoc.document, exportPreset: "mp4-pr-10mb" },
          { lockToken },
        );
      });
      await lockEnteredPromise;

      const pruneRes = await pruneStore.pruneRecordings({ targetBytes: 0 });
      assert.equal(
        pruneRes.removedCount,
        0,
        "Round-18 P1-5: pruneRecordings MUST skip items with active itemLock",
      );
      releaseLock();
      const savedAfterPrune = await saveUnderLock;
      assert.ok(savedAfterPrune);
      assert.ok(pruneStore.getItem(lockedItem.id));
      assert.equal(existsSync(join(pruneBase, "captures", lockedItem.id, "raw.mp4")), true);

      // 3) P1-7: Syntactically valid JSON with invalid top-level structure ({"version":2,"items":null})
      // MUST enter corrupt-index backup + disk rebuild instead of wiping library to []
      const structBase = join(workDir, "r18-struct-corrupt");
      const structStore = new CaptureLibraryStore({ baseDir: structBase });
      await structStore.init();
      const keptItem = await structStore.createItem({
        width: 120,
        height: 80,
        scaleFactor: 1,
        savedPath: null,
        pngBuffer: Buffer.from("KEEP-STRUCTURE"),
      });
      await writeFile(
        join(structBase, "index.json"),
        JSON.stringify({ version: 2, items: null }),
        "utf8",
      );
      await structStore.init();
      assert.ok(
        structStore.getItem(keptItem.id),
        "Round-18 P1-7: Invalid index structure MUST rebuild existing capture from disk instead of wiping",
      );
      const reloadedStruct = new CaptureLibraryStore({ baseDir: structBase });
      await reloadedStruct.init();
      assert.ok(reloadedStruct.getItem(keptItem.id));

      // 4) P1-8: Hardlinked .discarded marker (nlink === 2) MUST NOT trigger deletion of valid staging media
      const hardlinkBase = join(workDir, "r18-hardlink-read");
      const hardlinkStore = new CaptureLibraryStore({ baseDir: hardlinkBase });
      await hardlinkStore.init();
      const hlStaging = await hardlinkStore.createStagingSession("r18-hl-keep");
      await writeFile(hlStaging.rawVideoPath, Buffer.from("VALID-STAGING-MEDIA"));
      const externalDecoy = join(workDir, "r18-hardlink-decoy.txt");
      await writeFile(externalDecoy, "1", "utf8");
      await link(externalDecoy, join(hlStaging.dirPath, ".discarded"));

      const listed = await hardlinkStore.listRecoverableStagingDirs();
      assert.equal(
        existsSync(hlStaging.rawVideoPath),
        true,
        "Round-18 P1-8: Hardlinked .discarded (nlink=2) MUST NOT delete valid raw.mp4",
      );
      assert.equal(
        listed.some((entry) => entry.id === hlStaging.stagingId),
        true,
        "Round-18 P1-8: Staging session with hardlinked .discarded MUST stay recoverable",
      );
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("closes Round-19 transactional export metadata, file+index rollback, all-invalid index rebuild & final lstat EIO (P1-5..P1-8)", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-storage-r19-"));
    try {
      // 1) P1-5: Concurrent deleteItem(A) paused on persistIndex + failing recordExportedVariant(B)
      // MUST NOT leak B's uncommitted hash/savedPath into A's flushed index.json!
      {
        const base = join(workDir, "p15-export-tx");
        const srcDir = join(workDir, "p15-src");
        await mkdir(srcDir, { recursive: true });
        const store = new CaptureLibraryStore({ baseDir: base });
        await store.init();
        const vidA = await writeDummyVideoFiles(srcDir, "a", 1024);
        const vidB = await writeDummyVideoFiles(srcDir, "b", 1024);
        const itemA = await store.createVideoItem({
          sourceVideoPath: vidA.videoPath,
          sourcePosterPath: vidA.posterPath,
          moveSource: false,
          width: 640,
          height: 360,
          durationMs: 2_000,
          fps: 30,
          codec: "h264",
          hasSystemAudio: false,
          hasMicAudio: false,
        });
        const itemB = await store.createVideoItem({
          sourceVideoPath: vidB.videoPath,
          sourcePosterPath: vidB.posterPath,
          moveSource: false,
          width: 640,
          height: 360,
          durationMs: 2_000,
          fps: 30,
          codec: "h264",
          hasSystemAudio: false,
          hasMicAudio: false,
        });
        const expOld = join(srcDir, "b-old.mp4");
        const expNew = join(srcDir, "b-new.mp4");
        await writeFile(expOld, Buffer.from("OLD_EXPORT_B_BYTES"));
        await writeFile(expNew, Buffer.from("NEW_EXPORT_B_BYTES"));
        await store.recordExportedVariant(itemB.id, expOld, {
          savedPath: "/saved/old-b.mp4",
          exportPreset: "mp4-original",
          documentDigest: "digest-old",
        });
        const oldHash = store.getExportedFileHash(itemB.id);
        assert.ok(oldHash);

        const origPersist = (
          store as unknown as { persistIndex: () => Promise<void> }
        ).persistIndex.bind(store);
        let persistCount = 0;
        let aEntered!: () => void;
        const aEnteredP = new Promise<void>((r) => {
          aEntered = r;
        });
        let releaseA!: () => void;
        const releaseAP = new Promise<void>((r) => {
          releaseA = r;
        });
        (store as unknown as { persistIndex: () => Promise<void> }).persistIndex = async () => {
          persistCount += 1;
          if (persistCount === 1) {
            aEntered();
            await releaseAP;
            return origPersist();
          }
          throw Object.assign(new Error("ENOSPC on B"), { code: "ENOSPC" });
        };

        const deleteAP = store.deleteItem(itemA.id);
        await aEnteredP;
        const recordBResultP = store
          .recordExportedVariant(itemB.id, expNew, {
            savedPath: "/saved/new-b.mp4",
            exportPreset: "mp4-pr-10mb",
            documentDigest: "digest-new",
          })
          .then(
            () => null,
            (err: unknown) => err,
          );
        await new Promise((r) => setTimeout(r, 20));
        releaseA();

        const [deletedA, recordBError] = await Promise.all([deleteAP, recordBResultP]);
        assert.equal(deletedA, true);
        assert.ok(recordBError instanceof Error);
        assert.match(recordBError.message, /ENOSPC on B/);

        const reloaded = new CaptureLibraryStore({ baseDir: base });
        await reloaded.init();
        assert.equal(reloaded.getItem(itemA.id), null, "Deleted item A MUST remain deleted");
        const reloadedB = reloaded.getItem(itemB.id);
        assert.ok(reloadedB);
        assert.equal(
          reloadedB.savedPath,
          "/saved/old-b.mp4",
          "Round-19 P1-5: Rolled-back B MUST preserve original savedPath on disk",
        );
        assert.equal(
          reloaded.getExportedFileHash(itemB.id),
          oldHash,
          "Round-19 P1-5: Rolled-back B MUST preserve original exportedFileHash in index.json",
        );
        assert.equal(
          reloaded.getExportedPreset(itemB.id),
          "mp4-original",
          "Round-19 P1-5: Rolled-back B MUST preserve original exportedPreset",
        );
        assert.equal(
          (await readFile(join(base, "captures", itemB.id, "exported.mp4"))).toString("utf8"),
          "OLD_EXPORT_B_BYTES",
          "Round-19 P1-5: Rolled-back B exported.mp4 bytes MUST stay original",
        );
      }

      // 2) P1-6: Index ENOSPC on saveVideoDocument, saveDocument, and burnInRedactions
      // MUST atomically restore on-disk files so files and index summary never diverge.
      {
        const base = join(workDir, "p16-file-rollback");
        const srcDir = join(workDir, "p16-src");
        await mkdir(srcDir, { recursive: true });
        const store = new CaptureLibraryStore({ baseDir: base });
        await store.init();

        const vid = await writeDummyVideoFiles(srcDir, "v16", 1024);
        const videoItem = await store.createVideoItem({
          sourceVideoPath: vid.videoPath,
          sourcePosterPath: vid.posterPath,
          moveSource: false,
          width: 640,
          height: 360,
          durationMs: 4_000,
          fps: 30,
          codec: "h264",
          hasSystemAudio: false,
          hasMicAudio: false,
        });
        const imgRawBytes = makePngHeader(320, 200);
        const imgItem = await store.createItem({
          width: 320,
          height: 200,
          scaleFactor: 1,
          savedPath: null,
          pngBuffer: imgRawBytes,
        });
        const origVideoDoc = (await store.getVideoDocument(videoItem.id, { strict: true }))!
          .document;
        const origImgDoc = (await store.getDocument(imgItem.id))!.document;

        const origPersist = (
          store as unknown as { persistIndex: () => Promise<void> }
        ).persistIndex.bind(store);
        (store as unknown as { persistIndex: () => Promise<void> }).persistIndex = async () => {
          throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
        };

        // 2a: saveVideoDocument with 1000ms trim -> fails -> video.json MUST roll back to sourceStartMs=0
        const trimmedDoc = setVideoTrim(origVideoDoc, { startMs: 1_000, endMs: 4_000 });
        await assert.rejects(() => store.saveVideoDocument(videoItem.id, trimmedDoc), /ENOSPC/);
        const afterVidRollback = await store.getVideoDocument(videoItem.id, { strict: true });
        assert.ok(afterVidRollback);
        assert.equal(afterVidRollback.item.hasVideoEdits, false);
        assert.equal(
          afterVidRollback.document.clips[0]!.sourceStartMs,
          0,
          "Round-19 P1-6: Rolled-back video.json MUST NOT retain edited sourceStartMs=1000",
        );

        // 2b: saveDocument -> fails -> scene.json & rendered.png MUST roll back
        const annotatedDocWithNode = {
          ...origImgDoc,
          nodes: {
            "r-1": {
              id: "r-1",
              type: "rect" as const,
              ink: "obsidian" as const,
              strokeWidth: 2,
              halo: false,
              rect: { x: 10, y: 10, width: 50, height: 40 },
              radius: 4,
              fillOpacity: 0,
            },
          },
          nodeOrder: ["r-1"],
        };
        await assert.rejects(
          () => store.saveDocument(imgItem.id, annotatedDocWithNode, Buffer.from("NEW_RENDERED")),
          /ENOSPC/,
        );
        assert.equal(store.getItem(imgItem.id)?.hasAnnotations, false);
        const afterImgDoc = await store.getDocument(imgItem.id);
        assert.equal(afterImgDoc?.document.nodeOrder.length, 0);
        assert.deepEqual(
          await readFile(join(base, "captures", imgItem.id, "rendered.png")),
          imgRawBytes,
          "Round-19 P1-6: Rolled-back rendered.png MUST match original bytes",
        );

        // 2c: burnInRedactions -> fails -> raw.png, rendered.png & scene.json MUST ALL roll back
        await assert.rejects(
          () => store.burnInRedactions(imgItem.id, origImgDoc, Buffer.from("BURNED_BYTES")),
          /ENOSPC/,
        );
        assert.equal(store.getItem(imgItem.id)?.burnedInRedactions, false);
        assert.deepEqual(
          await readFile(join(base, "captures", imgItem.id, "raw.png")),
          imgRawBytes,
          "Round-19 P1-6: Rolled-back raw.png MUST preserve original unburned bytes",
        );
        assert.deepEqual(
          await readFile(join(base, "captures", imgItem.id, "rendered.png")),
          imgRawBytes,
        );
        (store as unknown as { persistIndex: () => Promise<void> }).persistIndex = origPersist;
      }

      // 3) P1-7: All-invalid non-empty `items` arrays ([null] or [{"id":"x","width":0}]) MUST rebuild
      // existing captures from disk instead of wiping to [], while valid empty `items: []` stays empty.
      {
        const srcDir = join(workDir, "p17-src");
        await mkdir(srcDir, { recursive: true });
        const vid = await writeDummyVideoFiles(srcDir, "x-vid", 1024);

        for (const corruptCase of [
          { name: "array-of-null", payload: { version: 2, items: [null] } },
          { name: "all-corrupt-obj", payload: { version: 2, items: [{ id: "x", width: 0 }] } },
        ]) {
          const base = join(workDir, `p17-${corruptCase.name}`);
          const store = new CaptureLibraryStore({ baseDir: base });
          await store.init();
          const created = await store.createVideoItem({
            id: "x",
            sourceVideoPath: vid.videoPath,
            sourcePosterPath: vid.posterPath,
            moveSource: false,
            width: 640,
            height: 360,
            durationMs: 2_000,
            fps: 30,
            codec: "h264",
            hasSystemAudio: false,
            hasMicAudio: false,
          });
          assert.equal(created.id, "x");
          await writeFile(join(base, "index.json"), JSON.stringify(corruptCase.payload), "utf8");

          const rebuilt = new CaptureLibraryStore({ baseDir: base });
          await rebuilt.init();
          assert.ok(
            rebuilt.getItem("x"),
            `Round-19 P1-7 (${corruptCase.name}): All-invalid non-empty items array MUST rebuild x from disk`,
          );
        }

        // Valid empty items: [] MUST stay empty (not treat legitimate empty library as corrupt)
        const emptyBase = join(workDir, "p17-valid-empty");
        await mkdir(join(emptyBase, "captures", "orphan-x"), { recursive: true });
        await writeFile(join(emptyBase, "captures", "orphan-x", "raw.mp4"), Buffer.from("ORPHAN"));
        await writeFile(
          join(emptyBase, "index.json"),
          JSON.stringify({ version: 2, items: [] }),
          "utf8",
        );
        const emptyStore = new CaptureLibraryStore({ baseDir: emptyBase });
        await emptyStore.init();
        assert.equal(
          emptyStore.listItems().length,
          0,
          "Round-19 P1-7: Legitimate empty items: [] MUST stay empty",
        );
      }

      // 4) P1-8: Final lstat() throwing EIO inside probeDiscardMarker MUST return "unreadable-io" and
      // suppress discarded staging from both listRecoverableStagingDirs and resolveRecoverableStagingSource
      // WITHOUT deleting valid files; ENOENT returns "missing".
      {
        const base = join(workDir, "p18-eio");
        const initStore = new CaptureLibraryStore({ baseDir: base });
        await initStore.init();
        const staging = await initStore.createStagingSession("r19-eio-sess");
        await writeFile(staging.rawVideoPath, Buffer.from("DISCARDED_MEDIA_BYTES"));
        const markerPath = join(staging.dirPath, ".discarded");
        await writeFile(markerPath, "discarded\n", "utf8");

        let directCalls = 0;
        const eioProbe = await probeDiscardMarker(markerPath, (async (
          p: Parameters<typeof lstat>[0],
        ) => {
          directCalls += 1;
          if (directCalls === 2) {
            throw Object.assign(new Error("EIO"), { code: "EIO" });
          }
          return lstat(p);
        }) as typeof lstat);
        assert.equal(
          eioProbe,
          "unreadable-io",
          "Round-19 P1-8: Final lstat() EIO MUST return unreadable-io",
        );

        let enoentCalls = 0;
        const enoentProbe = await probeDiscardMarker(markerPath, (async (
          p: Parameters<typeof lstat>[0],
        ) => {
          enoentCalls += 1;
          if (enoentCalls === 2) {
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          }
          return lstat(p);
        }) as typeof lstat);
        assert.equal(enoentProbe, "missing");

        // End-to-end CaptureLibraryStore check with final lstat() EIO on .discarded
        const perPathCount = new Map<string, number>();
        const eioStore = new CaptureLibraryStore({
          baseDir: base,
          lstatFn: (async (p: Parameters<typeof lstat>[0]) => {
            const pStr = String(p);
            if (pStr === markerPath) {
              const count = (perPathCount.get(pStr) ?? 0) + 1;
              perPathCount.set(pStr, count);
              if (count % 2 === 0) {
                throw Object.assign(new Error("EIO"), { code: "EIO" });
              }
            }
            return lstat(p);
          }) as typeof lstat,
        });
        await eioStore.init();
        assert.equal(
          (await eioStore.listRecoverableStagingDirs()).length,
          0,
          "Round-19 P1-8: EIO on final .discarded lstat MUST keep discarded staging hidden from listing",
        );
        assert.equal(
          await eioStore.resolveRecoverableStagingSource(staging.stagingId),
          null,
          "Round-19 P1-8: EIO on final .discarded lstat MUST block direct recovery",
        );
        assert.equal(
          existsSync(staging.rawVideoPath),
          true,
          "Round-19 P1-8: unreadable-io MUST NOT delete staging media",
        );
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("purges pre-redaction ocrText on burnInRedactions and cleanly re-indexes redacted bytes without stale OCR writeback", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-burnin-ocr-"));
    try {
      const store = new CaptureLibraryStore({ baseDir: workDir });
      await store.init();

      const item = await store.createItem({
        pngBuffer: Buffer.from("PNG_WITH_SECRET_PASSWORD_12345"),
        width: 800,
        height: 600,
        scaleFactor: 2,
        savedPath: null,
        ocrText: "SECRET_PASSWORD_12345",
      });
      assert.equal(store.listItems("SECRET_PASSWORD_12345").length, 1);

      let releaseInFlight: (() => void) | null = null;
      let notifyInFlightStarted: (() => void) | null = null;
      const inFlightStarted = new Promise<void>((resolve) => {
        notifyInFlightStarted = resolve;
      });
      let recognizeCalls = 0;
      const queue = new BackgroundOcrQueue({
        itemDelayMs: 0,
        readPngBytes: async (itemId) =>
          (await store.readImageBuffer(itemId, "raw")) ??
          (await store.readImageBuffer(itemId, "rendered")),
        recognize: async (pngBuffer) => {
          recognizeCalls += 1;
          const call = recognizeCalls;
          if (call === 1) {
            await new Promise<void>((resolve) => {
              releaseInFlight = resolve;
              notifyInFlightStarted?.();
            });
          }
          const body = pngBuffer.toString("utf8");
          return {
            ok: true,
            engine: "macos-vision",
            fullText: body.includes("SECRET_PASSWORD_12345")
              ? "SECRET_PASSWORD_12345"
              : "PUBLIC_HEADER_ONLY",
            lines: [],
          };
        },
        onIndexed: async (itemId, fullText) => {
          await store.updateOcrText(itemId, fullText);
        },
      });

      try {
        // Start an in-flight OCR job reading the pre-redaction PNG
        queue.enqueue(item.id);
        await inFlightStarted;

        // Mirror IPC_CHANNELS.studioBurnInRedactions: cancel -> burnInRedactions -> cancel -> enqueue
        queue.cancel(item.id);
        const doc = (await store.getDocument(item.id))!.document;
        const burned = await store.burnInRedactions(
          item.id,
          doc,
          Buffer.from("PNG_REDACTED_PUBLIC_HEADER_ONLY"),
        );
        assert.ok(burned);
        assert.equal(burned.burnedInRedactions, true);
        assert.equal(burned.ocrText, undefined);
        assert.equal(store.getItem(item.id)?.ocrText, undefined);
        assert.deepEqual(store.listItems("SECRET_PASSWORD_12345"), []);

        // Reloading from disk MUST NOT resurrect purged ocrText
        const reloadedBeforeReindex = new CaptureLibraryStore({ baseDir: workDir });
        await reloadedBeforeReindex.init();
        assert.equal(reloadedBeforeReindex.getItem(item.id)?.ocrText, undefined);

        queue.cancel(item.id);
        assert.equal(queue.enqueue(item.id), true);

        // Settle the cancelled pre-redaction OCR job and wait for clean re-index of redacted PNG
        (releaseInFlight as (() => void) | null)?.();
        const deadline = Date.now() + 1_000;
        while (store.getItem(item.id)?.ocrText !== "PUBLIC_HEADER_ONLY") {
          if (Date.now() > deadline) {
            throw new Error("Timed out waiting for post-burn-in OCR re-index");
          }
          await new Promise((r) => setTimeout(r, 5));
        }

        assert.equal(recognizeCalls, 2);
        assert.deepEqual(store.listItems("SECRET_PASSWORD_12345"), []);
        assert.deepEqual(
          store.listItems("PUBLIC_HEADER_ONLY").map((i) => i.id),
          [item.id],
        );
      } finally {
        queue.dispose();
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("drops collapsed narrow cutouts instead of emitting invalid end <= start strips in scaleSnapDocumentToLogical", () => {
    const base = createSnapDocument("cutout-test", {
      width: 2000,
      height: 1000,
      scaleFactor: 2,
      colorSpace: "srgb",
    });
    const docWithMixedCutouts = {
      ...base,
      cutouts: [
        // 1px strip at 2x -> start=Math.round(101*0.5)=51, end=Math.round(102*0.5)=51 -> collapses and must be dropped
        {
          id: "narrow-v",
          axis: "vertical" as const,
          start: 101,
          end: 102,
          seamStyle: "torn" as const,
        },
        // Normal strip -> start=200, end=250 -> survives
        {
          id: "wide-h",
          axis: "horizontal" as const,
          start: 400,
          end: 500,
          seamStyle: "clean" as const,
        },
      ],
    };
    const scaledMixed = scaleSnapDocumentToLogical(docWithMixedCutouts, 1000, 500);
    assert.deepEqual(scaledMixed.cutouts, [
      { id: "wide-h", axis: "horizontal", start: 200, end: 250, seamStyle: "clean" },
    ]);

    // When all cutouts collapse, scaled document must NOT retain stale unscaled cutouts
    const docOnlyNarrow = {
      ...base,
      cutouts: [
        {
          id: "narrow-only",
          axis: "vertical" as const,
          start: 101,
          end: 102,
          seamStyle: "torn" as const,
        },
      ],
    };
    const scaledEmpty = scaleSnapDocumentToLogical(docOnlyNarrow, 1000, 500);
    assert.equal(scaledEmpty.cutouts, undefined);
  });
});
