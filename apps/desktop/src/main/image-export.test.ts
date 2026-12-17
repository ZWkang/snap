import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildImageSaveDialogFilters,
  clampJpegQuality,
  encodeImageForExport,
  ensureImageFileExtension,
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
});
