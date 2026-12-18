export type ColorFormat = "hex" | "rgb" | "hsl" | "hsv";

export const COLOR_FORMAT_ORDER: readonly ColorFormat[] = ["hex", "rgb", "hsl", "hsv"] as const;

export interface RgbColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a?: number;
}

export interface HslColor {
  readonly h: number;
  readonly s: number;
  readonly l: number;
}

export interface HsvColor {
  readonly h: number;
  readonly s: number;
  readonly v: number;
}

export interface ParsedColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
  /** `#RRGGBB` when opaque, `#RRGGBBAA` when translucent */
  readonly hex: string;
  /** Always `#RRGGBB` */
  readonly rgbHex: string;
  readonly rgbString: string;
  readonly hslString: string;
  readonly hsvString: string;
  readonly contrastText: "#171717" | "#fafafa";
}

function clampByte(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(255, Math.max(0, Math.round(value)));
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(1, Math.max(0, value));
}

function toHexByte(n: number): string {
  return clampByte(n).toString(16).padStart(2, "0").toUpperCase();
}

function formatAlpha(alpha: number): string {
  const rounded = Math.round(clampUnit(alpha) * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : String(rounded);
}

export function nextColorFormat(current: ColorFormat): ColorFormat {
  const index = COLOR_FORMAT_ORDER.indexOf(current);
  if (index < 0) return COLOR_FORMAT_ORDER[0]!;
  return COLOR_FORMAT_ORDER[(index + 1) % COLOR_FORMAT_ORDER.length]!;
}

export function getColorFormatLabel(format: ColorFormat): string {
  switch (format) {
    case "hex":
      return "HEX";
    case "rgb":
      return "RGB";
    case "hsl":
      return "HSL";
    case "hsv":
      return "HSV";
  }
}

export function rgbToHex(r: number, g: number, b: number, a?: number): string {
  const base = `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
  if (a !== undefined && Number.isFinite(a) && a < 0.999) {
    return `${base}${toHexByte(clampUnit(a) * 255)}`;
  }
  return base;
}

export function rgbToHsl(r: number, g: number, b: number): HslColor {
  const rn = clampByte(r) / 255;
  const gn = clampByte(g) / 255;
  const bn = clampByte(b) / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const delta = max - min;
  const l = (max + min) / 2;

  let h = 0;
  let s = 0;
  if (delta > 0) {
    s = delta / (1 - Math.abs(2 * l - 1));
    if (max === rn) {
      h = ((gn - bn) / delta) % 6;
    } else if (max === gn) {
      h = (bn - rn) / delta + 2;
    } else {
      h = (rn - gn) / delta + 4;
    }
    h *= 60;
    if (h < 0) h += 360;
  }

  return {
    h: Math.round(h) % 360,
    s: Math.round(s * 100),
    l: Math.round(l * 100),
  };
}

export function rgbToHsv(r: number, g: number, b: number): HsvColor {
  const rn = clampByte(r) / 255;
  const gn = clampByte(g) / 255;
  const bn = clampByte(b) / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const delta = max - min;

  let h = 0;
  if (delta > 0) {
    if (max === rn) {
      h = ((gn - bn) / delta) % 6;
    } else if (max === gn) {
      h = (bn - rn) / delta + 2;
    } else {
      h = (rn - gn) / delta + 4;
    }
    h *= 60;
    if (h < 0) h += 360;
  }

  const s = max === 0 ? 0 : delta / max;
  return {
    h: Math.round(h) % 360,
    s: Math.round(s * 100),
    v: Math.round(max * 100),
  };
}

export function hslToRgb(h: number, sPercent: number, lPercent: number): RgbColor {
  const hue = ((h % 360) + 360) % 360;
  const s = Math.min(100, Math.max(0, sPercent)) / 100;
  const l = Math.min(100, Math.max(0, lPercent)) / 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = l - c / 2;

  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (hue < 60) {
    r1 = c;
    g1 = x;
  } else if (hue < 120) {
    r1 = x;
    g1 = c;
  } else if (hue < 180) {
    g1 = c;
    b1 = x;
  } else if (hue < 240) {
    g1 = x;
    b1 = c;
  } else if (hue < 300) {
    r1 = x;
    b1 = c;
  } else {
    r1 = c;
    b1 = x;
  }

  return {
    r: clampByte((r1 + m) * 255),
    g: clampByte((g1 + m) * 255),
    b: clampByte((b1 + m) * 255),
  };
}

export function formatColorValue(color: RgbColor, format: ColorFormat): string {
  const r = clampByte(color.r);
  const g = clampByte(color.g);
  const b = clampByte(color.b);
  const hasAlpha = color.a !== undefined && Number.isFinite(color.a) && color.a < 0.999;
  const alpha = hasAlpha ? clampUnit(color.a!) : 1;

  switch (format) {
    case "hex":
      return rgbToHex(r, g, b, hasAlpha ? alpha : undefined);
    case "rgb":
      return hasAlpha ? `rgba(${r}, ${g}, ${b}, ${formatAlpha(alpha)})` : `rgb(${r}, ${g}, ${b})`;
    case "hsl": {
      const { h, s, l } = rgbToHsl(r, g, b);
      return hasAlpha
        ? `hsla(${h}, ${s}%, ${l}%, ${formatAlpha(alpha)})`
        : `hsl(${h}, ${s}%, ${l}%)`;
    }
    case "hsv": {
      const { h, s, v } = rgbToHsv(r, g, b);
      return `hsv(${h}, ${s}%, ${v}%)`;
    }
  }
}

function srgbChannelToLinear(channel: number): number {
  const c = clampByte(channel) / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

export function pickContrastTextColor(r: number, g: number, b: number): "#171717" | "#fafafa" {
  const luminance =
    0.2126 * srgbChannelToLinear(r) +
    0.7152 * srgbChannelToLinear(g) +
    0.0722 * srgbChannelToLinear(b);
  return luminance > 0.179 ? "#171717" : "#fafafa";
}

function buildParsedColor(r: number, g: number, b: number, a = 1): ParsedColor {
  const cr = clampByte(r);
  const cg = clampByte(g);
  const cb = clampByte(b);
  const ca = clampUnit(a);
  const color: RgbColor = { r: cr, g: cg, b: cb, a: ca };
  return {
    r: cr,
    g: cg,
    b: cb,
    a: ca,
    hex: formatColorValue(color, "hex"),
    rgbHex: rgbToHex(cr, cg, cb),
    rgbString: formatColorValue(color, "rgb"),
    hslString: formatColorValue(color, "hsl"),
    hsvString: formatColorValue(color, "hsv"),
    contrastText: pickContrastTextColor(cr, cg, cb),
  };
}

function parseAlphaToken(token: string): number | null {
  const trimmed = token.trim();
  if (!trimmed) return null;
  if (trimmed.endsWith("%")) {
    const num = Number(trimmed.slice(0, -1));
    if (!Number.isFinite(num) || num < 0 || num > 100) return null;
    return num / 100;
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0 || num > 1) return null;
  return num;
}

function parseRgbChannel(token: string): number | null {
  const trimmed = token.trim();
  if (!trimmed) return null;
  if (trimmed.endsWith("%")) {
    const num = Number(trimmed.slice(0, -1));
    if (!Number.isFinite(num) || num < 0 || num > 100) return null;
    return Math.round((num / 100) * 255);
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0 || num > 255) return null;
  return Math.round(num);
}

const HEX_COLOR_RE = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const RGB_FUNC_RE = /^rgba?\(\s*([^)]+)\s*\)$/i;
const HSL_FUNC_RE = /^hsla?\(\s*([^)]+)\s*\)$/i;

/**
 * Parses standalone CSS / hex color strings (`#RGB`, `#RGBA`, `#RRGGBB`, `#RRGGBBAA`,
 * `rgb(...)`, `rgba(...)`, `hsl(...)`, `hsla(...)`). Returns `null` for non-color text.
 */
export function parseColorText(input: string): ParsedColor | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 64 || /[\r\n]/.test(trimmed)) {
    return null;
  }

  const hexMatch = HEX_COLOR_RE.exec(trimmed);
  if (hexMatch) {
    const digits = hexMatch[1]!;
    if (digits.length === 3 || digits.length === 4) {
      const r = Number.parseInt(digits[0]! + digits[0]!, 16);
      const g = Number.parseInt(digits[1]! + digits[1]!, 16);
      const b = Number.parseInt(digits[2]! + digits[2]!, 16);
      const a = digits.length === 4 ? Number.parseInt(digits[3]! + digits[3]!, 16) / 255 : 1;
      return buildParsedColor(r, g, b, a);
    }
    const r = Number.parseInt(digits.slice(0, 2), 16);
    const g = Number.parseInt(digits.slice(2, 4), 16);
    const b = Number.parseInt(digits.slice(4, 6), 16);
    const a = digits.length === 8 ? Number.parseInt(digits.slice(6, 8), 16) / 255 : 1;
    return buildParsedColor(r, g, b, a);
  }

  const rgbMatch = RGB_FUNC_RE.exec(trimmed);
  if (rgbMatch) {
    const body = rgbMatch[1]!;
    const hasComma = body.includes(",");
    const [channelsPart, slashAlpha] = body.split("/");
    const parts = (channelsPart ?? "")
      .trim()
      .split(hasComma ? /\s*,\s*/ : /\s+/)
      .filter(Boolean);
    if (slashAlpha !== undefined) {
      if (parts.length !== 3) return null;
      const r = parseRgbChannel(parts[0]!);
      const g = parseRgbChannel(parts[1]!);
      const b = parseRgbChannel(parts[2]!);
      const a = parseAlphaToken(slashAlpha);
      if (r === null || g === null || b === null || a === null) return null;
      return buildParsedColor(r, g, b, a);
    }
    if (parts.length !== 3 && parts.length !== 4) return null;
    const r = parseRgbChannel(parts[0]!);
    const g = parseRgbChannel(parts[1]!);
    const b = parseRgbChannel(parts[2]!);
    const a = parts.length === 4 ? parseAlphaToken(parts[3]!) : 1;
    if (r === null || g === null || b === null || a === null) return null;
    return buildParsedColor(r, g, b, a);
  }

  const hslMatch = HSL_FUNC_RE.exec(trimmed);
  if (hslMatch) {
    const body = hslMatch[1]!;
    const hasComma = body.includes(",");
    const [channelsPart, slashAlpha] = body.split("/");
    const parts = (channelsPart ?? "")
      .trim()
      .split(hasComma ? /\s*,\s*/ : /\s+/)
      .filter(Boolean);
    const rawHue = parts[0]?.replace(/deg$/i, "") ?? "";
    const rawSat = parts[1] ?? "";
    const rawLight = parts[2] ?? "";
    if (!rawSat.endsWith("%") || !rawLight.endsWith("%")) return null;
    const h = Number(rawHue);
    const s = Number(rawSat.slice(0, -1));
    const l = Number(rawLight.slice(0, -1));
    if (!Number.isFinite(h) || !Number.isFinite(s) || !Number.isFinite(l)) return null;
    if (s < 0 || s > 100 || l < 0 || l > 100) return null;

    let a = 1;
    if (slashAlpha !== undefined) {
      if (parts.length !== 3) return null;
      const parsedAlpha = parseAlphaToken(slashAlpha);
      if (parsedAlpha === null) return null;
      a = parsedAlpha;
    } else if (parts.length === 4) {
      const parsedAlpha = parseAlphaToken(parts[3]!);
      if (parsedAlpha === null) return null;
      a = parsedAlpha;
    } else if (parts.length !== 3) {
      return null;
    }

    const rgb = hslToRgb(h, s, l);
    return buildParsedColor(rgb.r, rgb.g, rgb.b, a);
  }

  return null;
}
