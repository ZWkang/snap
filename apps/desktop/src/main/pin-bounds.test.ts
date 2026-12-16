import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  clampBoundsToWorkArea,
  computeAnchoredDragBounds,
  selectPinForClickThroughToggle,
  type PinDisplayArea,
} from "./pin-bounds";

const PRIMARY_DISPLAY: PinDisplayArea = {
  bounds: { x: 0, y: 0, width: 1512, height: 982 },
  workArea: { x: 0, y: 38, width: 1512, height: 944 },
};

const EXTERNAL_RIGHT_DISPLAY: PinDisplayArea = {
  bounds: { x: 1512, y: 0, width: 2560, height: 1440 },
  workArea: { x: 1512, y: 25, width: 2560, height: 1415 },
};

describe("clampBoundsToWorkArea", () => {
  it("prevents pin from sliding under macOS menu bar or off outer edges", () => {
    const clamped = clampBoundsToWorkArea(
      { x: -120, y: 4, width: 320, height: 200 },
      PRIMARY_DISPLAY.workArea,
    );
    assert.deepEqual(clamped, { x: 0, y: 38, width: 320, height: 200 });

    const bottomRight = clampBoundsToWorkArea(
      { x: 1400, y: 900, width: 320, height: 200 },
      PRIMARY_DISPLAY.workArea,
    );
    assert.deepEqual(bottomRight, { x: 1192, y: 782, width: 320, height: 200 });
  });
});

describe("computeAnchoredDragBounds", () => {
  it("computes exact origin + cursor delta without cumulative drift on single display", () => {
    const anchor = { windowX: 200, windowY: 160, cursorX: 310, cursorY: 220 };
    const moved = computeAnchoredDragBounds({
      anchor,
      cursor: { x: 460, y: 12 },
      size: { width: 400, height: 240 },
      displays: [PRIMARY_DISPLAY],
    });
    // rawY = 160 + (12 - 220) = -48 -> clamped to menu bar y = 38
    assert.deepEqual(moved, { x: 350, y: 38, width: 400, height: 240 });
  });

  it("allows dragging smoothly across multi-display seam while guarding menu bar and outer edges", () => {
    const anchor = { windowX: 1200, windowY: 200, cursorX: 1350, cursorY: 280 };
    const crossing = computeAnchoredDragBounds({
      anchor,
      cursor: { x: 1500, y: 280 },
      size: { width: 400, height: 240 },
      displays: [PRIMARY_DISPLAY, EXTERNAL_RIGHT_DISPLAY],
    });
    // Right neighbor exists so x = 1350 (straddling x=1512 seam) is allowed instead of blocked at 1112
    assert.deepEqual(crossing, { x: 1350, y: 200, width: 400, height: 240 });

    // Outer right edge of external display is still strictly guarded
    const farRight = computeAnchoredDragBounds({
      anchor,
      cursor: { x: 4050, y: 5 },
      size: { width: 400, height: 240 },
      displays: [PRIMARY_DISPLAY, EXTERNAL_RIGHT_DISPLAY],
    });
    assert.deepEqual(farRight, { x: 3672, y: 25, width: 400, height: 240 });
  });
});

describe("selectPinForClickThroughToggle", () => {
  it("prioritizes locked pin directly under cursor even when another pin is MRU", () => {
    const selected = selectPinForClickThroughToggle(
      [
        {
          pinId: "pin-locked-old",
          visible: true,
          clickThrough: true,
          bounds: { x: 100, y: 100, width: 300, height: 200 },
        },
        {
          pinId: "pin-mru-normal",
          visible: true,
          clickThrough: false,
          bounds: { x: 600, y: 100, width: 300, height: 200 },
        },
      ],
      { x: 180, y: 150 },
    );
    assert.equal(selected, "pin-locked-old");
  });

  it("falls back to unlocking an off-cursor locked pin before locking an active normal pin", () => {
    const selected = selectPinForClickThroughToggle(
      [
        {
          pinId: "pin-locked",
          visible: true,
          clickThrough: true,
          bounds: { x: 100, y: 100, width: 300, height: 200 },
        },
        {
          pinId: "pin-normal",
          visible: true,
          clickThrough: false,
          bounds: { x: 600, y: 100, width: 300, height: 200 },
        },
      ],
      { x: 1200, y: 800 },
    );
    assert.equal(selected, "pin-locked");
  });
});
