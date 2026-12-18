export type PinRotation = 0 | 90 | 180 | 270;

export function normalizePinRotation(degrees: number): PinRotation {
  if (!Number.isFinite(degrees)) return 0;
  const normalized = (((Math.round(degrees / 90) * 90) % 360) + 360) % 360;
  if (normalized === 90 || normalized === 180 || normalized === 270) {
    return normalized;
  }
  return 0;
}

export function stepPinRotation(current: PinRotation, delta: 90 | -90): PinRotation {
  return normalizePinRotation(current + delta);
}

export function isQuarterTurnRotation(rotation: PinRotation): boolean {
  return rotation === 90 || rotation === 270;
}

export interface PinPixelTransformOptions {
  readonly rotation: PinRotation;
  readonly flipX: boolean;
  readonly flipY: boolean;
}

export interface PinPixelTransformResult {
  readonly data: Uint8Array;
  readonly width: number;
  readonly height: number;
}

/**
 * Applies clockwise rotation (`0 | 90 | 180 | 270`) followed by screen-space horizontal/vertical
 * flip (`flipX`, `flipY`) to a tightly packed 4-byte-per-pixel RGBA/BGRA buffer.
 * Matches CSS `scale(flipX ? -1 : 1, flipY ? -1 : 1) rotate(rotation deg)`.
 */
export function transformRgbaOrBgraBuffer(
  source: Uint8Array,
  srcWidth: number,
  srcHeight: number,
  options: PinPixelTransformOptions,
): PinPixelTransformResult {
  const w = Math.max(1, Math.round(srcWidth));
  const h = Math.max(1, Math.round(srcHeight));
  const rotation = normalizePinRotation(options.rotation);
  const { flipX, flipY } = options;

  if (rotation === 0 && !flipX && !flipY) {
    return { data: source, width: w, height: h };
  }

  const outW = isQuarterTurnRotation(rotation) ? h : w;
  const outH = isQuarterTurnRotation(rotation) ? w : h;
  const out = new Uint8Array(outW * outH * 4);

  for (let sy = 0; sy < h; sy += 1) {
    for (let sx = 0; sx < w; sx += 1) {
      let rx: number;
      let ry: number;
      switch (rotation) {
        case 90:
          rx = h - 1 - sy;
          ry = sx;
          break;
        case 180:
          rx = w - 1 - sx;
          ry = h - 1 - sy;
          break;
        case 270:
          rx = sy;
          ry = w - 1 - sx;
          break;
        default:
          rx = sx;
          ry = sy;
          break;
      }

      const dx = flipX ? outW - 1 - rx : rx;
      const dy = flipY ? outH - 1 - ry : ry;

      const srcIdx = (sy * w + sx) * 4;
      const dstIdx = (dy * outW + dx) * 4;
      out[dstIdx] = source[srcIdx] ?? 0;
      out[dstIdx + 1] = source[srcIdx + 1] ?? 0;
      out[dstIdx + 2] = source[srcIdx + 2] ?? 0;
      out[dstIdx + 3] = source[srcIdx + 3] ?? 255;
    }
  }

  return { data: out, width: outW, height: outH };
}

/**
 * Inverse-maps a display-space normalized coordinate (`[0, 1] × [0, 1]`) on a rotated/flipped
 * pin surface back to the exact integer pixel coordinate in the unrotated source image.
 */
export function mapPinDisplayPointToSourcePixel(params: {
  readonly normX: number;
  readonly normY: number;
  readonly srcWidth: number;
  readonly srcHeight: number;
  readonly rotation: PinRotation;
  readonly flipX: boolean;
  readonly flipY: boolean;
}): { readonly x: number; readonly y: number } {
  const w = Math.max(1, Math.round(params.srcWidth));
  const h = Math.max(1, Math.round(params.srcHeight));
  const rotation = normalizePinRotation(params.rotation);
  const outW = isQuarterTurnRotation(rotation) ? h : w;
  const outH = isQuarterTurnRotation(rotation) ? w : h;

  const clampedNormX = Math.min(1, Math.max(0, Number.isFinite(params.normX) ? params.normX : 0));
  const clampedNormY = Math.min(1, Math.max(0, Number.isFinite(params.normY) ? params.normY : 0));

  const dx = Math.min(outW - 1, Math.max(0, Math.floor(clampedNormX * outW)));
  const dy = Math.min(outH - 1, Math.max(0, Math.floor(clampedNormY * outH)));

  const rx = params.flipX ? outW - 1 - dx : dx;
  const ry = params.flipY ? outH - 1 - dy : dy;

  let sx: number;
  let sy: number;
  switch (rotation) {
    case 90:
      sx = ry;
      sy = h - 1 - rx;
      break;
    case 180:
      sx = w - 1 - rx;
      sy = h - 1 - ry;
      break;
    case 270:
      sx = w - 1 - ry;
      sy = rx;
      break;
    default:
      sx = rx;
      sy = ry;
      break;
  }

  return {
    x: Math.min(w - 1, Math.max(0, sx)),
    y: Math.min(h - 1, Math.max(0, sy)),
  };
}
