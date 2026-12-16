import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  canDecodeAsDragIconBuffer,
  clampBoundsToWorkArea,
  clampHudRectToNearestDisplay,
  computeDefaultStandardBounds,
  computeFloatingReviewBounds,
  deferStandardBoundsRestoreState,
  enterReviewBoundsState,
  INITIAL_STUDIO_WINDOW_BOUNDS_STATE,
  isIsoBmffVideoHeader,
  isSafeRevealCandidatePath,
  normalizeStudioMediaVariant,
  resolveExistingRegularFile,
  resolveVideoMediaVariantPath,
  restoreStandardBoundsState,
} from "./studio-window-helpers";

describe("studio-window-helpers", () => {
  it("normalizes media drag/reveal variants to strict whitelist values only", () => {
    assert.equal(normalizeStudioMediaVariant("exported"), "exported");
    assert.equal(normalizeStudioMediaVariant("primary"), "primary");
    assert.equal(normalizeStudioMediaVariant(undefined), "primary");
    assert.equal(normalizeStudioMediaVariant(null), "primary");
    assert.equal(normalizeStudioMediaVariant("/etc/passwd"), "primary");
    assert.equal(normalizeStudioMediaVariant("../../.ssh/id_rsa"), "primary");
    assert.equal(normalizeStudioMediaVariant(42), "primary");
  });

  it("blocks ISO BMFF (MP4/MOV) ftyp payloads from being decoded as drag icons", () => {
    const mp4Header = Buffer.from([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
    ]);
    const jpegHeader = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
    ]);
    const pngHeader = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);

    assert.equal(isIsoBmffVideoHeader(mp4Header), true);
    assert.equal(canDecodeAsDragIconBuffer(mp4Header), false);
    assert.equal(canDecodeAsDragIconBuffer(Buffer.alloc(0)), false);
    assert.equal(canDecodeAsDragIconBuffer(null), false);
    assert.equal(canDecodeAsDragIconBuffer(undefined), false);

    assert.equal(isIsoBmffVideoHeader(jpegHeader), false);
    assert.equal(canDecodeAsDragIconBuffer(jpegHeader), true);
    assert.equal(isIsoBmffVideoHeader(pngHeader), false);
    assert.equal(canDecodeAsDragIconBuffer(pngHeader), true);
  });

  it("enforces reveal path whitelist: allows library/saved files and rejects traversal, symlinks, directories, and outside paths", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "snap-reveal-guard-"));
    try {
      const libraryDir = join(rootDir, "library");
      const itemDir = join(libraryDir, "captures", "item-1");
      const outsideDir = join(rootDir, "outside");
      await mkdir(itemDir, { recursive: true });
      await mkdir(outsideDir, { recursive: true });

      const libraryVideo = join(itemDir, "raw.mp4");
      const savedExport = join(outsideDir, "user-export.mp4");
      const secretFile = join(outsideDir, "secret.txt");
      const symlinkEscape = join(itemDir, "escape.mp4");

      await writeFile(libraryVideo, Buffer.from("video-bytes"));
      await writeFile(savedExport, Buffer.from("export-bytes"));
      await writeFile(secretFile, Buffer.from("top-secret"));
      await symlink(secretFile, symlinkEscape);

      const context = {
        libraryBaseDir: libraryDir,
        allowedSavedPaths: [savedExport],
      };

      // Allowed: regular file inside library dir, or explicitly registered saved/exported file
      assert.equal(await isSafeRevealCandidatePath(libraryVideo, context), true);
      assert.equal(await isSafeRevealCandidatePath(savedExport, context), true);

      // Rejected: arbitrary outside file, path traversal, symlink escape, directory, relative path, null byte, nonexistent
      assert.equal(await isSafeRevealCandidatePath(secretFile, context), false);
      assert.equal(
        await isSafeRevealCandidatePath(
          join(itemDir, "..", "..", "..", "outside", "secret.txt"),
          context,
        ),
        false,
      );
      assert.equal(await isSafeRevealCandidatePath(symlinkEscape, context), false);
      assert.equal(await isSafeRevealCandidatePath(itemDir, context), false);
      assert.equal(await isSafeRevealCandidatePath(libraryDir, context), false);
      assert.equal(await isSafeRevealCandidatePath("relative/raw.mp4", context), false);
      assert.equal(await isSafeRevealCandidatePath(`${libraryVideo}\0.png`, context), false);
      assert.equal(await isSafeRevealCandidatePath(join(itemDir, "missing.mp4"), context), false);
      assert.equal(await isSafeRevealCandidatePath("", context), false);
      assert.equal(await isSafeRevealCandidatePath(null, context), false);

      // resolveExistingRegularFile skips deleted/directory entries and falls back cleanly
      const resolvedFallback = await resolveExistingRegularFile([
        join(itemDir, "deleted-export.mp4"),
        itemDir,
        libraryVideo,
      ]);
      assert.equal(resolvedFallback, libraryVideo);
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  it("clamps computeFloatingReviewBounds strictly inside workArea across desktop, small, narrow, and multi-display geometries", () => {
    const cases = [
      { name: "desktop-1440x900", workArea: { x: 0, y: 25, width: 1440, height: 875 } },
      { name: "laptop-1280x720", workArea: { x: 0, y: 25, width: 1280, height: 695 } },
      { name: "small-800x600", workArea: { x: 0, y: 25, width: 800, height: 575 } },
      { name: "narrow-720x500", workArea: { x: 0, y: 0, width: 720, height: 500 } },
      { name: "secondary-left", workArea: { x: -1920, y: 25, width: 1920, height: 1055 } },
      { name: "secondary-right", workArea: { x: 1440, y: 0, width: 1600, height: 900 } },
    ] as const;

    for (const { name, workArea } of cases) {
      const bounds = computeFloatingReviewBounds(workArea);
      assert.ok(
        bounds.width <= workArea.width,
        `${name}: width ${bounds.width} > ${workArea.width}`,
      );
      assert.ok(
        bounds.height <= workArea.height,
        `${name}: height ${bounds.height} > ${workArea.height}`,
      );
      assert.ok(bounds.width <= 980, `${name}: width exceeds 980`);
      assert.ok(bounds.height <= 648, `${name}: height exceeds 648`);
      assert.ok(bounds.x >= workArea.x, `${name}: x ${bounds.x} < ${workArea.x}`);
      assert.ok(bounds.y >= workArea.y, `${name}: y ${bounds.y} < ${workArea.y}`);
      assert.ok(
        bounds.x + bounds.width <= workArea.x + workArea.width,
        `${name}: right edge overflows workArea`,
      );
      assert.ok(
        bounds.y + bounds.height <= workArea.y + workArea.height,
        `${name}: bottom edge overflows workArea`,
      );
    }

    // Desktop gets full 980x648 centered; narrow 720x500 clamps cleanly to 720x500
    assert.deepEqual(computeFloatingReviewBounds({ x: 0, y: 25, width: 1440, height: 875 }), {
      x: 230,
      y: 139,
      width: 980,
      height: 648,
    });
    assert.deepEqual(computeFloatingReviewBounds({ x: 0, y: 0, width: 720, height: 500 }), {
      x: 0,
      y: 0,
      width: 720,
      height: 500,
    });
  });

  it("clamps restored standard bounds onto available display workArea after monitor disconnect", () => {
    const offscreenSaved = { x: 2600, y: 200, width: 1180, height: 760 };
    const laptopWorkArea = { x: 0, y: 25, width: 1024, height: 640 };
    const clamped = clampBoundsToWorkArea(offscreenSaved, laptopWorkArea);
    assert.deepEqual(clamped, { x: 0, y: 25, width: 1024, height: 640 });

    const defaultBounds = computeDefaultStandardBounds(laptopWorkArea);
    assert.ok(defaultBounds.width <= laptopWorkArea.width);
    assert.ok(defaultBounds.height <= laptopWorkArea.height);
    assert.ok(defaultBounds.x >= laptopWorkArea.x);
    assert.ok(defaultBounds.y >= laptopWorkArea.y);
  });

  it("preserves savedStandardBounds across repeated review sessions, dismiss, close, and standard restore", () => {
    const standardBounds = { x: 120, y: 80, width: 1240, height: 800 };
    const reviewBounds = { x: 230, y: 139, width: 980, height: 648 };

    // 1. Standard -> Review saves standardBounds
    let state = enterReviewBoundsState(INITIAL_STUDIO_WINDOW_BOUNDS_STATE, standardBounds, true);
    assert.equal(state.mode, "review");
    assert.deepEqual(state.savedStandardBounds, standardBounds);
    assert.equal(state.pendingStandardBoundsRestore, false);

    // 2. Consecutive openRecordingReviewInStudio does NOT overwrite savedStandardBounds with reviewBounds
    state = enterReviewBoundsState(state, reviewBounds, true);
    assert.equal(state.mode, "review");
    assert.deepEqual(state.savedStandardBounds, standardBounds);

    // 3. Dismiss / Close defers standard bounds restore without losing savedStandardBounds
    state = deferStandardBoundsRestoreState(state);
    assert.equal(state.mode, "standard");
    assert.equal(state.pendingStandardBoundsRestore, true);
    assert.deepEqual(state.savedStandardBounds, standardBounds);

    // 4. Another recording review right after dismiss still MUST NOT overwrite savedStandardBounds with 980x648
    state = enterReviewBoundsState(state, reviewBounds, true);
    assert.equal(state.mode, "review");
    assert.deepEqual(state.savedStandardBounds, standardBounds);

    // 5. Dismiss again, then open standard Studio via tray/hotkey -> restores original 1240x800
    state = deferStandardBoundsRestoreState(state);
    const restored = restoreStandardBoundsState(state);
    assert.equal(restored.shouldRestoreBounds, true);
    assert.deepEqual(restored.savedStandardBounds, standardBounds);
    assert.equal(restored.nextState.mode, "standard");
    assert.equal(restored.nextState.pendingStandardBoundsRestore, false);

    // 6. Opening standard again after already restored does not force another restore
    const secondOpen = restoreStandardBoundsState(restored.nextState);
    assert.equal(secondOpen.shouldRestoreBounds, false);
  });

  it("never falls back to unredacted primary raw.mp4 when variant === 'exported'", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-video-variant-"));
    try {
      const rawPath = join(workDir, "raw.mp4");
      const exportedPath = join(workDir, "exported.mp4");
      const symlinkToRaw = join(workDir, "alias-to-raw.mp4");
      await writeFile(rawPath, Buffer.alloc(64, 0x11));
      await symlink(rawPath, symlinkToRaw);

      // Missing exported file must return null — NEVER rawPath
      assert.equal(
        await resolveVideoMediaVariantPath({
          variant: "exported",
          latestExportedPath: join(workDir, "deleted-export.mp4"),
          exportedLibraryPath: null,
          savedPath: rawPath,
          primaryPath: rawPath,
        }),
        null,
      );

      // Symlink pointing back to raw.mp4 is also rejected for exported variant
      assert.equal(
        await resolveVideoMediaVariantPath({
          variant: "exported",
          latestExportedPath: null,
          exportedLibraryPath: null,
          savedPath: symlinkToRaw,
          primaryPath: rawPath,
        }),
        null,
      );

      // Primary variant resolves raw.mp4 cleanly
      assert.equal(
        await resolveVideoMediaVariantPath({
          variant: "primary",
          primaryPath: rawPath,
        }),
        rawPath,
      );

      // Once a genuine distinct exported file exists, exported variant resolves it
      await writeFile(exportedPath, Buffer.alloc(64, 0x22));
      assert.equal(
        await resolveVideoMediaVariantPath({
          variant: "exported",
          latestExportedPath: null,
          exportedLibraryPath: exportedPath,
          savedPath: rawPath,
          primaryPath: rawPath,
          rawVideoPath: rawPath,
        }),
        exportedPath,
      );

      // P0-2A: If latestExportedPath was set (e.g. Save-As succeeded while library update failed)
      // and then moved/deleted, MUST return null and NEVER fall back to stale exportedLibraryPath/savedPath
      const staleSavedPath = join(workDir, "old-unredacted-export.mp4");
      await writeFile(staleSavedPath, Buffer.alloc(64, 0x33));
      assert.equal(
        await resolveVideoMediaVariantPath({
          variant: "exported",
          latestExportedPath: join(workDir, "moved-redacted-export.mp4"),
          exportedLibraryPath: exportedPath,
          savedPath: staleSavedPath,
          primaryPath: rawPath,
          rawVideoPath: rawPath,
        }),
        null,
      );
      assert.equal(
        await resolveVideoMediaVariantPath({
          variant: undefined,
          latestExportedPath: join(workDir, "moved-redacted-export.mp4"),
          exportedLibraryPath: exportedPath,
          savedPath: staleSavedPath,
          primaryPath: rawPath,
          rawVideoPath: rawPath,
        }),
        null,
      );

      // Round-14 P1-3: Default resolution (variant === undefined) prefers exportedLibraryPath over raw primaryPath
      assert.equal(
        await resolveVideoMediaVariantPath({
          variant: undefined,
          latestExportedPath: null,
          exportedLibraryPath: exportedPath,
          savedPath: null,
          primaryPath: rawPath,
          rawVideoPath: rawPath,
        }),
        exportedPath,
      );

      // P0-2B: Exported GIF whose primaryPath IS exported.gif must NOT be skipped in favor of stale savedPath
      const exportedGifPath = join(workDir, "exported.gif");
      await writeFile(exportedGifPath, Buffer.from("GIF89a"));
      assert.equal(
        await resolveVideoMediaVariantPath({
          variant: "exported",
          latestExportedPath: null,
          exportedLibraryPath: exportedGifPath,
          savedPath: staleSavedPath,
          primaryPath: exportedGifPath,
          rawVideoPath: rawPath,
        }),
        exportedGifPath,
      );
      assert.equal(
        await resolveVideoMediaVariantPath({
          variant: "exported",
          latestExportedPath: null,
          exportedLibraryPath: exportedGifPath,
          savedPath: staleSavedPath,
          primaryPath: exportedGifPath,
        }),
        exportedGifPath,
      );
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("clamps floating HUD against real nearest display workArea on L-shaped monitors", () => {
    // Left display: 1440x900; Right display: 2560x1440 starting at x=1440 (creates dead zone below left display at y=900..1440)
    const displays = [
      { x: 0, y: 25, width: 1440, height: 875 },
      { x: 1440, y: 0, width: 2560, height: 1440 },
    ];
    // Candidate positioned in the dead zone below the left display (x=400, y=1200)
    const clamped = clampHudRectToNearestDisplay(
      { x: 400, y: 1200, width: 436, height: 44 },
      displays,
      { margin: 12 },
    );
    // Must clamp back inside the left display's real workArea (y <= 25 + 875 - 44 - 12 = 844)
    assert.ok(clamped.x >= 12 && clamped.x + clamped.width <= 1440 - 12);
    assert.ok(clamped.y >= 25 + 12 && clamped.y + clamped.height <= 25 + 875 - 12);
  });
});
