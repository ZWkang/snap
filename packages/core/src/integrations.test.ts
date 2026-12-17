import { describe, expect, test } from "bun:test";
import {
  buildPostExportHookEnv,
  expandPostExportHookArgs,
  isSafeControlItemId,
  parseSnapUrl,
} from "./integrations";

describe("isSafeControlItemId", () => {
  test("accepts valid item identifiers", () => {
    expect(isSafeControlItemId("a")).toBe(true);
    expect(isSafeControlItemId("cap_2026-12-18_001")).toBe(true);
    expect(isSafeControlItemId("9".repeat(128))).toBe(true);
  });

  test("rejects traversal, control chars, leading punctuation, and overlong ids", () => {
    for (const bad of [
      "",
      null,
      undefined,
      123,
      "../secret",
      "foo/bar",
      "foo\\bar",
      "-leading-dash",
      "_leading_underscore",
      "has space",
      "id\nnewline",
      "a".repeat(129),
    ]) {
      expect(isSafeControlItemId(bad)).toBe(false);
    }
  });
});

describe("parseSnapUrl", () => {
  test("parses all allowlisted snap:// actions", () => {
    expect(parseSnapUrl("snap://capture")).toEqual({
      ok: true,
      action: { kind: "capture", mode: "area" },
    });
    expect(parseSnapUrl("snap://capture?mode=fullscreen&action=ocr")).toEqual({
      ok: true,
      action: { kind: "capture", mode: "fullscreen", initialAction: "ocr" },
    });
    expect(parseSnapUrl("snap://capture?mode=repeat-last")).toEqual({
      ok: true,
      action: { kind: "capture", mode: "repeat-last" },
    });
    expect(parseSnapUrl("snap:capture?mode=scroll&action=scroll")).toEqual({
      ok: true,
      action: { kind: "capture", mode: "scroll", initialAction: "scroll" },
    });
    expect(parseSnapUrl("snap://ocr")).toEqual({
      ok: true,
      action: { kind: "ocr" },
    });
    expect(parseSnapUrl("snap://ocr?id=item_42&mode=code")).toEqual({
      ok: true,
      action: { kind: "ocr", itemId: "item_42", mode: "code" },
    });
    expect(parseSnapUrl("snap://open?id=cap-1")).toEqual({
      ok: true,
      action: { kind: "open", itemId: "cap-1" },
    });
    expect(parseSnapUrl("snap://pin?id=cap_2")).toEqual({
      ok: true,
      action: { kind: "pin", itemId: "cap_2" },
    });
    expect(parseSnapUrl("snap://settings")).toEqual({
      ok: true,
      action: { kind: "settings" },
    });
    expect(parseSnapUrl("snap://settings?tab=integrations")).toEqual({
      ok: true,
      action: { kind: "settings", tab: "integrations" },
    });
  });

  test("rejects destructive actions, bad schemes, traversal ids, and malformed URLs", () => {
    const invalidUrls = [
      "",
      "   ",
      `snap://open?id=${"a".repeat(1030)}`,
      "snap://capture\nrm -rf /",
      "https://example.com/capture",
      "file:///etc/passwd",
      "snap://user:pass@capture",
      "snap://capture:8080",
      "snap://open/item_1",
      "snap://delete?id=item_1",
      "snap://exec?cmd=whoami",
      "snap://capture?mode=invalid",
      "snap://capture?mode=area&action=delete",
      "snap://ocr?id=../etc/passwd",
      "snap://ocr?id=",
      "snap://ocr?mode=shell",
      "snap://open",
      "snap://open?id=../escape",
      "snap://pin",
      "snap://settings?tab=secret",
    ];
    for (const url of invalidUrls) {
      expect(parseSnapUrl(url).ok).toBe(false);
    }
  });

  test("enforces strict per-action query param allowlist, rejects duplicates, and rejects empty values", () => {
    const strictRejectUrls = [
      // Unknown or wrong-action query parameters
      "snap://capture?mode=area&extra=1",
      "snap://capture?id=cap_1",
      "snap://capture?Mode=area",
      "snap://ocr?action=ocr",
      "snap://ocr?tab=general",
      "snap://open?id=cap_1&mode=code",
      "snap://pin?id=cap_1&extra=true",
      "snap://settings?tab=general&id=cap_1",
      // Duplicate query parameter keys
      "snap://capture?mode=area&mode=fullscreen",
      "snap://capture?action=ocr&action=scroll",
      "snap://ocr?id=cap_1&id=cap_2",
      "snap://ocr?mode=smart&mode=code",
      "snap://open?id=cap_1&id=cap_2",
      "snap://pin?id=cap_1&id=cap_2",
      "snap://settings?tab=general&tab=integrations",
      // Empty / whitespace-only parameter values
      "snap://capture?mode=",
      "snap://capture?mode=%20",
      "snap://capture?action=",
      "snap://capture?action=%20",
      "snap://capture?mode=area&action=",
      "snap://ocr?mode=",
      "snap://ocr?mode=%20",
      "snap://open?id=",
      "snap://pin?id=",
      "snap://settings?tab=",
      "snap://settings?tab=%20",
    ];
    for (const url of strictRejectUrls) {
      expect(parseSnapUrl(url).ok, `expected rejection for ${url}`).toBe(false);
    }
  });
});

describe("post-export hook helpers", () => {
  test("expands placeholders in a single pass without double-expanding substituted values", () => {
    const expanded = expandPostExportHookArgs(
      ["--file", "{path}", "--meta={id}:{kind}:{format}:{app}", "literal"],
      {
        filePath: "/tmp/shot-{id}-{app}; rm -rf /.png",
        itemId: "item_1",
        mediaKind: "image",
        format: "png",
        appName: "Ghostty",
      },
    );
    expect(expanded).toEqual([
      "--file",
      "/tmp/shot-{id}-{app}; rm -rf /.png",
      "--meta=item_1:image:png:Ghostty",
      "literal",
    ]);
  });

  test("defaults optional appName to empty string in args and env", () => {
    const ctx = {
      filePath: "/tmp/out.jpg",
      itemId: "cap_9",
      mediaKind: "image" as const,
      format: "jpeg",
    };
    expect(expandPostExportHookArgs(["{app}"], ctx)).toEqual([""]);
    expect(buildPostExportHookEnv(ctx)).toEqual({
      SNAP_EXPORT_PATH: "/tmp/out.jpg",
      SNAP_EXPORT_ITEM_ID: "cap_9",
      SNAP_EXPORT_KIND: "image",
      SNAP_EXPORT_FORMAT: "jpeg",
      SNAP_EXPORT_APP: "",
    });
  });
});
