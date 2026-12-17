import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { normalizeComparablePath } from "../../../shared/platform";

export const WINDOWS_RECORDING_PARTS_DIR = "win-parts";
export const WINDOWS_RECORDING_PARTS_META_FILE = "parts-meta.json";
export const WINDOWS_RECORDING_PARTS_ABNORMAL_FILE = "parts-abnormal.json";

export interface WindowsPartsMeta {
  readonly expectedSegmentCount: number;
  readonly expectedDurationMs: number;
  readonly abnormalStop?: boolean;
  readonly stopErrorDetail?: string;
  readonly confirmedParts?: readonly string[];
  readonly unconfirmedParts?: readonly string[];
}

function parsePartNameList(value: unknown): readonly string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || !/^part-\d+\.mp4$/i.test(entry)) {
      return null;
    }
    out.push(entry);
  }
  return out;
}

function parsePartsMetaJson(raw: string): WindowsPartsMeta | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (
      typeof rec.expectedSegmentCount !== "number" ||
      !Number.isInteger(rec.expectedSegmentCount) ||
      rec.expectedSegmentCount < 0
    ) {
      return null;
    }
    if (
      typeof rec.expectedDurationMs !== "number" ||
      !Number.isFinite(rec.expectedDurationMs) ||
      rec.expectedDurationMs < 0
    ) {
      return null;
    }
    if (rec.abnormalStop !== undefined && typeof rec.abnormalStop !== "boolean") {
      return null;
    }
    if (rec.stopErrorDetail !== undefined && typeof rec.stopErrorDetail !== "string") {
      return null;
    }
    const confirmedParts = parsePartNameList(rec.confirmedParts);
    const unconfirmedParts = parsePartNameList(rec.unconfirmedParts);
    if (confirmedParts === null || unconfirmedParts === null) {
      return null;
    }
    return {
      expectedSegmentCount: rec.expectedSegmentCount,
      expectedDurationMs: Math.round(rec.expectedDurationMs),
      ...(rec.abnormalStop === true ? { abnormalStop: true } : {}),
      ...(typeof rec.stopErrorDetail === "string" && rec.stopErrorDetail.length > 0
        ? { stopErrorDetail: rec.stopErrorDetail }
        : {}),
      ...(rec.confirmedParts !== undefined ? { confirmedParts } : {}),
      ...(rec.unconfirmedParts !== undefined ? { unconfirmedParts } : {}),
    };
  } catch {
    return null;
  }
}

async function readOptionalMetaFile(
  filePath: string,
): Promise<
  | { readonly status: "ok"; readonly raw: string }
  | { readonly status: "missing" }
  | { readonly status: "error" }
> {
  try {
    const raw = await readFile(filePath, "utf8");
    return { status: "ok", raw };
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code === "ENOENT") {
      return { status: "missing" };
    }
    return { status: "error" };
  }
}

export async function readWindowsPartsMeta(partsDir: string): Promise<WindowsPartsMeta | null> {
  const [progressRes, abnormalRes] = await Promise.all([
    readOptionalMetaFile(join(partsDir, WINDOWS_RECORDING_PARTS_META_FILE)),
    readOptionalMetaFile(join(partsDir, WINDOWS_RECORDING_PARTS_ABNORMAL_FILE)),
  ]);
  const progressMeta = progressRes.status === "ok" ? parsePartsMetaJson(progressRes.raw) : null;
  const abnormalMeta = abnormalRes.status === "ok" ? parsePartsMetaJson(abnormalRes.raw) : null;
  // Fail closed on any non-ENOENT read error OR corrupt/empty parts-meta.json (e.g. truncated
  // JSON `{` or `{}` missing expectedSegmentCount >= 1) so recovery never misclassifies an
  // abnormal/corrupt session as complete and deletes original segments.
  const hasAbnormalFile = abnormalRes.status === "ok" || abnormalRes.status === "error";
  const progressCorruptOrUnreadable =
    progressRes.status === "error" ||
    (progressRes.status === "ok" &&
      (progressMeta === null ||
        (!progressMeta.abnormalStop &&
          (progressMeta.expectedSegmentCount <= 0 || progressMeta.expectedDurationMs <= 0))));
  if (!progressMeta && !abnormalMeta && !hasAbnormalFile && !progressCorruptOrUnreadable) {
    return null;
  }
  const expectedSegmentCount = Math.max(
    progressMeta?.expectedSegmentCount ?? 0,
    abnormalMeta?.expectedSegmentCount ?? 0,
  );
  const expectedDurationMs = Math.max(
    progressMeta?.expectedDurationMs ?? 0,
    abnormalMeta?.expectedDurationMs ?? 0,
  );
  const abnormalStop = Boolean(
    hasAbnormalFile ||
    progressCorruptOrUnreadable ||
    progressMeta?.abnormalStop ||
    abnormalMeta?.abnormalStop,
  );
  const stopErrorDetail = abnormalMeta?.stopErrorDetail ?? progressMeta?.stopErrorDetail;
  const confirmedMerged = new Set<string>();
  for (const name of progressMeta?.confirmedParts ?? []) confirmedMerged.add(name);
  for (const name of abnormalMeta?.confirmedParts ?? []) confirmedMerged.add(name);
  const unconfirmedMerged = new Set<string>();
  for (const name of progressMeta?.unconfirmedParts ?? []) unconfirmedMerged.add(name);
  for (const name of abnormalMeta?.unconfirmedParts ?? []) unconfirmedMerged.add(name);
  for (const confirmedName of confirmedMerged) {
    unconfirmedMerged.delete(confirmedName);
  }
  const hasConfirmedField =
    progressMeta?.confirmedParts !== undefined || abnormalMeta?.confirmedParts !== undefined;
  return {
    expectedSegmentCount,
    expectedDurationMs,
    ...(abnormalStop ? { abnormalStop: true } : {}),
    ...(stopErrorDetail ? { stopErrorDetail } : {}),
    ...(hasConfirmedField ? { confirmedParts: Array.from(confirmedMerged).toSorted() } : {}),
    ...(unconfirmedMerged.size > 0
      ? { unconfirmedParts: Array.from(unconfirmedMerged).toSorted() }
      : {}),
  };
}

export async function isGenuineRegularFileUnderParent(targetPath: string): Promise<boolean> {
  try {
    const st = await lstat(targetPath);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    const [resolvedTarget, resolvedParent] = await Promise.all([
      realpath(targetPath),
      realpath(dirname(targetPath)),
    ]);
    return (
      normalizeComparablePath(resolvedTarget, process.platform) ===
      normalizeComparablePath(join(resolvedParent, basename(targetPath)), process.platform)
    );
  } catch {
    return false;
  }
}

export async function probeGenuineDirUnderParent(
  targetPath: string,
): Promise<"ok" | "missing" | "unreadable_or_invalid"> {
  try {
    const st = await lstat(targetPath);
    if (!st.isDirectory() || st.isSymbolicLink()) return "unreadable_or_invalid";
    const [resolvedTarget, resolvedParent] = await Promise.all([
      realpath(targetPath),
      realpath(dirname(targetPath)),
    ]);
    return normalizeComparablePath(resolvedTarget, process.platform) ===
      normalizeComparablePath(join(resolvedParent, basename(targetPath)), process.platform)
      ? "ok"
      : "unreadable_or_invalid";
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code === "ENOENT") {
      return "missing";
    }
    return "unreadable_or_invalid";
  }
}

export async function isGenuineDirUnderParent(targetPath: string): Promise<boolean> {
  return (await probeGenuineDirUnderParent(targetPath)) === "ok";
}

export async function scanWinPartFiles(partsDir: string): Promise<{
  readonly files: string[];
  readonly hasMissingOrEmptySegments: boolean;
  readonly meta: WindowsPartsMeta | null;
}> {
  const dirProbe = await probeGenuineDirUnderParent(partsDir);
  if (dirProbe === "missing") {
    return { files: [], hasMissingOrEmptySegments: false, meta: null };
  }
  if (dirProbe === "unreadable_or_invalid") {
    return { files: [], hasMissingOrEmptySegments: true, meta: null };
  }
  const meta = await readWindowsPartsMeta(partsDir);
  let entries: string[];
  try {
    entries = await readdir(partsDir);
  } catch {
    return { files: [], hasMissingOrEmptySegments: true, meta };
  }
  const unconfirmedLower = new Set(
    (meta?.unconfirmedParts ?? []).map((name) => name.toLowerCase()),
  );
  const unconfirmedIndices = new Set<number>();
  for (const name of meta?.unconfirmedParts ?? []) {
    const m = /^part-(\d+)\.mp4$/i.exec(name);
    if (m?.[1]) {
      const idx = Number.parseInt(m[1], 10);
      if (Number.isFinite(idx) && idx >= 0) {
        unconfirmedIndices.add(idx);
      }
    }
  }
  for (const name of entries) {
    const isoMatch = /^unconfirmed-resume-part-(\d+)\.mp4$/i.exec(name);
    if (isoMatch?.[1]) {
      const idx = Number.parseInt(isoMatch[1], 10);
      if (Number.isFinite(idx) && idx >= 0) {
        unconfirmedIndices.add(idx);
      }
    }
  }

  const confirmedLower = new Set((meta?.confirmedParts ?? []).map((name) => name.toLowerCase()));
  const parsedParts: Array<{ readonly index: number; readonly name: string }> = [];
  let hasMissingOrEmptySegments = false;
  for (const name of entries) {
    const match = /^part-(\d+)\.mp4$/i.exec(name);
    if (!match?.[1]) continue;
    const index = Number.parseInt(match[1], 10);
    if (!Number.isFinite(index) || index < 0) continue;
    const nameLower = name.toLowerCase();
    if (unconfirmedLower.has(nameLower)) {
      // Unrenamed `part-NNN.mp4` still sitting on disk (not isolated as `unconfirmed-resume-part-`):
      // exclude from auto-merge so unconfirmed frames never leak, and if non-empty or unreadable,
      // flag `hasMissingOrEmptySegments` so recovery preserves staging as `partial: true`.
      const fullPath = join(partsDir, name);
      const st = await lstat(fullPath).catch(() => null);
      if (!st || !st.isFile() || st.isSymbolicLink() || st.size > 0) {
        hasMissingOrEmptySegments = true;
      }
      unconfirmedIndices.add(index);
      continue;
    }
    if (confirmedLower.size > 0 && !confirmedLower.has(nameLower)) {
      // Unlisted segment when `confirmedParts` metadata is present: exclude it from auto-merge so
      // unconfirmed frames never silently leak, AND if the file is non-empty or unreadable, mark
      // `hasMissingOrEmptySegments = true` so recovery reports `partial: true` and preserves the
      // staging directory instead of deleting unexplained recorded material.
      const fullPath = join(partsDir, name);
      const st = await lstat(fullPath).catch(() => null);
      if (!st || !st.isFile() || st.isSymbolicLink() || st.size > 0) {
        hasMissingOrEmptySegments = true;
      }
      unconfirmedIndices.add(index);
      continue;
    }
    parsedParts.push({ index, name });
  }
  parsedParts.sort((a, b) => a.index - b.index || a.name.localeCompare(b.name));

  const valid: Array<{ readonly index: number; readonly name: string; readonly path: string }> = [];

  for (const entry of parsedParts) {
    const fullPath = join(partsDir, entry.name);
    if (!(await isGenuineRegularFileUnderParent(fullPath))) {
      hasMissingOrEmptySegments = true;
      continue;
    }
    try {
      const st = await lstat(fullPath);
      if (st.isFile() && !st.isSymbolicLink() && st.size > 0) {
        valid.push({ index: entry.index, name: entry.name, path: fullPath });
      } else {
        hasMissingOrEmptySegments = true;
      }
    } catch {
      hasMissingOrEmptySegments = true;
    }
  }

  // Detect real missing segment gaps while tolerating index gaps explicitly accounted for by
  // isolated/unconfirmed failed-resume attempts.
  const validIndices = new Set(valid.map((entry) => entry.index));
  const maxValidIndex = valid.length > 0 ? valid.at(-1)!.index : -1;
  for (let idx = 0; idx <= maxValidIndex; idx += 1) {
    if (!validIndices.has(idx) && !unconfirmedIndices.has(idx)) {
      hasMissingOrEmptySegments = true;
      break;
    }
  }
  if (meta?.confirmedParts) {
    const validLower = new Set(valid.map((entry) => entry.name.toLowerCase()));
    for (const confirmedName of meta.confirmedParts) {
      if (!validLower.has(confirmedName.toLowerCase())) {
        hasMissingOrEmptySegments = true;
        break;
      }
    }
  }
  if (meta && meta.expectedSegmentCount > valid.length) {
    hasMissingOrEmptySegments = true;
  }

  return {
    files: valid.map((entry) => entry.path),
    hasMissingOrEmptySegments,
    meta,
  };
}
