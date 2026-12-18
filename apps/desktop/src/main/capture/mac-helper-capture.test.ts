import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SNAPCAP_MAGIC, parseSnapCapStream } from "./mac-helper-capture";

function makeMinimalBmp(width: number, height: number): Buffer {
  const buf = Buffer.alloc(54 + width * height * 4, 0);
  buf[0] = 0x42; // 'B'
  buf[1] = 0x4d; // 'M'
  buf.writeUInt32LE(buf.byteLength, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(32, 28);
  return buf;
}

function packStream(
  frames: readonly { displayId: number; width: number; height: number; bmp: Buffer }[],
): Buffer {
  const header = Buffer.alloc(12);
  header.write(SNAPCAP_MAGIC, 0, "ascii");
  header.writeUInt32LE(frames.length, 8);
  const parts: Buffer[] = [header];
  for (const frame of frames) {
    const meta = Buffer.alloc(16);
    meta.writeUInt32LE(frame.displayId, 0);
    meta.writeUInt32LE(frame.width, 4);
    meta.writeUInt32LE(frame.height, 8);
    meta.writeUInt32LE(frame.bmp.byteLength, 12);
    parts.push(meta, frame.bmp);
  }
  return Buffer.concat(parts);
}

describe("parseSnapCapStream", () => {
  it("parses valid multi-display SNAPCAP1 binary streams cleanly", () => {
    const bmp1 = makeMinimalBmp(2, 2);
    const bmp2 = makeMinimalBmp(4, 3);
    const stream = packStream([
      { displayId: 1, width: 2, height: 2, bmp: bmp1 },
      { displayId: 2, width: 4, height: 3, bmp: bmp2 },
    ]);

    const parsed = parseSnapCapStream(stream);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0]?.displayId, 1);
    assert.equal(parsed[0]?.physicalWidth, 2);
    assert.equal(parsed[0]?.physicalHeight, 2);
    assert.equal(parsed[0]?.buffer.byteLength, bmp1.byteLength);
    assert.equal(parsed[1]?.displayId, 2);
    assert.equal(parsed[1]?.physicalWidth, 4);
    assert.equal(parsed[1]?.physicalHeight, 3);
  });

  it("rejects bad magic, truncated payloads, non-BMP frames, and trailing garbage", () => {
    assert.throws(() => parseSnapCapStream(Buffer.from("BADMAGIC0000")), /Invalid SNAPCAP magic/);

    const bmp = makeMinimalBmp(2, 2);
    const valid = packStream([{ displayId: 1, width: 2, height: 2, bmp }]);

    assert.throws(() => parseSnapCapStream(valid.subarray(0, valid.byteLength - 4)), /Truncated/);
    assert.throws(
      () => parseSnapCapStream(Buffer.concat([valid, Buffer.from([0x00])])),
      /Unexpected trailing bytes/,
    );

    const badBmp = Buffer.alloc(64, 0xff);
    const invalidSig = packStream([{ displayId: 1, width: 2, height: 2, bmp: badBmp }]);
    assert.throws(() => parseSnapCapStream(invalidSig), /Invalid BMP signature/);
  });
});
