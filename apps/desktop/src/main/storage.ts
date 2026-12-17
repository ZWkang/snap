import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants as fsConstants } from "node:fs";
import {
  access,
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  statfs,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve as resolvePath } from "node:path";
import {
  EMPTY_VIDEO_TELEMETRY,
  RECORDING_LIMITS,
  createSnapDocument,
  createVideoProjectDocument,
  hasVideoEdits,
  isVideoAsset,
  isVideoProjectDocumentV1,
  isVideoProjectDocumentV2,
  migrateVideoDocumentToV2,
  normalizeMediaKind,
  parseVideoTelemetryJsonl,
  type AnnotationNode,
  type MediaKind,
  type RecordingTarget,
  type Rect,
  type SnapDocument,
  type SnapDocumentSource,
  type VideoExportPreset,
  type VideoProjectDocument,
  type VideoProjectDocumentV1,
  type VideoProjectSource,
  type VideoTelemetryData,
  type VideoTrimRange,
} from "@snap/core";
import type {
  CaptureItemSummary,
  PruneRecordingsOptions,
  RecoverableRecordingInfo,
  StorageQuotaStats,
} from "../shared/ipc";
import { normalizeComparablePath } from "../shared/platform";
import { MEDIA_SCHEME, type MediaFileResolver, type MediaVariant } from "./protocol-core";

const DEFAULT_MAX_AGE_DAYS = 30;
const DEFAULT_MAX_ITEMS = 500;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const SAFE_ITEM_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;
const SAFE_EXPORTED_FILENAME_PATTERN = /^exported\.(mp4|gif|mov|webm)$/i;
const EXPORTED_INVALIDATED_MARKER = ".exported-invalidated";
const EXPORTED_BACKUP_PATTERN = /^\.(exported\.(?:mp4|gif|mov|webm))\.(?:(\d+)\.)?([^.]+)\.bak$/i;
const EXPORTED_MARKER_BACKUP_PATTERN = /^\.exported-invalidated\.(?:(\d+)\.)?([^.]+)\.bak$/;
const PROTECTED_STARRED_MARKER = ".protected-starred";
const DISCARDED_STAGING_MARKER = ".discarded";

interface LibraryIndexFileV2 {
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFinitePositiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isSafeItemId(itemId: string): boolean {
  return itemId.length > 0 && itemId.length <= 128 && SAFE_ITEM_ID_PATTERN.test(itemId);
}

function buildImageUrl(id: string, updatedAt: string): string {
  return `${MEDIA_SCHEME}://item/${encodeURIComponent(id)}?v=${encodeURIComponent(updatedAt)}`;
}

function buildRawImageUrl(id: string, updatedAt: string): string {
  return `${MEDIA_SCHEME}://item/${encodeURIComponent(id)}/raw?v=${encodeURIComponent(updatedAt)}`;
}

function buildVideoUrl(id: string, updatedAt: string): string {
  return `${MEDIA_SCHEME}://item/${encodeURIComponent(id)}/video?v=${encodeURIComponent(updatedAt)}`;
}

function buildExportedUrl(id: string, updatedAt: string): string {
  return `${MEDIA_SCHEME}://item/${encodeURIComponent(id)}/exported?v=${encodeURIComponent(updatedAt)}`;
}

function buildPosterUrl(id: string, updatedAt: string): string {
  return `${MEDIA_SCHEME}://item/${encodeURIComponent(id)}/poster?v=${encodeURIComponent(updatedAt)}`;
}

function resolveVideoMediaUrl(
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

function applyItemUrls(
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

function nextTimestamp(nowMs: number, previous?: string): string {
  const prevMs = previous ? Date.parse(previous) : Number.NaN;
  if (Number.isFinite(prevMs) && nowMs <= prevMs) {
    return new Date(prevMs + 1).toISOString();
  }
  return new Date(nowMs).toISOString();
}

function compareItemsNewestFirst(a: CaptureItemSummary, b: CaptureItemSummary): number {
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

function compareItemsLruOldestFirst(a: CaptureItemSummary, b: CaptureItemSummary): number {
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

function computeHasAnnotations(document: SnapDocument): boolean {
  return document.nodeOrder.length > 0 || document.backdrop.preset !== "none";
}

function normalizeOptionalRect(value: unknown): Rect | undefined {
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

function normalizeRecordingTarget(value: unknown): RecordingTarget | undefined {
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

function normalizeSummary(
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

function parseIndexEntries(raw: unknown): {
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

function isValidSnapDocument(value: unknown): value is SnapDocument {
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
  return true;
}

function isValidVideoTrimRange(value: unknown): value is VideoTrimRange {
  if (!isRecord(value)) return false;
  return (
    isFiniteNumber(value.startMs) &&
    isFiniteNumber(value.endMs) &&
    value.startMs >= 0 &&
    value.endMs >= value.startMs
  );
}

function isValidVideoExportPreset(value: unknown): value is VideoExportPreset {
  return value === "mp4-original" || value === "mp4-pr-10mb" || value === "gif-compact";
}

function isValidNormalizedRect(value: unknown): value is Rect {
  return (
    isRecord(value) &&
    isFiniteNumber(value.x) &&
    isFiniteNumber(value.y) &&
    isFinitePositiveNumber(value.width) &&
    isFinitePositiveNumber(value.height)
  );
}

function isValidVideoEffectBlock(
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

function buildFallbackDocument(item: CaptureItemSummary): SnapDocument {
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

function buildFallbackVideoDocument(item: CaptureItemSummary): VideoProjectDocument {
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

function matchesSearchQuery(item: CaptureItemSummary, needleLower: string): boolean {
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

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readPngDimensions(
  filePath: string,
): Promise<{ readonly width: number; readonly height: number } | null> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filePath, "r");
    const header = Buffer.alloc(24);
    const { bytesRead } = await handle.read(header, 0, 24, 0);
    if (bytesRead < 24) return null;
    if (
      header[0] !== 0x89 ||
      header[1] !== 0x50 ||
      header[2] !== 0x4e ||
      header[3] !== 0x47 ||
      header[12] !== 0x49 ||
      header[13] !== 0x48 ||
      header[14] !== 0x44 ||
      header[15] !== 0x52
    ) {
      return null;
    }
    const width = header.readUInt32BE(16);
    const height = header.readUInt32BE(20);
    if (width <= 0 || height <= 0) return null;
    return { width, height };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function needsPhysicalToLogicalScaleFix(
  logicalWidth: number,
  logicalHeight: number,
  scaleFactor: number,
  rawPixelDim: { readonly width: number; readonly height: number },
): boolean {
  if (!(scaleFactor > 1.01)) return false;
  return (
    Math.abs(logicalWidth - rawPixelDim.width) <= 2 &&
    Math.abs(logicalHeight - rawPixelDim.height) <= 2
  );
}

function scaleAnnotationNode(
  node: AnnotationNode,
  sx: number,
  sy: number,
  avgScale: number,
): AnnotationNode {
  const scaleRect = (r: Rect): Rect => ({
    x: r.x * sx,
    y: r.y * sy,
    width: Math.max(1, r.width * sx),
    height: Math.max(1, r.height * sy),
  });
  const strokeWidth = Math.max(1, Number((node.strokeWidth * avgScale).toFixed(2)));

  switch (node.type) {
    case "rect":
      return {
        ...node,
        strokeWidth,
        rect: scaleRect(node.rect),
        radius: Math.max(0, Math.round(node.radius * avgScale)),
      };
    case "ellipse":
      return { ...node, strokeWidth, rect: scaleRect(node.rect) };
    case "line":
      return {
        ...node,
        strokeWidth,
        start: { x: node.start.x * sx, y: node.start.y * sy },
        end: { x: node.end.x * sx, y: node.end.y * sy },
      };
    case "arrow":
      return {
        ...node,
        strokeWidth,
        start: { x: node.start.x * sx, y: node.start.y * sy },
        end: { x: node.end.x * sx, y: node.end.y * sy },
        ...(node.curveOffset !== undefined ? { curveOffset: node.curveOffset * avgScale } : {}),
      };
    case "freehand":
      return {
        ...node,
        strokeWidth,
        points: node.points.map((pt) => ({ x: pt.x * sx, y: pt.y * sy })),
      };
    case "text":
      return {
        ...node,
        strokeWidth,
        position: { x: node.position.x * sx, y: node.position.y * sy },
        fontSize: Math.max(10, Math.round(node.fontSize * avgScale)),
      };
    case "step":
      return {
        ...node,
        strokeWidth,
        position: { x: node.position.x * sx, y: node.position.y * sy },
      };
    case "redact":
      return {
        ...node,
        strokeWidth,
        rect: scaleRect(node.rect),
        blockSize: Math.max(4, Math.round(node.blockSize * avgScale)),
      };
    case "spotlight":
      return {
        ...node,
        strokeWidth,
        rect: scaleRect(node.rect),
        radius: Math.max(0, Math.round(node.radius * avgScale)),
      };
  }
}

function scaleSnapDocumentToLogical(
  doc: SnapDocument,
  nextWidth: number,
  nextHeight: number,
): SnapDocument {
  const sx = nextWidth / Math.max(1, doc.source.width);
  const sy = nextHeight / Math.max(1, doc.source.height);
  const avgScale = (sx + sy) / 2;

  const cropX = Math.max(0, Math.min(nextWidth - 1, Math.round(doc.cropRect.x * sx)));
  const cropY = Math.max(0, Math.min(nextHeight - 1, Math.round(doc.cropRect.y * sy)));
  const cropW = Math.max(1, Math.min(nextWidth - cropX, Math.round(doc.cropRect.width * sx)));
  const cropH = Math.max(1, Math.min(nextHeight - cropY, Math.round(doc.cropRect.height * sy)));

  const nextNodes: Record<string, AnnotationNode> = {};
  for (const [id, node] of Object.entries(doc.nodes)) {
    nextNodes[id] = scaleAnnotationNode(node, sx, sy, avgScale);
  }

  return {
    ...doc,
    source: {
      ...doc.source,
      width: nextWidth,
      height: nextHeight,
    },
    cropRect: {
      x: cropX,
      y: cropY,
      width: cropW,
      height: cropH,
    },
    nodes: nextNodes,
  };
}

async function writeFileAtomic(targetPath: string, data: Buffer | string): Promise<void> {
  const tmpPath = `${targetPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpPath, data);
    await rename(tmpPath, targetPath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function resolveComparableFilePath(filePath: string): Promise<string> {
  const real = await realpath(filePath).catch(() => resolvePath(filePath));
  return normalizeComparablePath(real, process.platform);
}

function getErrnoCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function formatExportedMarker(
  mode: "preserve" | "pin",
  fileName: string,
  timestampMs: number,
): string {
  return `${mode}:${fileName}:${Math.max(1, Math.floor(timestampMs))}`;
}

type ExportedInvalidationState =
  | { readonly status: "none" }
  | { readonly status: "unreadable" }
  | {
      readonly status: "invalidated";
      readonly preservedName: string | null;
      readonly preservedMode: "preserve" | "pin" | null;
      readonly timestampMs: number;
    };

interface IndexExportedState {
  readonly fileName: string;
  readonly timestampMs: number;
}

function resolveEffectiveInvalidation(
  diskState: ExportedInvalidationState,
  indexInvalidatedAt: number | undefined,
  indexExported?: IndexExportedState,
): ExportedInvalidationState {
  if (diskState.status === "unreadable") {
    return diskState;
  }
  if (diskState.status === "invalidated") {
    // A `pin:<file>:<ts>` marker is ONLY written by recordExportedVariant() BEFORE persistIndex().
    // If its timestamp exceeds index.json's committed export timestamp, it belongs to an uncommitted
    // transaction whose rollback cleanup failed — fail closed and never trust or promote it.
    if (
      diskState.preservedMode === "pin" &&
      diskState.timestampMs > 0 &&
      diskState.timestampMs > (indexExported?.timestampMs ?? 0)
    ) {
      return { status: "unreadable" };
    }
    // Fail closed when an index invalidation is at least as new as a stuck preserve/pin marker
    // (e.g. frozen clock + unreadable/unwritable old pin marker).
    if (
      diskState.preservedName !== null &&
      indexInvalidatedAt !== undefined &&
      indexInvalidatedAt >= diskState.timestampMs
    ) {
      return {
        status: "invalidated",
        preservedName: null,
        preservedMode: null,
        timestampMs: indexInvalidatedAt,
      };
    }
    // When index.json persisted a strictly newer exported variant (e.g. self-Save-As to
    // exported.gif updated index.json while updating a stuck preserve:exported.mp4 marker
    // failed with EPERM), preserve the newer variant while keeping older locked siblings blocked.
    // Require diskState.timestampMs > 0 so timestamp-less legacy invalidation markers always win.
    if (
      indexInvalidatedAt === undefined &&
      indexExported !== undefined &&
      diskState.timestampMs > 0 &&
      indexExported.timestampMs > diskState.timestampMs
    ) {
      return {
        status: "invalidated",
        preservedName: indexExported.fileName,
        preservedMode: "preserve",
        timestampMs: indexExported.timestampMs,
      };
    }
    return diskState;
  }
  if (indexInvalidatedAt !== undefined) {
    return {
      status: "invalidated",
      preservedName: null,
      preservedMode: null,
      timestampMs: indexInvalidatedAt,
    };
  }
  return diskState;
}

function parseExportedInvalidationMarkerContent(raw: string): ExportedInvalidationState {
  const trimmed = raw.trim();
  for (const mode of ["preserve", "pin"] as const) {
    const prefix = `${mode}:`;
    if (trimmed.startsWith(prefix)) {
      const rest = trimmed.slice(prefix.length).trim();
      const sepIdx = rest.indexOf(":");
      const candidate = sepIdx >= 0 ? rest.slice(0, sepIdx).trim() : rest;
      const parsedTs = sepIdx >= 0 ? Number(rest.slice(sepIdx + 1).trim()) : 0;
      const timestampMs = Number.isFinite(parsedTs) && parsedTs >= 0 ? Math.floor(parsedTs) : 0;
      if (SAFE_EXPORTED_FILENAME_PATTERN.test(candidate)) {
        return {
          status: "invalidated",
          preservedName: candidate,
          preservedMode: mode,
          timestampMs,
        };
      }
    }
  }
  if (trimmed.startsWith("invalidated:")) {
    const parsedTs = Number(trimmed.slice("invalidated:".length).trim());
    const timestampMs = Number.isFinite(parsedTs) && parsedTs >= 0 ? Math.floor(parsedTs) : 0;
    return { status: "invalidated", preservedName: null, preservedMode: null, timestampMs };
  }
  return { status: "invalidated", preservedName: null, preservedMode: null, timestampMs: 0 };
}

async function probeFilePresence(filePath: string): Promise<"exists" | "missing" | "unreadable"> {
  try {
    await access(filePath, fsConstants.R_OK);
    return "exists";
  } catch (error) {
    return getErrnoCode(error) === "ENOENT" ? "missing" : "unreadable";
  }
}

type PathLstatKind = "missing" | "symlink" | "dir" | "file" | "other" | "unreadable";

async function probePathLstat(filePath: string): Promise<PathLstatKind> {
  try {
    const st = await lstat(filePath);
    if (st.isSymbolicLink()) return "symlink";
    if (st.isDirectory()) return "dir";
    if (st.isFile()) return "file";
    return "other";
  } catch (error) {
    return getErrnoCode(error) === "ENOENT" ? "missing" : "unreadable";
  }
}

/**
 * Verifies a staging directory or child entry is a genuine direct child rather than a POSIX
 * symlink or Windows NTFS junction (whose `lstat` may still appear as a directory on some hosts).
 */
async function probeRealDirUnderParent(targetPath: string): Promise<PathLstatKind> {
  const kind = await probePathLstat(targetPath);
  if (kind !== "dir") {
    return kind;
  }
  try {
    const [resolvedTarget, resolvedParent] = await Promise.all([
      realpath(targetPath),
      realpath(dirname(targetPath)),
    ]);
    const expectedPath = join(resolvedParent, basename(targetPath));
    if (
      normalizeComparablePath(resolvedTarget, process.platform) !==
      normalizeComparablePath(expectedPath, process.platform)
    ) {
      return "symlink";
    }
    return "dir";
  } catch (error) {
    return getErrnoCode(error) === "ENOENT" ? "missing" : "unreadable";
  }
}

async function probeRegularFileUnderParent(targetPath: string): Promise<PathLstatKind> {
  const kind = await probePathLstat(targetPath);
  if (kind !== "file") {
    return kind;
  }
  try {
    const [resolvedTarget, resolvedParent] = await Promise.all([
      realpath(targetPath),
      realpath(dirname(targetPath)),
    ]);
    const expectedPath = join(resolvedParent, basename(targetPath));
    if (
      normalizeComparablePath(resolvedTarget, process.platform) !==
      normalizeComparablePath(expectedPath, process.platform)
    ) {
      return "symlink";
    }
    return "file";
  } catch (error) {
    return getErrnoCode(error) === "ENOENT" ? "missing" : "unreadable";
  }
}

type DiscardMarkerProbeResult =
  | "present"
  | "missing"
  | "unreadable-io"
  | "unreadable-perm"
  | "other";

/**
 * Probes a `.discarded` or `.discarded-<id>` tombstone while distinguishing:
 * - `"present"`: genuine readable non-symlink regular file under its parent (safe to delete staging dir)
 * - `"missing"`: confirmed ENOENT
 * - `"unreadable-io"`: `lstat`/`realpath` failed (e.g. EIO/EBUSY) or `access(R_OK)` hit non-perm I/O error
 *   -> suppress from recovery listing WITHOUT deleting valid staging media
 * - `"unreadable-perm"`: `lstat` confirmed a regular file but `access(R_OK)` failed with EACCES/EPERM
 *   (e.g. `chmod 0o000`) -> preserve Round-14 P1-10 protection (never delete valid staging media)
 * - `"other"`: symlink or directory (ignore)
 */
export async function probeDiscardMarker(
  filePath: string,
  lstatFn: typeof lstat = lstat,
): Promise<DiscardMarkerProbeResult> {
  let preStat: Awaited<ReturnType<typeof lstat>>;
  try {
    preStat = await lstatFn(filePath);
  } catch (error) {
    return getErrnoCode(error) === "ENOENT" ? "missing" : "unreadable-io";
  }
  if (!preStat.isFile() || preStat.isSymbolicLink() || preStat.nlink !== 1) {
    return "other";
  }
  const noFollowFlag = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  try {
    const handle = await open(filePath, fsConstants.O_RDONLY | noFollowFlag);
    try {
      const fdStat = await handle.stat();
      if (!fdStat.isFile() || fdStat.nlink !== 1) {
        return "other";
      }
      const verifiedKind = await probeRegularFileUnderParent(filePath);
      if (verifiedKind === "missing") return "missing";
      if (verifiedKind === "unreadable") return "unreadable-io";
      if (verifiedKind !== "file") return "other";
      let postStat: Awaited<ReturnType<typeof lstat>>;
      try {
        postStat = await lstatFn(filePath);
      } catch (postError) {
        return getErrnoCode(postError) === "ENOENT" ? "missing" : "unreadable-io";
      }
      if (
        !postStat.isFile() ||
        postStat.isSymbolicLink() ||
        postStat.nlink !== 1 ||
        postStat.dev !== fdStat.dev ||
        postStat.ino !== fdStat.ino
      ) {
        return "other";
      }
      return "present";
    } finally {
      await handle.close().catch(() => undefined);
    }
  } catch (error) {
    const code = getErrnoCode(error);
    if (code === "ENOENT") return "missing";
    if (code === "ELOOP") return "other";
    if (code === "EACCES" || code === "EPERM") return "unreadable-perm";
    return "unreadable-io";
  }
}

/**
 * Safely writes a staging marker file using exclusive creation (`wx`) when absent, never touching
 * symlinks, directories, special files (sockets/FIFOs/devices), or hardlinked files (`nlink !== 1`).
 * Never opens with `O_TRUNC` before verifying `fstat().isFile() && fstat().nlink === 1` on the open fd.
 */
async function writeStagingMarkerSafely(markerPath: string, content: string): Promise<boolean> {
  const kind = await probePathLstat(markerPath);
  if (kind === "missing") {
    try {
      await writeFile(markerPath, content, { encoding: "utf8", flag: "wx" });
      return true;
    } catch (error) {
      if (getErrnoCode(error) !== "EEXIST") {
        return false;
      }
      // File appeared concurrently; verify non-symlink single-link regular file below.
    }
  } else if (kind !== "file") {
    return false;
  }
  if ((await probeRegularFileUnderParent(markerPath)) !== "file") {
    return false;
  }
  const noFollowFlag = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  try {
    const existingStat = await lstat(markerPath);
    if (!existingStat.isFile() || existingStat.isSymbolicLink() || existingStat.nlink !== 1) {
      return false;
    }
  } catch {
    return false;
  }
  // If a genuine single-link regular marker already holds the desired content, avoid unnecessary truncation.
  try {
    const readHandle = await open(markerPath, fsConstants.O_RDONLY | noFollowFlag);
    try {
      const readStat = await readHandle.stat();
      if (!readStat.isFile() || readStat.nlink !== 1) {
        return false;
      }
      const payload = Buffer.from(content, "utf8");
      if (readStat.size === payload.byteLength) {
        const buf = Buffer.alloc(payload.byteLength);
        const { bytesRead } = await readHandle.read(buf, 0, payload.byteLength, 0);
        if (bytesRead === payload.byteLength && buf.equals(payload)) {
          return true;
        }
      }
    } finally {
      await readHandle.close().catch(() => undefined);
    }
  } catch {
    // Fall through to guarded write path below if unreadable (e.g. write-only mode)
  }
  try {
    const handle = await open(markerPath, fsConstants.O_WRONLY | noFollowFlag);
    try {
      const fdStat = await handle.stat();
      if (!fdStat.isFile() || fdStat.nlink !== 1) {
        return false;
      }
      const payload = Buffer.from(content, "utf8");
      await handle.truncate(0);
      await handle.write(payload, 0, payload.byteLength, 0);
    } finally {
      await handle.close().catch(() => undefined);
    }
    return true;
  } catch {
    return false;
  }
}

async function unlinkLinkOrJunction(linkPath: string): Promise<void> {
  try {
    await unlink(linkPath);
  } catch {
    // On Windows, removing a directory symlink or NTFS junction requires rmdir (which only removes
    // the reparse point itself and never traverses into or deletes the target directory's contents).
    await rmdir(linkPath).catch(() => undefined);
  }
}

async function readDiskMarkerTimestamp(itemDir: string): Promise<{
  readonly timestampMs: number;
  readonly unreadable: boolean;
}> {
  const diskState = await readExportedInvalidationState(itemDir);
  if (diskState.status === "unreadable") {
    return { timestampMs: 0, unreadable: true };
  }
  return {
    timestampMs: diskState.status === "invalidated" ? diskState.timestampMs : 0,
    unreadable: false,
  };
}

async function readExportedInvalidationState(itemDir: string): Promise<ExportedInvalidationState> {
  let raw: string;
  try {
    raw = await readFile(join(itemDir, EXPORTED_INVALIDATED_MARKER), "utf8");
  } catch (error) {
    if (getErrnoCode(error) === "ENOENT") {
      return { status: "none" };
    }
    // Distinguish transient read errors (EBUSY/EMFILE/EACCES) from permanent invalidation so
    // reads fail closed without permanently mutating index.json on a transient lock.
    return { status: "unreadable" };
  }
  return parseExportedInvalidationMarkerContent(raw);
}

async function restoreBackupFile(backupPath: string, origPath: string): Promise<boolean> {
  try {
    await rename(backupPath, origPath);
    return true;
  } catch {
    // Fall back to copy + unlink when rename fails (e.g. EBUSY / Windows handle contention).
  }
  try {
    await copyFile(backupPath, origPath);
  } catch {
    return false;
  }
  await rm(backupPath, { force: true }).catch(() => undefined);
  // Only report restoration complete once the backup file is actually gone; if `.bak` survives
  // (e.g. EBUSY on unlink), a later recovery could replay it over a newer export.
  return (await probeFilePresence(backupPath)) === "missing";
}

interface BackupRecoveryOutcome {
  readonly pendingFileBackups: ReadonlySet<string>;
  readonly pendingMarkerBackup: boolean;
  readonly dirUnreadable: boolean;
  readonly unknownCommitMaxTs: number;
  readonly unknownEvidenceFileBackups: readonly {
    readonly baseName: string;
    readonly backupPath: string;
  }[];
  readonly unknownEvidenceMarkerBackups: readonly string[];
}

async function cleanupUnknownEvidenceBackups(recovery: BackupRecoveryOutcome): Promise<{
  readonly pendingFileBackups: ReadonlySet<string>;
  readonly pendingMarkerBackup: boolean;
}> {
  const pendingFileBackups = new Set(recovery.pendingFileBackups);
  let pendingMarkerBackup = recovery.pendingMarkerBackup;
  for (const item of recovery.unknownEvidenceFileBackups) {
    await rm(item.backupPath, { force: true }).catch(() => undefined);
    if ((await probeFilePresence(item.backupPath)) !== "missing") {
      pendingFileBackups.add(item.baseName);
    }
  }
  for (const backupPath of recovery.unknownEvidenceMarkerBackups) {
    await rm(backupPath, { force: true }).catch(() => undefined);
    if ((await probeFilePresence(backupPath)) !== "missing") {
      pendingMarkerBackup = true;
    }
  }
  return { pendingFileBackups, pendingMarkerBackup };
}

function markUnknownEvidencePending(recovery: BackupRecoveryOutcome): {
  readonly pendingFileBackups: ReadonlySet<string>;
  readonly pendingMarkerBackup: boolean;
} {
  const pendingFileBackups = new Set(recovery.pendingFileBackups);
  for (const item of recovery.unknownEvidenceFileBackups) {
    pendingFileBackups.add(item.baseName);
  }
  return {
    pendingFileBackups,
    pendingMarkerBackup:
      recovery.pendingMarkerBackup || recovery.unknownEvidenceMarkerBackups.length > 0,
  };
}

async function recoverOrCleanExportedBackups(
  itemDir: string,
  options: {
    readonly indexKnown: boolean;
    readonly indexInvalidatedAt?: number;
    readonly indexCommittedTs?: number;
    readonly indexExported?: IndexExportedState;
    readonly skipRestoreForBaseNames?: ReadonlySet<string>;
  },
): Promise<BackupRecoveryOutcome> {
  const pendingFileBackups = new Set<string>();
  const restoredFileBaseNames = new Set<string>();
  const unknownEvidenceFileBackups: Array<{
    readonly baseName: string;
    readonly backupPath: string;
  }> = [];
  const unknownEvidenceMarkerBackups: string[] = [];
  let pendingMarkerBackup = false;
  let unknownCommitMaxTs = 0;
  let entries: string[];
  try {
    entries = await readdir(itemDir);
  } catch (error) {
    if (getErrnoCode(error) === "ENOENT") {
      return {
        pendingFileBackups,
        pendingMarkerBackup: false,
        dirUnreadable: false,
        unknownCommitMaxTs: 0,
        unknownEvidenceFileBackups,
        unknownEvidenceMarkerBackups,
      };
    }
    // Fail closed when itemDir cannot be enumerated (EACCES/EBUSY/EMFILE) so unseen rollback
    // backups or invalidation markers can never be bypassed to expose stale unredacted files.
    return {
      pendingFileBackups,
      pendingMarkerBackup: true,
      dirUnreadable: true,
      unknownCommitMaxTs: 0,
      unknownEvidenceFileBackups,
      unknownEvidenceMarkerBackups,
    };
  }

  interface ParsedBackup {
    readonly backupPath: string;
    readonly txTs: number;
  }
  const fileBackups = new Map<string, ParsedBackup[]>();
  const markerBackups: ParsedBackup[] = [];
  for (const entry of entries) {
    const fileMatch = EXPORTED_BACKUP_PATTERN.exec(entry);
    if (fileMatch?.[1]) {
      const baseName = fileMatch[1].toLowerCase();
      const parsedTx = fileMatch[2] ? Number(fileMatch[2]) : 0;
      const txTs = Number.isFinite(parsedTx) && parsedTx > 0 ? Math.floor(parsedTx) : 0;
      const list = fileBackups.get(baseName) ?? [];
      list.push({ backupPath: join(itemDir, entry), txTs });
      fileBackups.set(baseName, list);
      continue;
    }
    const markerMatch = EXPORTED_MARKER_BACKUP_PATTERN.exec(entry);
    if (markerMatch) {
      const parsedTx = markerMatch[1] ? Number(markerMatch[1]) : 0;
      const txTs = Number.isFinite(parsedTx) && parsedTx > 0 ? Math.floor(parsedTx) : 0;
      markerBackups.push({ backupPath: join(itemDir, entry), txTs });
    }
  }

  const committedTs = Math.max(
    options.indexCommittedTs ?? 0,
    options.indexExported?.timestampMs ?? 0,
    options.indexInvalidatedAt ?? 0,
  );

  for (const [baseName, backups] of fileBackups.entries()) {
    const livePath = join(itemDir, baseName);
    const committed: ParsedBackup[] = [];
    const uncommitted: ParsedBackup[] = [];
    const unknownStatus: ParsedBackup[] = [];
    for (const backup of backups) {
      if (options.indexKnown && backup.txTs > 0 && committedTs >= backup.txTs) {
        committed.push(backup);
      } else if (!options.indexKnown) {
        // When index.json is corrupt/missing, commit status of ANY file backup is UNKNOWN:
        // it may hold stale unredacted A from a committed newer export B that was later removed.
        // Fail closed: never resurrect unknown-commit file backups.
        unknownStatus.push(backup);
      } else {
        uncommitted.push(backup);
      }
    }
    // Committed or unknown-commit transaction backups must NEVER be restored; clean them up.
    for (const stale of committed) {
      await rm(stale.backupPath, { force: true }).catch(() => undefined);
    }
    for (const stale of unknownStatus) {
      // With indexKnown === false, ANY file backup proves an ambiguous transaction existed while
      // the index was lost: never restore it, and keep the evidence on disk until full invalidation
      // is durably persisted to `.exported-invalidated` or `index.json`.
      unknownCommitMaxTs = Math.max(unknownCommitMaxTs, stale.txTs, 1);
      unknownEvidenceFileBackups.push({ baseName, backupPath: stale.backupPath });
    }
    if (uncommitted.length === 0) {
      continue;
    }

    if (options.skipRestoreForBaseNames?.has(baseName)) {
      // Caller is already operating on a newly overwritten target file; never overwrite it
      // with an older uncommitted rollback backup — fail closed instead.
      pendingFileBackups.add(baseName);
      continue;
    }

    const ranked = await Promise.all(
      uncommitted.map(async (backup) => {
        const mtimeMs = await stat(backup.backupPath)
          .then((s) => s.mtimeMs)
          .catch(() => 0);
        return { ...backup, mtimeMs };
      }),
    );
    ranked.sort((a, b) => {
      if (a.txTs > 0 && b.txTs > 0) return a.txTs - b.txTs;
      if (a.txTs === 0 && b.txTs > 0) return -1;
      if (a.txTs > 0 && b.txTs === 0) return 1;
      return a.mtimeMs - b.mtimeMs || a.backupPath.localeCompare(b.backupPath);
    });
    const newest = ranked[0];
    if (!newest) {
      continue;
    }
    const hasLegacyBackup = ranked.some((b) => b.txTs === 0);
    const hasTimestampedBackup = ranked.some((b) => b.txTs > 0);

    if (options.indexKnown && hasLegacyBackup && hasTimestampedBackup) {
      // Mixed legacy untimestamped + uncommitted timestamped backups: livePath may hold uncommitted
      // bytes while the rollback set has ambiguous legacy ordering. Preserve all rollback evidence
      // on disk and fail closed until resolved rather than deleting backups and exposing livePath.
      pendingFileBackups.add(baseName);
      continue;
    }

    if (options.indexKnown && !hasLegacyBackup && newest.txTs > 0) {
      // Remove redundant backups (newest first) BEFORE restoring/unlinking the chosen rollback
      // source (`newest`): if removing a redundant backup fails (e.g. EBUSY), stop immediately so
      // `newest` stays on disk as the winning candidate and a newer backup can never be replayed.
      let allRedundantRemoved = true;
      for (const older of ranked.slice(1).toReversed()) {
        await rm(older.backupPath, { force: true }).catch(() => undefined);
        if ((await probeFilePresence(older.backupPath)) !== "missing") {
          allRedundantRemoved = false;
          break;
        }
      }
      if (!allRedundantRemoved) {
        pendingFileBackups.add(baseName);
        continue;
      }
      // Uncommitted transaction backup: livePath may hold uncommitted target bytes whose rollback
      // hit EBUSY, so restore unconditionally over livePath and fail closed if restore still fails.
      const restored = await restoreBackupFile(newest.backupPath, livePath);
      if (!restored) {
        pendingFileBackups.add(baseName);
      } else {
        restoredFileBaseNames.add(baseName);
      }
      continue;
    }

    // Legacy untimestamped .bak (with valid index): restore only when livePath is absent AND
    // there is a single unambiguous backup; multiple untimestamped backups cannot be ordered
    // reliably by mtime and must fail closed without deleting or replaying the wrong version.
    const livePresence = await probeFilePresence(livePath);
    if (livePresence === "missing") {
      if (ranked.length > 1) {
        pendingFileBackups.add(baseName);
        continue;
      }
      const restored = await restoreBackupFile(newest.backupPath, livePath);
      if (!restored) {
        pendingFileBackups.add(baseName);
      } else {
        restoredFileBaseNames.add(baseName);
      }
    } else if (livePresence === "unreadable") {
      pendingFileBackups.add(baseName);
    } else {
      for (const backup of ranked.toReversed()) {
        await rm(backup.backupPath, { force: true }).catch(() => undefined);
        if ((await probeFilePresence(backup.backupPath)) !== "missing") {
          pendingFileBackups.add(baseName);
          // Stop immediately so we never delete an earlier backup after failing to remove a newer one.
          break;
        }
      }
    }
  }

  const markerPath = join(itemDir, EXPORTED_INVALIDATED_MARKER);
  let restoredMarkerFromBackup = false;
  if (markerBackups.length > 0) {
    const committed: ParsedBackup[] = [];
    const uncommitted: ParsedBackup[] = [];
    const unknownMarkerBackups: ParsedBackup[] = [];
    for (const backup of markerBackups) {
      if (options.indexKnown && backup.txTs > 0 && committedTs >= backup.txTs) {
        committed.push(backup);
      } else if (!options.indexKnown) {
        unknownMarkerBackups.push(backup);
      } else {
        uncommitted.push(backup);
      }
    }
    for (const stale of committed) {
      await rm(stale.backupPath, { force: true }).catch(() => undefined);
    }
    // With indexKnown === false, restoring a preserve:/pin: marker backup could resurrect a
    // superseded unredacted variant. Only restore full invalidation markers AFTER confirming
    // their content; unreadable marker backups MUST fail closed without renaming them live.
    for (const backup of unknownMarkerBackups) {
      let parsed: ExportedInvalidationState;
      try {
        parsed = parseExportedInvalidationMarkerContent(await readFile(backup.backupPath, "utf8"));
      } catch (readErr) {
        if (getErrnoCode(readErr) === "ENOENT") {
          continue;
        }
        pendingMarkerBackup = true;
        continue;
      }
      if (parsed.status === "invalidated" && parsed.preservedName === null) {
        const restored = await restoreBackupFile(backup.backupPath, markerPath);
        if (restored) {
          restoredMarkerFromBackup = true;
        } else {
          pendingMarkerBackup = true;
        }
      } else {
        // Keep unknown-commit marker evidence until full invalidation is durably persisted.
        unknownCommitMaxTs = Math.max(unknownCommitMaxTs, backup.txTs, 1);
        unknownEvidenceMarkerBackups.push(backup.backupPath);
      }
    }
    if (uncommitted.length > 0) {
      const ranked = await Promise.all(
        uncommitted.map(async (backup) => {
          const mtimeMs = await stat(backup.backupPath)
            .then((s) => s.mtimeMs)
            .catch(() => 0);
          return { ...backup, mtimeMs };
        }),
      );
      ranked.sort((a, b) => {
        if (a.txTs > 0 && b.txTs > 0) return a.txTs - b.txTs;
        if (a.txTs === 0 && b.txTs > 0) return -1;
        if (a.txTs > 0 && b.txTs === 0) return 1;
        return a.mtimeMs - b.mtimeMs || a.backupPath.localeCompare(b.backupPath);
      });
      const newest = ranked[0];
      const hasLegacyMarkerBackup = ranked.some((b) => b.txTs === 0);
      const hasTimestampedMarkerBackup = ranked.some((b) => b.txTs > 0);
      if (options.indexKnown && hasLegacyMarkerBackup && hasTimestampedMarkerBackup) {
        // Mixed legacy untimestamped + uncommitted timestamped marker backups: preserve all
        // rollback markers and fail closed so uncommitted live media/pin is never exposed.
        pendingMarkerBackup = true;
      } else if (newest) {
        let shouldRestore = true;
        if (!(options.indexKnown && !hasLegacyMarkerBackup && newest.txTs > 0)) {
          const markerPresence = await probeFilePresence(markerPath);
          if (markerPresence === "exists") {
            shouldRestore = false;
          } else if (markerPresence === "unreadable") {
            pendingMarkerBackup = true;
            shouldRestore = false;
          } else if (ranked.length > 1) {
            // Multiple legacy untimestamped marker backups have no transaction timestamp: fail
            // closed rather than picking one by mtime and potentially replaying a stale preserve:.
            pendingMarkerBackup = true;
            shouldRestore = false;
          } else {
            try {
              const content = await readFile(newest.backupPath, "utf8");
              const parsed = parseExportedInvalidationMarkerContent(content);
              if (
                options.indexInvalidatedAt === undefined &&
                options.indexExported !== undefined &&
                parsed.status === "invalidated" &&
                parsed.timestampMs > 0 &&
                options.indexExported.timestampMs > parsed.timestampMs
              ) {
                shouldRestore = false;
              }
            } catch (readErr) {
              if (getErrnoCode(readErr) !== "ENOENT") {
                pendingMarkerBackup = true;
              }
              shouldRestore = false;
            }
          }
        }
        if (shouldRestore) {
          let allRedundantRemoved = true;
          for (const older of ranked.slice(1).toReversed()) {
            await rm(older.backupPath, { force: true }).catch(() => undefined);
            if ((await probeFilePresence(older.backupPath)) !== "missing") {
              allRedundantRemoved = false;
              break;
            }
          }
          if (!allRedundantRemoved) {
            pendingMarkerBackup = true;
          } else {
            const restored = await restoreBackupFile(newest.backupPath, markerPath);
            if (restored) {
              restoredMarkerFromBackup = true;
            } else {
              pendingMarkerBackup = true;
            }
          }
        } else if (!pendingMarkerBackup) {
          for (const backup of ranked.toReversed()) {
            await rm(backup.backupPath, { force: true }).catch(() => undefined);
            if ((await probeFilePresence(backup.backupPath)) !== "missing") {
              pendingMarkerBackup = true;
              break;
            }
          }
        }
      }
    }
  }

  // Detect and clean up an uncommitted `pin:<file>:<ts>` marker left behind when a transaction's
  // persistIndex() failed and rollback rm(markerPath) hit EBUSY (ts > committedTs). If cleanup
  // or rollback of the uncommitted target file still fails, fail closed (pendingMarkerBackup = true)
  // so the uncommitted pin or target file is never trusted or promoted into committedTs.
  if (options.indexKnown && !restoredMarkerFromBackup && !pendingMarkerBackup) {
    const liveMarker = await readExportedInvalidationState(itemDir);
    if (
      liveMarker.status === "invalidated" &&
      liveMarker.preservedMode === "pin" &&
      liveMarker.timestampMs > 0 &&
      liveMarker.timestampMs > committedTs
    ) {
      const pinnedName = liveMarker.preservedName;
      const pinnedLower = pinnedName?.toLowerCase();
      if (pinnedLower && pendingFileBackups.has(pinnedLower)) {
        pendingMarkerBackup = true;
      } else {
        let targetRollbackOk = true;
        if (
          pinnedName &&
          pinnedLower &&
          options.indexExported?.fileName !== pinnedName &&
          !restoredFileBaseNames.has(pinnedLower)
        ) {
          const uncommittedTargetPath = join(itemDir, pinnedName);
          await rm(uncommittedTargetPath, { force: true }).catch(() => undefined);
          if ((await probeFilePresence(uncommittedTargetPath)) !== "missing") {
            pendingFileBackups.add(pinnedLower);
            pendingMarkerBackup = true;
            targetRollbackOk = false;
          }
        }
        if (targetRollbackOk) {
          try {
            await rm(markerPath, { force: true });
          } catch {
            // Check presence below
          }
          if ((await probeFilePresence(markerPath)) !== "missing") {
            pendingMarkerBackup = true;
          }
        }
      }
    }
  }

  return {
    pendingFileBackups,
    pendingMarkerBackup,
    dirUnreadable: false,
    unknownCommitMaxTs,
    unknownEvidenceFileBackups,
    unknownEvidenceMarkerBackups,
  };
}

async function moveOrCopyFile(
  sourcePath: string,
  targetPath: string,
  moveSource: boolean,
): Promise<void> {
  if (
    sourcePath === targetPath ||
    (await resolveComparableFilePath(sourcePath)) === (await resolveComparableFilePath(targetPath))
  ) {
    return;
  }
  if (moveSource) {
    try {
      await rename(sourcePath, targetPath);
      return;
    } catch {
      // Cross-device rename fallback: atomic copy then remove source
    }
  }
  const tmpTarget = `${targetPath}.${randomUUID()}.tmp`;
  try {
    await copyFile(sourcePath, tmpTarget);
    await rename(tmpTarget, targetPath);
  } catch (error) {
    await rm(tmpTarget, { force: true }).catch(() => undefined);
    throw error;
  }
  if (moveSource) {
    await rm(sourcePath, { force: true }).catch(() => undefined);
  }
}

function normalizeExportExtension(filePath: string): ".mp4" | ".gif" | ".mov" | ".webm" {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".gif" || ext === ".mov" || ext === ".webm" || ext === ".mp4") {
    return ext;
  }
  return ".mp4";
}

interface LoadedIndexState {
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

interface EvictedItemSnapshot {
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

function createEmptyLoadedIndexState(): LoadedIndexState {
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

function clearLoadedIndexState(state: LoadedIndexState): void {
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

export class CaptureLibraryStore implements MediaFileResolver {
  private readonly baseDirOption: string | (() => string) | null;
  private readonly maxAgeMs: number;
  private readonly maxItems: number;
  private readonly recordingMaxAgeDays: number;
  private readonly recordingMaxAgeMs: number;
  private readonly recordingMaxBytes: number;
  private readonly now: () => number;
  private readonly statfsFn: (path: string) => Promise<StatFsResult>;
  private readonly lstatFn: typeof lstat;
  private readonly items = new Map<string, CaptureItemSummary>();
  private readonly exportedVariants = new Map<string, string>();
  private readonly exportedVariantTimestamps = new Map<string, number>();
  private readonly exportedPresets = new Map<string, VideoExportPreset>();
  private readonly exportedDocumentDigests = new Map<string, string>();
  private readonly exportedFileHashes = new Map<string, string>();
  private readonly invalidatedExports = new Map<string, number>();
  private readonly unknownCommitItems = new Set<string>();
  private readonly discardedStagingIds = new Set<string>();
  private readonly lastStagingDiscardStatuses = new Map<
    string,
    { readonly seq: number; readonly status: DiscardStagingStatus }
  >();
  private stagingDiscardSeq = 0;
  private readonly itemRefs = new Map<string, number>();
  private readonly pendingDeleteDirs = new Set<string>();
  private readonly itemLocks = new Map<string, Promise<void>>();
  private readonly activeLockTokens = new Map<string, symbol>();
  private indexLoadFailed = false;
  private indexInitInFlight = false;
  private activeInitPromise: Promise<void> | null = null;
  private writeQueue: Promise<void> = Promise.resolve();
  private inIndexTransaction = false;

  constructor(options: CaptureLibraryStoreOptions = {}) {
    this.baseDirOption = options.baseDir ?? null;
    this.maxAgeMs = Math.max(1, options.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS) * MS_PER_DAY;
    this.maxItems = Math.max(1, options.maxItems ?? DEFAULT_MAX_ITEMS);
    this.recordingMaxAgeDays = Math.max(
      1,
      options.recordingMaxAgeDays ?? RECORDING_LIMITS.retentionMaxAgeDays,
    );
    this.recordingMaxAgeMs = this.recordingMaxAgeDays * MS_PER_DAY;
    this.recordingMaxBytes = Math.max(
      0,
      options.recordingMaxBytes ?? RECORDING_LIMITS.retentionMaxBytes,
    );
    this.now = options.now ?? (() => Date.now());
    this.statfsFn = options.statfsFn ?? (async (target) => statfs(target));
    this.lstatFn = options.lstatFn ?? lstat;
  }

  getBaseDir(): string {
    if (typeof this.baseDirOption === "function") {
      return this.baseDirOption();
    }
    if (typeof this.baseDirOption === "string" && this.baseDirOption.length > 0) {
      return this.baseDirOption;
    }
    return join(tmpdir(), "snap-library");
  }

  private getCapturesDir(): string {
    return join(this.getBaseDir(), "captures");
  }

  private getStagingRootDir(): string {
    return join(this.getBaseDir(), ".staging");
  }

  private getStagingQuarantineRootDir(): string {
    return join(this.getBaseDir(), ".staging-quarantine");
  }

  private getIndexPath(): string {
    return join(this.getBaseDir(), "index.json");
  }

  private getIndexExportedState(itemId: string): IndexExportedState | undefined {
    const fileName = this.exportedVariants.get(itemId);
    const timestampMs = this.exportedVariantTimestamps.get(itemId);
    if (!fileName || timestampMs === undefined) {
      return undefined;
    }
    return { fileName, timestampMs };
  }

  private getItemDir(itemId: string): string {
    return join(this.getCapturesDir(), itemId);
  }

  acquireItemRef(itemId: string): number {
    const next = (this.itemRefs.get(itemId) ?? 0) + 1;
    this.itemRefs.set(itemId, next);
    return next;
  }

  releaseItemRef(itemId: string): number {
    const current = this.itemRefs.get(itemId) ?? 0;
    if (current <= 1) {
      this.itemRefs.delete(itemId);
      if (
        this.pendingDeleteDirs.delete(itemId) &&
        isSafeItemId(itemId) &&
        !this.items.has(itemId)
      ) {
        void rm(this.getItemDir(itemId), { recursive: true, force: true }).catch(() => undefined);
      }
      return 0;
    }
    const next = current - 1;
    this.itemRefs.set(itemId, next);
    return next;
  }

  getItemRefCount(itemId: string): number {
    return this.itemRefs.get(itemId) ?? 0;
  }

  withItemLock<T>(itemId: string, fn: (lockToken: symbol) => Promise<T>): Promise<T> {
    const token = Symbol(itemId);
    if (!isSafeItemId(itemId)) return fn(token);
    return this.runWithItemLock(itemId, async () => {
      this.activeLockTokens.set(itemId, token);
      try {
        return await fn(token);
      } finally {
        if (this.activeLockTokens.get(itemId) === token) {
          this.activeLockTokens.delete(itemId);
        }
      }
    });
  }

  getExportedDocumentDigest(itemId: string): string | undefined {
    if (!isSafeItemId(itemId)) return undefined;
    return this.exportedDocumentDigests.get(itemId);
  }

  getExportedFileHash(itemId: string): string | undefined {
    if (!isSafeItemId(itemId)) return undefined;
    return this.exportedFileHashes.get(itemId);
  }

  getExportedPreset(itemId: string): VideoExportPreset | undefined {
    if (!isSafeItemId(itemId)) return undefined;
    const explicit = this.exportedPresets.get(itemId);
    if (explicit) return explicit;
    const variant = this.exportedVariants.get(itemId);
    if (variant?.toLowerCase().endsWith(".gif")) {
      return "gif-compact";
    }
    return undefined;
  }

  getLastStagingDiscardSeq(stagingId: string): number {
    if (!isSafeItemId(stagingId)) return 0;
    return this.lastStagingDiscardStatuses.get(stagingId.toLowerCase())?.seq ?? 0;
  }

  getLastStagingDiscardStatus(stagingId: string, afterSeq = 0): DiscardStagingStatus | undefined {
    if (!isSafeItemId(stagingId)) return undefined;
    const record = this.lastStagingDiscardStatuses.get(stagingId.toLowerCase());
    if (!record || record.seq <= afterSeq) {
      return undefined;
    }
    return record.status;
  }

  private async recoverItemBackupsLocked(
    itemId: string,
    options: { readonly skipRestoreForBaseNames?: ReadonlySet<string> } = {},
  ): Promise<BackupRecoveryOutcome> {
    const itemDir = this.getItemDir(itemId);
    const wasUnknownCommit = this.unknownCommitItems.has(itemId);
    const rawRecovery = await recoverOrCleanExportedBackups(itemDir, {
      indexKnown: !wasUnknownCommit,
      indexInvalidatedAt: this.invalidatedExports.get(itemId),
      indexCommittedTs: this.exportedVariantTimestamps.get(itemId),
      indexExported: this.getIndexExportedState(itemId),
      ...(options.skipRestoreForBaseNames
        ? { skipRestoreForBaseNames: options.skipRestoreForBaseNames }
        : {}),
    });
    let recovery = rawRecovery;

    if (wasUnknownCommit) {
      if (rawRecovery.unknownCommitMaxTs > 0) {
        const existingMarker = await readDiskMarkerTimestamp(itemDir);
        const invTs =
          Math.max(
            this.now(),
            rawRecovery.unknownCommitMaxTs,
            this.invalidatedExports.get(itemId) ?? 0,
            this.exportedVariantTimestamps.get(itemId) ?? 0,
            existingMarker.timestampMs,
          ) + 1;
        this.invalidatedExports.set(itemId, invTs);
        this.exportedVariants.delete(itemId);
        this.exportedVariantTimestamps.delete(itemId);
        this.exportedPresets.delete(itemId);
        this.exportedDocumentDigests.delete(itemId);
        this.exportedFileHashes.delete(itemId);
        let markerPersisted = false;
        if (!rawRecovery.dirUnreadable && !rawRecovery.pendingMarkerBackup) {
          markerPersisted = await writeFileAtomic(
            join(itemDir, EXPORTED_INVALIDATED_MARKER),
            `invalidated:${invTs}`,
          )
            .then(() => true)
            .catch(() => false);
        }
        let indexPersisted = false;
        if (!markerPersisted && !existingMarker.unreadable) {
          indexPersisted = await this.persistIndex().then(
            () => true,
            () => false,
          );
        }
        if (markerPersisted || indexPersisted) {
          const cleaned = await cleanupUnknownEvidenceBackups(rawRecovery);
          recovery = {
            ...rawRecovery,
            pendingFileBackups: cleaned.pendingFileBackups,
            pendingMarkerBackup: cleaned.pendingMarkerBackup,
          };
          if (
            !recovery.dirUnreadable &&
            !recovery.pendingMarkerBackup &&
            recovery.pendingFileBackups.size === 0
          ) {
            this.unknownCommitItems.delete(itemId);
          }
          await this.persistIndex().catch(() => undefined);
        } else {
          // Both marker write and index persistence failed (or existing marker timestamp was
          // unreadable): keep unknown-commit `.bak` evidence intact on disk and keep
          // `unknownCommitItems` set so recovery retries.
          const pending = markUnknownEvidencePending(rawRecovery);
          recovery = {
            ...rawRecovery,
            pendingFileBackups: pending.pendingFileBackups,
            pendingMarkerBackup: pending.pendingMarkerBackup || existingMarker.unreadable,
          };
        }
      } else if (
        !rawRecovery.dirUnreadable &&
        !rawRecovery.pendingMarkerBackup &&
        rawRecovery.pendingFileBackups.size === 0
      ) {
        let shouldPersist = false;
        const diskState = await readExportedInvalidationState(itemDir);
        if (diskState.status !== "unreadable") {
          let stillUnknown = false;
          if (
            diskState.status === "invalidated" &&
            diskState.preservedName &&
            diskState.timestampMs > 0
          ) {
            const preservedPresence = await probeFilePresence(
              join(itemDir, diskState.preservedName),
            );
            if (preservedPresence === "unreadable") {
              stillUnknown = true;
            } else if (preservedPresence === "exists") {
              this.exportedVariants.set(itemId, diskState.preservedName);
              this.exportedVariantTimestamps.set(
                itemId,
                Math.max(this.exportedVariantTimestamps.get(itemId) ?? 0, diskState.timestampMs),
              );
            } else {
              const invTs =
                Math.max(
                  this.now(),
                  diskState.timestampMs,
                  this.invalidatedExports.get(itemId) ?? 0,
                  this.exportedVariantTimestamps.get(itemId) ?? 0,
                ) + 1;
              this.invalidatedExports.set(itemId, invTs);
              this.exportedVariants.delete(itemId);
              this.exportedVariantTimestamps.delete(itemId);
              this.exportedPresets.delete(itemId);
              this.exportedDocumentDigests.delete(itemId);
              this.exportedFileHashes.delete(itemId);
              const markerPersisted = await writeFileAtomic(
                join(itemDir, EXPORTED_INVALIDATED_MARKER),
                `invalidated:${invTs}`,
              )
                .then(() => true)
                .catch(() => false);
              if (!markerPersisted) {
                const indexPersisted = await this.persistIndex().then(
                  () => true,
                  () => false,
                );
                if (!indexPersisted) {
                  stillUnknown = true;
                }
              }
            }
          } else if (diskState.status === "invalidated" && diskState.preservedName === null) {
            const invTs = Math.max(
              1,
              diskState.timestampMs || this.now(),
              this.invalidatedExports.get(itemId) ?? 0,
            );
            this.invalidatedExports.set(itemId, invTs);
            this.exportedVariants.delete(itemId);
            this.exportedVariantTimestamps.delete(itemId);
            this.exportedPresets.delete(itemId);
            this.exportedDocumentDigests.delete(itemId);
            this.exportedFileHashes.delete(itemId);
          }
          if (!stillUnknown) {
            this.unknownCommitItems.delete(itemId);
            shouldPersist = true;
          }
        }
        if (shouldPersist) {
          await this.persistIndex().catch(() => undefined);
        }
      }
    }

    return recovery;
  }

  async prepareExportTargetForOverwrite(
    itemId: string,
    targetPath: string,
    lockToken?: symbol,
  ): Promise<void> {
    if (!isSafeItemId(itemId)) return;
    await this.runWithItemLock(
      itemId,
      async () => {
        const existing = this.items.get(itemId);
        if (!existing || !isVideoAsset(existing)) return;
        const itemDir = this.getItemDir(itemId);
        const comparableItemDir = await resolveComparableFilePath(itemDir);
        const comparableTargetDir = await resolveComparableFilePath(dirname(targetPath));
        if (comparableTargetDir !== comparableItemDir) {
          return;
        }
        const recovery = await this.recoverItemBackupsLocked(itemId);
        if (
          recovery.dirUnreadable ||
          recovery.pendingMarkerBackup ||
          recovery.pendingFileBackups.size > 0
        ) {
          throw new Error("上一次导出回滚尚未完成，文件仍被占用，已中止本次写入");
        }
        const markerPath = join(itemDir, EXPORTED_INVALIDATED_MARKER);
        if ((await probeFilePresence(markerPath)) === "unreadable") {
          throw new Error("导出状态标记暂时不可读，已中止本次写入");
        }
      },
      lockToken,
    );
  }

  private runWithItemLock<T>(itemId: string, fn: () => Promise<T>, lockToken?: symbol): Promise<T> {
    if (lockToken !== undefined && this.activeLockTokens.get(itemId) === lockToken) {
      return fn();
    }
    const previous = this.itemLocks.get(itemId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.itemLocks.set(itemId, tail);

    return previous
      .then(() => fn())
      .finally(() => {
        release();
        if (this.itemLocks.get(itemId) === tail) {
          this.itemLocks.delete(itemId);
        }
      });
  }

  private async probeStagingRoot(): Promise<PathLstatKind> {
    return probeRealDirUnderParent(this.getStagingRootDir());
  }

  private canPersistIndexNow(): boolean {
    return !this.indexLoadFailed && !this.indexInitInFlight && this.activeInitPromise === null;
  }

  private async ensureIndexReadyForWrite(): Promise<void> {
    if (this.activeInitPromise) {
      await this.activeInitPromise;
    }
    if (this.indexLoadFailed) {
      await this.init();
    }
    if (this.indexLoadFailed || this.indexInitInFlight) {
      throw new Error("索引文件尚未成功加载，拒绝覆盖 index.json");
    }
  }

  private async rebuildItemsFromDisk(target: LoadedIndexState): Promise<{
    readonly recoveredAny: boolean;
    readonly incomplete: boolean;
  }> {
    const capturesDir = this.getCapturesDir();
    let entries: string[];
    try {
      entries = await readdir(capturesDir);
    } catch (error) {
      return {
        recoveredAny: false,
        incomplete: getErrnoCode(error) !== "ENOENT",
      };
    }

    let recoveredAny = false;
    let incomplete = false;
    for (const entry of entries) {
      if (!isSafeItemId(entry)) continue;
      const itemDir = this.getItemDir(entry);
      const rawVideoPath = join(itemDir, "raw.mp4");
      const renderedImagePath = join(itemDir, "rendered.png");

      const rawPresence = await probeFilePresence(rawVideoPath);
      if (rawPresence === "unreadable") {
        incomplete = true;
        continue;
      }

      if (rawPresence === "exists") {
        try {
          const stats = await stat(rawVideoPath);
          if (!stats.isFile()) continue;
          let doc: VideoProjectDocument | null = null;
          let rawVideoDocText: string | null = null;
          try {
            rawVideoDocText = await readFile(join(itemDir, "video.json"), "utf8");
          } catch (docReadError) {
            if (getErrnoCode(docReadError) !== "ENOENT") {
              incomplete = true;
              continue;
            }
          }
          if (rawVideoDocText !== null) {
            try {
              const parsed: unknown = JSON.parse(rawVideoDocText);
              if (isValidVideoProjectDocument(parsed)) {
                doc = migrateVideoDocumentToV2(parsed);
              }
            } catch {
              // Reconstruct summary from media file metadata when video.json is corrupt JSON.
            }
          }
          let exportedName: string | null = null;
          let exportedTimestampMs: number | undefined;
          const rawRecovery = await recoverOrCleanExportedBackups(itemDir, { indexKnown: false });
          let pendingBackups = rawRecovery.pendingFileBackups;
          let pendingMarkerBackup = rawRecovery.pendingMarkerBackup;
          let rebuiltInvTs: number | undefined;
          if (rawRecovery.unknownCommitMaxTs > 0) {
            const existingMarker = await readDiskMarkerTimestamp(itemDir);
            rebuiltInvTs =
              Math.max(this.now(), rawRecovery.unknownCommitMaxTs, existingMarker.timestampMs) + 1;
            target.invalidatedExports.set(entry, rebuiltInvTs);
            let markerPersisted = false;
            if (!rawRecovery.dirUnreadable && !rawRecovery.pendingMarkerBackup) {
              markerPersisted = await writeFileAtomic(
                join(itemDir, EXPORTED_INVALIDATED_MARKER),
                `invalidated:${rebuiltInvTs}`,
              )
                .then(() => true)
                .catch(() => false);
            }
            if (markerPersisted) {
              const cleaned = await cleanupUnknownEvidenceBackups(rawRecovery);
              pendingBackups = cleaned.pendingFileBackups;
              pendingMarkerBackup = cleaned.pendingMarkerBackup;
            } else {
              // Marker write failed (e.g. ENOSPC/EPERM): keep `.bak` evidence intact on disk
              // until durable invalidation succeeds via index or marker.
              const pending = markUnknownEvidencePending(rawRecovery);
              pendingBackups = pending.pendingFileBackups;
              pendingMarkerBackup = pending.pendingMarkerBackup || existingMarker.unreadable;
            }
          }
          const invalidation: ExportedInvalidationState =
            rawRecovery.dirUnreadable || pendingMarkerBackup
              ? rebuiltInvTs !== undefined
                ? {
                    status: "invalidated",
                    preservedName: null,
                    preservedMode: null,
                    timestampMs: rebuiltInvTs,
                  }
                : { status: "unreadable" }
              : rebuiltInvTs !== undefined
                ? {
                    status: "invalidated",
                    preservedName: null,
                    preservedMode: null,
                    timestampMs: rebuiltInvTs,
                  }
                : await readExportedInvalidationState(itemDir);
          if (
            rawRecovery.dirUnreadable ||
            pendingMarkerBackup ||
            pendingBackups.size > 0 ||
            invalidation.status === "unreadable"
          ) {
            // Preserve unknown-commit status across live reads and restarts until itemDir and its
            // backups/marker can be inspected cleanly with indexKnown === false.
            target.unknownCommitItems.add(entry);
          }
          if (invalidation.status === "none") {
            for (const candidate of ["exported.gif", "exported.mp4"]) {
              if ((await pathExists(join(itemDir, candidate))) || pendingBackups.has(candidate)) {
                exportedName = candidate;
                break;
              }
            }
          } else if (invalidation.status === "invalidated" && invalidation.preservedName) {
            const preservedPresence = pendingBackups.has(invalidation.preservedName.toLowerCase())
              ? "exists"
              : await probeFilePresence(join(itemDir, invalidation.preservedName));
            if (preservedPresence === "exists") {
              exportedName = invalidation.preservedName;
              if (invalidation.timestampMs > 0 && pendingBackups.size === 0) {
                exportedTimestampMs = invalidation.timestampMs;
              }
            } else if (preservedPresence === "unreadable") {
              target.unknownCommitItems.add(entry);
              exportedName = invalidation.preservedName;
            } else {
              target.invalidatedExports.set(
                entry,
                Math.max(
                  1,
                  invalidation.timestampMs || this.now(),
                  target.invalidatedExports.get(entry) ?? 0,
                ),
              );
            }
          } else if (invalidation.status === "invalidated" && invalidation.preservedName === null) {
            target.invalidatedExports.set(
              entry,
              Math.max(
                1,
                invalidation.timestampMs || this.now(),
                target.invalidatedExports.get(entry) ?? 0,
              ),
            );
          } else if (
            invalidation.status === "unreadable" &&
            ((await pathExists(join(itemDir, "exported.gif"))) ||
              pendingBackups.has("exported.gif"))
          ) {
            // Preserve GIF classification under transient marker read errors so raw.mp4 is never
            // silently substituted; live file resolution still fails closed (null) while locked.
            exportedName = "exported.gif";
          }
          const mediaKind: MediaKind = exportedName === "exported.gif" ? "gif" : "video";
          const starredProbe = await probeFilePresence(join(itemDir, PROTECTED_STARRED_MARKER));
          if (starredProbe === "unreadable") {
            incomplete = true;
          }
          const isProtectedStarred =
            stats.size > this.recordingMaxBytes || starredProbe !== "missing";
          const mtimeIso = stats.mtime.toISOString();
          const summary = applyItemUrls(
            {
              id: entry,
              createdAt: mtimeIso,
              updatedAt: mtimeIso,
              width: doc?.source.width ?? 1280,
              height: doc?.source.height ?? 720,
              scaleFactor: 1,
              byteSize: stats.size,
              savedPath: null,
              starred: isProtectedStarred,
              tags: [],
              imageUrl: "",
              rawImageUrl: "",
              hasAnnotations: false,
              burnedInRedactions: false,
              mediaKind,
              durationMs: doc?.source.durationMs ?? 0,
              fps: doc?.source.fps ?? 30,
              codec: doc?.source.codec ?? "h264",
              hasSystemAudio: doc?.source.hasSystemAudio === true,
              hasMicAudio: doc?.source.hasMicAudio === true,
              hasVideoEdits: doc ? hasVideoEdits(doc) : false,
              ...(doc?.source.appName ? { appName: doc.source.appName } : {}),
              ...(doc?.source.windowTitle ? { windowTitle: doc.source.windowTitle } : {}),
            },
            mtimeIso,
            exportedName,
          );
          if (exportedName) {
            target.exportedVariants.set(entry, exportedName);
            if (exportedTimestampMs !== undefined) {
              target.exportedVariantTimestamps.set(entry, exportedTimestampMs);
            }
          }
          target.items.set(entry, summary);
          recoveredAny = true;
        } catch (error) {
          if (getErrnoCode(error) !== "ENOENT") {
            incomplete = true;
          }
          continue;
        }
        continue;
      }

      const renderedPresence = await probeFilePresence(renderedImagePath);
      if (renderedPresence === "unreadable") {
        incomplete = true;
        continue;
      }

      if (renderedPresence === "exists") {
        try {
          const stats = await stat(renderedImagePath);
          if (!stats.isFile()) continue;
          let doc: SnapDocument | null = null;
          let rawSceneText: string | null = null;
          try {
            rawSceneText = await readFile(join(itemDir, "scene.json"), "utf8");
          } catch (sceneReadError) {
            if (getErrnoCode(sceneReadError) !== "ENOENT") {
              incomplete = true;
              continue;
            }
          }
          if (rawSceneText !== null) {
            try {
              const parsed: unknown = JSON.parse(rawSceneText);
              if (isValidSnapDocument(parsed)) {
                doc = parsed;
              }
            } catch {
              // Reconstruct summary from image file metadata when scene.json is corrupt JSON.
            }
          }
          const createdAt = doc?.createdAt ?? stats.mtime.toISOString();
          const updatedAt = stats.mtime.toISOString();
          const starredProbe = await probeFilePresence(join(itemDir, PROTECTED_STARRED_MARKER));
          if (starredProbe === "unreadable") {
            incomplete = true;
          }
          const isProtectedStarred = starredProbe !== "missing";
          const summary = applyItemUrls(
            {
              id: entry,
              createdAt,
              updatedAt,
              width: doc?.source.width ?? 1280,
              height: doc?.source.height ?? 720,
              scaleFactor: doc?.source.scaleFactor ?? 1,
              byteSize: stats.size,
              savedPath: null,
              starred: isProtectedStarred,
              tags: [],
              imageUrl: "",
              rawImageUrl: "",
              hasAnnotations: doc ? computeHasAnnotations(doc) : false,
              burnedInRedactions: Boolean(doc?.burnedInRedactions),
              mediaKind: "image",
              ...(doc?.source.appName ? { appName: doc.source.appName } : {}),
              ...(doc?.source.windowTitle ? { windowTitle: doc.source.windowTitle } : {}),
            },
            updatedAt,
          );
          target.items.set(entry, summary);
          recoveredAny = true;
        } catch (error) {
          if (getErrnoCode(error) !== "ENOENT") {
            incomplete = true;
          }
          continue;
        }
      }
    }

    return { recoveredAny, incomplete };
  }

  private commitLoadedIndexState(next: LoadedIndexState): boolean {
    let mergedInMemoryDiscarded = false;
    for (const id of this.discardedStagingIds) {
      if (!next.discardedStagingIds.has(id)) {
        next.discardedStagingIds.add(id);
        mergedInMemoryDiscarded = true;
      }
    }
    this.items.clear();
    for (const [k, v] of next.items) this.items.set(k, v);
    this.exportedVariants.clear();
    for (const [k, v] of next.exportedVariants) this.exportedVariants.set(k, v);
    this.exportedVariantTimestamps.clear();
    for (const [k, v] of next.exportedVariantTimestamps) this.exportedVariantTimestamps.set(k, v);
    this.exportedPresets.clear();
    for (const [k, v] of next.exportedPresets) this.exportedPresets.set(k, v);
    this.exportedDocumentDigests.clear();
    for (const [k, v] of next.exportedDocumentDigests) this.exportedDocumentDigests.set(k, v);
    this.exportedFileHashes.clear();
    for (const [k, v] of next.exportedFileHashes) this.exportedFileHashes.set(k, v);
    this.invalidatedExports.clear();
    for (const [k, v] of next.invalidatedExports) this.invalidatedExports.set(k, v);
    this.unknownCommitItems.clear();
    for (const id of next.unknownCommitItems) this.unknownCommitItems.add(id);
    this.discardedStagingIds.clear();
    for (const id of next.discardedStagingIds) this.discardedStagingIds.add(id);
    return mergedInMemoryDiscarded;
  }

  async init(): Promise<void> {
    if (this.activeInitPromise) {
      return this.activeInitPromise;
    }
    const promise = this.performInit().finally(() => {
      if (this.activeInitPromise === promise) {
        this.activeInitPromise = null;
      }
    });
    this.activeInitPromise = promise;
    return promise;
  }

  private async performInit(): Promise<void> {
    this.indexInitInFlight = true;
    let committed = false;
    try {
      await mkdir(this.getCapturesDir(), { recursive: true });
      await mkdir(this.getStagingRootDir(), { recursive: true });

      const nextState = createEmptyLoadedIndexState();
      const indexPath = this.getIndexPath();
      let dirty = false;
      const pendingDeferredCleanups: Array<{
        readonly itemId: string;
        readonly recovery: BackupRecoveryOutcome;
      }> = [];

      let rawText: string | null = null;
      let indexUnreadable = false;
      try {
        rawText = await readFile(indexPath, "utf8");
      } catch (error) {
        if (getErrnoCode(error) !== "ENOENT") {
          indexUnreadable = true;
        }
      }

      let rebuildIncomplete = false;
      if (rawText !== null) {
        try {
          const parsed: unknown = JSON.parse(rawText);
          const {
            items,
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
            invalidStructure,
          } = parseIndexEntries(parsed);
          if (invalidStructure) {
            throw new Error("index.json 顶层结构损坏");
          }
          for (const discardedId of discardedStagingIds) {
            nextState.discardedStagingIds.add(discardedId);
          }
          if (needsMigration || hadInvalidEntries) {
            dirty = true;
          }

          const existenceChecks = await Promise.all(
            items.map(async (item) => {
              const itemDir = this.getItemDir(item.id);
              const mediaKind = normalizeMediaKind(item.mediaKind);
              const requiredFile = isVideoAsset(mediaKind) ? "raw.mp4" : "rendered.png";
              const exists =
                (await probeFilePresence(itemDir)) !== "missing" &&
                (await probeFilePresence(join(itemDir, requiredFile))) !== "missing";
              const videoAsset = isVideoAsset(mediaKind);
              const wasUnknownCommit = videoAsset && unknownCommitItems.has(item.id);
              const indexInvalidatedAt = videoAsset ? invalidatedExports.get(item.id) : undefined;
              const rawExportedName = videoAsset ? exportedVariants.get(item.id) : undefined;
              let rawExportedTs = videoAsset ? exportedVariantTimestamps.get(item.id) : undefined;
              let indexExported: IndexExportedState | undefined =
                rawExportedName && rawExportedTs !== undefined
                  ? { fileName: rawExportedName, timestampMs: rawExportedTs }
                  : undefined;
              const recovery =
                exists && videoAsset
                  ? await recoverOrCleanExportedBackups(itemDir, {
                      indexKnown: !wasUnknownCommit,
                      indexInvalidatedAt,
                      indexCommittedTs: rawExportedTs,
                      indexExported,
                    })
                  : {
                      pendingFileBackups: new Set<string>(),
                      pendingMarkerBackup: false,
                      dirUnreadable: false,
                      unknownCommitMaxTs: 0,
                      unknownEvidenceFileBackups: [],
                      unknownEvidenceMarkerBackups: [],
                    };
              let pendingBackups = recovery.pendingFileBackups;
              let pendingMarkerBackup = recovery.pendingMarkerBackup;
              let convertedInvalidatedAt: number | undefined;
              let keepUnknownCommit = false;
              let clearedUnknownCommit = false;
              let deferredEvidenceCleanup: BackupRecoveryOutcome | undefined;
              if (wasUnknownCommit && exists && recovery.unknownCommitMaxTs > 0) {
                const existingMarker = await readDiskMarkerTimestamp(itemDir);
                convertedInvalidatedAt =
                  Math.max(
                    this.now(),
                    recovery.unknownCommitMaxTs,
                    indexInvalidatedAt ?? 0,
                    rawExportedTs ?? 0,
                    existingMarker.timestampMs,
                  ) + 1;
                let markerPersisted = false;
                if (!recovery.dirUnreadable && !recovery.pendingMarkerBackup) {
                  markerPersisted = await writeFileAtomic(
                    join(itemDir, EXPORTED_INVALIDATED_MARKER),
                    `invalidated:${convertedInvalidatedAt}`,
                  )
                    .then(() => true)
                    .catch(() => false);
                }
                if (markerPersisted) {
                  const cleaned = await cleanupUnknownEvidenceBackups(recovery);
                  pendingBackups = cleaned.pendingFileBackups;
                  pendingMarkerBackup = cleaned.pendingMarkerBackup;
                  if (recovery.dirUnreadable || pendingMarkerBackup || pendingBackups.size > 0) {
                    keepUnknownCommit = true;
                  } else {
                    clearedUnknownCommit = true;
                  }
                } else {
                  // Keep unknown-commit evidence intact on disk until `persistIndex()` durably
                  // records `invalidatedExports` (only when existing marker timestamp is known).
                  if (!existingMarker.unreadable) {
                    deferredEvidenceCleanup = recovery;
                  }
                  const pending = markUnknownEvidencePending(recovery);
                  pendingBackups = pending.pendingFileBackups;
                  pendingMarkerBackup = pending.pendingMarkerBackup || existingMarker.unreadable;
                  keepUnknownCommit = true;
                }
              }
              const rawDiskInvalidation: ExportedInvalidationState =
                convertedInvalidatedAt !== undefined
                  ? {
                      status: "invalidated",
                      preservedName: null,
                      preservedMode: null,
                      timestampMs: convertedInvalidatedAt,
                    }
                  : recovery.dirUnreadable || pendingMarkerBackup
                    ? { status: "unreadable" }
                    : exists && videoAsset
                      ? await readExportedInvalidationState(itemDir)
                      : { status: "none" };
              if (wasUnknownCommit && exists && recovery.unknownCommitMaxTs === 0) {
                if (
                  recovery.dirUnreadable ||
                  pendingMarkerBackup ||
                  pendingBackups.size > 0 ||
                  rawDiskInvalidation.status === "unreadable"
                ) {
                  keepUnknownCommit = true;
                } else {
                  if (
                    rawDiskInvalidation.status === "invalidated" &&
                    rawDiskInvalidation.preservedName &&
                    rawDiskInvalidation.timestampMs > 0
                  ) {
                    rawExportedTs = Math.max(rawExportedTs ?? 0, rawDiskInvalidation.timestampMs);
                    indexExported = {
                      fileName: rawDiskInvalidation.preservedName,
                      timestampMs: rawExportedTs,
                    };
                  } else if (
                    rawDiskInvalidation.status === "invalidated" &&
                    rawDiskInvalidation.preservedName === null
                  ) {
                    convertedInvalidatedAt = Math.max(
                      1,
                      rawDiskInvalidation.timestampMs || this.now(),
                      indexInvalidatedAt ?? 0,
                    );
                  }
                  clearedUnknownCommit = true;
                }
              }
              const diskInvalidation = rawDiskInvalidation;
              const invalidation = videoAsset
                ? resolveEffectiveInvalidation(
                    diskInvalidation,
                    convertedInvalidatedAt ?? indexInvalidatedAt,
                    indexExported,
                  )
                : { status: "none" as const };
              let resolvedExportedName: string | undefined;
              if (invalidation.status === "none") {
                resolvedExportedName = rawExportedName;
              } else if (invalidation.status === "invalidated") {
                resolvedExportedName = invalidation.preservedName ?? undefined;
              } else {
                // Transient EBUSY/EMFILE: preserve existing exported mapping in memory so subsequent
                // writes (e.g. toggleStar) never rewrite mediaUrl to /video or drop exportedVariants.
                resolvedExportedName = rawExportedName;
                if (
                  exists &&
                  mediaKind === "gif" &&
                  !resolvedExportedName &&
                  ((await probeFilePresence(join(itemDir, "exported.gif"))) !== "missing" ||
                    pendingBackups.has("exported.gif"))
                ) {
                  resolvedExportedName = "exported.gif";
                }
              }
              let exportedFileTransientUnreadable = false;
              if (
                exists &&
                invalidation.status !== "unreadable" &&
                resolvedExportedName &&
                !pendingBackups.has(resolvedExportedName.toLowerCase())
              ) {
                const presence = await probeFilePresence(join(itemDir, resolvedExportedName));
                if (presence === "unreadable") {
                  // Distinguish transient EBUSY/EMFILE from ENOENT so we never drop a winning
                  // index arbitration entry (e.g. exported.gif beating stale preserve:exported.mp4).
                  exportedFileTransientUnreadable = true;
                } else if (presence === "missing") {
                  if (
                    invalidation.status === "invalidated" &&
                    diskInvalidation.status === "invalidated" &&
                    diskInvalidation.preservedName !== null &&
                    indexExported !== undefined &&
                    indexExported.timestampMs > diskInvalidation.timestampMs
                  ) {
                    // The newer winning variant is genuinely missing while an older stuck preserve
                    // marker remains on disk: convert to a strictly newer full invalidation so the
                    // old marker can never resurrect stale unredacted output on a later restart.
                    convertedInvalidatedAt =
                      Math.max(indexExported.timestampMs, diskInvalidation.timestampMs) + 1;
                  }
                  resolvedExportedName = undefined;
                }
              }
              if (
                exists &&
                invalidation.status === "none" &&
                mediaKind === "gif" &&
                !resolvedExportedName &&
                ((await pathExists(join(itemDir, "exported.gif"))) ||
                  pendingBackups.has("exported.gif"))
              ) {
                resolvedExportedName = "exported.gif";
              }
              const preservedTargetActive =
                exists &&
                invalidation.status === "invalidated" &&
                Boolean(invalidation.preservedName) &&
                resolvedExportedName === invalidation.preservedName;
              const demoteMissingGif =
                exists &&
                invalidation.status !== "unreadable" &&
                !exportedFileTransientUnreadable &&
                !preservedTargetActive &&
                mediaKind === "gif" &&
                !(
                  resolvedExportedName &&
                  resolvedExportedName.toLowerCase().endsWith(".gif") &&
                  (pendingBackups.has(resolvedExportedName.toLowerCase()) ||
                    (await probeFilePresence(join(itemDir, resolvedExportedName))) !== "missing")
                );
              return {
                item,
                itemDir,
                exists,
                indexInvalidatedAt: convertedInvalidatedAt ?? indexInvalidatedAt,
                convertedInvalidatedAt,
                keepUnknownCommit,
                clearedUnknownCommit,
                deferredEvidenceCleanup,
                exportedFileTransientUnreadable:
                  exportedFileTransientUnreadable || pendingBackups.size > 0,
                rawExportedTs,
                rawExportedPreset: exportedPresets.get(item.id),
                rawDocDigest: exportedDocumentDigests.get(item.id),
                rawFileHash: exportedFileHashes.get(item.id),
                invalidation,
                preservedTargetActive,
                resolvedExportedName,
                demoteMissingGif,
              };
            }),
          );

          const deferredUnknownCleanups: Array<{
            readonly itemId: string;
            readonly recovery: BackupRecoveryOutcome;
          }> = [];
          for (const {
            item,
            itemDir,
            exists,
            indexInvalidatedAt,
            convertedInvalidatedAt,
            keepUnknownCommit,
            clearedUnknownCommit,
            deferredEvidenceCleanup,
            exportedFileTransientUnreadable,
            rawExportedTs,
            rawExportedPreset,
            rawDocDigest,
            rawFileHash,
            invalidation,
            preservedTargetActive,
            resolvedExportedName,
            demoteMissingGif,
          } of existenceChecks) {
            if (exists) {
              if (keepUnknownCommit) {
                nextState.unknownCommitItems.add(item.id);
              } else if (clearedUnknownCommit) {
                dirty = true;
              }
              if (deferredEvidenceCleanup) {
                deferredUnknownCleanups.push({
                  itemId: item.id,
                  recovery: deferredEvidenceCleanup,
                });
              }
              if (resolvedExportedName) {
                nextState.exportedVariants.set(item.id, resolvedExportedName);
                if (rawExportedPreset) {
                  nextState.exportedPresets.set(item.id, rawExportedPreset);
                }
                if (rawDocDigest) {
                  nextState.exportedDocumentDigests.set(item.id, rawDocDigest);
                }
                if (rawFileHash) {
                  nextState.exportedFileHashes.set(item.id, rawFileHash);
                }
              }
              if (
                !exportedFileTransientUnreadable &&
                preservedTargetActive &&
                invalidation.status === "invalidated" &&
                invalidation.preservedMode === "preserve" &&
                invalidation.timestampMs > 0
              ) {
                nextState.exportedVariantTimestamps.set(
                  item.id,
                  Math.max(rawExportedTs ?? 0, invalidation.timestampMs),
                );
              } else if (rawExportedTs !== undefined) {
                nextState.exportedVariantTimestamps.set(item.id, rawExportedTs);
              }
              let baseItem = item;
              let forceReapplyUrls = false;
              if (convertedInvalidatedAt !== undefined) {
                nextState.invalidatedExports.set(item.id, convertedInvalidatedAt);
                nextState.exportedVariants.delete(item.id);
                nextState.exportedVariantTimestamps.delete(item.id);
                nextState.exportedPresets.delete(item.id);
                nextState.exportedDocumentDigests.delete(item.id);
                nextState.exportedFileHashes.delete(item.id);
                dirty = true;
                const nextMediaKind =
                  normalizeMediaKind(baseItem.mediaKind) === "gif"
                    ? ("video" as const)
                    : baseItem.mediaKind;
                if (
                  baseItem.savedPath !== null ||
                  baseItem.mediaKind !== nextMediaKind ||
                  exportedVariants.has(item.id)
                ) {
                  baseItem = {
                    ...baseItem,
                    mediaKind: nextMediaKind,
                    savedPath: null,
                  };
                  forceReapplyUrls = true;
                }
              } else if (invalidation.status === "unreadable" || exportedFileTransientUnreadable) {
                // Transient EBUSY/EMFILE reading .exported-invalidated, unrestored marker backup,
                // or the winning exported file: fail closed at resolution time without permanently
                // rewriting index.json or demoting mediaKind.
                if (indexInvalidatedAt !== undefined) {
                  nextState.invalidatedExports.set(item.id, indexInvalidatedAt);
                }
              } else if (preservedTargetActive && resolvedExportedName) {
                const preservedMediaKind = resolvedExportedName.toLowerCase().endsWith(".gif")
                  ? ("gif" as const)
                  : ("video" as const);
                const preservedSavedPath = join(itemDir, resolvedExportedName);
                const needsSavedPathOverwrite =
                  invalidation.status === "invalidated" &&
                  invalidation.preservedMode === "preserve";
                const indexOutOfSync =
                  baseItem.mediaKind !== preservedMediaKind ||
                  exportedVariants.get(item.id) !== resolvedExportedName ||
                  indexInvalidatedAt !== undefined ||
                  (needsSavedPathOverwrite && baseItem.savedPath !== preservedSavedPath);
                if (indexOutOfSync) {
                  baseItem = {
                    ...baseItem,
                    mediaKind: preservedMediaKind,
                    ...(needsSavedPathOverwrite ? { savedPath: preservedSavedPath } : {}),
                  };
                  forceReapplyUrls = true;
                }
              } else if (invalidation.status === "invalidated") {
                if (indexInvalidatedAt !== undefined) {
                  nextState.invalidatedExports.set(item.id, indexInvalidatedAt);
                }
                if (convertedInvalidatedAt !== undefined) {
                  dirty = true;
                }
                // Stale index.json survived ENOSPC while .exported-invalidated was persisted, or a
                // newer index invalidation superseded a stuck preserve:* marker: clear any stale
                // savedPath and demote gif -> video so old exports are never exposed.
                const nextMediaKind =
                  normalizeMediaKind(baseItem.mediaKind) === "gif"
                    ? ("video" as const)
                    : baseItem.mediaKind;
                if (
                  baseItem.savedPath !== null ||
                  baseItem.mediaKind !== nextMediaKind ||
                  exportedVariants.has(item.id)
                ) {
                  baseItem = {
                    ...baseItem,
                    mediaKind: nextMediaKind,
                    savedPath: null,
                  };
                  forceReapplyUrls = true;
                }
              } else if (demoteMissingGif) {
                baseItem = { ...baseItem, mediaKind: "video" as const };
                forceReapplyUrls = true;
              }
              let finalItem =
                forceReapplyUrls || (resolvedExportedName && !exportedVariants.has(item.id))
                  ? applyItemUrls(baseItem, item.updatedAt, resolvedExportedName)
                  : baseItem;
              if (!isVideoAsset(finalItem)) {
                const healed = await this.healImageLogicalDimensions(finalItem);
                if (healed !== finalItem) {
                  finalItem = healed;
                }
              }
              if (
                finalItem !== item &&
                invalidation.status !== "unreadable" &&
                !exportedFileTransientUnreadable
              ) {
                dirty = true;
              }
              if (finalItem.starred) {
                const starMarker = join(this.getItemDir(item.id), PROTECTED_STARRED_MARKER);
                if (!(await pathExists(starMarker))) {
                  await writeFile(starMarker, "", "utf8").catch(() => undefined);
                }
              }
              nextState.items.set(item.id, finalItem);
            } else {
              dirty = true;
            }
          }
          if (deferredUnknownCleanups.length > 0) {
            // Defer cleanup of unknown-commit evidence until after `persistIndex()` below succeeds.
            pendingDeferredCleanups.push(...deferredUnknownCleanups);
          }
        } catch {
          clearLoadedIndexState(nextState);
          const backupPath = join(this.getBaseDir(), `index.json.corrupt.${this.now()}`);
          await rename(indexPath, backupPath).catch(() => undefined);
          const rebuild = await this.rebuildItemsFromDisk(nextState);
          rebuildIncomplete = rebuild.incomplete;
          if (!rebuildIncomplete) {
            dirty = true;
          }
        }
      } else if (!indexUnreadable) {
        // Missing index.json (ENOENT — e.g. previous corrupt-index rebuild renamed index.json to
        // .corrupt.* and then failed persistIndex() with ENOSPC/EACCES): recover existing capture
        // directories and finalize any pending unknown-commit invalidation cleanly on restart.
        const rebuild = await this.rebuildItemsFromDisk(nextState);
        rebuildIncomplete = rebuild.incomplete;
        if (rebuild.recoveredAny && !rebuildIncomplete) {
          dirty = true;
        }
      }

      if (indexUnreadable || rebuildIncomplete) {
        // Never run destructive retention pruning, overwrite index.json, or drop in-memory
        // `discardedStagingIds` when index.json was transiently unreadable or disk rebuild was partial.
        this.indexLoadFailed = true;
        return;
      }

      if (this.commitLoadedIndexState(nextState)) {
        dirty = true;
      }
      this.indexLoadFailed = false;
      this.indexInitInFlight = false;
      committed = true;

      const stagingCleaned = await this.cleanupDiscardedStagingDirs();
      const evicted = await this.runIndexTransaction(() => this.evictRetentionFromMemory(), {
        skipPersist: (evictedItems) => !dirty && !stagingCleaned && evictedItems.length === 0,
        rollback: (evictedItems) => {
          this.restoreEvictedItemsToMemory(evictedItems);
        },
      });
      if (evicted.length > 0) {
        await this.deleteEvictedItemDirs(new Set(evicted.map((entry) => entry.id)));
      }
      if (pendingDeferredCleanups.length > 0) {
        let postCleanupDirty = false;
        for (const { itemId, recovery } of pendingDeferredCleanups) {
          const cleaned = await cleanupUnknownEvidenceBackups(recovery);
          if (
            !recovery.dirUnreadable &&
            !cleaned.pendingMarkerBackup &&
            cleaned.pendingFileBackups.size === 0
          ) {
            this.unknownCommitItems.delete(itemId);
            postCleanupDirty = true;
          }
        }
        if (postCleanupDirty) {
          await this.persistIndex().catch(() => undefined);
        }
      }
    } catch (error) {
      if (!committed) {
        this.indexLoadFailed = true;
      }
      throw error;
    } finally {
      this.indexInitInFlight = false;
    }
  }

  async createItem(input: CreateCaptureItemInput): Promise<CaptureItemSummary> {
    await this.ensureIndexReadyForWrite();
    const id = randomUUID();
    const nowIso = new Date(this.now()).toISOString();
    const itemDir = this.getItemDir(id);
    await mkdir(itemDir, { recursive: true });

    const safeWidth = Math.max(1, Math.round(input.width));
    const safeHeight = Math.max(1, Math.round(input.height));
    const safeScale = input.scaleFactor > 0 ? input.scaleFactor : 1;

    const source: SnapDocumentSource = {
      width: safeWidth,
      height: safeHeight,
      scaleFactor: safeScale,
      colorSpace: "srgb",
      ...(input.appName ? { appName: input.appName } : {}),
      ...(input.windowTitle ? { windowTitle: input.windowTitle } : {}),
    };
    const initialDoc = createSnapDocument(id, source, nowIso);

    await Promise.all([
      writeFileAtomic(join(itemDir, "raw.png"), input.pngBuffer),
      writeFileAtomic(join(itemDir, "rendered.png"), input.pngBuffer),
      writeFileAtomic(join(itemDir, "scene.json"), JSON.stringify(initialDoc, null, 2)),
    ]);

    const summary: CaptureItemSummary = {
      id,
      createdAt: nowIso,
      updatedAt: nowIso,
      width: safeWidth,
      height: safeHeight,
      scaleFactor: safeScale,
      byteSize: input.pngBuffer.byteLength,
      imageUrl: buildImageUrl(id, nowIso),
      rawImageUrl: buildRawImageUrl(id, nowIso),
      savedPath: input.savedPath,
      starred: false,
      hasAnnotations: false,
      burnedInRedactions: false,
      ...(input.appName ? { appName: input.appName } : {}),
      ...(input.windowTitle ? { windowTitle: input.windowTitle } : {}),
      ...(input.ocrText !== undefined ? { ocrText: input.ocrText } : {}),
      tags: [],
      mediaKind: "image",
    };

    let evicted: readonly EvictedItemSnapshot[] = [];
    try {
      evicted = await this.runIndexTransaction(
        () => {
          this.items.set(id, summary);
          return this.evictRetentionFromMemory(new Set([id]));
        },
        {
          rollback: (evictedItems) => {
            this.items.delete(id);
            this.restoreEvictedItemsToMemory(evictedItems);
          },
        },
      );
    } catch (persistError) {
      await rm(itemDir, { recursive: true, force: true }).catch(() => undefined);
      throw persistError;
    }
    if (evicted.length > 0) {
      await this.deleteEvictedItemDirs(new Set(evicted.map((entry) => entry.id)));
    }
    return summary;
  }

  async createVideoItem(input: CreateVideoItemInput): Promise<CaptureItemSummary> {
    // Verify/reload index.json BEFORE moving raw media out of `.staging/` so transient init errors
    // either self-heal cleanly or fail before moving/orphaning the recorded file.
    await this.ensureIndexReadyForWrite();
    const id = input.id && isSafeItemId(input.id) ? input.id : randomUUID();
    const nowIso = new Date(this.now()).toISOString();
    const itemDir = this.getItemDir(id);
    await mkdir(itemDir, { recursive: true });

    const moveSource = input.moveSource ?? true;
    const movedFiles: Array<{ readonly from: string; readonly to: string }> = [];
    const rollbackMovedSource = async (): Promise<readonly string[]> => {
      this.items.delete(id);
      this.exportedVariants.delete(id);
      this.exportedVariantTimestamps.delete(id);
      this.exportedPresets.delete(id);
      this.exportedDocumentDigests.delete(id);
      this.exportedFileHashes.delete(id);
      const unrecoveredPaths: string[] = [];
      if (moveSource) {
        for (const entry of movedFiles.toReversed()) {
          const restored = await moveOrCopyFile(entry.to, entry.from, true)
            .then(() => true)
            .catch(() => false);
          if (!restored) {
            unrecoveredPaths.push(entry.to);
          }
        }
      }
      if (unrecoveredPaths.length === 0) {
        await rm(itemDir, { recursive: true, force: true }).catch(() => undefined);
      } else {
        // Keep un-restored moved files intact inside `itemDir` so no sole copy is destroyed.
        for (const generatedFile of ["video.json", PROTECTED_STARRED_MARKER]) {
          await rm(join(itemDir, generatedFile), { force: true }).catch(() => undefined);
        }
      }
      return unrecoveredPaths;
    };

    try {
      const rawVideoPath = join(itemDir, "raw.mp4");
      const posterPath = join(itemDir, "poster.jpg");
      await moveOrCopyFile(input.sourceVideoPath, rawVideoPath, moveSource);
      if (moveSource) {
        movedFiles.push({ from: input.sourceVideoPath, to: rawVideoPath });
      }

      if (input.sourcePosterPath && (await pathExists(input.sourcePosterPath))) {
        await moveOrCopyFile(input.sourcePosterPath, posterPath, moveSource);
        if (moveSource) {
          movedFiles.push({ from: input.sourcePosterPath, to: posterPath });
        }
      }

      let hasTelemetryFile = false;
      if (input.sourceTelemetryPath && (await pathExists(input.sourceTelemetryPath))) {
        const telemetryTarget = join(itemDir, "telemetry.jsonl");
        await moveOrCopyFile(input.sourceTelemetryPath, telemetryTarget, moveSource);
        if (moveSource) {
          movedFiles.push({ from: input.sourceTelemetryPath, to: telemetryTarget });
        }
        hasTelemetryFile = true;
      }

      let exportedByteSize = 0;
      let pendingExportedFileName: string | undefined;
      let pendingExportedTimestampMs: number | undefined;
      let pendingExportedFileHash: string | undefined;
      if (input.sourceExportedPath && (await pathExists(input.sourceExportedPath))) {
        const ext = normalizeExportExtension(input.sourceExportedPath);
        const exportedFileName = `exported${ext}`;
        const exportedTargetPath = join(itemDir, exportedFileName);
        await moveOrCopyFile(input.sourceExportedPath, exportedTargetPath, moveSource);
        if (moveSource) {
          movedFiles.push({ from: input.sourceExportedPath, to: exportedTargetPath });
        }
        pendingExportedFileName = exportedFileName;
        pendingExportedTimestampMs = Math.max(1, Math.floor(Date.parse(nowIso) || this.now()));
        const exportedFileHash = await computeFileSha256(exportedTargetPath);
        if (exportedFileHash) {
          pendingExportedFileHash = exportedFileHash;
        }
        const exportedStats = await stat(exportedTargetPath).catch(() => null);
        if (exportedStats?.isFile()) {
          exportedByteSize = exportedStats.size;
        }
      }

      const videoStats = await stat(rawVideoPath).catch(() => null);
      const rawByteSize =
        videoStats?.isFile() && videoStats.size >= 0
          ? videoStats.size
          : Math.max(0, input.byteSize ?? 0);

      const mediaKind: "video" | "gif" = input.mediaKind ?? "video";
      const reportedByteSize =
        mediaKind === "gif" && exportedByteSize > 0 ? exportedByteSize : rawByteSize;

      const safeWidth = Math.max(1, Math.round(input.width));
      const safeHeight = Math.max(1, Math.round(input.height));
      const safeScale =
        input.scaleFactor !== undefined && input.scaleFactor > 0 ? input.scaleFactor : 1;
      const safeDurationMs = Math.max(0, Math.round(input.durationMs));
      const safeFps = input.fps > 0 ? Math.round(input.fps) : 30;
      const safeCodec = input.codec.trim() || "h264";

      const docSource: VideoProjectSource = {
        durationMs: safeDurationMs,
        width: safeWidth,
        height: safeHeight,
        fps: safeFps,
        codec: safeCodec,
        hasSystemAudio: input.hasSystemAudio,
        hasMicAudio: input.hasMicAudio,
        byteSize: reportedByteSize,
        ...(input.appName ? { appName: input.appName } : {}),
        ...(input.windowTitle ? { windowTitle: input.windowTitle } : {}),
      };
      const initialDoc = input.initialDocument
        ? migrateVideoDocumentToV2({
            ...input.initialDocument,
            source: {
              ...docSource,
              ...input.initialDocument.source,
              durationMs: safeDurationMs,
              byteSize: reportedByteSize,
            },
            ...(hasTelemetryFile && !input.initialDocument.telemetryRef
              ? { telemetryRef: "telemetry.jsonl" }
              : {}),
          })
        : createVideoProjectDocument(docSource, {
            exportPreset:
              input.exportPreset ?? (mediaKind === "gif" ? "gif-compact" : "mp4-original"),
            ...(hasTelemetryFile ? { telemetryRef: "telemetry.jsonl" } : {}),
          });

      await writeFileAtomic(join(itemDir, "video.json"), JSON.stringify(initialDoc, null, 2));
      const pendingExportedPreset = pendingExportedFileName ? initialDoc.exportPreset : undefined;
      const pendingExportedDigest = pendingExportedFileName
        ? computeVideoDocumentDigest(initialDoc)
        : undefined;

      const isStarred = Boolean(
        input.starred || (input.autoStarIfOverQuota && reportedByteSize > this.recordingMaxBytes),
      );
      if (isStarred) {
        await writeFile(join(itemDir, PROTECTED_STARRED_MARKER), "", "utf8").catch(() => undefined);
      }

      const posterUrl = buildPosterUrl(id, nowIso);
      const mediaUrl = resolveVideoMediaUrl(id, nowIso, mediaKind, pendingExportedFileName);
      const summary: CaptureItemSummary = {
        id,
        createdAt: nowIso,
        updatedAt: nowIso,
        width: safeWidth,
        height: safeHeight,
        scaleFactor: safeScale,
        byteSize: reportedByteSize,
        imageUrl: posterUrl,
        rawImageUrl: posterUrl,
        savedPath: input.savedPath ?? null,
        starred: isStarred,
        hasAnnotations: false,
        burnedInRedactions: false,
        ...(input.appName ? { appName: input.appName } : {}),
        ...(input.windowTitle ? { windowTitle: input.windowTitle } : {}),
        tags: [],
        mediaKind,
        mediaUrl,
        posterUrl,
        durationMs: safeDurationMs,
        fps: safeFps,
        codec: safeCodec,
        hasSystemAudio: input.hasSystemAudio,
        hasMicAudio: input.hasMicAudio,
        hasVideoEdits: hasVideoEdits(initialDoc),
        ...(input.recordingTarget ? { recordingTarget: input.recordingTarget } : {}),
      };

      const evicted = await this.runIndexTransaction(
        () => {
          this.items.set(id, summary);
          if (pendingExportedFileName) {
            this.exportedVariants.set(id, pendingExportedFileName);
            if (pendingExportedTimestampMs !== undefined) {
              this.exportedVariantTimestamps.set(id, pendingExportedTimestampMs);
            }
            if (pendingExportedPreset !== undefined) {
              this.exportedPresets.set(id, pendingExportedPreset);
            }
            if (pendingExportedDigest !== undefined) {
              this.exportedDocumentDigests.set(id, pendingExportedDigest);
            }
            if (pendingExportedFileHash !== undefined) {
              this.exportedFileHashes.set(id, pendingExportedFileHash);
            }
          }
          return this.evictRetentionFromMemory(new Set([id]));
        },
        {
          rollback: (evictedItems) => {
            this.items.delete(id);
            this.exportedVariants.delete(id);
            this.exportedVariantTimestamps.delete(id);
            this.exportedPresets.delete(id);
            this.exportedDocumentDigests.delete(id);
            this.exportedFileHashes.delete(id);
            this.restoreEvictedItemsToMemory(evictedItems);
          },
        },
      );
      if (evicted.length > 0) {
        await this.deleteEvictedItemDirs(new Set(evicted.map((entry) => entry.id)));
      }
      return summary;
    } catch (error) {
      const unrecoveredPaths = await rollbackMovedSource();
      if (unrecoveredPaths.length > 0) {
        const baseMsg = error instanceof Error ? error.message : String(error);
        const enriched = new Error(
          `${baseMsg}（部分素材未能回迁至暂存区，已保留在：${unrecoveredPaths.join("、")}）`,
        );
        if (error && typeof error === "object" && "code" in error) {
          (enriched as { code?: unknown }).code = (error as { code?: unknown }).code;
        }
        throw enriched;
      }
      throw error;
    }
  }

  listItems(query?: string): readonly CaptureItemSummary[] {
    const sorted = Array.from(this.items.values()).toSorted(compareItemsNewestFirst);
    const trimmed = query?.trim();
    if (!trimmed) {
      return sorted;
    }
    const needle = trimmed.toLowerCase();
    return sorted.filter((item) => matchesSearchQuery(item, needle));
  }

  getItem(itemId: string): CaptureItemSummary | null {
    return this.items.get(itemId) ?? null;
  }

  private async healImageLogicalDimensions(item: CaptureItemSummary): Promise<CaptureItemSummary> {
    if (isVideoAsset(item) || !(item.scaleFactor > 1.01)) {
      return item;
    }
    const itemDir = this.getItemDir(item.id);
    const rawDim = await readPngDimensions(join(itemDir, "raw.png"));
    if (!rawDim) {
      return item;
    }

    const expectedLogicalW = Math.max(1, Math.round(rawDim.width / item.scaleFactor));
    const expectedLogicalH = Math.max(1, Math.round(rawDim.height / item.scaleFactor));
    const scenePath = join(itemDir, "scene.json");
    let itemNeedsFix = needsPhysicalToLogicalScaleFix(
      item.width,
      item.height,
      item.scaleFactor,
      rawDim,
    );

    try {
      const rawScene = await readFile(scenePath, "utf8");
      const parsed: unknown = JSON.parse(rawScene);
      if (
        isValidSnapDocument(parsed) &&
        needsPhysicalToLogicalScaleFix(
          parsed.source.width,
          parsed.source.height,
          parsed.source.scaleFactor,
          rawDim,
        )
      ) {
        const docLogicalW = Math.max(1, Math.round(rawDim.width / parsed.source.scaleFactor));
        const docLogicalH = Math.max(1, Math.round(rawDim.height / parsed.source.scaleFactor));
        const healedDoc = scaleSnapDocumentToLogical(parsed, docLogicalW, docLogicalH);
        await writeFileAtomic(scenePath, JSON.stringify(healedDoc, null, 2));
        itemNeedsFix = true;
      }
    } catch {
      // No valid scene.json to heal; index summary check still applies
    }

    if (!itemNeedsFix) {
      return item;
    }
    if (item.width === expectedLogicalW && item.height === expectedLogicalH) {
      return item;
    }
    return {
      ...item,
      width: expectedLogicalW,
      height: expectedLogicalH,
    };
  }

  async getDocument(
    itemId: string,
  ): Promise<{ item: CaptureItemSummary; document: SnapDocument } | null> {
    if (!isSafeItemId(itemId)) return null;
    const initialItem = this.items.get(itemId);
    if (!initialItem || isVideoAsset(initialItem)) return null;

    const itemDir = this.getItemDir(itemId);
    const hasRendered = await pathExists(join(itemDir, "rendered.png"));
    const hasRaw = await pathExists(join(itemDir, "raw.png"));
    if (!hasRendered && !hasRaw) {
      return null;
    }

    let item = initialItem;
    const healed = await this.healImageLogicalDimensions(item);
    if (healed !== item) {
      item = healed;
      await this.runIndexTransaction(
        () => {
          this.items.set(itemId, item);
        },
        {
          rollback: () => {
            this.items.set(itemId, initialItem);
          },
        },
      );
    }

    const scenePath = join(itemDir, "scene.json");
    try {
      const rawScene = await readFile(scenePath, "utf8");
      const parsed: unknown = JSON.parse(rawScene);
      if (isValidSnapDocument(parsed)) {
        const document: SnapDocument =
          item.burnedInRedactions && !parsed.burnedInRedactions
            ? { ...parsed, id: itemId, burnedInRedactions: true }
            : { ...parsed, id: itemId };
        return { item, document };
      }
    } catch {
      // Fall back to reconstructed scene document if scene.json is missing or corrupt
    }

    return { item, document: buildFallbackDocument(item) };
  }

  private async commitItemFilesWithIndexTransaction<T>(
    itemDir: string,
    files: readonly { readonly name: string; readonly data: string | Buffer }[],
    commitIndex: () => Promise<T>,
  ): Promise<T> {
    const txId = randomUUID();
    const entries = files.map((file) => ({
      livePath: join(itemDir, file.name),
      stagedPath: join(itemDir, `.${file.name}.${txId}.new.tmp`),
      backupPath: join(itemDir, `.${file.name}.${txId}.bak`),
      data: file.data,
      staged: false,
      backedUp: false,
      movedIn: false,
    }));

    const rollbackFiles = async (): Promise<void> => {
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i]!;
        if (entry.backedUp) {
          await restoreBackupFile(entry.backupPath, entry.livePath);
        } else if (entry.movedIn) {
          await rm(entry.livePath, { force: true }).catch(() => undefined);
        }
        if (entry.staged) {
          await rm(entry.stagedPath, { force: true }).catch(() => undefined);
        }
      }
    };

    try {
      // 1) Stage all new payloads into sibling temp files before touching live files.
      for (const entry of entries) {
        entry.staged = true;
        if (typeof entry.data === "string") {
          await writeFile(entry.stagedPath, entry.data, "utf8");
        } else {
          await writeFile(entry.stagedPath, entry.data);
        }
      }

      // 2) Move existing live files aside via same-directory rename (safe even under ENOSPC).
      for (const entry of entries) {
        try {
          await rename(entry.livePath, entry.backupPath);
          entry.backedUp = true;
        } catch (backupErr) {
          if (getErrnoCode(backupErr) !== "ENOENT") {
            throw backupErr;
          }
        }
      }

      // 3) Install all staged files into their live paths.
      for (const entry of entries) {
        await rename(entry.stagedPath, entry.livePath);
        entry.movedIn = true;
        entry.staged = false;
      }

      // 4) Commit index transaction; any failure atomically restores live files from backups.
      const result = await commitIndex();
      for (const entry of entries) {
        if (entry.backedUp) {
          await rm(entry.backupPath, { force: true }).catch(() => undefined);
        }
      }
      return result;
    } catch (error) {
      await rollbackFiles();
      throw error;
    }
  }

  async saveDocument(
    itemId: string,
    document: SnapDocument,
    renderedPngBytes: Buffer,
  ): Promise<CaptureItemSummary | null> {
    if (!isSafeItemId(itemId) || !isValidSnapDocument(document)) return null;
    return this.runWithItemLock(itemId, async () => {
      const existing = this.items.get(itemId);
      if (!existing || isVideoAsset(existing)) return null;

      const itemDir = this.getItemDir(itemId);
      await mkdir(itemDir, { recursive: true });

      const burnedInRedactions =
        existing.burnedInRedactions || Boolean(document.burnedInRedactions);
      const nextDocument: SnapDocument = {
        ...document,
        id: itemId,
        burnedInRedactions,
      };

      const updatedAt = nextTimestamp(this.now(), existing.updatedAt);
      const updated = applyItemUrls(
        {
          ...existing,
          byteSize: renderedPngBytes.byteLength,
          hasAnnotations: computeHasAnnotations(nextDocument),
          burnedInRedactions,
        },
        updatedAt,
      );

      await this.commitItemFilesWithIndexTransaction(
        itemDir,
        [
          { name: "scene.json", data: JSON.stringify(nextDocument, null, 2) },
          { name: "rendered.png", data: renderedPngBytes },
        ],
        () =>
          this.runIndexTransaction(
            () => {
              this.items.set(itemId, updated);
            },
            {
              rollback: () => {
                this.items.set(itemId, existing);
              },
            },
          ),
      );
      return updated;
    });
  }

  async updateRenderedImage(
    itemId: string,
    renderedPngBytes: Buffer,
  ): Promise<CaptureItemSummary | null> {
    if (!isSafeItemId(itemId) || renderedPngBytes.byteLength === 0) return null;
    return this.runWithItemLock(itemId, async () => {
      const existing = this.items.get(itemId);
      if (!existing || isVideoAsset(existing)) return null;

      const itemDir = this.getItemDir(itemId);
      await mkdir(itemDir, { recursive: true });

      const updatedAt = nextTimestamp(this.now(), existing.updatedAt);
      const updated = applyItemUrls(
        {
          ...existing,
          byteSize: renderedPngBytes.byteLength,
        },
        updatedAt,
      );

      await this.commitItemFilesWithIndexTransaction(
        itemDir,
        [{ name: "rendered.png", data: renderedPngBytes }],
        () =>
          this.runIndexTransaction(
            () => {
              this.items.set(itemId, updated);
            },
            {
              rollback: () => {
                this.items.set(itemId, existing);
              },
            },
          ),
      );
      return updated;
    });
  }

  async burnInRedactions(
    itemId: string,
    document: SnapDocument,
    burnedPngBytes: Buffer,
  ): Promise<CaptureItemSummary | null> {
    if (!isSafeItemId(itemId) || !isValidSnapDocument(document)) return null;
    return this.runWithItemLock(itemId, async () => {
      const existing = this.items.get(itemId);
      if (!existing || isVideoAsset(existing)) return null;

      const itemDir = this.getItemDir(itemId);
      await mkdir(itemDir, { recursive: true });

      const nextDocument: SnapDocument = {
        ...document,
        id: itemId,
        burnedInRedactions: true,
      };

      const updatedAt = nextTimestamp(this.now(), existing.updatedAt);
      const updated = applyItemUrls(
        {
          ...existing,
          byteSize: burnedPngBytes.byteLength,
          hasAnnotations: computeHasAnnotations(nextDocument),
          burnedInRedactions: true,
        },
        updatedAt,
      );

      await this.commitItemFilesWithIndexTransaction(
        itemDir,
        [
          { name: "raw.png", data: burnedPngBytes },
          { name: "rendered.png", data: burnedPngBytes },
          { name: "scene.json", data: JSON.stringify(nextDocument, null, 2) },
        ],
        () =>
          this.runIndexTransaction(
            () => {
              this.items.set(itemId, updated);
            },
            {
              rollback: () => {
                this.items.set(itemId, existing);
              },
            },
          ),
      );
      return updated;
    });
  }

  async getVideoDocument(
    itemId: string,
    options?: { readonly strict?: boolean; readonly lockToken?: symbol },
  ): Promise<{
    item: CaptureItemSummary;
    document: VideoProjectDocument;
    telemetry?: VideoTelemetryData;
  } | null> {
    if (!isSafeItemId(itemId)) return null;
    return this.runWithItemLock(
      itemId,
      async () => {
        const item = this.items.get(itemId);
        if (!item || !isVideoAsset(item)) return null;

        const itemDir = this.getItemDir(itemId);
        if (!(await pathExists(join(itemDir, "raw.mp4")))) {
          return null;
        }

        let document: VideoProjectDocument | null = null;
        const docPath = join(itemDir, "video.json");
        try {
          const rawText = await readFile(docPath, "utf8");
          const parsed: unknown = JSON.parse(rawText);
          if (isValidVideoProjectDocument(parsed)) {
            document = migrateVideoDocumentToV2(parsed);
          } else if (options?.strict) {
            return null;
          }
        } catch (error) {
          if (options?.strict) {
            if (getErrnoCode(error) !== "ENOENT" || item.hasVideoEdits) {
              // Strict callers (sharing/exporting) must fail closed on EBUSY/EMFILE/corrupt video.json
              // or missing video.json when edits are known to exist, so unredacted raw.mp4 is never leaked.
              return null;
            }
          }
          // Reconstruct clean VideoProjectDocument if video.json is missing or corrupt (non-strict UI load)
        }

        const resolvedDoc = document ?? buildFallbackVideoDocument(item);
        const telemetry = await this.readVideoTelemetry(itemId, resolvedDoc.source.durationMs);
        return {
          item,
          document: resolvedDoc,
          ...(telemetry.cursorSamples.length > 0 ||
          telemetry.clicks.length > 0 ||
          telemetry.marks.length > 0
            ? { telemetry }
            : {}),
        };
      },
      options?.lockToken,
    );
  }

  async saveVideoDocument(
    itemId: string,
    document: VideoProjectDocument,
    options?: { readonly lockToken?: symbol },
  ): Promise<CaptureItemSummary | null> {
    if (!isSafeItemId(itemId) || !isValidVideoProjectDocument(document)) return null;
    return this.runWithItemLock(
      itemId,
      async () => {
        const existing = this.items.get(itemId);
        if (!existing || !isVideoAsset(existing)) return null;

        const itemDir = this.getItemDir(itemId);
        await mkdir(itemDir, { recursive: true });

        const normalizedDoc = migrateVideoDocumentToV2(document);

        const updatedAt = nextTimestamp(this.now(), existing.updatedAt);
        const updated = applyItemUrls(
          {
            ...existing,
            hasVideoEdits: hasVideoEdits(normalizedDoc),
          },
          updatedAt,
          this.exportedVariants.get(itemId),
        );

        await this.commitItemFilesWithIndexTransaction(
          itemDir,
          [{ name: "video.json", data: JSON.stringify(normalizedDoc, null, 2) }],
          () =>
            this.runIndexTransaction(
              () => {
                this.items.set(itemId, updated);
              },
              {
                rollback: () => {
                  this.items.set(itemId, existing);
                },
              },
            ),
        );
        return updated;
      },
      options?.lockToken,
    );
  }

  async recordExportedVariant(
    itemId: string,
    sourcePath: string,
    options: RecordExportedVariantOptions = {},
  ): Promise<RecordExportedVariantResult | null> {
    if (!isSafeItemId(itemId)) return null;
    return this.runWithItemLock(
      itemId,
      async () => {
        const existing = this.items.get(itemId);
        if (!existing || !isVideoAsset(existing)) return null;

        const itemDir = this.getItemDir(itemId);
        await mkdir(itemDir, { recursive: true });

        const ext = normalizeExportExtension(sourcePath);
        const fileName = `exported${ext}`;
        const targetPath = join(itemDir, fileName);
        const isSameTarget =
          sourcePath === targetPath ||
          (await resolveComparableFilePath(sourcePath)) ===
            (await resolveComparableFilePath(targetPath));

        const preRecovery = await this.recoverItemBackupsLocked(
          itemId,
          isSameTarget ? { skipRestoreForBaseNames: new Set([fileName.toLowerCase()]) } : {},
        );
        if (
          preRecovery.dirUnreadable ||
          preRecovery.pendingMarkerBackup ||
          preRecovery.pendingFileBackups.size > 0
        ) {
          throw new Error("上一次导出回滚尚未完成，文件仍被占用，已中止本次写入");
        }

        const txId = randomUUID();
        // Stage into a sibling temp file BEFORE mutating any live file or index.json, and clean up
        // the temp file if either staging or stat() throws so no orphan .tmp file ever leaks.
        const stagedPath = isSameTarget ? targetPath : join(itemDir, `.${fileName}.${txId}.tmp`);
        let stagedCreated = false;
        let byteSize: number;
        let exportedFileHash: string | null = null;
        try {
          if (!isSameTarget) {
            await moveOrCopyFile(sourcePath, stagedPath, options.moveSource ?? false);
            stagedCreated = true;
          }
          const fileStats = await stat(stagedPath);
          byteSize = fileStats.size;
          const stagedHash = await computeFileSha256(stagedPath);
          if (!stagedHash) {
            throw new Error("无法校验导出文件完整性，已中止入库");
          }
          if (options.fileHash !== undefined && stagedHash !== options.fileHash) {
            throw new Error("导出文件内容在入库期间发生变更，已中止入库");
          }
          exportedFileHash = stagedHash;
        } catch (stageError) {
          if (stagedCreated) {
            await rm(stagedPath, { force: true }).catch(() => undefined);
          }
          throw stageError;
        }

        const markerPath = join(itemDir, EXPORTED_INVALIDATED_MARKER);
        let prevMarkerExists = false;
        let prevMarkerContent: string | null = null;
        let prevMarkerReadError: unknown = null;
        try {
          prevMarkerContent = await readFile(markerPath, "utf8");
          prevMarkerExists = true;
        } catch (markerReadErr) {
          if (getErrnoCode(markerReadErr) !== "ENOENT") {
            prevMarkerExists = true;
            prevMarkerContent = null;
            prevMarkerReadError = markerReadErr;
          }
        }
        if (prevMarkerReadError !== null) {
          // Never remove or overwrite an unreadable marker: if commit later fails and rolls back
          // old exported.* bytes, the lost unreadable marker could not be restored and stale
          // unredacted output would be re-exposed.
          if (stagedCreated) {
            await rm(stagedPath, { force: true }).catch(() => undefined);
          }
          throw prevMarkerReadError;
        }
        const prevDiskInvalidation: ExportedInvalidationState =
          prevMarkerExists && prevMarkerContent !== null
            ? parseExportedInvalidationMarkerContent(prevMarkerContent)
            : { status: "none" };
        const prevMarkerTs =
          prevDiskInvalidation.status === "invalidated" ? prevDiskInvalidation.timestampMs : 0;

        const prevExported = this.exportedVariants.get(itemId);
        const prevExportedTs = this.exportedVariantTimestamps.get(itemId);
        const prevExportedPreset = this.exportedPresets.get(itemId);
        const prevDocDigest = this.exportedDocumentDigests.get(itemId);
        const prevFileHash = this.exportedFileHashes.get(itemId);
        const prevInvalidatedAt = this.invalidatedExports.get(itemId);
        const prevUnknownCommit = this.unknownCommitItems.has(itemId);
        const commitMs =
          Math.max(
            1,
            this.now(),
            Date.parse(existing.updatedAt) || 0,
            prevExportedTs ?? 0,
            prevInvalidatedAt ?? 0,
            prevMarkerTs,
          ) + 1;
        const updatedAt = nextTimestamp(commitMs, existing.updatedAt);
        const nextMediaKind = options.mediaKind ?? existing.mediaKind ?? "video";
        const updated = applyItemUrls(
          {
            ...existing,
            mediaKind: nextMediaKind,
            // Always bind savedPath to THIS export generation; omitting savedPath (e.g. copy mode)
            // MUST clear any prior external Save-As path so old unredacted files are never trusted again.
            savedPath: options.savedPath ?? null,
          },
          updatedAt,
          fileName,
        );

        const targetBackupPath = join(itemDir, `.${fileName}.${commitMs}.${txId}.bak`);
        const markerBackupPath = join(itemDir, `.exported-invalidated.${commitMs}.${txId}.bak`);
        let targetBackedUp = false;
        let targetMovedIn = false;
        let markerBackedUp = false;
        const siblingBackups: Array<{ readonly origPath: string; readonly backupPath: string }> =
          [];
        let anyStaleSiblingRemains = false;
        let markerMutated = false;

        const rollbackMemory = (): void => {
          this.items.set(itemId, existing);
          if (prevExported !== undefined) {
            this.exportedVariants.set(itemId, prevExported);
          } else {
            this.exportedVariants.delete(itemId);
          }
          if (prevExportedTs !== undefined) {
            this.exportedVariantTimestamps.set(itemId, prevExportedTs);
          } else {
            this.exportedVariantTimestamps.delete(itemId);
          }
          if (prevExportedPreset !== undefined) {
            this.exportedPresets.set(itemId, prevExportedPreset);
          } else {
            this.exportedPresets.delete(itemId);
          }
          if (prevDocDigest !== undefined) {
            this.exportedDocumentDigests.set(itemId, prevDocDigest);
          } else {
            this.exportedDocumentDigests.delete(itemId);
          }
          if (prevFileHash !== undefined) {
            this.exportedFileHashes.set(itemId, prevFileHash);
          } else {
            this.exportedFileHashes.delete(itemId);
          }
          if (prevInvalidatedAt !== undefined) {
            this.invalidatedExports.set(itemId, prevInvalidatedAt);
          } else {
            this.invalidatedExports.delete(itemId);
          }
          if (prevUnknownCommit) {
            this.unknownCommitItems.add(itemId);
          } else {
            this.unknownCommitItems.delete(itemId);
          }
        };

        const rollbackFilesystem = async (): Promise<void> => {
          if (markerMutated) {
            let markerRestored = false;
            if (markerBackedUp) {
              markerRestored = await restoreBackupFile(markerBackupPath, markerPath);
            }
            if (!markerRestored && prevMarkerExists && prevMarkerContent !== null) {
              markerRestored = await writeFileAtomic(markerPath, prevMarkerContent)
                .then(() => true)
                .catch(() =>
                  writeFile(markerPath, prevMarkerContent, "utf8")
                    .then(() => true)
                    .catch(() => false),
                );
            } else if (!prevMarkerExists) {
              await rm(markerPath, { force: true }).catch(() => undefined);
              markerRestored = true;
            }
            if (prevMarkerExists && !markerRestored) {
              // Fail closed in memory without advancing committedTs to commitMs so subsequent
              // in-process reads still treat .exported-invalidated.<commitMs>.<txId>.bak as an
              // uncommitted rollback backup and keep retrying restore instead of deleting it.
              this.invalidatedExports.set(
                itemId,
                Math.max(1, prevInvalidatedAt ?? 0, prevMarkerTs, commitMs - 1),
              );
            }
          } else if (markerBackedUp) {
            await rm(markerBackupPath, { force: true }).catch(() => undefined);
          }
          if (targetMovedIn && !isSameTarget) {
            if (targetBackedUp) {
              await restoreBackupFile(targetBackupPath, targetPath);
            } else {
              await rm(targetPath, { force: true }).catch(() => undefined);
            }
          } else if (targetBackedUp) {
            await restoreBackupFile(targetBackupPath, targetPath);
          }
          for (const { origPath, backupPath } of siblingBackups) {
            await restoreBackupFile(backupPath, origPath);
          }
          if (stagedCreated) {
            await rm(stagedPath, { force: true }).catch(() => undefined);
          }
        };

        try {
          // 1) Move stale sibling exported.* variants aside to backups instead of deleting them
          // upfront so any marker/index failure can atomically restore every original byte.
          for (const sibling of ["exported.mp4", "exported.gif"]) {
            if (sibling === fileName) continue;
            const siblingPath = join(itemDir, sibling);
            if ((await probeFilePresence(siblingPath)) === "missing") continue;
            const siblingBackupPath = join(itemDir, `.${sibling}.${commitMs}.${txId}.bak`);
            try {
              await rename(siblingPath, siblingBackupPath);
              siblingBackups.push({ origPath: siblingPath, backupPath: siblingBackupPath });
            } catch {
              if ((await probeFilePresence(siblingPath)) !== "missing") {
                anyStaleSiblingRemains = true;
              }
            }
          }

          // 2) Backup existing target before replacing it so marker/index failures restore old bytes.
          if (!isSameTarget && (await probeFilePresence(targetPath)) !== "missing") {
            await rename(targetPath, targetBackupPath);
            targetBackedUp = true;
          }
          if (!isSameTarget) {
            await rename(stagedPath, targetPath);
            targetMovedIn = true;
            stagedCreated = false;
          }

          // 3) Strictly update or move aside .exported-invalidated BEFORE committing index.json so
          // rollback can restore the exact prior marker via same-directory rename even under ENOSPC.
          if (anyStaleSiblingRemains) {
            if (prevMarkerExists) {
              try {
                await rename(markerPath, markerBackupPath);
                markerBackedUp = true;
                markerMutated = true;
              } catch (mvErr) {
                if (getErrnoCode(mvErr) !== "ENOENT") {
                  throw mvErr;
                }
              }
            }
            await writeFileAtomic(markerPath, formatExportedMarker("pin", fileName, commitMs));
            markerMutated = true;
          } else if (prevMarkerExists) {
            try {
              await rename(markerPath, markerBackupPath);
              markerBackedUp = true;
              markerMutated = true;
            } catch (mvErr) {
              if (getErrnoCode(mvErr) !== "ENOENT") {
                throw mvErr;
              }
            }
          }

          // 4) Commit memory + index.json inside the serialized index transaction so concurrent
          // index writes can never observe uncommitted export metadata or stale savedPath values.
          await this.runIndexTransaction(
            () => {
              this.exportedVariants.set(itemId, fileName);
              this.exportedVariantTimestamps.set(itemId, commitMs);
              if (options.exportPreset) {
                this.exportedPresets.set(itemId, options.exportPreset);
              } else if (fileName.toLowerCase().endsWith(".gif")) {
                this.exportedPresets.set(itemId, "gif-compact");
              } else {
                this.exportedPresets.delete(itemId);
              }
              if (options.documentDigest) {
                this.exportedDocumentDigests.set(itemId, options.documentDigest);
              } else {
                this.exportedDocumentDigests.delete(itemId);
              }
              if (exportedFileHash) {
                this.exportedFileHashes.set(itemId, exportedFileHash);
              } else {
                this.exportedFileHashes.delete(itemId);
              }
              this.invalidatedExports.delete(itemId);
              this.unknownCommitItems.delete(itemId);
              this.items.set(itemId, updated);
            },
            {
              rollback: rollbackMemory,
            },
          );
        } catch (commitError) {
          await rollbackFilesystem();
          throw commitError;
        }

        // 5) Commit succeeded — safely discard backup copies.
        if (markerBackedUp) {
          await rm(markerBackupPath, { force: true }).catch(() => undefined);
        }
        if (targetBackedUp) {
          await rm(targetBackupPath, { force: true }).catch(() => undefined);
        }
        for (const { backupPath } of siblingBackups) {
          await rm(backupPath, { force: true }).catch(() => undefined);
        }
        return {
          item: updated,
          exportedPath: targetPath,
          byteSize,
        };
      },
      options.lockToken,
    );
  }

  async invalidateExportedVariant(
    itemId: string,
    options: {
      readonly preservePaths?: readonly string[];
      readonly exportPreset?: VideoExportPreset;
      readonly documentDigest?: string;
      readonly fileHash?: string;
      readonly lockToken?: symbol;
    } = {},
  ): Promise<void> {
    if (!isSafeItemId(itemId)) return;
    await this.runWithItemLock(
      itemId,
      async () => {
        const itemDir = this.getItemDir(itemId);
        const markerPath = join(itemDir, EXPORTED_INVALIDATED_MARKER);
        const prevDiskInvalidation = await readExportedInvalidationState(itemDir);
        const prevMarkerTs =
          prevDiskInvalidation.status === "invalidated" ? prevDiskInvalidation.timestampMs : 0;
        const recorded = this.exportedVariants.get(itemId);
        const preservedSet = new Set<string>();
        for (const preservePath of options.preservePaths ?? []) {
          if (typeof preservePath === "string" && preservePath.length > 0) {
            preservedSet.add(await resolveComparableFilePath(preservePath));
          }
        }

        const candidates = new Set<string>(["exported.mp4", "exported.gif"]);
        if (recorded && SAFE_EXPORTED_FILENAME_PATTERN.test(recorded)) {
          candidates.add(recorded);
        }

        let preservedFileName: string | null = null;
        let anyStaleRemains = false;
        for (const name of candidates) {
          const candidatePath = join(itemDir, name);
          const comparableCandidate = await resolveComparableFilePath(candidatePath);
          if (preservedSet.has(comparableCandidate)) {
            preservedFileName = name;
            continue;
          }
          await rm(candidatePath, { force: true }).catch(() => undefined);
          if ((await probeFilePresence(candidatePath)) !== "missing") {
            anyStaleRemains = true;
          }
        }

        const existing = this.items.get(itemId);
        const opTs =
          Math.max(
            this.now(),
            Date.parse(existing?.updatedAt ?? "") || 0,
            this.exportedVariantTimestamps.get(itemId) ?? 0,
            this.invalidatedExports.get(itemId) ?? 0,
            prevMarkerTs,
          ) + 1;

        const prevExported = this.exportedVariants.get(itemId);
        const prevExportedTs = this.exportedVariantTimestamps.get(itemId);
        const prevExportedPreset = this.exportedPresets.get(itemId);
        const prevDocDigest = this.exportedDocumentDigests.get(itemId);
        const prevFileHash = this.exportedFileHashes.get(itemId);
        const prevInvalidatedAt = this.invalidatedExports.get(itemId);
        const prevUnknownCommit = this.unknownCommitItems.has(itemId);
        const restoreInvalidationMemory = (): void => {
          if (existing) {
            this.items.set(itemId, existing);
          }
          if (prevExported !== undefined) {
            this.exportedVariants.set(itemId, prevExported);
          } else {
            this.exportedVariants.delete(itemId);
          }
          if (prevExportedTs !== undefined) {
            this.exportedVariantTimestamps.set(itemId, prevExportedTs);
          } else {
            this.exportedVariantTimestamps.delete(itemId);
          }
          if (prevExportedPreset !== undefined) {
            this.exportedPresets.set(itemId, prevExportedPreset);
          } else {
            this.exportedPresets.delete(itemId);
          }
          if (prevDocDigest !== undefined) {
            this.exportedDocumentDigests.set(itemId, prevDocDigest);
          } else {
            this.exportedDocumentDigests.delete(itemId);
          }
          if (prevFileHash !== undefined) {
            this.exportedFileHashes.set(itemId, prevFileHash);
          } else {
            this.exportedFileHashes.delete(itemId);
          }
          if (prevInvalidatedAt !== undefined) {
            this.invalidatedExports.set(itemId, prevInvalidatedAt);
          } else {
            this.invalidatedExports.delete(itemId);
          }
          if (prevUnknownCommit) {
            this.unknownCommitItems.add(itemId);
          } else {
            this.unknownCommitItems.delete(itemId);
          }
        };

        if (preservedFileName) {
          const preservedHash =
            options.fileHash ?? (await computeFileSha256(join(itemDir, preservedFileName)));
          const applyPreservedMemory = (): void => {
            this.exportedVariants.set(itemId, preservedFileName);
            this.exportedVariantTimestamps.set(itemId, opTs);
            if (options.exportPreset) {
              this.exportedPresets.set(itemId, options.exportPreset);
            } else if (preservedFileName.toLowerCase().endsWith(".gif")) {
              this.exportedPresets.set(itemId, "gif-compact");
            } else {
              this.exportedPresets.delete(itemId);
            }
            if (options.documentDigest) {
              this.exportedDocumentDigests.set(itemId, options.documentDigest);
            } else {
              this.exportedDocumentDigests.delete(itemId);
            }
            if (preservedHash) {
              this.exportedFileHashes.set(itemId, preservedHash);
            } else {
              this.exportedFileHashes.delete(itemId);
            }
            this.invalidatedExports.delete(itemId);
            this.unknownCommitItems.delete(itemId);
            if (existing && isVideoAsset(existing)) {
              const nextMediaKind = preservedFileName.toLowerCase().endsWith(".gif")
                ? "gif"
                : "video";
              const updatedAt = nextTimestamp(opTs, existing.updatedAt);
              const updated = applyItemUrls(
                {
                  ...existing,
                  mediaKind: nextMediaKind,
                  savedPath: join(itemDir, preservedFileName),
                },
                updatedAt,
                preservedFileName,
              );
              this.items.set(itemId, updated);
            }
          };
          let indexPersisted = false;
          let indexError: unknown = null;
          try {
            await this.runIndexTransaction(applyPreservedMemory, {
              skipPersist: () => !(existing && isVideoAsset(existing)),
              rollback: restoreInvalidationMemory,
            });
            indexPersisted = true;
          } catch (err) {
            indexError = err;
            indexPersisted = false;
          }
          if (anyStaleRemains || !indexPersisted) {
            try {
              await writeFileAtomic(
                markerPath,
                formatExportedMarker("preserve", preservedFileName, opTs),
              );
              if (!indexPersisted) {
                // Disk now durably holds the preserve marker; sync in-memory view atomically.
                await this.runIndexTransaction(applyPreservedMemory, {
                  skipPersist: () => true,
                });
              }
            } catch (markerErr) {
              throw markerErr ?? indexError;
            }
          } else {
            await rm(markerPath).catch((rmErr: unknown) => {
              if (getErrnoCode(rmErr) !== "ENOENT") {
                throw rmErr;
              }
            });
          }
          return;
        }

        // Persist invalidation to BOTH .exported-invalidated and index.json (via invalidatedExports
        // with monotonic opTs) so that:
        // - if index.json fails (ENOSPC), .exported-invalidated blocks stale files on restart;
        // - if .exported-invalidated fails (EPERM) leaving an older preserve:* marker on disk,
        //   index.json's newer invalidatedExports[itemId] supersedes that marker on restart;
        // - if BOTH fail while stale files or an old marker remain on disk, throw instead of hiding.
        let markerWritten = false;
        let markerError: unknown = null;
        try {
          await writeFileAtomic(markerPath, `invalidated:${opTs}`);
          markerWritten = true;
        } catch (err) {
          markerError = err;
        }

        const applyInvalidatedMemory = (): void => {
          this.exportedVariants.delete(itemId);
          this.exportedVariantTimestamps.delete(itemId);
          this.exportedPresets.delete(itemId);
          this.exportedDocumentDigests.delete(itemId);
          this.exportedFileHashes.delete(itemId);
          this.unknownCommitItems.delete(itemId);
          this.invalidatedExports.set(itemId, opTs);
          if (existing && isVideoAsset(existing)) {
            const updatedAt = nextTimestamp(opTs, existing.updatedAt);
            const nextMediaKind = existing.mediaKind === "gif" ? "video" : existing.mediaKind;
            const updated = applyItemUrls(
              { ...existing, mediaKind: nextMediaKind, savedPath: null },
              updatedAt,
              undefined,
            );
            this.items.set(itemId, updated);
          }
        };

        let indexPersisted = false;
        let indexError: unknown = null;
        try {
          await this.runIndexTransaction(applyInvalidatedMemory, {
            skipPersist: () => !(existing && isVideoAsset(existing)),
            ...(markerWritten ? {} : { rollback: restoreInvalidationMemory }),
          });
          indexPersisted = Boolean(existing && isVideoAsset(existing));
        } catch (err) {
          indexError = err;
        }

        if (
          !markerWritten &&
          !indexPersisted &&
          (anyStaleRemains || prevDiskInvalidation.status !== "none")
        ) {
          throw markerError ?? indexError ?? new Error("无法持久化旧成片失效状态");
        }
      },
      options.lockToken,
    );
  }

  async updateOcrText(itemId: string, ocrText: string): Promise<CaptureItemSummary | null> {
    if (!isSafeItemId(itemId)) return null;
    return this.runWithItemLock(itemId, async () => {
      const existing = this.items.get(itemId);
      if (!existing) return null;

      const updatedAt = nextTimestamp(this.now(), existing.updatedAt);
      const updated = applyItemUrls(
        {
          ...existing,
          ocrText,
        },
        updatedAt,
        this.exportedVariants.get(itemId),
      );

      await this.runIndexTransaction(
        () => {
          this.items.set(itemId, updated);
        },
        {
          rollback: () => {
            this.items.set(itemId, existing);
          },
        },
      );
      return updated;
    });
  }

  async updateSavedPath(itemId: string, savedPath: string): Promise<CaptureItemSummary | null> {
    if (!isSafeItemId(itemId)) return null;
    return this.runWithItemLock(itemId, async () => {
      const existing = this.items.get(itemId);
      if (!existing) return null;

      const updatedAt = nextTimestamp(this.now(), existing.updatedAt);
      const updated = applyItemUrls(
        {
          ...existing,
          savedPath,
        },
        updatedAt,
        this.exportedVariants.get(itemId),
      );

      await this.runIndexTransaction(
        () => {
          this.items.set(itemId, updated);
        },
        {
          rollback: () => {
            this.items.set(itemId, existing);
          },
        },
      );
      return updated;
    });
  }

  async toggleStar(itemId: string): Promise<CaptureItemSummary | null> {
    if (!isSafeItemId(itemId)) return null;
    return this.runWithItemLock(itemId, async () => {
      const existing = this.items.get(itemId);
      if (!existing) return null;

      const updatedAt = nextTimestamp(this.now(), existing.updatedAt);
      const updated = applyItemUrls(
        {
          ...existing,
          starred: !existing.starred,
        },
        updatedAt,
        this.exportedVariants.get(itemId),
      );

      const markerPath = join(this.getItemDir(itemId), PROTECTED_STARRED_MARKER);
      if (updated.starred) {
        await writeFile(markerPath, "", "utf8").catch(() => undefined);
      } else {
        await rm(markerPath, { force: true }).catch(() => undefined);
      }
      try {
        await this.runIndexTransaction(
          () => {
            this.items.set(itemId, updated);
          },
          {
            rollback: () => {
              this.items.set(itemId, existing);
            },
          },
        );
      } catch (persistError) {
        if (existing.starred) {
          await writeFile(markerPath, "", "utf8").catch(() => undefined);
        } else {
          await rm(markerPath, { force: true }).catch(() => undefined);
        }
        throw persistError;
      }
      return updated;
    });
  }

  async deleteItem(itemId: string): Promise<boolean> {
    if (!isSafeItemId(itemId)) {
      return false;
    }
    return this.runWithItemLock(itemId, async () => {
      const evicted = await this.runIndexTransaction(
        () => {
          if (!this.items.has(itemId)) {
            return null;
          }
          return this.evictItemsFromMemory(new Set([itemId]));
        },
        {
          skipPersist: (res) => res === null,
          rollback: (res) => {
            if (res) {
              this.restoreEvictedItemsToMemory(res);
            }
          },
        },
      );
      if (!evicted) {
        return false;
      }
      if (this.getItemRefCount(itemId) > 0) {
        this.pendingDeleteDirs.add(itemId);
      } else {
        this.pendingDeleteDirs.delete(itemId);
        await rm(this.getItemDir(itemId), { recursive: true, force: true }).catch(() => undefined);
      }
      return true;
    });
  }

  async readImageBuffer(itemId: string, variant: "rendered" | "raw"): Promise<Buffer | null> {
    const filePath = this.getImageFilePath(itemId, variant);
    if (!filePath) return null;
    try {
      return await readFile(filePath);
    } catch {
      return null;
    }
  }

  async readPosterBuffer(itemId: string): Promise<Buffer | null> {
    const filePath = this.getPosterFilePath(itemId);
    if (!filePath) return null;
    try {
      return await readFile(filePath);
    } catch {
      return null;
    }
  }

  getImageFilePath(itemId: string, variant: "rendered" | "raw"): string | null {
    if (!isSafeItemId(itemId)) return null;
    const item = this.items.get(itemId);
    if (!item) return null;
    if (isVideoAsset(item)) {
      return variant === "rendered" ? join(this.getItemDir(itemId), "poster.jpg") : null;
    }
    const fileName = variant === "raw" ? "raw.png" : "rendered.png";
    return join(this.getItemDir(itemId), fileName);
  }

  getPosterFilePath(itemId: string): string | null {
    if (!isSafeItemId(itemId)) return null;
    const item = this.items.get(itemId);
    if (!item) return null;
    if (isVideoAsset(item)) {
      return join(this.getItemDir(itemId), "poster.jpg");
    }
    return join(this.getItemDir(itemId), "rendered.png");
  }

  getVideoFilePath(itemId: string): string | null {
    if (!isSafeItemId(itemId)) return null;
    const item = this.items.get(itemId);
    if (!item || !isVideoAsset(item)) return null;
    return join(this.getItemDir(itemId), "raw.mp4");
  }

  getTelemetryFilePath(itemId: string): string | null {
    if (!isSafeItemId(itemId)) return null;
    const item = this.items.get(itemId);
    if (!item || !isVideoAsset(item)) return null;
    return join(this.getItemDir(itemId), "telemetry.jsonl");
  }

  async readVideoTelemetry(itemId: string, maxDurationMs?: number): Promise<VideoTelemetryData> {
    const telemetryPath = this.getTelemetryFilePath(itemId);
    if (!telemetryPath) return EMPTY_VIDEO_TELEMETRY;
    try {
      const content = await readFile(telemetryPath, "utf8");
      return parseVideoTelemetryJsonl(content, maxDurationMs);
    } catch {
      return EMPTY_VIDEO_TELEMETRY;
    }
  }

  async getPrimaryMediaFilePath(itemId: string, lockToken?: symbol): Promise<string | null> {
    if (!isSafeItemId(itemId)) return null;
    return this.runWithItemLock(
      itemId,
      async () => {
        const item = this.items.get(itemId);
        if (!item) return null;
        const mediaKind = normalizeMediaKind(item.mediaKind);
        if (mediaKind === "image") {
          return join(this.getItemDir(itemId), "rendered.png");
        }
        const itemDir = this.getItemDir(itemId);
        const recovery = await this.recoverItemBackupsLocked(itemId);
        if (recovery.dirUnreadable || recovery.pendingMarkerBackup) {
          return null;
        }
        const indexInvalidatedAt = this.invalidatedExports.get(itemId);
        const indexExported = this.getIndexExportedState(itemId);
        const invalidation = resolveEffectiveInvalidation(
          await readExportedInvalidationState(itemDir),
          indexInvalidatedAt,
          indexExported,
        );
        if (invalidation.status === "unreadable") {
          return null;
        }
        if (invalidation.status === "invalidated") {
          // Full invalidation (no preserved export variant) MUST fail closed instead of falling
          // back to unredacted raw.mp4 (e.g. preview drag after failed export commit/recovery).
          if (!invalidation.preservedName) {
            return null;
          }
          if (recovery.pendingFileBackups.has(invalidation.preservedName.toLowerCase())) {
            return null;
          }
          const preservedPath = join(itemDir, invalidation.preservedName);
          return (await probeFilePresence(preservedPath)) === "exists" ? preservedPath : null;
        }
        if (mediaKind === "gif") {
          const exported = await this.resolveExportedFilePathLocked(itemId, recovery);
          return exported && exported.toLowerCase().endsWith(".gif") ? exported : null;
        }
        return join(itemDir, "raw.mp4");
      },
      lockToken,
    );
  }

  /**
   * Returns a video item's `savedPath` only when `.exported-invalidated` / index arbitration
   * proves it has not been invalidated or obscured by a transient lock (failing closed to `null`).
   */
  async getTrustedSavedPath(itemId: string, lockToken?: symbol): Promise<string | null> {
    if (!isSafeItemId(itemId)) return null;
    return this.runWithItemLock(
      itemId,
      async () => {
        const item = this.items.get(itemId);
        if (!item) return null;
        if (!isVideoAsset(item)) {
          return item.savedPath;
        }
        const itemDir = this.getItemDir(itemId);
        const recovery = await this.recoverItemBackupsLocked(itemId);
        if (recovery.dirUnreadable || recovery.pendingMarkerBackup) {
          return null;
        }
        const indexInvalidatedAt = this.invalidatedExports.get(itemId);
        const indexExported = this.getIndexExportedState(itemId);
        const invalidation = resolveEffectiveInvalidation(
          await readExportedInvalidationState(itemDir),
          indexInvalidatedAt,
          indexExported,
        );
        if (invalidation.status === "unreadable") {
          return null;
        }
        if (invalidation.status === "invalidated") {
          if (invalidation.preservedMode === "preserve" && invalidation.preservedName) {
            if (recovery.pendingFileBackups.has(invalidation.preservedName.toLowerCase())) {
              return null;
            }
            const preservedPath = join(itemDir, invalidation.preservedName);
            return (await probeFilePresence(preservedPath)) === "exists" ? preservedPath : null;
          }
          if (invalidation.preservedMode === "pin" && invalidation.preservedName) {
            if (recovery.pendingFileBackups.has(invalidation.preservedName.toLowerCase())) {
              return null;
            }
            if (
              this.exportedVariants.get(itemId) === invalidation.preservedName &&
              this.exportedVariantTimestamps.get(itemId) === invalidation.timestampMs
            ) {
              return item.savedPath;
            }
            const pinnedPath = join(itemDir, invalidation.preservedName);
            return (await probeFilePresence(pinnedPath)) === "exists" ? pinnedPath : null;
          }
          return null;
        }
        const recorded = this.exportedVariants.get(itemId);
        if (recorded && recovery.pendingFileBackups.has(recorded.toLowerCase())) {
          return null;
        }
        return item.savedPath;
      },
      lockToken,
    );
  }

  getExportedTargetPath(itemId: string, extension: ".mp4" | ".gif"): string | null {
    if (!isSafeItemId(itemId) || !this.items.has(itemId)) return null;
    return join(this.getItemDir(itemId), `exported${extension}`);
  }

  async resolveMediaFilePath(itemId: string, variant: MediaVariant): Promise<string | null> {
    if (!isSafeItemId(itemId)) return null;
    const item = this.items.get(itemId);
    if (!item) return null;

    const itemDir = this.getItemDir(itemId);
    const videoLike = isVideoAsset(item);

    switch (variant) {
      case "rendered":
        return join(itemDir, videoLike ? "poster.jpg" : "rendered.png");
      case "raw":
        return join(itemDir, videoLike ? "raw.mp4" : "raw.png");
      case "frame":
        return join(itemDir, "frame.png");
      case "video":
        return videoLike ? join(itemDir, "raw.mp4") : null;
      case "poster":
        return join(itemDir, videoLike ? "poster.jpg" : "rendered.png");
      case "exported":
        return this.resolveExportedFilePath(itemId);
    }
  }

  async resolveExportedFilePath(itemId: string, lockToken?: symbol): Promise<string | null> {
    if (!isSafeItemId(itemId) || !this.items.has(itemId)) return null;
    return this.runWithItemLock(
      itemId,
      () => this.resolveExportedFilePathLocked(itemId),
      lockToken,
    );
  }

  private async resolveExportedFilePathLocked(
    itemId: string,
    precomputedRecovery?: BackupRecoveryOutcome,
  ): Promise<string | null> {
    const itemDir = this.getItemDir(itemId);
    const recovery = precomputedRecovery ?? (await this.recoverItemBackupsLocked(itemId));
    if (recovery.dirUnreadable || recovery.pendingMarkerBackup) {
      return null;
    }
    const indexInvalidatedAt = this.invalidatedExports.get(itemId);
    const indexExported = this.getIndexExportedState(itemId);
    const invalidation = resolveEffectiveInvalidation(
      await readExportedInvalidationState(itemDir),
      indexInvalidatedAt,
      indexExported,
    );
    if (invalidation.status === "unreadable") {
      return null;
    }
    if (invalidation.status === "invalidated") {
      if (invalidation.preservedName) {
        if (recovery.pendingFileBackups.has(invalidation.preservedName.toLowerCase())) {
          return null;
        }
        const preservedPath = join(itemDir, invalidation.preservedName);
        if ((await probeFilePresence(preservedPath)) === "exists") {
          return preservedPath;
        }
      }
      return null;
    }
    const recorded = this.exportedVariants.get(itemId);
    if (recorded && SAFE_EXPORTED_FILENAME_PATTERN.test(recorded)) {
      if (recovery.pendingFileBackups.has(recorded.toLowerCase())) {
        return null;
      }
      const candidate = join(itemDir, recorded);
      return (await probeFilePresence(candidate)) === "exists" ? candidate : null;
    }
    for (const fallbackName of ["exported.gif", "exported.mp4"]) {
      if (recovery.pendingFileBackups.has(fallbackName)) {
        continue;
      }
      const candidate = join(itemDir, fallbackName);
      if ((await probeFilePresence(candidate)) === "exists") {
        this.exportedVariants.set(itemId, fallbackName);
        return candidate;
      }
    }
    return null;
  }

  async checkDiskSpace(): Promise<DiskSpaceStatus> {
    const baseDir = this.getBaseDir();
    try {
      await mkdir(baseDir, { recursive: true });
      const stats = await this.statfsFn(baseDir);
      const freeBytes = Math.max(0, Math.floor(stats.bavail * stats.bsize));
      return {
        available: true,
        freeBytes,
        canStartRecording: freeBytes >= RECORDING_LIMITS.diskRefuseBytes,
        lowSpaceWarning: freeBytes < RECORDING_LIMITS.diskWarnBytes,
        mustForceStop: freeBytes < RECORDING_LIMITS.diskForceStopBytes,
      };
    } catch {
      return {
        available: false,
        freeBytes: null,
        canStartRecording: true,
        lowSpaceWarning: false,
        mustForceStop: false,
      };
    }
  }

  async getStorageStats(): Promise<StorageQuotaStats> {
    let imageCount = 0;
    let imageBytes = 0;
    let recordingCount = 0;
    let recordingBytes = 0;

    for (const item of this.items.values()) {
      const size = Math.max(0, item.byteSize);
      if (isVideoAsset(item)) {
        recordingCount += 1;
        recordingBytes += size;
      } else {
        imageCount += 1;
        imageBytes += size;
      }
    }

    const disk = await this.checkDiskSpace();
    return {
      imageCount,
      imageBytes,
      recordingCount,
      recordingBytes,
      recordingQuotaBytes: this.recordingMaxBytes,
      recordingRetentionDays: this.recordingMaxAgeDays,
      diskFreeBytes: disk.freeBytes,
      diskLowWarning: disk.lowSpaceWarning,
    };
  }

  async pruneRecordings(options?: PruneRecordingsOptions): Promise<PruneRecordingsResult> {
    const maxAgeMs =
      options?.maxAgeDays !== undefined
        ? Math.max(0, options.maxAgeDays) * MS_PER_DAY
        : this.recordingMaxAgeMs;
    const targetBytes =
      options?.targetBytes !== undefined
        ? Math.max(0, options.targetBytes)
        : this.recordingMaxBytes;

    const { toRemove, freedBytes } = await this.runIndexTransaction(
      () => {
        const plan = this.collectRecordingPruneIds(maxAgeMs, targetBytes);
        const evicted = plan.toRemove.size > 0 ? this.evictItemsFromMemory(plan.toRemove) : [];
        return { ...plan, evicted };
      },
      {
        skipPersist: (plan) => plan.toRemove.size === 0,
        rollback: (plan) => {
          this.restoreEvictedItemsToMemory(plan.evicted);
        },
      },
    );
    if (toRemove.size === 0) {
      return { removedCount: 0, freedBytes: 0 };
    }
    await this.deleteEvictedItemDirs(toRemove);
    return { removedCount: toRemove.size, freedBytes };
  }

  async createStagingSession(sessionId?: string): Promise<StagingSessionPaths> {
    const stagingId = sessionId && isSafeItemId(sessionId) ? sessionId : randomUUID();
    const stagingRoot = this.getStagingRootDir();
    const rootKind = await this.probeStagingRoot();
    if (rootKind === "missing") {
      await mkdir(stagingRoot, { recursive: true });
      if ((await this.probeStagingRoot()) !== "dir") {
        throw new Error("暂存根目录无效（不允许符号链接或非目录）");
      }
    } else if (rootKind !== "dir") {
      throw new Error("暂存根目录无效（不允许符号链接或非目录）");
    }
    const dirPath = join(stagingRoot, stagingId);
    const dirKind = await probeRealDirUnderParent(dirPath);
    if (dirKind === "missing") {
      try {
        await mkdir(dirPath, { recursive: false });
      } catch (mkdirError) {
        if (getErrnoCode(mkdirError) !== "EEXIST") {
          throw mkdirError;
        }
      }
      if ((await probeRealDirUnderParent(dirPath)) !== "dir") {
        throw new Error("暂存会话目录无效（不允许符号链接或非目录）");
      }
    } else if (dirKind !== "dir") {
      throw new Error("暂存会话目录无效（不允许符号链接或非目录）");
    }
    return {
      stagingId,
      dirPath,
      rawVideoPath: join(dirPath, "raw.mp4"),
      posterPath: join(dirPath, "poster.jpg"),
      telemetryPath: join(dirPath, "telemetry.jsonl"),
      exportedGifPath: join(dirPath, "exported.gif"),
      configPath: join(dirPath, "record-config.json"),
    };
  }

  getStagingDir(stagingId: string): string | null {
    if (!isSafeItemId(stagingId)) return null;
    return join(this.getStagingRootDir(), stagingId);
  }

  private getSiblingDiscardedMarkerPath(stagingId: string): string {
    return join(this.getStagingRootDir(), `.discarded-${stagingId.toLowerCase()}`);
  }

  private getHiddenDiscardedStagingDirPath(stagingId: string): string {
    return join(this.getStagingRootDir(), `.discarded-dir-${stagingId}`);
  }

  /**
   * Deletes a discarded staging directory while:
   * - Never following a symlink/junction staging directory or symlinked `.discarded` file.
   * - Keeping `.discarded` intact until every other child (including `raw.mp4` and `win-parts/`)
   *   is confirmed removed, so a mid-deletion `EBUSY` can never erase the tombstone first.
   */
  private async removeDiscardedStagingDir(dirPath: string): Promise<boolean> {
    if ((await this.probeStagingRoot()) !== "dir") {
      return false;
    }
    const dirKind = await probeRealDirUnderParent(dirPath);
    if (dirKind === "missing") {
      return true;
    }
    if (dirKind === "unreadable") {
      return false;
    }
    if (dirKind === "symlink") {
      // Unlink only the symlink/junction itself — NEVER traverse into its target directory.
      await unlinkLinkOrJunction(dirPath);
      return (await probePathLstat(dirPath)) === "missing";
    }
    if (dirKind === "file" || dirKind === "other") {
      await unlink(dirPath).catch(() => undefined);
      return (await probePathLstat(dirPath)) === "missing";
    }

    const markerPath = join(dirPath, DISCARDED_STAGING_MARKER);
    const markerKind = await probePathLstat(markerPath);
    if (markerKind === "symlink") {
      await unlinkLinkOrJunction(markerPath);
    }
    await writeStagingMarkerSafely(markerPath, "discarded\n");

    let children: string[];
    try {
      children = await readdir(dirPath);
    } catch (error) {
      if (getErrnoCode(error) === "ENOENT") {
        return true;
      }
      return false;
    }
    let allNonMarkerDeleted = true;
    for (const child of children) {
      if (child === DISCARDED_STAGING_MARKER) continue;
      const childPath = join(dirPath, child);
      const childKind = await probeRealDirUnderParent(childPath);
      if (childKind === "missing") continue;
      if (childKind === "unreadable") {
        // Never recursively delete an unreadable child that could be an unreadable symlink/junction.
        allNonMarkerDeleted = false;
        continue;
      }
      if (childKind === "symlink") {
        await unlinkLinkOrJunction(childPath);
      } else {
        await rm(childPath, { recursive: true, force: true }).catch(() => undefined);
      }
      if ((await probePathLstat(childPath)) !== "missing") {
        allNonMarkerDeleted = false;
      }
    }
    if (!allNonMarkerDeleted) {
      return false;
    }
    await rm(dirPath, { recursive: true, force: true }).catch(() => undefined);
    if ((await probePathLstat(dirPath)) === "missing") {
      return true;
    }
    if ((await probeRealDirUnderParent(dirPath)) === "dir") {
      await writeStagingMarkerSafely(markerPath, "discarded\n");
    }
    return false;
  }

  private async cleanupDiscardedStagingDirs(): Promise<boolean> {
    if ((await this.probeStagingRoot()) !== "dir") {
      return false;
    }
    const stagingRoot = this.getStagingRootDir();
    let changed = false;
    let entries: string[] = [];
    try {
      entries = await readdir(stagingRoot);
    } catch {
      entries = [];
    }
    const existingLower = new Set(entries.map((entry) => entry.toLowerCase()));
    for (const entry of entries) {
      if (entry.startsWith(".discarded-dir-")) {
        await this.removeDiscardedStagingDir(join(stagingRoot, entry));
        continue;
      }
      if (!isSafeItemId(entry)) continue;
      const entryLower = entry.toLowerCase();
      const stagingDir = join(stagingRoot, entry);
      const siblingMarkerPath = this.getSiblingDiscardedMarkerPath(entryLower);
      const stagingDirKind = await probeRealDirUnderParent(stagingDir);
      const inDirMarker =
        stagingDirKind === "dir"
          ? await probeDiscardMarker(join(stagingDir, DISCARDED_STAGING_MARKER), this.lstatFn)
          : "missing";
      const siblingMarker = await probeDiscardMarker(siblingMarkerPath, this.lstatFn);
      if (
        this.discardedStagingIds.has(entryLower) ||
        inDirMarker === "present" ||
        siblingMarker === "present"
      ) {
        const removed = await this.removeDiscardedStagingDir(stagingDir);
        if (removed) {
          await rm(siblingMarkerPath, { force: true }).catch(() => undefined);
          if (this.discardedStagingIds.delete(entryLower)) {
            changed = true;
          }
        }
      }
    }
    // Prune orphan sibling tombstones and tracked IDs whose staging dirs are confirmed missing
    for (const entry of entries) {
      if (!entry.startsWith(".discarded-") || entry.startsWith(".discarded-dir-")) continue;
      const targetId = entry.slice(".discarded-".length);
      if (!isSafeItemId(targetId)) continue;
      if (
        !existingLower.has(targetId.toLowerCase()) &&
        (await probePathLstat(join(stagingRoot, targetId))) === "missing"
      ) {
        await unlink(join(stagingRoot, entry)).catch(() => undefined);
      }
    }
    for (const trackedId of Array.from(this.discardedStagingIds)) {
      if (
        !existingLower.has(trackedId) &&
        (await probePathLstat(join(stagingRoot, trackedId))) === "missing"
      ) {
        await unlink(this.getSiblingDiscardedMarkerPath(trackedId)).catch(() => undefined);
        this.discardedStagingIds.delete(trackedId);
        changed = true;
      }
    }
    return changed;
  }

  private async inspectRecoverableStagingDir(stagingDir: string): Promise<{
    readonly sourceKind: "raw" | "win-parts";
    readonly sourcePath: string;
    readonly createdAt: string;
    readonly byteSize: number;
  } | null> {
    const rawPath = join(stagingDir, "raw.mp4");
    if ((await probeRegularFileUnderParent(rawPath)) === "file") {
      try {
        const fileStats = await lstat(rawPath);
        if (fileStats.isFile() && !fileStats.isSymbolicLink() && fileStats.size > 0) {
          const createdDate =
            Number.isFinite(fileStats.birthtimeMs) && fileStats.birthtimeMs > 0
              ? new Date(fileStats.birthtimeMs)
              : new Date(fileStats.mtimeMs);
          return {
            sourceKind: "raw",
            sourcePath: rawPath,
            createdAt: createdDate.toISOString(),
            byteSize: fileStats.size,
          };
        }
      } catch {
        // Check Windows segment directory below if raw.mp4 is absent
      }
    }

    const winPartsDir = join(stagingDir, "win-parts");
    if ((await probeRealDirUnderParent(winPartsDir)) === "dir") {
      try {
        const partFiles = (await readdir(winPartsDir))
          .filter((name) => /^part-\d+\.mp4$/i.test(name))
          .toSorted();
        let totalBytes = 0;
        let earliestMs = Number.POSITIVE_INFINITY;
        for (const fileName of partFiles) {
          const partPath = join(winPartsDir, fileName);
          if ((await probeRegularFileUnderParent(partPath)) !== "file") {
            continue;
          }
          try {
            const st = await lstat(partPath);
            if (!st.isFile() || st.isSymbolicLink() || st.size <= 0) continue;
            totalBytes += st.size;
            const ts =
              Number.isFinite(st.birthtimeMs) && st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
            if (ts < earliestMs) {
              earliestMs = ts;
            }
          } catch {
            // Skip unreadable segment entry
          }
        }
        if (totalBytes > 0) {
          const createdDate = Number.isFinite(earliestMs) ? new Date(earliestMs) : new Date();
          return {
            sourceKind: "win-parts",
            sourcePath: winPartsDir,
            createdAt: createdDate.toISOString(),
            byteSize: totalBytes,
          };
        }
      } catch {
        // Ignore staging dirs without valid raw.mp4 or win-parts segments
      }
    }

    return null;
  }

  async resolveRecoverableStagingSource(
    stagingId: string,
  ): Promise<ValidatedRecoverableStagingSource | null> {
    if (!isSafeItemId(stagingId)) return null;
    if ((await this.probeStagingRoot()) !== "dir") {
      return null;
    }
    const entryLower = stagingId.toLowerCase();
    if (this.discardedStagingIds.has(entryLower)) {
      return null;
    }
    const stagingDir = join(this.getStagingRootDir(), stagingId);
    if ((await probeRealDirUnderParent(stagingDir)) !== "dir") {
      return null;
    }
    const inDirMarker = await probeDiscardMarker(
      join(stagingDir, DISCARDED_STAGING_MARKER),
      this.lstatFn,
    );
    const siblingMarker = await probeDiscardMarker(
      this.getSiblingDiscardedMarkerPath(entryLower),
      this.lstatFn,
    );
    if (
      inDirMarker === "present" ||
      siblingMarker === "present" ||
      inDirMarker === "unreadable-io" ||
      siblingMarker === "unreadable-io"
    ) {
      return null;
    }
    if ((await probeFilePresence(join(stagingDir, ".recovered-partial"))) !== "missing") {
      return null;
    }
    const inspected = await this.inspectRecoverableStagingDir(stagingDir);
    if (!inspected) {
      return null;
    }
    const candidateTelemetry = join(stagingDir, "telemetry.jsonl");
    const telemetryPath =
      (await probeRegularFileUnderParent(candidateTelemetry)) === "file"
        ? candidateTelemetry
        : null;
    return {
      stagingId,
      stagingDir,
      sourceKind: inspected.sourceKind,
      sourcePath: inspected.sourcePath,
      telemetryPath,
    };
  }

  async listRecoverableStagingDirs(
    activeStagingIds?: ReadonlySet<string>,
  ): Promise<readonly RecoverableRecordingInfo[]> {
    if ((await this.probeStagingRoot()) !== "dir") {
      return [];
    }
    const stagingRoot = this.getStagingRootDir();
    let entries: string[];
    try {
      entries = await readdir(stagingRoot);
    } catch {
      return [];
    }

    const excludedLower = activeStagingIds
      ? new Set(Array.from(activeStagingIds, (id) => id.toLowerCase()))
      : null;
    const results: RecoverableRecordingInfo[] = [];
    let discardedSetChanged = false;
    for (const entry of entries) {
      if (!isSafeItemId(entry)) continue;
      const entryLower = entry.toLowerCase();
      if (excludedLower?.has(entryLower)) continue;

      const stagingDir = join(stagingRoot, entry);
      const siblingMarkerPath = this.getSiblingDiscardedMarkerPath(entryLower);
      const stagingDirKind = await probeRealDirUnderParent(stagingDir);
      const inDirMarker =
        stagingDirKind === "dir"
          ? await probeDiscardMarker(join(stagingDir, DISCARDED_STAGING_MARKER), this.lstatFn)
          : "missing";
      const siblingMarker = await probeDiscardMarker(siblingMarkerPath, this.lstatFn);
      if (
        this.discardedStagingIds.has(entryLower) ||
        inDirMarker === "present" ||
        siblingMarker === "present"
      ) {
        const removed = await this.removeDiscardedStagingDir(stagingDir);
        if (removed) {
          await rm(siblingMarkerPath, { force: true }).catch(() => undefined);
          if (this.discardedStagingIds.delete(entryLower)) {
            discardedSetChanged = true;
          }
        }
        continue;
      }
      if (inDirMarker === "unreadable-io" || siblingMarker === "unreadable-io") {
        // Transient lstat/IO error probing discard marker: suppress from recovery listing WITHOUT
        // deleting the directory so neither discarded footage resurrects nor valid footage is lost.
        continue;
      }
      if (stagingDirKind !== "dir") {
        continue;
      }
      if ((await probeFilePresence(join(stagingDir, ".recovered-partial"))) !== "missing") {
        continue;
      }
      const inspected = await this.inspectRecoverableStagingDir(stagingDir);
      if (inspected) {
        results.push({
          id: entry,
          stagingPath: inspected.sourcePath,
          createdAt: inspected.createdAt,
          byteSize: inspected.byteSize,
        });
      }
    }

    if (discardedSetChanged && this.canPersistIndexNow()) {
      await this.persistIndex().catch(() => undefined);
    }
    results.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    return results;
  }

  isStagingQuarantined(stagingId: string): boolean {
    if (!isSafeItemId(stagingId)) return false;
    const markerPath = join(this.getStagingRootDir(), stagingId, ".recovered-partial");
    try {
      accessSync(markerPath, fsConstants.R_OK);
      return true;
    } catch (error) {
      return getErrnoCode(error) !== "ENOENT";
    }
  }

  async stagingSessionExists(stagingId: string): Promise<boolean> {
    if (!isSafeItemId(stagingId)) return false;
    const dirPath = join(this.getStagingRootDir(), stagingId);
    return (await probeFilePresence(dirPath)) !== "missing";
  }

  async hasRecoverableStagingMedia(stagingId: string): Promise<boolean> {
    if (!isSafeItemId(stagingId)) return false;
    const rootKind = await this.probeStagingRoot();
    if (rootKind === "unreadable") return true;
    if (rootKind !== "dir") return false;
    const stagingDir = join(this.getStagingRootDir(), stagingId);
    const stagingDirKind = await probeRealDirUnderParent(stagingDir);
    if (stagingDirKind === "unreadable") return true;
    if (stagingDirKind !== "dir") return false;

    const rawPath = join(stagingDir, "raw.mp4");
    const rawKind = await probeRegularFileUnderParent(rawPath);
    if (rawKind === "unreadable") return true;
    if (rawKind === "file") {
      try {
        const rawStats = await lstat(rawPath);
        if (rawStats.isFile() && !rawStats.isSymbolicLink() && rawStats.size > 0) {
          return true;
        }
      } catch (error) {
        if (getErrnoCode(error) !== "ENOENT") {
          // Fail closed on EBUSY/EPERM/EACCES so locked non-empty media is never auto-deleted.
          return true;
        }
      }
    }
    const winPartsDir = join(stagingDir, "win-parts");
    const winPartsKind = await probeRealDirUnderParent(winPartsDir);
    if (winPartsKind === "unreadable") return true;
    if (winPartsKind !== "dir") return false;
    try {
      const partFiles = (await readdir(winPartsDir)).filter((name) =>
        /^part-\d+\.mp4$/i.test(name),
      );
      for (const fileName of partFiles) {
        const partPath = join(winPartsDir, fileName);
        const partKind = await probeRegularFileUnderParent(partPath);
        if (partKind === "unreadable") return true;
        if (partKind !== "file") continue;
        try {
          const st = await lstat(partPath);
          if (st.isFile() && !st.isSymbolicLink() && st.size > 0) {
            return true;
          }
        } catch (error) {
          if (getErrnoCode(error) !== "ENOENT") {
            return true;
          }
        }
      }
    } catch (error) {
      if (getErrnoCode(error) !== "ENOENT") {
        return true;
      }
    }
    return false;
  }

  async markStagingDiscarded(stagingId: string): Promise<boolean> {
    if (!isSafeItemId(stagingId)) return false;
    const lowerId = stagingId.toLowerCase();
    this.discardedStagingIds.add(lowerId);
    const rootIsGenuineDir = (await this.probeStagingRoot()) === "dir";
    const dirPath = join(this.getStagingRootDir(), stagingId);
    let inDirPersisted = false;
    if (rootIsGenuineDir && (await probeRealDirUnderParent(dirPath)) === "dir") {
      const markerPath = join(dirPath, DISCARDED_STAGING_MARKER);
      inDirPersisted = await writeStagingMarkerSafely(markerPath, "discarded\n");
    }
    // Also persist a sibling marker inside `.staging/` so discard intent still survives restarts
    // even when BOTH `<stagingDir>/.discarded` AND `index.json` fail to write.
    let siblingPersisted = false;
    if (rootIsGenuineDir) {
      const siblingMarkerPath = this.getSiblingDiscardedMarkerPath(lowerId);
      siblingPersisted = await writeStagingMarkerSafely(siblingMarkerPath, "discarded\n");
    }
    let indexPersisted = false;
    if (this.canPersistIndexNow()) {
      indexPersisted = await this.persistIndex()
        .then(() => true)
        .catch(() => false);
    }
    return inDirPersisted || siblingPersisted || indexPersisted;
  }

  private recordStagingDiscardStatus(
    stagingId: string,
    status: DiscardStagingStatus,
  ): DiscardStagingStatus {
    this.stagingDiscardSeq += 1;
    this.lastStagingDiscardStatuses.set(stagingId.toLowerCase(), {
      seq: this.stagingDiscardSeq,
      status,
    });
    return status;
  }

  async discardStagingSessionWithStatus(
    stagingId: string,
    options: { readonly allowQuarantined?: boolean } = {},
  ): Promise<DiscardStagingStatus> {
    if (!isSafeItemId(stagingId)) return "failed";
    const lowerId = stagingId.toLowerCase();
    const rootKind = await this.probeStagingRoot();
    if (rootKind === "missing") {
      if (this.discardedStagingIds.delete(lowerId) && this.canPersistIndexNow()) {
        await this.persistIndex().catch(() => undefined);
      }
      return this.recordStagingDiscardStatus(stagingId, "missing");
    }
    if (rootKind === "unreadable") {
      const persisted = await this.markStagingDiscarded(stagingId);
      return this.recordStagingDiscardStatus(stagingId, persisted ? "persisted" : "failed");
    }
    if (rootKind !== "dir") {
      // Refuse to traverse or delete inside a symlinked/non-directory `.staging` root.
      return this.recordStagingDiscardStatus(stagingId, "failed");
    }
    const dirPath = join(this.getStagingRootDir(), stagingId);
    const dirKind = await probeRealDirUnderParent(dirPath);
    if (dirKind === "missing") {
      await unlink(this.getSiblingDiscardedMarkerPath(lowerId)).catch(() => undefined);
      if (this.discardedStagingIds.delete(lowerId) && this.canPersistIndexNow()) {
        await this.persistIndex().catch(() => undefined);
      }
      return this.recordStagingDiscardStatus(stagingId, "missing");
    }
    if (dirKind === "unreadable") {
      // Transient EIO/EACCES probing dirPath: NEVER erase persistent discard tracking!
      const persisted = await this.markStagingDiscarded(stagingId);
      return this.recordStagingDiscardStatus(stagingId, persisted ? "persisted" : "failed");
    }
    if (!options.allowQuarantined && dirKind === "dir") {
      const markerPresence = await probeFilePresence(join(dirPath, ".recovered-partial"));
      if (markerPresence === "exists") {
        return this.recordStagingDiscardStatus(stagingId, "persisted");
      }
      if (markerPresence === "unreadable") {
        return this.recordStagingDiscardStatus(stagingId, "failed");
      }
    }
    const removed = await this.removeDiscardedStagingDir(dirPath);
    if (removed) {
      await unlink(this.getSiblingDiscardedMarkerPath(lowerId)).catch(() => undefined);
      if (this.discardedStagingIds.delete(lowerId) && this.canPersistIndexNow()) {
        await this.persistIndex().catch(() => undefined);
      }
      return this.recordStagingDiscardStatus(stagingId, "deleted");
    }
    // Mark discarded in memory, on disk, sibling marker, and index.json so explicitly discarded
    // footage never resurfaces in listRecoverableStagingDirs() even under EBUSY/EPERM/EACCES.
    const persisted = await this.markStagingDiscarded(stagingId);
    if (persisted) {
      return this.recordStagingDiscardStatus(stagingId, "persisted");
    }
    if (dirKind === "dir") {
      // Last-resort fallback (e.g. ENOSPC blocking all writeFile calls): rename the real staging
      // directory to a dot-prefixed `.discarded-dir-*` name so it is excluded from recovery and
      // reaped by cleanupDiscardedStagingDirs() on next startup.
      const hiddenPath = this.getHiddenDiscardedStagingDirPath(stagingId);
      if ((await probePathLstat(hiddenPath)) === "missing") {
        const hidden = await rename(dirPath, hiddenPath)
          .then(() => true)
          .catch(() => false);
        if (hidden) {
          return this.recordStagingDiscardStatus(stagingId, "persisted");
        }
      }
    }
    return this.recordStagingDiscardStatus(stagingId, "failed");
  }

  async discardStagingSession(
    stagingId: string,
    options: { readonly allowQuarantined?: boolean } = {},
  ): Promise<boolean> {
    return (await this.discardStagingSessionWithStatus(stagingId, options)) === "deleted";
  }

  /**
   * Moves a partially recovered staging directory out of `.staging/` into `.staging-quarantine/`
   * so damaged raw segments stay preserved on disk without re-appearing in the recovery list.
   * Falls back to placing a `.recovered-partial` marker in-place if the directory cannot be moved.
   */
  async quarantineStagingSession(stagingId: string): Promise<string | null> {
    if (!isSafeItemId(stagingId)) return null;
    if ((await this.probeStagingRoot()) !== "dir") {
      return null;
    }
    const sourceDir = join(this.getStagingRootDir(), stagingId);
    if ((await probeRealDirUnderParent(sourceDir)) !== "dir") {
      return null;
    }
    const quarantineRoot = this.getStagingQuarantineRootDir();
    try {
      await mkdir(quarantineRoot, { recursive: true });
      let targetDir = join(quarantineRoot, stagingId);
      if (await pathExists(targetDir)) {
        targetDir = join(quarantineRoot, `${stagingId}-${Date.now()}`);
      }
      await rename(sourceDir, targetDir);
      return targetDir;
    } catch {
      const markerWritten = await writeStagingMarkerSafely(
        join(sourceDir, ".recovered-partial"),
        new Date().toISOString(),
      );
      return markerWritten ? sourceDir : null;
    }
  }

  private isItemProtectedFromRetention(
    itemId: string,
    protectedItemIds?: ReadonlySet<string>,
  ): boolean {
    return (
      this.getItemRefCount(itemId) > 0 ||
      this.itemLocks.has(itemId) ||
      Boolean(protectedItemIds?.has(itemId))
    );
  }

  private collectImagePruneIds(protectedItemIds?: ReadonlySet<string>): Set<string> {
    const images = Array.from(this.items.values())
      .filter((item) => !isVideoAsset(item))
      .toSorted(compareItemsNewestFirst);
    const cutoffMs = this.now() - this.maxAgeMs;
    const toRemove = new Set<string>();

    for (const item of images) {
      if (item.starred || this.isItemProtectedFromRetention(item.id, protectedItemIds)) {
        continue;
      }
      const createdMs = Date.parse(item.createdAt);
      if (Number.isFinite(createdMs) && createdMs < cutoffMs) {
        toRemove.add(item.id);
      }
    }

    let remainingCount = images.length - toRemove.size;
    if (remainingCount > this.maxItems) {
      for (let i = images.length - 1; i >= 0 && remainingCount > this.maxItems; i -= 1) {
        const item = images[i];
        if (
          !item ||
          item.starred ||
          this.isItemProtectedFromRetention(item.id, protectedItemIds) ||
          toRemove.has(item.id)
        ) {
          continue;
        }
        toRemove.add(item.id);
        remainingCount -= 1;
      }
    }

    return toRemove;
  }

  private collectRecordingPruneIds(
    maxAgeMs: number,
    targetBytes: number,
    protectedItemIds?: ReadonlySet<string>,
  ): { readonly toRemove: Set<string>; readonly freedBytes: number } {
    const nonStarredRecordings = Array.from(this.items.values())
      .filter((item) => isVideoAsset(item) && !item.starred)
      .toSorted(compareItemsLruOldestFirst);

    const cutoffMs = this.now() - maxAgeMs;
    const toRemove = new Set<string>();
    let freedBytes = 0;

    // 1) Age-based expiration for non-starred unlocked recordings
    for (const item of nonStarredRecordings) {
      if (this.isItemProtectedFromRetention(item.id, protectedItemIds)) continue;
      const createdMs = Date.parse(item.createdAt);
      if (Number.isFinite(createdMs) && createdMs < cutoffMs) {
        toRemove.add(item.id);
        freedBytes += Math.max(0, item.byteSize);
      }
    }

    // 2) Size-based LRU eviction for remaining non-starred recordings
    let remainingBytes = 0;
    for (const item of nonStarredRecordings) {
      if (!toRemove.has(item.id)) {
        remainingBytes += Math.max(0, item.byteSize);
      }
    }

    if (remainingBytes > targetBytes) {
      for (const item of nonStarredRecordings) {
        if (remainingBytes <= targetBytes) break;
        if (toRemove.has(item.id) || this.isItemProtectedFromRetention(item.id, protectedItemIds)) {
          continue;
        }
        toRemove.add(item.id);
        const itemSize = Math.max(0, item.byteSize);
        remainingBytes = Math.max(0, remainingBytes - itemSize);
        freedBytes += itemSize;
      }
    }

    return { toRemove, freedBytes };
  }

  private evictRetentionFromMemory(
    protectedItemIds?: ReadonlySet<string>,
  ): readonly EvictedItemSnapshot[] {
    const toRemove = this.collectImagePruneIds(protectedItemIds);
    const { toRemove: recordingIds } = this.collectRecordingPruneIds(
      this.recordingMaxAgeMs,
      this.recordingMaxBytes,
      protectedItemIds,
    );
    for (const id of recordingIds) {
      toRemove.add(id);
    }
    if (toRemove.size === 0) {
      return [];
    }
    return this.evictItemsFromMemory(toRemove);
  }

  private evictItemsFromMemory(itemIds: ReadonlySet<string>): readonly EvictedItemSnapshot[] {
    const snapshots: EvictedItemSnapshot[] = [];
    for (const itemId of itemIds) {
      const item = this.items.get(itemId);
      if (!item) continue;
      snapshots.push({
        id: itemId,
        item,
        exportedVariant: this.exportedVariants.get(itemId),
        exportedVariantTimestamp: this.exportedVariantTimestamps.get(itemId),
        exportedPreset: this.exportedPresets.get(itemId),
        exportedDocumentDigest: this.exportedDocumentDigests.get(itemId),
        exportedFileHash: this.exportedFileHashes.get(itemId),
        invalidatedExport: this.invalidatedExports.get(itemId),
        unknownCommit: this.unknownCommitItems.has(itemId),
      });
      this.items.delete(itemId);
      this.exportedVariants.delete(itemId);
      this.exportedVariantTimestamps.delete(itemId);
      this.exportedPresets.delete(itemId);
      this.exportedDocumentDigests.delete(itemId);
      this.exportedFileHashes.delete(itemId);
      this.invalidatedExports.delete(itemId);
      this.unknownCommitItems.delete(itemId);
    }
    return snapshots;
  }

  private restoreEvictedItemsToMemory(snapshots: readonly EvictedItemSnapshot[]): void {
    for (const snap of snapshots) {
      this.items.set(snap.id, snap.item);
      if (snap.exportedVariant !== undefined) {
        this.exportedVariants.set(snap.id, snap.exportedVariant);
      }
      if (snap.exportedVariantTimestamp !== undefined) {
        this.exportedVariantTimestamps.set(snap.id, snap.exportedVariantTimestamp);
      }
      if (snap.exportedPreset !== undefined) {
        this.exportedPresets.set(snap.id, snap.exportedPreset);
      }
      if (snap.exportedDocumentDigest !== undefined) {
        this.exportedDocumentDigests.set(snap.id, snap.exportedDocumentDigest);
      }
      if (snap.exportedFileHash !== undefined) {
        this.exportedFileHashes.set(snap.id, snap.exportedFileHash);
      }
      if (snap.invalidatedExport !== undefined) {
        this.invalidatedExports.set(snap.id, snap.invalidatedExport);
      }
      if (snap.unknownCommit) {
        this.unknownCommitItems.add(snap.id);
      }
    }
  }

  private async deleteEvictedItemDirs(itemIds: ReadonlySet<string>): Promise<void> {
    const deletions: Promise<void>[] = [];
    for (const itemId of itemIds) {
      deletions.push(
        rm(this.getItemDir(itemId), { recursive: true, force: true }).catch(() => undefined),
      );
    }
    await Promise.all(deletions);
  }

  private async writeCurrentIndexToDisk(): Promise<void> {
    if (this.indexLoadFailed || this.indexInitInFlight) {
      throw new Error("索引文件尚未成功加载，拒绝覆盖 index.json");
    }
    const baseDir = this.getBaseDir();
    await mkdir(baseDir, { recursive: true });
    const exportedVariantsObj: Record<string, string> = {};
    for (const [id, fileName] of this.exportedVariants.entries()) {
      if (this.items.has(id)) {
        exportedVariantsObj[id] = fileName;
      }
    }
    const exportedVariantTimestampsObj: Record<string, number> = {};
    for (const [id, ts] of this.exportedVariantTimestamps.entries()) {
      if (this.items.has(id)) {
        exportedVariantTimestampsObj[id] = ts;
      }
    }
    const exportedPresetsObj: Record<string, VideoExportPreset> = {};
    for (const [id, preset] of this.exportedPresets.entries()) {
      if (this.items.has(id)) {
        exportedPresetsObj[id] = preset;
      }
    }
    const exportedDocumentDigestsObj: Record<string, string> = {};
    for (const [id, digest] of this.exportedDocumentDigests.entries()) {
      if (this.items.has(id)) {
        exportedDocumentDigestsObj[id] = digest;
      }
    }
    const exportedFileHashesObj: Record<string, string> = {};
    for (const [id, fileHash] of this.exportedFileHashes.entries()) {
      if (this.items.has(id)) {
        exportedFileHashesObj[id] = fileHash;
      }
    }
    const invalidatedExportsObj: Record<string, number> = {};
    for (const [id, ts] of this.invalidatedExports.entries()) {
      if (this.items.has(id)) {
        invalidatedExportsObj[id] = ts;
      }
    }
    const unknownCommitList: string[] = [];
    for (const id of this.unknownCommitItems) {
      if (this.items.has(id)) {
        unknownCommitList.push(id);
      }
    }
    const payload: LibraryIndexFileV2 = {
      version: 2,
      items: Array.from(this.items.values()).toSorted(compareItemsNewestFirst),
      ...(Object.keys(exportedVariantsObj).length > 0
        ? { exportedVariants: exportedVariantsObj }
        : {}),
      ...(Object.keys(exportedVariantTimestampsObj).length > 0
        ? { exportedVariantTimestamps: exportedVariantTimestampsObj }
        : {}),
      ...(Object.keys(exportedPresetsObj).length > 0
        ? { exportedPresets: exportedPresetsObj }
        : {}),
      ...(Object.keys(exportedDocumentDigestsObj).length > 0
        ? { exportedDocumentDigests: exportedDocumentDigestsObj }
        : {}),
      ...(Object.keys(exportedFileHashesObj).length > 0
        ? { exportedFileHashes: exportedFileHashesObj }
        : {}),
      ...(Object.keys(invalidatedExportsObj).length > 0
        ? { invalidatedExports: invalidatedExportsObj }
        : {}),
      ...(unknownCommitList.length > 0 ? { unknownCommitItems: unknownCommitList } : {}),
      ...(this.discardedStagingIds.size > 0
        ? { discardedStagingIds: Array.from(this.discardedStagingIds).toSorted() }
        : {}),
    };
    const indexPath = this.getIndexPath();
    await writeFileAtomic(indexPath, JSON.stringify(payload, null, 2));
  }

  private runIndexTransaction<T>(
    mutate: () => T,
    options?: {
      readonly skipPersist?: (result: T) => boolean;
      readonly rollback?: (result: T) => void;
    },
  ): Promise<T> {
    const run = async (): Promise<T> => {
      if (this.indexLoadFailed || this.indexInitInFlight) {
        throw new Error("索引文件尚未成功加载，拒绝覆盖 index.json");
      }
      const result = mutate();
      if (options?.skipPersist?.(result)) {
        return result;
      }
      try {
        this.inIndexTransaction = true;
        await this.persistIndex();
      } catch (error) {
        options?.rollback?.(result);
        throw error;
      } finally {
        this.inIndexTransaction = false;
      }
      return result;
    };
    const next = this.writeQueue.then(run, run);
    this.writeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private persistIndex(): Promise<void> {
    if (this.inIndexTransaction) {
      return this.writeCurrentIndexToDisk();
    }
    const run = (): Promise<void> => this.writeCurrentIndexToDisk();
    const next = this.writeQueue.then(run, run);
    this.writeQueue = next.catch(() => undefined);
    return next;
  }
}
