import type { RecordingToastPayload } from "./ipc";

export const DEFAULT_HUD_TOAST_DURATION_MS = 3_500;
export const MAX_HUD_TOAST_QUEUE = 8;

export interface HudToastEntry extends RecordingToastPayload {
  readonly seq: number;
  readonly durationMs: number;
}

export function computeHudToastDisplayMs(entry: HudToastEntry, nowMs: number): number {
  if (entry.expiresAtMs !== undefined) {
    return Math.max(0, Math.min(entry.durationMs, entry.expiresAtMs - nowMs));
  }
  return Math.max(0, entry.durationMs);
}

export function pruneExpiredHudToasts(
  queue: readonly HudToastEntry[],
  nowMs: number,
  activeSessionId?: string | null,
): readonly HudToastEntry[] {
  return queue.filter((item) => {
    if (item.expiresAtMs !== undefined && nowMs > item.expiresAtMs) {
      return false;
    }
    if (
      activeSessionId !== undefined &&
      item.sessionId !== undefined &&
      item.sessionId !== activeSessionId
    ) {
      return false;
    }
    return true;
  });
}

/**
 * Enqueues a HUD toast in FIFO order while rendering only the head item (AP-09 fixed height):
 * - Drops already-expired timed toasts (e.g. stale discard-confirm).
 * - Matching `id` at the head updates in place (refreshes content and timer).
 * - Matching `id` in the waiting tail deduplicates without duplicating the toast (AP-02).
 * - Distinct toasts append behind the active toast without cancelling or shortening it.
 */
export function enqueueHudToast(
  queue: readonly HudToastEntry[],
  payload: RecordingToastPayload,
  seq: number,
  defaultDurationMs = DEFAULT_HUD_TOAST_DURATION_MS,
  maxQueue = MAX_HUD_TOAST_QUEUE,
  nowMs?: number,
): readonly HudToastEntry[] {
  const baseQueue = payload.resetQueue
    ? []
    : nowMs !== undefined
      ? pruneExpiredHudToasts(queue, nowMs)
      : queue;
  if (nowMs !== undefined && payload.expiresAtMs !== undefined && nowMs > payload.expiresAtMs) {
    return baseQueue;
  }
  const durationMs = payload.durationMs ?? defaultDurationMs;
  const { resetQueue: _resetQueue, ...cleanPayload } = payload;
  const nextEntry: HudToastEntry = {
    ...cleanPayload,
    seq,
    durationMs,
  };
  const hasId = typeof payload.id === "string" && payload.id.length > 0;
  if (hasId && baseQueue.length > 0 && baseQueue[0]?.id === payload.id) {
    return [nextEntry, ...baseQueue.slice(1)];
  }
  const filtered = hasId ? baseQueue.filter((item) => item.id !== payload.id) : baseQueue;
  const combined = [...filtered, nextEntry];
  if (combined.length <= maxQueue || maxQueue < 1) {
    return combined;
  }
  const head = combined[0];
  if (!head) {
    return combined.slice(-maxQueue);
  }
  return [head, ...combined.slice(-(maxQueue - 1))];
}

export function dismissHudToast(
  queue: readonly HudToastEntry[],
  id: string,
  nowMs?: number,
  deliverySeq?: number,
): readonly HudToastEntry[] {
  const withoutId = queue.filter((item) => {
    if (item.id !== id) return true;
    if (deliverySeq !== undefined && item.deliverySeq !== deliverySeq) {
      return true;
    }
    return false;
  });
  return nowMs !== undefined ? pruneExpiredHudToasts(withoutId, nowMs) : withoutId;
}

export function advanceHudToastQueue(
  queue: readonly HudToastEntry[],
  headStartedAtMs: number,
  nowMs: number,
): {
  readonly queue: readonly HudToastEntry[];
  readonly headStartedAtMs: number;
} {
  if (queue.length === 0) {
    return { queue: [], headStartedAtMs: 0 };
  }
  let cursor = headStartedAtMs > 0 ? headStartedAtMs : nowMs;
  let idx = 0;
  while (idx < queue.length) {
    const entry = queue[idx]!;
    if (entry.expiresAtMs !== undefined && cursor > entry.expiresAtMs) {
      idx += 1;
      continue;
    }
    const displayMs = computeHudToastDisplayMs(entry, cursor);
    if (displayMs <= 0) {
      idx += 1;
      continue;
    }
    if (cursor + displayMs <= nowMs) {
      cursor += displayMs;
      idx += 1;
      continue;
    }
    break;
  }
  const remaining = queue
    .slice(idx)
    .filter((item) => item.expiresAtMs === undefined || nowMs <= item.expiresAtMs);
  return {
    queue: remaining,
    headStartedAtMs: remaining.length > 0 ? cursor : 0,
  };
}

export function computeHudToastQueueRemainingMs(
  queue: readonly HudToastEntry[],
  headStartedAtMs: number,
  nowMs: number,
): number {
  const advanced = advanceHudToastQueue(queue, headStartedAtMs, nowMs);
  if (advanced.queue.length === 0) {
    return 0;
  }
  let cursor = advanced.headStartedAtMs;
  for (const entry of advanced.queue) {
    const displayMs = computeHudToastDisplayMs(entry, cursor);
    if (displayMs <= 0) {
      continue;
    }
    cursor += displayMs;
  }
  return Math.max(0, cursor - nowMs);
}
