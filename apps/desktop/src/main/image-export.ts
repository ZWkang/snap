import type { ImageExportFormat } from "@snap/core";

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
