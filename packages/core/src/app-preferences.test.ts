import { describe, expect, it } from "bun:test";
import {
  DEFAULT_APP_HOTKEYS,
  DEFAULT_APP_PREFERENCES,
  formatAcceleratorMac,
  formatCaptureFileName,
  normalizeAccelerator,
  normalizeAppPreferences,
} from "./app-preferences";

describe("app-preferences", () => {
  it("normalizes valid accelerators into canonical modifier order", () => {
    expect(normalizeAccelerator("shift+ctrl+a")).toBe("Control+Shift+A");
    expect(normalizeAccelerator("Option+Shift+v")).toBe("Alt+Shift+V");
    expect(normalizeAccelerator("Cmd+Shift+F12")).toBe("Shift+Command+F12");
    expect(normalizeAccelerator("A")).toBeNull();
    expect(normalizeAccelerator("Control+Shift")).toBeNull();
    expect(normalizeAccelerator("Control+Shift+A+B")).toBeNull();
    expect(normalizeAccelerator("")).toBeNull();
  });

  it("formats Electron accelerators into compact macOS glyphs", () => {
    expect(formatAcceleratorMac("Control+Shift+A")).toBe("⌃⇧A");
    expect(formatAcceleratorMac("Alt+Shift+V")).toBe("⌥⇧V");
    expect(formatAcceleratorMac("Command+Shift+Space")).toBe("⌘⇧Space");
  });

  it("normalizes partial and malformed preference payloads safely", () => {
    const normalized = normalizeAppPreferences({
      theme: "dark",
      launchAtLogin: true,
      silentMenuBarOnLaunch: true,
      showPreviewChip: false,
      hotkeys: {
        record: "Option+Shift+V",
        area: "invalid-key",
      },
      defaultPinOpacity: 0.83,
      pinWheelMode: "opacity",
      defaultFramePreset: "pr-compact",
      defaultOcrMode: "code",
      defaultRedactStyle: "blur",
      enabledPrivacyCategories: ["api-key", "jwt", "api-key", "unknown-cat"],
      fileNameTemplate: "shot/{yyyyMMdd}:{HHmmss}",
    });

    expect(normalized.theme).toBe("dark");
    expect(normalized.launchAtLogin).toBe(true);
    expect(normalized.silentMenuBarOnLaunch).toBe(true);
    expect(normalized.showPreviewChip).toBe(false);
    expect(normalized.hotkeys.record).toBe("Alt+Shift+V");
    expect(normalized.hotkeys.area).toBe(DEFAULT_APP_HOTKEYS.area);
    expect(normalized.defaultPinOpacity).toBe(0.85);
    expect(normalized.pinWheelMode).toBe("opacity");
    expect(normalized.defaultFramePreset).toBe("pr-compact");
    expect(normalized.defaultOcrMode).toBe("code");
    expect(normalized.defaultRedactStyle).toBe("blur");
    expect(normalized.enabledPrivacyCategories).toEqual(["api-key", "jwt"]);
    expect(normalized.fileNameTemplate).toBe("shot-{yyyyMMdd}-{HHmmss}");
  });

  it("preserves explicit empty privacy category selection and null saveDirectory", () => {
    const withCustomDir = normalizeAppPreferences({
      saveDirectory: "/Users/alice/Snaps",
      enabledPrivacyCategories: [],
    });
    expect(withCustomDir.saveDirectory).toBe("/Users/alice/Snaps");
    expect(withCustomDir.enabledPrivacyCategories).toEqual([]);

    const resetDir = normalizeAppPreferences({ saveDirectory: null }, withCustomDir);
    expect(resetDir.saveDirectory).toBeNull();
    expect(resetDir.enabledPrivacyCategories).toEqual([]);
  });

  it("expands capture filename templates deterministically and strips path separators", () => {
    const fixedDate = new Date(2026, 11, 17, 9, 5, 3);
    expect(formatCaptureFileName("snap-{yyyyMMdd}-{HHmmss}", fixedDate)).toBe(
      "snap-20261217-090503.png",
    );
    expect(formatCaptureFileName("bug/{yyyy}-{MM}-{dd}.png", fixedDate)).toBe("bug-2026-12-17.png");
    expect(formatCaptureFileName("...", fixedDate)).toBe("....png");
    expect(formatCaptureFileName("..", fixedDate)).toBe("snap-20261217-090503.png");
    expect(DEFAULT_APP_PREFERENCES.fileNameTemplate).toBe("snap-{yyyyMMdd}-{HHmmss}");
  });

  it("normalizes windowSnapClickBehavior and Wave 2 scroll/repeatLast hotkeys", () => {
    expect(DEFAULT_APP_PREFERENCES.windowSnapClickBehavior).toBe("select");
    expect(DEFAULT_APP_HOTKEYS.scroll).toBe("Control+Shift+S");
    expect(DEFAULT_APP_HOTKEYS.repeatLast).toBe("Control+Shift+R");

    const updated = normalizeAppPreferences({
      windowSnapClickBehavior: "instant-copy",
      hotkeys: {
        scroll: "Option+Shift+S",
        repeatLast: "Cmd+Shift+R",
      },
    });
    expect(updated.windowSnapClickBehavior).toBe("instant-copy");
    expect(updated.hotkeys.scroll).toBe("Alt+Shift+S");
    expect(updated.hotkeys.repeatLast).toBe("Shift+Command+R");

    const invalid = normalizeAppPreferences({ windowSnapClickBehavior: "bogus" as never }, updated);
    expect(invalid.windowSnapClickBehavior).toBe("instant-copy");
  });

  it("upgrades pre-Wave-2 preferences cleanly while preserving existing user customizations", () => {
    const preWave2Json = {
      theme: "dark",
      autoCopyOnCapture: false,
      hotkeys: {
        area: "Control+Shift+A",
        fullscreen: "Control+Shift+F",
        ocr: "Control+Shift+O",
        record: "Control+Shift+S", // user previously bound record to Wave 2's scroll default
        togglePins: "Control+Shift+H",
        togglePinClickThrough: "Control+Shift+T",
        openLibrary: "Control+Shift+L",
        pauseResume: "Control+Shift+K",
        markHighlight: "Control+Shift+M",
        discard: "Control+Shift+X",
      },
    };

    const migrated = normalizeAppPreferences(preWave2Json);
    expect(migrated.windowSnapClickBehavior).toBe("select");
    expect(migrated.autoCopyOnCapture).toBe(false);
    expect(migrated.hotkeys.record).toBe("Control+Shift+S");
    expect(migrated.hotkeys.scroll).toBe(DEFAULT_APP_HOTKEYS.scroll);
    expect(migrated.hotkeys.repeatLast).toBe(DEFAULT_APP_HOTKEYS.repeatLast);
    expect(migrated.exportFormat).toBe("png");
    expect(migrated.exportQuality).toBe(92);
    expect(migrated.imageRetentionDays).toBe(30);
    expect(migrated.imageRetentionMaxItems).toBe(500);
  });

  it("normalizes Wave 3 exportFormat, exportQuality, image retention, and expands {app} + format extensions", () => {
    const fixedDate = new Date(2026, 11, 17, 15, 20, 5);
    const updated = normalizeAppPreferences({
      exportFormat: "jpeg",
      exportQuality: 85,
      imageRetentionDays: 0,
      imageRetentionMaxItems: 1000,
    });
    expect(updated.exportFormat).toBe("jpeg");
    expect(updated.exportQuality).toBe(85);
    expect(updated.imageRetentionDays).toBe(0);
    expect(updated.imageRetentionMaxItems).toBe(1000);

    // Out-of-range quality clamps to [60, 100]; invalid retention falls back to base
    const clamped = normalizeAppPreferences(
      {
        exportFormat: "webp" as never,
        exportQuality: 120,
        imageRetentionDays: 45,
        imageRetentionMaxItems: 9999,
      },
      updated,
    );
    expect(clamped.exportFormat).toBe("jpeg");
    expect(clamped.exportQuality).toBe(100);
    expect(clamped.imageRetentionDays).toBe(0);
    expect(clamped.imageRetentionMaxItems).toBe(1000);

    // {app} expansion with appName, missing appName, unsafe chars, and JPEG extension
    expect(
      formatCaptureFileName("snap-{app}-{yyyyMMdd}-{HHmmss}", fixedDate, {
        appName: "Visual Studio Code",
        format: "jpeg",
      }),
    ).toBe("snap-Visual-Studio-Code-20261217-152005.jpg");
    expect(
      formatCaptureFileName("snap-{app}-{yyyyMMdd}-{HHmmss}", fixedDate, {
        appName: null,
        format: "png",
      }),
    ).toBe("snap-20261217-152005.png");
    expect(
      formatCaptureFileName("{app}_{yyyyMMdd}", fixedDate, {
        appName: undefined,
        format: "jpeg",
      }),
    ).toBe("20261217.jpg");
    expect(
      formatCaptureFileName("shot.jpeg", fixedDate, {
        format: "png",
      }),
    ).toBe("shot.png");
    // Prevents JS replacement-pattern injection ($&, $') and strips control chars & post-slice trailing separators
    expect(
      formatCaptureFileName("snap-{app}-{yyyyMMdd}", fixedDate, {
        appName: "A$&B\u0000$'",
        format: "png",
      }),
    ).toBe("snap-A$&B$'-20261217.png");
    expect(
      formatCaptureFileName("snap-{app}", fixedDate, {
        appName: `${"a".repeat(31)}-tail`,
        format: "png",
      }),
    ).toBe(`snap-${"a".repeat(31)}.png`);

    // Wave 4: exportScale & pinClipboard hotkey normalization
    expect(DEFAULT_APP_PREFERENCES.exportScale).toBe("original");
    expect(DEFAULT_APP_HOTKEYS.pinClipboard).toBe("Control+Shift+P");
    const wave4 = normalizeAppPreferences({
      exportScale: "1x",
      hotkeys: { pinClipboard: "CommandOrControl+Alt+P" },
    });
    expect(wave4.exportScale).toBe("1x");
    expect(wave4.hotkeys.pinClipboard).toBe("Alt+CommandOrControl+P");
    const wave4Invalid = normalizeAppPreferences({ exportScale: "4x" });
    expect(wave4Invalid.exportScale).toBe("original");

    // Wave 5: integrations & elementSnapEnabled normalization
    expect(DEFAULT_APP_PREFERENCES.elementSnapEnabled).toBe(true);
    expect(DEFAULT_APP_PREFERENCES.cliSocketEnabled).toBe(true);
    expect(DEFAULT_APP_PREFERENCES.urlSchemeEnabled).toBe(true);
    expect(DEFAULT_APP_PREFERENCES.postExportHookEnabled).toBe(false);
    expect(DEFAULT_APP_PREFERENCES.postExportHookTimeoutMs).toBe(15_000);
    const wave5 = normalizeAppPreferences({
      elementSnapEnabled: false,
      cliSocketEnabled: false,
      urlSchemeEnabled: false,
      postExportHookEnabled: true,
      postExportHookCommand: "  /usr/local/bin/upload\u0000\n ",
      postExportHookArgs: ["--file", "{path}\u0000", 123, "extra"],
      postExportHookTimeoutMs: 999_999,
    });
    expect(wave5.elementSnapEnabled).toBe(false);
    expect(wave5.cliSocketEnabled).toBe(false);
    expect(wave5.urlSchemeEnabled).toBe(false);
    expect(wave5.postExportHookEnabled).toBe(true);
    expect(wave5.postExportHookCommand).toBe("/usr/local/bin/upload");
    expect(wave5.postExportHookArgs).toEqual(["--file", "{path}", "extra"]);
    expect(wave5.postExportHookTimeoutMs).toBe(60_000);
    expect(normalizeAppPreferences({ postExportHookTimeoutMs: 10 }).postExportHookTimeoutMs).toBe(
      1_000,
    );
  });
});
