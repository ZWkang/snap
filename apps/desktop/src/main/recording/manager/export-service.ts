import { randomUUID } from "node:crypto";
import {
  access,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve as resolvePath } from "node:path";
import {
  RECORDING_LIMITS,
  computeEffectiveDurationMs,
  hasVideoEdits,
  isVideoAsset,
  migrateVideoDocumentToV2,
  needsVideoCompositeExport,
  type RedactEffectBlock,
  type VideoExportPreset,
  type VideoProjectDocument,
  type VideoTelemetryData,
} from "@snap/core";
import type {
  CaptureItemSummary,
  ExtractVideoFrameOptions,
  RecordingToastPayload,
  StudioMediaDragVariant,
  VideoExportRequest,
  VideoExportResult,
  VideoTimelinePreview,
} from "../../../shared/ipc";
import { getPlatformLabels, normalizeComparablePath } from "../../../shared/platform";
import {
  computeFileSha256,
  computeVideoDocumentDigest,
  isValidVideoProjectDocument,
  type CaptureLibraryStore,
} from "../../storage";
import { resolveVideoMediaVariantPath } from "../../studio-window-helpers";
import type {
  RecordingBackend,
  TranscodeHelperConfig,
  TranscodeHelperFormat,
  TranscodeJobHandle,
} from "../backend";
import type { RecordingPreferencesStore } from "../preferences";
import {
  SNAP_CLIPBOARD_SNAPSHOT_PATTERN,
  collectRedactionsForTime,
  formatDefaultVideoName,
  isGenuineDirectChildDir,
  isSafeIdentifier,
} from "./helpers";
import type { RecordingHost } from "./types";

export interface VideoExportServiceContext {
  readonly backend: RecordingBackend;
  readonly libraryStore: CaptureLibraryStore;
  readonly preferencesStore: RecordingPreferencesStore;
  readonly host: RecordingHost;
  readonly now: () => number;
  emitToast(toast: Omit<RecordingToastPayload, "id"> & { readonly id?: string }): void;
  getBackendUnavailableMessage(fallback?: string): string;
  cancelFinalizingJobIfMatching(jobId: string): boolean;
}

export class VideoExportService {
  private readonly activeExportJobs = new Map<string, TranscodeJobHandle>();
  private readonly cancelledExportJobIds = new Set<string>();
  private nextExportSeq = 0;
  private readonly itemLatestExportSeq = new Map<string, number>();
  private readonly itemCommittedExportSeq = new Map<string, number>();
  private readonly itemDocSaveSeq = new Map<string, number>();
  private readonly itemLatestSaveDigest = new Map<string, string>();
  private readonly itemExportCommitChains = new Map<string, Promise<void>>();
  private readonly externalPathLockChains = new Map<string, Promise<void>>();
  private readonly caseInsensitiveDeviceCache = new Map<number | bigint, boolean>();
  private readonly activeItemExportJobIds = new Map<string, string>();
  private readonly timelinePreviewCache = new Map<string, VideoTimelinePreview>();
  private readonly timelinePreviewInFlight = new Map<string, Promise<VideoTimelinePreview>>();
  private readonly latestExportedPaths = new Map<string, string>();
  private readonly latestExportedDigests = new Map<string, string>();
  private readonly latestExportedFileHashes = new Map<string, string>();
  private readonly latestExportedPresets = new Map<string, VideoExportPreset>();

  constructor(private readonly ctx: VideoExportServiceContext) {}

  cancelAllExports(): void {
    for (const job of this.activeExportJobs.values()) {
      job.cancel();
    }
    this.activeExportJobs.clear();
  }

  async getVideoDocument(
    itemId: string,
    options?: { readonly strict?: boolean },
  ): Promise<{
    item: CaptureItemSummary;
    document: VideoProjectDocument;
    telemetry?: VideoTelemetryData;
    verifiedExportPath?: string;
    verifiedExportPreset?: VideoExportPreset;
    verifiedExportStale?: boolean;
  } | null> {
    return this.ctx.libraryStore.withItemLock(itemId, async (lockToken) => {
      const loaded = await this.ctx.libraryStore.getVideoDocument(itemId, {
        ...options,
        lockToken,
      });
      if (!loaded) {
        return null;
      }
      const verifiedExport = await this.resolveVerifiedVideoExportLocked(itemId, lockToken, {
        allowPresetMismatchForHydration: true,
      }).catch(() => null);
      let hasStaleExportArtifact = Boolean(verifiedExport?.staleLegacyDigest);
      if (!verifiedExport && !hasStaleExportArtifact) {
        const [exportedLibraryPath, trustedSavedPath] = await Promise.all([
          this.ctx.libraryStore.resolveExportedFilePath(itemId, lockToken),
          this.ctx.libraryStore.getTrustedSavedPath(itemId, lockToken),
        ]);
        if (
          Boolean(exportedLibraryPath) ||
          Boolean(trustedSavedPath) ||
          Boolean(this.getLatestExportedPath(itemId))
        ) {
          hasStaleExportArtifact = true;
        }
      }
      return {
        ...loaded,
        ...(verifiedExport && !verifiedExport.staleLegacyDigest
          ? { verifiedExportPath: verifiedExport.path }
          : {}),
        ...(verifiedExport?.preset && !verifiedExport.staleLegacyDigest
          ? { verifiedExportPreset: verifiedExport.preset }
          : {}),
        ...(hasStaleExportArtifact ? { verifiedExportStale: true } : {}),
      };
    });
  }

  async saveVideoDocument(
    itemId: string,
    document: VideoProjectDocument,
  ): Promise<{ ok: boolean; item?: CaptureItemSummary }> {
    if (isValidVideoProjectDocument(document)) {
      const nextDigest = computeVideoDocumentDigest(migrateVideoDocumentToV2(document));
      this.itemDocSaveSeq.set(itemId, (this.itemDocSaveSeq.get(itemId) ?? 0) + 1);
      this.itemLatestSaveDigest.set(itemId, nextDigest);
    }
    const item = await this.ctx.libraryStore.saveVideoDocument(itemId, document);
    if (!item) {
      return { ok: false };
    }
    this.ctx.host.notifyHistoryChanged();
    return { ok: true, item };
  }

  runItemExportCommit<T>(itemId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.itemExportCommitChains.get(itemId) ?? Promise.resolve();
    const resultPromise = prev.then(fn, fn);
    const tail = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    this.itemExportCommitChains.set(itemId, tail);
    void tail.finally(() => {
      if (this.itemExportCommitChains.get(itemId) === tail) {
        this.itemExportCommitChains.delete(itemId);
      }
    });
    return resultPromise;
  }

  private async isDirCaseInsensitive(dirPath: string): Promise<boolean> {
    if (process.platform === "win32") return true;
    if (process.platform !== "darwin") return false;
    let probeDir = await realpath(dirPath).catch(() => resolvePath(dirPath));
    let dirStat: Awaited<ReturnType<typeof stat>> | null = null;
    for (;;) {
      try {
        dirStat = await stat(probeDir);
        break;
      } catch {
        const parent = dirname(probeDir);
        if (parent === probeDir) return true;
        probeDir = parent;
      }
    }
    const cached = this.caseInsensitiveDeviceCache.get(dirStat.dev);
    if (cached !== undefined) {
      return cached;
    }
    let cur = probeDir;
    let curStat = dirStat;
    for (;;) {
      const base = basename(cur);
      const parent = dirname(cur);
      if (parent === cur) {
        this.caseInsensitiveDeviceCache.set(dirStat.dev, true);
        return true;
      }
      const parentStat = await stat(parent).catch(() => null);
      if (parentStat && parentStat.dev === curStat.dev && /[a-zA-Z]/.test(base)) {
        const flipped = base.replace(/[a-zA-Z]/, (ch) =>
          ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase(),
        );
        const result = await stat(join(parent, flipped))
          .then((flipSt) => flipSt.dev === curStat.dev && flipSt.ino === curStat.ino)
          .catch(() => false);
        this.caseInsensitiveDeviceCache.set(dirStat.dev, result);
        return result;
      }
      if (!parentStat || parentStat.dev !== curStat.dev) {
        // Reached a mount boundary on macOS: probe any entry with an ASCII letter inside `cur`.
        const entries = await readdir(cur).catch(() => [] as string[]);
        const sample = entries.find((name) => /[a-zA-Z]/.test(name));
        if (sample) {
          const flipped = sample.replace(/[a-zA-Z]/, (ch) =>
            ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase(),
          );
          const result = await Promise.all([lstat(join(cur, sample)), lstat(join(cur, flipped))])
            .then(([a, b]) => a.dev === b.dev && a.ino === b.ino)
            .catch(() => false);
          this.caseInsensitiveDeviceCache.set(dirStat.dev, result);
          return result;
        }
        this.caseInsensitiveDeviceCache.set(dirStat.dev, true);
        return true;
      }
      cur = parent;
      curStat = parentStat;
    }
  }

  private async normalizeDirEntryPathKey(filePath: string): Promise<string> {
    const absPath = resolvePath(filePath);
    const parentReal = await realpath(dirname(absPath)).catch(() => dirname(absPath));
    const entryPath = join(parentReal, basename(absPath));
    let normalized = normalizeComparablePath(entryPath, process.platform);
    if (process.platform === "darwin") {
      normalized = normalized.normalize("NFC");
    }
    return (await this.isDirCaseInsensitive(parentReal)) ? normalized.toLowerCase() : normalized;
  }

  private async normalizeExternalPathLockKey(filePath: string): Promise<string> {
    const absPath = resolvePath(filePath);
    const resolved = await realpath(absPath).catch(async () => {
      const parentReal = await realpath(dirname(absPath)).catch(() => dirname(absPath));
      return join(parentReal, basename(absPath));
    });
    const resolvedAbs = resolvePath(resolved);
    let normalized = normalizeComparablePath(resolvedAbs, process.platform);
    if (process.platform === "darwin") {
      normalized = normalized.normalize("NFC");
    }
    return (await this.isDirCaseInsensitive(dirname(resolvedAbs)))
      ? normalized.toLowerCase()
      : normalized;
  }

  private async isGenuineRawVideoFile(
    candidatePath: string,
    rawVideoPath: string | null,
  ): Promise<boolean> {
    if (!rawVideoPath) return false;
    try {
      const candidateStat = await lstat(candidatePath);
      if (!candidateStat.isFile() || candidateStat.isSymbolicLink()) {
        return false;
      }
      const rawStat = await lstat(rawVideoPath);
      if (!rawStat.isFile() || rawStat.isSymbolicLink()) {
        return false;
      }
      const [candidateEntryKey, rawEntryKey] = await Promise.all([
        this.normalizeDirEntryPathKey(candidatePath),
        this.normalizeDirEntryPathKey(rawVideoPath),
      ]);
      return candidateEntryKey === rawEntryKey;
    } catch {
      return false;
    }
  }

  private withExternalLockKey<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.externalPathLockChains.get(key) ?? Promise.resolve();
    const resultPromise = prev.then(fn, fn);
    const tail = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    this.externalPathLockChains.set(key, tail);
    void tail.finally(() => {
      if (this.externalPathLockChains.get(key) === tail) {
        this.externalPathLockChains.delete(key);
      }
    });
    return resultPromise;
  }

  async withExternalPathLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
    // Always lock the stable directory-entry key (`realpath(dirname) + basename`) so replacing a
    // symlink target via `rename()` NEVER changes the lock key mid-flight. If `filePath` currently
    // resolves to a different symlink target, lock both keys in sorted lexicographical order.
    const [entryKey, realKey] = await Promise.all([
      this.normalizeDirEntryPathKey(filePath),
      this.normalizeExternalPathLockKey(filePath),
    ]);
    const keys = realKey !== entryKey ? [entryKey, realKey].toSorted() : [entryKey];
    const acquireAt = (index: number): Promise<T> => {
      const currentKey = keys[index];
      if (currentKey === undefined) {
        return fn();
      }
      return this.withExternalLockKey(currentKey, () => acquireAt(index + 1));
    };
    return acquireAt(0);
  }

  async exportVideo(request: VideoExportRequest): Promise<VideoExportResult> {
    const item = this.ctx.libraryStore.getItem(request.itemId);
    if (!item || !isVideoAsset(item)) {
      return { ok: false, error: "找不到可导出的视频资产" };
    }
    if (!this.ctx.backend.isAvailable()) {
      return { ok: false, error: this.ctx.getBackendUnavailableMessage("视频转码组件不可用") };
    }

    const videoPath = this.ctx.libraryStore.getVideoFilePath(request.itemId);
    if (!videoPath) {
      return { ok: false, error: "视频源文件不存在" };
    }

    if (request.jobId !== undefined && !isSafeIdentifier(request.jobId)) {
      return { ok: false, error: "无效的导出任务 ID" };
    }
    const plannedJobId = request.jobId ?? randomUUID();
    if (this.activeExportJobs.has(plannedJobId)) {
      return { ok: false, jobId: plannedJobId, error: "该导出任务已在进行中" };
    }
    if (request.document !== undefined && !isValidVideoProjectDocument(request.document)) {
      return {
        ok: false,
        error: "视频编辑工程数据无效，已中止导出以避免泄露未脱敏内容",
      };
    }

    const exportSeq = ++this.nextExportSeq;
    const docSaveSeqAtStart = this.itemDocSaveSeq.get(request.itemId) ?? 0;
    const requestDocDigest =
      request.document !== undefined
        ? computeVideoDocumentDigest(migrateVideoDocumentToV2(request.document))
        : undefined;
    const isStaleRequestDocument = (): boolean => {
      if (requestDocDigest === undefined) {
        return false;
      }
      if ((this.itemDocSaveSeq.get(request.itemId) ?? 0) === docSaveSeqAtStart) {
        return false;
      }
      // Same-content autosaves that raced while waiting on `itemLock` MUST NOT spuriously cancel
      // the export; only reject when a newer save actually changed the document content.
      return this.itemLatestSaveDigest.get(request.itemId) !== requestDocDigest;
    };
    const isSuperseded = (): boolean =>
      (this.itemLatestExportSeq.get(request.itemId) ?? 0) > exportSeq;

    // For dialog-free `copy` exports, record superseding sequence BEFORE awaiting `getVideoDocument`
    // (which waits on `withItemLock`) so an older export paused inside atomic `copyFileToClipboard`
    // sees `isSuperseded() === true` immediately instead of deadlocking or emitting a late `done`.
    if (request.mode === "copy") {
      this.itemLatestExportSeq.set(request.itemId, exportSeq);
    }

    this.ctx.libraryStore.acquireItemRef(request.itemId);
    let userSavePath: string | null = null;
    let tempOutputPath = "";
    let jobId = "";
    let unsub: (() => void) | null = null;
    let cancelled = false;

    try {
      type InitialDocOutcome =
        | { readonly ok: true; readonly document: VideoProjectDocument }
        | {
            readonly ok: false;
            readonly cancelled?: true;
            readonly staleDocument?: true;
            readonly error?: string;
          };

      const initialDocOutcome = await this.ctx.libraryStore.withItemLock<InitialDocOutcome>(
        request.itemId,
        async (lockToken) => {
          if (isSuperseded()) {
            return { ok: false, cancelled: true };
          }
          if (isStaleRequestDocument()) {
            return { ok: false, staleDocument: true, error: "工程已更新，请重新导出" };
          }
          const onDiskDoc = await this.ctx.libraryStore.getVideoDocument(request.itemId, {
            strict: true,
            lockToken,
          });
          if (!onDiskDoc) {
            return {
              ok: false,
              error: "无法读取视频编辑工程文件，已中止导出以避免泄露未脱敏内容",
            };
          }
          let resolvedDoc = onDiskDoc.document;
          if (request.document !== undefined) {
            if (isSuperseded()) {
              return { ok: false, cancelled: true };
            }
            if (isStaleRequestDocument()) {
              return { ok: false, staleDocument: true, error: "工程已更新，请重新导出" };
            }
            const saved = await this.ctx.libraryStore.saveVideoDocument(
              request.itemId,
              request.document,
              { lockToken },
            );
            if (!saved) {
              return {
                ok: false,
                error: "保存视频编辑工程失败，已中止导出",
              };
            }
            resolvedDoc = migrateVideoDocumentToV2(request.document);
          }
          return { ok: true, document: resolvedDoc };
        },
      );
      if (!initialDocOutcome.ok) {
        if (initialDocOutcome.cancelled) {
          return { ok: false, cancelled: true };
        }
        return {
          ok: false,
          ...(initialDocOutcome.staleDocument ? { staleDocument: true } : {}),
          error: initialDocOutcome.error ?? "视频导出失败",
        };
      }
      const document = initialDocOutcome.document;
      const docDigest = computeVideoDocumentDigest(document);
      const exportedDocDigest = computeVideoDocumentDigest({
        ...document,
        exportPreset: request.preset,
      });

      if (request.preset === "gif-compact" && document) {
        const effectiveMs = computeEffectiveDurationMs(document);
        if (effectiveMs > RECORDING_LIMITS.gifHardDurationMs) {
          return {
            ok: false,
            error: "GIF 导出上限为 30 秒，请先在时间轴裁短后再导出",
          };
        }
      }

      const extension: "mp4" | "gif" = request.preset === "gif-compact" ? "gif" : "mp4";
      if (request.mode === "save") {
        userSavePath = await this.ctx.host.showSaveVideoDialog(
          formatDefaultVideoName(extension, this.ctx.now()),
          extension,
        );
        if (!userSavePath) {
          return { ok: false, cancelled: true };
        }
      }

      jobId = plannedJobId;
      if (this.activeExportJobs.has(jobId)) {
        return { ok: false, jobId, error: "该导出任务已在进行中" };
      }
      // If a newer export for this item already started while we awaited saveVideoDocument or
      // the Save-As dialog, abort immediately so stale pre-edit snapshots can never overwrite it.
      if (isSuperseded()) {
        return { ok: false, jobId, cancelled: true };
      }
      // Supersede any older in-flight export on the same item so an older unredacted export
      // finishing late can never overwrite latestExportedPaths or library exported.* variants.
      this.itemLatestExportSeq.set(request.itemId, exportSeq);
      const previousItemJobId = this.activeItemExportJobIds.get(request.itemId);
      if (previousItemJobId && previousItemJobId !== jobId) {
        this.cancelExport(previousItemJobId);
      }
      this.activeItemExportJobIds.set(request.itemId, jobId);

      tempOutputPath = userSavePath
        ? join(dirname(userSavePath), `.${basename(userSavePath)}.snap-tmp-${jobId}.${extension}`)
        : join(tmpdir(), `snap-export-${item.id}-${jobId}.${extension}`);

      const edited = document ? hasVideoEdits(document) : false;
      const needsComposite = document ? needsVideoCompositeExport(document) : false;
      const explicitlyMuted = Boolean(
        document && (document.audio.mute || document.clips.some((clip) => clip.mute)),
      );
      const format: TranscodeHelperFormat =
        request.preset === "mp4-original" && !edited && !needsComposite && !explicitlyMuted
          ? "faststart-remux"
          : request.preset;

      const candidateTelemetryPath = this.ctx.libraryStore.getTelemetryFilePath(request.itemId);
      let existingTelemetryPath: string | undefined;
      if (candidateTelemetryPath) {
        try {
          await access(candidateTelemetryPath);
          existingTelemetryPath = candidateTelemetryPath;
        } catch {
          existingTelemetryPath = undefined;
        }
      }

      const config: TranscodeHelperConfig = {
        inputPath: videoPath,
        outputPath: tempOutputPath,
        format,
        ...(document &&
        (edited || needsComposite || explicitlyMuted || request.preset !== "mp4-original")
          ? {
              clips: document.clips,
              globalEffects: document.globalEffects,
              effects: document.effects,
              muteAudio: document.audio.mute,
              ...(existingTelemetryPath ? { telemetryPath: existingTelemetryPath } : {}),
            }
          : {}),
        ...(request.preset === "gif-compact"
          ? {
              gifMaxWidth: RECORDING_LIMITS.gifMaxWidth,
              gifFps: RECORDING_LIMITS.gifDefaultFps,
            }
          : {}),
        ...(request.preset === "mp4-pr-10mb"
          ? {
              prMaxBytes: RECORDING_LIMITS.prMaxBytes,
            }
          : {}),
      };

      const job = this.ctx.backend.startTranscode(config, jobId);
      this.activeExportJobs.set(jobId, job);

      unsub = job.onEvent((event) => {
        if (event.type === "progress") {
          this.ctx.host.broadcastExportProgress({
            jobId,
            itemId: request.itemId,
            preset: request.preset,
            progress: event.progress,
            ...(event.stage ? { stage: event.stage } : {}),
            status: "running",
          });
        } else if (event.type === "error" && event.code === "cancelled") {
          cancelled = true;
        }
      });

      const doneEvent = await job.done;
      if (cancelled || this.cancelledExportJobIds.has(jobId) || isSuperseded()) {
        cancelled = true;
        throw new Error("导出已取消");
      }

      // Serialize per-item commit (rename + library update + latestExportedPaths) so concurrent
      // exports for the same item can never interleave or overwrite a newer export's share path
      // or library variant with an older unredacted output.
      const commitOutcome = await this.runItemExportCommit(request.itemId, async () => {
        if (cancelled || this.cancelledExportJobIds.has(jobId) || isSuperseded()) {
          cancelled = true;
          throw new Error("导出已取消");
        }
        // Once atomic commit begins (renaming to userSavePath or moving into the library),
        // unregister the job so concurrent cancelExport() honestly returns { ok: false }.
        this.activeExportJobs.delete(jobId);
        const diskCommit = await this.ctx.libraryStore.withItemLock(
          request.itemId,
          async (lockToken) => {
            // Re-validate video.json strictly inside itemLock before committing any external file
            // or library variant so concurrent edits saved during transcode (e.g. adding redaction C
            // while B was transcoding) can NEVER be overwritten or delivered with stale B output.
            const latestDiskDoc = await this.ctx.libraryStore.getVideoDocument(request.itemId, {
              strict: true,
              lockToken,
            });
            if (
              !latestDiskDoc ||
              computeVideoDocumentDigest(latestDiskDoc.document) !== docDigest
            ) {
              await rm(doneEvent.outputPath, { force: true }).catch(() => undefined);
              throw Object.assign(new Error("工程已更新，请重新导出"), { staleDocument: true });
            }

            const exportedFileHash = await computeFileSha256(doneEvent.outputPath);
            if (!exportedFileHash) {
              await rm(doneEvent.outputPath, { force: true }).catch(() => undefined);
              throw new Error("无法校验导出文件完整性，已中止导出");
            }

            let renamedToUserSavePath = false;
            let recorded: Awaited<ReturnType<typeof this.ctx.libraryStore.recordExportedVariant>> =
              null;
            let refreshedItem: CaptureItemSummary | undefined;
            let exportWarning: string | undefined;

            if (userSavePath !== null) {
              const targetUserSavePath = userSavePath;
              // Hold the external path lock across BOTH the external rename/eviction AND copying
              // into the library so another video's concurrent Save-As to the same external path
              // can never swap bytes before recordExportedVariant stages & hashes them.
              await this.withExternalPathLock(targetUserSavePath, async () => {
                if (isSuperseded()) {
                  await rm(doneEvent.outputPath, { force: true }).catch(() => undefined);
                  cancelled = true;
                  throw new Error("导出已被更新的导出任务替代");
                }
                await this.ctx.libraryStore.prepareExportTargetForOverwrite(
                  request.itemId,
                  targetUserSavePath,
                  lockToken,
                );
                await rename(doneEvent.outputPath, targetUserSavePath);
                renamedToUserSavePath = true;
                // Evict any OTHER item whose latestExportedPaths pointed to this external Save-As
                // path, since its bytes now belong to this item (not the previous item).
                const [writtenEntryKey, writtenRealKey] = await Promise.all([
                  this.normalizeDirEntryPathKey(targetUserSavePath),
                  this.normalizeExternalPathLockKey(targetUserSavePath),
                ]);
                for (const [otherItemId, otherPath] of Array.from(
                  this.latestExportedPaths.entries(),
                )) {
                  if (otherItemId === request.itemId) continue;
                  const [otherEntryKey, otherRealKey] = await Promise.all([
                    this.normalizeDirEntryPathKey(otherPath),
                    this.normalizeExternalPathLockKey(otherPath),
                  ]);
                  if (
                    otherEntryKey === writtenEntryKey ||
                    otherRealKey === writtenRealKey ||
                    otherEntryKey === writtenRealKey ||
                    otherRealKey === writtenEntryKey
                  ) {
                    this.latestExportedPaths.delete(otherItemId);
                    this.latestExportedDigests.delete(otherItemId);
                    this.latestExportedFileHashes.delete(otherItemId);
                    this.latestExportedPresets.delete(otherItemId);
                  }
                }

                if (isSuperseded()) {
                  if ((this.itemCommittedExportSeq.get(request.itemId) ?? 0) < exportSeq) {
                    this.latestExportedPaths.set(request.itemId, targetUserSavePath);
                    this.latestExportedDigests.set(request.itemId, exportedDocDigest);
                    this.latestExportedFileHashes.set(request.itemId, exportedFileHash);
                    this.latestExportedPresets.set(request.itemId, request.preset);
                    this.itemCommittedExportSeq.set(request.itemId, exportSeq);
                  }
                  cancelled = true;
                  throw new Error("导出已被更新的导出任务替代");
                }

                try {
                  recorded = await this.ctx.libraryStore.recordExportedVariant(
                    request.itemId,
                    targetUserSavePath,
                    {
                      mediaKind: extension === "gif" ? "gif" : "video",
                      exportPreset: request.preset,
                      savedPath: targetUserSavePath,
                      moveSource: false,
                      documentDigest: exportedDocDigest,
                      fileHash: exportedFileHash,
                      lockToken,
                    },
                  );
                } catch (recordError) {
                  const newerAlreadyCommitted =
                    (this.itemCommittedExportSeq.get(request.itemId) ?? 0) > exportSeq;
                  let invalidateDetail = "";
                  if (!newerAlreadyCommitted) {
                    try {
                      await this.ctx.libraryStore.invalidateExportedVariant(request.itemId, {
                        preservePaths: [targetUserSavePath],
                        exportPreset: request.preset,
                        documentDigest: exportedDocDigest,
                        fileHash: exportedFileHash,
                        lockToken,
                      });
                    } catch (invalidateError) {
                      invalidateDetail =
                        invalidateError instanceof Error
                          ? `（清理旧成片缓存也失败：${invalidateError.message}）`
                          : "（清理旧成片缓存也失败）";
                    }
                    refreshedItem = this.ctx.libraryStore.getItem(request.itemId) ?? undefined;
                  }
                  const detail =
                    recordError instanceof Error
                      ? recordError.message
                      : "请前往目标目录查看导出文件";
                  exportWarning = `文件已保存，但更新历史库记录失败：${detail}${invalidateDetail}`;
                }
              });
            } else {
              if (isSuperseded()) {
                await rm(doneEvent.outputPath, { force: true }).catch(() => undefined);
                cancelled = true;
                throw new Error("导出已被更新的导出任务替代");
              }
              recorded = await this.ctx.libraryStore.recordExportedVariant(
                request.itemId,
                doneEvent.outputPath,
                {
                  mediaKind: extension === "gif" ? "gif" : "video",
                  exportPreset: request.preset,
                  savedPath: null,
                  moveSource: true,
                  documentDigest: exportedDocDigest,
                  fileHash: exportedFileHash,
                  lockToken,
                },
              );
            }

            // Immediately sync latestExportedPaths / latestExportedDigests / latestExportedFileHashes
            // once disk commit succeeds (BEFORE async clipboard writes or post-commit supersede checks)
            // so a later failed export can never fall back to an older unredacted external Save-As file.
            const committedOutputPath = userSavePath ?? recorded?.exportedPath ?? null;
            if (request.mode === "save" && userSavePath && !cancelled) {
              this.ctx.host.onExportSaved?.({
                filePath: userSavePath,
                itemId: request.itemId,
                mediaKind: extension === "gif" ? "gif" : "video",
                format: extension,
                ...(item.appName ? { appName: item.appName } : {}),
              });
            }
            if (
              committedOutputPath &&
              (recorded || renamedToUserSavePath) &&
              (this.itemCommittedExportSeq.get(request.itemId) ?? 0) < exportSeq
            ) {
              this.latestExportedPaths.set(request.itemId, committedOutputPath);
              this.latestExportedDigests.set(request.itemId, exportedDocDigest);
              this.latestExportedFileHashes.set(request.itemId, exportedFileHash);
              this.latestExportedPresets.set(request.itemId, request.preset);
              this.itemCommittedExportSeq.set(request.itemId, exportSeq);
            }

            // Execute clipboard snapshot materialization and delivery INSIDE `withItemLock` so
            // `saveVideoDocument()` cannot commit a newer redaction mid-clipboard-write, and delayed
            // OS file-URL pastes always read an immutable snapshot instead of mutable `exported.mp4`.
            let copiedToClipboard: boolean | undefined;
            let clipboardError: string | undefined;
            if (request.mode === "copy" && recorded && !isSuperseded()) {
              const isolatedCopyPath = await this.materializeClipboardCopyPath(
                request.itemId,
                recorded.exportedPath,
                exportedFileHash,
              );
              if (!isolatedCopyPath) {
                copiedToClipboard = false;
                clipboardError = "无法创建安全的剪贴板快照文件";
                this.ctx.emitToast({
                  tone: "warning",
                  title: "文件已导出，但写入剪贴板失败",
                  detail: clipboardError,
                });
              } else {
                const clip = await this.ctx.backend
                  .copyFileToClipboard(isolatedCopyPath)
                  .catch((clipError: unknown) => ({
                    ok: false as const,
                    error: clipError instanceof Error ? clipError.message : "写入剪贴板失败",
                  }));
                copiedToClipboard = clip.ok;
                if (!clip.ok && !isSuperseded()) {
                  clipboardError =
                    clip.error ?? getPlatformLabels(process.platform).fallbackRevealHint;
                  this.ctx.emitToast({
                    tone: "warning",
                    title: "文件已导出，但写入剪贴板失败",
                    detail: clipboardError,
                  });
                }
              }
            }

            return {
              recorded,
              refreshedItem,
              exportWarning,
              renamedToUserSavePath,
              copiedToClipboard,
              clipboardError,
            };
          },
        );

        const { recorded, refreshedItem, exportWarning, copiedToClipboard, clipboardError } =
          diskCommit;

        if (!recorded && userSavePath === null) {
          await rm(tempOutputPath, { force: true }).catch(() => undefined);
          const errorMessage = "原视频已被删除，无法保存导出文件";
          this.ctx.host.broadcastExportProgress({
            jobId,
            itemId: request.itemId,
            preset: request.preset,
            progress: 0,
            status: "error",
            error: errorMessage,
          });
          return {
            kind: "error" as const,
            result: { ok: false, jobId, error: errorMessage } as VideoExportResult,
          };
        }

        if (isSuperseded()) {
          cancelled = true;
          throw new Error("导出已被更新的导出任务替代");
        }

        const finalOutputPath = userSavePath ?? recorded?.exportedPath ?? doneEvent.outputPath;

        this.ctx.host.broadcastExportProgress({
          jobId,
          itemId: request.itemId,
          preset: request.preset,
          progress: 1,
          status: "done",
          outputPath: finalOutputPath,
        });
        this.ctx.host.notifyHistoryChanged();

        const returnedItem = recorded?.item ?? refreshedItem;
        return {
          kind: "ok" as const,
          result: {
            ok: true,
            jobId,
            ...(returnedItem ? { item: returnedItem } : {}),
            outputPath: finalOutputPath,
            byteSize: doneEvent.sizeBytes,
            ...(copiedToClipboard !== undefined ? { copiedToClipboard } : {}),
            ...(clipboardError ? { clipboardError } : {}),
            ...(exportWarning ? { warning: exportWarning } : {}),
          } as VideoExportResult,
        };
      });

      return commitOutcome.result;
    } catch (error) {
      if (tempOutputPath) {
        await rm(tempOutputPath, { force: true }).catch(() => undefined);
      }
      const message = error instanceof Error ? error.message : "视频导出失败";
      const isCancelled =
        cancelled ||
        (jobId !== null && this.cancelledExportJobIds.has(jobId)) ||
        message.toLowerCase().includes("cancel") ||
        message.includes("取消");
      if (jobId) {
        this.ctx.host.broadcastExportProgress({
          jobId,
          itemId: request.itemId,
          preset: request.preset,
          progress: 0,
          status: isCancelled ? "cancelled" : "error",
          ...(isCancelled ? {} : { error: message }),
        });
      }
      const isStaleDocument = Boolean(
        error &&
        typeof error === "object" &&
        "staleDocument" in error &&
        (error as { staleDocument?: unknown }).staleDocument === true,
      );
      if (isCancelled) {
        return { ok: false, ...(jobId ? { jobId } : {}), cancelled: true };
      }
      return {
        ok: false,
        ...(jobId ? { jobId } : {}),
        ...(isStaleDocument ? { staleDocument: true } : {}),
        error: message,
      };
    } finally {
      unsub?.();
      if (jobId) {
        this.activeExportJobs.delete(jobId);
        this.cancelledExportJobIds.delete(jobId);
        if (this.activeItemExportJobIds.get(request.itemId) === jobId) {
          this.activeItemExportJobIds.delete(request.itemId);
        }
      }
      this.ctx.libraryStore.releaseItemRef(request.itemId);
    }
  }

  cancelExport(jobId: string): { ok: boolean } {
    const activeJob = this.activeExportJobs.get(jobId);
    if (activeJob) {
      this.cancelledExportJobIds.add(jobId);
      activeJob.cancel();
      return { ok: true };
    }
    if (this.ctx.cancelFinalizingJobIfMatching(jobId)) {
      return { ok: true };
    }
    return { ok: false };
  }

  async runPreviewQuickExport(
    itemId: string,
    preset: Extract<VideoExportPreset, "mp4-pr-10mb" | "gif-compact">,
  ): Promise<void> {
    const item = this.ctx.libraryStore.getItem(itemId);
    if (!item || !isVideoAsset(item)) return;

    const jobId = randomUUID();
    const label = preset === "gif-compact" ? "正在转换 GIF…" : "正在压缩至 <10MB…";
    this.ctx.host.showPreviewChip({
      item,
      badgeText: label,
      mediaKind: item.mediaKind ?? "video",
      posterUrl: item.posterUrl,
      mediaUrl: item.mediaUrl,
      durationMs: item.durationMs,
      finalizingJob: {
        jobId,
        label,
        progress: 0,
        cancellable: true,
      },
    });

    const result = await this.exportVideo({
      itemId,
      preset,
      mode: "copy",
      jobId,
    });

    if (result.ok && result.item) {
      this.ctx.host.showPreviewChip({
        item: result.item,
        badgeText:
          preset === "gif-compact" ? "GIF 已存 · 可粘贴/拖出" : "已压缩 <10MB · 可粘贴/拖出",
        mediaKind: result.item.mediaKind ?? (preset === "gif-compact" ? "gif" : "video"),
        posterUrl: result.item.posterUrl,
        mediaUrl: result.item.mediaUrl,
        durationMs: result.item.durationMs,
        finalizingJob: null,
      });
      return;
    }

    this.ctx.host.dismissPreviewChip();
    if (!result.cancelled && result.error) {
      this.ctx.emitToast({
        tone: "error",
        title: preset === "gif-compact" ? "转换 GIF 失败" : "压缩失败",
        detail: result.error,
      });
    }
  }

  async extractVideoFrame(
    itemId: string,
    timeMs: number,
    options: ExtractVideoFrameOptions = {},
  ): Promise<{ ok: boolean; item?: CaptureItemSummary; error?: string }> {
    const item = this.ctx.libraryStore.getItem(itemId);
    if (!item || !isVideoAsset(item)) {
      return { ok: false, error: "找不到待抽帧的视频资产" };
    }
    if (!this.ctx.backend.isAvailable()) {
      return { ok: false, error: this.ctx.getBackendUnavailableMessage("视频抽帧组件不可用") };
    }
    const videoPath = this.ctx.libraryStore.getVideoFilePath(itemId);
    if (!videoPath) {
      return { ok: false, error: "视频源文件不存在" };
    }

    const tempPngPath = join(tmpdir(), `snap-frame-${itemId}-${randomUUID()}.png`);
    this.ctx.libraryStore.acquireItemRef(itemId);
    try {
      const loadedDoc = await this.ctx.libraryStore.getVideoDocument(itemId, { strict: true });
      if (!loadedDoc) {
        return { ok: false, error: "无法读取视频编辑工程文件，已中止抽帧以避免泄露未脱敏画面" };
      }
      let activeDoc = loadedDoc.document;
      if (options.document !== undefined) {
        if (!isValidVideoProjectDocument(options.document)) {
          return { ok: false, error: "视频编辑工程数据无效，已中止抽帧以避免泄露未脱敏画面" };
        }
        activeDoc = migrateVideoDocumentToV2(options.document);
      }

      const fps = activeDoc && activeDoc.source.fps > 0 ? activeDoc.source.fps : 30;
      const frameDurationMs = 1000 / fps;
      // Input-seeking decoders (e.g. FFmpeg `-ss`) may advance to the next frame (+1 frame)
      // whose display interval spans another +1 frame, while macOS EOF fallback steps back up
      // to 34ms even at 60fps+, so widen both lead (2 frames) and trail (max(40ms, 1 frame)).
      const trailMarginMs = Math.max(40, frameDurationMs + 1);
      const initialRedactions = activeDoc
        ? collectRedactionsForTime(activeDoc, timeMs, frameDurationMs * 2 + 1, trailMarginMs)
        : [];

      const extracted = await this.ctx.backend.extractFrame(
        videoPath,
        timeMs,
        tempPngPath,
        initialRedactions.length > 0 ? { redactions: initialRedactions } : undefined,
      );
      if (!extracted.ok) {
        return { ok: false, error: extracted.error ?? "视频抽帧失败" };
      }

      // Deduplicate by exact RedactEffectBlock reference (never by block.id alone) so distinct
      // redaction regions are never silently dropped even if a legacy document shared an ID.
      const appliedBlocks = new Set<RedactEffectBlock>(
        extracted.redactionsApplied ? initialRedactions : [],
      );
      const pendingRedactions: RedactEffectBlock[] = [];
      const pendingBlockSet = new Set<RedactEffectBlock>();
      const pushPending = (blocks: readonly RedactEffectBlock[]): void => {
        for (const block of blocks) {
          if (appliedBlocks.has(block) || pendingBlockSet.has(block)) continue;
          pendingBlockSet.add(block);
          pendingRedactions.push(block);
        }
      };

      if (!extracted.redactionsApplied) {
        pushPending(initialRedactions);
      }
      if (extracted.actualTimeMs !== undefined && activeDoc) {
        // Also verify against the ACTUAL decoded frame display interval
        // `[actualTimeMs, actualTimeMs + actualFrameDurationMs)` so both VFR gaps and
        // long held VFR frames can never leak a redaction starting mid-frame.
        const actualLeadMs =
          extracted.actualFrameDurationMs !== undefined && extracted.actualFrameDurationMs > 0
            ? Math.max(frameDurationMs, extracted.actualFrameDurationMs) + 1
            : frameDurationMs + 1;
        pushPending(collectRedactionsForTime(activeDoc, extracted.actualTimeMs, actualLeadMs, 1));
      }

      // Fail closed if the backend could not determine the actual display duration of this
      // decoded frame (e.g. AVAssetReader demux failure on a VFR clip) while uncovered active
      // redactions still exist at or after the decoded frame's timestamp.
      const anchorFrameMs = extracted.actualTimeMs ?? timeMs;
      const hasUncoveredFutureRedaction =
        activeDoc !== null &&
        (extracted.actualFrameDurationMs === undefined || extracted.actualFrameDurationMs <= 0) &&
        activeDoc.effects.some(
          (effect) =>
            effect.enabled &&
            effect.kind === "redact" &&
            !appliedBlocks.has(effect) &&
            !pendingBlockSet.has(effect) &&
            (extracted.actualTimeMs === undefined || effect.sourceEndMs >= anchorFrameMs),
        );
      if (hasUncoveredFutureRedaction) {
        return {
          ok: false,
          error: "无法确认当前视频帧的精确持续时长，为防止隐私遮罩遗漏，请先导出成片后再抽帧",
        };
      }

      let pngBuffer: Buffer = await readFile(extracted.outputPath);
      if (pendingRedactions.length > 0) {
        if (!this.ctx.host.applyImageRedactions) {
          return {
            ok: false,
            error: "当前帧包含隐私遮罩，无法直接抽取未脱敏原帧，请先导出成片",
          };
        }
        pngBuffer = await this.ctx.host.applyImageRedactions(pngBuffer, pendingRedactions);
      }
      const safeScale = item.scaleFactor > 0 ? item.scaleFactor : 1;
      const physicalWidth = extracted.width || item.width;
      const physicalHeight = extracted.height || item.height;
      const logicalWidth = Math.max(1, Math.round(physicalWidth / safeScale));
      const logicalHeight = Math.max(1, Math.round(physicalHeight / safeScale));
      const frameItem = await this.ctx.libraryStore.createItem({
        pngBuffer,
        width: logicalWidth,
        height: logicalHeight,
        scaleFactor: safeScale,
        savedPath: null,
        appName: item.appName,
        windowTitle: item.windowTitle,
      });
      this.ctx.host.notifyCaptureCreated(frameItem);

      const action = options.action ?? "studio";
      if (action === "studio") {
        this.ctx.host.openItemInStudio(frameItem.id);
      } else if (action === "pin") {
        await this.ctx.host.createPinForImageItem(frameItem.id);
      } else if (action === "copy") {
        await this.ctx.host.writePngToClipboard(pngBuffer);
        this.ctx.host.showPreviewChip({
          item: frameItem,
          badgeText: "视频帧已复制",
          mediaKind: "image",
        });
      }

      return { ok: true, item: frameItem };
    } catch (error) {
      const message = error instanceof Error ? error.message : "视频抽帧失败";
      return { ok: false, error: message };
    } finally {
      this.ctx.libraryStore.releaseItemRef(itemId);
      await rm(tempPngPath, { force: true }).catch(() => undefined);
    }
  }

  async openQuickLook(itemId: string): Promise<{ ok: boolean; error?: string }> {
    const filePath = await this.ctx.libraryStore.getPrimaryMediaFilePath(itemId);
    if (!filePath) {
      return { ok: false, error: "找不到可预览的媒体文件" };
    }
    return this.ctx.host.openQuickLook(filePath);
  }

  getLatestExportedPath(itemId: string): string | null {
    if (this.ctx.libraryStore.getItem(itemId) === null) {
      this.latestExportedPaths.delete(itemId);
      this.latestExportedDigests.delete(itemId);
      this.latestExportedFileHashes.delete(itemId);
      this.latestExportedPresets.delete(itemId);
      return null;
    }
    return this.latestExportedPaths.get(itemId) ?? null;
  }

  getLatestExportedDigest(itemId: string): string | undefined {
    if (this.ctx.libraryStore.getItem(itemId) === null) {
      this.latestExportedPaths.delete(itemId);
      this.latestExportedDigests.delete(itemId);
      this.latestExportedFileHashes.delete(itemId);
      this.latestExportedPresets.delete(itemId);
      return undefined;
    }
    return this.latestExportedDigests.get(itemId);
  }

  getLatestExportedFileHash(itemId: string): string | undefined {
    if (this.ctx.libraryStore.getItem(itemId) === null) {
      this.latestExportedPaths.delete(itemId);
      this.latestExportedDigests.delete(itemId);
      this.latestExportedFileHashes.delete(itemId);
      this.latestExportedPresets.delete(itemId);
      return undefined;
    }
    return this.latestExportedFileHashes.get(itemId);
  }

  getLatestExportedPreset(itemId: string): VideoExportPreset | undefined {
    if (this.ctx.libraryStore.getItem(itemId) === null) {
      this.latestExportedPaths.delete(itemId);
      this.latestExportedDigests.delete(itemId);
      this.latestExportedFileHashes.delete(itemId);
      this.latestExportedPresets.delete(itemId);
      return undefined;
    }
    return this.latestExportedPresets.get(itemId);
  }

  private resolveExportPresetCompatibility(
    candidatePath: string,
    recordedPreset: VideoExportPreset | undefined,
    targetPreset: VideoExportPreset,
  ): {
    readonly effectivePreset: VideoExportPreset | undefined;
    readonly matchesTarget: boolean;
  } | null {
    const isGifPath = candidatePath.toLowerCase().endsWith(".gif");
    const effectivePreset: VideoExportPreset | undefined =
      recordedPreset ?? (isGifPath ? "gif-compact" : undefined);
    if (effectivePreset !== undefined) {
      if (
        (isGifPath && effectivePreset !== "gif-compact") ||
        (!isGifPath && effectivePreset === "gif-compact")
      ) {
        return null;
      }
      return { effectivePreset, matchesTarget: effectivePreset === targetPreset };
    }
    return {
      effectivePreset: undefined,
      matchesTarget: !isGifPath && targetPreset !== "gif-compact",
    };
  }

  async verifyExportedMediaCandidate(
    candidatePath: string | null | undefined,
    expectedDigest: string | undefined,
    expectedHash: string | undefined,
    currentDigest: string,
    itemHasVideoEdits: boolean,
    docHasEdits: boolean,
    rawVideoPath: string | null,
    expectedExportPreset: VideoExportPreset,
  ): Promise<{ readonly path: string; readonly expectedHash: string } | null> {
    if (!candidatePath || expectedHash === undefined) return null;
    const resolved = await resolveVideoMediaVariantPath({
      variant: "exported",
      latestExportedPath: candidatePath,
      rawVideoPath,
    });
    if (!resolved) return null;
    const digestMatches =
      expectedDigest === currentDigest ||
      (expectedDigest === undefined &&
        !itemHasVideoEdits &&
        !docHasEdits &&
        expectedExportPreset === "mp4-original");
    if (!digestMatches) return null;
    const actualHash = await computeFileSha256(resolved);
    return actualHash === expectedHash ? { path: resolved, expectedHash } : null;
  }

  /**
   * Resolves a verified share/drag/reveal media path for a video/GIF item:
   * - Validates `video.json` strictly and verifies digest + SHA-256 hash on every exported file.
   * - Always prefers the item-locked library `exported.*` copy over external Save-As paths.
   * - Never falls back to unredacted `raw.mp4` when edits exist, GIF mode is active, or an
   *   exported/saved variant fails verification.
   */
  async resolveVerifiedVideoMediaPath(
    itemId: string,
    variant?: StudioMediaDragVariant,
  ): Promise<string | null> {
    const item = this.ctx.libraryStore.getItem(itemId);
    if (!item || !isVideoAsset(item)) {
      return null;
    }
    return this.ctx.libraryStore.withItemLock(itemId, (lockToken) =>
      this.resolveVerifiedVideoMediaPathLocked(itemId, variant, lockToken),
    );
  }

  private async resolveVerifiedVideoExportLocked(
    itemId: string,
    lockToken: symbol,
    options?: { readonly allowPresetMismatchForHydration?: boolean },
  ): Promise<{
    readonly path: string;
    readonly preset?: VideoExportPreset;
    readonly staleLegacyDigest?: boolean;
  } | null> {
    const currentItem = this.ctx.libraryStore.getItem(itemId);
    if (!currentItem || !isVideoAsset(currentItem)) {
      return null;
    }
    const loadedDoc = await this.ctx.libraryStore.getVideoDocument(itemId, {
      strict: true,
      lockToken,
    });
    if (!loadedDoc) {
      return null;
    }
    const currentDigest = computeVideoDocumentDigest(loadedDoc.document);
    const docHasEdits = hasVideoEdits(loadedDoc.document);
    const allowPresetMismatchForHydration = options?.allowPresetMismatchForHydration === true;
    const [exportedLibraryPath, trustedSavedPath, rawVideoPath] = await Promise.all([
      this.ctx.libraryStore.resolveExportedFilePath(itemId, lockToken),
      this.ctx.libraryStore.getTrustedSavedPath(itemId, lockToken),
      this.ctx.libraryStore.resolveMediaFilePath(itemId, "raw"),
    ]);
    const latestExportedPath = this.getLatestExportedPath(itemId);
    const latestDigest = this.getLatestExportedDigest(itemId);
    const latestHash = this.getLatestExportedFileHash(itemId);
    const latestPreset = this.getLatestExportedPreset(itemId);
    const libraryDigest = this.ctx.libraryStore.getExportedDocumentDigest(itemId);
    const libraryHash = this.ctx.libraryStore.getExportedFileHash(itemId);
    const libraryPreset = this.ctx.libraryStore.getExportedPreset(itemId);

    const verifyCandidateForExport = async (
      candidatePath: string,
      recordedDigest: string | undefined,
      recordedHash: string | undefined,
      recordedPreset: VideoExportPreset | undefined,
    ): Promise<{
      readonly path: string;
      readonly preset?: VideoExportPreset;
      readonly staleLegacyDigest?: boolean;
    } | null> => {
      const compat = this.resolveExportPresetCompatibility(
        candidatePath,
        recordedPreset,
        loadedDoc.document.exportPreset,
      );
      if (!compat) {
        return null;
      }
      const { effectivePreset, matchesTarget } = compat;
      if (matchesTarget) {
        const verifiedExact = await this.verifyExportedMediaCandidate(
          candidatePath,
          recordedDigest,
          recordedHash,
          currentDigest,
          currentItem.hasVideoEdits === true,
          docHasEdits,
          rawVideoPath,
          loadedDoc.document.exportPreset,
        );
        if (verifiedExact) {
          return {
            path: verifiedExact.path,
            ...(effectivePreset ? { preset: effectivePreset } : {}),
          };
        }
      }
      if (
        allowPresetMismatchForHydration &&
        effectivePreset !== undefined &&
        effectivePreset !== loadedDoc.document.exportPreset
      ) {
        const presetDigest = computeVideoDocumentDigest({
          ...loadedDoc.document,
          exportPreset: effectivePreset,
        });
        const verifiedOtherPreset = await this.verifyExportedMediaCandidate(
          candidatePath,
          recordedDigest,
          recordedHash,
          presetDigest,
          currentItem.hasVideoEdits === true,
          docHasEdits,
          rawVideoPath,
          effectivePreset,
        );
        if (verifiedOtherPreset) {
          return { path: verifiedOtherPreset.path, preset: effectivePreset };
        }
        // Legacy cross-preset exports recorded `recordedDigest` with the document's original
        // preset while setting `exportedPresets` to the exported preset: flag stale so Studio
        // forces re-export consistently with drag & copy instead of leaving `needsExportSync=false`.
        const verifiedLegacyCrossPreset = await this.verifyExportedMediaCandidate(
          candidatePath,
          recordedDigest,
          recordedHash,
          currentDigest,
          currentItem.hasVideoEdits === true,
          docHasEdits,
          rawVideoPath,
          loadedDoc.document.exportPreset,
        );
        if (verifiedLegacyCrossPreset) {
          return {
            path: verifiedLegacyCrossPreset.path,
            preset: effectivePreset,
            staleLegacyDigest: true,
          };
        }
      }
      return null;
    };

    if (
      exportedLibraryPath &&
      (!latestExportedPath || (latestHash !== undefined && libraryHash === latestHash))
    ) {
      const libCandidatePreset =
        libraryPreset ??
        (latestHash !== undefined && libraryHash === latestHash ? latestPreset : undefined);
      const verifiedLib = await verifyCandidateForExport(
        exportedLibraryPath,
        libraryDigest,
        libraryHash,
        libCandidatePreset,
      );
      if (verifiedLib) {
        return verifiedLib;
      }
    }
    if (latestExportedPath) {
      return this.withExternalPathLock(latestExportedPath, async () => {
        if (this.getLatestExportedPath(itemId) !== latestExportedPath) {
          return null;
        }
        return verifyCandidateForExport(latestExportedPath, latestDigest, latestHash, latestPreset);
      });
    }
    if (trustedSavedPath) {
      return this.withExternalPathLock(trustedSavedPath, async () => {
        return verifyCandidateForExport(
          trustedSavedPath,
          libraryDigest,
          libraryHash,
          libraryPreset,
        );
      });
    }
    return null;
  }

  private async resolveVerifiedVideoMediaPathLocked(
    itemId: string,
    variant: StudioMediaDragVariant | undefined,
    lockToken: symbol,
  ): Promise<string | null> {
    if (variant === "exported") {
      const verified = await this.resolveVerifiedVideoExportLocked(itemId, lockToken);
      return verified?.path ?? null;
    }

    const currentItem = this.ctx.libraryStore.getItem(itemId);
    if (!currentItem || !isVideoAsset(currentItem)) {
      return null;
    }
    const loadedDoc = await this.ctx.libraryStore.getVideoDocument(itemId, {
      strict: true,
      lockToken,
    });
    if (!loadedDoc) {
      return null;
    }
    const currentDigest = computeVideoDocumentDigest(loadedDoc.document);
    const docHasEdits = hasVideoEdits(loadedDoc.document);
    const [exportedLibraryPath, trustedSavedPath, primaryPath, rawVideoPath] = await Promise.all([
      this.ctx.libraryStore.resolveExportedFilePath(itemId, lockToken),
      this.ctx.libraryStore.getTrustedSavedPath(itemId, lockToken),
      this.ctx.libraryStore.getPrimaryMediaFilePath(itemId, lockToken),
      this.ctx.libraryStore.resolveMediaFilePath(itemId, "raw"),
    ]);
    const latestExportedPath = this.getLatestExportedPath(itemId);
    const libraryDigest = this.ctx.libraryStore.getExportedDocumentDigest(itemId);
    const libraryHash = this.ctx.libraryStore.getExportedFileHash(itemId);

    if (variant === "primary") {
      if (currentItem.mediaKind === "gif") {
        const verified = await this.resolveVerifiedVideoExportLocked(itemId, lockToken);
        return verified?.path ?? null;
      }
      if (currentItem.hasVideoEdits || docHasEdits) {
        return null;
      }
      if (!primaryPath) {
        return null;
      }
      // When `.exported-invalidated` pins or preserves an exported file (`pin:` / `preserve:`),
      // `getPrimaryMediaFilePath()` returns that exported file rather than `raw.mp4`. Any
      // non-raw target (including a symlink `exported.mp4 -> raw.mp4`) MUST undergo digest + SHA-256
      // verification instead of receiving raw-file exemption.
      if (!(await this.isGenuineRawVideoFile(primaryPath, rawVideoPath))) {
        const verifiedPinned = await this.verifyExportedMediaCandidate(
          primaryPath,
          libraryDigest,
          libraryHash,
          currentDigest,
          false,
          docHasEdits,
          rawVideoPath,
          loadedDoc.document.exportPreset,
        );
        return verifiedPinned?.path ?? null;
      }
      return resolveVideoMediaVariantPath({
        variant: "primary",
        primaryPath,
      });
    }

    const verifiedExport = await this.resolveVerifiedVideoExportLocked(itemId, lockToken);
    if (verifiedExport) {
      return verifiedExport.path;
    }
    if (
      currentItem.hasVideoEdits ||
      docHasEdits ||
      currentItem.mediaKind === "gif" ||
      Boolean(exportedLibraryPath) ||
      Boolean(trustedSavedPath) ||
      Boolean(latestExportedPath)
    ) {
      return null;
    }
    if (!primaryPath) {
      return null;
    }
    if (!(await this.isGenuineRawVideoFile(primaryPath, rawVideoPath))) {
      return null;
    }
    return resolveVideoMediaVariantPath({
      variant: "primary",
      primaryPath,
    });
  }

  /**
   * Copies a verified media file into an immutable Snap-owned per-copy snapshot so OS file-URL
   * clipboards (macOS NSURL / Windows FileDropList) remain safe for delayed paste even if a later
   * export or Save-As overwrites either an external path or the in-library `exported.mp4`.
   */
  async materializeClipboardCopyPath(
    itemId: string,
    sourcePath: string,
    expectedHash: string,
  ): Promise<string | null> {
    const rawExt = extname(sourcePath).toLowerCase();
    const ext =
      rawExt === ".gif" || rawExt === ".mov" || rawExt === ".webm" || rawExt === ".mp4"
        ? rawExt
        : ".mp4";
    const candidateDirs = [
      join(this.ctx.libraryStore.getBaseDir(), ".clipboard-cache"),
      join(tmpdir(), "snap-clipboard-cache"),
    ];
    for (const cacheDir of candidateDirs) {
      try {
        let existingStat: Awaited<ReturnType<typeof lstat>> | null = null;
        try {
          existingStat = await lstat(cacheDir);
        } catch (error) {
          const code =
            error && typeof error === "object" && "code" in error
              ? (error as { code?: unknown }).code
              : undefined;
          if (code !== "ENOENT") {
            continue;
          }
        }
        if (existingStat && (!existingStat.isDirectory() || existingStat.isSymbolicLink())) {
          continue;
        }
        if (!existingStat) {
          await mkdir(cacheDir, { recursive: true });
        }
        if (!(await isGenuineDirectChildDir(cacheDir))) {
          continue;
        }
        const safeItemId = itemId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "item";
        const targetPath = join(cacheDir, `snap-clip-${safeItemId}-${randomUUID()}${ext}`);
        await copyFile(sourcePath, targetPath);
        const copiedStat = await lstat(targetPath).catch(() => null);
        if (!copiedStat || !copiedStat.isFile() || copiedStat.isSymbolicLink()) {
          await rm(targetPath, { force: true }).catch(() => undefined);
          return null;
        }
        const actualHash = await computeFileSha256(targetPath);
        if (actualHash !== expectedHash) {
          await rm(targetPath, { force: true }).catch(() => undefined);
          return null;
        }
        // Best-effort cap Snap-owned snapshot count at 16 most recent files — NEVER prune
        // unrelated files, symlinks, or non-owned entries inside cacheDir.
        void (async () => {
          if (!(await isGenuineDirectChildDir(cacheDir))) return;
          const entries = await readdir(cacheDir);
          const ownedNames = entries.filter((name) => SNAP_CLIPBOARD_SNAPSHOT_PATTERN.test(name));
          if (ownedNames.length <= 16) return;
          const stamped: Array<{ readonly full: string; readonly mtimeMs: number }> = [];
          for (const name of ownedNames) {
            const full = join(cacheDir, name);
            const st = await lstat(full).catch(() => null);
            if (!st || !st.isFile() || st.isSymbolicLink()) continue;
            stamped.push({ full, mtimeMs: st.mtimeMs });
          }
          if (stamped.length <= 16) return;
          stamped.sort((a, b) => b.mtimeMs - a.mtimeMs);
          for (const stale of stamped.slice(16)) {
            if (stale.full === targetPath) continue;
            await rm(stale.full, { force: true }).catch(() => undefined);
          }
        })().catch(() => undefined);
        return targetPath;
      } catch {
        // Try fallback cache directory
      }
    }
    return null;
  }

  async copyVideoItem(itemId: string): Promise<{ ok: boolean }> {
    const item = this.ctx.libraryStore.getItem(itemId);
    if (!item || !isVideoAsset(item)) {
      return { ok: false };
    }
    // Phase 1 (unlocked pre-check): validate video.json strictly and inspect candidate files so
    // any concurrent document save or external-path replacement settles before locked delivery.
    const initialLoadedDoc = await this.ctx.libraryStore.getVideoDocument(itemId, { strict: true });
    if (!initialLoadedDoc) {
      return { ok: false };
    }
    const initialDigest = computeVideoDocumentDigest(initialLoadedDoc.document);
    const initialDocHasEdits = hasVideoEdits(initialLoadedDoc.document);
    const [initialExportedLibraryPath, initialTrustedSavedPath, initialRawVideoPath] =
      await Promise.all([
        this.ctx.libraryStore.resolveMediaFilePath(itemId, "exported"),
        this.ctx.libraryStore.getTrustedSavedPath(itemId),
        this.ctx.libraryStore.resolveMediaFilePath(itemId, "raw"),
      ]);
    const initialLatestExportedPath = this.getLatestExportedPath(itemId);
    const initialLatestDigest = this.getLatestExportedDigest(itemId);
    const initialLatestHash = this.getLatestExportedFileHash(itemId);
    const initialLatestPreset = this.getLatestExportedPreset(itemId);
    const initialLibraryDigest = this.ctx.libraryStore.getExportedDocumentDigest(itemId);
    const initialLibraryHash = this.ctx.libraryStore.getExportedFileHash(itemId);
    const initialLibraryPreset = this.ctx.libraryStore.getExportedPreset(itemId);

    let preCheckedCandidate: {
      readonly source: "library" | "latest" | "saved";
      readonly path: string;
      readonly expectedHash: string;
    } | null = null;
    if (
      initialExportedLibraryPath &&
      (!initialLatestExportedPath ||
        (initialLatestHash !== undefined && initialLibraryHash === initialLatestHash))
    ) {
      const libPreset =
        initialLibraryPreset ??
        (initialLatestHash !== undefined && initialLibraryHash === initialLatestHash
          ? initialLatestPreset
          : undefined);
      const compat = this.resolveExportPresetCompatibility(
        initialExportedLibraryPath,
        libPreset,
        initialLoadedDoc.document.exportPreset,
      );
      if (compat?.matchesTarget) {
        const verified = await this.verifyExportedMediaCandidate(
          initialExportedLibraryPath,
          initialLibraryDigest,
          initialLibraryHash,
          initialDigest,
          item.hasVideoEdits === true,
          initialDocHasEdits,
          initialRawVideoPath,
          initialLoadedDoc.document.exportPreset,
        );
        if (verified) {
          preCheckedCandidate = { source: "library", ...verified };
        }
      }
    }
    if (!preCheckedCandidate && initialLatestExportedPath) {
      const compat = this.resolveExportPresetCompatibility(
        initialLatestExportedPath,
        initialLatestPreset,
        initialLoadedDoc.document.exportPreset,
      );
      if (compat?.matchesTarget) {
        const verified = await this.verifyExportedMediaCandidate(
          initialLatestExportedPath,
          initialLatestDigest,
          initialLatestHash,
          initialDigest,
          item.hasVideoEdits === true,
          initialDocHasEdits,
          initialRawVideoPath,
          initialLoadedDoc.document.exportPreset,
        );
        if (verified) {
          preCheckedCandidate = { source: "latest", ...verified };
        }
      }
    }
    if (!preCheckedCandidate && !initialLatestExportedPath && initialTrustedSavedPath) {
      const compat = this.resolveExportPresetCompatibility(
        initialTrustedSavedPath,
        initialLibraryPreset,
        initialLoadedDoc.document.exportPreset,
      );
      if (compat?.matchesTarget) {
        const verified = await this.verifyExportedMediaCandidate(
          initialTrustedSavedPath,
          initialLibraryDigest,
          initialLibraryHash,
          initialDigest,
          item.hasVideoEdits === true,
          initialDocHasEdits,
          initialRawVideoPath,
          initialLoadedDoc.document.exportPreset,
        );
        if (verified) {
          preCheckedCandidate = { source: "saved", ...verified };
        }
      }
    }

    // Phase 2 (serialized commit + itemLock + externalPathLock): re-read strict video.json,
    // re-verify digest and SHA-256 hash, and execute clipboard delivery atomically against
    // concurrent saveVideoDocument() saves and external exportVideo() renames.
    type LockedCopyOutcome =
      | { readonly status: "done"; readonly ok: boolean }
      | { readonly status: "re-export"; readonly preset: VideoExportPreset };

    const outcome: LockedCopyOutcome = await this.runItemExportCommit(itemId, async () =>
      this.ctx.libraryStore.withItemLock(itemId, async (lockToken): Promise<LockedCopyOutcome> => {
        const latestItem = this.ctx.libraryStore.getItem(itemId);
        if (!latestItem || !isVideoAsset(latestItem)) {
          return { status: "done", ok: false };
        }
        const loadedDoc = await this.ctx.libraryStore.getVideoDocument(itemId, {
          strict: true,
          lockToken,
        });
        if (!loadedDoc) {
          return { status: "done", ok: false };
        }
        const currentDigest = computeVideoDocumentDigest(loadedDoc.document);
        const docHasEdits = hasVideoEdits(loadedDoc.document);
        const preset =
          loadedDoc.document.exportPreset ??
          (latestItem.mediaKind === "gif" ? "gif-compact" : "mp4-original");

        const [exportedLibraryPath, trustedSavedPath, primaryPath, rawVideoPath] =
          await Promise.all([
            this.ctx.libraryStore.resolveExportedFilePath(itemId, lockToken),
            this.ctx.libraryStore.getTrustedSavedPath(itemId, lockToken),
            this.ctx.libraryStore.getPrimaryMediaFilePath(itemId, lockToken),
            this.ctx.libraryStore.resolveMediaFilePath(itemId, "raw"),
          ]);
        const latestExportedPath = this.getLatestExportedPath(itemId);
        const latestDigest = this.getLatestExportedDigest(itemId);
        const latestHash = this.getLatestExportedFileHash(itemId);
        const latestPreset = this.getLatestExportedPreset(itemId);
        const libraryDigest = this.ctx.libraryStore.getExportedDocumentDigest(itemId);
        const libraryHash = this.ctx.libraryStore.getExportedFileHash(itemId);
        const libraryPreset = this.ctx.libraryStore.getExportedPreset(itemId);

        if (
          exportedLibraryPath &&
          (!latestExportedPath || (latestHash !== undefined && libraryHash === latestHash))
        ) {
          const libPreset =
            libraryPreset ??
            (latestHash !== undefined && libraryHash === latestHash ? latestPreset : undefined);
          const libCompat = this.resolveExportPresetCompatibility(
            exportedLibraryPath,
            libPreset,
            loadedDoc.document.exportPreset,
          );
          const verifiedLib = libCompat?.matchesTarget
            ? await this.verifyExportedMediaCandidate(
                exportedLibraryPath,
                libraryDigest,
                libraryHash,
                currentDigest,
                latestItem.hasVideoEdits === true,
                docHasEdits,
                rawVideoPath,
                loadedDoc.document.exportPreset,
              )
            : null;
          if (verifiedLib) {
            const isolatedLibPath = await this.materializeClipboardCopyPath(
              itemId,
              verifiedLib.path,
              verifiedLib.expectedHash,
            );
            if (!isolatedLibPath) {
              return { status: "done", ok: false };
            }
            try {
              const res = await this.ctx.backend.copyFileToClipboard(isolatedLibPath);
              return { status: "done", ok: res.ok };
            } catch {
              return { status: "done", ok: false };
            }
          }
        }

        const externalCandidate = latestExportedPath
          ? {
              source: "latest" as const,
              path: latestExportedPath,
              expectedDigest: latestDigest,
              expectedHash: latestHash,
              recordedPreset: latestPreset,
            }
          : trustedSavedPath
            ? {
                source: "saved" as const,
                path: trustedSavedPath,
                expectedDigest: libraryDigest,
                expectedHash: libraryHash,
                recordedPreset: libraryPreset,
              }
            : null;

        if (externalCandidate && externalCandidate.expectedHash !== undefined) {
          const extCompat = this.resolveExportPresetCompatibility(
            externalCandidate.path,
            externalCandidate.recordedPreset,
            loadedDoc.document.exportPreset,
          );
          const externalCopied = extCompat?.matchesTarget
            ? await this.withExternalPathLock(
                externalCandidate.path,
                async (): Promise<{ readonly ok: boolean } | null> => {
                  if (
                    externalCandidate.source === "latest" &&
                    this.getLatestExportedPath(itemId) !== externalCandidate.path
                  ) {
                    return null;
                  }
                  const verifiedExt = await this.verifyExportedMediaCandidate(
                    externalCandidate.path,
                    externalCandidate.expectedDigest,
                    externalCandidate.expectedHash,
                    currentDigest,
                    latestItem.hasVideoEdits === true,
                    docHasEdits,
                    rawVideoPath,
                    loadedDoc.document.exportPreset,
                  );
                  if (!verifiedExt) {
                    return null;
                  }
                  // Materialize an immutable private snapshot while holding the external path lock so
                  // delayed OS clipboard pastes are never affected if another video later overwrites
                  // the shared external Save-As path.
                  const isolatedCopyPath = await this.materializeClipboardCopyPath(
                    itemId,
                    verifiedExt.path,
                    verifiedExt.expectedHash,
                  );
                  if (!isolatedCopyPath) {
                    return null;
                  }
                  try {
                    const res = await this.ctx.backend.copyFileToClipboard(isolatedCopyPath);
                    return { ok: res.ok };
                  } catch {
                    return { ok: false };
                  }
                },
              )
            : null;
          if (externalCopied !== null) {
            return { status: "done", ok: externalCopied.ok };
          }
        }

        if (
          latestItem.hasVideoEdits ||
          docHasEdits ||
          latestItem.mediaKind === "gif" ||
          Boolean(exportedLibraryPath) ||
          Boolean(trustedSavedPath) ||
          Boolean(latestExportedPath) ||
          preCheckedCandidate !== null ||
          currentDigest !== initialDigest
        ) {
          return { status: "re-export", preset };
        }

        if (!primaryPath) {
          return { status: "done", ok: false };
        }
        if (!(await this.isGenuineRawVideoFile(primaryPath, rawVideoPath))) {
          return { status: "re-export", preset };
        }
        const rawHash = await computeFileSha256(primaryPath);
        if (!rawHash) {
          return { status: "done", ok: false };
        }
        const isolatedPrimaryPath = await this.materializeClipboardCopyPath(
          itemId,
          primaryPath,
          rawHash,
        );
        if (!isolatedPrimaryPath) {
          return { status: "done", ok: false };
        }
        try {
          const res = await this.ctx.backend.copyFileToClipboard(isolatedPrimaryPath);
          return { status: "done", ok: res.ok };
        } catch {
          return { status: "done", ok: false };
        }
      }),
    );

    if (outcome.status === "done") {
      return { ok: outcome.ok };
    }

    // Never pass the pre-await document snapshot back into exportVideo(): exportVideo() strictly
    // reloads the latest video.json from disk and will not overwrite concurrent redacted saves.
    // Retry automatically if video.json was edited concurrently during transcode (`staleDocument`).
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const latestDoc = await this.ctx.libraryStore.getVideoDocument(itemId, { strict: true });
      const latestItem = this.ctx.libraryStore.getItem(itemId);
      if (!latestDoc || !latestItem || !isVideoAsset(latestItem)) {
        return { ok: false };
      }
      const preset =
        latestDoc.document.exportPreset ??
        (latestItem.mediaKind === "gif" ? "gif-compact" : "mp4-original");
      const exported = await this.exportVideo({
        itemId,
        preset,
        mode: "copy",
      });
      if (exported.ok) {
        return { ok: exported.copiedToClipboard !== false };
      }
      if (!exported.staleDocument) {
        return { ok: false };
      }
    }
    return { ok: false };
  }

  getTrackedExportPaths(): readonly string[] {
    const paths: string[] = [];
    for (const [itemId, filePath] of this.latestExportedPaths.entries()) {
      if (this.ctx.libraryStore.getItem(itemId) !== null) {
        paths.push(filePath);
      }
    }
    return paths;
  }

  invalidateTimelinePreview(itemId: string): void {
    this.timelinePreviewCache.delete(itemId);
    this.timelinePreviewInFlight.delete(itemId);
  }

  pruneStaleCaches(): void {
    for (const key of Array.from(this.timelinePreviewCache.keys())) {
      if (this.ctx.libraryStore.getItem(key) === null) {
        this.timelinePreviewCache.delete(key);
      }
    }
    for (const key of Array.from(this.latestExportedPaths.keys())) {
      if (this.ctx.libraryStore.getItem(key) === null) {
        this.latestExportedPaths.delete(key);
        this.latestExportedDigests.delete(key);
        this.latestExportedFileHashes.delete(key);
      }
    }
    for (const key of Array.from(this.latestExportedDigests.keys())) {
      if (this.ctx.libraryStore.getItem(key) === null) {
        this.latestExportedDigests.delete(key);
      }
    }
    for (const key of Array.from(this.latestExportedFileHashes.keys())) {
      if (this.ctx.libraryStore.getItem(key) === null) {
        this.latestExportedFileHashes.delete(key);
      }
    }
  }

  async getVideoTimelinePreview(itemId: string): Promise<VideoTimelinePreview> {
    const cached = this.timelinePreviewCache.get(itemId);
    if (cached) {
      if (this.ctx.libraryStore.getItem(itemId) === null) {
        this.timelinePreviewCache.delete(itemId);
      } else {
        // Refresh true LRU recency
        this.timelinePreviewCache.delete(itemId);
        this.timelinePreviewCache.set(itemId, cached);
        return cached;
      }
    }

    const inFlight = this.timelinePreviewInFlight.get(itemId);
    if (inFlight) {
      return inFlight;
    }

    const item = this.ctx.libraryStore.getItem(itemId);
    if (!item || !isVideoAsset(item)) {
      return {
        ok: false,
        durationMs: 0,
        hasAudio: false,
        thumbnails: [],
        waveformPeaks: [],
        error: "找不到视频资产",
      };
    }
    if (!this.ctx.backend.isAvailable() || !this.ctx.backend.getTimelinePreview) {
      return {
        ok: false,
        durationMs: item.durationMs ?? 0,
        hasAudio: Boolean(item.hasSystemAudio || item.hasMicAudio),
        thumbnails: [],
        waveformPeaks: [],
        error: "原生胶片与波形预览不可用",
      };
    }
    const videoPath = this.ctx.libraryStore.getVideoFilePath(itemId);
    if (!videoPath) {
      return {
        ok: false,
        durationMs: item.durationMs ?? 0,
        hasAudio: Boolean(item.hasSystemAudio || item.hasMicAudio),
        thumbnails: [],
        waveformPeaks: [],
        error: "视频源文件不存在",
      };
    }

    const getTimelinePreviewFn = this.ctx.backend.getTimelinePreview.bind(this.ctx.backend);
    let loadPromise!: Promise<VideoTimelinePreview>;
    loadPromise = (async (): Promise<VideoTimelinePreview> => {
      this.ctx.libraryStore.acquireItemRef(itemId);
      try {
        const preview = await getTimelinePreviewFn(videoPath, {
          frameCount: 12,
          peakCount: 180,
          thumbWidth: 180,
        });
        const isCurrentFlight = this.timelinePreviewInFlight.get(itemId) === loadPromise;
        const isCacheable =
          isCurrentFlight &&
          preview.ok &&
          (preview.thumbnails.length > 0 || preview.durationMs === 0) &&
          this.ctx.libraryStore.getItem(itemId) !== null;
        if (isCacheable) {
          if (this.timelinePreviewCache.has(itemId)) {
            this.timelinePreviewCache.delete(itemId);
          } else if (this.timelinePreviewCache.size >= 32) {
            const oldestKey = this.timelinePreviewCache.keys().next().value;
            if (oldestKey) {
              this.timelinePreviewCache.delete(oldestKey);
            }
          }
          this.timelinePreviewCache.set(itemId, preview);
        }
        return preview;
      } catch (error) {
        return {
          ok: false,
          durationMs: item.durationMs ?? 0,
          hasAudio: Boolean(item.hasSystemAudio || item.hasMicAudio),
          thumbnails: [],
          waveformPeaks: [],
          error: error instanceof Error ? error.message : "生成时间轴缩略图失败",
        };
      } finally {
        this.ctx.libraryStore.releaseItemRef(itemId);
        if (this.timelinePreviewInFlight.get(itemId) === loadPromise) {
          this.timelinePreviewInFlight.delete(itemId);
        }
      }
    })();

    this.timelinePreviewInFlight.set(itemId, loadPromise);
    return loadPromise;
  }
}
