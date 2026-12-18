import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decodeBmpToBgra } from "./bmp-decode";

function buildBmp32(
  width: number,
  height: number,
  topDown: boolean,
  pixelsTopDownBgra: readonly number[],
): Buffer {
  const headerSize = 54;
  const rowBytes = width * 4;
  const buf = Buffer.alloc(headerSize + rowBytes * height, 0);
  buf[0] = 0x42;
  buf[1] = 0x4d;
  buf.writeUInt32LE(buf.byteLength, 2);
  buf.writeUInt32LE(headerSize, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(topDown ? -height : height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(32, 28);
  buf.writeUInt32LE(0, 30);
  buf.writeUInt32LE(rowBytes * height, 34);

  for (let y = 0; y < height; y += 1) {
    const srcY = topDown ? y : height - 1 - y;
    for (let x = 0; x < width; x += 1) {
      const srcIdx = (srcY * width + x) * 4;
      const dstIdx = headerSize + y * rowBytes + x * 4;
      buf[dstIdx] = pixelsTopDownBgra[srcIdx] ?? 0;
      buf[dstIdx + 1] = pixelsTopDownBgra[srcIdx + 1] ?? 0;
      buf[dstIdx + 2] = pixelsTopDownBgra[srcIdx + 2] ?? 0;
      buf[dstIdx + 3] = pixelsTopDownBgra[srcIdx + 3] ?? 0;
    }
  }
  return buf;
}

function buildBmp24(
  width: number,
  height: number,
  topDown: boolean,
  pixelsTopDownBgr: readonly number[],
): Buffer {
  const headerSize = 54;
  const stride = Math.ceil((width * 3) / 4) * 4;
  const buf = Buffer.alloc(headerSize + stride * height, 0);
  buf[0] = 0x42;
  buf[1] = 0x4d;
  buf.writeUInt32LE(buf.byteLength, 2);
  buf.writeUInt32LE(headerSize, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(topDown ? -height : height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(0, 30);
  buf.writeUInt32LE(stride * height, 34);

  for (let y = 0; y < height; y += 1) {
    const srcY = topDown ? y : height - 1 - y;
    for (let x = 0; x < width; x += 1) {
      const srcIdx = (srcY * width + x) * 3;
      const dstIdx = headerSize + y * stride + x * 3;
      buf[dstIdx] = pixelsTopDownBgr[srcIdx] ?? 0;
      buf[dstIdx + 1] = pixelsTopDownBgr[srcIdx + 1] ?? 0;
      buf[dstIdx + 2] = pixelsTopDownBgr[srcIdx + 2] ?? 0;
    }
  }
  return buf;
}

describe("decodeBmpToBgra", () => {
  it("decodes bottom-up 32-bit BMP (SnapHelper format) and forces opaque alpha", () => {
    // Top-left Red, Top-right Green, Bottom-left Blue, Bottom-right Yellow (with alpha=0 like noneSkipFirst)
    const topDownBgra = [0, 0, 255, 0, 0, 255, 0, 0, 255, 0, 0, 0, 0, 255, 255, 0];
    const bmp = buildBmp32(2, 2, false, topDownBgra);
    const decoded = decodeBmpToBgra(bmp);
    assert.ok(decoded);
    assert.equal(decoded.width, 2);
    assert.equal(decoded.height, 2);
    assert.deepEqual(
      Array.from(decoded.bgra),
      [0, 0, 255, 255, 0, 255, 0, 255, 255, 0, 0, 255, 0, 255, 255, 255],
    );
  });

  it("decodes top-down 24-bit BMP with odd width row padding (macOS screencapture/sips format)", () => {
    // 3x2 image -> 9 bytes per row padded to 12 bytes stride
    const bgr = [10, 20, 30, 40, 50, 60, 70, 80, 90, 11, 21, 31, 41, 51, 61, 71, 81, 91];
    const bmp = buildBmp24(3, 2, true, bgr);
    const decoded = decodeBmpToBgra(bmp);
    assert.ok(decoded);
    assert.equal(decoded.width, 3);
    assert.equal(decoded.height, 2);
    assert.deepEqual(
      Array.from(decoded.bgra),
      [
        10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 11, 21, 31, 255, 41, 51, 61, 255, 71, 81,
        91, 255,
      ],
    );
  });

  it("rejects non-BMP, truncated, and unsupported compressed buffers safely", () => {
    assert.equal(decodeBmpToBgra(Buffer.from("not-a-bmp")), null);
    const valid = buildBmp32(
      2,
      2,
      false,
      Array.from({ length: 16 }, () => 128),
    );
    assert.equal(decodeBmpToBgra(valid.subarray(0, valid.byteLength - 4)), null);
    const compressed = Buffer.from(valid);
    compressed.writeUInt32LE(1, 30); // BI_RLE8
    assert.equal(decodeBmpToBgra(compressed), null);
  });
});
