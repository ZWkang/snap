import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  formatShortcutLabel,
  getPlatformLabels,
  isMacPlatform,
  isWindowsPlatform,
  normalizeComparablePath,
} from "../../shared/platform";

describe("shared platform helpers", () => {
  it("detects macOS and Windows platforms", () => {
    assert.equal(isMacPlatform("darwin"), true);
    assert.equal(isMacPlatform("win32"), false);
    assert.equal(isWindowsPlatform("win32"), true);
    assert.equal(isWindowsPlatform("linux"), false);
  });

  it("formats Electron accelerators for macOS vs Windows/Linux", () => {
    assert.equal(formatShortcutLabel("Control+Shift+A", "darwin"), "⌃⇧A");
    assert.equal(formatShortcutLabel("Control+Shift+A", "win32"), "Ctrl+Shift+A");
    assert.equal(formatShortcutLabel("CommandOrControl+K", "darwin"), "⌘K");
    assert.equal(formatShortcutLabel("CommandOrControl+K", "win32"), "Ctrl+K");
    assert.equal(formatShortcutLabel("Shift+CommandOrControl+Z", "darwin"), "⇧⌘Z");
    assert.equal(formatShortcutLabel("Shift+CommandOrControl+Z", "win32"), "Shift+Ctrl+Z");
    assert.equal(formatShortcutLabel("CommandOrControl+Alt+C", "darwin"), "⌘⌥C");
    assert.equal(formatShortcutLabel("CommandOrControl+Alt+C", "linux"), "Ctrl+Alt+C");
    assert.equal(formatShortcutLabel("Mod+S", "darwin"), "⌘S");
    assert.equal(formatShortcutLabel("Mod+S", "win32"), "Ctrl+S");
  });

  it("returns platform-appropriate UI labels", () => {
    const mac = getPlatformLabels("darwin");
    const win = getPlatformLabels("win32");
    const linux = getPlatformLabels("linux");

    assert.equal(mac.fileManager, "Finder");
    assert.equal(win.fileManager, "文件资源管理器");
    assert.equal(linux.fileManager, "文件管理器");
    assert.ok(win.previewPasteHint.includes("Ctrl+V"));
    assert.ok(mac.previewPasteHint.includes("⌘V"));
  });

  it("normalizes path casing and separators on win32 without altering POSIX paths", () => {
    assert.equal(
      normalizeComparablePath("C:/Users/Alice/AppData/Snap", "win32"),
      "c:\\users\\alice\\appdata\\snap",
    );
    assert.equal(
      normalizeComparablePath("c:\\users\\alice\\appdata\\snap", "win32"),
      "c:\\users\\alice\\appdata\\snap",
    );
    assert.equal(
      normalizeComparablePath("/Users/Alice/Library/Snap", "darwin"),
      "/Users/Alice/Library/Snap",
    );
  });
});
