import {
  formatShortcutLabel,
  getPlatformLabels,
  isMacPlatform,
  type PlatformLabels,
} from "../../../shared/platform";

export function detectRendererPlatform(): string {
  const fromPreload = window.desktop?.platform;
  if (typeof fromPreload === "string" && fromPreload.length > 0) {
    return fromPreload;
  }
  const navPlatform = typeof navigator !== "undefined" ? navigator.platform.toLowerCase() : "";
  if (navPlatform.includes("win")) return "win32";
  if (navPlatform.includes("linux")) return "linux";
  return "darwin";
}

export const RENDERER_PLATFORM: string = detectRendererPlatform();
export const IS_MAC: boolean = isMacPlatform(RENDERER_PLATFORM);
export const PLATFORM_LABELS: PlatformLabels = getPlatformLabels(RENDERER_PLATFORM);

export function formatKey(accelerator: string): string {
  return formatShortcutLabel(accelerator, RENDERER_PLATFORM);
}
