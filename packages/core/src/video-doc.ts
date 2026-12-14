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

  const targetStart = Math.round(target.startMs);
  const targetEnd = Math.round(target.endMs);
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
  return hasTrim || hasCuts || doc.audio.mute;
}
