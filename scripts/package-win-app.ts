import { existsSync } from "node:fs";
import { copyFile, cp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const DESKTOP_DIR = join(REPO_ROOT, "apps", "desktop");
const DEFAULT_DESKTOP_OUT_DIR = join(DESKTOP_DIR, "out");
const DEFAULT_DESKTOP_BIN_DIR = join(DESKTOP_DIR, "resources", "bin");
const DEFAULT_DIST_DIR = join(DESKTOP_DIR, "dist");
const DEFAULT_ELECTRON_DIST_DIR = join(DESKTOP_DIR, "node_modules", "electron", "dist");

const APP_NAME = "snap";
const APP_VERSION = "0.1.0";

export interface PackageWindowsAppOptions {
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly electronDistDir?: string;
  readonly desktopOutDir?: string;
  readonly desktopBinDir?: string;
  readonly distDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface PackageWindowsAppResult {
  readonly outputDir: string;
  readonly executablePath: string;
  readonly bundledBinaries: readonly string[];
}

function resolveOptionalBinary(
  envPath: string | undefined,
  defaultDir: string,
  fileName: string,
): string | null {
  const trimmedEnv = envPath?.trim();
  if (trimmedEnv && existsSync(trimmedEnv)) {
    return trimmedEnv;
  }
  const bundled = join(defaultDir, fileName);
  if (existsSync(bundled)) {
    return bundled;
  }
  return null;
}

export async function packageWindowsApp(
  options: PackageWindowsAppOptions = {},
): Promise<PackageWindowsAppResult> {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    throw new Error("scripts/package-win-app.ts only supports Windows (win32).");
  }

  const arch = options.arch ?? process.arch;
  const electronDistDir = options.electronDistDir ?? DEFAULT_ELECTRON_DIST_DIR;
  const desktopOutDir = options.desktopOutDir ?? DEFAULT_DESKTOP_OUT_DIR;
  const desktopBinDir = options.desktopBinDir ?? DEFAULT_DESKTOP_BIN_DIR;
  const distDir = options.distDir ?? DEFAULT_DIST_DIR;
  const env = options.env ?? process.env;

  if (!existsSync(join(electronDistDir, "electron.exe"))) {
    throw new Error(`Windows Electron runtime not found at ${electronDistDir}`);
  }
  if (!existsSync(join(desktopOutDir, "main", "index.js"))) {
    throw new Error("Built desktop output not found. Run `bun run desktop:build` first.");
  }

  const targetDir = join(distDir, `${APP_NAME}-win32-${arch}`);
  const stagedDir = `${targetDir}.tmp-${process.pid}`;

  await mkdir(distDir, { recursive: true });
  await rm(stagedDir, { recursive: true, force: true });

  try {
    await cp(electronDistDir, stagedDir, { recursive: true });
    await rename(join(stagedDir, "electron.exe"), join(stagedDir, `${APP_NAME}.exe`));

    const resourcesDir = join(stagedDir, "resources");
    const appResourcesDir = join(resourcesDir, "app");

    await rm(join(resourcesDir, "default_app.asar"), { force: true });
    await mkdir(appResourcesDir, { recursive: true });
    await cp(desktopOutDir, join(appResourcesDir, "out"), { recursive: true });

    const packagedManifest = {
      name: APP_NAME,
      version: APP_VERSION,
      private: true,
      type: "module",
      main: "./out/main/index.js",
    };
    await writeFile(
      join(appResourcesDir, "package.json"),
      `${JSON.stringify(packagedManifest, null, 2)}\n`,
      "utf8",
    );

    const bundledBinaries: string[] = [];
    const optionalBins: readonly (readonly [string, string | undefined])[] = [
      ["ffmpeg.exe", env.SNAP_FFMPEG_PATH],
      ["ffprobe.exe", env.SNAP_FFPROBE_PATH],
    ];
    const targetBinDir = join(resourcesDir, "bin");
    for (const [fileName, envOverride] of optionalBins) {
      const source = resolveOptionalBinary(envOverride, desktopBinDir, fileName);
      if (source) {
        await mkdir(targetBinDir, { recursive: true });
        await copyFile(source, join(targetBinDir, fileName));
        bundledBinaries.push(fileName);
      }
    }

    await rm(targetDir, { recursive: true, force: true });
    await rename(stagedDir, targetDir);

    return {
      outputDir: targetDir,
      executablePath: join(targetDir, `${APP_NAME}.exe`),
      bundledBinaries,
    };
  } catch (error) {
    await rm(stagedDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

if (import.meta.main) {
  packageWindowsApp()
    .then((result) => {
      console.log(`Built portable Windows app: ${result.outputDir}`);
      if (result.bundledBinaries.length > 0) {
        console.log(`[desktop:win] Bundled binaries: ${result.bundledBinaries.join(", ")}`);
      } else {
        console.log(
          "[desktop:win] ffmpeg.exe not bundled (place ffmpeg.exe/ffprobe.exe in apps/desktop/resources/bin or set SNAP_FFMPEG_PATH to bundle them; otherwise runtime uses system PATH).",
        );
      }
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[desktop:win] Failed: ${message}`);
      process.exit(1);
    });
}
