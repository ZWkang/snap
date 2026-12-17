import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  TEXT_EDITOR_CARET_BUFFER_PX,
  TEXT_MIN_HIT_HEIGHT_PX,
  TEXT_MIN_HIT_WIDTH_PX,
  TEXT_PILL_PAD_X,
  TEXT_PILL_PAD_Y,
  TEXT_PILL_RADIUS,
  TEXT_UNFRAMED_PAD,
  computeInlineTextEditorGeometry,
  computeTextHitBounds,
  computeTextVisualBounds,
  estimateTextLineWidthFallback,
  getContrastingBackgroundForInk,
  getContrastingInkForBackground,
  getTextSurfaceSpec,
  getTextTypographySpec,
  resolveTextBackground,
} from "../renderer/src/studio/text-annotation-layout";

describe("text-annotation-layout", () => {
  describe("getTextTypographySpec & getTextSurfaceSpec", () => {
    it("produces identical typography specs for canvas and inline DOM editor", () => {
      const sans = getTextTypographySpec("sans", 14);
      assert.equal(sans.fontWeight, 600);
      assert.equal(sans.fontSize, 14);
      assert.equal(sans.lineHeight, 19);
      assert.ok(sans.canvasFont.startsWith("600 14px "));
      assert.ok(sans.canvasFont.includes(sans.fontFamily));

      const mono = getTextTypographySpec("mono", 14);
      assert.equal(mono.fontWeight, 500);
      assert.ok(mono.canvasFont.startsWith("500 14px "));

      assert.equal(getTextTypographySpec("sans", 6).fontSize, 10);
    });

    it("matches pill and unframed surface colors cleanly across inks", () => {
      const darkPill = getTextSurfaceSpec("crimson", true);
      assert.equal(darkPill.backgroundColor, "#0a0a0a");
      assert.equal(darkPill.borderColor, "rgba(255, 255, 255, 0.16)");

      const lightPill = getTextSurfaceSpec("obsidian", true);
      assert.equal(lightPill.backgroundColor, "#fafafa");
      assert.equal(lightPill.textColor, "#171717");
      assert.equal(lightPill.borderColor, "rgba(23, 23, 23, 0.16)");

      const unframed = getTextSurfaceSpec("crimson", false);
      assert.equal(unframed.backgroundColor, "transparent");
      assert.equal(unframed.borderColor, "transparent");
    });

    it("supports editable transparent, dark, light, and theme text backgrounds with contrast safety", () => {
      assert.equal(resolveTextBackground("crimson", true), "obsidian");
      assert.equal(resolveTextBackground("obsidian", true), "chalk");
      assert.equal(resolveTextBackground("crimson", false), "none");
      assert.equal(resolveTextBackground("crimson", true, "none"), "none");
      assert.equal(resolveTextBackground("crimson", true, "cobalt"), "cobalt");

      const chalkBg = getTextSurfaceSpec("crimson", true, "chalk");
      assert.equal(chalkBg.backgroundColor, "#fafafa");
      assert.equal(chalkBg.textColor, "#e5484d");
      assert.equal(chalkBg.borderColor, "rgba(23, 23, 23, 0.16)");

      const cobaltBg = getTextSurfaceSpec("chalk", true, "cobalt");
      assert.equal(cobaltBg.backgroundColor, "#2563eb");
      assert.equal(cobaltBg.textColor, "#fafafa");
      assert.equal(cobaltBg.borderColor, "rgba(255, 255, 255, 0.18)");

      const transparentExplicit = getTextSurfaceSpec("emerald", true, "none");
      assert.equal(transparentExplicit.backgroundColor, "transparent");
      assert.equal(transparentExplicit.borderColor, "transparent");
      assert.equal(transparentExplicit.textColor, "#10b981");

      // Same-color ink & background always auto-contrast instead of rendering invisible text
      assert.equal(getTextSurfaceSpec("crimson", true, "crimson").textColor, "#ffffff");
      assert.equal(getTextSurfaceSpec("amber", true, "amber").textColor, "#171717");
      assert.equal(getTextSurfaceSpec("obsidian", true, "obsidian").textColor, "#ffffff");
      assert.equal(getTextSurfaceSpec("chalk", true, "chalk").textColor, "#171717");

      assert.equal(getContrastingInkForBackground("chalk"), "obsidian");
      assert.equal(getContrastingInkForBackground("amber"), "obsidian");
      assert.equal(getContrastingInkForBackground("obsidian"), "chalk");
      assert.equal(getContrastingInkForBackground("crimson"), "chalk");
      assert.equal(getContrastingBackgroundForInk("obsidian"), "chalk");
      assert.equal(getContrastingBackgroundForInk("crimson"), "obsidian");
    });
  });

  describe("computeTextVisualBounds vs computeTextHitBounds", () => {
    it("keeps finished visual bounds tight to real text width without artificial inflation", () => {
      // Short 4-char text measuring 24px -> real pill is 24 + 16 = 40px wide, 19 + 8 = 27px tall
      const bounds = computeTextVisualBounds({
        position: { x: 100, y: 80 },
        lines: ["test"],
        fontFamily: "sans",
        fontSize: 14,
        withPill: true,
        measureLine: () => 24,
      });
      assert.deepEqual(bounds, {
        x: 100 - TEXT_PILL_PAD_X,
        y: 80 - TEXT_PILL_PAD_Y,
        width: 40,
        height: 27,
      });
    });

    it("separates tight single-character visual bounds from a comfortable minimum click target", () => {
      const visual = computeTextVisualBounds({
        position: { x: 100, y: 80 },
        lines: ["1"],
        fontFamily: "sans",
        fontSize: 14,
        withPill: true,
        measureLine: () => 8,
      });
      // Visual pill is 8 + 16 = 24px wide (hugs content tightly)
      assert.equal(visual.width, 24);
      assert.equal(visual.height, 27);

      const hit = computeTextHitBounds(visual, 4);
      // Click/double-click target expands symmetrically around center to at least 36px wide
      assert.ok(hit.width >= TEXT_MIN_HIT_WIDTH_PX);
      assert.ok(hit.height >= TEXT_MIN_HIT_HEIGHT_PX);
      assert.equal(hit.width, 36);
      assert.equal(hit.height, 35);
      assert.equal(hit.x + hit.width / 2, visual.x + visual.width / 2);
      assert.equal(hit.y + hit.height / 2, visual.y + visual.height / 2);
    });

    it("uses unframed padding when withPill is false", () => {
      const visual = computeTextVisualBounds({
        position: { x: 50, y: 60 },
        lines: ["测试"],
        fontFamily: "sans",
        fontSize: 14,
        withPill: false,
        measureLine: (line) => estimateTextLineWidthFallback(line, 14),
      });
      assert.equal(visual.x, 50 - TEXT_UNFRAMED_PAD);
      assert.equal(visual.y, 60 - TEXT_UNFRAMED_PAD);
      assert.equal(visual.width, 28 + TEXT_UNFRAMED_PAD * 2);
      assert.equal(visual.height, 19 + TEXT_UNFRAMED_PAD * 2);
    });
  });

  describe("computeInlineTextEditorGeometry", () => {
    it("aligns edit overlay geometry 1:1 with rendered pill bounds at 100% zoom", () => {
      const position = { x: 100, y: 80 };
      const visual = computeTextVisualBounds({
        position,
        lines: ["test"],
        fontFamily: "sans",
        fontSize: 14,
        withPill: true,
        measureLine: () => 24,
      });
      const editor = computeInlineTextEditorGeometry({
        position,
        cropOrigin: { x: 0, y: 0 },
        imageOffset: { x: 0, y: 0 },
        scale: 1,
        displayWidth: 800,
        fontFamily: "sans",
        fontSize: 14,
        withPill: true,
      });

      assert.equal(editor.left, visual.x);
      assert.equal(editor.top, visual.y);
      assert.equal(editor.height, visual.height);
      assert.equal(editor.padX, TEXT_PILL_PAD_X);
      assert.equal(editor.padRight, TEXT_PILL_PAD_X + TEXT_EDITOR_CARET_BUFFER_PX);
      assert.equal(editor.padY, TEXT_PILL_PAD_Y);
      assert.equal(editor.borderRadius, TEXT_PILL_RADIUS);
      assert.equal(editor.fontSize, 14);
      assert.equal(editor.lineHeight, 19);
      // Total edit pill width for 24px text = 24 + padX + padRight = 42px vs 40px committed
      assert.equal(24 + editor.padX + editor.padRight, visual.width + TEXT_EDITOR_CARET_BUFFER_PX);
    });

    it("scales position, padding, font size, line height, and radius proportionally at 75% and 150% zoom", () => {
      const at75 = computeInlineTextEditorGeometry({
        position: { x: 120, y: 90 },
        cropOrigin: { x: 20, y: 10 },
        imageOffset: { x: 32, y: 24 },
        scale: 0.75,
        displayWidth: 900,
        fontFamily: "sans",
        fontSize: 14,
        withPill: true,
      });
      assert.equal(at75.left, (120 - 8 - 20 + 32) * 0.75);
      assert.equal(at75.top, (90 - 4 - 10 + 24) * 0.75);
      assert.equal(at75.fontSize, 10.5);
      assert.equal(at75.lineHeight, 14.25);
      assert.equal(at75.height, 27 * 0.75);
      assert.equal(at75.padX, 6);
      assert.equal(at75.padY, 3);
      assert.equal(at75.borderRadius, 4.5);

      const at150 = computeInlineTextEditorGeometry({
        position: { x: 10, y: 8 },
        cropOrigin: { x: 0, y: 0 },
        imageOffset: { x: 0, y: 0 },
        scale: 1.5,
        displayWidth: 1200,
        fontFamily: "sans",
        fontSize: 14,
        withPill: true,
      });
      // Near top-left origin: does not artificially shift right/down by Math.max(4, ...)
      assert.equal(at150.left, (10 - 8) * 1.5);
      assert.equal(at150.top, (8 - 4) * 1.5);
      assert.equal(at150.fontSize, 21);
      assert.equal(at150.height, 27 * 1.5);
    });
  });
});
