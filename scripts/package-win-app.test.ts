import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { packageWindowsApp } from "./package-win-app";

describe("package-win-app portable bundler", () => {
  it("packages snap.exe, removes default_app.asar, copies out/, and bundles optional ffmpeg", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-pkg-win-test-"));
    try {
      const electronDistDir = join(workDir, "electron-dist");
      const desktopOutDir = join(workDir, "out");
      const desktopBinDir = join(workDir, "bin");
      const distDir = join(workDir, "dist");

      await mkdir(join(electronDistDir, "resources"), { recursive: true });
      await writeFile(join(electronDistDir, "electron.exe"), "fake-electron");
      await writeFile(join(electronDistDir, "resources", "default_app.asar"), "default-asar");

      await mkdir(join(desktopOutDir, "main"), { recursive: true });
      await writeFile(join(desktopOutDir, "main", "index.js"), "console.log('snap');");

      await mkdir(desktopBinDir, { recursive: true });
      await writeFile(join(desktopBinDir, "ffmpeg.exe"), "fake-ffmpeg");
      await writeFile(join(desktopBinDir, "ffprobe.exe"), "fake-ffprobe");

      const result = await packageWindowsApp({
        platform: "win32",
        arch: "x64",
        electronDistDir,
        desktopOutDir,
        desktopBinDir,
        distDir,
        env: {},
      });

      assert.equal(existsSync(result.executablePath), true);
      assert.equal(existsSync(join(result.outputDir, "electron.exe")), false);
      assert.equal(existsSync(join(result.outputDir, "resources", "default_app.asar")), false);
      assert.equal(
        existsSync(join(result.outputDir, "resources", "app", "out", "main", "index.js")),
        true,
      );
      assert.deepEqual(result.bundledBinaries, ["ffmpeg.exe", "ffprobe.exe"]);
      assert.equal(existsSync(join(result.outputDir, "resources", "bin", "ffmpeg.exe")), true);
      assert.equal(existsSync(join(result.outputDir, "resources", "bin", "ffprobe.exe")), true);

      const manifest = JSON.parse(
        await readFile(join(result.outputDir, "resources", "app", "package.json"), "utf8"),
      ) as { name: string; main: string; type: string };
      assert.equal(manifest.name, "snap");
      assert.equal(manifest.main, "./out/main/index.js");
      assert.equal(manifest.type, "module");
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("auto-invokes ensureElectron when electron.exe is missing and rejects unpaired ffmpeg/ffprobe", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-pkg-win-install-test-"));
    try {
      const electronDistDir = join(workDir, "electron-dist");
      const desktopOutDir = join(workDir, "out");
      const desktopBinDir = join(workDir, "bin");
      const distDir = join(workDir, "dist");

      await mkdir(join(desktopOutDir, "main"), { recursive: true });
      await writeFile(join(desktopOutDir, "main", "index.js"), "console.log('snap');");

      let installCalls = 0;
      const result = await packageWindowsApp({
        platform: "win32",
        arch: "x64",
        electronDistDir,
        desktopOutDir,
        desktopBinDir,
        distDir,
        env: {},
        ensureElectron: async () => {
          installCalls += 1;
          await mkdir(join(electronDistDir, "resources"), { recursive: true });
          await writeFile(join(electronDistDir, "electron.exe"), "installed-electron");
        },
      });
      assert.equal(installCalls, 1);
      assert.equal(existsSync(result.executablePath), true);
      assert.deepEqual(result.bundledBinaries, []);

      // Unpaired ffmpeg.exe without ffprobe.exe must fail explicitly
      await mkdir(desktopBinDir, { recursive: true });
      await writeFile(join(desktopBinDir, "ffmpeg.exe"), "only-ffmpeg");
      await assert.rejects(
        () =>
          packageWindowsApp({
            platform: "win32",
            arch: "x64",
            electronDistDir,
            desktopOutDir,
            desktopBinDir,
            distDir,
            env: {},
          }),
        /both ffmpeg\.exe and ffprobe\.exe/,
      );
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("refuses to run on non-Windows platforms", async () => {
    await assert.rejects(() => packageWindowsApp({ platform: "darwin" }), /only supports Windows/);
  });
});
