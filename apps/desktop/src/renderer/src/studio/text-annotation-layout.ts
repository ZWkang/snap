import {
  getInkSpec,
  type InkTokenId,
  type Point,
  type Rect,
  type TextBackgroundTokenId,
} from "@snap/core";

export const TEXT_SANS_FONT_STACK =
  '"Geist Variable", -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif';
export const TEXT_MONO_FONT_STACK =
  '"JetBrains Mono Variable", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

export const TEXT_PILL_PAD_X = 8;
export const TEXT_PILL_PAD_Y = 4;
export const TEXT_PILL_RADIUS = 6;
export const TEXT_UNFRAMED_PAD = 2;

/** Extra logical pixels reserved on the right of the active input so the caret never clips. */
export const TEXT_EDITOR_CARET_BUFFER_PX = 2;
/** Minimum logical content width for an active single-character editor so clicking inside stays usable. */
export const TEXT_EDITOR_MIN_CONTENT_WIDTH_PX = 8;
/** Minimum logical hit-test target dimensions so very short text annotations remain easy to click/select. */
export const TEXT_MIN_HIT_WIDTH_PX = 36;
export const TEXT_MIN_HIT_HEIGHT_PX = 28;
export const TEXT_EDITOR_PLACEHOLDER = "输入文字";

export interface TextTypographySpec {
  readonly fontFamily: string;
  readonly fontWeight: 500 | 600;
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly canvasFont: string;
}

export interface TextSurfaceSpec {
  readonly textColor: string;
  readonly backgroundColor: string;
  readonly borderColor: string;
}

export interface TextVisualBoundsParams {
  readonly position: Point;
  readonly lines: readonly string[];
  readonly fontFamily: "sans" | "mono";
  readonly fontSize: number;
  readonly withPill: boolean;
  readonly measureLine: (line: string) => number;
}

export interface InlineTextEditorGeometryParams {
  readonly position: Point;
  readonly cropOrigin: Point;
  readonly imageOffset: Point;
  readonly scale: number;
  readonly displayWidth: number;
  readonly fontFamily: "sans" | "mono";
  readonly fontSize: number;
  readonly withPill: boolean;
}

export interface InlineTextEditorGeometry {
  readonly left: number;
  readonly top: number;
  readonly height: number;
  readonly minWidth: number;
  readonly maxWidth: number;
  readonly padX: number;
  readonly padRight: number;
  readonly padY: number;
  readonly borderRadius: number;
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly borderWidth: number;
}

export function getTextTypographySpec(
  fontFamily: "sans" | "mono",
  rawFontSize: number,
): TextTypographySpec {
  const fontSize = Math.max(10, Number.isFinite(rawFontSize) ? rawFontSize : 14);
  const lineHeight = Math.round(fontSize * 1.35);
  const fontWeight = fontFamily === "mono" ? 500 : 600;
  const stack = fontFamily === "mono" ? TEXT_MONO_FONT_STACK : TEXT_SANS_FONT_STACK;
  return {
    fontFamily: stack,
    fontWeight,
    fontSize,
    lineHeight,
    canvasFont: `${fontWeight} ${fontSize}px ${stack}`,
  };
}

const VALID_TEXT_BACKGROUNDS: ReadonlySet<string> = new Set<TextBackgroundTokenId>([
  "none",
  "crimson",
  "amber",
  "emerald",
  "cobalt",
  "violet",
  "obsidian",
  "chalk",
]);

export function resolveTextBackground(
  ink: InkTokenId,
  withPill: boolean,
  background?: TextBackgroundTokenId,
): TextBackgroundTokenId {
  if (background && VALID_TEXT_BACKGROUNDS.has(background)) {
    return background;
  }
  if (!withPill) return "none";
  return ink === "obsidian" ? "chalk" : "obsidian";
}

export function getContrastingInkForBackground(background: InkTokenId): InkTokenId {
  return background === "chalk" || background === "amber" ? "obsidian" : "chalk";
}

export function getContrastingBackgroundForInk(ink: InkTokenId): InkTokenId {
  return ink === "obsidian" ? "chalk" : "obsidian";
}

export function getTextSurfaceSpec(
  ink: InkTokenId,
  withPill: boolean,
  background?: TextBackgroundTokenId,
): TextSurfaceSpec {
  const inkSpec = getInkSpec(ink);
  const resolvedBg = resolveTextBackground(inkSpec.id, withPill, background);
  if (resolvedBg === "none") {
    return {
      textColor: inkSpec.hex,
      backgroundColor: "transparent",
      borderColor: "transparent",
    };
  }
  if (resolvedBg === "obsidian") {
    return {
      textColor: inkSpec.id === "obsidian" ? "#ffffff" : inkSpec.hex,
      backgroundColor: "#0a0a0a",
      borderColor: "rgba(255, 255, 255, 0.16)",
    };
  }
  if (resolvedBg === "chalk") {
    return {
      textColor: inkSpec.id === "chalk" ? "#171717" : inkSpec.hex,
      backgroundColor: "#fafafa",
      borderColor: "rgba(23, 23, 23, 0.16)",
    };
  }
  const bgSpec = getInkSpec(resolvedBg);
  return {
    textColor: inkSpec.id === resolvedBg ? bgSpec.fg : inkSpec.hex,
    backgroundColor: bgSpec.hex,
    borderColor: resolvedBg === "amber" ? "rgba(23, 23, 23, 0.16)" : "rgba(255, 255, 255, 0.18)",
  };
}

/**
 * Fallback character-width estimator when Canvas 2D is unavailable (e.g., Node tests).
 */
export function estimateTextLineWidthFallback(line: string, fontSize: number): number {
  const safeFontSize = Math.max(10, Number.isFinite(fontSize) ? fontSize : 14);
  let units = 0;
  for (const ch of line) {
    const cp = ch.codePointAt(0) ?? 0;
    units += cp > 0x2e7f ? 1.0 : 0.62;
  }
  return units * safeFontSize;
}

/**
 * Computes the true rendered visual bounding box of a TextAnnotationNode in logical document space
 * (matching drawTextNode's exact pill or unframed text geometry without artificial min-width inflation).
 */
export function computeTextVisualBounds({
  position,
  lines,
  fontFamily,
  fontSize,
  withPill,
  measureLine,
}: TextVisualBoundsParams): Rect {
  const typography = getTextTypographySpec(fontFamily, fontSize);
  let maxLineWidth = 0;
  for (const line of lines) {
    const measured = measureLine(line);
    if (Number.isFinite(measured) && measured > maxLineWidth) {
      maxLineWidth = measured;
    }
  }
  const textHeight = Math.max(typography.lineHeight, lines.length * typography.lineHeight);
  const padX = withPill ? TEXT_PILL_PAD_X : TEXT_UNFRAMED_PAD;
  const padY = withPill ? TEXT_PILL_PAD_Y : TEXT_UNFRAMED_PAD;

  return {
    x: position.x - padX,
    y: position.y - padY,
    width: maxLineWidth + padX * 2,
    height: textHeight + padY * 2,
  };
}

/**
 * Computes the interactive hit-test rectangle for a text annotation by expanding around
 * its true visual bounds to preserve a comfortable minimum click/double-click target
 * without distorting the finished rendered geometry or selection outline.
 */
export function computeTextHitBounds(
  visualBounds: Rect,
  extraTolerance = 4,
  minWidth = TEXT_MIN_HIT_WIDTH_PX,
  minHeight = TEXT_MIN_HIT_HEIGHT_PX,
): Rect {
  const width = Math.max(minWidth, visualBounds.width + extraTolerance * 2);
  const height = Math.max(minHeight, visualBounds.height + extraTolerance * 2);
  const centerX = visualBounds.x + visualBounds.width / 2;
  const centerY = visualBounds.y + visualBounds.height / 2;
  return {
    x: centerX - width / 2,
    y: centerY - height / 2,
    width,
    height,
  };
}

/**
 * Computes screen-space geometry for the inline text editor overlay so its position,
 * typography, padding, height, and radius align with drawTextNode at any zoom scale.
 */
export function computeInlineTextEditorGeometry({
  position,
  cropOrigin,
  imageOffset,
  scale,
  displayWidth,
  fontFamily,
  fontSize,
  withPill,
}: InlineTextEditorGeometryParams): InlineTextEditorGeometry {
  const safeScale = Math.max(0.25, Number.isFinite(scale) ? scale : 1);
  const typography = getTextTypographySpec(fontFamily, fontSize);
  const logicalPadX = withPill ? TEXT_PILL_PAD_X : TEXT_UNFRAMED_PAD;
  const logicalPadY = withPill ? TEXT_PILL_PAD_Y : TEXT_UNFRAMED_PAD;

  const left = (position.x - logicalPadX - cropOrigin.x + imageOffset.x) * safeScale;
  const top = (position.y - logicalPadY - cropOrigin.y + imageOffset.y) * safeScale;
  const padX = logicalPadX * safeScale;
  const padRight = (logicalPadX + TEXT_EDITOR_CARET_BUFFER_PX) * safeScale;
  const padY = logicalPadY * safeScale;
  const scaledFontSize = typography.fontSize * safeScale;
  const scaledLineHeight = typography.lineHeight * safeScale;
  const height = (typography.lineHeight + logicalPadY * 2) * safeScale;
  const minWidth =
    (logicalPadX * 2 + TEXT_EDITOR_MIN_CONTENT_WIDTH_PX + TEXT_EDITOR_CARET_BUFFER_PX) * safeScale;
  const availableRight = Math.max(minWidth, displayWidth - left);

  return {
    left,
    top,
    height,
    minWidth,
    maxWidth: availableRight,
    padX,
    padRight,
    padY,
    borderRadius: (withPill ? TEXT_PILL_RADIUS : 4) * safeScale,
    fontSize: scaledFontSize,
    lineHeight: scaledLineHeight,
    borderWidth: Math.max(1, safeScale),
  };
}
