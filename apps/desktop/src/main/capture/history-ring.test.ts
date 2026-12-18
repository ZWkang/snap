import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CaptureHistoryRing, type HistoryDisplayFrame } from "./history-ring";

function makeFrame(displayId: number, sizeBytes: number, marker: number): HistoryDisplayFrame {
  const buf = Buffer.alloc(sizeBytes, marker);
  return {
    displayId,
    buffer: buf,
    mimeType: "image/bmp",
    width: 1440,
    height: 900,
    scaleFactor: 2,
    physicalWidth: 2880,
    physicalHeight: 1800,
  };
}

describe("CaptureHistoryRing", () => {
  it("returns older snapshots in newest-first order with committed selections per display", () => {
    const ring = new CaptureHistoryRing({ maxEntries: 5, maxTotalBytes: 10 * 1024 * 1024 });
    ring.pushSession("s1", [makeFrame(1, 1024, 1)], 1000);
    ring.recordCommittedSelection("s1", 1, { x: 10, y: 20, width: 300, height: 200 });

    ring.pushSession("s2", [makeFrame(1, 1024, 2)], 2000);
    ring.recordCommittedSelection("s2", 1, { x: 50, y: 60, width: 400, height: 250 });

    ring.pushSession("s3", [makeFrame(1, 1024, 3)], 3000);

    assert.equal(ring.countOlderForDisplay("s3", 1), 2);
    assert.equal(ring.countOlderForDisplay("s3", 2), 0);

    const prev1 = ring.getOlderSnapshot("s3", 1, 1);
    assert.ok(prev1);
    assert.equal(prev1.offset, 1);
    assert.equal(prev1.totalCount, 2);
    assert.equal(prev1.frame.buffer[0], 2);
    assert.deepEqual(prev1.committedRect, { x: 50, y: 60, width: 400, height: 250 });

    const prev2 = ring.getOlderSnapshot("s3", 1, 2);
    assert.ok(prev2);
    assert.equal(prev2.frame.buffer[0], 1);
    assert.deepEqual(prev2.committedRect, { x: 10, y: 20, width: 300, height: 200 });

    assert.equal(ring.getOlderSnapshot("s3", 1, 0), null);
    assert.equal(ring.getOlderSnapshot("s3", 1, 3), null);
  });

  it("evicts oldest snapshots when exceeding maxEntries or maxTotalBytes budget", () => {
    const ring = new CaptureHistoryRing({ maxEntries: 6, maxTotalBytes: 2 * 1024 * 1024 });
    ring.pushSession("s1", [makeFrame(1, 1024 * 1024, 1)], 1000);
    ring.pushSession("s2", [makeFrame(1, 1024 * 1024, 2)], 2000);
    ring.pushSession("s3", [makeFrame(1, 1024 * 1024, 3)], 3000);

    assert.equal(ring.getTotalBytes(), 2 * 1024 * 1024);
    assert.equal(ring.countOlderForDisplay("s3", 1), 1);
    const prev = ring.getOlderSnapshot("s3", 1, 1);
    assert.equal(prev?.frame.buffer[0], 2);

    ring.clear();
    assert.equal(ring.getTotalBytes(), 0);
    assert.equal(ring.countOlderForDisplay("s3", 1), 0);
  });
});
