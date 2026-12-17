import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { PostExportHookRunner, type PostExportHookPreferences } from "./post-export-hook";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "snap-hook-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("PostExportHookRunner", () => {
  it("expands placeholders and passes env vars without shell interpretation of metacharacters", async () => {
    const dir = await makeTempDir();
    const outJsonPath = join(dir, "result.json");
    const markerPath = join(dir, "pwned");
    const exportedFile = join(dir, "shot; touch pwned $(whoami).png");
    await writeFile(exportedFile, "fake-png", "utf8");

    const scriptPath = join(dir, "hook.mjs");
    await writeFile(
      scriptPath,
      `
import { writeFileSync } from "node:fs";
writeFileSync(process.argv[2], JSON.stringify({
  argv: process.argv.slice(3),
  env: {
    path: process.env.SNAP_EXPORT_PATH,
    id: process.env.SNAP_EXPORT_ITEM_ID,
    kind: process.env.SNAP_EXPORT_KIND,
    format: process.env.SNAP_EXPORT_FORMAT,
    app: process.env.SNAP_EXPORT_APP,
  },
}));
`,
      "utf8",
    );

    const prefs: PostExportHookPreferences = {
      postExportHookEnabled: true,
      postExportHookCommand: process.execPath,
      postExportHookArgs: [
        scriptPath,
        outJsonPath,
        "{path}",
        "{id}",
        "{kind}",
        "{format}",
        "{app}",
        "; echo injected",
      ],
      postExportHookTimeoutMs: 5_000,
    };

    const runner = new PostExportHookRunner({ getPreferences: () => prefs });
    runner.fire({
      filePath: exportedFile,
      itemId: "cap_42",
      mediaKind: "image",
      format: "png",
      appName: "Ghostty; rm -rf /",
    });
    await runner.waitForIdle();

    const parsed = JSON.parse(await readFile(outJsonPath, "utf8")) as {
      argv: string[];
      env: Record<string, string>;
    };
    assert.deepEqual(parsed.argv, [
      exportedFile,
      "cap_42",
      "image",
      "png",
      "Ghostty; rm -rf /",
      "; echo injected",
    ]);
    assert.deepEqual(parsed.env, {
      path: exportedFile,
      id: "cap_42",
      kind: "image",
      format: "png",
      app: "Ghostty; rm -rf /",
    });
    await assert.rejects(readFile(markerPath));
  });

  it("is a no-op when disabled or when exported file does not exist", async () => {
    const dir = await makeTempDir();
    const outPath = join(dir, "ran.txt");
    const scriptPath = join(dir, "touch.mjs");
    await writeFile(
      scriptPath,
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(outPath)}, "ran");`,
      "utf8",
    );

    const disabledRunner = new PostExportHookRunner({
      getPreferences: () => ({
        postExportHookEnabled: false,
        postExportHookCommand: process.execPath,
        postExportHookArgs: [scriptPath],
        postExportHookTimeoutMs: 5_000,
      }),
    });
    const realFile = join(dir, "a.png");
    await writeFile(realFile, "png", "utf8");
    disabledRunner.fire({
      filePath: realFile,
      itemId: "cap_1",
      mediaKind: "image",
      format: "png",
    });
    await disabledRunner.waitForIdle();
    await assert.rejects(readFile(outPath));

    const logs: string[] = [];
    const missingFileRunner = new PostExportHookRunner({
      getPreferences: () => ({
        postExportHookEnabled: true,
        postExportHookCommand: process.execPath,
        postExportHookArgs: [scriptPath],
        postExportHookTimeoutMs: 5_000,
      }),
      log: (_lvl, msg) => logs.push(msg),
    });
    missingFileRunner.fire({
      filePath: join(dir, "missing.png"),
      itemId: "cap_2",
      mediaKind: "image",
      format: "png",
    });
    await missingFileRunner.waitForIdle();
    await assert.rejects(readFile(outPath));
    assert.equal(
      logs.some((m) => m.includes("skipped")),
      true,
    );
  });

  it("supports testRun with automatic temp file creation/cleanup and timeout reporting", async () => {
    const dir = await makeTempDir();
    const recordedPathFile = join(dir, "seen-path.txt");
    const okScript = join(dir, "ok.mjs");
    await writeFile(
      okScript,
      `import { existsSync, writeFileSync } from "node:fs";
if (!existsSync(process.argv[2])) process.exit(2);
writeFileSync(${JSON.stringify(recordedPathFile)}, process.argv[2]);`,
      "utf8",
    );

    const runner = new PostExportHookRunner({
      getPreferences: () => ({
        postExportHookEnabled: false,
        postExportHookCommand: process.execPath,
        postExportHookArgs: [okScript, "{path}"],
        postExportHookTimeoutMs: 5_000,
      }),
      tmpDir: dir,
    });

    const okResult = await runner.testRun();
    assert.equal(okResult.ok, true);
    assert.equal(okResult.exitCode, 0);
    assert.equal(typeof okResult.durationMs, "number");

    // Temp sample file created by testRun must be cleaned up afterwards
    const createdTempFile = await readFile(recordedPathFile, "utf8");
    await assert.rejects(readFile(createdTempFile));

    const slowScript = join(dir, "slow.mjs");
    await writeFile(slowScript, "setTimeout(() => {}, 5000);", "utf8");
    const timeoutRunner = new PostExportHookRunner({
      getPreferences: () => ({
        postExportHookEnabled: true,
        postExportHookCommand: process.execPath,
        postExportHookArgs: [slowScript],
        postExportHookTimeoutMs: 150,
      }),
      tmpDir: dir,
    });

    const timeoutResult = await timeoutRunner.testRun();
    assert.equal(timeoutResult.ok, false);
    assert.match(timeoutResult.error ?? "", /超时/);
  });
});
