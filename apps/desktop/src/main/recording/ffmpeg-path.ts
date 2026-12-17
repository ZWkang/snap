import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type FfmpegBinaryName = "ffmpeg" | "ffprobe";

export interface FfmpegSearchOptions {
  readonly explicitPath?: string | null;
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly resourcesPath?: string | null;
  readonly cwd?: string;
  readonly isPackaged?: boolean;
  readonly isExecutable?: (candidatePath: string) => boolean;
}

function defaultIsExecutableSync(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(candidate).isFile()) {
      return false;
    }
    accessSync(candidate, platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function listFfmpegSearchPaths(
  binaryName: FfmpegBinaryName,
  options: FfmpegSearchOptions = {},
): readonly string[] {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const fileName = platform === "win32" ? `${binaryName}.exe` : binaryName;
  const envKey = binaryName === "ffmpeg" ? "SNAP_FFMPEG_PATH" : "SNAP_FFPROBE_PATH";

  const candidates: string[] = [];
  const seen = new Set<string>();
  const pushCandidate = (candidate: string | null | undefined): void => {
    if (!candidate) return;
    const trimmed = candidate.trim();
    if (!trimmed) return;
    const normalized = resolve(trimmed);
    const dedupeKey = platform === "win32" ? normalized.toLowerCase() : normalized;
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey);
      candidates.push(normalized);
    }
  };

  pushCandidate(options.explicitPath);
  pushCandidate(env[envKey]);

  const resourcesPath =
    options.resourcesPath !== undefined ? options.resourcesPath : process.resourcesPath;
  if (resourcesPath) {
    pushCandidate(join(resourcesPath, "bin", fileName));
  }

  if (!options.isPackaged) {
    const moduleDir = dirname(fileURLToPath(import.meta.url));
    pushCandidate(resolve(moduleDir, "..", "..", "resources", "bin", fileName));
    pushCandidate(resolve(moduleDir, "..", "..", "..", "resources", "bin", fileName));

    const cwd = options.cwd ?? process.cwd();
    pushCandidate(resolve(cwd, "apps", "desktop", "resources", "bin", fileName));
    pushCandidate(resolve(cwd, "resources", "bin", fileName));
  }

  const pathEnv = env.PATH ?? env.Path ?? "";
  const pathDelimiter = platform === "win32" ? ";" : delimiter;
  for (const dir of pathEnv.split(pathDelimiter)) {
    const trimmedDir = dir.trim().replace(/^"(.*)"$/, "$1");
    if (!trimmedDir) continue;
    pushCandidate(join(trimmedDir, fileName));
  }

  return candidates;
}

export function resolveFfmpegBinaryPath(
  binaryName: FfmpegBinaryName,
  options: FfmpegSearchOptions = {},
): string | null {
  const platform = options.platform ?? process.platform;
  const check = options.isExecutable ?? ((p: string) => defaultIsExecutableSync(p, platform));
  for (const candidate of listFfmpegSearchPaths(binaryName, options)) {
    if (check(candidate)) {
      return candidate;
    }
  }
  return null;
}
