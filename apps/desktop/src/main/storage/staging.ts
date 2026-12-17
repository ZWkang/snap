import { randomUUID } from "node:crypto";
import { accessSync, constants as fsConstants } from "node:fs";
import { lstat, mkdir, readdir, rename, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { RecoverableRecordingInfo } from "../../shared/ipc";
import {
  getErrnoCode,
  pathExists,
  probeDiscardMarker,
  probeFilePresence,
  probePathLstat,
  probeRealDirUnderParent,
  probeRegularFileUnderParent,
  unlinkLinkOrJunction,
  writeStagingMarkerSafely,
  type PathLstatKind,
} from "./fs-safety";
import {
  DISCARDED_STAGING_MARKER,
  isSafeItemId,
  type DiscardStagingStatus,
  type StagingSessionPaths,
  type ValidatedRecoverableStagingSource,
} from "./schema";

export interface StagingSessionStoreContext {
  getStagingRootDir(): string;
  getStagingQuarantineRootDir(): string;
  probeStagingRoot(): Promise<PathLstatKind>;
  readonly discardedStagingIds: Set<string>;
  readonly lastStagingDiscardStatuses: Map<
    string,
    { readonly seq: number; readonly status: DiscardStagingStatus }
  >;
  nextStagingDiscardSeq(): number;
  readonly lstatFn: typeof lstat;
  canPersistIndexNow(): boolean;
  persistIndex(): Promise<void>;
}

export class StagingSessionStore {
  constructor(private readonly ctx: StagingSessionStoreContext) {}

  async createStagingSession(sessionId?: string): Promise<StagingSessionPaths> {
    const stagingId = sessionId && isSafeItemId(sessionId) ? sessionId : randomUUID();
    const stagingRoot = this.ctx.getStagingRootDir();
    const rootKind = await this.ctx.probeStagingRoot();
    if (rootKind === "missing") {
      await mkdir(stagingRoot, { recursive: true });
      if ((await this.ctx.probeStagingRoot()) !== "dir") {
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
    return join(this.ctx.getStagingRootDir(), stagingId);
  }

  private getSiblingDiscardedMarkerPath(stagingId: string): string {
    return join(this.ctx.getStagingRootDir(), `.discarded-${stagingId.toLowerCase()}`);
  }

  private getHiddenDiscardedStagingDirPath(stagingId: string): string {
    return join(this.ctx.getStagingRootDir(), `.discarded-dir-${stagingId}`);
  }

  /**
   * Deletes a discarded staging directory while:
   * - Never following a symlink/junction staging directory or symlinked `.discarded` file.
   * - Keeping `.discarded` intact until every other child (including `raw.mp4` and `win-parts/`)
   *   is confirmed removed, so a mid-deletion `EBUSY` can never erase the tombstone first.
   */
  private async removeDiscardedStagingDir(dirPath: string): Promise<boolean> {
    if ((await this.ctx.probeStagingRoot()) !== "dir") {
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

  async cleanupDiscardedStagingDirs(): Promise<boolean> {
    if ((await this.ctx.probeStagingRoot()) !== "dir") {
      return false;
    }
    const stagingRoot = this.ctx.getStagingRootDir();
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
          ? await probeDiscardMarker(join(stagingDir, DISCARDED_STAGING_MARKER), this.ctx.lstatFn)
          : "missing";
      const siblingMarker = await probeDiscardMarker(siblingMarkerPath, this.ctx.lstatFn);
      if (
        this.ctx.discardedStagingIds.has(entryLower) ||
        inDirMarker === "present" ||
        siblingMarker === "present"
      ) {
        const removed = await this.removeDiscardedStagingDir(stagingDir);
        if (removed) {
          await rm(siblingMarkerPath, { force: true }).catch(() => undefined);
          if (this.ctx.discardedStagingIds.delete(entryLower)) {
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
    for (const trackedId of Array.from(this.ctx.discardedStagingIds)) {
      if (
        !existingLower.has(trackedId) &&
        (await probePathLstat(join(stagingRoot, trackedId))) === "missing"
      ) {
        await unlink(this.getSiblingDiscardedMarkerPath(trackedId)).catch(() => undefined);
        this.ctx.discardedStagingIds.delete(trackedId);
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
    if ((await this.ctx.probeStagingRoot()) !== "dir") {
      return null;
    }
    const entryLower = stagingId.toLowerCase();
    if (this.ctx.discardedStagingIds.has(entryLower)) {
      return null;
    }
    const stagingDir = join(this.ctx.getStagingRootDir(), stagingId);
    if ((await probeRealDirUnderParent(stagingDir)) !== "dir") {
      return null;
    }
    const inDirMarker = await probeDiscardMarker(
      join(stagingDir, DISCARDED_STAGING_MARKER),
      this.ctx.lstatFn,
    );
    const siblingMarker = await probeDiscardMarker(
      this.getSiblingDiscardedMarkerPath(entryLower),
      this.ctx.lstatFn,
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
    if ((await this.ctx.probeStagingRoot()) !== "dir") {
      return [];
    }
    const stagingRoot = this.ctx.getStagingRootDir();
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
          ? await probeDiscardMarker(join(stagingDir, DISCARDED_STAGING_MARKER), this.ctx.lstatFn)
          : "missing";
      const siblingMarker = await probeDiscardMarker(siblingMarkerPath, this.ctx.lstatFn);
      if (
        this.ctx.discardedStagingIds.has(entryLower) ||
        inDirMarker === "present" ||
        siblingMarker === "present"
      ) {
        const removed = await this.removeDiscardedStagingDir(stagingDir);
        if (removed) {
          await rm(siblingMarkerPath, { force: true }).catch(() => undefined);
          if (this.ctx.discardedStagingIds.delete(entryLower)) {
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

    if (discardedSetChanged && this.ctx.canPersistIndexNow()) {
      await this.ctx.persistIndex().catch(() => undefined);
    }
    results.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    return results;
  }

  isStagingQuarantined(stagingId: string): boolean {
    if (!isSafeItemId(stagingId)) return false;
    const markerPath = join(this.ctx.getStagingRootDir(), stagingId, ".recovered-partial");
    try {
      accessSync(markerPath, fsConstants.R_OK);
      return true;
    } catch (error) {
      return getErrnoCode(error) !== "ENOENT";
    }
  }

  async stagingSessionExists(stagingId: string): Promise<boolean> {
    if (!isSafeItemId(stagingId)) return false;
    const dirPath = join(this.ctx.getStagingRootDir(), stagingId);
    return (await probeFilePresence(dirPath)) !== "missing";
  }

  async hasRecoverableStagingMedia(stagingId: string): Promise<boolean> {
    if (!isSafeItemId(stagingId)) return false;
    const rootKind = await this.ctx.probeStagingRoot();
    if (rootKind === "unreadable") return true;
    if (rootKind !== "dir") return false;
    const stagingDir = join(this.ctx.getStagingRootDir(), stagingId);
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
    this.ctx.discardedStagingIds.add(lowerId);
    const rootIsGenuineDir = (await this.ctx.probeStagingRoot()) === "dir";
    const dirPath = join(this.ctx.getStagingRootDir(), stagingId);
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
    if (this.ctx.canPersistIndexNow()) {
      indexPersisted = await this.ctx
        .persistIndex()
        .then(() => true)
        .catch(() => false);
    }
    return inDirPersisted || siblingPersisted || indexPersisted;
  }

  private recordStagingDiscardStatus(
    stagingId: string,
    status: DiscardStagingStatus,
  ): DiscardStagingStatus {
    const seq = this.ctx.nextStagingDiscardSeq();
    this.ctx.lastStagingDiscardStatuses.set(stagingId.toLowerCase(), {
      seq,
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
    const rootKind = await this.ctx.probeStagingRoot();
    if (rootKind === "missing") {
      if (this.ctx.discardedStagingIds.delete(lowerId) && this.ctx.canPersistIndexNow()) {
        await this.ctx.persistIndex().catch(() => undefined);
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
    const dirPath = join(this.ctx.getStagingRootDir(), stagingId);
    const dirKind = await probeRealDirUnderParent(dirPath);
    if (dirKind === "missing") {
      await unlink(this.getSiblingDiscardedMarkerPath(lowerId)).catch(() => undefined);
      if (this.ctx.discardedStagingIds.delete(lowerId) && this.ctx.canPersistIndexNow()) {
        await this.ctx.persistIndex().catch(() => undefined);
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
      if (this.ctx.discardedStagingIds.delete(lowerId) && this.ctx.canPersistIndexNow()) {
        await this.ctx.persistIndex().catch(() => undefined);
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
    if ((await this.ctx.probeStagingRoot()) !== "dir") {
      return null;
    }
    const sourceDir = join(this.ctx.getStagingRootDir(), stagingId);
    if ((await probeRealDirUnderParent(sourceDir)) !== "dir") {
      return null;
    }
    const quarantineRoot = this.ctx.getStagingQuarantineRootDir();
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
}
