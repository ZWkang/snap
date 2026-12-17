import { createHash } from "node:crypto";
import { open, stat, type lstat } from "node:fs/promises";
import {
  createSnapDocument,
  createVideoProjectDocument,
  isVideoAsset,
  isVideoProjectDocumentV1,
  isVideoProjectDocumentV2,
  migrateVideoDocumentToV2,
  normalizeMediaKind,
  type FramePresetId,
  type MediaKind,
  type RecordingTarget,
  type Rect,
  type SnapDocument,
  type SnapDocumentSource,
  type VideoExportPreset,
  type VideoProjectDocument,
  type VideoProjectDocumentV1,
  type VideoProjectSource,
  type VideoTrimRange,
} from "@snap/core";
import type { CaptureItemSummary } from "../../shared/ipc";
import { MEDIA_SCHEME } from "../protocol-core";

export const DEFAULT_MAX_AGE_DAYS = 30;
export const DEFAULT_MAX_ITEMS = 500;
export const MS_PER_DAY = 24 * 60 * 60 * 1000;
export const SAFE_ITEM_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;
export const SAFE_EXPORTED_FILENAME_PATTERN = /^exported\.(mp4|gif|mov|webm)$/i;
export const EXPORTED_INVALIDATED_MARKER = ".exported-invalidated";
export const EXPORTED_BACKUP_PATTERN =
  /^\.(exported\.(?:mp4|gif|mov|webm))\.(?:(\d+)\.)?([^.]+)\.bak$/i;
export const EXPORTED_MARKER_BACKUP_PATTERN = /^\.exported-invalidated\.(?:(\d+)\.)?([^.]+)\.bak$/;
export const PROTECTED_STARRED_MARKER = ".protected-starred";
export const DISCARDED_STAGING_MARKER = ".discarded";

export interface LibraryIndexFileV2 {
  readonly version: 2;
  readonly items: readonly CaptureItemSummary[];
  readonly exportedVariants?: Readonly<Record<string, string>>;
  readonly exportedVariantTimestamps?: Readonly<Record<string, number>>;
  readonly exportedPresets?: Readonly<Record<string, VideoExportPreset>>;
  readonly exportedDocumentDigests?: Readonly<Record<string, string>>;
  readonly exportedFileHashes?: Readonly<Record<string, string>>;
  readonly invalidatedExports?: Readonly<Record<string, number>>;
  readonly unknownCommitItems?: readonly string[];
  readonly discardedStagingIds?: readonly string[];
}

export interface StatFsResult {
  readonly bavail: number;
  readonly bsize: number;
}

export interface DiskSpaceStatus {
  readonly available: boolean;
  readonly freeBytes: number | null;
  readonly canStartRecording: boolean;
  readonly lowSpaceWarning: boolean;
  readonly mustForceStop: boolean;
}

export interface CaptureLibraryStoreOptions {
  readonly baseDir?: string | (() => string);
  readonly maxAgeDays?: number;
  readonly maxItems?: number;
  readonly recordingMaxAgeDays?: number;
  readonly recordingMaxBytes?: number;
  readonly now?: () => number;
  readonly statfsFn?: (path: string) => Promise<StatFsResult>;
  readonly lstatFn?: typeof lstat;
}

export interface CreateCaptureItemInput {
  readonly pngBuffer: Buffer;
  readonly width: number;
  readonly height: number;
  readonly scaleFactor: number;
  readonly savedPath: string | null;
  readonly appName?: string;
  readonly windowTitle?: string;
  readonly ocrText?: string;
  readonly defaultFramePreset?: FramePresetId;
}

export interface CreateVideoItemInput {
  readonly id?: string;
  readonly mediaKind?: "video" | "gif";
  readonly sourceVideoPath: string;
  readonly sourcePosterPath?: string | null;
  readonly sourceExportedPath?: string | null;
  readonly sourceTelemetryPath?: string | null;
  readonly initialDocument?: VideoProjectDocument;
  readonly moveSource?: boolean;
  readonly width: number;
  readonly height: number;
  readonly scaleFactor?: number;
  readonly durationMs: number;
  readonly fps: number;
  readonly codec: string;
  readonly hasSystemAudio: boolean;
  readonly hasMicAudio: boolean;
  readonly byteSize?: number;
  readonly savedPath?: string | null;
  readonly appName?: string;
  readonly windowTitle?: string;
  readonly exportPreset?: VideoExportPreset;
  readonly recordingTarget?: RecordingTarget;
  readonly starred?: boolean;
  readonly autoStarIfOverQuota?: boolean;
}

export interface StagingSessionPaths {
  readonly stagingId: string;
  readonly dirPath: string;
  readonly rawVideoPath: string;
  readonly posterPath: string;
  readonly telemetryPath: string;
  readonly exportedGifPath: string;
  readonly configPath: string;
}

export interface RecordExportedVariantOptions {
  readonly mediaKind?: "video" | "gif";
  readonly exportPreset?: VideoExportPreset;
  readonly savedPath?: string | null;
  readonly moveSource?: boolean;
  readonly documentDigest?: string;
  readonly fileHash?: string;
  readonly lockToken?: symbol;
}

export type DiscardStagingStatus = "deleted" | "missing" | "persisted" | "failed";

export interface ValidatedRecoverableStagingSource {
  readonly stagingId: string;
  readonly stagingDir: string;
  readonly sourceKind: "raw" | "win-parts";
  readonly sourcePath: string;
  readonly telemetryPath: string | null;
}

export interface RecordExportedVariantResult {
  readonly item: CaptureItemSummary;
  readonly exportedPath: string;
  readonly byteSize: number;
}

export interface PruneRecordingsResult {
  readonly removedCount: number;
  readonly freedBytes: number;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isFinitePositiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function isSafeItemId(itemId: string): boolean {
  return itemId.length > 0 && itemId.length <= 128 && SAFE_ITEM_ID_PATTERN.test(itemId);
}

export function buildImageUrl(id: string, updatedAt: string): string {
  return `${MEDIA_SCHEME}://item/${encodeURIComponent(id)}?v=${encodeURIComponent(updatedAt)}`;
}

export function buildRawImageUrl(id: string, updatedAt: string): string {
  return `${MEDIA_SCHEME}://item/${encodeURIComponent(id)}/raw?v=${encodeURIComponent(updatedAt)}`;
}

export function buildVideoUrl(id: string, updatedAt: string): string {
  return `${MEDIA_SCHEME}://item/${encodeURIComponent(id)}/video?v=${encodeURIComponent(updatedAt)}`;
}

export function buildExportedUrl(id: string, updatedAt: string): string {
  return `${MEDIA_SCHEME}://item/${encodeURIComponent(id)}/exported?v=${encodeURIComponent(updatedAt)}`;
}

export function buildPosterUrl(id: string, updatedAt: string): string {
  return `${MEDIA_SCHEME}://item/${encodeURIComponent(id)}/poster?v=${encodeURIComponent(updatedAt)}`;
}

export function resolveVideoMediaUrl(
  id: string,
  updatedAt: string,
  mediaKind: MediaKind,
  exportedFileName?: string | null,
): string {
  const hasExportedGif =
    mediaKind === "gif" &&
    typeof exportedFileName === "string" &&
    exportedFileName.toLowerCase().endsWith(".gif");
  return hasExportedGif ? buildExportedUrl(id, updatedAt) : buildVideoUrl(id, updatedAt);
}

export function applyItemUrls(
  item: CaptureItemSummary,
  updatedAt: string,
  exportedFileName?: string | null,
): CaptureItemSummary {
  const mediaKind = normalizeMediaKind(item.mediaKind);
  if (isVideoAsset(mediaKind)) {
    const posterUrl = buildPosterUrl(item.id, updatedAt);
    const mediaUrl = resolveVideoMediaUrl(item.id, updatedAt, mediaKind, exportedFileName);
    return {
      ...item,
      mediaKind,
      updatedAt,
      imageUrl: posterUrl,
      rawImageUrl: posterUrl,
      posterUrl,
      mediaUrl,
    };
  }
  return {
    ...item,
    mediaKind: "image",
    updatedAt,
    imageUrl: buildImageUrl(item.id, updatedAt),
    rawImageUrl: buildRawImageUrl(item.id, updatedAt),
  };
}

export function nextTimestamp(nowMs: number, previous?: string): string {
  const prevMs = previous ? Date.parse(previous) : Number.NaN;
  if (Number.isFinite(prevMs) && nowMs <= prevMs) {
    return new Date(prevMs + 1).toISOString();
  }
  return new Date(nowMs).toISOString();
}

export function compareItemsNewestFirst(a: CaptureItemSummary, b: CaptureItemSummary): number {
  const createdDiff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
  if (Number.isFinite(createdDiff) && createdDiff !== 0) {
    return createdDiff;
  }
  const updatedDiff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  if (Number.isFinite(updatedDiff) && updatedDiff !== 0) {
    return updatedDiff;
  }
  return b.id.localeCompare(a.id);
}

export function compareItemsLruOldestFirst(a: CaptureItemSummary, b: CaptureItemSummary): number {
  const updatedA = Date.parse(a.updatedAt || a.createdAt);
  const updatedB = Date.parse(b.updatedAt || b.createdAt);
  if (Number.isFinite(updatedA) && Number.isFinite(updatedB) && updatedA !== updatedB) {
    return updatedA - updatedB;
  }
  const createdA = Date.parse(a.createdAt);
  const createdB = Date.parse(b.createdAt);
  if (Number.isFinite(createdA) && Number.isFinite(createdB) && createdA !== createdB) {
    return createdA - createdB;
  }
  return a.id.localeCompare(b.id);
}

export function computeHasAnnotations(document: SnapDocument): boolean {
  return (
    document.nodeOrder.length > 0 ||
    document.backdrop.preset !== "none" ||
    (document.cutouts?.length ?? 0) > 0
  );
}

export function normalizeOptionalRect(value: unknown): Rect | undefined {
  if (!isRecord(value)) return undefined;
  if (
    !isFiniteNumber(value.x) ||
    !isFiniteNumber(value.y) ||
    !isFinitePositiveNumber(value.width) ||
    !isFinitePositiveNumber(value.height)
  ) {
    return undefined;
  }
  return {
    x: value.x,
    y: value.y,
    width: value.width,
    height: value.height,
  };
}

export function normalizeRecordingTarget(value: unknown): RecordingTarget | undefined {
  if (!isRecord(value)) return undefined;
  if (!isFiniteNumber(value.displayId) || !isFinitePositiveNumber(value.scaleFactor)) {
    return undefined;
  }
  if (value.kind === "region") {
    const localRect = normalizeOptionalRect(value.localRect);
    if (!localRect) return undefined;
    return {
      kind: "region",
      displayId: value.displayId,
      localRect,
      scaleFactor: value.scaleFactor,
    };
  }
  if (value.kind === "window") {
    if (!isFinitePositiveNumber(value.windowId)) return undefined;
    const bounds = normalizeOptionalRect(value.bounds);
    return {
      kind: "window",
      windowId: value.windowId,
      displayId: value.displayId,
      scaleFactor: value.scaleFactor,
      ...(bounds ? { bounds } : {}),
      ...(typeof value.appName === "string" && value.appName.length > 0
        ? { appName: value.appName }
        : {}),
      ...(typeof value.windowTitle === "string" && value.windowTitle.length > 0
        ? { windowTitle: value.windowTitle }
        : {}),
    };
  }
  if (value.kind === "fullscreen") {
    const bounds = normalizeOptionalRect(value.bounds);
    return {
      kind: "fullscreen",
      displayId: value.displayId,
      scaleFactor: value.scaleFactor,
      ...(bounds ? { bounds } : {}),
    };
  }
  return undefined;
}

export function normalizeSummary(
  raw: unknown,
  exportedFileName?: string | null,
): CaptureItemSummary | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== "string" || !isSafeItemId(raw.id)) return null;
  if (typeof raw.createdAt !== "string" || raw.createdAt.length === 0) return null;
  if (!isFinitePositiveNumber(raw.width) || !isFinitePositiveNumber(raw.height)) return null;

  const updatedAt =
    typeof raw.updatedAt === "string" && raw.updatedAt.length > 0 ? raw.updatedAt : raw.createdAt;
  const scaleFactor = isFinitePositiveNumber(raw.scaleFactor) ? raw.scaleFactor : 1;
  const byteSize = isFiniteNumber(raw.byteSize) && raw.byteSize >= 0 ? raw.byteSize : 0;
  const savedPath = typeof raw.savedPath === "string" ? raw.savedPath : null;
  const starred = raw.starred === true;
  const hasAnnotations = raw.hasAnnotations === true;
  const burnedInRedactions = raw.burnedInRedactions === true;
  const tags = Array.isArray(raw.tags)
    ? raw.tags.filter((tag): tag is string => typeof tag === "string" && tag.length > 0)
    : [];
  const mediaKind: MediaKind = normalizeMediaKind(raw.mediaKind);
  const videoLike = isVideoAsset(mediaKind);
  const recordingTarget = videoLike ? normalizeRecordingTarget(raw.recordingTarget) : undefined;

  const summary: CaptureItemSummary = {
    id: raw.id,
    createdAt: raw.createdAt,
    updatedAt,
    width: raw.width,
    height: raw.height,
    scaleFactor,
    byteSize,
    imageUrl: videoLike ? buildPosterUrl(raw.id, updatedAt) : buildImageUrl(raw.id, updatedAt),
    rawImageUrl: videoLike
      ? buildPosterUrl(raw.id, updatedAt)
      : buildRawImageUrl(raw.id, updatedAt),
    savedPath,
    starred,
    hasAnnotations,
    burnedInRedactions,
    ...(typeof raw.appName === "string" && raw.appName.length > 0 ? { appName: raw.appName } : {}),
    ...(typeof raw.windowTitle === "string" && raw.windowTitle.length > 0
      ? { windowTitle: raw.windowTitle }
      : {}),
    ...(typeof raw.ocrText === "string" ? { ocrText: raw.ocrText } : {}),
    tags,
    mediaKind,
    ...(videoLike
      ? {
          mediaUrl: resolveVideoMediaUrl(raw.id, updatedAt, mediaKind, exportedFileName),
          posterUrl: buildPosterUrl(raw.id, updatedAt),
          durationMs: isFiniteNumber(raw.durationMs) && raw.durationMs >= 0 ? raw.durationMs : 0,
          fps: isFinitePositiveNumber(raw.fps) ? raw.fps : 30,
          codec: typeof raw.codec === "string" && raw.codec.length > 0 ? raw.codec : "h264",
          hasSystemAudio: raw.hasSystemAudio === true,
          hasMicAudio: raw.hasMicAudio === true,
          hasVideoEdits: raw.hasVideoEdits === true,
          ...(recordingTarget ? { recordingTarget } : {}),
        }
      : {}),
  };

  return summary;
}

export function parseIndexEntries(raw: unknown): {
  readonly items: readonly CaptureItemSummary[];
  readonly exportedVariants: ReadonlyMap<string, string>;
  readonly exportedVariantTimestamps: ReadonlyMap<string, number>;
  readonly exportedPresets: ReadonlyMap<string, VideoExportPreset>;
  readonly exportedDocumentDigests: ReadonlyMap<string, string>;
  readonly exportedFileHashes: ReadonlyMap<string, string>;
  readonly invalidatedExports: ReadonlyMap<string, number>;
  readonly unknownCommitItems: ReadonlySet<string>;
  readonly discardedStagingIds: ReadonlySet<string>;
  readonly needsMigration: boolean;
  readonly hadInvalidEntries: boolean;
  readonly invalidStructure: boolean;
} {
  let rawItems: unknown[] | null = null;
  let needsMigration = false;
  const exportedVariants = new Map<string, string>();
  const exportedVariantTimestamps = new Map<string, number>();
  const exportedPresets = new Map<string, VideoExportPreset>();
  const exportedDocumentDigests = new Map<string, string>();
  const exportedFileHashes = new Map<string, string>();
  const invalidatedExports = new Map<string, number>();
  const unknownCommitItems = new Set<string>();
  const discardedStagingIds = new Set<string>();

  if (isRecord(raw) && Array.isArray(raw.items)) {
    rawItems = raw.items;
    if (raw.version !== 2) {
      needsMigration = true;
    }
    if (isRecord(raw.exportedVariants)) {
      for (const [key, value] of Object.entries(raw.exportedVariants)) {
        if (
          isSafeItemId(key) &&
          typeof value === "string" &&
          SAFE_EXPORTED_FILENAME_PATTERN.test(value)
        ) {
          exportedVariants.set(key, value);
        }
      }
    }
    if (isRecord(raw.exportedVariantTimestamps)) {
      for (const [key, value] of Object.entries(raw.exportedVariantTimestamps)) {
        if (isSafeItemId(key) && typeof value === "number" && Number.isFinite(value) && value > 0) {
          exportedVariantTimestamps.set(key, Math.floor(value));
        }
      }
    }
    if (isRecord(raw.exportedPresets)) {
      for (const [key, value] of Object.entries(raw.exportedPresets)) {
        if (isSafeItemId(key) && isValidVideoExportPreset(value)) {
          exportedPresets.set(key, value);
        }
      }
    }
    if (isRecord(raw.exportedDocumentDigests)) {
      for (const [key, value] of Object.entries(raw.exportedDocumentDigests)) {
        if (isSafeItemId(key) && typeof value === "string" && /^[a-f0-9]{64}$/i.test(value)) {
          exportedDocumentDigests.set(key, value.toLowerCase());
        }
      }
    }
    if (isRecord(raw.exportedFileHashes)) {
      for (const [key, value] of Object.entries(raw.exportedFileHashes)) {
        if (isSafeItemId(key) && typeof value === "string" && /^[a-f0-9]{64}$/i.test(value)) {
          exportedFileHashes.set(key, value.toLowerCase());
        }
      }
    }
    if (isRecord(raw.invalidatedExports)) {
      for (const [key, value] of Object.entries(raw.invalidatedExports)) {
        if (isSafeItemId(key) && typeof value === "number" && Number.isFinite(value) && value > 0) {
          invalidatedExports.set(key, Math.floor(value));
        }
      }
    }
    if (Array.isArray(raw.unknownCommitItems)) {
      for (const entry of raw.unknownCommitItems) {
        if (typeof entry === "string" && isSafeItemId(entry)) {
          unknownCommitItems.add(entry);
        }
      }
    }
    if (Array.isArray(raw.discardedStagingIds)) {
      for (const entry of raw.discardedStagingIds) {
        if (typeof entry === "string" && isSafeItemId(entry)) {
          discardedStagingIds.add(entry.toLowerCase());
        }
      }
    }
  } else if (Array.isArray(raw)) {
    rawItems = raw;
    needsMigration = true;
  }

  if (!rawItems) {
    return {
      items: [],
      exportedVariants,
      exportedVariantTimestamps,
      exportedPresets,
      exportedDocumentDigests,
      exportedFileHashes,
      invalidatedExports,
      unknownCommitItems,
      discardedStagingIds,
      needsMigration: true,
      hadInvalidEntries: true,
      invalidStructure: true,
    };
  }

  const deduped = new Map<string, CaptureItemSummary>();
  let hadInvalidEntries = false;
  for (const entry of rawItems) {
    if (isRecord(entry) && entry.mediaKind === undefined) {
      needsMigration = true;
    }
    const exportedName =
      isRecord(entry) && typeof entry.id === "string" ? exportedVariants.get(entry.id) : undefined;
    const normalized = normalizeSummary(entry, exportedName);
    if (!normalized) {
      hadInvalidEntries = true;
      continue;
    }
    if (!deduped.has(normalized.id)) {
      deduped.set(normalized.id, normalized);
    } else {
      hadInvalidEntries = true;
    }
  }

  return {
    items: Array.from(deduped.values()),
    exportedVariants,
    exportedVariantTimestamps,
    exportedPresets,
    exportedDocumentDigests,
    exportedFileHashes,
    invalidatedExports,
    unknownCommitItems,
    discardedStagingIds,
    needsMigration,
    hadInvalidEntries,
    invalidStructure: rawItems.length > 0 && deduped.size === 0,
  };
}

export function isValidSnapDocument(value: unknown): value is SnapDocument {
  if (!isRecord(value)) return false;
  if (value.schemaVersion !== 1) return false;
  if (typeof value.id !== "string" || typeof value.createdAt !== "string") return false;
  if (!isRecord(value.source)) return false;
  if (
    !isFinitePositiveNumber(value.source.width) ||
    !isFinitePositiveNumber(value.source.height) ||
    !isFinitePositiveNumber(value.source.scaleFactor)
  ) {
    return false;
  }
  if (!isRecord(value.cropRect)) return false;
  if (
    !isFiniteNumber(value.cropRect.x) ||
    !isFiniteNumber(value.cropRect.y) ||
    !isFiniteNumber(value.cropRect.width) ||
    !isFiniteNumber(value.cropRect.height)
  ) {
    return false;
  }
  if (!isRecord(value.backdrop) || typeof value.backdrop.preset !== "string") return false;
  if (!isRecord(value.nodes) || !Array.isArray(value.nodeOrder)) return false;
  if (value.cutouts !== undefined) {
    if (!Array.isArray(value.cutouts)) return false;
    for (const strip of value.cutouts) {
      if (
        !isRecord(strip) ||
        typeof strip.id !== "string" ||
        strip.id.trim().length === 0 ||
        (strip.axis !== "horizontal" && strip.axis !== "vertical") ||
        !isFiniteNumber(strip.start) ||
        !isFiniteNumber(strip.end) ||
        strip.end <= strip.start ||
        (strip.seamStyle !== "clean" && strip.seamStyle !== "line" && strip.seamStyle !== "torn")
      ) {
        return false;
      }
    }
  }
  return true;
}

export function isValidVideoTrimRange(value: unknown): value is VideoTrimRange {
  if (!isRecord(value)) return false;
  return (
    isFiniteNumber(value.startMs) &&
    isFiniteNumber(value.endMs) &&
    value.startMs >= 0 &&
    value.endMs >= value.startMs
  );
}

export function isValidVideoExportPreset(value: unknown): value is VideoExportPreset {
  return value === "mp4-original" || value === "mp4-pr-10mb" || value === "gif-compact";
}

export function isValidNormalizedRect(value: unknown): value is Rect {
  return (
    isRecord(value) &&
    isFiniteNumber(value.x) &&
    isFiniteNumber(value.y) &&
    isFinitePositiveNumber(value.width) &&
    isFinitePositiveNumber(value.height)
  );
}

export function isValidVideoEffectBlock(
  value: unknown,
  clipRanges: ReadonlyMap<string, { readonly startMs: number; readonly endMs: number }>,
): boolean {
  if (!isRecord(value)) return false;
  if (typeof value.id !== "string" || value.id.trim().length === 0) return false;
  if (typeof value.clipId !== "string" || value.clipId.trim().length === 0) return false;
  const clipRange = clipRanges.get(value.clipId);
  if (!clipRange) return false;
  if (
    !isFiniteNumber(value.sourceStartMs) ||
    !isFiniteNumber(value.sourceEndMs) ||
    value.sourceStartMs < 0 ||
    value.sourceEndMs <= value.sourceStartMs
  ) {
    return false;
  }
  const clampedStart = Math.max(
    clipRange.startMs,
    Math.min(clipRange.endMs, Math.round(value.sourceStartMs)),
  );
  const clampedEnd = Math.max(
    clampedStart,
    Math.min(clipRange.endMs, Math.round(value.sourceEndMs)),
  );
  const minSpan = value.kind === "redact" ? 1 : 50;
  if (clampedEnd - clampedStart < minSpan) {
    return false;
  }
  if (typeof value.enabled !== "boolean") return false;
  if (value.origin !== "auto" && value.origin !== "manual") return false;

  switch (value.kind) {
    case "redact":
      return (
        isValidNormalizedRect(value.rect) &&
        (value.mode === "blur" || value.mode === "mosaic" || value.mode === "solid") &&
        isFiniteNumber(value.intensity) &&
        value.intensity >= 0
      );
    case "zoom":
      return (
        isFinitePositiveNumber(value.scale) &&
        (value.focusMode === "follow-cursor" || value.focusMode === "fixed-point") &&
        isRecord(value.anchor) &&
        isFiniteNumber(value.anchor.x) &&
        isFiniteNumber(value.anchor.y) &&
        isFiniteNumber(value.enterMs) &&
        value.enterMs >= 0 &&
        isFiniteNumber(value.exitMs) &&
        value.exitMs >= 0 &&
        (value.easing === "smooth" || value.easing === "snappy")
      );
    case "spotlight":
      return (
        isValidNormalizedRect(value.rect) &&
        isFiniteNumber(value.dimOpacity) &&
        isFiniteNumber(value.radius) &&
        isFiniteNumber(value.fadeMs) &&
        value.fadeMs >= 0
      );
    case "callout":
      return (
        isRecord(value.annotation) &&
        typeof value.annotation.kind === "string" &&
        isFiniteNumber(value.fadeMs) &&
        value.fadeMs >= 0
      );
    default:
      return false;
  }
}

export function computeVideoDocumentDigest(document: VideoProjectDocument): string {
  return createHash("sha256")
    .update(JSON.stringify(migrateVideoDocumentToV2(document)))
    .digest("hex");
}

export async function computeFileSha256(filePath: string): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filePath, "r");
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) {
      return null;
    }
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead <= 0) {
        break;
      }
      hash.update(buffer.subarray(0, bytesRead));
    }
    const digest = hash.digest("hex");
    // Re-stat the path while the read handle is still open so any concurrent atomic rename or
    // in-place overwrite during hashing is detected (POSIX cannot reuse an open inode).
    const afterStat = await stat(filePath);
    if (
      !afterStat.isFile() ||
      afterStat.dev !== fdStat.dev ||
      afterStat.ino !== fdStat.ino ||
      afterStat.size !== fdStat.size ||
      afterStat.mtimeMs !== fdStat.mtimeMs
    ) {
      return null;
    }
    return digest;
  } catch {
    return null;
  } finally {
    if (handle !== null) {
      await handle.close().catch(() => undefined);
    }
  }
}

export function isValidVideoProjectDocument(
  value: unknown,
): value is VideoProjectDocumentV1 | VideoProjectDocument {
  if (!isRecord(value)) return false;
  if (!isRecord(value.source)) return false;
  if (
    !isFiniteNumber(value.source.durationMs) ||
    value.source.durationMs < 0 ||
    (value.source.durationMs > 0 && value.source.durationMs < 1) ||
    !isFinitePositiveNumber(value.source.width) ||
    !isFinitePositiveNumber(value.source.height) ||
    !isFinitePositiveNumber(value.source.fps) ||
    typeof value.source.codec !== "string"
  ) {
    return false;
  }
  if (!isRecord(value.audio) || typeof value.audio.mute !== "boolean") return false;
  if (!isValidVideoExportPreset(value.exportPreset)) return false;

  const sourceDurationMs = Math.max(0, Math.round(value.source.durationMs));
  if (value.version === 1) {
    // Reject hybrid V1 documents carrying V2 fields (clips/effects/globalEffects); migrating them
    // as V1 would silently drop all redactions and effects.
    if (
      value.clips !== undefined ||
      value.effects !== undefined ||
      value.globalEffects !== undefined
    ) {
      return false;
    }
    if (!isValidVideoTrimRange(value.trim)) return false;
    if (!Array.isArray(value.cutSegments) || !value.cutSegments.every(isValidVideoTrimRange)) {
      return false;
    }
    if (
      sourceDurationMs <= 0 &&
      (value.source.durationMs > 0 ||
        value.trim.startMs > 0 ||
        value.trim.endMs > 0 ||
        value.cutSegments.length > 0)
    ) {
      return false;
    }
    if (sourceDurationMs > 0) {
      const rawTrimStart = Math.max(0, Math.min(value.source.durationMs, value.trim.startMs));
      const rawTrimEnd = Math.max(
        rawTrimStart,
        Math.min(value.source.durationMs, value.trim.endMs),
      );
      if (rawTrimEnd - rawTrimStart < 1) {
        return false;
      }
    }
    if (!isVideoProjectDocumentV1(value)) {
      return false;
    }
    // Reject positive-duration V1 documents whose trim/cutSegments leave 0ms of kept timeline,
    // which would otherwise migrate to empty clips and risk re-exporting full uncut raw video.
    if (sourceDurationMs > 0 && migrateVideoDocumentToV2(value).clips.length === 0) {
      return false;
    }
    return true;
  }

  if (value.version === 2) {
    if (value.trim !== undefined || value.cutSegments !== undefined) {
      return false;
    }
    if (!Array.isArray(value.clips)) return false;
    if (!isRecord(value.globalEffects) || !Array.isArray(value.effects)) return false;
    // Zero-duration (or sub-millisecond durations that round to 0) projects with clips/effects
    // lose all clips/redactions during migration and would silently fall back to unredacted remux.
    if (
      sourceDurationMs <= 0 &&
      (value.source.durationMs > 0 || value.clips.length > 0 || value.effects.length > 0)
    ) {
      return false;
    }
    // Reject positive-duration V2 projects with an empty timeline (`clips: []`).
    if (sourceDurationMs > 0 && value.clips.length === 0) {
      return false;
    }
    const clipRanges = new Map<string, { readonly startMs: number; readonly endMs: number }>();
    for (const clip of value.clips) {
      if (
        !isRecord(clip) ||
        typeof clip.id !== "string" ||
        clip.id.trim().length === 0 ||
        clipRanges.has(clip.id) ||
        !isFiniteNumber(clip.sourceStartMs) ||
        !isFiniteNumber(clip.sourceEndMs) ||
        clip.sourceStartMs < 0 ||
        clip.sourceEndMs <= clip.sourceStartMs ||
        !isFinitePositiveNumber(clip.speed) ||
        typeof clip.mute !== "boolean"
      ) {
        return false;
      }
      const rawStartMs = Math.max(0, Math.min(value.source.durationMs, clip.sourceStartMs));
      const rawEndMs = Math.max(0, Math.min(value.source.durationMs, clip.sourceEndMs));
      if (rawEndMs - rawStartMs < 1) {
        return false;
      }
      const startMs = Math.max(0, Math.min(sourceDurationMs, Math.round(clip.sourceStartMs)));
      const endMs = Math.max(0, Math.min(sourceDurationMs, Math.round(clip.sourceEndMs)));
      if (endMs <= startMs) {
        return false;
      }
      clipRanges.set(clip.id, { startMs, endMs });
    }
    const seenEffectIds = new Set<string>();
    let enabledRedactCount = 0;
    for (const effect of value.effects) {
      if (!isValidVideoEffectBlock(effect, clipRanges)) {
        return false;
      }
      const effectRecord = effect as {
        readonly id: string;
        readonly kind: string;
        readonly enabled: boolean;
      };
      if (seenEffectIds.has(effectRecord.id)) {
        return false;
      }
      seenEffectIds.add(effectRecord.id);
      if (effectRecord.kind === "redact" && effectRecord.enabled) {
        enabledRedactCount += 1;
      }
    }
    if (!isVideoProjectDocumentV2(value)) {
      return false;
    }
    const migrated = migrateVideoDocumentToV2(value);
    // Reject positive-duration V2 projects whose clips collapse to an empty timeline after rounding.
    if (sourceDurationMs > 0 && migrated.clips.length === 0) {
      return false;
    }
    if (enabledRedactCount > 0) {
      const survivedRedacts = migrated.effects.filter(
        (effect) => effect.kind === "redact" && effect.enabled,
      ).length;
      if (survivedRedacts !== enabledRedactCount) {
        return false;
      }
    }
    return true;
  }

  return false;
}

export function buildFallbackDocument(item: CaptureItemSummary): SnapDocument {
  const source: SnapDocumentSource = {
    width: item.width,
    height: item.height,
    scaleFactor: item.scaleFactor,
    colorSpace: "srgb",
    ...(item.appName ? { appName: item.appName } : {}),
    ...(item.windowTitle ? { windowTitle: item.windowTitle } : {}),
  };
  const doc = createSnapDocument(item.id, source, item.createdAt);
  if (!item.burnedInRedactions) {
    return doc;
  }
  return {
    ...doc,
    burnedInRedactions: true,
  };
}

export function buildFallbackVideoDocument(item: CaptureItemSummary): VideoProjectDocument {
  const source: VideoProjectSource = {
    durationMs: item.durationMs ?? 0,
    width: item.width,
    height: item.height,
    fps: item.fps ?? 30,
    codec: item.codec ?? "h264",
    hasSystemAudio: item.hasSystemAudio === true,
    hasMicAudio: item.hasMicAudio === true,
    byteSize: item.byteSize,
    ...(item.appName ? { appName: item.appName } : {}),
    ...(item.windowTitle ? { windowTitle: item.windowTitle } : {}),
  };
  const exportPreset: VideoExportPreset =
    normalizeMediaKind(item.mediaKind) === "gif" ? "gif-compact" : "mp4-original";
  return createVideoProjectDocument(source, { exportPreset });
}

export function matchesSearchQuery(item: CaptureItemSummary, needleLower: string): boolean {
  if (item.id.toLowerCase().includes(needleLower)) return true;
  if (item.ocrText && item.ocrText.toLowerCase().includes(needleLower)) return true;
  if (item.appName && item.appName.toLowerCase().includes(needleLower)) return true;
  if (item.windowTitle && item.windowTitle.toLowerCase().includes(needleLower)) return true;
  const mediaKind = normalizeMediaKind(item.mediaKind);
  if (mediaKind.includes(needleLower)) return true;
  if (mediaKind === "video" && ("mp4".includes(needleLower) || "录屏".includes(needleLower))) {
    return true;
  }
  if (mediaKind === "gif" && ("gif".includes(needleLower) || "录屏".includes(needleLower))) {
    return true;
  }
  if (mediaKind === "image" && ("png".includes(needleLower) || "图片".includes(needleLower))) {
    return true;
  }
  for (const tag of item.tags) {
    if (tag.toLowerCase().includes(needleLower)) return true;
  }
  return false;
}

export interface LoadedIndexState {
  readonly items: Map<string, CaptureItemSummary>;
  readonly exportedVariants: Map<string, string>;
  readonly exportedVariantTimestamps: Map<string, number>;
  readonly exportedPresets: Map<string, VideoExportPreset>;
  readonly exportedDocumentDigests: Map<string, string>;
  readonly exportedFileHashes: Map<string, string>;
  readonly invalidatedExports: Map<string, number>;
  readonly unknownCommitItems: Set<string>;
  readonly discardedStagingIds: Set<string>;
}

export interface EvictedItemSnapshot {
  readonly id: string;
  readonly item: CaptureItemSummary;
  readonly exportedVariant: string | undefined;
  readonly exportedVariantTimestamp: number | undefined;
  readonly exportedPreset: VideoExportPreset | undefined;
  readonly exportedDocumentDigest: string | undefined;
  readonly exportedFileHash: string | undefined;
  readonly invalidatedExport: number | undefined;
  readonly unknownCommit: boolean;
}

export function createEmptyLoadedIndexState(): LoadedIndexState {
  return {
    items: new Map(),
    exportedVariants: new Map(),
    exportedVariantTimestamps: new Map(),
    exportedPresets: new Map(),
    exportedDocumentDigests: new Map(),
    exportedFileHashes: new Map(),
    invalidatedExports: new Map(),
    unknownCommitItems: new Set(),
    discardedStagingIds: new Set(),
  };
}

export function clearLoadedIndexState(state: LoadedIndexState): void {
  state.items.clear();
  state.exportedVariants.clear();
  state.exportedVariantTimestamps.clear();
  state.exportedPresets.clear();
  state.exportedDocumentDigests.clear();
  state.exportedFileHashes.clear();
  state.invalidatedExports.clear();
  state.unknownCommitItems.clear();
  state.discardedStagingIds.clear();
}
