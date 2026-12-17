import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  WindowsNativeBridge,
  computeWin32EnumSourceHash,
  convertPhysicalRectToDipFallback,
  copyWindowsFileToClipboard,
  encodePowerShellCommand,
  resolveWin32EnumCacheDllPath,
  type PowerShellExecOptions,
} from "./windows-native";

describe("WindowsNativeBridge", () => {
  it("encodes PowerShell scripts as UTF-16LE base64 for -EncodedCommand", () => {
    const encoded = encodePowerShellCommand("Write-Output 'ok'");
    assert.equal(Buffer.from(encoded, "base64").toString("utf16le"), "Write-Output 'ok'");
  });

  it("converts physical Win32 rectangles into logical DIP rects across DPI displays", () => {
    const displays = [
      { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1.5 },
      { bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
    ];
    assert.deepEqual(
      convertPhysicalRectToDipFallback({ x: 150, y: 300, width: 1200, height: 900 }, displays),
      { x: 100, y: 200, width: 800, height: 600 },
    );
  });

  it("enumerates and finds windows while passing PID/HWND via env and converting bounds to DIP", async () => {
    const calls: { script: string; options: PowerShellExecOptions }[] = [];
    const bridge = new WindowsNativeBridge({
      platform: "win32",
      convertPhysicalRectToDip: (rect) => ({
        x: Math.round(rect.x / 2),
        y: Math.round(rect.y / 2),
        width: Math.round(rect.width / 2),
        height: Math.round(rect.height / 2),
      }),
      runPowerShell: async (script, options) => {
        calls.push({ script, options });
        if (options.env?.SNAP_WINDOW_ID === "4242") {
          return JSON.stringify({
            windows: {
              windowId: 4242,
              appName: "Code",
              title: "snap — Visual Studio Code",
              bounds: { x: 200, y: 100, width: 1600, height: 1000 },
            },
          });
        }
        return JSON.stringify({
          windows: [
            {
              windowId: 1001,
              appName: "chrome",
              title: "GitHub",
              bounds: { x: 0, y: 0, width: 2000, height: 1200 },
            },
          ],
        });
      },
    });

    const list = await bridge.listWindows(9876);
    assert.equal(list.length, 1);
    assert.equal(calls[0]?.options.env?.SNAP_EXCLUDE_PID, "9876");
    assert.deepEqual(list[0], {
      windowId: 1001,
      appName: "chrome",
      title: "GitHub",
      bounds: { x: 0, y: 0, width: 1000, height: 600 },
    });

    const single = await bridge.findWindowById(4242);
    assert.equal(calls[1]?.options.env?.SNAP_WINDOW_ID, "4242");
    assert.deepEqual(single?.bounds, { x: 100, y: 50, width: 800, height: 500 });
    assert.equal(await bridge.findWindowById(-1), null);
  });

  it("runs WinRT OCR, formats code lines, and cleans up temp files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "snap-win-ocr-test-"));
    try {
      const seenPaths: string[] = [];
      const bridge = new WindowsNativeBridge({
        platform: "win32",
        tempDir: dir,
        runPowerShell: async (_script, options) => {
          if (!options.env?.SNAP_OCR_IMAGE_PATH) {
            return JSON.stringify({ available: true });
          }
          seenPaths.push(options.env.SNAP_OCR_IMAGE_PATH);
          return JSON.stringify({
            lines: [
              { text: "1", box: { x: 0.01, y: 0.1, width: 0.02, height: 0.05 }, confidence: 0.95 },
              {
                text: "const ok = true;",
                box: { x: 0.07, y: 0.1, width: 0.3, height: 0.05 },
                confidence: 0.95,
              },
              { text: "2", box: { x: 0.01, y: 0.2, width: 0.02, height: 0.05 }, confidence: 0.95 },
              {
                text: "export default ok;",
                box: { x: 0.07, y: 0.2, width: 0.35, height: 0.05 },
                confidence: 0.95,
              },
            ],
          });
        },
      });

      const result = await bridge.recognizeImageBuffer(
        Buffer.from([0x89, 0x50, 0x4e, 0x47]),
        "code",
      );
      assert.equal(result.ok, true);
      assert.equal(result.engine, "windows-ocr");
      assert.equal(result.fullText, "const ok = true;\nexport default ok;");
      assert.equal(result.lines.length, 4);
      assert.equal(seenPaths.length, 1);
      assert.ok(seenPaths[0]?.startsWith(dir));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("degrades cleanly when Windows OCR language pack is unavailable", async () => {
    const bridge = new WindowsNativeBridge({
      platform: "win32",
      runPowerShell: async () =>
        JSON.stringify({ available: false, error: "No Windows OCR language pack installed" }),
    });

    assert.equal(await bridge.ensureReady(), false);
    assert.equal(bridge.isOcrAvailable(), false);
    const res = await bridge.recognizeImageBuffer(Buffer.from("png"));
    assert.equal(res.ok, false);
    assert.equal(res.engine, "unavailable");
    assert.ok(res.error?.includes("language pack"));
  });

  it("writes files to Windows clipboard via STA PowerShell using env var (no shell injection)", async () => {
    const captured: PowerShellExecOptions[] = [];
    const ok = await copyWindowsFileToClipboard("C:\\Users\\Demo\\cap & (1).mp4", {
      platform: "win32",
      runPowerShell: async (_script, options) => {
        captured.push(options);
        return '{"ok":true}';
      },
    });
    assert.equal(ok.ok, true);
    assert.equal(captured[0]?.sta, true);
    assert.equal(captured[0]?.env?.SNAP_CLIPBOARD_PATH, "C:\\Users\\Demo\\cap & (1).mp4");

    const invalid = await copyWindowsFileToClipboard("C:\\bad\0path.mp4", { platform: "win32" });
    assert.equal(invalid.ok, false);
  });

  it("rejects empty or non-ok PowerShell outputs for clipboard and OCR, and enforces strict PS error handling", async () => {
    const scriptsSeen: string[] = [];
    const emptyClip = await copyWindowsFileToClipboard("C:\\demo\\a.mp4", {
      platform: "win32",
      runPowerShell: async (script) => {
        scriptsSeen.push(script);
        return "";
      },
    });
    assert.equal(emptyClip.ok, false);
    assert.ok(scriptsSeen[0]?.includes("$ErrorActionPreference = 'Stop'"));

    const falseClip = await copyWindowsFileToClipboard("C:\\demo\\a.mp4", {
      platform: "win32",
      runPowerShell: async () => '{"ok":false,"error":"clipboard busy"}',
    });
    assert.equal(falseClip.ok, false);
    assert.ok(falseClip.error?.includes("clipboard busy"));

    const dir = await mkdtemp(join(tmpdir(), "snap-win-ocr-strict-"));
    try {
      const makeBridge = (ocrStdout: string) =>
        new WindowsNativeBridge({
          platform: "win32",
          tempDir: dir,
          runPowerShell: async (script, options) => {
            scriptsSeen.push(script);
            if (!options.env?.SNAP_OCR_IMAGE_PATH) {
              return JSON.stringify({ available: true });
            }
            return ocrStdout;
          },
        });

      const emptyOcr = await makeBridge("").recognizeImageBuffer(Buffer.from("png"));
      assert.equal(emptyOcr.ok, false);

      const badShapeOcr = await makeBridge('{"error":"boom"}').recognizeImageBuffer(
        Buffer.from("png"),
      );
      assert.equal(badShapeOcr.ok, false);
      assert.ok(badShapeOcr.error?.includes("boom"));

      const malformedLinesOcr = await makeBridge('{"lines":[{"bad":123}]}').recognizeImageBuffer(
        Buffer.from("png"),
      );
      assert.equal(malformedLinesOcr.ok, false);
      assert.ok(malformedLinesOcr.error?.includes("格式无效"));

      const legitimateBlankOcr = await makeBridge('{"lines":[]}').recognizeImageBuffer(
        Buffer.from("png"),
      );
      assert.equal(legitimateBlankOcr.ok, true);
      assert.equal(legitimateBlankOcr.fullText, "");
      assert.deepEqual(legitimateBlankOcr.lines, []);
      assert.ok(scriptsSeen.every((s) => s.includes("$ErrorActionPreference = 'Stop'")));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("retries OCR probe after transient failure while deduplicating concurrent probes", async () => {
    let calls = 0;
    const bridge = new WindowsNativeBridge({
      platform: "win32",
      runPowerShell: async () => {
        calls += 1;
        await new Promise((r) => setTimeout(r, 10));
        if (calls === 1) {
          throw new Error("probe timed out");
        }
        return JSON.stringify({ available: true });
      },
    });

    const [firstA, firstB] = await Promise.all([bridge.ensureReady(), bridge.ensureReady()]);
    assert.equal(firstA, false);
    assert.equal(firstB, false);
    assert.equal(calls, 1);

    assert.equal(await bridge.ensureReady(), true);
    assert.equal(calls, 2);
    // Cached once ready
    assert.equal(await bridge.ensureReady(), true);
    assert.equal(calls, 2);
  });

  it("hashes SnapWin32Enum source deterministically and passes cache DLL path via env with atomic compile and in-memory fallback", async () => {
    const hashA = computeWin32EnumSourceHash();
    const hashB = computeWin32EnumSourceHash();
    assert.equal(hashA, hashB);
    assert.match(hashA, /^[0-9a-f]{12}$/);
    assert.notEqual(
      computeWin32EnumSourceHash("class A {}"),
      computeWin32EnumSourceHash("class B {}"),
    );

    const trickyTempDir = "C:\\Users\\Alice [Work] & 'Test'\\Temp";
    const expectedDllPath = resolveWin32EnumCacheDllPath(trickyTempDir);
    assert.equal(expectedDllPath, join(trickyTempDir, `snap-win32-enum-${hashA}.dll`));

    const seen: { script: string; options: PowerShellExecOptions }[] = [];
    const bridge = new WindowsNativeBridge({
      platform: "win32",
      tempDir: trickyTempDir,
      runPowerShell: async (script, options) => {
        seen.push({ script, options });
        return JSON.stringify({ windows: [] });
      },
    });

    await bridge.listWindows(1234);
    await bridge.findWindowById(5678);

    assert.equal(seen.length, 2);
    assert.equal(seen[0]?.options.env?.SNAP_ENUM_CACHE_DLL, expectedDllPath);
    assert.equal(seen[1]?.options.env?.SNAP_ENUM_CACHE_DLL, expectedDllPath);

    const script = seen[0]?.script ?? "";
    assert.ok(script.includes("$ErrorActionPreference = 'Stop'"));
    // Path must be passed through env var only, never interpolated into PS source
    assert.equal(script.includes(trickyTempDir), false);
    assert.ok(script.includes("$dllPath = $env:SNAP_ENUM_CACHE_DLL"));
    // Fast load from cache when present (wildcard-safe on bracketed %TEMP% paths in PS 5.1 & PS 7)
    assert.ok(script.includes("Test-Path -LiteralPath $dllPath -PathType Leaf"));
    assert.equal(
      script.match(/Test-Path\s+-LiteralPath\s+\$dllPath(?!\s+-PathType\s+Leaf)/g),
      null,
    );
    assert.equal(script.match(/Add-Type\s+-Path\s+\$dllPath/g), null);
    assert.equal(
      script.match(/\[void\]\[System\.Reflection\.Assembly\]::LoadFrom\(\$dllPath\)/g)?.length,
      2,
    );
    // Atomic temp compile + move + cleanup
    assert.ok(script.includes("Add-Type -TypeDefinition $snapEnumSource -OutputAssembly $tmpDll"));
    assert.ok(script.includes("Move-Item -LiteralPath $tmpDll -Destination $dllPath -Force"));
    assert.ok(
      script.includes("Remove-Item -LiteralPath $tmpDll -Force -ErrorAction SilentlyContinue"),
    );
    // Explicit in-memory compile fallback when cache path is unavailable/unwritable
    const fallbackIndex = script.indexOf(
      "if (-not $loaded) {\n  Add-Type -TypeDefinition $snapEnumSource\n}",
    );
    assert.ok(fallbackIndex > 0);
  });
});
