import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  access,
  copyFile,
  lstat,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, extname, join, resolve as resolvePath } from "node:path";
import type { AnnotationNode, Rect, SnapDocument } from "@snap/core";
import { normalizeComparablePath } from "../../shared/platform";
import {
  EXPORTED_BACKUP_PATTERN,
  EXPORTED_INVALIDATED_MARKER,
  EXPORTED_MARKER_BACKUP_PATTERN,
  SAFE_EXPORTED_FILENAME_PATTERN,
} from "./schema";

export async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function readPngDimensions(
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

export function needsPhysicalToLogicalScaleFix(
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

export function scaleAnnotationNode(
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
    case "loupe":
      return {
        ...node,
        strokeWidth,
        rect: scaleRect(node.rect),
      };
    case "image":
      return {
        ...node,
        strokeWidth,
        rect: scaleRect(node.rect),
        borderRadius: Math.max(0, Math.round(node.borderRadius * avgScale)),
      };
  }
}

export function scaleSnapDocumentToLogical(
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

  const nextCutouts = doc.cutouts
    ?.map((strip) => ({
      ...strip,
      start: Math.round(strip.start * (strip.axis === "horizontal" ? sy : sx)),
      end: Math.round(strip.end * (strip.axis === "horizontal" ? sy : sx)),
    }))
    .filter((strip) => strip.end > strip.start);

  const { cutouts: _previousCutouts, ...restDoc } = doc;
  return {
    ...restDoc,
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
    ...(nextCutouts && nextCutouts.length > 0 ? { cutouts: nextCutouts } : {}),
  };
}

export async function writeFileAtomic(targetPath: string, data: Buffer | string): Promise<void> {
  const tmpPath = `${targetPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpPath, data);
    await rename(tmpPath, targetPath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function resolveComparableFilePath(filePath: string): Promise<string> {
  const real = await realpath(filePath).catch(() => resolvePath(filePath));
  return normalizeComparablePath(real, process.platform);
}

export function getErrnoCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

export function formatExportedMarker(
  mode: "preserve" | "pin",
  fileName: string,
  timestampMs: number,
): string {
  return `${mode}:${fileName}:${Math.max(1, Math.floor(timestampMs))}`;
}

export type ExportedInvalidationState =
  | { readonly status: "none" }
  | { readonly status: "unreadable" }
  | {
      readonly status: "invalidated";
      readonly preservedName: string | null;
      readonly preservedMode: "preserve" | "pin" | null;
      readonly timestampMs: number;
    };

export interface IndexExportedState {
  readonly fileName: string;
  readonly timestampMs: number;
}

export function resolveEffectiveInvalidation(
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

export function parseExportedInvalidationMarkerContent(raw: string): ExportedInvalidationState {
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

export async function probeFilePresence(
  filePath: string,
): Promise<"exists" | "missing" | "unreadable"> {
  try {
    await access(filePath, fsConstants.R_OK);
    return "exists";
  } catch (error) {
    return getErrnoCode(error) === "ENOENT" ? "missing" : "unreadable";
  }
}

export type PathLstatKind = "missing" | "symlink" | "dir" | "file" | "other" | "unreadable";

export async function probePathLstat(filePath: string): Promise<PathLstatKind> {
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
export async function probeRealDirUnderParent(targetPath: string): Promise<PathLstatKind> {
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

export async function probeRegularFileUnderParent(targetPath: string): Promise<PathLstatKind> {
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

export type DiscardMarkerProbeResult =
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
export async function writeStagingMarkerSafely(
  markerPath: string,
  content: string,
): Promise<boolean> {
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

export async function unlinkLinkOrJunction(linkPath: string): Promise<void> {
  try {
    await unlink(linkPath);
  } catch {
    // On Windows, removing a directory symlink or NTFS junction requires rmdir (which only removes
    // the reparse point itself and never traverses into or deletes the target directory's contents).
    await rmdir(linkPath).catch(() => undefined);
  }
}

export async function readDiskMarkerTimestamp(itemDir: string): Promise<{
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

export async function readExportedInvalidationState(
  itemDir: string,
): Promise<ExportedInvalidationState> {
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

export async function restoreBackupFile(backupPath: string, origPath: string): Promise<boolean> {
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

export interface BackupRecoveryOutcome {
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

export async function cleanupUnknownEvidenceBackups(recovery: BackupRecoveryOutcome): Promise<{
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

export function markUnknownEvidencePending(recovery: BackupRecoveryOutcome): {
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

export async function recoverOrCleanExportedBackups(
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

export async function moveOrCopyFile(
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

export function normalizeExportExtension(filePath: string): ".mp4" | ".gif" | ".mov" | ".webm" {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".gif" || ext === ".mov" || ext === ".webm" || ext === ".mp4") {
    return ext;
  }
  return ".mp4";
}
