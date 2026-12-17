import { inflateSync } from "node:zlib";
import jsQR from "jsqr";
import type { QrCodeDetection } from "../../shared/ipc";
import { isSafeExternalQrUrl } from "./ocr-format";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PNG_DIMENSION = 16_384;
const MAX_PNG_PIXELS = 64_000_000;
const MAX_QR_CODES_PER_IMAGE = 5;
const MAX_QR_SCAN_PASSES = 10;
const MAX_QR_SCAN_LONG_EDGE = 1_600;

export interface DecodedRgbaImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
}

type JsQrFn = typeof jsQR;

function resolveJsQr(): JsQrFn | null {
  if (typeof jsQR === "function") return jsQR;
  const fallback = (jsQR as unknown as { readonly default?: unknown })?.default;
  return typeof fallback === "function" ? (fallback as JsQrFn) : null;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function bytesPerPixelForColorType(colorType: number): number | null {
  switch (colorType) {
    case 0: // Grayscale
      return 1;
    case 2: // RGB
      return 3;
    case 3: // Indexed palette
      return 1;
    case 4: // Grayscale + Alpha
      return 2;
    case 6: // RGBA
      return 4;
    default:
      return null;
  }
}

/**
 * Pure-Node 8-bit non-interlaced PNG decoder (RGB, RGBA, Grayscale, Grayscale+Alpha, Indexed)
 * supporting PNG scanline filter types 0..4. Returns `null` on unsupported or corrupt buffers.
 */
export function decodePngToRgba(pngBuffer: Buffer): DecodedRgbaImage | null {
  if (!Buffer.isBuffer(pngBuffer) || pngBuffer.length < 33) {
    return null;
  }
  if (!pngBuffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return null;
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let hasIhdr = false;
  let hasIend = false;
  let palette: Buffer | null = null;
  let transparency: Buffer | null = null;
  const idatChunks: Buffer[] = [];

  while (offset + 12 <= pngBuffer.length) {
    const length = pngBuffer.readUInt32BE(offset);
    if (length > 0x7fff_ffff) return null;
    const chunkEnd = offset + 12 + length;
    if (chunkEnd > pngBuffer.length) return null;

    const type = pngBuffer.toString("ascii", offset + 4, offset + 8);
    const data = pngBuffer.subarray(offset + 8, offset + 8 + length);
    offset = chunkEnd;

    if (!hasIhdr) {
      if (type !== "IHDR" || length !== 13) return null;
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8]!;
      colorType = data[9]!;
      const compressionMethod = data[10]!;
      const filterMethod = data[11]!;
      const interlaceMethod = data[12]!;
      if (
        width <= 0 ||
        height <= 0 ||
        width > MAX_PNG_DIMENSION ||
        height > MAX_PNG_DIMENSION ||
        width * height > MAX_PNG_PIXELS ||
        bitDepth !== 8 ||
        compressionMethod !== 0 ||
        filterMethod !== 0 ||
        interlaceMethod !== 0
      ) {
        return null;
      }
      if (bytesPerPixelForColorType(colorType) === null) {
        return null;
      }
      hasIhdr = true;
      continue;
    }

    if (type === "PLTE") {
      if (length === 0 || length % 3 !== 0) return null;
      palette = data;
    } else if (type === "tRNS") {
      transparency = data;
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      hasIend = true;
      break;
    }
  }

  if (!hasIhdr || !hasIend || idatChunks.length === 0) {
    return null;
  }

  const bpp = bytesPerPixelForColorType(colorType);
  if (bpp === null) return null;
  if (colorType === 3 && !palette) return null;

  const stride = width * bpp;
  const expectedLength = height * (1 + stride);
  let inflated: Buffer;
  try {
    inflated = inflateSync(Buffer.concat(idatChunks), { maxOutputLength: expectedLength });
  } catch {
    return null;
  }
  if (inflated.length < expectedLength) {
    return null;
  }

  let prevRow = new Uint8Array(stride);
  let currRow = new Uint8Array(stride);
  const rgba = new Uint8ClampedArray(width * height * 4);
  const paletteEntries = palette ? Math.floor(palette.length / 3) : 0;

  for (let y = 0; y < height; y += 1) {
    const rowOffset = y * (1 + stride);
    const filterType = inflated[rowOffset]!;
    if (filterType > 4) {
      return null;
    }

    const srcRowStart = rowOffset + 1;
    switch (filterType) {
      case 0:
        currRow.set(inflated.subarray(srcRowStart, srcRowStart + stride));
        break;
      case 1:
        for (let x = 0; x < bpp; x += 1) {
          currRow[x] = inflated[srcRowStart + x]!;
        }
        for (let x = bpp; x < stride; x += 1) {
          currRow[x] = (inflated[srcRowStart + x]! + currRow[x - bpp]!) & 0xff;
        }
        break;
      case 2:
        for (let x = 0; x < stride; x += 1) {
          currRow[x] = (inflated[srcRowStart + x]! + prevRow[x]!) & 0xff;
        }
        break;
      case 3:
        for (let x = 0; x < bpp; x += 1) {
          currRow[x] = (inflated[srcRowStart + x]! + (prevRow[x]! >> 1)) & 0xff;
        }
        for (let x = bpp; x < stride; x += 1) {
          currRow[x] =
            (inflated[srcRowStart + x]! + ((currRow[x - bpp]! + prevRow[x]!) >> 1)) & 0xff;
        }
        break;
      default:
        for (let x = 0; x < bpp; x += 1) {
          currRow[x] = (inflated[srcRowStart + x]! + prevRow[x]!) & 0xff;
        }
        for (let x = bpp; x < stride; x += 1) {
          currRow[x] =
            (inflated[srcRowStart + x]! +
              paethPredictor(currRow[x - bpp]!, prevRow[x]!, prevRow[x - bpp]!)) &
            0xff;
        }
        break;
    }

    const dstRowOffset = y * width * 4;
    if (colorType === 6) {
      rgba.set(currRow, dstRowOffset);
    } else if (colorType === 2) {
      for (let x = 0; x < width; x += 1) {
        const src = x * 3;
        const dst = dstRowOffset + x * 4;
        rgba[dst] = currRow[src]!;
        rgba[dst + 1] = currRow[src + 1]!;
        rgba[dst + 2] = currRow[src + 2]!;
        rgba[dst + 3] = 255;
      }
    } else if (colorType === 0) {
      for (let x = 0; x < width; x += 1) {
        const g = currRow[x]!;
        const dst = dstRowOffset + x * 4;
        rgba[dst] = g;
        rgba[dst + 1] = g;
        rgba[dst + 2] = g;
        rgba[dst + 3] = 255;
      }
    } else if (colorType === 4) {
      for (let x = 0; x < width; x += 1) {
        const src = x * 2;
        const g = currRow[src]!;
        const a = currRow[src + 1]!;
        const dst = dstRowOffset + x * 4;
        rgba[dst] = g;
        rgba[dst + 1] = g;
        rgba[dst + 2] = g;
        rgba[dst + 3] = a;
      }
    } else if (colorType === 3 && palette) {
      for (let x = 0; x < width; x += 1) {
        const idx = currRow[x]!;
        if (idx >= paletteEntries) {
          return null;
        }
        const dst = dstRowOffset + x * 4;
        rgba[dst] = palette[idx * 3]!;
        rgba[dst + 1] = palette[idx * 3 + 1]!;
        rgba[dst + 2] = palette[idx * 3 + 2]!;
        rgba[dst + 3] = transparency && idx < transparency.length ? transparency[idx]! : 255;
      }
    }

    const swap = prevRow;
    prevRow = currRow;
    currRow = swap;
  }

  return { width, height, data: rgba };
}

interface Point2D {
  readonly x: number;
  readonly y: number;
}

function pointInPolygon(px: number, py: number, poly: readonly Point2D[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i]!.x;
    const yi = poly[i]!.y;
    const xj = poly[j]!.x;
    const yj = poly[j]!.y;
    const intersects = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersects) {
      inside = !inside;
    }
  }
  return inside;
}

function maskQuadOnRgba(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  corners: readonly Point2D[],
): number {
  const cx = corners.reduce((acc, p) => acc + p.x, 0) / corners.length;
  const cy = corners.reduce((acc, p) => acc + p.y, 0) / corners.length;
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const p of corners) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }

  // Expand quad slightly outward so finder-pattern borders are completely neutralized for subsequent scans.
  const pad = Math.max(4, Math.min(maxX - minX, maxY - minY) * 0.08);
  const expanded = corners.map((p) => {
    const dx = p.x - cx;
    const dy = p.y - cy;
    const dist = Math.hypot(dx, dy);
    if (dist < 1e-4) return p;
    const factor = (dist + pad) / dist;
    return { x: cx + dx * factor, y: cy + dy * factor };
  });

  const x0 = Math.max(0, Math.floor(minX - pad));
  const x1 = Math.min(width - 1, Math.ceil(maxX + pad));
  const y0 = Math.max(0, Math.floor(minY - pad));
  const y1 = Math.min(height - 1, Math.ceil(maxY + pad));

  let changed = 0;
  for (let y = y0; y <= y1; y += 1) {
    const rowOffset = y * width * 4;
    for (let x = x0; x <= x1; x += 1) {
      if (!pointInPolygon(x + 0.5, y + 0.5, expanded)) continue;
      const idx = rowOffset + x * 4;
      if (
        data[idx] !== 128 ||
        data[idx + 1] !== 128 ||
        data[idx + 2] !== 128 ||
        data[idx + 3] !== 255
      ) {
        data[idx] = 128;
        data[idx + 1] = 128;
        data[idx + 2] = 128;
        data[idx + 3] = 255;
        changed += 1;
      }
    }
  }
  return changed;
}

function extractRgbaSubregion(
  src: Uint8ClampedArray,
  srcWidth: number,
  x0: number,
  y0: number,
  subW: number,
  subH: number,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(subW * subH * 4);
  for (let y = 0; y < subH; y += 1) {
    const srcStart = ((y0 + y) * srcWidth + x0) * 4;
    out.set(src.subarray(srcStart, srcStart + subW * 4), y * subW * 4);
  }
  return out;
}

function downscaleRgbaForQrScan(decoded: DecodedRgbaImage, maxLongEdge: number): DecodedRgbaImage {
  const { width: srcW, height: srcH, data } = decoded;
  const longEdge = Math.max(srcW, srcH);
  if (longEdge <= maxLongEdge) {
    return decoded;
  }

  const scale = maxLongEdge / longEdge;
  const dstW = Math.max(1, Math.round(srcW * scale));
  const dstH = Math.max(1, Math.round(srcH * scale));
  const out = new Uint8ClampedArray(dstW * dstH * 4);
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;
  const srcStride = srcW * 4;
  const sx0Offsets = new Int32Array(dstW);
  const sx1Offsets = new Int32Array(dstW);
  for (let x = 0; x < dstW; x += 1) {
    sx0Offsets[x] = Math.min(srcW - 1, Math.floor((x + 0.25) * scaleX)) * 4;
    sx1Offsets[x] = Math.min(srcW - 1, Math.floor((x + 0.75) * scaleX)) * 4;
  }

  for (let y = 0; y < dstH; y += 1) {
    const r0 = Math.min(srcH - 1, Math.floor((y + 0.25) * scaleY)) * srcStride;
    const r1 = Math.min(srcH - 1, Math.floor((y + 0.75) * scaleY)) * srcStride;
    const dstRow = y * dstW * 4;
    for (let x = 0; x < dstW; x += 1) {
      const sx0 = sx0Offsets[x]!;
      const sx1 = sx1Offsets[x]!;
      const p00 = r0 + sx0;
      const p01 = r0 + sx1;
      const p10 = r1 + sx0;
      const p11 = r1 + sx1;
      const dst = dstRow + x * 4;
      out[dst] = (data[p00]! + data[p01]! + data[p10]! + data[p11]!) >> 2;
      out[dst + 1] = (data[p00 + 1]! + data[p01 + 1]! + data[p10 + 1]! + data[p11 + 1]!) >> 2;
      out[dst + 2] = (data[p00 + 2]! + data[p01 + 2]! + data[p10 + 2]! + data[p11 + 2]!) >> 2;
      out[dst + 3] = 255;
    }
  }

  return { width: dstW, height: dstH, data: out };
}

/**
 * Offline QR code detection over a PNG image buffer using bundled `jsqr`.
 * Downscales oversized (>1600px) frames before scanning, reuses decoded RGBA buffers in place,
 * and iteratively masks detected QR polygons (with overlapping 2x2 tile fallback when multiple
 * equal-size QR codes confuse jsQR's global finder-pattern grouping) up to 5 distinct QR codes.
 */
export function detectQrCodesInPngBuffer(pngBuffer: Buffer): readonly QrCodeDetection[] {
  const scanner = resolveJsQr();
  if (!scanner) return [];
  const decoded = decodePngToRgba(pngBuffer);
  if (!decoded) return [];

  const scan = downscaleRgbaForQrScan(decoded, MAX_QR_SCAN_LONG_EDGE);
  const { width, height, data: work } = scan;
  const results: QrCodeDetection[] = [];
  const seen = new Set<string>();
  let totalPasses = 0;

  const recordAndMask = (
    rawData: string,
    rawCorners: readonly Point2D[],
    offsetX: number,
    offsetY: number,
  ): boolean => {
    const corners: readonly Point2D[] = rawCorners.map((pt) => ({
      x: pt.x + offsetX,
      y: pt.y + offsetY,
    }));

    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const pt of corners) {
      if (pt.x < minX) minX = pt.x;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.y > maxY) maxY = pt.y;
    }

    const x = clamp01(minX / width);
    const y = clamp01(minY / height);
    const maxNormX = clamp01(maxX / width);
    const maxNormY = clamp01(maxY / height);
    const boxW = Math.max(0, maxNormX - x);
    const boxH = Math.max(0, maxNormY - y);

    const payload = rawData.trim();
    if (payload && !seen.has(payload) && boxW > 0 && boxH > 0) {
      seen.add(payload);
      results.push({
        payload,
        symbology: "QR",
        box: { x, y, width: boxW, height: boxH },
        isUrl: isSafeExternalQrUrl(rawData),
      });
    }

    return maskQuadOnRgba(work, width, height, corners) > 0;
  };

  const scanFullFrame = (): void => {
    while (totalPasses < MAX_QR_SCAN_PASSES && results.length < MAX_QR_CODES_PER_IMAGE) {
      totalPasses += 1;
      const found = scanner(work, width, height, { inversionAttempts: "attemptBoth" });
      if (!found) break;
      const masked = recordAndMask(
        found.data,
        [
          found.location.topLeftCorner,
          found.location.topRightCorner,
          found.location.bottomRightCorner,
          found.location.bottomLeftCorner,
        ],
        0,
        0,
      );
      if (!masked) break;
    }
  };

  scanFullFrame();

  if (
    results.length < MAX_QR_CODES_PER_IMAGE &&
    totalPasses < MAX_QR_SCAN_PASSES &&
    width >= 96 &&
    height >= 96
  ) {
    const tiles: readonly (readonly [number, number, number, number])[] = [
      [0, 0, Math.ceil(width * 0.6), Math.ceil(height * 0.6)],
      [Math.floor(width * 0.4), 0, width - Math.floor(width * 0.4), Math.ceil(height * 0.6)],
      [0, Math.floor(height * 0.4), Math.ceil(width * 0.6), height - Math.floor(height * 0.4)],
      [
        Math.floor(width * 0.4),
        Math.floor(height * 0.4),
        width - Math.floor(width * 0.4),
        height - Math.floor(height * 0.4),
      ],
    ];
    for (const [tx, ty, tw, th] of tiles) {
      if (results.length >= MAX_QR_CODES_PER_IMAGE || totalPasses >= MAX_QR_SCAN_PASSES) break;
      if (tw < 32 || th < 32) continue;
      const sub = extractRgbaSubregion(work, width, tx, ty, tw, th);
      const found = scanner(sub, tw, th, { inversionAttempts: "attemptBoth" });
      if (!found) continue;
      const masked = recordAndMask(
        found.data,
        [
          found.location.topLeftCorner,
          found.location.topRightCorner,
          found.location.bottomRightCorner,
          found.location.bottomLeftCorner,
        ],
        tx,
        ty,
      );
      if (masked) {
        // Re-scan full frame after removing a colliding QR so remaining QRs (even across seams) decode.
        scanFullFrame();
      }
    }
  }

  return results;
}
