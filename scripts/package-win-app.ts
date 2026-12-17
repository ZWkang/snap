import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, cp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const REPO_ROOT = resolve(import.meta.dirname, "..");
const DESKTOP_DIR = join(REPO_ROOT, "apps", "desktop");
const DEFAULT_DESKTOP_OUT_DIR = join(DESKTOP_DIR, "out");
const DEFAULT_DESKTOP_BIN_DIR = join(DESKTOP_DIR, "resources", "bin");
const DEFAULT_DIST_DIR = join(DESKTOP_DIR, "dist");
const DEFAULT_ELECTRON_PACKAGE_DIR = join(DESKTOP_DIR, "node_modules", "electron");
const DEFAULT_ELECTRON_DIST_DIR = join(DEFAULT_ELECTRON_PACKAGE_DIR, "dist");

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
  readonly ensureElectron?: () => Promise<void>;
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

async function runDefaultElectronInstall(
  electronDistDir: string,
  arch: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const installScript = join(dirname(electronDistDir), "install.js");
  if (!existsSync(installScript)) {
    throw new Error(
      `Windows Electron runtime not found at ${electronDistDir} and install script missing at ${installScript}`,
    );
  }
  await execFileAsync(process.execPath, [installScript], {
    cwd: DESKTOP_DIR,
    env: {
      ...process.env,
      ...env,
      ELECTRON_INSTALL_PLATFORM: "win32",
      ELECTRON_INSTALL_ARCH: arch,
    },
    maxBuffer: 16 * 1024 * 1024,
  });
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

  const electronExePath = join(electronDistDir, "electron.exe");
  if (!existsSync(electronExePath)) {
    if (options.ensureElectron) {
      await options.ensureElectron();
    } else if (existsSync(join(dirname(electronDistDir), "install.js"))) {
      await runDefaultElectronInstall(electronDistDir, arch, env);
    }
  }

  if (!existsSync(electronExePath)) {
    throw new Error(
      `Windows Electron runtime not found at ${electronDistDir}. Run \`bun --filter @snap/desktop exec install-electron\` first.`,
    );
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
    let ffmpegSource = resolveOptionalBinary(env.SNAP_FFMPEG_PATH, desktopBinDir, "ffmpeg.exe");
    let ffprobeSource = resolveOptionalBinary(env.SNAP_FFPROBE_PATH, desktopBinDir, "ffprobe.exe");
    if (ffmpegSource && !ffprobeSource) {
      const siblingProbe = join(dirname(ffmpegSource), "ffprobe.exe");
      if (existsSync(siblingProbe)) {
        ffprobeSource = siblingProbe;
      }
    }
    if (ffprobeSource && !ffmpegSource) {
      const siblingFfmpeg = join(dirname(ffprobeSource), "ffmpeg.exe");
      if (existsSync(siblingFfmpeg)) {
        ffmpegSource = siblingFfmpeg;
      }
    }
    if (Boolean(ffmpegSource) !== Boolean(ffprobeSource)) {
      const found = ffmpegSource ? "ffmpeg.exe" : "ffprobe.exe";
      const missing = ffmpegSource ? "ffprobe.exe" : "ffmpeg.exe";
      throw new Error(
        `Bundled FFmpeg tools must include both ffmpeg.exe and ffprobe.exe (found ${found}, missing ${missing}).`,
      );
    }

    const targetBinDir = join(resourcesDir, "bin");
    const resolvedBins: readonly (readonly [string, string | null])[] = [
      ["ffmpeg.exe", ffmpegSource],
      ["ffprobe.exe", ffprobeSource],
    ];
    for (const [fileName, source] of resolvedBins) {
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
          "[desktop:win] ffmpeg.exe/ffprobe.exe not bundled (place both in apps/desktop/resources/bin or set SNAP_FFMPEG_PATH / SNAP_FFPROBE_PATH to bundle them; otherwise runtime uses system PATH).",
        );
      }
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[desktop:win] Failed: ${message}`);
      process.exit(1);
    });
}
