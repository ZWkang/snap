import type { SnapDocument } from "./scene";

const DEFAULT_MAX_DEPTH = 100;
const DEFAULT_COALESCE_WINDOW_MS = 400;

export interface HistoryStack<T> {
  readonly past: readonly T[];
  readonly present: T;
  readonly future: readonly T[];
  readonly lastCoalesceKey: string | null;
  readonly lastTimestamp: number;
  readonly maxDepth: number;
}

export interface PushHistoryStateOptions {
  readonly coalesceKey?: string;
  readonly timestamp?: number;
  readonly coalesceWindowMs?: number;
}

export type DocumentHistory = HistoryStack<SnapDocument>;
export type PushDocumentStateOptions = PushHistoryStateOptions;

function normalizeMaxDepth(maxDepth: number): number {
  if (!Number.isFinite(maxDepth)) {
    return DEFAULT_MAX_DEPTH;
  }
  return Math.max(0, Math.floor(maxDepth));
}

function prunePast<T>(past: readonly T[], maxDepth: number): readonly T[] {
  if (maxDepth <= 0) {
    return [];
  }
  if (past.length <= maxDepth) {
    return past;
  }
  return past.slice(past.length - maxDepth);
}

export function createHistoryStack<T>(initial: T, maxDepth = DEFAULT_MAX_DEPTH): HistoryStack<T> {
  return {
    past: [],
    present: initial,
    future: [],
    lastCoalesceKey: null,
    lastTimestamp: 0,
    maxDepth: normalizeMaxDepth(maxDepth),
  };
}

export function pushHistoryState<T>(
  history: HistoryStack<T>,
  next: T,
  options?: PushHistoryStateOptions,
): HistoryStack<T> {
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

export function undoHistory<T>(history: HistoryStack<T>): HistoryStack<T> {
  if (history.past.length === 0) {
    return history;
  }
  const previous = history.past[history.past.length - 1] as T;

  return {
    ...history,
    past: history.past.slice(0, -1),
    present: previous,
    future: [history.present, ...history.future],
    lastCoalesceKey: null,
    lastTimestamp: 0,
  };
}

export function redoHistory<T>(history: HistoryStack<T>): HistoryStack<T> {
  if (history.future.length === 0) {
    return history;
  }
  const next = history.future[0] as T;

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

export function canUndoHistory<T>(history: HistoryStack<T>): boolean {
  return history.past.length > 0;
}

export function canRedoHistory<T>(history: HistoryStack<T>): boolean {
  return history.future.length > 0;
}

export function resetHistory<T>(initial: T, maxDepth = DEFAULT_MAX_DEPTH): HistoryStack<T> {
  return createHistoryStack(initial, maxDepth);
}

export function createDocumentHistory(
  doc: SnapDocument,
  maxDepth = DEFAULT_MAX_DEPTH,
): DocumentHistory {
  return createHistoryStack(doc, maxDepth);
}

export function pushDocumentState(
  history: DocumentHistory,
  next: SnapDocument,
  options?: PushDocumentStateOptions,
): DocumentHistory {
  return pushHistoryState(history, next, options);
}

export function undoDocument(history: DocumentHistory): DocumentHistory {
  return undoHistory(history);
}

export function redoDocument(history: DocumentHistory): DocumentHistory {
  return redoHistory(history);
}

export function canUndo(history: DocumentHistory): boolean {
  return canUndoHistory(history);
}

export function canRedo(history: DocumentHistory): boolean {
  return canRedoHistory(history);
}

export function resetDocumentHistory(
  doc: SnapDocument,
  maxDepth = DEFAULT_MAX_DEPTH,
): DocumentHistory {
  return resetHistory(doc, maxDepth);
}
