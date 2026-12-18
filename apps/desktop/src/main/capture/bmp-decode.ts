export interface DecodedBmpBgra {
  readonly bgra: Buffer;
  readonly width: number;
  readonly height: number;
}

export interface DecodeBmpOptions {
  /** Force every pixel alpha byte to 255 (default true for opaque desktop captures). */
  readonly forceOpaque?: boolean;
}

const MAX_BMP_DIMENSION = 16_384;
const MAX_BMP_PIXELS = 64 * 1024 * 1024;

/**
 * Decodes an uncompressed 24-bit or 32-bit BI_RGB BMP buffer (bottom-up or top-down)
 * into a tight top-down 32-bit BGRA Buffer suitable for `nativeImage.createFromBitmap`
 * and `bgraToRgba`.
 *
 * Needed because Electron's `nativeImage.createFromBuffer` only decodes PNG and JPEG,
 * returning an empty image for `image/bmp` buffers produced by macOS `SnapHelper`
 * or `/usr/sbin/screencapture -t bmp`.
 */
export function decodeBmpToBgra(
  buffer: Buffer,
  options: DecodeBmpOptions = {},
): DecodedBmpBgra | null {
  if (buffer.byteLength < 54 || buffer[0] !== 0x42 || buffer[1] !== 0x4d) {
    return null;
  }

  const pixelOffset = buffer.readUInt32LE(10);
  const dibHeaderSize = buffer.readUInt32LE(14);
  if (dibHeaderSize < 40 || pixelOffset < 14 + dibHeaderSize || pixelOffset >= buffer.byteLength) {
    return null;
  }

  const rawWidth = buffer.readInt32LE(18);
  const rawHeight = buffer.readInt32LE(22);
  const planes = buffer.readUInt16LE(26);
  const bitsPerPixel = buffer.readUInt16LE(28);
  const compression = buffer.readUInt32LE(30);

  if (planes !== 1 || rawWidth <= 0 || rawHeight === 0) {
    return null;
  }
  if (bitsPerPixel !== 24 && bitsPerPixel !== 32) {
    return null;
  }
  // Accept BI_RGB (0) for 24/32-bit, or BI_BITFIELDS (3) only for standard 32-bit BGRA masks
  if (compression === 3) {
    if (bitsPerPixel !== 32 || dibHeaderSize < 52 || 14 + 52 > buffer.byteLength) {
      return null;
    }
    const rMask = buffer.readUInt32LE(54);
    const gMask = buffer.readUInt32LE(58);
    const bMask = buffer.readUInt32LE(62);
    if (rMask !== 0x00ff0000 || gMask !== 0x0000ff00 || bMask !== 0x000000ff) {
      return null;
    }
  } else if (compression !== 0) {
    return null;
  }

  const width = rawWidth;
  const topDown = rawHeight < 0;
  const height = Math.abs(rawHeight);
  if (width > MAX_BMP_DIMENSION || height > MAX_BMP_DIMENSION || width * height > MAX_BMP_PIXELS) {
    return null;
  }

  const bytesPerPixel = bitsPerPixel / 8;
  const srcRowStride = (Math.floor((width * bitsPerPixel + 31) / 32) * 4) | 0;
  const requiredBytes = pixelOffset + srcRowStride * height;
  if (requiredBytes > buffer.byteLength) {
    return null;
  }

  const forceOpaque = options.forceOpaque !== false;
  const dstRowBytes = width * 4;
  const bgra = Buffer.allocUnsafe(dstRowBytes * height);

  if (bitsPerPixel === 32) {
    for (let y = 0; y < height; y += 1) {
      const srcY = topDown ? y : height - 1 - y;
      const srcRowOffset = pixelOffset + srcY * srcRowStride;
      const dstRowOffset = y * dstRowBytes;
      buffer.copy(bgra, dstRowOffset, srcRowOffset, srcRowOffset + dstRowBytes);
      if (forceOpaque) {
        for (let i = dstRowOffset + 3; i < dstRowOffset + dstRowBytes; i += 4) {
          bgra[i] = 255;
        }
      }
    }
    return { bgra, width, height };
  }

  // 24-bit BGR -> 32-bit BGRA (opaque)
  for (let y = 0; y < height; y += 1) {
    const srcY = topDown ? y : height - 1 - y;
    const srcRowOffset = pixelOffset + srcY * srcRowStride;
    const dstRowOffset = y * dstRowBytes;
    for (let x = 0; x < width; x += 1) {
      const s = srcRowOffset + x * bytesPerPixel;
      const d = dstRowOffset + x * 4;
      bgra[d] = buffer[s] ?? 0;
      bgra[d + 1] = buffer[s + 1] ?? 0;
      bgra[d + 2] = buffer[s + 2] ?? 0;
      bgra[d + 3] = 255;
    }
  }

  return { bgra, width, height };
}
