import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isVideoAsset, normalizeMediaKind, type VideoExportPreset } from "@snap/core";
import type { CaptureItemSummary } from "../../shared/ipc";
import {
  cleanupUnknownEvidenceBackups,
  formatExportedMarker,
  getErrnoCode,
  markUnknownEvidencePending,
  moveOrCopyFile,
  normalizeExportExtension,
  parseExportedInvalidationMarkerContent,
  probeFilePresence,
  readDiskMarkerTimestamp,
  readExportedInvalidationState,
  recoverOrCleanExportedBackups,
  resolveComparableFilePath,
  resolveEffectiveInvalidation,
  restoreBackupFile,
  writeFileAtomic,
  type BackupRecoveryOutcome,
  type ExportedInvalidationState,
  type IndexExportedState,
} from "./fs-safety";
import {
  EXPORTED_INVALIDATED_MARKER,
  SAFE_EXPORTED_FILENAME_PATTERN,
  applyItemUrls,
  computeFileSha256,
  isSafeItemId,
  nextTimestamp,
  type RecordExportedVariantOptions,
  type RecordExportedVariantResult,
} from "./schema";

export interface ExportedVariantStoreContext {
  readonly items: Map<string, CaptureItemSummary>;
  readonly exportedVariants: Map<string, string>;
  readonly exportedVariantTimestamps: Map<string, number>;
  readonly exportedPresets: Map<string, VideoExportPreset>;
  readonly exportedDocumentDigests: Map<string, string>;
  readonly exportedFileHashes: Map<string, string>;
  readonly invalidatedExports: Map<string, number>;
  readonly unknownCommitItems: Set<string>;
  getItemDir(itemId: string): string;
  getIndexExportedState(itemId: string): IndexExportedState | undefined;
  readonly now: () => number;
  runWithItemLock<T>(itemId: string, fn: () => Promise<T>, lockToken?: symbol): Promise<T>;
  runIndexTransaction<T>(
    mutate: () => T,
    options?: {
      readonly skipPersist?: (result: T) => boolean;
      readonly rollback?: (result: T) => void;
    },
  ): Promise<T>;
  persistIndex(): Promise<void>;
}

export class ExportedVariantStore {
  constructor(private readonly ctx: ExportedVariantStoreContext) {}

  async recoverItemBackupsLocked(
    itemId: string,
    options: { readonly skipRestoreForBaseNames?: ReadonlySet<string> } = {},
  ): Promise<BackupRecoveryOutcome> {
    const itemDir = this.ctx.getItemDir(itemId);
    const wasUnknownCommit = this.ctx.unknownCommitItems.has(itemId);
    const rawRecovery = await recoverOrCleanExportedBackups(itemDir, {
      indexKnown: !wasUnknownCommit,
      indexInvalidatedAt: this.ctx.invalidatedExports.get(itemId),
      indexCommittedTs: this.ctx.exportedVariantTimestamps.get(itemId),
      indexExported: this.ctx.getIndexExportedState(itemId),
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
            this.ctx.now(),
            rawRecovery.unknownCommitMaxTs,
            this.ctx.invalidatedExports.get(itemId) ?? 0,
            this.ctx.exportedVariantTimestamps.get(itemId) ?? 0,
            existingMarker.timestampMs,
          ) + 1;
        this.ctx.invalidatedExports.set(itemId, invTs);
        this.ctx.exportedVariants.delete(itemId);
        this.ctx.exportedVariantTimestamps.delete(itemId);
        this.ctx.exportedPresets.delete(itemId);
        this.ctx.exportedDocumentDigests.delete(itemId);
        this.ctx.exportedFileHashes.delete(itemId);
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
          indexPersisted = await this.ctx.persistIndex().then(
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
            this.ctx.unknownCommitItems.delete(itemId);
          }
          await this.ctx.persistIndex().catch(() => undefined);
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
              this.ctx.exportedVariants.set(itemId, diskState.preservedName);
              this.ctx.exportedVariantTimestamps.set(
                itemId,
                Math.max(
                  this.ctx.exportedVariantTimestamps.get(itemId) ?? 0,
                  diskState.timestampMs,
                ),
              );
            } else {
              const invTs =
                Math.max(
                  this.ctx.now(),
                  diskState.timestampMs,
                  this.ctx.invalidatedExports.get(itemId) ?? 0,
                  this.ctx.exportedVariantTimestamps.get(itemId) ?? 0,
                ) + 1;
              this.ctx.invalidatedExports.set(itemId, invTs);
              this.ctx.exportedVariants.delete(itemId);
              this.ctx.exportedVariantTimestamps.delete(itemId);
              this.ctx.exportedPresets.delete(itemId);
              this.ctx.exportedDocumentDigests.delete(itemId);
              this.ctx.exportedFileHashes.delete(itemId);
              const markerPersisted = await writeFileAtomic(
                join(itemDir, EXPORTED_INVALIDATED_MARKER),
                `invalidated:${invTs}`,
              )
                .then(() => true)
                .catch(() => false);
              if (!markerPersisted) {
                const indexPersisted = await this.ctx.persistIndex().then(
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
              diskState.timestampMs || this.ctx.now(),
              this.ctx.invalidatedExports.get(itemId) ?? 0,
            );
            this.ctx.invalidatedExports.set(itemId, invTs);
            this.ctx.exportedVariants.delete(itemId);
            this.ctx.exportedVariantTimestamps.delete(itemId);
            this.ctx.exportedPresets.delete(itemId);
            this.ctx.exportedDocumentDigests.delete(itemId);
            this.ctx.exportedFileHashes.delete(itemId);
          }
          if (!stillUnknown) {
            this.ctx.unknownCommitItems.delete(itemId);
            shouldPersist = true;
          }
        }
        if (shouldPersist) {
          await this.ctx.persistIndex().catch(() => undefined);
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
    await this.ctx.runWithItemLock(
      itemId,
      async () => {
        const existing = this.ctx.items.get(itemId);
        if (!existing || !isVideoAsset(existing)) return;
        const itemDir = this.ctx.getItemDir(itemId);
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

  async recordExportedVariant(
    itemId: string,
    sourcePath: string,
    options: RecordExportedVariantOptions = {},
  ): Promise<RecordExportedVariantResult | null> {
    if (!isSafeItemId(itemId)) return null;
    return this.ctx.runWithItemLock(
      itemId,
      async () => {
        const existing = this.ctx.items.get(itemId);
        if (!existing || !isVideoAsset(existing)) return null;

        const itemDir = this.ctx.getItemDir(itemId);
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

        const prevExported = this.ctx.exportedVariants.get(itemId);
        const prevExportedTs = this.ctx.exportedVariantTimestamps.get(itemId);
        const prevExportedPreset = this.ctx.exportedPresets.get(itemId);
        const prevDocDigest = this.ctx.exportedDocumentDigests.get(itemId);
        const prevFileHash = this.ctx.exportedFileHashes.get(itemId);
        const prevInvalidatedAt = this.ctx.invalidatedExports.get(itemId);
        const prevUnknownCommit = this.ctx.unknownCommitItems.has(itemId);
        const commitMs =
          Math.max(
            1,
            this.ctx.now(),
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
          this.ctx.items.set(itemId, existing);
          if (prevExported !== undefined) {
            this.ctx.exportedVariants.set(itemId, prevExported);
          } else {
            this.ctx.exportedVariants.delete(itemId);
          }
          if (prevExportedTs !== undefined) {
            this.ctx.exportedVariantTimestamps.set(itemId, prevExportedTs);
          } else {
            this.ctx.exportedVariantTimestamps.delete(itemId);
          }
          if (prevExportedPreset !== undefined) {
            this.ctx.exportedPresets.set(itemId, prevExportedPreset);
          } else {
            this.ctx.exportedPresets.delete(itemId);
          }
          if (prevDocDigest !== undefined) {
            this.ctx.exportedDocumentDigests.set(itemId, prevDocDigest);
          } else {
            this.ctx.exportedDocumentDigests.delete(itemId);
          }
          if (prevFileHash !== undefined) {
            this.ctx.exportedFileHashes.set(itemId, prevFileHash);
          } else {
            this.ctx.exportedFileHashes.delete(itemId);
          }
          if (prevInvalidatedAt !== undefined) {
            this.ctx.invalidatedExports.set(itemId, prevInvalidatedAt);
          } else {
            this.ctx.invalidatedExports.delete(itemId);
          }
          if (prevUnknownCommit) {
            this.ctx.unknownCommitItems.add(itemId);
          } else {
            this.ctx.unknownCommitItems.delete(itemId);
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
              this.ctx.invalidatedExports.set(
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
          await this.ctx.runIndexTransaction(
            () => {
              this.ctx.exportedVariants.set(itemId, fileName);
              this.ctx.exportedVariantTimestamps.set(itemId, commitMs);
              if (options.exportPreset) {
                this.ctx.exportedPresets.set(itemId, options.exportPreset);
              } else if (fileName.toLowerCase().endsWith(".gif")) {
                this.ctx.exportedPresets.set(itemId, "gif-compact");
              } else {
                this.ctx.exportedPresets.delete(itemId);
              }
              if (options.documentDigest) {
                this.ctx.exportedDocumentDigests.set(itemId, options.documentDigest);
              } else {
                this.ctx.exportedDocumentDigests.delete(itemId);
              }
              if (exportedFileHash) {
                this.ctx.exportedFileHashes.set(itemId, exportedFileHash);
              } else {
                this.ctx.exportedFileHashes.delete(itemId);
              }
              this.ctx.invalidatedExports.delete(itemId);
              this.ctx.unknownCommitItems.delete(itemId);
              this.ctx.items.set(itemId, updated);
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
    await this.ctx.runWithItemLock(
      itemId,
      async () => {
        const itemDir = this.ctx.getItemDir(itemId);
        const markerPath = join(itemDir, EXPORTED_INVALIDATED_MARKER);
        const prevDiskInvalidation = await readExportedInvalidationState(itemDir);
        const prevMarkerTs =
          prevDiskInvalidation.status === "invalidated" ? prevDiskInvalidation.timestampMs : 0;
        const recorded = this.ctx.exportedVariants.get(itemId);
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

        const existing = this.ctx.items.get(itemId);
        const opTs =
          Math.max(
            this.ctx.now(),
            Date.parse(existing?.updatedAt ?? "") || 0,
            this.ctx.exportedVariantTimestamps.get(itemId) ?? 0,
            this.ctx.invalidatedExports.get(itemId) ?? 0,
            prevMarkerTs,
          ) + 1;

        const prevExported = this.ctx.exportedVariants.get(itemId);
        const prevExportedTs = this.ctx.exportedVariantTimestamps.get(itemId);
        const prevExportedPreset = this.ctx.exportedPresets.get(itemId);
        const prevDocDigest = this.ctx.exportedDocumentDigests.get(itemId);
        const prevFileHash = this.ctx.exportedFileHashes.get(itemId);
        const prevInvalidatedAt = this.ctx.invalidatedExports.get(itemId);
        const prevUnknownCommit = this.ctx.unknownCommitItems.has(itemId);
        const restoreInvalidationMemory = (): void => {
          if (existing) {
            this.ctx.items.set(itemId, existing);
          }
          if (prevExported !== undefined) {
            this.ctx.exportedVariants.set(itemId, prevExported);
          } else {
            this.ctx.exportedVariants.delete(itemId);
          }
          if (prevExportedTs !== undefined) {
            this.ctx.exportedVariantTimestamps.set(itemId, prevExportedTs);
          } else {
            this.ctx.exportedVariantTimestamps.delete(itemId);
          }
          if (prevExportedPreset !== undefined) {
            this.ctx.exportedPresets.set(itemId, prevExportedPreset);
          } else {
            this.ctx.exportedPresets.delete(itemId);
          }
          if (prevDocDigest !== undefined) {
            this.ctx.exportedDocumentDigests.set(itemId, prevDocDigest);
          } else {
            this.ctx.exportedDocumentDigests.delete(itemId);
          }
          if (prevFileHash !== undefined) {
            this.ctx.exportedFileHashes.set(itemId, prevFileHash);
          } else {
            this.ctx.exportedFileHashes.delete(itemId);
          }
          if (prevInvalidatedAt !== undefined) {
            this.ctx.invalidatedExports.set(itemId, prevInvalidatedAt);
          } else {
            this.ctx.invalidatedExports.delete(itemId);
          }
          if (prevUnknownCommit) {
            this.ctx.unknownCommitItems.add(itemId);
          } else {
            this.ctx.unknownCommitItems.delete(itemId);
          }
        };

        if (preservedFileName) {
          const preservedHash =
            options.fileHash ?? (await computeFileSha256(join(itemDir, preservedFileName)));
          const applyPreservedMemory = (): void => {
            this.ctx.exportedVariants.set(itemId, preservedFileName);
            this.ctx.exportedVariantTimestamps.set(itemId, opTs);
            if (options.exportPreset) {
              this.ctx.exportedPresets.set(itemId, options.exportPreset);
            } else if (preservedFileName.toLowerCase().endsWith(".gif")) {
              this.ctx.exportedPresets.set(itemId, "gif-compact");
            } else {
              this.ctx.exportedPresets.delete(itemId);
            }
            if (options.documentDigest) {
              this.ctx.exportedDocumentDigests.set(itemId, options.documentDigest);
            } else {
              this.ctx.exportedDocumentDigests.delete(itemId);
            }
            if (preservedHash) {
              this.ctx.exportedFileHashes.set(itemId, preservedHash);
            } else {
              this.ctx.exportedFileHashes.delete(itemId);
            }
            this.ctx.invalidatedExports.delete(itemId);
            this.ctx.unknownCommitItems.delete(itemId);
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
              this.ctx.items.set(itemId, updated);
            }
          };
          let indexPersisted = false;
          let indexError: unknown = null;
          try {
            await this.ctx.runIndexTransaction(applyPreservedMemory, {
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
                await this.ctx.runIndexTransaction(applyPreservedMemory, {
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
          this.ctx.exportedVariants.delete(itemId);
          this.ctx.exportedVariantTimestamps.delete(itemId);
          this.ctx.exportedPresets.delete(itemId);
          this.ctx.exportedDocumentDigests.delete(itemId);
          this.ctx.exportedFileHashes.delete(itemId);
          this.ctx.unknownCommitItems.delete(itemId);
          this.ctx.invalidatedExports.set(itemId, opTs);
          if (existing && isVideoAsset(existing)) {
            const updatedAt = nextTimestamp(opTs, existing.updatedAt);
            const nextMediaKind = existing.mediaKind === "gif" ? "video" : existing.mediaKind;
            const updated = applyItemUrls(
              { ...existing, mediaKind: nextMediaKind, savedPath: null },
              updatedAt,
              undefined,
            );
            this.ctx.items.set(itemId, updated);
          }
        };

        let indexPersisted = false;
        let indexError: unknown = null;
        try {
          await this.ctx.runIndexTransaction(applyInvalidatedMemory, {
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

  async getPrimaryMediaFilePath(itemId: string, lockToken?: symbol): Promise<string | null> {
    if (!isSafeItemId(itemId)) return null;
    return this.ctx.runWithItemLock(
      itemId,
      async () => {
        const item = this.ctx.items.get(itemId);
        if (!item) return null;
        const mediaKind = normalizeMediaKind(item.mediaKind);
        if (mediaKind === "image") {
          return join(this.ctx.getItemDir(itemId), "rendered.png");
        }
        const itemDir = this.ctx.getItemDir(itemId);
        const recovery = await this.recoverItemBackupsLocked(itemId);
        if (recovery.dirUnreadable || recovery.pendingMarkerBackup) {
          return null;
        }
        const indexInvalidatedAt = this.ctx.invalidatedExports.get(itemId);
        const indexExported = this.ctx.getIndexExportedState(itemId);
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
    return this.ctx.runWithItemLock(
      itemId,
      async () => {
        const item = this.ctx.items.get(itemId);
        if (!item) return null;
        if (!isVideoAsset(item)) {
          return item.savedPath;
        }
        const itemDir = this.ctx.getItemDir(itemId);
        const recovery = await this.recoverItemBackupsLocked(itemId);
        if (recovery.dirUnreadable || recovery.pendingMarkerBackup) {
          return null;
        }
        const indexInvalidatedAt = this.ctx.invalidatedExports.get(itemId);
        const indexExported = this.ctx.getIndexExportedState(itemId);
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
              this.ctx.exportedVariants.get(itemId) === invalidation.preservedName &&
              this.ctx.exportedVariantTimestamps.get(itemId) === invalidation.timestampMs
            ) {
              return item.savedPath;
            }
            const pinnedPath = join(itemDir, invalidation.preservedName);
            return (await probeFilePresence(pinnedPath)) === "exists" ? pinnedPath : null;
          }
          return null;
        }
        const recorded = this.ctx.exportedVariants.get(itemId);
        if (recorded && recovery.pendingFileBackups.has(recorded.toLowerCase())) {
          return null;
        }
        return item.savedPath;
      },
      lockToken,
    );
  }

  async resolveExportedFilePath(itemId: string, lockToken?: symbol): Promise<string | null> {
    if (!isSafeItemId(itemId) || !this.ctx.items.has(itemId)) return null;
    return this.ctx.runWithItemLock(
      itemId,
      () => this.resolveExportedFilePathLocked(itemId),
      lockToken,
    );
  }

  async resolveExportedFilePathLocked(
    itemId: string,
    precomputedRecovery?: BackupRecoveryOutcome,
  ): Promise<string | null> {
    const itemDir = this.ctx.getItemDir(itemId);
    const recovery = precomputedRecovery ?? (await this.recoverItemBackupsLocked(itemId));
    if (recovery.dirUnreadable || recovery.pendingMarkerBackup) {
      return null;
    }
    const indexInvalidatedAt = this.ctx.invalidatedExports.get(itemId);
    const indexExported = this.ctx.getIndexExportedState(itemId);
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
    const recorded = this.ctx.exportedVariants.get(itemId);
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
        this.ctx.exportedVariants.set(itemId, fallbackName);
        return candidate;
      }
    }
    return null;
  }
}
