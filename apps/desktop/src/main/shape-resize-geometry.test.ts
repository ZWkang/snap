import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  ArrowAnnotationNode,
  FreehandAnnotationNode,
  RectAnnotationNode,
  TextAnnotationNode,
} from "@snap/core";
import {
  computeCornerResizedNode,
  isResizableBoxNode,
} from "../renderer/src/studio/shape-resize-geometry";

describe("shape-resize-geometry", () => {
  it("identifies corner-resizable shapes and excludes vector/content-sized nodes", () => {
    const highlighter: FreehandAnnotationNode = {
      id: "hl-1",
      type: "freehand",
      ink: "amber",
      strokeWidth: 4,
      halo: false,
      highlighter: true,
      points: [
        { x: 50, y: 100 },
        { x: 150, y: 140 },
      ],
    };
    const text: TextAnnotationNode = {
      id: "t-1",
      type: "text",
      ink: "crimson",
      strokeWidth: 3.5,
      halo: true,
      position: { x: 10, y: 10 },
      text: "hi",
      fontSize: 14,
      fontFamily: "sans",
      withPill: true,
    };
    const arrow: ArrowAnnotationNode = {
      id: "a-1",
      type: "arrow",
      ink: "crimson",
      strokeWidth: 3.5,
      halo: true,
      start: { x: 0, y: 0 },
      end: { x: 80, y: 80 },
    };

    assert.equal(isResizableBoxNode(highlighter), true);
    assert.equal(isResizableBoxNode(text), false);
    assert.equal(isResizableBoxNode(arrow), false);
  });

  it("scales a diagonal highlighter stroke smoothly from its top-right corner while preserving style", () => {
    const highlighter: FreehandAnnotationNode = {
      id: "hl-diag",
      type: "freehand",
      ink: "amber",
      strokeWidth: 4, // pad = max(8, 4 * 2.25) = 9
      halo: false,
      highlighter: true,
      points: [
        { x: 100, y: 100 },
        { x: 150, y: 120 },
        { x: 200, y: 140 },
      ],
    };
    // Visual box: x=91..209 (w=118), y=91..149 (h=58)
    // Drag NE corner right by +100 (to x=309) and up by -20 (to y=71); SW anchor (91, 149) stays pinned
    const resized = computeCornerResizedNode(highlighter, "ne", { x: 309, y: 71 });
    assert.equal(resized.ink, "amber");
    assert.equal(resized.highlighter, true);
    assert.equal(resized.strokeWidth, 4);
    assert.equal(resized.points.length, 3);
    // Start point (minX, minY) moves up with top edge; end point (maxX, maxY) stretches right while bottom stays anchored
    assert.equal(resized.points[0]?.x, 100);
    assert.equal(resized.points[0]?.y, 80);
    assert.equal(resized.points[2]?.x, 300);
    assert.equal(resized.points[2]?.y, 140);
  });

  it("handles a flat horizontal highlighter stroke without NaN when dragged from top-right corner", () => {
    const flatHighlighter: FreehandAnnotationNode = {
      id: "hl-flat",
      type: "freehand",
      ink: "amber",
      strokeWidth: 4,
      halo: false,
      highlighter: true,
      points: [
        { x: 100, y: 200 },
        { x: 200, y: 200 },
      ],
    };
    const resized = computeCornerResizedNode(flatHighlighter, "ne", { x: 280, y: 185 });
    for (const pt of resized.points) {
      assert.ok(Number.isFinite(pt.x));
      assert.ok(Number.isFinite(pt.y));
    }
    assert.ok((resized.points[1]?.x ?? 0) > 250);
  });

  it("resizes rectangular shapes with optional Shift aspect lock and minimum size guard", () => {
    const rect: RectAnnotationNode = {
      id: "r-1",
      type: "rect",
      ink: "cobalt",
      strokeWidth: 3.5,
      halo: true,
      rect: { x: 100, y: 100, width: 100, height: 50 },
      radius: 6,
      fillOpacity: 0,
    };

    const aspectLocked = computeCornerResizedNode(
      rect,
      "se",
      { x: 300, y: 160 },
      { preserveAspect: true },
    );
    assert.deepEqual(aspectLocked.rect, { x: 100, y: 100, width: 200, height: 100 });

    const clampedMin = computeCornerResizedNode(rect, "se", { x: 102, y: 102 });
    assert.equal(clampedMin.rect.width, 12);
    assert.equal(clampedMin.rect.height, 12);
  });
});
