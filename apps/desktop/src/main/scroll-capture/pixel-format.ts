import type { RgbaFrame } from "@snap/core";

const DEFAULT_PREVIEW_MAX_WIDTH = 120;
const DEFAULT_PREVIEW_MAX_HEIGHT = 160;

function assertPositiveInt(value: number, name: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer, received ${String(value)}.`);
  }
}

function assertByteLength(actual: number, width: number, height: number, label: string): number {
  assertPositiveInt(width, "width");
  assertPositiveInt(height, "height");
  const expected = width * height * 4;
  if (actual !== expected) {
    throw new RangeError(
      `${label} byte length (${actual}) does not match ${width}x${height}x4 (${expected}).`,
    );
  }
  return expected;
}

/**
 * Converts tightly packed BGRA pixel bytes (e.g. Electron `nativeImage.toBitmap()`)
 * into an `@snap/core` `RgbaFrame`.
 */
export function bgraToRgba(bgra: Uint8Array, width: number, height: number): RgbaFrame {
  const expected = assertByteLength(bgra.byteLength, width, height, "BGRA buffer");
  const data = new Uint8ClampedArray(expected);
  for (let i = 0; i < expected; i += 4) {
    data[i] = bgra[i + 2] ?? 0;
    data[i + 1] = bgra[i + 1] ?? 0;
    data[i + 2] = bgra[i] ?? 0;
    data[i + 3] = bgra[i + 3] ?? 0;
  }
  return { width, height, data };
}

/**
 * Converts an `@snap/core` `RgbaFrame` into a tightly packed BGRA `Buffer`
 * suitable for `nativeImage.createFromBitmap(buffer, { width, height })`.
 */
export function rgbaToBgra(frame: RgbaFrame): Buffer {
  const expected = assertByteLength(frame.data.byteLength, frame.width, frame.height, "RGBA frame");
  const src = frame.data;
  const out = Buffer.allocUnsafe(expected);
  for (let i = 0; i < expected; i += 4) {
    out[i] = src[i + 2] ?? 0;
    out[i + 1] = src[i + 1] ?? 0;
    out[i + 2] = src[i] ?? 0;
    out[i + 3] = src[i + 3] ?? 0;
  }
  return out;
}

/**
 * Produces a lightweight aspect-preserving downscaled preview of the bottom
 * tail of `frame` (at most `maxWidth x maxHeight`) using bounded 2x2 box sampling.
 */
export function makeDownscaledTailPreviewRgba(
  frame: RgbaFrame,
  maxWidth = DEFAULT_PREVIEW_MAX_WIDTH,
  maxHeight = DEFAULT_PREVIEW_MAX_HEIGHT,
): RgbaFrame {
  assertByteLength(frame.data.byteLength, frame.width, frame.height, "RGBA frame");
  assertPositiveInt(maxWidth, "maxWidth");
  assertPositiveInt(maxHeight, "maxHeight");

  const scale = Math.min(1, maxWidth / frame.width);
  const dstWidth = Math.max(1, Math.min(maxWidth, Math.round(frame.width * scale)));
  const maxSourceTailRows = Math.max(1, Math.round(maxHeight / scale));
  const srcSliceHeight = Math.min(frame.height, maxSourceTailRows);
  const srcStartY = frame.height - srcSliceHeight;
  const dstHeight = Math.max(1, Math.min(maxHeight, Math.round(srcSliceHeight * scale)));

  const src = frame.data;
  const srcWidth = frame.width;
  const out = new Uint8ClampedArray(dstWidth * dstHeight * 4);

  for (let dy = 0; dy < dstHeight; dy++) {
    const y0 = srcStartY + Math.floor((dy * srcSliceHeight) / dstHeight);
    const y1 = Math.min(
      frame.height - 1,
      srcStartY +
        Math.max(
          Math.floor((dy * srcSliceHeight) / dstHeight),
          Math.floor(((dy + 1) * srcSliceHeight) / dstHeight) - 1,
        ),
    );
    const sampleY1 = y1 > y0 ? y0 + Math.ceil((y1 - y0) / 2) : y0;
    const sampleYs = y1 > y0 ? [y0, sampleY1] : [y0];

    for (let dx = 0; dx < dstWidth; dx++) {
      const x0 = Math.floor((dx * srcWidth) / dstWidth);
      const x1 = Math.min(
        srcWidth - 1,
        Math.max(x0, Math.floor(((dx + 1) * srcWidth) / dstWidth) - 1),
      );
      const sampleX1 = x1 > x0 ? x0 + Math.ceil((x1 - x0) / 2) : x0;
      const sampleXs = x1 > x0 ? [x0, sampleX1] : [x0];

      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let count = 0;

      for (let yi = 0; yi < sampleYs.length; yi++) {
        const sy = sampleYs[yi] ?? y0;
        const rowBase = sy * srcWidth;
        for (let xi = 0; xi < sampleXs.length; xi++) {
          const sx = sampleXs[xi] ?? x0;
          const idx = (rowBase + sx) * 4;
          r += src[idx] ?? 0;
          g += src[idx + 1] ?? 0;
          b += src[idx + 2] ?? 0;
          a += src[idx + 3] ?? 0;
          count += 1;
        }
      }

      const dstIdx = (dy * dstWidth + dx) * 4;
      out[dstIdx] = Math.round(r / count);
      out[dstIdx + 1] = Math.round(g / count);
      out[dstIdx + 2] = Math.round(b / count);
      out[dstIdx + 3] = Math.round(a / count);
    }
  }

  return { width: dstWidth, height: dstHeight, data: out };
}
