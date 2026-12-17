import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { StudioMediaDragVariant, StudioWindowMode } from "../shared/ipc";
import { normalizeComparablePath } from "../shared/platform";

export interface WindowRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface SafeRevealPathContext {
  readonly libraryBaseDir: string;
  readonly allowedSavedPaths?: Iterable<string | null | undefined>;
}

export interface StudioWindowBoundsState {
  readonly mode: StudioWindowMode;
  readonly savedStandardBounds: WindowRect | null;
  readonly pendingStandardBoundsRestore: boolean;
}

export const INITIAL_STUDIO_WINDOW_BOUNDS_STATE: StudioWindowBoundsState = {
  mode: "standard",
  savedStandardBounds: null,
  pendingStandardBoundsRestore: false,
};

/**
 * Detects ISO Base Media File Format (MP4 / MOV / M4V) `ftyp` header bytes so
 * video payloads are never passed into Electron `nativeImage.createFromBuffer`.
 */
export function isIsoBmffVideoHeader(buffer: Uint8Array): boolean {
  return (
    buffer.byteLength >= 12 &&
    buffer[4] === 0x66 &&
    buffer[5] === 0x74 &&
    buffer[6] === 0x79 &&
    buffer[7] === 0x70
  );
}

/**
 * Guards drag icon image decoding: rejects empty buffers and MP4/MOV video payloads.
 */
export function canDecodeAsDragIconBuffer(
  buffer: Uint8Array | null | undefined,
): buffer is Uint8Array {
  return Boolean(buffer && buffer.byteLength > 0 && !isIsoBmffVideoHeader(buffer));
}

/**
 * Strict whitelist normalization for IPC media variants — arbitrary strings from
 * renderer are never interpreted as filesystem paths.
 */
export function normalizeStudioMediaVariant(variant: unknown): StudioMediaDragVariant {
  return variant === "exported" ? "exported" : "primary";
}

/**
 * Computes centered floating review window bounds clamped strictly inside `workArea`,
 * remaining safe on narrow/small displays (e.g. 1280x720, 800x600, 720x500) and
 * multi-display coordinate spaces (including negative origins).
 */
export function computeFloatingReviewBounds(workArea: WindowRect): WindowRect {
  const safeWorkWidth = Math.max(1, Math.floor(workArea.width));
  const safeWorkHeight = Math.max(1, Math.floor(workArea.height));
  const preferredWidth = Math.max(safeWorkWidth - 72, Math.min(780, safeWorkWidth));
  const preferredHeight = Math.max(safeWorkHeight - 72, Math.min(540, safeWorkHeight));
  const width = Math.min(safeWorkWidth, Math.min(980, preferredWidth));
  const height = Math.min(safeWorkHeight, Math.min(648, preferredHeight));
  const rawX = Math.round(workArea.x + (safeWorkWidth - width) / 2);
  const rawY = Math.round(workArea.y + (safeWorkHeight - height) / 2);
  const x = Math.max(workArea.x, Math.min(workArea.x + safeWorkWidth - width, rawX));
  const y = Math.max(workArea.y, Math.min(workArea.y + safeWorkHeight - height, rawY));
  return { x, y, width, height };
}

/**
 * Clamps arbitrary window bounds (e.g. saved standard bounds after external display
 * disconnect) so the window is guaranteed visible within `workArea`.
 */
export function clampBoundsToWorkArea(bounds: WindowRect, workArea: WindowRect): WindowRect {
  const safeWorkWidth = Math.max(1, Math.floor(workArea.width));
  const safeWorkHeight = Math.max(1, Math.floor(workArea.height));
  const width = Math.max(1, Math.min(safeWorkWidth, Math.round(bounds.width)));
  const height = Math.max(1, Math.min(safeWorkHeight, Math.round(bounds.height)));
  const minX = workArea.x;
  const maxX = workArea.x + safeWorkWidth - width;
  const minY = workArea.y;
  const maxY = workArea.y + safeWorkHeight - height;
  const x = Math.max(minX, Math.min(maxX, Math.round(bounds.x)));
  const y = Math.max(minY, Math.min(maxY, Math.round(bounds.y)));
  return { x, y, width, height };
}

/**
 * Computes default centered standard Studio window bounds within `workArea`.
 */
export function computeDefaultStandardBounds(workArea: WindowRect): WindowRect {
  const safeWorkWidth = Math.max(1, Math.floor(workArea.width));
  const safeWorkHeight = Math.max(1, Math.floor(workArea.height));
  const preferredWidth = Math.max(safeWorkWidth - 64, Math.min(820, safeWorkWidth));
  const preferredHeight = Math.max(safeWorkHeight - 64, Math.min(580, safeWorkHeight));
  const width = Math.min(safeWorkWidth, Math.min(1180, preferredWidth));
  const height = Math.min(safeWorkHeight, Math.min(760, preferredHeight));
  const rawX = Math.round(workArea.x + (safeWorkWidth - width) / 2);
  const rawY = Math.round(workArea.y + (safeWorkHeight - height) / 2);
  return {
    x: Math.max(workArea.x, Math.min(workArea.x + safeWorkWidth - width, rawX)),
    y: Math.max(workArea.y, Math.min(workArea.y + safeWorkHeight - height, rawY)),
    width,
    height,
  };
}

/**
 * Pure transition when opening floating review mode: captures `currentBounds` only
 * when transitioning from a clean standard window (never overwrites saved standard
 * bounds when already in review or while a standard restore is pending).
 */
export function enterReviewBoundsState(
  state: StudioWindowBoundsState,
  currentBounds: WindowRect | null,
  canCaptureStandardBounds: boolean,
): StudioWindowBoundsState {
  const shouldSave =
    state.mode === "standard" &&
    !state.pendingStandardBoundsRestore &&
    canCaptureStandardBounds &&
    currentBounds !== null;
  return {
    mode: "review",
    savedStandardBounds: shouldSave ? { ...currentBounds } : state.savedStandardBounds,
    pendingStandardBoundsRestore: false,
  };
}

/**
 * Pure transition when dismissing/closing/hiding a review window without immediately
 * restoring its standard bounds: keeps `savedStandardBounds` intact and marks
 * `pendingStandardBoundsRestore = true` for the next standard Studio open.
 */
export function deferStandardBoundsRestoreState(
  state: StudioWindowBoundsState,
): StudioWindowBoundsState {
  const wasReview = state.mode === "review";
  return {
    mode: "standard",
    savedStandardBounds: state.savedStandardBounds,
    pendingStandardBoundsRestore: state.pendingStandardBoundsRestore || wasReview,
  };
}

/**
 * Pure transition when restoring standard Studio mode (e.g. `showStudioWindow` or
 * `expandStudioToStandard`): indicates whether bounds should be restored and returns
 * the updated state with `pendingStandardBoundsRestore` cleared.
 */
export function restoreStandardBoundsState(state: StudioWindowBoundsState): {
  readonly nextState: StudioWindowBoundsState;
  readonly shouldRestoreBounds: boolean;
  readonly savedStandardBounds: WindowRect | null;
} {
  const shouldRestoreBounds = state.mode === "review" || state.pendingStandardBoundsRestore;
  return {
    nextState: {
      mode: "standard",
      savedStandardBounds: state.savedStandardBounds,
      pendingStandardBoundsRestore: false,
    },
    shouldRestoreBounds,
    savedStandardBounds: state.savedStandardBounds,
  };
}

/**
 * Returns true if `filePath` exists and is a regular file (never a directory, FIFO,
 * socket, or nonexistent path).
 */
export async function isExistingRegularFile(filePath: string): Promise<boolean> {
  if (!filePath || filePath.includes("\0")) {
    return false;
  }
  try {
    const fileStats = await stat(filePath);
    return fileStats.isFile();
  } catch {
    return false;
  }
}

/**
 * Returns the first candidate path that exists and is a regular file on disk.
 */
export async function resolveExistingRegularFile(
  candidates: readonly (string | null | undefined)[],
): Promise<string | null> {
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || candidate.length === 0 || candidate.includes("\0")) {
      continue;
    }
    if (seen.has(candidate)) {
      continue;
    }
    seen.add(candidate);
    if (await isExistingRegularFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

export interface VideoMediaPathCandidates {
  readonly variant: StudioMediaDragVariant | undefined;
  readonly latestExportedPath?: string | null;
  readonly exportedLibraryPath?: string | null;
  readonly savedPath?: string | null;
  readonly primaryPath?: string | null;
  readonly rawVideoPath?: string | null;
}

/**
 * Resolves the on-disk media file for a video/GIF item without ever falling back
 * to unredacted `raw.mp4` (`rawVideoPath`) or stale older exports when `variant === "exported"`.
 */
export async function resolveVideoMediaVariantPath(
  input: VideoMediaPathCandidates,
): Promise<string | null> {
  if (input.variant === "exported") {
    const rawCandidatePath =
      input.rawVideoPath !== undefined
        ? input.rawVideoPath
        : typeof input.primaryPath === "string" && !input.primaryPath.toLowerCase().endsWith(".gif")
          ? input.primaryPath
          : null;
    const realRaw =
      typeof rawCandidatePath === "string" && rawCandidatePath.length > 0
        ? await resolveRealOrAbsolutePath(rawCandidatePath)
        : null;

    // When this session recorded a newer export path (`latestExportedPath`), treat it as
    // authoritative so a moved/deleted Save-As file can never silently fall back to an older
    // unredacted library/savedPath copy (e.g. after Save-As succeeded but library update failed).
    const hasAuthoritativeLatest =
      typeof input.latestExportedPath === "string" && input.latestExportedPath.length > 0;
    const exportedCandidates = hasAuthoritativeLatest
      ? [input.latestExportedPath]
      : [input.exportedLibraryPath, input.savedPath];

    const seen = new Set<string>();
    for (const candidate of exportedCandidates) {
      if (typeof candidate !== "string" || candidate.length === 0 || candidate.includes("\0")) {
        continue;
      }
      if (seen.has(candidate)) {
        continue;
      }
      seen.add(candidate);
      if (!(await isExistingRegularFile(candidate))) {
        continue;
      }
      if (realRaw) {
        const realCandidate = await resolveRealOrAbsolutePath(candidate);
        if (
          normalizeComparablePath(realCandidate, process.platform) ===
          normalizeComparablePath(realRaw, process.platform)
        ) {
          continue;
        }
      }
      return candidate;
    }
    return null;
  }

  if (input.variant === "primary") {
    return resolveExistingRegularFile([input.primaryPath]);
  }

  if (typeof input.latestExportedPath === "string" && input.latestExportedPath.length > 0) {
    return resolveExistingRegularFile([input.latestExportedPath]);
  }

  return resolveExistingRegularFile([
    input.exportedLibraryPath,
    input.savedPath,
    input.primaryPath,
  ]);
}

function clampNumeric(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

function squaredDistanceToRect(px: number, py: number, rect: WindowRect): number {
  const dx = px < rect.x ? rect.x - px : px > rect.x + rect.width ? px - (rect.x + rect.width) : 0;
  const dy =
    py < rect.y ? rect.y - py : py > rect.y + rect.height ? py - (rect.y + rect.height) : 0;
  return dx * dx + dy * dy;
}

/**
 * Clamps a floating HUD rectangle against the actual nearest display's `workArea`
 * rather than the virtual bounding box of all displays, preventing L-shaped or
 * vertically offset multi-monitor dead zones from swallowing the HUD.
 */
export function clampHudRectToNearestDisplay(
  rect: WindowRect,
  workAreas: readonly WindowRect[],
  options: {
    readonly margin?: number;
    readonly allowHorizontalHalfBleed?: boolean;
    readonly minVisibleHeight?: number;
  } = {},
): WindowRect {
  const fallback: WindowRect = { x: 0, y: 0, width: 1440, height: 900 };
  const candidateAreas = workAreas.length > 0 ? workAreas : [fallback];
  const centerX = rect.x + rect.width / 2;
  const centerY = rect.y + rect.height / 2;

  let nearest = candidateAreas[0] ?? fallback;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const area of candidateAreas) {
    const dist = squaredDistanceToRect(centerX, centerY, area);
    if (dist < bestDist) {
      bestDist = dist;
      nearest = area;
    }
  }

  const margin = options.margin ?? 0;
  const minX = options.allowHorizontalHalfBleed
    ? nearest.x - Math.floor(rect.width * 0.5)
    : nearest.x + margin;
  const maxX = options.allowHorizontalHalfBleed
    ? nearest.x + nearest.width - Math.ceil(rect.width * 0.5)
    : nearest.x + nearest.width - rect.width - margin;
  const minY = nearest.y + margin;
  const maxY =
    options.minVisibleHeight !== undefined
      ? nearest.y + nearest.height - Math.min(rect.height, options.minVisibleHeight)
      : nearest.y + nearest.height - rect.height - margin;

  const x = Math.round(clampNumeric(rect.x, minX, Math.max(minX, maxX)));
  const y = Math.round(clampNumeric(rect.y, minY, Math.max(minY, maxY)));
  return { x, y, width: rect.width, height: rect.height };
}

function isPathStrictlyInsideDir(
  candidatePath: string,
  baseDir: string,
  platform: string = process.platform,
): boolean {
  const normalizedCandidate = normalizeComparablePath(candidatePath, platform);
  const normalizedBase = normalizeComparablePath(baseDir, platform);
  const rel = relative(normalizedBase, normalizedCandidate);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

async function resolveRealOrAbsolutePath(targetPath: string): Promise<string> {
  try {
    return await realpath(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

/**
 * Verifies that `candidatePath` is an existing regular file belonging either strictly
 * inside `libraryBaseDir` (after resolving symlinks) or exactly matching one of the
 * main-process-trusted saved/exported paths.
 */
export async function isSafeRevealCandidatePath(
  candidatePath: unknown,
  context: SafeRevealPathContext,
): Promise<boolean> {
  if (
    typeof candidatePath !== "string" ||
    candidatePath.length === 0 ||
    candidatePath.includes("\0")
  ) {
    return false;
  }
  if (!isAbsolute(candidatePath)) {
    return false;
  }

  let realCandidate: string;
  try {
    const fileStats = await stat(candidatePath);
    if (!fileStats.isFile()) {
      return false;
    }
    realCandidate = await realpath(candidatePath);
  } catch {
    return false;
  }

  if (context.libraryBaseDir) {
    const realLibraryBase = await resolveRealOrAbsolutePath(context.libraryBaseDir);
    if (isPathStrictlyInsideDir(realCandidate, realLibraryBase)) {
      return true;
    }
  }

  if (context.allowedSavedPaths) {
    for (const allowed of context.allowedSavedPaths) {
      if (typeof allowed !== "string" || allowed.length === 0 || allowed.includes("\0")) {
        continue;
      }
      const realAllowed = await resolveRealOrAbsolutePath(allowed);
      if (
        normalizeComparablePath(realCandidate, process.platform) ===
        normalizeComparablePath(realAllowed, process.platform)
      ) {
        return true;
      }
    }
  }

  return false;
}
