import { nativeImage, nativeTheme } from "electron";

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

/**
 * Signed distance to an axis-aligned rounded rectangle centered at (cx, cy).
 * Negative inside, 0 on edge, positive outside.
 */
function sdfRoundedRect(
  px: number,
  py: number,
  cx: number,
  cy: number,
  halfW: number,
  halfH: number,
  radius: number,
): number {
  const dx = Math.abs(px - cx) - (halfW - radius);
  const dy = Math.abs(py - cy) - (halfH - radius);
  const outside = Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
  const inside = Math.min(Math.max(dx, dy), 0);
  return outside + inside - radius;
}

/**
 * Signed distance to a line segment from (ax, ay) to (bx, by).
 */
function sdfSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const denom = bax * bax + bay * bay;
  const t = denom > 0 ? Math.max(0, Math.min(1, (pax * bax + pay * bay) / denom)) : 0;
  return Math.hypot(pax - bax * t, pay - bay * t);
}

/**
 * Evaluates anti-aliased viewfinder reticle coverage in [0, 1] for a square canvas of size `size`.
 */
function viewfinderCoverage(
  px: number,
  py: number,
  size: number,
  inset: number,
  arm: number,
  strokeRadius: number,
  dotRadius: number,
): number {
  const min = inset;
  const max = size - inset;
  const segments: readonly (readonly [number, number, number, number])[] = [
    // Top-left
    [min, min + arm, min, min],
    [min, min, min + arm, min],
    // Top-right
    [max - arm, min, max, min],
    [max, min, max, min + arm],
    // Bottom-right
    [max, max - arm, max, max],
    [max, max, max - arm, max],
    // Bottom-left
    [min + arm, max, min, max],
    [min, max, min, max - arm],
  ];

  let minDist = Number.POSITIVE_INFINITY;
  for (const [ax, ay, bx, by] of segments) {
    const d = sdfSegment(px, py, ax, ay, bx, by) - strokeRadius;
    if (d < minDist) minDist = d;
  }

  const center = size / 2;
  const dotDist = Math.hypot(px - center, py - center) - dotRadius;
  if (dotDist < minDist) minDist = dotDist;

  return Math.max(0, Math.min(1, 0.5 - minDist));
}

function shouldUseDarkTraySurface(): boolean {
  if (process.platform === "win32") {
    return nativeTheme.shouldUseDarkColorsForSystemIntegratedUI;
  }
  return nativeTheme.shouldUseDarkColors;
}

/**
 * Crisp 18x18pt (@2x Retina 36x36px) viewfinder icon for the menu bar / system tray.
 * On macOS uses a monochrome Template image; on Windows/Linux adapts stroke color to system theme.
 * Uses nativeImage.createFromBitmap because Electron's createFromDataURL does not decode SVG.
 */
export function createTrayIcon(): Electron.NativeImage {
  const size = 36;
  const buffer = Buffer.alloc(size * size * 4);
  const isMac = process.platform === "darwin";
  const fg = isMac ? 0 : shouldUseDarkTraySurface() ? 245 : 24;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const cov = viewfinderCoverage(x + 0.5, y + 0.5, size, 6.5, 6.5, 1.55, 3.1);
      const alpha = clampByte(cov * 255);
      const premul = isMac ? 0 : clampByte(fg * cov);
      const offset = (y * size + x) * 4;
      buffer[offset] = premul;
      buffer[offset + 1] = premul;
      buffer[offset + 2] = premul;
      buffer[offset + 3] = alpha;
    }
  }

  const icon = nativeImage.createFromBitmap(buffer, {
    width: size,
    height: size,
    scaleFactor: 2,
  });
  if (isMac) {
    icon.setTemplateImage(true);
  }
  return icon;
}

/**
 * Compact 18x18pt (@2x Retina 36x36px) menu bar icon for active recording / paused state.
 * Renders monochrome viewfinder strokes + a high-contrast red (recording) or amber (paused)
 * status dot badge without calling tray.setTitle() so the menu bar never widens near the notch.
 */
export function createRecordingTrayIcon(paused = false): Electron.NativeImage {
  const size = 36;
  const buffer = Buffer.alloc(size * size * 4);
  const darkMenuBar = shouldUseDarkTraySurface();
  const fg = darkMenuBar ? 250 : 18;
  const halo = darkMenuBar ? 12 : 250;

  // High-contrast status dot badge (bottom-right quadrant)
  const badgeCx = 26.5;
  const badgeCy = 26.5;
  const badgeRadius = 6.2;
  const haloRadius = 8.0;
  // RGB for #ef4444 (red) or #f59e0b (amber)
  const dotR = paused ? 245 : 239;
  const dotG = paused ? 158 : 68;
  const dotB = paused ? 11 : 68;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const px = x + 0.5;
      const py = y + 0.5;

      const baseCov = viewfinderCoverage(px, py, size, 6.5, 6.5, 1.55, 2.2);
      const distToBadge = Math.hypot(px - badgeCx, py - badgeCy);
      const haloCov = Math.max(0, Math.min(1, 0.5 - (distToBadge - haloRadius)));
      const dotCov = Math.max(0, Math.min(1, 0.5 - (distToBadge - badgeRadius)));

      // Composite: base viewfinder -> subtle contrast halo -> crisp status dot
      let r = fg;
      let g = fg;
      let b = fg;
      let a = baseCov;

      if (haloCov > 0) {
        const outA = haloCov * 0.85 + a * (1 - haloCov * 0.85);
        if (outA > 0) {
          r = (halo * haloCov * 0.85 + r * a * (1 - haloCov * 0.85)) / outA;
          g = (halo * haloCov * 0.85 + g * a * (1 - haloCov * 0.85)) / outA;
          b = (halo * haloCov * 0.85 + b * a * (1 - haloCov * 0.85)) / outA;
          a = outA;
        }
      }

      if (dotCov > 0) {
        const outA = dotCov + a * (1 - dotCov);
        if (outA > 0) {
          r = (dotR * dotCov + r * a * (1 - dotCov)) / outA;
          g = (dotG * dotCov + g * a * (1 - dotCov)) / outA;
          b = (dotB * dotCov + b * a * (1 - dotCov)) / outA;
          a = outA;
        }
      }

      const offset = (y * size + x) * 4;
      // Electron createFromBitmap uses premultiplied BGRA on macOS
      buffer[offset] = clampByte(b * a);
      buffer[offset + 1] = clampByte(g * a);
      buffer[offset + 2] = clampByte(r * a);
      buffer[offset + 3] = clampByte(a * 255);
    }
  }

  return nativeImage.createFromBitmap(buffer, {
    width: size,
    height: size,
    scaleFactor: 2,
  });
}

/**
 * Crisp 48x48pt (@2x Retina 96x96px) Pure Black Vercel-style viewfinder badge
 * used as the native macOS NSDraggingSession icon when dragging .app into System Settings.
 */
export function createAppDragIcon(): Electron.NativeImage {
  const size = 96;
  const buffer = Buffer.alloc(size * size * 4);
  const half = size / 2;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const px = x + 0.5;
      const py = y + 0.5;
      const boxDist = sdfRoundedRect(px, py, half, half, 44, 44, 21);
      const boxAlpha = Math.max(0, Math.min(1, 0.5 - boxDist));
      if (boxAlpha <= 0) continue;

      // 2px crisp hairline border along the inner edge of the rounded square
      const borderAlpha = Math.max(0, Math.min(1, 1 - Math.abs(boxDist + 1.2) / 1.2)) * 0.28;
      const fgCov = viewfinderCoverage(px, py, size, 26, 13, 2.5, 5.8);

      // Monochrome (#0a0a0a base + subtle white hairline + #fafafa viewfinder)
      const baseWithBorder = 10 * (1 - borderAlpha) + 255 * borderAlpha;
      const gray = baseWithBorder * (1 - fgCov) + 250 * fgCov;

      // Premultiplied BGRA (R === G === B for monochrome)
      const premul = clampByte(gray * boxAlpha);
      const alpha = clampByte(boxAlpha * 255);
      const offset = (y * size + x) * 4;
      buffer[offset] = premul;
      buffer[offset + 1] = premul;
      buffer[offset + 2] = premul;
      buffer[offset + 3] = alpha;
    }
  }

  return nativeImage.createFromBitmap(buffer, {
    width: size,
    height: size,
    scaleFactor: 2,
  });
}
