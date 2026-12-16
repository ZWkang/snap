export function isMacPlatform(platform: string = "darwin"): boolean {
  return platform === "darwin";
}

export function isWindowsPlatform(platform: string): boolean {
  return platform === "win32";
}

const MAC_TOKEN_MAP: Readonly<Record<string, string>> = {
  commandorcontrol: "⌘",
  cmdorctrl: "⌘",
  mod: "⌘",
  command: "⌘",
  cmd: "⌘",
  meta: "⌘",
  control: "⌃",
  ctrl: "⌃",
  alt: "⌥",
  option: "⌥",
  shift: "⇧",
  backspace: "⌫",
  delete: "⌫",
  enter: "↵",
  return: "↵",
  escape: "Esc",
  esc: "Esc",
};

const NON_MAC_TOKEN_MAP: Readonly<Record<string, string>> = {
  commandorcontrol: "Ctrl",
  cmdorctrl: "Ctrl",
  mod: "Ctrl",
  command: "Ctrl",
  cmd: "Ctrl",
  meta: "Win",
  control: "Ctrl",
  ctrl: "Ctrl",
  alt: "Alt",
  option: "Alt",
  shift: "Shift",
  backspace: "Backspace",
  delete: "Del",
  enter: "Enter",
  return: "Enter",
  escape: "Esc",
  esc: "Esc",
};

/**
 * Formats an Electron accelerator (e.g. `Control+Shift+A` or `CommandOrControl+K`)
 * into platform-native display text (`⌃⇧A` / `⌘K` on macOS, `Ctrl+Shift+A` / `Ctrl+K` elsewhere).
 */
export function formatShortcutLabel(accelerator: string, platform: string): string {
  const tokens = accelerator
    .split("+")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (tokens.length === 0) return accelerator;

  const mac = isMacPlatform(platform);
  if (mac) {
    return tokens
      .map((token) => MAC_TOKEN_MAP[token.toLowerCase()] ?? token.toUpperCase())
      .join("");
  }

  return tokens
    .map((token) => NON_MAC_TOKEN_MAP[token.toLowerCase()] ?? token.toUpperCase())
    .join("+");
}

export interface PlatformLabels {
  readonly fileManager: string;
  readonly revealInFileManager: string;
  readonly quickPreview: string;
  readonly dragDestinations: string;
  readonly previewPasteHint: string;
  readonly fallbackRevealHint: string;
}

export function getPlatformLabels(platform: string): PlatformLabels {
  if (isMacPlatform(platform)) {
    return {
      fileManager: "Finder",
      revealInFileManager: "在 Finder 中显示",
      quickPreview: "使用 macOS QuickLook 预览",
      dragDestinations: "拖入 GitHub · Slack · 访达",
      previewPasteHint:
        "IM / Finder 可直接 ⌘V 粘贴文件；网页（GitHub / Linear 等）请直接按住缩略图拖出",
      fallbackRevealHint: "可在 Finder 中手动拖出文件",
    };
  }

  const fileManager = isWindowsPlatform(platform) ? "文件资源管理器" : "文件管理器";
  return {
    fileManager,
    revealInFileManager: `在${fileManager}中显示`,
    quickPreview: "使用系统默认应用预览",
    dragDestinations: `拖入 GitHub · Slack · ${fileManager}`,
    previewPasteHint: `IM / ${fileManager} 可直接 Ctrl+V 粘贴文件；网页（GitHub / Linear 等）请直接按住缩略图拖出`,
    fallbackRevealHint: `可在${fileManager}中手动拖出文件`,
  };
}

/**
 * Normalizes a filesystem path for prefix / equality comparison on case-insensitive Windows paths.
 */
export function normalizeComparablePath(targetPath: string, platform: string): string {
  if (isWindowsPlatform(platform)) {
    return targetPath.replace(/\//g, "\\").toLowerCase();
  }
  return targetPath;
}
