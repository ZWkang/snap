import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  mapPinDisplayPointToSourcePixel,
  normalizePinRotation,
  stepPinRotation,
  transformRgbaOrBgraBuffer,
  type PinRotation,
} from "./pin-transform";

describe("shared pin pixel transform & inverse color-pick mapping", () => {
  it("normalizes and steps rotation in 90-degree increments", () => {
    assert.equal(normalizePinRotation(0), 0);
    assert.equal(normalizePinRotation(-90), 270);
    assert.equal(normalizePinRotation(450), 90);
    assert.equal(stepPinRotation(0, -90), 270);
    assert.equal(stepPinRotation(270, 90), 0);
  });

  it("inverse display-to-source mapping matches forward pixel transform for all 16 transform combos", () => {
    const srcW = 3;
    const srcH = 2;
    const src = new Uint8Array(srcW * srcH * 4);
    for (let sy = 0; sy < srcH; sy += 1) {
      for (let sx = 0; sx < srcW; sx += 1) {
        const idx = (sy * srcW + sx) * 4;
        src[idx] = sx + 1;
        src[idx + 1] = sy + 1;
        src[idx + 2] = sy * 10 + sx;
        src[idx + 3] = 255;
      }
    }

    const rotations: readonly PinRotation[] = [0, 90, 180, 270];
    for (const rotation of rotations) {
      for (const flipX of [false, true]) {
        for (const flipY of [false, true]) {
          const transformed = transformRgbaOrBgraBuffer(src, srcW, srcH, {
            rotation,
            flipX,
            flipY,
          });
          for (let dy = 0; dy < transformed.height; dy += 1) {
            for (let dx = 0; dx < transformed.width; dx += 1) {
              const outIdx = (dy * transformed.width + dx) * 4;
              const mapped = mapPinDisplayPointToSourcePixel({
                normX: (dx + 0.5) / transformed.width,
                normY: (dy + 0.5) / transformed.height,
                srcWidth: srcW,
                srcHeight: srcH,
                rotation,
                flipX,
                flipY,
              });
              const srcIdx = (mapped.y * srcW + mapped.x) * 4;
              assert.equal(transformed.data[outIdx], src[srcIdx]);
              assert.equal(transformed.data[outIdx + 1], src[srcIdx + 1]);
              assert.equal(transformed.data[outIdx + 2], src[srcIdx + 2]);
            }
          }
        }
      }
    }
  });
});
