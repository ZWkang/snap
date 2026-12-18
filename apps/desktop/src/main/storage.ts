import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  statfs,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EMPTY_VIDEO_TELEMETRY,
  RECORDING_LIMITS,
  createSnapDocument,
  createVideoProjectDocument,
  hasVideoEdits,
  isVideoAsset,
  migrateVideoDocumentToV2,
  normalizeMediaKind,
  parseVideoTelemetryJsonl,
  setDocumentBackdrop,
  type MediaKind,
  type SnapDocument,
  type SnapDocumentSource,
  type VideoExportPreset,
  type VideoProjectDocument,
  type VideoProjectSource,
  type VideoTelemetryData,
} from "@snap/core";
import type {
  CaptureItemSummary,
  PruneRecordingsOptions,
  RecoverableRecordingInfo,
  StorageQuotaStats,
} from "../shared/ipc";
import type { MediaFileResolver, MediaVariant } from "./protocol-core";
import { ExportedVariantStore } from "./storage/exports";
import {
  cleanupUnknownEvidenceBackups,
  getErrnoCode,
  markUnknownEvidencePending,
  moveOrCopyFile,
  needsPhysicalToLogicalScaleFix,
  normalizeExportExtension,
  pathExists,
  probeDiscardMarker,
  probeFilePresence,
  probeRealDirUnderParent,
  readDiskMarkerTimestamp,
  readExportedInvalidationState,
  readPngDimensions,
  recoverOrCleanExportedBackups,
  resolveEffectiveInvalidation,
  restoreBackupFile,
  scaleSnapDocumentToLogical,
  writeFileAtomic,
  type BackupRecoveryOutcome,
  type ExportedInvalidationState,
  type IndexExportedState,
  type PathLstatKind,
} from "./storage/fs-safety";
import {
  DEFAULT_MAX_AGE_DAYS,
  DEFAULT_MAX_ITEMS,
  EXPORTED_INVALIDATED_MARKER,
  MS_PER_DAY,
  PROTECTED_STARRED_MARKER,
  applyItemUrls,
  buildFallbackDocument,
  buildFallbackVideoDocument,
  buildImageUrl,
  buildPosterUrl,
  buildRawImageUrl,
  clearLoadedIndexState,
  compareItemsLruOldestFirst,
  compareItemsNewestFirst,
  computeFileSha256,
  computeHasAnnotations,
  computeVideoDocumentDigest,
  createEmptyLoadedIndexState,
  isSafeItemId,
  isValidSnapDocument,
  isValidVideoProjectDocument,
  matchesSearchQuery,
  nextTimestamp,
  parseIndexEntries,
  resolveVideoMediaUrl,
  type CaptureLibraryStoreOptions,
  type CreateCaptureItemInput,
  type CreateVideoItemInput,
  type DiscardStagingStatus,
  type DiskSpaceStatus,
  type EvictedItemSnapshot,
  type LibraryIndexFileV2,
  type LoadedIndexState,
  type PruneRecordingsResult,
  type RecordExportedVariantOptions,
  type RecordExportedVariantResult,
  type StagingSessionPaths,
  type StatFsResult,
  type ValidatedRecoverableStagingSource,
} from "./storage/schema";
import { StagingSessionStore } from "./storage/staging";

export {
  computeFileSha256,
  computeVideoDocumentDigest,
  isValidVideoProjectDocument,
  probeDiscardMarker,
  type CaptureLibraryStoreOptions,
  type CreateCaptureItemInput,
  type CreateVideoItemInput,
  type DiscardStagingStatus,
  type DiskSpaceStatus,
  type PruneRecordingsResult,
  type RecordExportedVariantOptions,
  type RecordExportedVariantResult,
  type StagingSessionPaths,
  type StatFsResult,
  type ValidatedRecoverableStagingSource,
};

export class CaptureLibraryStore implements MediaFileResolver {
  private readonly baseDirOption: string | (() => string) | null;
  private maxAgeDays: number;
  private maxAgeMs: number;
  private maxItems: number;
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
  private readonly stagingStore: StagingSessionStore;
  private readonly exportStore: ExportedVariantStore;

  constructor(options: CaptureLibraryStoreOptions = {}) {
    this.baseDirOption = options.baseDir ?? null;
    const resolvedMaxAgeDays =
      options.maxAgeDays !== undefined && Number.isFinite(options.maxAgeDays)
        ? Math.max(0, Math.round(options.maxAgeDays))
        : DEFAULT_MAX_AGE_DAYS;
    this.maxAgeDays = resolvedMaxAgeDays;
    this.maxAgeMs = resolvedMaxAgeDays > 0 ? resolvedMaxAgeDays * MS_PER_DAY : 0;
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
    this.stagingStore = new StagingSessionStore({
      getStagingRootDir: () => this.getStagingRootDir(),
      getStagingQuarantineRootDir: () => this.getStagingQuarantineRootDir(),
      probeStagingRoot: () => this.probeStagingRoot(),
      discardedStagingIds: this.discardedStagingIds,
      lastStagingDiscardStatuses: this.lastStagingDiscardStatuses,
      nextStagingDiscardSeq: () => {
        this.stagingDiscardSeq += 1;
        return this.stagingDiscardSeq;
      },
      lstatFn: this.lstatFn,
      canPersistIndexNow: () => this.canPersistIndexNow(),
      persistIndex: () => this.persistIndex(),
    });
    this.exportStore = new ExportedVariantStore({
      items: this.items,
      exportedVariants: this.exportedVariants,
      exportedVariantTimestamps: this.exportedVariantTimestamps,
      exportedPresets: this.exportedPresets,
      exportedDocumentDigests: this.exportedDocumentDigests,
      exportedFileHashes: this.exportedFileHashes,
      invalidatedExports: this.invalidatedExports,
      unknownCommitItems: this.unknownCommitItems,
      getItemDir: (itemId) => this.getItemDir(itemId),
      getIndexExportedState: (itemId) => this.getIndexExportedState(itemId),
      now: this.now,
      runWithItemLock: (itemId, fn, lockToken) => this.runWithItemLock(itemId, fn, lockToken),
      runIndexTransaction: (mutate, opts) => this.runIndexTransaction(mutate, opts),
      persistIndex: () => this.persistIndex(),
    });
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

  async prepareExportTargetForOverwrite(
    itemId: string,
    targetPath: string,
    lockToken?: symbol,
  ): Promise<void> {
    return this.exportStore.prepareExportTargetForOverwrite(itemId, targetPath, lockToken);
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
    const baseDoc = createSnapDocument(id, source, nowIso);
    const initialDoc =
      input.defaultFramePreset && input.defaultFramePreset !== "none"
        ? setDocumentBackdrop(baseDoc, input.defaultFramePreset)
        : baseDoc;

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
      const { ocrText: _clearedOcrText, ...existingWithoutOcr } = existing;
      const updated = applyItemUrls(
        {
          ...existingWithoutOcr,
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
          telemetry.marks.length > 0 ||
          (telemetry.keystrokes?.length ?? 0) > 0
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
    return this.exportStore.recordExportedVariant(itemId, sourcePath, options);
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
    return this.exportStore.invalidateExportedVariant(itemId, options);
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
    return this.exportStore.getPrimaryMediaFilePath(itemId, lockToken);
  }

  async getTrustedSavedPath(itemId: string, lockToken?: symbol): Promise<string | null> {
    return this.exportStore.getTrustedSavedPath(itemId, lockToken);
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
    return this.exportStore.resolveExportedFilePath(itemId, lockToken);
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
      imageRetentionDays: this.maxAgeDays,
      imageRetentionMaxItems: this.maxItems,
      recordingCount,
      recordingBytes,
      recordingQuotaBytes: this.recordingMaxBytes,
      recordingRetentionDays: this.recordingMaxAgeDays,
      diskFreeBytes: disk.freeBytes,
      diskLowWarning: disk.lowSpaceWarning,
    };
  }

  /**
   * Synchronously configures non-starred screenshot retention policy before `init()` runs
   * so startup eviction honors persisted user preferences instead of defaults.
   */
  configureImageRetentionPolicy(policy: {
    readonly maxAgeDays?: number;
    readonly maxItems?: number;
  }): void {
    if (policy.maxAgeDays !== undefined && Number.isFinite(policy.maxAgeDays)) {
      const nextDays = Math.max(0, Math.round(policy.maxAgeDays));
      this.maxAgeDays = nextDays;
      this.maxAgeMs = nextDays > 0 ? nextDays * MS_PER_DAY : 0;
    }
    if (policy.maxItems !== undefined && Number.isFinite(policy.maxItems)) {
      this.maxItems = Math.max(1, Math.round(policy.maxItems));
    }
  }

  /**
   * Updates non-starred screenshot retention policy at runtime (`maxAgeDays === 0` disables age eviction)
   * and immediately prunes items that exceed the new policy.
   */
  async updateImageRetentionPolicy(policy: {
    readonly maxAgeDays?: number;
    readonly maxItems?: number;
  }): Promise<{ readonly removedCount: number; readonly removedIds: readonly string[] }> {
    let changed = false;
    if (policy.maxAgeDays !== undefined && Number.isFinite(policy.maxAgeDays)) {
      const nextDays = Math.max(0, Math.round(policy.maxAgeDays));
      if (nextDays !== this.maxAgeDays) {
        this.maxAgeDays = nextDays;
        this.maxAgeMs = nextDays > 0 ? nextDays * MS_PER_DAY : 0;
        changed = true;
      }
    }
    if (policy.maxItems !== undefined && Number.isFinite(policy.maxItems)) {
      const nextMax = Math.max(1, Math.round(policy.maxItems));
      if (nextMax !== this.maxItems) {
        this.maxItems = nextMax;
        changed = true;
      }
    }
    if (!changed || !this.canPersistIndexNow()) {
      return { removedCount: 0, removedIds: [] };
    }
    const { evictedIds } = await this.runIndexTransaction(
      () => {
        const toRemove = this.collectImagePruneIds();
        const evicted = toRemove.size > 0 ? this.evictItemsFromMemory(toRemove) : [];
        return { evictedIds: toRemove, evicted };
      },
      {
        skipPersist: (plan) => plan.evictedIds.size === 0,
        rollback: (plan) => {
          this.restoreEvictedItemsToMemory(plan.evicted);
        },
      },
    );
    if (evictedIds.size > 0) {
      await this.deleteEvictedItemDirs(evictedIds);
    }
    const removedIds = Array.from(evictedIds);
    return { removedCount: removedIds.length, removedIds };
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
    return this.stagingStore.createStagingSession(sessionId);
  }

  getStagingDir(stagingId: string): string | null {
    return this.stagingStore.getStagingDir(stagingId);
  }

  private async cleanupDiscardedStagingDirs(): Promise<boolean> {
    return this.stagingStore.cleanupDiscardedStagingDirs();
  }

  async resolveRecoverableStagingSource(
    stagingId: string,
  ): Promise<ValidatedRecoverableStagingSource | null> {
    return this.stagingStore.resolveRecoverableStagingSource(stagingId);
  }

  async listRecoverableStagingDirs(
    activeStagingIds?: ReadonlySet<string>,
  ): Promise<readonly RecoverableRecordingInfo[]> {
    return this.stagingStore.listRecoverableStagingDirs(activeStagingIds);
  }

  isStagingQuarantined(stagingId: string): boolean {
    return this.stagingStore.isStagingQuarantined(stagingId);
  }

  async stagingSessionExists(stagingId: string): Promise<boolean> {
    return this.stagingStore.stagingSessionExists(stagingId);
  }

  async hasRecoverableStagingMedia(stagingId: string): Promise<boolean> {
    return this.stagingStore.hasRecoverableStagingMedia(stagingId);
  }

  async markStagingDiscarded(stagingId: string): Promise<boolean> {
    return this.stagingStore.markStagingDiscarded(stagingId);
  }

  async discardStagingSessionWithStatus(
    stagingId: string,
    options: { readonly allowQuarantined?: boolean } = {},
  ): Promise<DiscardStagingStatus> {
    return this.stagingStore.discardStagingSessionWithStatus(stagingId, options);
  }

  async discardStagingSession(
    stagingId: string,
    options: { readonly allowQuarantined?: boolean } = {},
  ): Promise<boolean> {
    return this.stagingStore.discardStagingSession(stagingId, options);
  }

  async quarantineStagingSession(stagingId: string): Promise<string | null> {
    return this.stagingStore.quarantineStagingSession(stagingId);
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
    const nonStarredImages = Array.from(this.items.values())
      .filter((item) => !isVideoAsset(item) && !item.starred)
      .toSorted(compareItemsLruOldestFirst);
    const toRemove = new Set<string>();

    if (this.maxAgeMs > 0) {
      const cutoffMs = this.now() - this.maxAgeMs;
      for (const item of nonStarredImages) {
        if (this.isItemProtectedFromRetention(item.id, protectedItemIds)) {
          continue;
        }
        const createdMs = Date.parse(item.createdAt);
        if (Number.isFinite(createdMs) && createdMs < cutoffMs) {
          toRemove.add(item.id);
        }
      }
    }

    let remainingNonStarredCount = nonStarredImages.length - toRemove.size;
    if (remainingNonStarredCount > this.maxItems) {
      for (
        let i = 0;
        i < nonStarredImages.length && remainingNonStarredCount > this.maxItems;
        i += 1
      ) {
        const item = nonStarredImages[i];
        if (
          !item ||
          this.isItemProtectedFromRetention(item.id, protectedItemIds) ||
          toRemove.has(item.id)
        ) {
          continue;
        }
        toRemove.add(item.id);
        remainingNonStarredCount -= 1;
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
