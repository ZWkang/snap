import type { RedactEffectBlock } from "@snap/core";

/**
 * Applies a 3-pass separable box blur (Gaussian approximation) in-place on a tightly
 * packed BGRA region buffer (`rw * rh * 4` bytes).
 */
function boxBlurBgraRegion(region: Uint8Array, rw: number, rh: number, radius: number): void {
  if (radius <= 0 || rw <= 1 || rh <= 1) return;
  const temp = new Uint8Array(region.length);
  const windowSize = radius * 2 + 1;

  for (let pass = 0; pass < 3; pass += 1) {
    // Horizontal pass: region -> temp
    for (let y = 0; y < rh; y += 1) {
      const rowOffset = y * rw * 4;
      let sumB = 0;
      let sumG = 0;
      let sumR = 0;
      for (let dx = -radius; dx <= radius; dx += 1) {
        const sx = Math.max(0, Math.min(rw - 1, dx));
        const p = rowOffset + sx * 4;
        sumB += region[p]!;
        sumG += region[p + 1]!;
        sumR += region[p + 2]!;
      }
      for (let x = 0; x < rw; x += 1) {
        const dst = rowOffset + x * 4;
        temp[dst] = Math.round(sumB / windowSize);
        temp[dst + 1] = Math.round(sumG / windowSize);
        temp[dst + 2] = Math.round(sumR / windowSize);
        temp[dst + 3] = 255;

        const outX = Math.max(0, Math.min(rw - 1, x - radius));
        const inX = Math.max(0, Math.min(rw - 1, x + radius + 1));
        const outP = rowOffset + outX * 4;
        const inP = rowOffset + inX * 4;
        sumB += region[inP]! - region[outP]!;
        sumG += region[inP + 1]! - region[outP + 1]!;
        sumR += region[inP + 2]! - region[outP + 2]!;
      }
    }

    // Vertical pass: temp -> region
    for (let x = 0; x < rw; x += 1) {
      let sumB = 0;
      let sumG = 0;
      let sumR = 0;
      for (let dy = -radius; dy <= radius; dy += 1) {
        const sy = Math.max(0, Math.min(rh - 1, dy));
        const p = (sy * rw + x) * 4;
        sumB += temp[p]!;
        sumG += temp[p + 1]!;
        sumR += temp[p + 2]!;
      }
      for (let y = 0; y < rh; y += 1) {
        const dst = (y * rw + x) * 4;
        region[dst] = Math.round(sumB / windowSize);
        region[dst + 1] = Math.round(sumG / windowSize);
        region[dst + 2] = Math.round(sumR / windowSize);
        region[dst + 3] = 255;

        const outY = Math.max(0, Math.min(rh - 1, y - radius));
        const inY = Math.max(0, Math.min(rh - 1, y + radius + 1));
        const outP = (outY * rw + x) * 4;
        const inP = (inY * rw + x) * 4;
        sumB += temp[inP]! - temp[outP]!;
        sumG += temp[inP + 1]! - temp[outP + 1]!;
        sumR += temp[inP + 2]! - temp[outP + 2]!;
      }
    }
  }
}

/**
 * Burns enabled privacy redactions into a BGRA bitmap buffer in-place (`solid`, `mosaic`, `blur`).
 */
export function applyRedactionsToBgraBitmap(
  bitmap: Uint8Array,
  width: number,
  height: number,
  redactions: readonly RedactEffectBlock[],
): void {
  if (width <= 0 || height <= 0 || redactions.length === 0) return;

  for (const block of redactions) {
    if (!block.enabled || block.kind !== "redact") continue;
    const x0 = Math.max(0, Math.min(width - 1, Math.floor(block.rect.x * width)));
    const y0 = Math.max(0, Math.min(height - 1, Math.floor(block.rect.y * height)));
    const x1 = Math.max(
      x0 + 1,
      Math.min(width, Math.ceil((block.rect.x + block.rect.width) * width)),
    );
    const y1 = Math.max(
      y0 + 1,
      Math.min(height, Math.ceil((block.rect.y + block.rect.height) * height)),
    );

    if (block.mode === "solid") {
      for (let y = y0; y < y1; y += 1) {
        for (let x = x0; x < x1; x += 1) {
          const offset = (y * width + x) * 4;
          bitmap[offset] = 0;
          bitmap[offset + 1] = 0;
          bitmap[offset + 2] = 0;
          bitmap[offset + 3] = 255;
        }
      }
      continue;
    }

    if (block.mode === "blur") {
      const rw = x1 - x0;
      const rh = y1 - y0;
      const requestedRadius = Math.max(2, Math.min(32, Math.round((block.intensity || 12) * 0.75)));
      const maxSafeRadius = Math.floor(Math.min(rw, rh) / 2);
      if (maxSafeRadius <= 0) {
        for (let y = y0; y < y1; y += 1) {
          for (let x = x0; x < x1; x += 1) {
            const offset = (y * width + x) * 4;
            bitmap[offset] = 0;
            bitmap[offset + 1] = 0;
            bitmap[offset + 2] = 0;
            bitmap[offset + 3] = 255;
          }
        }
        continue;
      }
      const radius = Math.min(requestedRadius, maxSafeRadius);
      const region = new Uint8Array(rw * rh * 4);
      for (let y = 0; y < rh; y += 1) {
        const srcRowStart = ((y0 + y) * width + x0) * 4;
        const dstRowStart = y * rw * 4;
        region.set(bitmap.subarray(srcRowStart, srcRowStart + rw * 4), dstRowStart);
      }
      boxBlurBgraRegion(region, rw, rh, radius);
      for (let y = 0; y < rh; y += 1) {
        const dstRowStart = ((y0 + y) * width + x0) * 4;
        const srcRowStart = y * rw * 4;
        bitmap.set(region.subarray(srcRowStart, srcRowStart + rw * 4), dstRowStart);
      }
      continue;
    }

    // Mosaic mode: uniform block averaging
    const blockSize = Math.max(4, Math.min(48, Math.round(block.intensity || 12)));
    for (let by = y0; by < y1; by += blockSize) {
      const byEnd = Math.min(y1, by + blockSize);
      for (let bx = x0; bx < x1; bx += blockSize) {
        const bxEnd = Math.min(x1, bx + blockSize);
        let sumB = 0;
        let sumG = 0;
        let sumR = 0;
        let count = 0;
        for (let y = by; y < byEnd; y += 1) {
          for (let x = bx; x < bxEnd; x += 1) {
            const offset = (y * width + x) * 4;
            sumB += bitmap[offset] ?? 0;
            sumG += bitmap[offset + 1] ?? 0;
            sumR += bitmap[offset + 2] ?? 0;
            count += 1;
          }
        }
        if (count === 0) continue;
        const avgB = Math.round(sumB / count);
        const avgG = Math.round(sumG / count);
        const avgR = Math.round(sumR / count);
        for (let y = by; y < byEnd; y += 1) {
          for (let x = bx; x < bxEnd; x += 1) {
            const offset = (y * width + x) * 4;
            bitmap[offset] = avgB;
            bitmap[offset + 1] = avgG;
            bitmap[offset + 2] = avgR;
            bitmap[offset + 3] = 255;
          }
        }
      }
    }
  }
}
