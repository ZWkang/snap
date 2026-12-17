import type { Writable } from "node:stream";
import {
  buildSmoothedCursorTrack,
  evaluateVideoFrame,
  getInkSpec,
  sourceNormToStage,
  sourcePixelToStage,
  type CalloutAnnotationNode,
  type EvaluatedVideoFrame,
  type InkSpec,
  type Point,
  type VideoGlobalEffects,
} from "@snap/core";
import type { WindowsEffectsOverlayPlan } from "./effects-filter";

interface RgbaColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

interface ClipBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly radius: number;
}

// Crisp 5x7 bitmap font for ASCII + keystroke symbols (each row is 5 bits MSB..LSB)
const FONT_5X7: Readonly<Record<string, readonly number[]>> = {
  " ": [0, 0, 0, 0, 0, 0, 0],
  "!": [4, 4, 4, 4, 4, 0, 4],
  '"': [10, 10, 0, 0, 0, 0, 0],
  "#": [10, 31, 10, 10, 31, 10, 0],
  $: [4, 15, 20, 14, 5, 30, 4],
  "%": [25, 26, 4, 4, 11, 19, 0],
  "&": [12, 18, 20, 8, 21, 18, 13],
  "'": [4, 4, 0, 0, 0, 0, 0],
  "(": [2, 4, 8, 8, 8, 4, 2],
  ")": [8, 4, 2, 2, 2, 4, 8],
  "*": [0, 21, 14, 31, 14, 21, 0],
  "+": [0, 4, 4, 31, 4, 4, 0],
  ",": [0, 0, 0, 0, 4, 4, 8],
  "-": [0, 0, 0, 31, 0, 0, 0],
  ".": [0, 0, 0, 0, 0, 12, 12],
  "/": [1, 2, 2, 4, 8, 8, 16],
  "0": [14, 17, 19, 21, 25, 17, 14],
  "1": [4, 12, 4, 4, 4, 4, 14],
  "2": [14, 17, 1, 6, 8, 16, 31],
  "3": [30, 1, 1, 14, 1, 1, 30],
  "4": [2, 6, 10, 18, 31, 2, 2],
  "5": [31, 16, 30, 1, 1, 17, 14],
  "6": [6, 8, 16, 30, 17, 17, 14],
  "7": [31, 1, 2, 4, 8, 8, 8],
  "8": [14, 17, 17, 14, 17, 17, 14],
  "9": [14, 17, 17, 15, 1, 2, 12],
  ":": [0, 12, 12, 0, 12, 12, 0],
  ";": [0, 4, 4, 0, 4, 4, 8],
  "<": [2, 4, 8, 16, 8, 4, 2],
  "=": [0, 0, 31, 0, 31, 0, 0],
  ">": [8, 4, 2, 1, 2, 4, 8],
  "?": [14, 17, 1, 2, 4, 0, 4],
  "@": [14, 17, 23, 21, 23, 16, 14],
  A: [14, 17, 17, 31, 17, 17, 17],
  B: [30, 17, 17, 30, 17, 17, 30],
  C: [14, 17, 16, 16, 16, 17, 14],
  D: [28, 18, 17, 17, 17, 18, 28],
  E: [31, 16, 16, 30, 16, 16, 31],
  F: [31, 16, 16, 30, 16, 16, 16],
  G: [14, 17, 16, 23, 17, 17, 15],
  H: [17, 17, 17, 31, 17, 17, 17],
  I: [14, 4, 4, 4, 4, 4, 14],
  J: [7, 2, 2, 2, 2, 18, 12],
  K: [17, 18, 20, 24, 20, 18, 17],
  L: [16, 16, 16, 16, 16, 16, 31],
  M: [17, 27, 21, 21, 17, 17, 17],
  N: [17, 25, 21, 19, 17, 17, 17],
  O: [14, 17, 17, 17, 17, 17, 14],
  P: [30, 17, 17, 30, 16, 16, 16],
  Q: [14, 17, 17, 17, 21, 18, 13],
  R: [30, 17, 17, 30, 20, 18, 17],
  S: [15, 16, 16, 14, 1, 1, 30],
  T: [31, 4, 4, 4, 4, 4, 4],
  U: [17, 17, 17, 17, 17, 17, 14],
  V: [17, 17, 17, 17, 17, 10, 4],
  W: [17, 17, 17, 21, 21, 27, 17],
  X: [17, 17, 10, 4, 10, 17, 17],
  Y: [17, 17, 10, 4, 4, 4, 4],
  Z: [31, 1, 2, 4, 8, 16, 31],
  "[": [14, 8, 8, 8, 8, 8, 14],
  "\\": [16, 8, 8, 4, 2, 2, 1],
  "]": [14, 2, 2, 2, 2, 2, 14],
  "^": [4, 10, 17, 0, 0, 0, 0],
  _: [0, 0, 0, 0, 0, 0, 31],
  "`": [8, 4, 0, 0, 0, 0, 0],
  a: [0, 0, 14, 1, 15, 17, 15],
  b: [16, 16, 22, 25, 17, 17, 30],
  c: [0, 0, 14, 16, 16, 17, 14],
  d: [1, 1, 13, 19, 17, 17, 15],
  e: [0, 0, 14, 17, 31, 16, 14],
  f: [6, 9, 8, 28, 8, 8, 8],
  g: [0, 15, 17, 17, 15, 1, 14],
  h: [16, 16, 22, 25, 17, 17, 17],
  i: [4, 0, 12, 4, 4, 4, 14],
  j: [2, 0, 6, 2, 2, 18, 12],
  k: [16, 16, 18, 20, 24, 20, 18],
  l: [12, 4, 4, 4, 4, 4, 14],
  m: [0, 0, 26, 21, 21, 21, 17],
  n: [0, 0, 22, 25, 17, 17, 17],
  o: [0, 0, 14, 17, 17, 17, 14],
  p: [0, 0, 30, 17, 30, 16, 16],
  q: [0, 0, 13, 19, 15, 1, 1],
  r: [0, 0, 22, 25, 16, 16, 16],
  s: [0, 0, 14, 16, 14, 1, 30],
  t: [8, 8, 28, 8, 8, 9, 6],
  u: [0, 0, 17, 17, 17, 19, 13],
  v: [0, 0, 17, 17, 17, 10, 4],
  w: [0, 0, 17, 17, 21, 21, 10],
  x: [0, 0, 17, 10, 4, 10, 17],
  y: [0, 0, 17, 17, 15, 1, 14],
  z: [0, 0, 31, 2, 4, 8, 31],
  "{": [6, 8, 8, 16, 8, 8, 6],
  "|": [4, 4, 4, 4, 4, 4, 4],
  "}": [12, 2, 2, 1, 2, 2, 12],
  "~": [0, 0, 10, 21, 0, 0, 0],
  "↑": [4, 14, 21, 4, 4, 4, 4],
  "↓": [4, 4, 4, 4, 21, 14, 4],
  "←": [0, 4, 8, 31, 8, 4, 0],
  "→": [0, 4, 2, 31, 2, 4, 0],
  "↵": [0, 1, 5, 9, 31, 8, 4],
  "⇥": [0, 5, 3, 31, 3, 5, 0],
  "⌫": [0, 7, 13, 25, 13, 7, 0],
  "⌦": [0, 28, 22, 19, 22, 28, 0],
  "⌘": [10, 31, 10, 10, 31, 10, 0],
  "⌃": [4, 10, 17, 0, 0, 0, 0],
  "⌥": [24, 4, 4, 2, 3, 0, 0],
  "⇧": [4, 14, 21, 10, 10, 14, 0],
};

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  if (max < min) return min;
  return Math.min(Math.max(v, min), max);
}

function parseHexColor(hex: string, fallback: RgbaColor): RgbaColor {
  const cleaned = hex.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{6}$/.test(cleaned)) {
    return {
      r: Number.parseInt(cleaned.slice(0, 2), 16),
      g: Number.parseInt(cleaned.slice(2, 4), 16),
      b: Number.parseInt(cleaned.slice(4, 6), 16),
      a: 1,
    };
  }
  return fallback;
}

function parseCssRgba(css: string, fallback: RgbaColor): RgbaColor {
  const match = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(
    css.trim(),
  );
  if (match) {
    return {
      r: Math.round(clamp(Number(match[1]), 0, 255)),
      g: Math.round(clamp(Number(match[2]), 0, 255)),
      b: Math.round(clamp(Number(match[3]), 0, 255)),
      a: match[4] !== undefined ? clamp(Number(match[4]), 0, 1) : 1,
    };
  }
  return parseHexColor(css, fallback);
}

function resolveInkColors(spec: InkSpec): {
  readonly main: RgbaColor;
  readonly halo: RgbaColor;
  readonly fg: RgbaColor;
} {
  return {
    main: parseHexColor(spec.hex, { r: 229, g: 72, b: 77, a: 1 }),
    halo: parseCssRgba(spec.halo, { r: 17, g: 17, b: 19, a: 0.62 }),
    fg: parseHexColor(spec.fg, { r: 255, g: 255, b: 255, a: 1 }),
  };
}

/**
 * Signed distance to a rounded rectangle centered at `(cx, cy)` with half-extents `(hw, hh)`.
 * Negative inside, positive outside.
 */
function roundedRectSdf(
  px: number,
  py: number,
  cx: number,
  cy: number,
  hw: number,
  hh: number,
  r: number,
): number {
  const qx = Math.abs(px - cx) - (hw - r);
  const qy = Math.abs(py - cy) - (hh - r);
  const ox = qx > 0 ? qx : 0;
  const oy = qy > 0 ? qy : 0;
  const inner = qx > qy ? qx : qy;
  return Math.hypot(ox, oy) + (inner < 0 ? inner : 0) - r;
}

function clipCoverage(px: number, py: number, clip: ClipBounds): number {
  if (
    px < clip.x - 1 ||
    px > clip.x + clip.width + 1 ||
    py < clip.y - 1 ||
    py > clip.y + clip.height + 1
  ) {
    return 0;
  }
  if (clip.radius <= 0.25) {
    return px >= clip.x && px < clip.x + clip.width && py >= clip.y && py < clip.y + clip.height
      ? 1
      : 0;
  }
  const cx = clip.x + clip.width * 0.5;
  const cy = clip.y + clip.height * 0.5;
  const d = roundedRectSdf(px, py, cx, cy, clip.width * 0.5, clip.height * 0.5, clip.radius);
  return clamp(0.5 - d, 0, 1);
}

/**
 * Straight-RGBA Porter-Duff source-over pixel blend matching FFmpeg `-pix_fmt rgba` overlay input.
 */
function blendPixel(
  buf: Uint8Array,
  idx: number,
  sr: number,
  sg: number,
  sb: number,
  sa: number,
): void {
  if (sa <= 0.002) return;
  const daByte = buf[idx + 3]!;
  if (daByte === 0) {
    buf[idx] = sr;
    buf[idx + 1] = sg;
    buf[idx + 2] = sb;
    buf[idx + 3] = Math.round(clamp(sa, 0, 1) * 255);
    return;
  }
  if (sa >= 0.996) {
    buf[idx] = sr;
    buf[idx + 1] = sg;
    buf[idx + 2] = sb;
    buf[idx + 3] = 255;
    return;
  }
  const da = daByte / 255;
  const invSa = 1 - sa;
  const outA = sa + da * invSa;
  if (outA <= 0) return;
  const invOutA = 1 / outA;
  const dr = buf[idx]!;
  const dg = buf[idx + 1]!;
  const db = buf[idx + 2]!;
  buf[idx] = Math.round((sr * sa + dr * da * invSa) * invOutA);
  buf[idx + 1] = Math.round((sg * sa + dg * da * invSa) * invOutA);
  buf[idx + 2] = Math.round((sb * sa + db * da * invSa) * invOutA);
  buf[idx + 3] = Math.round(clamp(outA, 0, 1) * 255);
}

function drawFilledRoundedRect(
  buf: Uint8Array,
  width: number,
  height: number,
  clip: ClipBounds,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
  color: RgbaColor,
  opacity: number,
): void {
  const alpha = color.a * opacity;
  if (alpha <= 0.002 || w <= 0 || h <= 0) return;
  const r = clamp(radius, 0, Math.min(w, h) * 0.5);
  const cx = x + w * 0.5;
  const cy = y + h * 0.5;
  const hw = w * 0.5;
  const hh = h * 0.5;

  const x0 = Math.max(Math.floor(clip.x), Math.floor(x - 1), 0);
  const x1 = Math.min(Math.ceil(clip.x + clip.width) - 1, Math.ceil(x + w + 1), width - 1);
  const y0 = Math.max(Math.floor(clip.y), Math.floor(y - 1), 0);
  const y1 = Math.min(Math.ceil(clip.y + clip.height) - 1, Math.ceil(y + h + 1), height - 1);

  for (let py = y0; py <= y1; py += 1) {
    const rowOff = py * width * 4;
    const cyCoord = py + 0.5;
    for (let px = x0; px <= x1; px += 1) {
      const cxCoord = px + 0.5;
      const d = roundedRectSdf(cxCoord, cyCoord, cx, cy, hw, hh, r);
      if (d >= 0.5) continue;
      const cov = clamp(0.5 - d, 0, 1) * clipCoverage(cxCoord, cyCoord, clip);
      if (cov <= 0.002) continue;
      blendPixel(buf, rowOff + px * 4, color.r, color.g, color.b, alpha * cov);
    }
  }
}

function drawStrokedRoundedRect(
  buf: Uint8Array,
  width: number,
  height: number,
  clip: ClipBounds,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
  lineWidth: number,
  color: RgbaColor,
  opacity: number,
): void {
  const alpha = color.a * opacity;
  if (alpha <= 0.002 || w <= 0 || h <= 0 || lineWidth <= 0) return;
  const r = clamp(radius, 0, Math.min(w, h) * 0.5);
  const halfStroke = lineWidth * 0.5;
  const cx = x + w * 0.5;
  const cy = y + h * 0.5;
  const hw = w * 0.5;
  const hh = h * 0.5;
  const pad = halfStroke + 1.5;

  const x0 = Math.max(Math.floor(clip.x), Math.floor(x - pad), 0);
  const x1 = Math.min(Math.ceil(clip.x + clip.width) - 1, Math.ceil(x + w + pad), width - 1);
  const y0 = Math.max(Math.floor(clip.y), Math.floor(y - pad), 0);
  const y1 = Math.min(Math.ceil(clip.y + clip.height) - 1, Math.ceil(y + h + pad), height - 1);

  const innerSkipX0 = Math.ceil(x + halfStroke + 1.5 + r);
  const innerSkipX1 = Math.floor(x + w - halfStroke - 1.5 - r);
  const innerSkipY0 = y + halfStroke + 1.5;
  const innerSkipY1 = y + h - halfStroke - 1.5;

  for (let py = y0; py <= y1; py += 1) {
    const rowOff = py * width * 4;
    const cyCoord = py + 0.5;
    const canSkipInterior =
      cyCoord > innerSkipY0 && cyCoord < innerSkipY1 && innerSkipX1 > innerSkipX0;
    for (let px = x0; px <= x1; px += 1) {
      if (canSkipInterior && px >= innerSkipX0 && px < innerSkipX1) {
        px = innerSkipX1 - 1;
        continue;
      }
      const cxCoord = px + 0.5;
      const d = Math.abs(roundedRectSdf(cxCoord, cyCoord, cx, cy, hw, hh, r)) - halfStroke;
      if (d >= 0.5) continue;
      const cov = clamp(0.5 - d, 0, 1) * clipCoverage(cxCoord, cyCoord, clip);
      if (cov <= 0.002) continue;
      blendPixel(buf, rowOff + px * 4, color.r, color.g, color.b, alpha * cov);
    }
  }
}

function drawFilledCircle(
  buf: Uint8Array,
  width: number,
  height: number,
  clip: ClipBounds,
  cx: number,
  cy: number,
  radius: number,
  color: RgbaColor,
  opacity: number,
): void {
  const alpha = color.a * opacity;
  if (alpha <= 0.002 || radius <= 0) return;
  const pad = radius + 1.5;
  const x0 = Math.max(Math.floor(clip.x), Math.floor(cx - pad), 0);
  const x1 = Math.min(Math.ceil(clip.x + clip.width) - 1, Math.ceil(cx + pad), width - 1);
  const y0 = Math.max(Math.floor(clip.y), Math.floor(cy - pad), 0);
  const y1 = Math.min(Math.ceil(clip.y + clip.height) - 1, Math.ceil(cy + pad), height - 1);

  for (let py = y0; py <= y1; py += 1) {
    const rowOff = py * width * 4;
    const dy = py + 0.5 - cy;
    for (let px = x0; px <= x1; px += 1) {
      const dx = px + 0.5 - cx;
      const d = Math.hypot(dx, dy) - radius;
      if (d >= 0.5) continue;
      const cov = clamp(0.5 - d, 0, 1) * clipCoverage(px + 0.5, py + 0.5, clip);
      if (cov <= 0.002) continue;
      blendPixel(buf, rowOff + px * 4, color.r, color.g, color.b, alpha * cov);
    }
  }
}

function drawStrokedEllipse(
  buf: Uint8Array,
  width: number,
  height: number,
  clip: ClipBounds,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  lineWidth: number,
  color: RgbaColor,
  opacity: number,
): void {
  const alpha = color.a * opacity;
  if (alpha <= 0.002 || rx <= 0.5 || ry <= 0.5 || lineWidth <= 0) return;
  const halfStroke = lineWidth * 0.5;
  const pad = halfStroke + 1.5;
  const x0 = Math.max(Math.floor(clip.x), Math.floor(cx - rx - pad), 0);
  const x1 = Math.min(Math.ceil(clip.x + clip.width) - 1, Math.ceil(cx + rx + pad), width - 1);
  const y0 = Math.max(Math.floor(clip.y), Math.floor(cy - ry - pad), 0);
  const y1 = Math.min(Math.ceil(clip.y + clip.height) - 1, Math.ceil(cy + ry + pad), height - 1);

  const invRx = 1 / rx;
  const invRy = 1 / ry;
  const invRx2 = invRx * invRx;
  const invRy2 = invRy * invRy;

  for (let py = y0; py <= y1; py += 1) {
    const rowOff = py * width * 4;
    const dy = py + 0.5 - cy;
    for (let px = x0; px <= x1; px += 1) {
      const dx = px + 0.5 - cx;
      const nx = dx * invRx;
      const ny = dy * invRy;
      const k0 = Math.hypot(nx, ny);
      if (k0 < 1e-4) continue;
      const grad = Math.hypot(dx * invRx2, dy * invRy2);
      const signedDist = (k0 - 1) / Math.max(1e-5, grad);
      const d = Math.abs(signedDist) - halfStroke;
      if (d >= 0.5) continue;
      const cov = clamp(0.5 - d, 0, 1) * clipCoverage(px + 0.5, py + 0.5, clip);
      if (cov <= 0.002) continue;
      blendPixel(buf, rowOff + px * 4, color.r, color.g, color.b, alpha * cov);
    }
  }
}

function distToSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const vx = bx - ax;
  const vy = by - ay;
  const lenSq = vx * vx + vy * vy;
  if (lenSq < 1e-6) return Math.hypot(px - ax, py - ay);
  const t = clamp(((px - ax) * vx + (py - ay) * vy) / lenSq, 0, 1);
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

interface LineSegment {
  readonly ax: number;
  readonly ay: number;
  readonly bx: number;
  readonly by: number;
}

/**
 * Draws a set of connected or disjoint line segments with uniform opacity (no double-darkening at joints).
 */
function drawSegmentsUniform(
  buf: Uint8Array,
  width: number,
  height: number,
  clip: ClipBounds,
  segments: readonly LineSegment[],
  lineWidth: number,
  color: RgbaColor,
  opacity: number,
): void {
  const alpha = color.a * opacity;
  if (alpha <= 0.002 || segments.length === 0 || lineWidth <= 0) return;
  const halfStroke = lineWidth * 0.5;
  const pad = halfStroke + 1.5;

  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const s of segments) {
    if (s.ax < minX) minX = s.ax;
    if (s.bx < minX) minX = s.bx;
    if (s.ax > maxX) maxX = s.ax;
    if (s.bx > maxX) maxX = s.bx;
    if (s.ay < minY) minY = s.ay;
    if (s.by < minY) minY = s.by;
    if (s.ay > maxY) maxY = s.ay;
    if (s.by > maxY) maxY = s.by;
  }

  const x0 = Math.max(Math.floor(clip.x), Math.floor(minX - pad), 0);
  const x1 = Math.min(Math.ceil(clip.x + clip.width) - 1, Math.ceil(maxX + pad), width - 1);
  const y0 = Math.max(Math.floor(clip.y), Math.floor(minY - pad), 0);
  const y1 = Math.min(Math.ceil(clip.y + clip.height) - 1, Math.ceil(maxY + pad), height - 1);

  for (let py = y0; py <= y1; py += 1) {
    const rowOff = py * width * 4;
    const cy = py + 0.5;
    for (let px = x0; px <= x1; px += 1) {
      const cx = px + 0.5;
      let minDist = Number.POSITIVE_INFINITY;
      for (let i = 0; i < segments.length; i += 1) {
        const s = segments[i]!;
        const d = distToSegment(cx, cy, s.ax, s.ay, s.bx, s.by);
        if (d < minDist) minDist = d;
      }
      const d = minDist - halfStroke;
      if (d >= 0.5) continue;
      const cov = clamp(0.5 - d, 0, 1) * clipCoverage(cx, cy, clip);
      if (cov <= 0.002) continue;
      blendPixel(buf, rowOff + px * 4, color.r, color.g, color.b, alpha * cov);
    }
  }
}

function pointInPolygon(px: number, py: number, pts: readonly Point[]): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i]!.x;
    const yi = pts[i]!.y;
    const xj = pts[j]!.x;
    const yj = pts[j]!.y;
    const intersects = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function drawPolygonFillAndStroke(
  buf: Uint8Array,
  width: number,
  height: number,
  clip: ClipBounds,
  pts: readonly Point[],
  fillColor: RgbaColor | null,
  strokeColor: RgbaColor | null,
  strokeWidth: number,
  opacity: number,
): void {
  if (pts.length < 3 || opacity <= 0.002) return;
  const halfStroke = strokeWidth * 0.5;
  const pad = halfStroke + 1.5;

  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }

  const x0 = Math.max(Math.floor(clip.x), Math.floor(minX - pad), 0);
  const x1 = Math.min(Math.ceil(clip.x + clip.width) - 1, Math.ceil(maxX + pad), width - 1);
  const y0 = Math.max(Math.floor(clip.y), Math.floor(minY - pad), 0);
  const y1 = Math.min(Math.ceil(clip.y + clip.height) - 1, Math.ceil(maxY + pad), height - 1);

  for (let py = y0; py <= y1; py += 1) {
    const rowOff = py * width * 4;
    const cy = py + 0.5;
    for (let px = x0; px <= x1; px += 1) {
      const cx = px + 0.5;
      let edgeDist = Number.POSITIVE_INFINITY;
      for (let i = 0; i < pts.length; i += 1) {
        const a = pts[i]!;
        const b = pts[(i + 1) % pts.length]!;
        const d = distToSegment(cx, cy, a.x, a.y, b.x, b.y);
        if (d < edgeDist) edgeDist = d;
      }
      const inside = pointInPolygon(cx, cy, pts);
      const signed = inside ? -edgeDist : edgeDist;
      const clipCov = clipCoverage(cx, cy, clip);
      if (clipCov <= 0.002) continue;

      if (fillColor) {
        const fillCov = clamp(0.5 - signed, 0, 1) * clipCov;
        if (fillCov > 0.002) {
          blendPixel(
            buf,
            rowOff + px * 4,
            fillColor.r,
            fillColor.g,
            fillColor.b,
            fillColor.a * opacity * fillCov,
          );
        }
      }
      if (strokeColor && strokeWidth > 0) {
        const strokeCov = clamp(0.5 - (edgeDist - halfStroke), 0, 1) * clipCov;
        if (strokeCov > 0.002) {
          blendPixel(
            buf,
            rowOff + px * 4,
            strokeColor.r,
            strokeColor.g,
            strokeColor.b,
            strokeColor.a * opacity * strokeCov,
          );
        }
      }
    }
  }
}

function measureBitmapText(text: string, fontSize: number): { width: number; height: number } {
  const chars = Array.from(text);
  const cellScale = Math.max(1, fontSize / 7);
  const advance = cellScale * 6;
  const width = Math.max(cellScale * 5, chars.length * advance - cellScale);
  return { width, height: cellScale * 7 };
}

function drawBitmapTextCentered(
  buf: Uint8Array,
  width: number,
  height: number,
  clip: ClipBounds,
  text: string,
  centerX: number,
  centerY: number,
  fontSize: number,
  color: RgbaColor,
  opacity: number,
): void {
  const alpha = color.a * opacity;
  if (alpha <= 0.002 || !text) return;
  const chars = Array.from(text);
  const cellScale = Math.max(1, fontSize / 7);
  const advance = cellScale * 6;
  const totalW = Math.max(cellScale * 5, chars.length * advance - cellScale);
  const totalH = cellScale * 7;
  const startX = centerX - totalW * 0.5;
  const startY = centerY - totalH * 0.5;

  for (let ci = 0; ci < chars.length; ci += 1) {
    const ch = chars[ci]!;
    const gx = startX + ci * advance;
    const glyph = FONT_5X7[ch];
    if (!glyph) {
      // Clean proportional placeholder outline for non-ASCII / CJK glyphs without native font engine
      drawStrokedRoundedRect(
        buf,
        width,
        height,
        clip,
        gx + cellScale * 0.4,
        startY + cellScale * 0.6,
        cellScale * 4.2,
        cellScale * 5.8,
        cellScale * 0.8,
        Math.max(1, cellScale * 0.75),
        color,
        opacity,
      );
      continue;
    }

    for (let row = 0; row < 7; row += 1) {
      const bits = glyph[row]!;
      if (bits === 0) continue;
      for (let col = 0; col < 5; col += 1) {
        if (((bits >>> (4 - col)) & 1) === 0) continue;
        const rx0 = Math.max(Math.floor(clip.x), Math.floor(gx + col * cellScale), 0);
        const rx1 = Math.min(
          Math.ceil(clip.x + clip.width) - 1,
          Math.ceil(gx + (col + 1) * cellScale) - 1,
          width - 1,
        );
        const ry0 = Math.max(Math.floor(clip.y), Math.floor(startY + row * cellScale), 0);
        const ry1 = Math.min(
          Math.ceil(clip.y + clip.height) - 1,
          Math.ceil(startY + (row + 1) * cellScale) - 1,
          height - 1,
        );
        for (let py = ry0; py <= ry1; py += 1) {
          const rowOff = py * width * 4;
          for (let px = rx0; px <= rx1; px += 1) {
            const cov = clipCoverage(px + 0.5, py + 0.5, clip);
            if (cov <= 0.002) continue;
            blendPixel(buf, rowOff + px * 4, color.r, color.g, color.b, alpha * cov);
          }
        }
      }
    }
  }
}

function drawSpotlightsLayer(
  buf: Uint8Array,
  width: number,
  height: number,
  clip: ClipBounds,
  frame: EvaluatedVideoFrame,
): void {
  if (frame.spotlights.length === 0) return;

  let maxDim = 0;
  const holes: Array<{
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
    readonly cx: number;
    readonly cy: number;
    readonly hw: number;
    readonly hh: number;
    readonly r: number;
  }> = [];

  for (const item of frame.spotlights) {
    const dim = clamp(item.block.dimOpacity, 0.1, 0.92) * item.opacity;
    if (dim > maxDim) maxDim = dim;
    const r = item.block.rect;
    const tl = sourceNormToStage(r.x, r.y, frame.stage, frame.camera);
    const br = sourceNormToStage(r.x + r.width, r.y + r.height, frame.stage, frame.camera);
    const w = Math.max(1, br.x - tl.x);
    const h = Math.max(1, br.y - tl.y);
    const rad = clamp(item.block.radius, 0, Math.min(w, h) * 0.5);
    holes.push({
      x: tl.x,
      y: tl.y,
      w,
      h,
      cx: tl.x + w * 0.5,
      cy: tl.y + h * 0.5,
      hw: w * 0.5,
      hh: h * 0.5,
      r: rad,
    });
  }
  if (maxDim <= 0.005) return;

  const x0 = Math.max(0, Math.floor(clip.x));
  const x1 = Math.min(width - 1, Math.ceil(clip.x + clip.width) - 1);
  const y0 = Math.max(0, Math.floor(clip.y));
  const y1 = Math.min(height - 1, Math.ceil(clip.y + clip.height) - 1);
  const dimByte = Math.round(clamp(maxDim, 0, 1) * 255);
  const safeInnerY0 = clip.y + clip.radius + 1;
  const safeInnerY1 = clip.y + clip.height - clip.radius - 1;
  const safeInnerX0 = clip.x + clip.radius + 1;
  const safeInnerX1 = clip.x + clip.width - clip.radius - 1;

  for (let py = y0; py <= y1; py += 1) {
    const cy = py + 0.5;
    const rowOff = py * width * 4;
    const rowInsideClipInterior = clip.radius <= 0.25 || (cy >= safeInnerY0 && cy <= safeInnerY1);

    for (let px = x0; px <= x1; px += 1) {
      const cx = px + 0.5;
      let holeCov = 0;
      for (let i = 0; i < holes.length; i += 1) {
        const hole = holes[i]!;
        if (
          cx < hole.x - 1 ||
          cx > hole.x + hole.w + 1 ||
          cy < hole.y - 1 ||
          cy > hole.y + hole.h + 1
        ) {
          continue;
        }
        const d = roundedRectSdf(cx, cy, hole.cx, hole.cy, hole.hw, hole.hh, hole.r);
        if (d <= -0.5) {
          holeCov = 1;
          break;
        }
        if (d < 0.5) {
          const c = clamp(0.5 - d, 0, 1);
          if (c > holeCov) holeCov = c;
        }
      }
      if (holeCov >= 0.998) continue;

      const idx = rowOff + px * 4;
      if (
        holeCov <= 0.002 &&
        rowInsideClipInterior &&
        (clip.radius <= 0.25 || (cx >= safeInnerX0 && cx <= safeInnerX1)) &&
        buf[idx + 3] === 0
      ) {
        buf[idx] = 0;
        buf[idx + 1] = 0;
        buf[idx + 2] = 0;
        buf[idx + 3] = dimByte;
        continue;
      }

      const frameCov =
        rowInsideClipInterior && (clip.radius <= 0.25 || (cx >= safeInnerX0 && cx <= safeInnerX1))
          ? 1
          : clipCoverage(cx, cy, clip);
      const effectiveAlpha = maxDim * (1 - holeCov) * frameCov;
      if (effectiveAlpha > 0.002) {
        blendPixel(buf, idx, 0, 0, 0, effectiveAlpha);
      }
    }
  }
}

function drawCalloutAnnotation(
  buf: Uint8Array,
  width: number,
  height: number,
  clip: ClipBounds,
  ann: CalloutAnnotationNode,
  frame: EvaluatedVideoFrame,
  stageScale: number,
  opacity: number,
): void {
  const colors = resolveInkColors(getInkSpec(ann.ink));
  const lineW = Math.max(1.5, ann.strokeWidth * stageScale);
  const mapPt = (pt: Point): Point => sourcePixelToStage(pt.x, pt.y, frame.stage, frame.camera);

  switch (ann.type) {
    case "rect": {
      const tl = mapPt({ x: ann.rect.x, y: ann.rect.y });
      const br = mapPt({ x: ann.rect.x + ann.rect.width, y: ann.rect.y + ann.rect.height });
      const w = Math.max(1, br.x - tl.x);
      const h = Math.max(1, br.y - tl.y);
      const r = Math.min(ann.radius * stageScale, w * 0.5, h * 0.5);
      if (ann.fillOpacity > 0.005) {
        drawFilledRoundedRect(
          buf,
          width,
          height,
          clip,
          tl.x,
          tl.y,
          w,
          h,
          r,
          colors.main,
          ann.fillOpacity * opacity,
        );
      }
      if (ann.halo) {
        drawStrokedRoundedRect(
          buf,
          width,
          height,
          clip,
          tl.x,
          tl.y,
          w,
          h,
          r,
          lineW + 2.5,
          colors.halo,
          opacity,
        );
      }
      drawStrokedRoundedRect(
        buf,
        width,
        height,
        clip,
        tl.x,
        tl.y,
        w,
        h,
        r,
        lineW,
        colors.main,
        opacity,
      );
      break;
    }

    case "ellipse": {
      const tl = mapPt({ x: ann.rect.x, y: ann.rect.y });
      const br = mapPt({ x: ann.rect.x + ann.rect.width, y: ann.rect.y + ann.rect.height });
      const rx = Math.max(1, (br.x - tl.x) * 0.5);
      const ry = Math.max(1, (br.y - tl.y) * 0.5);
      const cx = tl.x + rx;
      const cy = tl.y + ry;
      if (ann.halo) {
        drawStrokedEllipse(
          buf,
          width,
          height,
          clip,
          cx,
          cy,
          rx,
          ry,
          lineW + 2.5,
          colors.halo,
          opacity,
        );
      }
      drawStrokedEllipse(buf, width, height, clip, cx, cy, rx, ry, lineW, colors.main, opacity);
      break;
    }

    case "line":
    case "arrow": {
      const p0 = mapPt(ann.start);
      const p1 = mapPt(ann.end);
      const segments: LineSegment[] = [];
      let tangentAngle = Math.atan2(p1.y - p0.y, p1.x - p0.x);

      const curveOffset =
        ann.type === "arrow" && Number.isFinite(ann.curveOffset) ? (ann.curveOffset ?? 0) : 0;
      if (Math.abs(curveOffset) > 0.5) {
        const midX = (p0.x + p1.x) * 0.5;
        const midY = (p0.y + p1.y) * 0.5;
        const dx = p1.x - p0.x;
        const dy = p1.y - p0.y;
        const len = Math.max(1, Math.hypot(dx, dy));
        const ctrlX = midX - (dy / len) * curveOffset * stageScale;
        const ctrlY = midY + (dx / len) * curveOffset * stageScale;
        const steps = 16;
        let prevX = p0.x;
        let prevY = p0.y;
        for (let s = 1; s <= steps; s += 1) {
          const t = s / steps;
          const mt = 1 - t;
          const qx = mt * mt * p0.x + 2 * mt * t * ctrlX + t * t * p1.x;
          const qy = mt * mt * p0.y + 2 * mt * t * ctrlY + t * t * p1.y;
          segments.push({ ax: prevX, ay: prevY, bx: qx, by: qy });
          prevX = qx;
          prevY = qy;
        }
        tangentAngle = Math.atan2(p1.y - ctrlY, p1.x - ctrlX);
      } else {
        segments.push({ ax: p0.x, ay: p0.y, bx: p1.x, by: p1.y });
      }

      if (ann.type === "arrow") {
        const headLen = Math.max(10, lineW * 4);
        const wing = Math.PI / 6;
        segments.push(
          {
            ax: p1.x - headLen * Math.cos(tangentAngle - wing),
            ay: p1.y - headLen * Math.sin(tangentAngle - wing),
            bx: p1.x,
            by: p1.y,
          },
          {
            ax: p1.x - headLen * Math.cos(tangentAngle + wing),
            ay: p1.y - headLen * Math.sin(tangentAngle + wing),
            bx: p1.x,
            by: p1.y,
          },
        );
      }

      if (ann.halo) {
        drawSegmentsUniform(buf, width, height, clip, segments, lineW + 2.5, colors.halo, opacity);
      }
      drawSegmentsUniform(buf, width, height, clip, segments, lineW, colors.main, opacity);
      break;
    }

    case "freehand": {
      if (ann.points.length < 2) break;
      const segments: LineSegment[] = [];
      let prev = mapPt(ann.points[0]!);
      for (let i = 1; i < ann.points.length; i += 1) {
        const curr = mapPt(ann.points[i]!);
        segments.push({ ax: prev.x, ay: prev.y, bx: curr.x, by: curr.y });
        prev = curr;
      }
      const strokeW = ann.highlighter ? lineW * 3.5 : lineW;
      if (ann.halo && !ann.highlighter) {
        drawSegmentsUniform(
          buf,
          width,
          height,
          clip,
          segments,
          strokeW + 2.5,
          colors.halo,
          opacity,
        );
      }
      drawSegmentsUniform(
        buf,
        width,
        height,
        clip,
        segments,
        strokeW,
        colors.main,
        ann.highlighter ? opacity * 0.36 : opacity,
      );
      break;
    }

    case "step": {
      const c = mapPt(ann.position);
      const r = 13 * stageScale;
      if (ann.halo) {
        drawFilledCircle(buf, width, height, clip, c.x, c.y, r + 2, colors.halo, opacity);
      }
      drawFilledCircle(buf, width, height, clip, c.x, c.y, r, colors.main, opacity);
      drawBitmapTextCentered(
        buf,
        width,
        height,
        clip,
        String(ann.stepNumber),
        c.x,
        c.y,
        Math.max(10, Math.round(13 * stageScale)),
        colors.fg,
        opacity,
      );
      break;
    }

    case "text": {
      if (!ann.text) break;
      const pt = mapPt(ann.position);
      const fontSize = Math.max(11, Math.round(ann.fontSize * stageScale));
      const measured = measureBitmapText(ann.text, fontSize);
      const padX = 8 * stageScale;
      const padY = 4 * stageScale;
      const usePill = ann.background !== undefined ? ann.background !== "none" : ann.withPill;

      if (usePill) {
        const pillColors =
          ann.background && ann.background !== "none"
            ? resolveInkColors(getInkSpec(ann.background))
            : colors;
        const pillW = measured.width + padX * 2;
        const pillH = measured.height + padY * 2;
        drawFilledRoundedRect(
          buf,
          width,
          height,
          clip,
          pt.x,
          pt.y,
          pillW,
          pillH,
          6,
          pillColors.main,
          opacity * 0.96,
        );
        drawBitmapTextCentered(
          buf,
          width,
          height,
          clip,
          ann.text,
          pt.x + pillW * 0.5,
          pt.y + pillH * 0.5,
          fontSize,
          pillColors.fg,
          opacity,
        );
      } else {
        drawBitmapTextCentered(
          buf,
          width,
          height,
          clip,
          ann.text,
          pt.x + measured.width * 0.5,
          pt.y + measured.height * 0.5,
          fontSize,
          colors.main,
          opacity,
        );
      }
      break;
    }
  }
}

function drawVectorCursorLayer(
  buf: Uint8Array,
  width: number,
  height: number,
  clip: ClipBounds,
  frame: EvaluatedVideoFrame,
  globalEffects: VideoGlobalEffects,
): void {
  if (!frame.cursor.visible) return;
  const vr = frame.stage.videoFrameRect;
  const unit = clamp(vr.width / 1280, 0.75, 2.4);

  // Expanding click ripple rings / pulses
  for (const ripple of frame.cursor.ripples) {
    const pt = sourceNormToStage(ripple.x, ripple.y, frame.stage, frame.camera);
    const ease = 1 - (1 - ripple.progress) ** 3;
    const alpha = Math.max(0, 0.85 * (1 - ripple.progress));
    const radius = (6 + 26 * ease) * unit;
    const isRight = ripple.button === "right";
    if (globalEffects.cursor.clickRipple === "pulse") {
      drawFilledCircle(
        buf,
        width,
        height,
        clip,
        pt.x,
        pt.y,
        radius,
        isRight ? { r: 245, g: 158, b: 11, a: 1 } : { r: 250, g: 250, b: 255, a: 1 },
        alpha * 0.28,
      );
    }
    drawStrokedEllipse(
      buf,
      width,
      height,
      clip,
      pt.x,
      pt.y,
      radius,
      radius,
      2.2 * unit,
      isRight ? { r: 245, g: 158, b: 11, a: 1 } : { r: 255, g: 255, b: 255, a: 1 },
      alpha,
    );
  }

  if (frame.cursor.alpha <= 0.005) return;
  const pt = sourceNormToStage(frame.cursor.x, frame.cursor.y, frame.stage, frame.camera);
  const scale = frame.cursor.scale * unit;
  const alpha = frame.cursor.alpha;
  const shadowColor: RgbaColor = { r: 0, g: 0, b: 0, a: 0.32 };

  if (frame.cursor.shape === "ibeam") {
    const makeIbeam = (ox: number, oy: number): LineSegment[] => [
      {
        ax: pt.x + ox - 4 * scale,
        ay: pt.y + oy - 9 * scale,
        bx: pt.x + ox + 4 * scale,
        by: pt.y + oy - 9 * scale,
      },
      { ax: pt.x + ox, ay: pt.y + oy - 9 * scale, bx: pt.x + ox, by: pt.y + oy + 9 * scale },
      {
        ax: pt.x + ox - 4 * scale,
        ay: pt.y + oy + 9 * scale,
        bx: pt.x + ox + 4 * scale,
        by: pt.y + oy + 9 * scale,
      },
    ];
    drawSegmentsUniform(
      buf,
      width,
      height,
      clip,
      makeIbeam(0, 1.5 * scale),
      4.2 * scale,
      shadowColor,
      alpha,
    );
    drawSegmentsUniform(
      buf,
      width,
      height,
      clip,
      makeIbeam(0, 0),
      3.4 * scale,
      { r: 255, g: 255, b: 255, a: 1 },
      alpha,
    );
    drawSegmentsUniform(
      buf,
      width,
      height,
      clip,
      makeIbeam(0, 0),
      1.6 * scale,
      { r: 13, g: 13, b: 16, a: 1 },
      alpha,
    );
    return;
  }

  if (frame.cursor.shape === "pointer") {
    const r = 6.5 * scale;
    drawFilledCircle(
      buf,
      width,
      height,
      clip,
      pt.x,
      pt.y + 1.5 * scale,
      r + 1.2 * scale,
      shadowColor,
      alpha,
    );
    drawFilledCircle(
      buf,
      width,
      height,
      clip,
      pt.x,
      pt.y,
      r,
      { r: 15, g: 15, b: 20, a: 0.92 },
      alpha,
    );
    drawStrokedEllipse(
      buf,
      width,
      height,
      clip,
      pt.x,
      pt.y,
      r,
      r,
      1.8 * scale,
      { r: 255, g: 255, b: 255, a: 0.98 },
      alpha,
    );
    return;
  }

  const arrowLocal: readonly Point[] = [
    { x: 0, y: 0 },
    { x: 0, y: 18.2 },
    { x: 4.4, y: 14.2 },
    { x: 7.7, y: 20.6 },
    { x: 10.3, y: 19.3 },
    { x: 7.1, y: 12.9 },
    { x: 13.0, y: 12.5 },
  ];
  const shadowPoly = arrowLocal.map((p) => ({
    x: pt.x + p.x * scale,
    y: pt.y + (p.y + 1.5) * scale,
  }));
  const arrowPoly = arrowLocal.map((p) => ({
    x: pt.x + p.x * scale,
    y: pt.y + p.y * scale,
  }));

  drawPolygonFillAndStroke(
    buf,
    width,
    height,
    clip,
    shadowPoly,
    shadowColor,
    shadowColor,
    2.2 * scale,
    alpha,
  );
  drawPolygonFillAndStroke(
    buf,
    width,
    height,
    clip,
    arrowPoly,
    { r: 13, g: 13, b: 15, a: 1 },
    { r: 255, g: 255, b: 255, a: 1 },
    1.6 * scale,
    alpha,
  );
}

function drawKeystrokePillsLayer(
  buf: Uint8Array,
  width: number,
  height: number,
  clip: ClipBounds,
  frame: EvaluatedVideoFrame,
  globalEffects: VideoGlobalEffects,
): void {
  const pills = frame.keystrokes;
  if (!pills || pills.length === 0) return;

  const vr = frame.stage.videoFrameRect;
  const unit = clamp(vr.width / 1280, 0.75, 2.0);
  const fontSize = Math.round(14 * unit);
  const padX = 11 * unit;
  const pillH = 28 * unit;
  const gap = 7 * unit;
  const margin = 18 * unit;
  const radius = 7.5 * unit;

  const widths = pills.map((p) =>
    Math.max(pillH, measureBitmapText(p.label, fontSize).width + padX * 2),
  );
  const totalW = widths.reduce((acc, w) => acc + w, 0) + gap * Math.max(0, pills.length - 1);

  const pos = globalEffects.keystrokes?.position ?? "bottom-center";
  let curX =
    pos === "bottom-left"
      ? vr.x + margin
      : pos === "bottom-right"
        ? vr.x + vr.width - margin - totalW
        : vr.x + (vr.width - totalW) * 0.5;
  const pillY = vr.y + vr.height - margin - pillH;

  for (let i = 0; i < pills.length; i += 1) {
    const item = pills[i]!;
    const pillW = widths[i] ?? pillH;
    const alpha = clamp(item.alpha, 0, 1);
    if (alpha > 0.01) {
      drawFilledRoundedRect(
        buf,
        width,
        height,
        clip,
        curX,
        pillY,
        pillW,
        pillH,
        radius,
        { r: 15, g: 15, b: 18, a: 0.88 },
        alpha,
      );
      drawStrokedRoundedRect(
        buf,
        width,
        height,
        clip,
        curX,
        pillY,
        pillW,
        pillH,
        radius,
        1 * unit,
        { r: 255, g: 255, b: 255, a: 0.22 },
        alpha,
      );
      drawBitmapTextCentered(
        buf,
        width,
        height,
        clip,
        item.label,
        curX + pillW * 0.5,
        pillY + pillH * 0.5,
        fontSize,
        { r: 250, g: 250, b: 252, a: 1 },
        alpha,
      );
    }
    curX += pillW + gap;
  }
}

function quant(value: number, step = 1000): number {
  return Math.round(value * step);
}

/**
 * Computes a deterministic cache key for all visible overlay layers on `frame`.
 * Returns `""` when the frame has zero active overlays (reuses a shared transparent frame).
 */
export function computeOverlayFrameCacheKey(
  frame: EvaluatedVideoFrame,
  globalEffects: VideoGlobalEffects,
): string {
  const hasSpotlights = frame.spotlights.length > 0;
  const hasCallouts = frame.callouts.length > 0;
  const hasCursor =
    frame.cursor.visible && (frame.cursor.alpha > 0.005 || frame.cursor.ripples.length > 0);
  const hasKeystrokes = (frame.keystrokes?.length ?? 0) > 0;
  if (!hasSpotlights && !hasCallouts && !hasCursor && !hasKeystrokes) {
    return "";
  }

  const cam = `${quant(frame.camera.scale, 1000)},${quant(frame.camera.cropRect.x, 2000)},${quant(frame.camera.cropRect.y, 2000)}`;
  const parts: string[] = [cam];

  if (hasSpotlights) {
    parts.push(
      "S:" + frame.spotlights.map((s) => `${s.block.id}@${quant(s.opacity, 200)}`).join(","),
    );
  }
  if (hasCallouts) {
    parts.push(
      "C:" + frame.callouts.map((c) => `${c.block.id}@${quant(c.opacity, 200)}`).join(","),
    );
  }
  if (hasCursor) {
    const ripplesKey = frame.cursor.ripples
      .map((r) => `${quant(r.x, 1000)},${quant(r.y, 1000)},${r.button},${quant(r.progress, 200)}`)
      .join("|");
    parts.push(
      `P:${quant(frame.cursor.x, 2000)},${quant(frame.cursor.y, 2000)},${frame.cursor.shape},${quant(frame.cursor.alpha, 200)},${quant(frame.cursor.scale, 200)},${globalEffects.cursor.clickRipple},${ripplesKey}`,
    );
  }
  if (hasKeystrokes) {
    parts.push(
      `K:${globalEffects.keystrokes?.position ?? "bottom-center"}:` +
        frame.keystrokes!.map((k) => `${k.label}@${quant(k.alpha, 200)}`).join(","),
    );
  }

  return parts.join(";");
}

/**
 * Renders all active Video Studio overlay layers (spotlights, vector callouts, smoothed cursor,
 * click ripples, keystroke pills) into a straight-RGBA buffer sized `stageWidth x stageHeight`.
 */
export function renderEffectsOverlayFrame(
  frame: EvaluatedVideoFrame,
  globalEffects: VideoGlobalEffects,
  target?: Uint8Array,
): Uint8Array {
  const width = frame.stage.stageWidth;
  const height = frame.stage.stageHeight;
  const byteLength = width * height * 4;
  const buf = target && target.byteLength === byteLength ? target : new Uint8Array(byteLength);
  buf.fill(0);

  const vr = frame.stage.videoFrameRect;
  const clip: ClipBounds = {
    x: vr.x,
    y: vr.y,
    width: vr.width,
    height: vr.height,
    radius: Math.min(frame.stage.innerRadius, Math.min(vr.width, vr.height) * 0.5),
  };

  drawSpotlightsLayer(buf, width, height, clip, frame);

  const stageScale =
    vr.width / Math.max(1, frame.stage.sourceWidth * Math.max(1e-4, frame.camera.cropRect.width));
  for (const callout of frame.callouts) {
    drawCalloutAnnotation(
      buf,
      width,
      height,
      clip,
      callout.block.annotation,
      frame,
      stageScale,
      callout.opacity,
    );
  }

  drawVectorCursorLayer(buf, width, height, clip, frame, globalEffects);
  drawKeystrokePillsLayer(buf, width, height, clip, frame, globalEffects);

  return buf;
}

function waitForWritableDrain(writable: Writable, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted || writable.destroyed || writable.writableEnded) {
      resolve(false);
      return;
    }
    const cleanup = (): void => {
      writable.off("drain", onDrain);
      writable.off("close", onStop);
      writable.off("error", onStop);
      signal?.removeEventListener("abort", onStop);
    };
    const onDrain = (): void => {
      cleanup();
      resolve(true);
    };
    const onStop = (): void => {
      cleanup();
      resolve(false);
    };
    writable.once("drain", onDrain);
    writable.once("close", onStop);
    writable.once("error", onStop);
    signal?.addEventListener("abort", onStop, { once: true });
  });
}

const absorbLateWritableError = (): void => undefined;

/**
 * Streams deterministic RGBA overlay frames into FFmpeg's `pipe:0` with static-frame caching,
 * backpressure handling, AbortSignal cancellation, and clean EPIPE absorption.
 */
export async function streamEffectsOverlayToWritable(
  writable: Writable,
  plan: WindowsEffectsOverlayPlan,
  signal?: AbortSignal,
): Promise<{ readonly framesWritten: number; readonly framesRendered: number }> {
  let pipeBroken = false;
  const onPipeError = (): void => {
    pipeBroken = true;
  };
  writable.on("error", onPipeError);

  const byteLength = plan.stage.stageWidth * plan.stage.stageHeight * 4;
  const emptyFrame = new Uint8Array(byteLength);

  const smoothing =
    plan.doc.globalEffects.cursor.mode === "native-position"
      ? "none"
      : plan.doc.globalEffects.cursor.smoothing;
  const cursorTrack = buildSmoothedCursorTrack(
    plan.telemetry.cursorSamples,
    smoothing,
    plan.telemetry.clicks,
  );

  let lastKey: string | null = null;
  let lastPayload: Uint8Array = emptyFrame;
  let framesWritten = 0;
  let framesRendered = 0;
  const totalStreamFrames = plan.frameCount + Math.max(0, plan.padFrames);

  try {
    for (let frameIdx = 0; frameIdx < totalStreamFrames; frameIdx += 1) {
      if (signal?.aborted || pipeBroken || writable.destroyed || writable.writableEnded) {
        break;
      }

      const clampedIdx = Math.min(frameIdx, Math.max(0, plan.frameCount - 1));
      const timelineMs = (clampedIdx / plan.fps) * 1000;
      const evaluated = evaluateVideoFrame(plan.doc, plan.telemetry, timelineMs, cursorTrack);
      const cacheKey = computeOverlayFrameCacheKey(evaluated, plan.doc.globalEffects);

      if (cacheKey === "") {
        lastKey = "";
        lastPayload = emptyFrame;
      } else if (cacheKey !== lastKey) {
        // Allocate a fresh immutable buffer per distinct frame so queued Node Writable chunks can never alias.
        lastPayload = renderEffectsOverlayFrame(evaluated, plan.doc.globalEffects);
        lastKey = cacheKey;
        framesRendered += 1;
      }

      let ok: boolean;
      try {
        ok = writable.write(lastPayload);
      } catch {
        break;
      }
      framesWritten += 1;
      if (!ok) {
        const canContinue = await waitForWritableDrain(writable, signal);
        if (!canContinue) break;
      }
    }
  } finally {
    if (!writable.destroyed && !writable.writableEnded) {
      try {
        writable.end();
      } catch {
        // Ignore end error on already-closed ffmpeg stdin
      }
    }
    // Keep a closure-free error sink attached after detaching `onPipeError` so late async
    // libuv WriteWrap EPIPE errors emitted after resolve/end can never become uncaught errors.
    if (!writable.listeners("error").includes(absorbLateWritableError)) {
      writable.on("error", absorbLateWritableError);
    }
    writable.off("error", onPipeError);
  }

  return { framesWritten, framesRendered };
}
