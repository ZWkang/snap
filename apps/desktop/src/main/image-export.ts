import type { ImageExportFormat, ImageExportScale } from "@snap/core";

export const AI_EXPORT_MAX_LONGEST_EDGE = 1568;

export function computeScaledExportDimensions(
  pixelWidth: number,
  pixelHeight: number,
  scaleFactor: number,
  exportScale: ImageExportScale,
): { readonly width: number; readonly height: number } | null {
  if (
    exportScale === "original" ||
    !Number.isFinite(pixelWidth) ||
    !Number.isFinite(pixelHeight) ||
    pixelWidth <= 0 ||
    pixelHeight <= 0
  ) {
    return null;
  }

  const safeW = Math.max(1, Math.round(pixelWidth));
  const safeH = Math.max(1, Math.round(pixelHeight));

  if (exportScale === "1x") {
    const safeScale = Number.isFinite(scaleFactor) && scaleFactor > 1 ? scaleFactor : 1;
    if (safeScale <= 1.01) {
      return null;
    }
    const targetW = Math.max(1, Math.round(safeW / safeScale));
    const targetH = Math.max(1, Math.round(safeH / safeScale));
    return targetW < safeW || targetH < safeH ? { width: targetW, height: targetH } : null;
  }

  // "ai-1568"
  const longest = Math.max(safeW, safeH);
  if (longest <= AI_EXPORT_MAX_LONGEST_EDGE) {
    return null;
  }
  const ratio = AI_EXPORT_MAX_LONGEST_EDGE / longest;
  return {
    width: Math.max(1, Math.round(safeW * ratio)),
    height: Math.max(1, Math.round(safeH * ratio)),
  };
}

export interface ImageSaveDialogFilter {
  readonly name: string;
  readonly extensions: string[];
}

export function resolveExportFormatFromPath(
  filePath: string,
  fallback: ImageExportFormat = "png",
): ImageExportFormat {
  const lower = filePath.trim().toLowerCase();
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) {
    return "jpeg";
  }
  if (lower.endsWith(".png")) {
    return "png";
  }
  return fallback;
}

export function ensureImageFileExtension(filePath: string, format: ImageExportFormat): string {
  const trimmed = filePath.trim();
  const lower = trimmed.toLowerCase();
  if (format === "jpeg") {
    if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) {
      return trimmed;
    }
    return `${trimmed.replace(/\.png$/i, "")}.jpg`;
  }
  if (lower.endsWith(".png")) {
    return trimmed;
  }
  return `${trimmed.replace(/\.jpe?g$/i, "")}.png`;
}

export function buildImageSaveDialogFilters(
  preferredFormat: ImageExportFormat,
): ImageSaveDialogFilter[] {
  const pngFilter: ImageSaveDialogFilter = { name: "PNG 图像（无损）", extensions: ["png"] };
  const jpegFilter: ImageSaveDialogFilter = {
    name: "JPEG 图像（轻量）",
    extensions: ["jpg", "jpeg"],
  };
  return preferredFormat === "jpeg" ? [jpegFilter, pngFilter] : [pngFilter, jpegFilter];
}

export function clampJpegQuality(quality: number): number {
  if (!Number.isFinite(quality)) return 92;
  return Math.min(100, Math.max(60, Math.round(quality)));
}

/**
 * Composites premultiplied BGRA pixels with transparency (`a < 255`) onto opaque white
 * so JPEG encoding produces crisp light edges instead of black wedges around rounded frames.
 * Returns `null` when every pixel is already opaque (fast path with zero allocation).
 */
export function flattenPremultipliedBgraToWhite(bgra: Buffer): Buffer | null {
  let hasAlpha = false;
  for (let i = 3; i < bgra.length; i += 4) {
    if (bgra[i] !== 255) {
      hasAlpha = true;
      break;
    }
  }
  if (!hasAlpha) {
    return null;
  }
  const out = Buffer.allocUnsafe(bgra.length);
  for (let i = 0; i + 3 < bgra.length; i += 4) {
    const a = bgra[i + 3] ?? 255;
    if (a === 255) {
      out[i] = bgra[i] ?? 0;
      out[i + 1] = bgra[i + 1] ?? 0;
      out[i + 2] = bgra[i + 2] ?? 0;
      out[i + 3] = 255;
    } else {
      const invAlpha = 255 - a;
      out[i] = Math.min(255, (bgra[i] ?? 0) + invAlpha);
      out[i + 1] = Math.min(255, (bgra[i + 1] ?? 0) + invAlpha);
      out[i + 2] = Math.min(255, (bgra[i + 2] ?? 0) + invAlpha);
      out[i + 3] = 255;
    }
  }
  return out;
}

/**
 * Splits a filename into base + extension for appending collision suffixes (`-2`, `-3`, ...).
 */
export function buildCollisionCandidateFileName(fileName: string, attempt: number): string {
  if (attempt <= 1) return fileName;
  const dotIdx = fileName.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < fileName.length - 1) {
    return `${fileName.slice(0, dotIdx)}-${attempt}${fileName.slice(dotIdx)}`;
  }
  return `${fileName}-${attempt}`;
}

export function encodeImageForExport(
  pngBuffer: Buffer,
  format: ImageExportFormat,
  quality: number,
  encodePngToJpeg: (png: Buffer, clampedQuality: number) => Buffer,
): Buffer {
  if (format === "png") {
    return pngBuffer;
  }
  const encoded = encodePngToJpeg(pngBuffer, clampJpegQuality(quality));
  if (!encoded || encoded.byteLength === 0) {
    throw new Error("JPEG 图像编码失败");
  }
  return encoded;
}
