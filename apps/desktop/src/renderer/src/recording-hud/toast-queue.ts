import type { RecordingToastPayload } from "../../../shared/ipc";

export const DEFAULT_HUD_TOAST_DURATION_MS = 3_500;
export const MAX_HUD_TOAST_QUEUE = 8;

export interface HudToastEntry extends RecordingToastPayload {
  readonly seq: number;
  readonly durationMs: number;
}

/**
 * Enqueues a HUD toast in FIFO order while rendering only the head item (AP-09 fixed height):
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
): readonly HudToastEntry[] {
  const durationMs = payload.durationMs ?? defaultDurationMs;
  const nextEntry: HudToastEntry = {
    ...payload,
    seq,
    durationMs,
  };
  const hasId = typeof payload.id === "string" && payload.id.length > 0;
  if (hasId && queue.length > 0 && queue[0]?.id === payload.id) {
    return [nextEntry, ...queue.slice(1)];
  }
  const filtered = hasId ? queue.filter((item) => item.id !== payload.id) : queue;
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
): readonly HudToastEntry[] {
  return queue.filter((item) => item.id !== id);
}
