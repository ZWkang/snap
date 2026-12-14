import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const REPO_ROOT = resolve(import.meta.dirname, "..");
const PACKAGE_DIR = join(REPO_ROOT, "native", "macos", "SnapHelper");
const OUTPUT_DIR = join(REPO_ROOT, "apps", "desktop", "resources", "bin");
const OUTPUT_BINARY = join(OUTPUT_DIR, "snap-helper");
const PRODUCT_NAME = "snap-helper";

async function runSwift(args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("swift", [...args], {
    cwd: REPO_ROOT,
    maxBuffer: 16 * 1024 * 1024,
    encoding: "utf8",
  });
  return stdout.trim();
}

export async function buildMacOsHelper(): Promise<string> {
  if (process.platform !== "darwin") {
    throw new Error(
      `SnapHelper can only be built on macOS (current platform: ${process.platform})`,
    );
  }

  if (!existsSync(join(PACKAGE_DIR, "Package.swift"))) {
    throw new Error(`Swift package manifest not found at ${PACKAGE_DIR}`);
  }

  console.log("[helper:build] Building SnapHelper (release)...");
  await runSwift(["build", "-c", "release", "--package-path", PACKAGE_DIR]);

  const binPath = await runSwift([
    "build",
    "-c",
    "release",
    "--show-bin-path",
    "--package-path",
    PACKAGE_DIR,
  ]);
  const builtBinary = join(binPath, PRODUCT_NAME);
  if (!existsSync(builtBinary)) {
    throw new Error(`Expected built binary at ${builtBinary}, but file does not exist`);
  }

  await mkdir(OUTPUT_DIR, { recursive: true });
  const stagingBinary = `${OUTPUT_BINARY}.tmp-${process.pid}`;
  try {
    await copyFile(builtBinary, stagingBinary);
    await chmod(stagingBinary, 0o755);
    await rename(stagingBinary, OUTPUT_BINARY);
  } catch (error) {
    await rm(stagingBinary, { force: true }).catch(() => undefined);
    throw error;
  }

  console.log(`[helper:build] Installed ${OUTPUT_BINARY}`);
  return OUTPUT_BINARY;
}

if (import.meta.main) {
  buildMacOsHelper().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[helper:build] Failed: ${message}`);
    process.exit(1);
  });
}
