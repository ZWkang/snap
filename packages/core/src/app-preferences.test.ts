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
      saveDirectory: "/Users/zhou/Snaps",
      enabledPrivacyCategories: [],
    });
    expect(withCustomDir.saveDirectory).toBe("/Users/zhou/Snaps");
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
});
