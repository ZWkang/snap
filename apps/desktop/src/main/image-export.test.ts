import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildCollisionCandidateFileName,
  buildImageSaveDialogFilters,
  clampJpegQuality,
  computeScaledExportDimensions,
  encodeImageForExport,
  ensureImageFileExtension,
  flattenPremultipliedBgraToWhite,
  resolveExportFormatFromPath,
} from "./image-export";

describe("image-export helpers", () => {
  it("resolves export format from chosen path extension with fallback", () => {
    assert.equal(resolveExportFormatFromPath("/tmp/shot.jpg", "png"), "jpeg");
    assert.equal(resolveExportFormatFromPath("/tmp/shot.JPEG", "png"), "jpeg");
    assert.equal(resolveExportFormatFromPath("/tmp/shot.PNG", "jpeg"), "png");
    assert.equal(resolveExportFormatFromPath("/tmp/shot", "jpeg"), "jpeg");
    assert.equal(resolveExportFormatFromPath("/tmp/shot", "png"), "png");
  });

  it("ensures matching file extension and prioritizes preferred filter first", () => {
    assert.equal(ensureImageFileExtension("shot", "jpeg"), "shot.jpg");
    assert.equal(ensureImageFileExtension("shot.png", "jpeg"), "shot.jpg");
    assert.equal(ensureImageFileExtension("shot.jpeg", "jpeg"), "shot.jpeg");
    assert.equal(ensureImageFileExtension("shot.jpg", "png"), "shot.png");

    assert.equal(buildImageSaveDialogFilters("jpeg")[0]?.extensions[0], "jpg");
    assert.equal(buildImageSaveDialogFilters("png")[0]?.extensions[0], "png");
  });

  it("clamps JPEG quality into [60, 100], returns PNG verbatim, and rejects empty JPEG buffers", () => {
    assert.equal(clampJpegQuality(Number.NaN), 92);
    assert.equal(clampJpegQuality(30), 60);
    assert.equal(clampJpegQuality(120), 100);
    assert.equal(clampJpegQuality(85.4), 85);

    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    let jpegCalled = 0;
    const unchanged = encodeImageForExport(png, "png", 80, () => {
      jpegCalled += 1;
      return Buffer.from("jpg");
    });
    assert.equal(unchanged, png);
    assert.equal(jpegCalled, 0);

    let capturedQuality = 0;
    const jpg = encodeImageForExport(png, "jpeg", 150, (_buf, q) => {
      capturedQuality = q;
      return Buffer.from([0xff, 0xd8, 0xff]);
    });
    assert.equal(capturedQuality, 100);
    assert.equal(jpg.byteLength, 3);

    assert.throws(() => encodeImageForExport(png, "jpeg", 85, () => Buffer.alloc(0)), /JPEG/);
  });

  it("flattens premultiplied transparent BGRA onto white and skips already-opaque buffers", () => {
    const opaque = Buffer.from([10, 20, 30, 255, 40, 50, 60, 255]);
    assert.equal(flattenPremultipliedBgraToWhite(opaque), null);

    // Pixel 0: fully transparent (0,0,0,0) -> white (255,255,255,255)
    // Pixel 1: 50% premultiplied red (0,0,128,128) -> (127,127,255,255)
    const alphaBgra = Buffer.from([0, 0, 0, 0, 0, 0, 128, 128]);
    const flattened = flattenPremultipliedBgraToWhite(alphaBgra);
    assert.ok(flattened);
    assert.deepEqual(Array.from(flattened), [255, 255, 255, 255, 127, 127, 255, 255]);
  });

  it("appends collision suffixes before extensions", () => {
    assert.equal(buildCollisionCandidateFileName("snap-Safari.jpg", 1), "snap-Safari.jpg");
    assert.equal(buildCollisionCandidateFileName("snap-Safari.jpg", 2), "snap-Safari-2.jpg");
    assert.equal(buildCollisionCandidateFileName("snap", 3), "snap-3");
  });

  it("computes 1x and AI-1568 downscaled export dimensions accurately", () => {
    assert.equal(computeScaledExportDimensions(2000, 1000, 2, "original"), null);
    assert.deepEqual(computeScaledExportDimensions(2000, 1000, 2, "1x"), {
      width: 1000,
      height: 500,
    });
    assert.equal(computeScaledExportDimensions(1000, 500, 1, "1x"), null);
    assert.deepEqual(computeScaledExportDimensions(3136, 1568, 2, "ai-1568"), {
      width: 1568,
      height: 784,
    });
    assert.equal(computeScaledExportDimensions(1200, 800, 2, "ai-1568"), null);
  });
});
