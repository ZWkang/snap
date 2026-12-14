import type { SnapDocument } from "./scene";

const DEFAULT_MAX_DEPTH = 100;
const DEFAULT_COALESCE_WINDOW_MS = 400;

export interface DocumentHistory {
  readonly past: readonly SnapDocument[];
  readonly present: SnapDocument;
  readonly future: readonly SnapDocument[];
  readonly lastCoalesceKey: string | null;
  readonly lastTimestamp: number;
  readonly maxDepth: number;
}

export interface PushDocumentStateOptions {
  readonly coalesceKey?: string;
  readonly timestamp?: number;
  readonly coalesceWindowMs?: number;
}

function normalizeMaxDepth(maxDepth: number): number {
  if (!Number.isFinite(maxDepth)) {
    return DEFAULT_MAX_DEPTH;
  }
  return Math.max(0, Math.floor(maxDepth));
}

function prunePast(past: readonly SnapDocument[], maxDepth: number): readonly SnapDocument[] {
  if (maxDepth <= 0) {
    return [];
  }
  if (past.length <= maxDepth) {
    return past;
  }
  return past.slice(past.length - maxDepth);
}

export function createDocumentHistory(
  doc: SnapDocument,
  maxDepth = DEFAULT_MAX_DEPTH,
): DocumentHistory {
  return {
    past: [],
    present: doc,
    future: [],
    lastCoalesceKey: null,
    lastTimestamp: 0,
    maxDepth: normalizeMaxDepth(maxDepth),
  };
}

export function pushDocumentState(
  history: DocumentHistory,
  next: SnapDocument,
  options?: PushDocumentStateOptions,
): DocumentHistory {
  if (Object.is(next, history.present)) {
    return history;
  }

  const rawKey = options?.coalesceKey;
  const coalesceKey = rawKey !== undefined && rawKey.length > 0 ? rawKey : null;
  const timestamp = options?.timestamp ?? Date.now();
  const coalesceWindowMs = options?.coalesceWindowMs ?? DEFAULT_COALESCE_WINDOW_MS;

  const canCoalesce =
    coalesceKey !== null &&
    history.lastCoalesceKey === coalesceKey &&
    timestamp >= history.lastTimestamp &&
    timestamp - history.lastTimestamp <= coalesceWindowMs;

  if (canCoalesce) {
    return {
      ...history,
      present: next,
      future: [],
      lastCoalesceKey: coalesceKey,
      lastTimestamp: timestamp,
    };
  }

  const nextPast = prunePast([...history.past, history.present], history.maxDepth);

  return {
    ...history,
    past: nextPast,
    present: next,
    future: [],
    lastCoalesceKey: coalesceKey,
    lastTimestamp: coalesceKey !== null ? timestamp : 0,
  };
}

export function undoDocument(history: DocumentHistory): DocumentHistory {
  const previous = history.past[history.past.length - 1];
  if (!previous) {
    return history;
  }

  return {
    ...history,
    past: history.past.slice(0, -1),
    present: previous,
    future: [history.present, ...history.future],
    lastCoalesceKey: null,
    lastTimestamp: 0,
  };
}

export function redoDocument(history: DocumentHistory): DocumentHistory {
  const next = history.future[0];
  if (!next) {
    return history;
  }

  const nextPast = prunePast([...history.past, history.present], history.maxDepth);

  return {
    ...history,
    past: nextPast,
    present: next,
    future: history.future.slice(1),
    lastCoalesceKey: null,
    lastTimestamp: 0,
  };
}

export function canUndo(history: DocumentHistory): boolean {
  return history.past.length > 0;
}

export function canRedo(history: DocumentHistory): boolean {
  return history.future.length > 0;
}

export function resetDocumentHistory(
  doc: SnapDocument,
  maxDepth = DEFAULT_MAX_DEPTH,
): DocumentHistory {
  return createDocumentHistory(doc, maxDepth);
}
