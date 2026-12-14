const MEDIA_SOURCE_WINDOW_ID_PATTERN = /^window:(\d+)(?::\d+)?$/;

export interface MediaSourceWindowLike {
  isDestroyed(): boolean;
  getMediaSourceId(): string;
}

/**
 * Extracts the exact macOS CGWindowID from Electron's BrowserWindow.getMediaSourceId()
 * (format: "window:<cgWindowId>:0"). Never uses getNativeWindowHandle().
 */
export function parseCgWindowIdFromMediaSourceId(mediaSourceId: string): number | null {
  const match = MEDIA_SOURCE_WINDOW_ID_PATTERN.exec(mediaSourceId.trim());
  const rawId = match?.[1];
  if (!rawId) {
    return null;
  }
  const parsed = Number.parseInt(rawId, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return null;
  }
  return parsed;
}

export function getWindowCgWindowId(win: MediaSourceWindowLike | null | undefined): number | null {
  if (!win || win.isDestroyed()) {
    return null;
  }
  try {
    return parseCgWindowIdFromMediaSourceId(win.getMediaSourceId());
  } catch {
    return null;
  }
}

export function collectCgWindowIds(
  windows: Iterable<MediaSourceWindowLike | null | undefined>,
): readonly number[] {
  const ids: number[] = [];
  const seen = new Set<number>();
  for (const win of windows) {
    const id = getWindowCgWindowId(win);
    if (id !== null && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}
