import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, win32 } from "node:path";

export const SNAP_CONTROL_SOCKET_ENV = "SNAP_CONTROL_SOCKET";
export const SNAP_LIBRARY_DIR_ENV = "SNAP_LIBRARY_DIR";

export interface ResolvePathsOptions {
  readonly userDataDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
}

export function resolveDefaultUserDataDir(
  options: Omit<ResolvePathsOptions, "userDataDir"> = {},
): string {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.homeDir ?? homedir();

  if (platform === "darwin") {
    return join(home, "Library", "Application Support", "snap");
  }
  if (platform === "win32") {
    const appData = env.APPDATA?.trim();
    return appData ? join(appData, "snap") : join(home, "AppData", "Roaming", "snap");
  }
  const xdgConfig = env.XDG_CONFIG_HOME?.trim();
  return xdgConfig ? join(xdgConfig, "snap") : join(home, ".config", "snap");
}

export function resolveControlSocketPath(options: ResolvePathsOptions = {}): string {
  const env = options.env ?? process.env;
  const envOverride = env[SNAP_CONTROL_SOCKET_ENV]?.trim();
  if (envOverride) {
    return envOverride;
  }

  const platform = options.platform ?? process.platform;
  const userData = options.userDataDir?.trim() || resolveDefaultUserDataDir(options);
  if (platform === "win32") {
    const normalized = win32
      .normalize(userData)
      .replace(/[\\/]+$/, "")
      .toLowerCase();
    const digest = createHash("sha256").update(normalized).digest("hex").slice(0, 16);
    return `\\\\.\\pipe\\snap-control-${digest}`;
  }
  return join(userData, "control.sock");
}

export function resolveDefaultLibraryDir(options: ResolvePathsOptions = {}): string {
  const env = options.env ?? process.env;
  const envOverride = env[SNAP_LIBRARY_DIR_ENV]?.trim();
  if (envOverride) {
    return envOverride;
  }
  const userData = options.userDataDir?.trim() || resolveDefaultUserDataDir(options);
  return join(userData, "library");
}
