import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeFitZoomPercent,
  computeSteppedZoomPercent,
  computeViewportOverflowEdges,
} from "../renderer/src/studio/image-viewport-math";

describe("image-viewport-math", () => {
  describe("computeFitZoomPercent", () => {
    it("fits an oversized landscape screenshot inside the current viewport without clipping", () => {
      // Simulates a wide 1280x720 screenshot inside a ~920x640 canvas viewport (p-6 = 24px each side)
      const zoom = computeFitZoomPercent({
        canvasWidth: 1280,
        canvasHeight: 720,
        viewportWidth: 920,
        viewportHeight: 640,
      });
      // Available width = 920 - 48 = 872 -> 872 / 1280 = 68.125% -> floored to 68%
      assert.equal(zoom, 68);
      assert.ok(Math.round(1280 * (zoom / 100)) <= 920 - 48);
      assert.ok(Math.round(720 * (zoom / 100)) <= 640 - 48);
    });

    it("caps fit zoom at 100% so smaller captures are never upscaled blurry on initial open", () => {
      const zoom = computeFitZoomPercent({
        canvasWidth: 480,
        canvasHeight: 320,
        viewportWidth: 1000,
        viewportHeight: 700,
      });
      assert.equal(zoom, 100);
    });

    it("clamps extremely large captures to minZoom (25%)", () => {
      const zoom = computeFitZoomPercent({
        canvasWidth: 6000,
        canvasHeight: 3000,
        viewportWidth: 900,
        viewportHeight: 600,
      });
      assert.equal(zoom, 25);
    });

    it("falls back safely to 100% when viewport or canvas dimensions are invalid", () => {
      assert.equal(
        computeFitZoomPercent({
          canvasWidth: 1200,
          canvasHeight: 800,
          viewportWidth: 0,
          viewportHeight: 600,
        }),
        100,
      );
      assert.equal(
        computeFitZoomPercent({
          canvasWidth: Number.NaN,
          canvasHeight: 800,
          viewportWidth: 900,
          viewportHeight: 600,
        }),
        100,
      );
    });
  });

  describe("computeSteppedZoomPercent", () => {
    it("steps onto clean 25% presets from arbitrary auto-fit values", () => {
      assert.equal(computeSteppedZoomPercent(68, "in"), 75);
      assert.equal(computeSteppedZoomPercent(68, "out"), 50);
      // When already within 5% of a preset (e.g. 73%), skips to the next distinct preset
      assert.equal(computeSteppedZoomPercent(73, "in"), 100);
      assert.equal(computeSteppedZoomPercent(77, "out"), 50);
    });

    it("steps cleanly between standard presets and respects min/max clamps", () => {
      assert.equal(computeSteppedZoomPercent(100, "in"), 125);
      assert.equal(computeSteppedZoomPercent(100, "out"), 75);
      assert.equal(computeSteppedZoomPercent(200, "in"), 200);
      assert.equal(computeSteppedZoomPercent(25, "out"), 25);
    });
  });

  describe("computeViewportOverflowEdges", () => {
    it("reports no overflow when fitted cleanly inside viewport", () => {
      const state = computeViewportOverflowEdges({
        scrollLeft: 0,
        scrollTop: 0,
        scrollWidth: 920,
        scrollHeight: 640,
        clientWidth: 920,
        clientHeight: 640,
      });
      assert.deepEqual(state, {
        overflowX: false,
        overflowY: false,
        isOverflowing: false,
        canScrollLeft: false,
        canScrollRight: false,
        canScrollTop: false,
        canScrollBottom: false,
      });
    });

    it("tracks directional horizontal overflow as the user scrolls from left edge to middle to right edge", () => {
      const atLeft = computeViewportOverflowEdges({
        scrollLeft: 0,
        scrollTop: 0,
        scrollWidth: 1328,
        scrollHeight: 640,
        clientWidth: 920,
        clientHeight: 640,
      });
      assert.equal(atLeft.isOverflowing, true);
      assert.equal(atLeft.overflowX, true);
      assert.equal(atLeft.overflowY, false);
      assert.equal(atLeft.canScrollLeft, false);
      assert.equal(atLeft.canScrollRight, true);

      const inMiddle = computeViewportOverflowEdges({
        scrollLeft: 200,
        scrollTop: 0,
        scrollWidth: 1328,
        scrollHeight: 640,
        clientWidth: 920,
        clientHeight: 640,
      });
      assert.equal(inMiddle.canScrollLeft, true);
      assert.equal(inMiddle.canScrollRight, true);

      const atRight = computeViewportOverflowEdges({
        scrollLeft: 408,
        scrollTop: 0,
        scrollWidth: 1328,
        scrollHeight: 640,
        clientWidth: 920,
        clientHeight: 640,
      });
      assert.equal(atRight.canScrollLeft, true);
      assert.equal(atRight.canScrollRight, false);
    });

    it("detects vertical overflow independently", () => {
      const state = computeViewportOverflowEdges({
        scrollLeft: 0,
        scrollTop: 40,
        scrollWidth: 920,
        scrollHeight: 1000,
        clientWidth: 920,
        clientHeight: 640,
      });
      assert.equal(state.isOverflowing, true);
      assert.equal(state.overflowX, false);
      assert.equal(state.overflowY, true);
      assert.equal(state.canScrollTop, true);
      assert.equal(state.canScrollBottom, true);
    });
  });
});
