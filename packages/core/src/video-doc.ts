import { RECORDING_LIMITS } from "./recording-session";

export interface VideoTrimRange {
  readonly startMs: number;
  readonly endMs: number;
}

export type VideoExportPreset = "mp4-original" | "mp4-pr-10mb" | "gif-compact";

export interface VideoProjectSource {
  readonly durationMs: number;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly codec: string;
  readonly hasSystemAudio: boolean;
  readonly hasMicAudio: boolean;
  readonly byteSize?: number;
  readonly appName?: string;
  readonly windowTitle?: string;
}

export interface VideoProjectAudio {
  readonly mute: boolean;
}

export interface VideoProjectDocument {
  readonly version: 1;
  readonly source: VideoProjectSource;
  readonly trim: VideoTrimRange;
  readonly cutSegments: readonly VideoTrimRange[];
  readonly audio: VideoProjectAudio;
  readonly exportPreset: VideoExportPreset;
}

export interface CreateVideoProjectOptions {
  readonly exportPreset?: VideoExportPreset;
  readonly mute?: boolean;
}

const MIN_TRIM_DURATION_MS = 100;
const SWIFT_PR_TARGET_BUDGET_BYTES = 9_200_000;
const SWIFT_PR_MIN_VIDEO_BPS = 140_000;

function positiveFinite(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

function normalizeDurationMs(durationMs: number): number {
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return 0;
  }
  return Math.round(durationMs);
}

function normalizeCutSegment(segment: VideoTrimRange, durationMs: number): VideoTrimRange | null {
  if (durationMs <= 0) {
    return null;
  }
  const a = clampNumber(Math.round(segment.startMs), 0, durationMs);
  const b = clampNumber(Math.round(segment.endMs), 0, durationMs);
  const startMs = Math.min(a, b);
  const endMs = Math.max(a, b);
  if (endMs <= startMs) {
    return null;
  }
  return { startMs, endMs };
}

function mergeCutSegments(
  segments: readonly VideoTrimRange[],
  durationMs: number,
): readonly VideoTrimRange[] {
  const valid: VideoTrimRange[] = [];
  for (const segment of segments) {
    const normalized = normalizeCutSegment(segment, durationMs);
    if (normalized) {
      valid.push(normalized);
    }
  }
  if (valid.length <= 1) {
    return valid;
  }

  valid.sort((a, b) => (a.startMs !== b.startMs ? a.startMs - b.startMs : a.endMs - b.endMs));

  const merged: VideoTrimRange[] = [];
  for (const segment of valid) {
    const previous = merged[merged.length - 1];
    if (previous && segment.startMs <= previous.endMs) {
      merged[merged.length - 1] = {
        startMs: previous.startMs,
        endMs: Math.max(previous.endMs, segment.endMs),
      };
    } else {
      merged.push(segment);
    }
  }
  return merged;
}

export function createVideoProjectDocument(
  source: VideoProjectSource,
  options?: CreateVideoProjectOptions,
): VideoProjectDocument {
  const durationMs = normalizeDurationMs(source.durationMs);
  return {
    version: 1,
    source: {
      ...source,
      durationMs,
    },
    trim: {
      startMs: 0,
      endMs: durationMs,
    },
    cutSegments: [],
    audio: {
      mute: options?.mute ?? false,
    },
    exportPreset: options?.exportPreset ?? "mp4-original",
  };
}

export function setVideoTrim(
  doc: VideoProjectDocument,
  trim: VideoTrimRange,
): VideoProjectDocument {
  const durationMs = normalizeDurationMs(doc.source.durationMs);
  if (durationMs <= 0) {
    if (doc.trim.startMs === 0 && doc.trim.endMs === 0) {
      return doc;
    }
    return {
      ...doc,
      trim: { startMs: 0, endMs: 0 },
    };
  }

  const a = clampNumber(Math.round(trim.startMs), 0, durationMs);
  const b = clampNumber(Math.round(trim.endMs), 0, durationMs);
  let startMs = Math.min(a, b);
  let endMs = Math.max(a, b);

  const minSpan = Math.min(MIN_TRIM_DURATION_MS, durationMs);
  if (endMs - startMs < minSpan) {
    endMs = Math.min(durationMs, startMs + minSpan);
    if (endMs - startMs < minSpan) {
      startMs = Math.max(0, endMs - minSpan);
    }
  }

  if (doc.trim.startMs === startMs && doc.trim.endMs === endMs) {
    return doc;
  }

  return {
    ...doc,
    trim: { startMs, endMs },
  };
}

export function addCutSegment(
  doc: VideoProjectDocument,
  segment: VideoTrimRange,
): VideoProjectDocument {
  const durationMs = normalizeDurationMs(doc.source.durationMs);
  const normalized = normalizeCutSegment(segment, durationMs);
  if (!normalized) {
    return doc;
  }

  const merged = mergeCutSegments([...doc.cutSegments, normalized], durationMs);
  if (
    merged.length === doc.cutSegments.length &&
    merged.every(
      (item, index) =>
        item.startMs === doc.cutSegments[index]?.startMs &&
        item.endMs === doc.cutSegments[index]?.endMs,
    )
  ) {
    return doc;
  }

  return {
    ...doc,
    cutSegments: merged,
  };
}

export function removeCutSegment(
  doc: VideoProjectDocument,
  target: number | VideoTrimRange,
): VideoProjectDocument {
  if (typeof target === "number") {
    if (!Number.isInteger(target) || target < 0 || target >= doc.cutSegments.length) {
      return doc;
    }
    return {
      ...doc,
      cutSegments: doc.cutSegments.filter((_, index) => index !== target),
    };
  }

  const durationMs = normalizeDurationMs(doc.source.durationMs);
  const normalized = normalizeCutSegment(target, durationMs);
  const targetStart = normalized
    ? normalized.startMs
    : Math.min(Math.round(target.startMs), Math.round(target.endMs));
  const targetEnd = normalized
    ? normalized.endMs
    : Math.max(Math.round(target.startMs), Math.round(target.endMs));
  const nextSegments = doc.cutSegments.filter(
    (segment) => segment.startMs !== targetStart || segment.endMs !== targetEnd,
  );
  if (nextSegments.length === doc.cutSegments.length) {
    return doc;
  }

  return {
    ...doc,
    cutSegments: nextSegments,
  };
}

export function setVideoMuted(doc: VideoProjectDocument, mute: boolean): VideoProjectDocument {
  if (doc.audio.mute === mute) {
    return doc;
  }
  return {
    ...doc,
    audio: { mute },
  };
}

export function setVideoExportPreset(
  doc: VideoProjectDocument,
  exportPreset: VideoExportPreset,
): VideoProjectDocument {
  if (doc.exportPreset === exportPreset) {
    return doc;
  }
  return {
    ...doc,
    exportPreset,
  };
}

export function computeKeptSegments(doc: VideoProjectDocument): readonly VideoTrimRange[] {
  const durationMs = normalizeDurationMs(doc.source.durationMs);
  if (durationMs <= 0) {
    return [];
  }

  const trimStart = clampNumber(Math.round(doc.trim.startMs), 0, durationMs);
  const trimEnd = clampNumber(Math.round(doc.trim.endMs), trimStart, durationMs);
  if (trimEnd <= trimStart) {
    return [];
  }

  const mergedCuts = mergeCutSegments(doc.cutSegments, durationMs);
  const kept: VideoTrimRange[] = [];
  let cursor = trimStart;

  for (const cut of mergedCuts) {
    if (cut.endMs <= trimStart || cut.startMs >= trimEnd) {
      continue;
    }
    const cutStart = Math.max(cut.startMs, trimStart);
    const cutEnd = Math.min(cut.endMs, trimEnd);
    if (cutStart > cursor) {
      kept.push({ startMs: cursor, endMs: cutStart });
    }
    if (cutEnd > cursor) {
      cursor = cutEnd;
    }
  }

  if (cursor < trimEnd) {
    kept.push({ startMs: cursor, endMs: trimEnd });
  }

  return kept;
}

export function computeEffectiveDurationMs(doc: VideoProjectDocument): number {
  let total = 0;
  for (const segment of computeKeptSegments(doc)) {
    total += Math.max(0, segment.endMs - segment.startMs);
  }
  return total;
}

export function hasVideoEdits(doc: VideoProjectDocument): boolean {
  const durationMs = normalizeDurationMs(doc.source.durationMs);
  const trimStart = clampNumber(Math.round(doc.trim.startMs), 0, durationMs);
  const trimEnd = clampNumber(Math.round(doc.trim.endMs), 0, durationMs);
  const hasTrim = trimStart > 0 || trimEnd < durationMs;
  const hasCuts = doc.cutSegments.some((segment) => {
    const start = clampNumber(Math.round(segment.startMs), 0, durationMs);
    const end = clampNumber(Math.round(segment.endMs), 0, durationMs);
    return Math.max(start, end) > Math.min(start, end);
  });
  const hasAudioTrack = Boolean(doc.source.hasSystemAudio || doc.source.hasMicAudio);
  return hasTrim || hasCuts || (hasAudioTrack && doc.audio.mute);
}

export interface VideoExportEstimate {
  readonly preset: VideoExportPreset;
  readonly effectiveDurationMs: number;
  readonly estimatedBytes: number;
  readonly withinPrLimit: boolean;
  readonly gifTooLong: boolean;
  readonly gifWarnLong: boolean;
  readonly isOriginalDirectCopy: boolean;
}

/**
 * Computes a realistic, deterministic output size estimate in bytes for the
 * active trim/cut/mute state so users can compare GitHub PR (<10MB), original
 * MP4, and compact GIF before triggering VideoToolbox / GIF encoding.
 */
export function estimateVideoExportBytes(
  doc: VideoProjectDocument,
  preset: VideoExportPreset = doc.exportPreset,
): VideoExportEstimate {
  const sourceDurationMs = normalizeDurationMs(doc.source.durationMs);
  const effectiveDurationMs = computeEffectiveDurationMs(doc);
  const effectiveSec = effectiveDurationMs / 1000;
  const edited = hasVideoEdits(doc);
  const hasSourceAudio = Boolean(doc.source.hasSystemAudio || doc.source.hasMicAudio);
  const hasExportAudio = hasSourceAudio && !doc.audio.mute;

  const width = Math.max(16, Math.round(positiveFinite(doc.source.width, 1280)));
  const height = Math.max(16, Math.round(positiveFinite(doc.source.height, 720)));
  const fps = Math.max(1, Math.round(positiveFinite(doc.source.fps, 30)));
  const sourceBytes =
    typeof doc.source.byteSize === "number" &&
    Number.isFinite(doc.source.byteSize) &&
    doc.source.byteSize > 0
      ? Math.round(doc.source.byteSize)
      : 0;
  const minEditedFloor = Math.min(32 * 1024, sourceBytes || 32 * 1024);

  // Baseline original-quality estimate
  let originalEstimate = 0;
  if (effectiveDurationMs <= 0) {
    originalEstimate = 0;
  } else if (!edited && sourceBytes > 0) {
    originalEstimate = sourceBytes;
  } else if (sourceBytes > 0 && sourceDurationMs > 0) {
    const ratio = clampNumber(effectiveDurationMs / sourceDurationMs, 0, 1);
    const muteFactor = hasSourceAudio && doc.audio.mute ? 0.94 : 1;
    originalEstimate = Math.max(minEditedFloor, Math.round(sourceBytes * ratio * muteFactor));
  } else {
    // Fallback heuristic (~4.5 Mbps for 1080p30 screen content)
    const pixelScale = Math.sqrt((width * height) / (1920 * 1080));
    const fpsScale = Math.sqrt(fps / 30);
    const videoBps = clampNumber(4_500_000 * pixelScale * fpsScale, 900_000, 16_000_000);
    const audioBps = hasExportAudio ? 128_000 : 0;
    originalEstimate = Math.max(
      minEditedFloor,
      Math.round(((videoBps + audioBps) / 8) * effectiveSec),
    );
  }

  let estimatedBytes = originalEstimate;
  if (preset === "mp4-pr-10mb") {
    if (effectiveDurationMs <= 0) {
      estimatedBytes = 0;
    } else {
      // Align with Swift EncodingMath.defaultPrTargetBytes (9_200_000) and
      // TranscodeCommand second-pass minimum floor (140kbps video + audio ladder).
      const prAudioBps = !hasExportAudio
        ? 0
        : effectiveSec > 180
          ? 64_000
          : effectiveSec > 60
            ? 96_000
            : 128_000;
      const areaScale = clampNumber(Math.sqrt((width * height) / (1920 * 1080)), 0.45, 1.15);
      const naturalPrBps = 3_600_000 * areaScale + prAudioBps;
      const naturalPrBytes = Math.round((naturalPrBps / 8) * effectiveSec);
      const minPrBytes = Math.round(((SWIFT_PR_MIN_VIDEO_BPS + prAudioBps) / 8) * effectiveSec);
      const budgetedBytes = Math.max(
        minPrBytes,
        Math.min(SWIFT_PR_TARGET_BUDGET_BYTES, naturalPrBytes),
      );
      const cappedBytes =
        originalEstimate > 0 ? Math.min(originalEstimate, budgetedBytes) : budgetedBytes;
      estimatedBytes = Math.max(minEditedFloor, cappedBytes);
    }
  } else if (preset === "gif-compact") {
    if (effectiveDurationMs <= 0) {
      estimatedBytes = 0;
    } else {
      // Align with Swift TranscodeCommand GIF scaling: clamp both width and height <= 720
      const scale = Math.min(
        1,
        RECORDING_LIMITS.gifMaxWidth / width,
        RECORDING_LIMITS.gifMaxWidth / height,
      );
      const scaledWidth = Math.max(16, Math.round(width * scale));
      const scaledHeight = Math.max(16, Math.round(height * scale));
      const areaRatio = clampNumber((scaledWidth * scaledHeight) / (720 * 405), 0.35, 1.35);
      // Empirical MIT Delta GIF density for desktop UI screencasts at 10fps (~170 KB/s at 720p)
      const bytesPerSec = 170 * 1024 * areaRatio;
      estimatedBytes = Math.max(24 * 1024, Math.round(bytesPerSec * effectiveSec));
    }
  }

  return {
    preset,
    effectiveDurationMs,
    estimatedBytes,
    withinPrLimit: estimatedBytes <= RECORDING_LIMITS.prMaxBytes,
    gifTooLong: effectiveDurationMs > RECORDING_LIMITS.gifHardDurationMs,
    gifWarnLong: effectiveDurationMs > RECORDING_LIMITS.gifWarnDurationMs,
    isOriginalDirectCopy: preset === "mp4-original" && !edited,
  };
}
