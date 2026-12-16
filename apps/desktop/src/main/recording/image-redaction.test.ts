import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RedactEffectBlock } from "@snap/core";
import { applyRedactionsToBgraBitmap } from "./image-redaction";

function makeCheckerboardBgra(width: number, height: number): Buffer {
  const buf = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      // Sharp vertical split in the middle of the rect: left half dark (20), right half bright (240)
      const val = x < width / 2 ? 20 : 240;
      buf[offset] = val;
      buf[offset + 1] = val;
      buf[offset + 2] = val;
      buf[offset + 3] = 255;
    }
  }
  return buf;
}

function makeBlock(mode: RedactEffectBlock["mode"], intensity = 12): RedactEffectBlock {
  return {
    id: `r-${mode}`,
    clipId: "c1",
    kind: "redact",
    sourceStartMs: 0,
    sourceEndMs: 1000,
    enabled: true,
    origin: "manual",
    rect: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
    mode,
    intensity,
  };
}

describe("applyRedactionsToBgraBitmap", () => {
  it("renders solid black, blocky mosaic, and smooth Gaussian-like blur distinctly without touching outside pixels", () => {
    const w = 80;
    const h = 80;

    // 1) Solid mode
    const solid = makeCheckerboardBgra(w, h);
    applyRedactionsToBgraBitmap(solid, w, h, [makeBlock("solid")]);
    assert.equal(solid[(40 * w + 40) * 4], 0);
    assert.equal(solid[(40 * w + 40) * 4 + 3], 255);
    // Outside pixels untouched
    assert.equal(solid[(5 * w + 5) * 4], 20);
    assert.equal(solid[(5 * w + 75) * 4], 240);

    // 2) Mosaic mode produces uniform tiles (adjacent pixels inside a tile have identical luma)
    const mosaic = makeCheckerboardBgra(w, h);
    applyRedactionsToBgraBitmap(mosaic, w, h, [makeBlock("mosaic", 10)]);
    const tilePxA = mosaic[(32 * w + 32) * 4]!;
    const tilePxB = mosaic[(32 * w + 33) * 4]!;
    assert.equal(tilePxA, tilePxB);

    // 3) Blur mode produces a smooth monotonic gradient across the sharp x=40 edge (distinct from mosaic & original)
    const blurred = makeCheckerboardBgra(w, h);
    applyRedactionsToBgraBitmap(blurred, w, h, [makeBlock("blur", 12)]);
    const samples: number[] = [];
    for (let x = 35; x <= 45; x += 1) {
      samples.push(blurred[(40 * w + x) * 4]!);
    }
    // Original was [20,20,20,20,20, 240,240,240,240,240,240] (2 unique values).
    // Real box blur creates a smooth gradient with many distinct intermediate values.
    const uniqueValues = new Set(samples);
    assert.ok(
      uniqueValues.size >= 6,
      `Expected smooth blurred gradient (>=6 distinct values), got ${samples.join(",")}`,
    );
    for (let i = 1; i < samples.length; i += 1) {
      assert.ok(
        samples[i]! >= samples[i - 1]!,
        `Expected monotonic blur transition across edge, got ${samples.join(",")}`,
      );
    }
    // Outside pixels remain crisp and untouched
    assert.equal(blurred[(5 * w + 5) * 4], 20);
    assert.equal(blurred[(5 * w + 75) * 4], 240);
  });
});
