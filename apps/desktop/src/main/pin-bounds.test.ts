import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  PIN_COLLAPSED_THUMBNAIL_SIZE,
  clampBoundsToWorkArea,
  computeAnchoredDragBounds,
  computeCollapsedThumbnailBounds,
  computeExpandedPinBounds,
  computePinProportionalSize,
  computeRotatedPinLayout,
  computeTextPinInitialSize,
  readPngDimensionsFromBytes,
  resolvePinLogicalDimensions,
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

function makeFakePngHeader(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(24);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  buf.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
  const view = new DataView(buf.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return buf;
}

describe("pin PNG sizing and exact-aspect proportional zoom", () => {
  it("reads rendered PNG IHDR dimensions and resolves logical cropped/framed size", () => {
    const png = makeFakePngHeader(1200, 1400);
    assert.deepEqual(readPngDimensionsFromBytes(png), { width: 1200, height: 1400 });
    assert.equal(readPngDimensionsFromBytes(new Uint8Array([1, 2, 3])), null);

    // Cropped/framed 2x PNG overrides stale original item dimensions (1440x900)
    const logical = resolvePinLogicalDimensions({
      fallbackWidth: 1440,
      fallbackHeight: 900,
      scaleFactor: 2,
      pngBytes: png,
    });
    assert.deepEqual(logical, { width: 600, height: 700 });
  });

  it("preserves exact source aspect ratio at 100%, 110%, and 150% zoom within 2D workArea bounds", () => {
    const trueAspect = 1440 / 810; // 16:9
    const base = computePinProportionalSize({
      baseWidth: 1440,
      baseHeight: 810,
      aspectRatio: trueAspect,
      zoom: 1,
      maxWidth: Math.round(1512 * 0.72),
      maxHeight: Math.round(944 * 0.72),
    });
    // Landscape uses full 72% width (1089) instead of being capped at 72% height (680)
    assert.equal(base.width, 1089);
    assert.equal(base.height, 613);

    for (const zoom of [1, 1.1, 1.2, 1.5]) {
      const zoomed = computePinProportionalSize({
        baseWidth: base.width,
        baseHeight: base.height,
        aspectRatio: trueAspect,
        zoom,
        maxWidth: 1512,
        maxHeight: 944,
      });
      assert.ok(zoomed.width <= 1512);
      assert.ok(zoomed.height <= 944);
      // Window ratio stays locked within 0.005 of true PNG ratio -> zero letterbox gap
      const actualRatio = zoomed.width / zoomed.height;
      assert.ok(Math.abs(actualRatio - trueAspect) < 0.005);
    }
  });

  it("swaps dimensions on 90/270 rotation and clamps cleanly to workArea", () => {
    const layout = computeRotatedPinLayout({
      currentBounds: { x: 100, y: 120, width: 400, height: 200 },
      baseWidth: 400,
      baseHeight: 200,
      baseAspectRatio: 2,
      zoom: 1,
      rotation: 90,
      workArea: PRIMARY_DISPLAY.workArea,
      maxDimension: 1600,
      minLongestEdge: 160,
      minShortEdge: 48,
    });
    assert.equal(layout.bounds.width, 200);
    assert.equal(layout.bounds.height, 400);
    assert.equal(layout.aspectRatio, 0.5);
    assert.ok(layout.bounds.y >= PRIMARY_DISPLAY.workArea.y);
  });

  it("collapses to thumbnail square and restores expanded size anchored near current position", () => {
    const collapsed = computeCollapsedThumbnailBounds(
      { x: 1460, y: 12, width: 320, height: 200 },
      PRIMARY_DISPLAY.workArea,
    );
    assert.equal(collapsed.width, PIN_COLLAPSED_THUMBNAIL_SIZE);
    assert.equal(collapsed.height, PIN_COLLAPSED_THUMBNAIL_SIZE);
    assert.equal(collapsed.y, PRIMARY_DISPLAY.workArea.y);
    assert.ok(collapsed.x + collapsed.width <= PRIMARY_DISPLAY.workArea.width);

    const expanded = computeExpandedPinBounds(
      collapsed,
      { width: 360, height: 240 },
      PRIMARY_DISPLAY.workArea,
    );
    assert.equal(expanded.width, 360);
    assert.equal(expanded.height, 240);
    assert.ok(expanded.x + expanded.width <= PRIMARY_DISPLAY.workArea.width);
    assert.ok(expanded.y >= PRIMARY_DISPLAY.workArea.y);
  });

  it("computes bounded initial dimensions for clipboard text cards", () => {
    const shortSize = computeTextPinInitialSize("hello");
    assert.ok(shortSize.width >= 224 && shortSize.width <= 460);
    assert.ok(shortSize.height >= 88 && shortSize.height <= 380);

    const longText = Array.from(
      { length: 40 },
      () =>
        "这是一段很长的中文测试文本用于验证最大宽高夹紧，确保超出窗口上限时不会溢出屏幕工作区边界",
    ).join("\n");
    const longSize = computeTextPinInitialSize(longText);
    assert.equal(longSize.width, 460);
    assert.equal(longSize.height, 380);
  });
});
