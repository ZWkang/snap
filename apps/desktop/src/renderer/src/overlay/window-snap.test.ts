/// <reference types="bun" />

import { describe, expect, test } from "bun:test";
import type { Rect } from "@snap/core";
import type {
  ElementSnapCandidate,
  LastStillSelection,
  WindowSnapTarget,
} from "../../../shared/ipc";
import {
  DEFAULT_EDGE_SNAP_THRESHOLD_PX,
  INITIAL_WHEEL_DEPTH_STATE,
  WHEEL_IDLE_RESET_MS,
  WHEEL_STEP_COOLDOWN_MS,
  consumeWheelDepthDelta,
  findWindowsAtPoint,
  formatAxRoleLabel,
  formatElementSnapLabel,
  formatWindowSnapBadgeHint,
  getSnapStackKey,
  getWindowStackKey,
  isPointInRect,
  mergeElementsIntoSnapStack,
  normalizeWindowDepth,
  resolveLastStillSelectionRect,
  resolveNextStackDepth,
  resolveWindowAtPointWithDepth,
  shouldInstantCommitWindowClick,
  snapSelectionEdgesToWindows,
  stepWindowDepth,
} from "./window-snap";

const VIEWPORT: Rect = { x: 0, y: 0, width: 1440, height: 900 };

function makeWindow(
  windowId: number,
  bounds: Rect,
  appName = `App-${windowId}`,
  title = `Window-${windowId}`,
): WindowSnapTarget {
  return {
    windowId,
    appName,
    title,
    bounds,
  };
}

function makeLastStill(displayId: number, rect: Rect, scaleFactor = 2): LastStillSelection {
  return {
    displayId,
    rect,
    scaleFactor,
  };
}

function makeElement(role: string, bounds: Rect, title = ""): ElementSnapCandidate {
  return { role, title, bounds };
}

describe("window-snap", () => {
  describe("findWindowsAtPoint", () => {
    test("returns overlapping windows in input z-order with clamped bounds", () => {
      const windows: readonly WindowSnapTarget[] = [
        makeWindow(10, { x: 100, y: 100, width: 400, height: 300 }, "Cursor"),
        makeWindow(20, { x: -40, y: 50, width: 640, height: 500 }, "Chrome"),
        makeWindow(30, { x: 600, y: 600, width: 300, height: 200 }, "Terminal"),
        makeWindow(40, { x: 0, y: 0, width: 1600, height: 1000 }, "Finder"),
      ];

      const stack = findWindowsAtPoint(windows, { x: 250, y: 200 }, VIEWPORT);
      expect(stack.map((w) => w.windowId)).toEqual([10, 20, 40]);
      expect(stack[1]?.bounds).toEqual({ x: 0, y: 50, width: 600, height: 500 });
      expect(stack[2]?.bounds).toEqual({ x: 0, y: 0, width: 1440, height: 900 });
    });

    test("matches inclusive edges and returns empty array when point misses all windows", () => {
      const windows = [makeWindow(1, { x: 100, y: 200, width: 300, height: 150 })];

      expect(findWindowsAtPoint(windows, { x: 100, y: 200 }, VIEWPORT)).toHaveLength(1);
      expect(findWindowsAtPoint(windows, { x: 400, y: 350 }, VIEWPORT)).toHaveLength(1);
      expect(findWindowsAtPoint(windows, { x: 99, y: 200 }, VIEWPORT)).toEqual([]);
      expect(findWindowsAtPoint(windows, { x: 401, y: 350 }, VIEWPORT)).toEqual([]);
    });

    test("filters out windows whose clamped dimensions are smaller than 8px and deduplicates windowId", () => {
      const windows: readonly WindowSnapTarget[] = [
        makeWindow(1, { x: 50, y: 50, width: 7, height: 100 }),
        makeWindow(2, { x: 1435, y: 50, width: 100, height: 100 }), // clamped width = 5 < 8
        makeWindow(3, { x: 20, y: 20, width: 200, height: 200 }, "First"),
        makeWindow(3, { x: 20, y: 20, width: 220, height: 220 }, "Duplicate"),
        makeWindow(4, { x: 10, y: 10, width: 300, height: 300 }, "Back"),
      ];

      const stack = findWindowsAtPoint(windows, { x: 52, y: 80 }, VIEWPORT);
      expect(stack.map((w) => w.windowId)).toEqual([3, 4]);
      expect(stack[0]?.appName).toBe("First");
    });

    test("handles invalid coordinates and degenerate viewports safely", () => {
      const windows = [makeWindow(1, { x: 0, y: 0, width: 300, height: 300 })];

      expect(findWindowsAtPoint(windows, { x: Number.NaN, y: 50 }, VIEWPORT)).toEqual([]);
      expect(
        findWindowsAtPoint(windows, { x: 50, y: 50 }, { x: 0, y: 0, width: 0, height: 900 }),
      ).toEqual([]);
      expect(findWindowsAtPoint([], { x: 50, y: 50 }, VIEWPORT)).toEqual([]);
    });

    test("respects custom minWindowDim (e.g. 16px for motion mode) and sanitizes NaN", () => {
      const windows: readonly WindowSnapTarget[] = [
        makeWindow(1, { x: -288, y: 100, width: 300, height: 300 }, "Edge"), // clamped width = 12
        makeWindow(2, { x: 0, y: 100, width: 200, height: 300 }, "Main"),
      ];

      expect(
        findWindowsAtPoint(windows, { x: 6, y: 200 }, VIEWPORT).map((w) => w.windowId),
      ).toEqual([1, 2]);
      expect(
        findWindowsAtPoint(windows, { x: 6, y: 200 }, VIEWPORT, { minWindowDim: 16 }).map(
          (w) => w.windowId,
        ),
      ).toEqual([2]);
      expect(
        resolveWindowAtPointWithDepth(windows, { x: 6, y: 200 }, VIEWPORT, 0, {
          minWindowDim: 16,
        }),
      ).toMatchObject({
        index: 0,
        total: 1,
        target: { windowId: 2 },
      });
      expect(
        findWindowsAtPoint(windows, { x: 6, y: 200 }, VIEWPORT, { minWindowDim: Number.NaN }).map(
          (w) => w.windowId,
        ),
      ).toEqual([1, 2]);
    });

    test("deduplicates valid windowIds consistently with snapSelectionEdgesToWindows", () => {
      const windows: readonly WindowSnapTarget[] = [
        makeWindow(7, { x: 10, y: 10, width: 80, height: 80 }, "First"),
        makeWindow(7, { x: 200, y: 200, width: 100, height: 100 }, "Duplicate"),
      ];

      expect(findWindowsAtPoint(windows, { x: 250, y: 250 }, VIEWPORT)).toEqual([]);
      const snapped = snapSelectionEdgesToWindows(
        { x: 202, y: 250, width: 80, height: 80 },
        windows,
        VIEWPORT,
        6,
      );
      expect(snapped.verticalGuides).toEqual([]);
      expect(snapped.horizontalGuides).toEqual([]);
    });
  });

  describe("resolveWindowAtPointWithDepth & depth navigation", () => {
    const stackedWindows: readonly WindowSnapTarget[] = [
      makeWindow(101, { x: 100, y: 100, width: 400, height: 300 }),
      makeWindow(102, { x: 80, y: 80, width: 500, height: 400 }),
      makeWindow(103, { x: 0, y: 0, width: 1000, height: 700 }),
    ];

    test("clamps out-of-range depth indices safely by default", () => {
      const pt = { x: 200, y: 200 };

      expect(resolveWindowAtPointWithDepth(stackedWindows, pt, VIEWPORT, -5)).toMatchObject({
        index: 0,
        total: 3,
        target: { windowId: 101 },
      });
      expect(resolveWindowAtPointWithDepth(stackedWindows, pt, VIEWPORT, 1)).toMatchObject({
        index: 1,
        total: 3,
        target: { windowId: 102 },
      });
      expect(resolveWindowAtPointWithDepth(stackedWindows, pt, VIEWPORT, 99)).toMatchObject({
        index: 2,
        total: 3,
        target: { windowId: 103 },
      });
      expect(resolveWindowAtPointWithDepth(stackedWindows, pt, VIEWPORT, Number.NaN)).toMatchObject(
        {
          index: 0,
          total: 3,
          target: { windowId: 101 },
        },
      );
    });

    test("supports cyclic wrap-around navigation when wrap option is enabled", () => {
      const pt = { x: 200, y: 200 };

      expect(
        resolveWindowAtPointWithDepth(stackedWindows, pt, VIEWPORT, 3, { wrap: true }),
      ).toMatchObject({
        index: 0,
        total: 3,
        target: { windowId: 101 },
      });
      expect(
        resolveWindowAtPointWithDepth(stackedWindows, pt, VIEWPORT, -1, { wrap: true }),
      ).toMatchObject({
        index: 2,
        total: 3,
        target: { windowId: 103 },
      });
      expect(normalizeWindowDepth(-4, 3, true)).toBe(2);
      expect(stepWindowDepth(2, 1, 3, true)).toBe(0);
      expect(stepWindowDepth(0, -1, 3, true)).toBe(2);
      expect(stepWindowDepth(0, 1, 1, true)).toBe(0);
    });

    test("returns empty resolution when no window covers the point", () => {
      expect(
        resolveWindowAtPointWithDepth(stackedWindows, { x: 1300, y: 850 }, VIEWPORT, 2),
      ).toEqual({
        target: null,
        index: 0,
        total: 0,
      });
    });

    test("preserves depth within the same window stack and resets to 0 when stack changes or empties", () => {
      const stackA = findWindowsAtPoint(stackedWindows, { x: 200, y: 200 }, VIEWPORT);
      const stackB = findWindowsAtPoint(stackedWindows, { x: 220, y: 240 }, VIEWPORT);
      const stackC = findWindowsAtPoint(stackedWindows, { x: 90, y: 90 }, VIEWPORT); // [102, 103]
      const stackEmpty = findWindowsAtPoint(stackedWindows, { x: 1350, y: 850 }, VIEWPORT);

      const keyA = getWindowStackKey(stackA);
      const keyB = getWindowStackKey(stackB);
      const keyC = getWindowStackKey(stackC);
      const keyEmpty = getWindowStackKey(stackEmpty);

      expect(keyA).toBe("101,102,103");
      expect(keyB).toBe("101,102,103");
      expect(keyC).toBe("102,103");
      expect(keyEmpty).toBe("");

      // Staying inside the same stack preserves depth=2
      expect(resolveNextStackDepth(keyA, keyB, 2, stackB.length)).toBe(2);
      // Moving into a different window stack resets to 0
      expect(resolveNextStackDepth(keyA, keyC, 2, stackC.length)).toBe(0);
      // Leaving all windows resets to 0
      expect(resolveNextStackDepth(keyA, keyEmpty, 2, stackEmpty.length)).toBe(0);
    });
  });

  describe("consumeWheelDepthDelta", () => {
    test("accumulates trackpad micro-deltas until threshold and throttles inertia bursts", () => {
      let state = INITIAL_WHEEL_DEPTH_STATE;

      let res = consumeWheelDepthDelta(state, 12, 0, 1000);
      expect(res.step).toBe(0);
      state = res.nextState;

      res = consumeWheelDepthDelta(state, 14, 0, 1016);
      expect(res.step).toBe(0);
      state = res.nextState;

      // Crosses 36px threshold (12 + 14 + 12 = 38)
      res = consumeWheelDepthDelta(state, 12, 0, 1032);
      expect(res.step).toBe(1);
      state = res.nextState;

      // Inertia burst within cooldown window does not trigger a second jump
      res = consumeWheelDepthDelta(state, 50, 0, 1032 + WHEEL_STEP_COOLDOWN_MS - 10);
      expect(res.step).toBe(0);
      state = res.nextState;

      // After cooldown expires, deliberate scroll steps cleanly
      res = consumeWheelDepthDelta(state, -48, 0, 1032 + WHEEL_STEP_COOLDOWN_MS + 5);
      expect(res.step).toBe(-1);
    });

    test("supports line/page deltaMode, resets on direction flip, and resets after idle gap", () => {
      // Line-mode mouse wheel notch (3 lines * 16 = 48 >= 36)
      const lineStep = consumeWheelDepthDelta(INITIAL_WHEEL_DEPTH_STATE, 3, 1, 500);
      expect(lineStep.step).toBe(1);

      // Page-mode wheel
      const pageStep = consumeWheelDepthDelta(INITIAL_WHEEL_DEPTH_STATE, -1, 2, 500);
      expect(pageStep.step).toBe(-1);

      // Partial positive delta then idle gap -> old partial discarded
      const partial = consumeWheelDepthDelta(INITIAL_WHEEL_DEPTH_STATE, 24, 0, 1000);
      expect(partial.step).toBe(0);
      const afterIdle = consumeWheelDepthDelta(
        partial.nextState,
        20,
        0,
        1000 + WHEEL_IDLE_RESET_MS + 20,
      );
      expect(afterIdle.step).toBe(0);

      // Direction flip resets opposite-sign accumulator
      const flipped = consumeWheelDepthDelta(partial.nextState, -20, 0, 1040);
      expect(flipped.step).toBe(0);
      expect(flipped.nextState.accumulatedDelta).toBe(-20);
    });

    test("steps cleanly on single line-mode notch and recovers from non-monotonic timestamps", () => {
      const line1 = consumeWheelDepthDelta(INITIAL_WHEEL_DEPTH_STATE, 1, 1, 1000);
      expect(line1.step).toBe(1);

      const lineNeg1 = consumeWheelDepthDelta(INITIAL_WHEEL_DEPTH_STATE, -1, 1, 1000);
      expect(lineNeg1.step).toBe(-1);

      const step1 = consumeWheelDepthDelta(INITIAL_WHEEL_DEPTH_STATE, 40, 0, 500);
      expect(step1.step).toBe(1);

      // Clock regression resets cooldown instead of wedging
      const regressed = consumeWheelDepthDelta(step1.nextState, 40, 0, 100);
      expect(regressed.step).toBe(1);
      expect(regressed.nextState.lastStepAtMs).toBe(100);
    });
  });

  describe("snapSelectionEdgesToWindows", () => {
    test("snaps edges within threshold (<= 6px) and emits aligned guide coordinates", () => {
      const windows = [makeWindow(1, { x: 100, y: 120, width: 400, height: 300 })]; // x: 100..500, y: 120..420
      const rect: Rect = { x: 106, y: 116, width: 391, height: 304 }; // left=106 (d=6), right=497 (d=3), top=116 (d=4), bottom=420 (d=0)

      const result = snapSelectionEdgesToWindows(
        rect,
        windows,
        VIEWPORT,
        DEFAULT_EDGE_SNAP_THRESHOLD_PX,
      );

      expect(result.rect).toEqual({ x: 100, y: 120, width: 400, height: 300 });
      expect(result.verticalGuides).toEqual([100, 500]);
      expect(result.horizontalGuides).toEqual([120, 420]);
    });

    test("returns rect unchanged with no guides when all edges are beyond threshold", () => {
      const windows = [makeWindow(1, { x: 100, y: 120, width: 400, height: 300 })];
      const rect: Rect = { x: 107, y: 127, width: 200, height: 150 };

      const result = snapSelectionEdgesToWindows(rect, windows, VIEWPORT, 6);
      expect(result.rect).toBe(rect);
      expect(result.verticalGuides).toEqual([]);
      expect(result.horizontalGuides).toEqual([]);

      // Non-positive threshold also disables snapping
      const disabled = snapSelectionEdgesToWindows(
        { x: 101, y: 121, width: 200, height: 150 },
        windows,
        VIEWPORT,
        0,
      );
      expect(disabled.verticalGuides).toEqual([]);
      expect(disabled.horizontalGuides).toEqual([]);
    });

    test("selects the nearest candidate edge across multiple windows and prefers frontmost z-order on ties", () => {
      const windows: readonly WindowSnapTarget[] = [
        makeWindow(1, { x: 100, y: 100, width: 200, height: 200 }), // x: 100, 300
        makeWindow(2, { x: 103, y: 100, width: 200, height: 200 }), // x: 103, 303
      ];

      // left=105 is closer to 103 (dist 2) than 100 (dist 5)
      const nearest = snapSelectionEdgesToWindows(
        { x: 105, y: 200, width: 120, height: 80 },
        windows,
        VIEWPORT,
        6,
      );
      expect(nearest.rect.x).toBe(103);
      expect(nearest.verticalGuides).toEqual([103]);

      // Tie: x=104 is equidistant (dist=2) from window 10 (x=102) and window 20 (x=106); frontmost window 10 wins
      const tieWindows: readonly WindowSnapTarget[] = [
        makeWindow(10, { x: 102, y: 100, width: 200, height: 200 }),
        makeWindow(20, { x: 106, y: 100, width: 200, height: 200 }),
      ];
      const tieResult = snapSelectionEdgesToWindows(
        { x: 104, y: 200, width: 120, height: 80 },
        tieWindows,
        VIEWPORT,
        6,
      );
      expect(tieResult.rect.x).toBe(102);
      expect(tieResult.verticalGuides).toEqual([102]);
    });

    test("respects activeEdges mask during handle resize so fixed edges never shift", () => {
      const windows = [makeWindow(1, { x: 100, y: 100, width: 400, height: 300 })]; // x: 100..500, y: 100..400
      const rect: Rect = { x: 103, y: 103, width: 394, height: 294 }; // left=103 (near 100), right=497 (near 500)

      // Resizing east edge only -> right snaps to 500, left/top/bottom stay untouched
      const eastOnly = snapSelectionEdgesToWindows(rect, windows, VIEWPORT, 6, {
        activeEdges: { left: false, right: true, top: false, bottom: false },
        minWidth: 8,
        minHeight: 8,
      });
      expect(eastOnly.rect).toEqual({ x: 103, y: 103, width: 397, height: 294 });
      expect(eastOnly.verticalGuides).toEqual([500]);
      expect(eastOnly.horizontalGuides).toEqual([]);
    });

    test("prevents opposite edges from collapsing below minimum extent and stays inside viewport bounds", () => {
      // Partially off-screen window clamps to x: 0..250, y: 0..180
      const windows: readonly WindowSnapTarget[] = [
        makeWindow(1, { x: -50, y: -20, width: 300, height: 200 }),
        makeWindow(2, { x: 1438, y: 10, width: 50, height: 100 }), // clamped width 2 < 8 -> ignored
      ];

      // Thin rect straddling x=250 (left=248, right=253, width=5): both edges within 6px of 250!
      // Collapse guard keeps the closer edge (left=248, dist=2) and refuses to collapse width to 0.
      const narrow = snapSelectionEdgesToWindows(
        { x: 248, y: 50, width: 5, height: 100 },
        windows,
        VIEWPORT,
        6,
        { minWidth: 3, minHeight: 3 },
      );
      expect(narrow.rect.width).toBeGreaterThanOrEqual(3);
      expect(narrow.rect.x).toBe(250);
      expect(narrow.rect.width).toBe(3);
      expect(narrow.verticalGuides).toEqual([250]);

      // Snapping near clamped viewport left edge (x=0), never negative (-50)
      const leftViewport = snapSelectionEdgesToWindows(
        { x: 4, y: 3, width: 120, height: 90 },
        windows,
        VIEWPORT,
        6,
      );
      expect(leftViewport.rect).toEqual({ x: 0, y: 0, width: 124, height: 93 });
      expect(leftViewport.verticalGuides).toEqual([0]);
      expect(leftViewport.horizontalGuides).toEqual([0]);
    });

    test("keeps guides aligned with snappedRect on fractional viewport bounds and origins", () => {
      const fractionalMaxViewport: Rect = { x: 0, y: 0, width: 1535.4, height: 863.4 };
      const maxRes = snapSelectionEdgesToWindows(
        { x: 1200, y: 100, width: 333, height: 200 },
        [makeWindow(1, { x: 1000, y: 0, width: 600, height: 900 })],
        fractionalMaxViewport,
        6,
      );
      expect(maxRes.verticalGuides).toEqual([1535]);
      expect(maxRes.verticalGuides[0]).toBe(maxRes.rect.x + maxRes.rect.width);

      const fractionalOriginViewport: Rect = { x: 100.6, y: 50.6, width: 1200, height: 800 };
      const originRes = snapSelectionEdgesToWindows(
        { x: 103, y: 100, width: 200, height: 200 },
        [makeWindow(1, { x: 50, y: 20, width: 500, height: 400 })],
        fractionalOriginViewport,
        6,
      );
      expect(originRes.verticalGuides).toEqual([101]);
      expect(originRes.verticalGuides[0]).toBe(originRes.rect.x);
    });

    test("rejects post-clamp collapse on partially off-viewport rects and sanitizes NaN min extents", () => {
      const windows = [makeWindow(1, { x: 0, y: 0, width: 400, height: 300 })];
      const offViewport = snapSelectionEdgesToWindows(
        { x: -10, y: 100, width: 15, height: 100 },
        windows,
        VIEWPORT,
        6,
        { minWidth: 8, minHeight: 8 },
      );
      expect(offViewport.rect.width).toBeGreaterThan(0);
      expect(offViewport.verticalGuides).toEqual([]);

      const nanMin = snapSelectionEdgesToWindows(
        { x: 102, y: 102, width: 200, height: 200 },
        [makeWindow(2, { x: 100, y: 100, width: 400, height: 300 })],
        VIEWPORT,
        6,
        { minWidth: Number.NaN, minHeight: Number.NaN },
      );
      expect(nanMin.rect).toEqual({ x: 100, y: 100, width: 202, height: 202 });
      expect(nanMin.verticalGuides).toEqual([100]);
      expect(nanMin.horizontalGuides).toEqual([100]);
    });

    test("keeps fixed box-select anchor pinned when dragging backward across a window edge", () => {
      const windows = [makeWindow(1, { x: 100, y: 100, width: 400, height: 300 })];
      // Anchor start.x = 104, dragging left -> only left edge active
      const activeLeft = { left: true, right: false, top: false, bottom: true };
      const step1 = snapSelectionEdgesToWindows(
        { x: 99, y: 200, width: 5, height: 100 },
        windows,
        VIEWPORT,
        6,
        { activeEdges: activeLeft, minWidth: 1, minHeight: 1 },
      );
      const step2 = snapSelectionEdgesToWindows(
        { x: 95, y: 200, width: 9, height: 100 },
        windows,
        VIEWPORT,
        6,
        { activeEdges: activeLeft, minWidth: 1, minHeight: 1 },
      );
      expect(step1.rect).toEqual({ x: 100, y: 200, width: 4, height: 100 });
      expect(step2.rect).toEqual({ x: 100, y: 200, width: 4, height: 100 });
      expect(step2.rect.x + step2.rect.width).toBe(104);
    });
  });

  describe("shouldInstantCommitWindowClick", () => {
    test("always returns false in motion mode regardless of behavior or modifier", () => {
      expect(shouldInstantCommitWindowClick("select", false, true)).toBe(false);
      expect(shouldInstantCommitWindowClick("select", true, true)).toBe(false);
      expect(shouldInstantCommitWindowClick("instant-copy", false, true)).toBe(false);
      expect(shouldInstantCommitWindowClick("instant-copy", true, true)).toBe(false);
      expect(shouldInstantCommitWindowClick(undefined, true, true)).toBe(false);
    });

    test("defaults to select behavior when omitted: plain click selects, Cmd/Ctrl+Click instant-commits", () => {
      expect(shouldInstantCommitWindowClick(undefined, false, false)).toBe(false);
      expect(shouldInstantCommitWindowClick(undefined, true, false)).toBe(true);
      expect(shouldInstantCommitWindowClick("select", false, false)).toBe(false);
      expect(shouldInstantCommitWindowClick("select", true, false)).toBe(true);
    });

    test("inverts behavior for instant-copy: plain click instant-commits, Cmd/Ctrl+Click selects", () => {
      expect(shouldInstantCommitWindowClick("instant-copy", false, false)).toBe(true);
      expect(shouldInstantCommitWindowClick("instant-copy", true, false)).toBe(false);
    });
  });

  describe("formatWindowSnapBadgeHint", () => {
    test("formats mode-accurate Chinese hints with and without stacked wheel suffix", () => {
      expect(
        formatWindowSnapBadgeHint({
          isMotionMode: true,
          initialAction: "scroll",
          clickBehavior: "instant-copy",
          layerCount: 1,
        }),
      ).toBe("⏎ 录屏");
      expect(
        formatWindowSnapBadgeHint({
          isMotionMode: true,
          layerCount: 2,
        }),
      ).toBe("⏎ 录屏 · 滚轮切层");

      expect(
        formatWindowSnapBadgeHint({
          isMotionMode: false,
          initialAction: "scroll",
          clickBehavior: "select",
          layerCount: 1,
        }),
      ).toBe("单击长截图");
      expect(
        formatWindowSnapBadgeHint({
          isMotionMode: false,
          initialAction: "scroll",
          clickBehavior: "instant-copy",
          layerCount: 3,
        }),
      ).toBe("单击长截图 · 滚轮切层");

      expect(
        formatWindowSnapBadgeHint({
          isMotionMode: false,
          initialAction: "ocr",
          clickBehavior: "instant-copy",
          layerCount: 1,
        }),
      ).toBe("单击识别");
      expect(
        formatWindowSnapBadgeHint({
          isMotionMode: false,
          initialAction: "ocr",
          clickBehavior: "select",
          layerCount: 2,
        }),
      ).toBe("单击识别 · 滚轮切层");

      expect(
        formatWindowSnapBadgeHint({
          isMotionMode: false,
          initialAction: "default",
          clickBehavior: "instant-copy",
          layerCount: 1,
        }),
      ).toBe("单击复制");
      expect(
        formatWindowSnapBadgeHint({
          isMotionMode: false,
          clickBehavior: "instant-copy",
          layerCount: 2,
        }),
      ).toBe("单击复制 · 滚轮切层");

      expect(
        formatWindowSnapBadgeHint({
          isMotionMode: false,
          initialAction: "default",
          clickBehavior: "select",
          layerCount: 1,
        }),
      ).toBe("⏎ 复制");
      expect(
        formatWindowSnapBadgeHint({
          isMotionMode: false,
          layerCount: 2,
        }),
      ).toBe("⏎ 复制 · 滚轮切层");
    });
  });

  describe("resolveLastStillSelectionRect", () => {
    test("returns clamped rect when displayId matches and rect fits viewport", () => {
      expect(
        resolveLastStillSelectionRect(
          makeLastStill(1, { x: 100, y: 80, width: 400, height: 300 }),
          1,
          VIEWPORT,
        ),
      ).toEqual({ x: 100, y: 80, width: 400, height: 300 });

      // Partially outside viewport clamps cleanly
      expect(
        resolveLastStillSelectionRect(
          makeLastStill(1, { x: -40, y: 700, width: 300, height: 400 }),
          1,
          VIEWPORT,
        ),
      ).toEqual({ x: 0, y: 700, width: 260, height: 200 });
    });

    test("returns null for missing selection, mismatched displayId, off-screen, or invalid rects", () => {
      expect(resolveLastStillSelectionRect(null, 1, VIEWPORT)).toBeNull();
      expect(resolveLastStillSelectionRect(undefined, 1, VIEWPORT)).toBeNull();
      expect(
        resolveLastStillSelectionRect(
          makeLastStill(2, { x: 100, y: 80, width: 400, height: 300 }),
          1,
          VIEWPORT,
        ),
      ).toBeNull();
      expect(
        resolveLastStillSelectionRect(
          makeLastStill(1, { x: 1500, y: 100, width: 300, height: 200 }),
          1,
          VIEWPORT,
        ),
      ).toBeNull();
      expect(
        resolveLastStillSelectionRect(
          makeLastStill(1, { x: 100, y: 100, width: 3, height: 200 }),
          1,
          VIEWPORT,
        ),
      ).toBeNull();
      expect(
        resolveLastStillSelectionRect(
          makeLastStill(1, { x: Number.NaN, y: 100, width: 300, height: 200 }),
          1,
          VIEWPORT,
        ),
      ).toBeNull();
    });
  });

  describe("AX element sub-control snap stack merging", () => {
    test("places leaf-first controls ahead of window stack and cycles cleanly with wheel", () => {
      const windowStack: readonly WindowSnapTarget[] = [
        makeWindow(10, { x: 100, y: 100, width: 800, height: 600 }, "Cursor", "snap"),
        makeWindow(20, { x: 0, y: 0, width: 1200, height: 800 }, "Safari", "Docs"),
      ];
      const elements: readonly ElementSnapCandidate[] = [
        makeElement("AXButton", { x: 140, y: 130, width: 92, height: 32 }, "Run"),
        makeElement("AXToolbar", { x: 110, y: 115, width: 780, height: 56 }, "TopBar"),
      ];

      const stack = mergeElementsIntoSnapStack(windowStack, elements, VIEWPORT);
      expect(stack.map((layer) => layer.kind)).toEqual(["element", "element", "window", "window"]);
      expect(stack[0]?.element?.role).toBe("AXButton");
      expect(stack[0]?.bounds).toEqual({ x: 140, y: 130, width: 92, height: 32 });
      expect(stack[1]?.element?.role).toBe("AXToolbar");
      expect(stack[2]?.window.windowId).toBe(10);
      expect(stack[3]?.window.windowId).toBe(20);

      // Wheel cycling: button (0) -> toolbar (1) -> top window (2) -> lower window (3) -> wrap (0)
      let depth = 0;
      depth = stepWindowDepth(depth, 1, stack.length, true);
      expect(depth).toBe(1);
      depth = stepWindowDepth(depth, 1, stack.length, true);
      expect(depth).toBe(2);
      depth = stepWindowDepth(depth, 1, stack.length, true);
      expect(depth).toBe(3);
      depth = stepWindowDepth(depth, 1, stack.length, true);
      expect(depth).toBe(0);

      const stackKey = getSnapStackKey(stack);
      expect(resolveNextStackDepth(stackKey, stackKey, 2, stack.length)).toBe(2);
    });

    test("clamps elements to hovered window and display bounds, filtering tiny, near-window, duplicate, and invalid rects", () => {
      const windowStack: readonly WindowSnapTarget[] = [
        makeWindow(10, { x: -20, y: 50, width: 420, height: 300 }, "Terminal"), // clamped to x:0..400, y:50..350
      ];
      const elements: readonly ElementSnapCandidate[] = [
        // Non-finite -> dropped
        makeElement("AXButton", { x: Number.NaN, y: 100, width: 80, height: 30 }),
        // Too small (< 12x12) -> dropped
        makeElement("AXStaticText", { x: 50, y: 100, width: 11, height: 24 }),
        // Overflows left of viewport and right of window -> clamped to [0, 400] x [60, 120]
        makeElement("AXToolbar", { x: -30, y: 60, width: 500, height: 60 }),
        // Near-duplicate of toolbar within 3px on all edges -> dropped
        makeElement("AXGroup", { x: 2, y: 62, width: 396, height: 57 }),
        // Nearly identical to top window within 6px -> dropped
        makeElement("AXScrollArea", { x: 3, y: 54, width: 394, height: 292 }),
      ];

      const stack = mergeElementsIntoSnapStack(windowStack, elements, VIEWPORT);
      expect(stack).toHaveLength(2);
      expect(stack[0]?.kind).toBe("element");
      expect(stack[0]?.element?.role).toBe("AXToolbar");
      expect(stack[0]?.bounds).toEqual({ x: 0, y: 60, width: 400, height: 60 });
      expect(stack[1]?.kind).toBe("window");
      expect(stack[1]?.bounds).toEqual({ x: 0, y: 50, width: 400, height: 300 });
    });

    test("returns window-only stack when elements are empty and empty stack when windows are empty", () => {
      const windowStack = [makeWindow(1, { x: 50, y: 50, width: 300, height: 200 })];
      const stack = mergeElementsIntoSnapStack(windowStack, [], VIEWPORT);
      expect(stack).toHaveLength(1);
      expect(stack[0]?.kind).toBe("window");
      expect(mergeElementsIntoSnapStack([], [], VIEWPORT)).toEqual([]);
    });

    test("formats readable Chinese labels for AX roles and evaluates point-in-rect safely", () => {
      expect(formatAxRoleLabel("AXButton")).toBe("按钮");
      expect(formatAxRoleLabel("AXTextField")).toBe("输入框");
      expect(formatAxRoleLabel("AXGroup")).toBe("分组");
      expect(formatAxRoleLabel("AXScrollArea")).toBe("滚动区");
      expect(formatAxRoleLabel("AXToolbar")).toBe("工具栏");
      expect(formatAxRoleLabel("AXTabGroup")).toBe("标签栏");
      expect(formatAxRoleLabel("AXTable")).toBe("表格");
      expect(formatAxRoleLabel("AXImage")).toBe("图像");
      expect(formatAxRoleLabel("AXWebArea")).toBe("网页区");
      expect(formatAxRoleLabel("AXSomethingCustom")).toBe("元素");

      expect(
        formatElementSnapLabel(
          "Safari",
          makeElement("AXButton", { x: 0, y: 0, width: 60, height: 28 }, "Back"),
        ),
      ).toBe("Safari · 按钮");
      expect(
        formatElementSnapLabel(
          "",
          makeElement("AXButton", { x: 0, y: 0, width: 60, height: 28 }, "提交"),
        ),
      ).toBe("按钮 · 提交");
      expect(
        formatElementSnapLabel(
          "",
          makeElement("AXToolbar", { x: 0, y: 0, width: 60, height: 28 }, ""),
        ),
      ).toBe("工具栏");

      const rect: Rect = { x: 100, y: 200, width: 80, height: 40 };
      expect(isPointInRect({ x: 100, y: 200 }, rect)).toBe(true);
      expect(isPointInRect({ x: 180, y: 240 }, rect)).toBe(true);
      expect(isPointInRect({ x: 140, y: 220 }, rect)).toBe(true);
      expect(isPointInRect({ x: 99, y: 220 }, rect)).toBe(false);
      expect(isPointInRect({ x: Number.NaN, y: 220 }, rect)).toBe(false);
    });

    test("discards stale async AX response when cursor left leaf control into parent container", async () => {
      const globalObj = globalThis as { window?: unknown };
      const hadWindow = "window" in globalObj;
      const previousWindow = globalObj.window;
      if (!hadWindow) {
        globalObj.window = {};
      }
      try {
        const { resolveAxHitTestUpdate } = await import("./OverlayApp");
        const windowStack = [makeWindow(10, { x: 0, y: 0, width: 1200, height: 800 }, "Safari")];
        const elements = [
          makeElement("AXButton", { x: 100, y: 100, width: 60, height: 32 }, "Back"),
          makeElement("AXToolbar", { x: 20, y: 80, width: 1100, height: 64 }, "Nav"),
        ];

        // Cursor moved out of AXButton into sibling area inside AXToolbar -> MUST discard as stale
        const stale = resolveAxHitTestUpdate(
          windowStack,
          elements,
          VIEWPORT,
          { x: 120, y: 115 },
          { x: 350, y: 115 },
        );
        expect(stale).toEqual({ kind: "stale" });

        // Cursor still inside AXButton -> keeps leaf bounds as AXButton, not AXToolbar
        const fresh = resolveAxHitTestUpdate(
          windowStack,
          elements,
          VIEWPORT,
          { x: 120, y: 115 },
          { x: 130, y: 118 },
        );
        expect(fresh.kind).toBe("elements");
        if (fresh.kind === "elements") {
          expect(fresh.leafBounds).toEqual({ x: 100, y: 100, width: 60, height: 32 });
          expect(fresh.elements.map((el) => el.role)).toEqual(["AXButton", "AXToolbar"]);
          expect(fresh.queryPoint).toEqual({ x: 120, y: 115 });
        }

        // Empty AX result caches queryPoint (not currentPoint) and skips hover sync when cursor drifted > 4px
        const emptyMoved = resolveAxHitTestUpdate(
          windowStack,
          [],
          VIEWPORT,
          { x: 200, y: 200 },
          { x: 220, y: 200 },
        );
        expect(emptyMoved).toEqual({
          kind: "empty",
          queryPoint: { x: 200, y: 200 },
          shouldSyncHover: false,
        });

        const emptyNear = resolveAxHitTestUpdate(
          windowStack,
          [],
          VIEWPORT,
          { x: 200, y: 200 },
          { x: 203, y: 202 },
        );
        expect(emptyNear).toEqual({
          kind: "empty",
          queryPoint: { x: 200, y: 200 },
          shouldSyncHover: true,
        });
      } finally {
        if (!hadWindow) {
          delete globalObj.window;
        } else {
          globalObj.window = previousWindow;
        }
      }
    });

    test("keeps AX sub-control clicks as region targets so recording bridge never expands to parent window", async () => {
      const globalObj = globalThis as { window?: unknown };
      const hadWindow = "window" in globalObj;
      const previousWindow = globalObj.window;
      if (!hadWindow) {
        globalObj.window = {};
      }
      try {
        const { resolveBridgeWindowTarget, resolveSnapClickRecordingKind } =
          await import("./OverlayApp");
        const parentWindow: WindowSnapTarget = {
          windowId: 42,
          appName: "Safari",
          title: "Docs",
          bounds: { x: 120, y: 140, width: 240, height: 120 },
          globalBounds: { x: 0, y: 0, width: 1200, height: 800 },
        };

        const elementKind = resolveSnapClickRecordingKind("element", "still", true);
        expect(elementKind).toBe("region");
        expect(resolveBridgeWindowTarget(elementKind, parentWindow)).toBeNull();
        expect(resolveSnapClickRecordingKind("element", "motion", true)).toBe("region");

        const windowKind = resolveSnapClickRecordingKind("window", "still", true);
        expect(windowKind).toBe("window");
        expect(resolveBridgeWindowTarget(windowKind, parentWindow)).toEqual(parentWindow);
        expect(resolveSnapClickRecordingKind("window", "motion", false)).toBe("region");
      } finally {
        if (!hadWindow) {
          delete globalObj.window;
        } else {
          globalObj.window = previousWindow;
        }
      }
    });
  });
});
