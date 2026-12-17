import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_APP_HOTKEYS } from "@snap/core";
import { DEFAULT_HOTKEYS, RECORDING_DYNAMIC_HOTKEYS } from "../../shared/ipc";
import { BORDER_OUTSET_PX, clampRectToDisplayBounds, computeScrollBorderBounds } from "./geometry";

describe("scroll-capture geometry & hotkey contract parity", () => {
  it("outsets scroll border strictly outside target rect across negative multi-display origins and fractional coords", () => {
    const standard = computeScrollBorderBounds({ x: 100, y: 200, width: 400, height: 300 });
    assert.deepEqual(standard, {
      x: 100 - BORDER_OUTSET_PX,
      y: 200 - BORDER_OUTSET_PX,
      width: 400 + BORDER_OUTSET_PX * 2,
      height: 300 + BORDER_OUTSET_PX * 2,
    });

    const negativeDisplay = computeScrollBorderBounds({
      x: -1440.4,
      y: -90.6,
      width: 600.2,
      height: 400.7,
    });
    assert.deepEqual(negativeDisplay, {
      x: -1443,
      y: -94,
      width: 606,
      height: 407,
    });

    const tiny = computeScrollBorderBounds({ x: 10, y: 10, width: 4, height: 6 });
    assert.equal(tiny.width, BORDER_OUTSET_PX * 2 + 16);
    assert.equal(tiny.height, BORDER_OUTSET_PX * 2 + 16);
  });

  it("clips valid display-local rects and rejects NaN, Infinity, non-positive, and completely off-screen rects", () => {
    const display = { x: -1920, y: 0, width: 1920, height: 1080 };

    const clipped = clampRectToDisplayBounds(display, {
      x: -20,
      y: 900,
      width: 400,
      height: 300,
    });
    assert.deepEqual(clipped, {
      localRect: { x: 0, y: 900, width: 380, height: 180 },
      globalRect: { x: -1920, y: 900, width: 380, height: 180 },
    });

    // Shrunk display: rect previously at (1600, 800) on 1920x1080 must return null on 1280x720 (never 1x1!)
    assert.equal(
      clampRectToDisplayBounds(
        { x: 0, y: 0, width: 1280, height: 720 },
        { x: 1600, y: 800, width: 300, height: 200 },
      ),
      null,
    );

    // Non-finite and non-positive values must be rejected cleanly
    assert.equal(
      clampRectToDisplayBounds(display, { x: Number.NaN, y: 0, width: 100, height: 100 }),
      null,
    );
    assert.equal(
      clampRectToDisplayBounds(display, {
        x: 0,
        y: 0,
        width: Number.POSITIVE_INFINITY,
        height: 50,
      }),
      null,
    );
    assert.equal(clampRectToDisplayBounds(display, { x: 10, y: 10, width: 0, height: 50 }), null);
    assert.equal(clampRectToDisplayBounds(display, { x: 10, y: 10, width: 50, height: -20 }), null);
  });

  it("keeps shared IPC hotkey defaults strictly equal to @snap/core DEFAULT_APP_HOTKEYS", () => {
    assert.deepEqual({ ...DEFAULT_HOTKEYS, ...RECORDING_DYNAMIC_HOTKEYS }, DEFAULT_APP_HOTKEYS);
  });
});
