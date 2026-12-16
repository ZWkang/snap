import { describe, expect, test } from "bun:test";
import {
  INITIAL_CAPTURE_SESSION,
  WORKSPACE_NAME,
  normalizeRect,
  nudgeRect,
  placeDimensionPill,
  placeFloatingHud,
  placeLoupe,
  resizeRectByHandle,
  toPhysicalRect,
  transitionCaptureSession,
} from "./index";

describe("@snap/core", () => {
  test("exports workspace name", () => {
    expect(WORKSPACE_NAME).toBe("snap");
  });

  test("normalizes drag rectangle from any direction", () => {
    expect(normalizeRect({ x: 300, y: 240 }, { x: 100, y: 80 })).toEqual({
      x: 100,
      y: 80,
      width: 200,
      height: 160,
    });
  });

  test("nudges and resizes rectangles strictly within viewport bounds", () => {
    const bounds = { x: 0, y: 0, width: 1440, height: 900 };
    const rect = { x: 1380, y: 850, width: 50, height: 40 };

    expect(nudgeRect(rect, 30, 30, bounds)).toEqual({
      x: 1390,
      y: 860,
      width: 50,
      height: 40,
    });

    const resized = resizeRectByHandle(
      { x: 100, y: 100, width: 120, height: 80 },
      "nw",
      -30,
      20,
      bounds,
    );
    expect(resized).toEqual({ x: 70, y: 120, width: 150, height: 60 });

    // Edge-pinned tiny rect stays strictly inside bounds while honoring minSize
    const edgeResized = resizeRectByHandle(
      { x: 96, y: 0, width: 4, height: 50 },
      "e",
      10,
      0,
      { x: 0, y: 0, width: 100, height: 100 },
      8,
    );
    expect(edgeResized).toEqual({ x: 92, y: 0, width: 8, height: 50 });
  });

  test("maps logical rect to Retina physical pixels safely", () => {
    const physical = toPhysicalRect({ x: 100, y: 50, width: 400, height: 300 }, 2, {
      width: 2880,
      height: 1800,
    });
    expect(physical).toEqual({ x: 200, y: 100, width: 800, height: 600 });

    const infScale = toPhysicalRect({ x: 10, y: 20, width: 100, height: 100 }, Infinity, {
      width: 1920,
      height: 1080,
    });
    expect(infScale).toEqual({ x: 10, y: 20, width: 100, height: 100 });

    const zeroMax = toPhysicalRect({ x: 0, y: 0, width: 100, height: 100 }, 1, {
      width: 0,
      height: 0,
    });
    expect(zeroMax).toEqual({ x: 0, y: 0, width: 0, height: 0 });
  });

  test("flips Floating Capture Dock when colliding with screen bottom or full height", () => {
    const viewport = { width: 1280, height: 800 };
    const hud = { width: 320, height: 40 };

    const bottomFit = placeFloatingHud({ x: 200, y: 120, width: 400, height: 300 }, viewport, hud);
    expect(bottomFit.placement).toBe("bottom");
    expect(bottomFit.y).toBe(428);

    const flippedTop = placeFloatingHud({ x: 200, y: 450, width: 400, height: 330 }, viewport, hud);
    expect(flippedTop.placement).toBe("top");
    expect(flippedTop.y).toBe(402);

    const fullHeight = placeFloatingHud({ x: 0, y: 0, width: 1280, height: 800 }, viewport, hud);
    expect(fullHeight.placement).toBe("inside-bottom");
    expect(fullHeight.y).toBe(748);
  });

  test("flips dimension pill inside selection near top edge and avoids loupe clipping", () => {
    const viewport = { width: 1280, height: 800 };
    const pill = placeDimensionPill({ x: 40, y: 8, width: 300, height: 200 }, viewport, {
      width: 110,
      height: 24,
    });
    expect(pill.y).toBe(16);

    const loupe = placeLoupe({ x: 1240, y: 760 }, viewport, { width: 132, height: 136 });
    expect(loupe.x + 132).toBeLessThanOrEqual(1268);
    expect(loupe.y + 136).toBeLessThanOrEqual(788);
  });

  test("transitions capture session through full lifecycle cleanly", () => {
    const s1 = transitionCaptureSession(INITIAL_CAPTURE_SESSION, {
      type: "START",
      sessionId: "sess-1",
      mode: "area",
    });
    expect(s1.phase).toBe("preparing");

    const s2 = transitionCaptureSession(s1, { type: "FRAMES_READY", displayId: 1 });
    expect(s2.phase).toBe("selecting");

    const s3 = transitionCaptureSession(s2, {
      type: "UPDATE_SELECTION",
      displayId: 1,
      selection: { x: 20, y: 30, width: 300, height: 200 },
    });
    expect(s3.selection?.width).toBe(300);

    const s4 = transitionCaptureSession(s3, { type: "BEGIN_EXPORT" });
    expect(s4.phase).toBe("exporting");
    expect(s4.lastSelection?.width).toBe(300);

    const s5 = transitionCaptureSession(s4, { type: "COMPLETE" });
    expect(s5.phase).toBe("idle");
    expect(s5.lastSelection?.width).toBe(300);
  });
});
