import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SNAP_HELPER_NAME = "snap-helper";
const MAC_APP_BUNDLE_PATTERN = /^(.*?\.app)(?:\/|$)/;

export interface HelperPathSearchOptions {
  readonly explicitPath?: string | null;
  readonly resourcesPath?: string | null;
  readonly execPath?: string | null;
  readonly cwd?: string;
  readonly includeDevPaths?: boolean;
}

function isExecutableSync(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) {
      return false;
    }
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveBundleContentsHelpers(execPath: string): string | null {
  const match = MAC_APP_BUNDLE_PATTERN.exec(execPath);
  const appBundle = match?.[1];
  if (!appBundle) {
    return null;
  }
  return join(appBundle, "Contents", "Helpers", SNAP_HELPER_NAME);
}

export function listSnapHelperSearchPaths(
  options: HelperPathSearchOptions = {},
): readonly string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();

  const pushCandidate = (candidate: string | null | undefined): void => {
    if (!candidate) return;
    const normalized = resolve(candidate);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      candidates.push(normalized);
    }
  };

  pushCandidate(options.explicitPath);
  pushCandidate(process.env.SNAP_HELPER_PATH);

  const resourcesPath =
    options.resourcesPath !== undefined ? options.resourcesPath : process.resourcesPath;
  if (resourcesPath) {
    pushCandidate(join(resourcesPath, "bin", SNAP_HELPER_NAME));
    pushCandidate(join(resourcesPath, "..", "Helpers", SNAP_HELPER_NAME));
  }

  const execPath = options.execPath !== undefined ? options.execPath : process.execPath;
  if (execPath) {
    pushCandidate(resolveBundleContentsHelpers(execPath));
  }

  if (options.includeDevPaths !== false) {
    const moduleDir = dirname(fileURLToPath(import.meta.url));
    // Built bundle lives in apps/desktop/out/main/index.js -> ../../resources/bin/snap-helper
    pushCandidate(resolve(moduleDir, "..", "..", "resources", "bin", SNAP_HELPER_NAME));
    // Source module lives in apps/desktop/src/main/recording/helper-path.ts -> ../../../resources/bin/snap-helper
    pushCandidate(resolve(moduleDir, "..", "..", "..", "resources", "bin", SNAP_HELPER_NAME));

    const cwd = options.cwd ?? process.cwd();
    pushCandidate(resolve(cwd, "apps", "desktop", "resources", "bin", SNAP_HELPER_NAME));
    pushCandidate(resolve(cwd, "resources", "bin", SNAP_HELPER_NAME));
  }

  return candidates;
}

export function resolveSnapHelperPath(options: HelperPathSearchOptions = {}): string | null {
  for (const candidate of listSnapHelperSearchPaths(options)) {
    if (isExecutableSync(candidate)) {
      return candidate;
    }
  }
  return null;
}
