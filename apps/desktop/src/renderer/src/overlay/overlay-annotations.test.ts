import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AnnotationNode, Rect } from "@snap/core";
import {
  adjustSelectionEdgeByKey,
  buildOverlayRenderDocument,
  buildSelectionAnnotationsPayload,
  translateAnnotationNodeToSelection,
} from "./overlay-annotations";

const VIEWPORT: Rect = { x: 0, y: 0, width: 1440, height: 900 };

describe("overlay selection edge resize & inline annotation coordinate helpers", () => {
  it("expands and shrinks individual edges by 1px and clamps cleanly to bounds and minSize", () => {
    const rect: Rect = { x: 100, y: 100, width: 200, height: 150 };

    assert.deepEqual(adjustSelectionEdgeByKey(rect, "ArrowRight", false, VIEWPORT), {
      x: 100,
      y: 100,
      width: 201,
      height: 150,
    });
    assert.deepEqual(adjustSelectionEdgeByKey(rect, "ArrowRight", true, VIEWPORT), {
      x: 100,
      y: 100,
      width: 199,
      height: 150,
    });
    assert.deepEqual(adjustSelectionEdgeByKey(rect, "ArrowLeft", false, VIEWPORT), {
      x: 99,
      y: 100,
      width: 201,
      height: 150,
    });
    assert.deepEqual(adjustSelectionEdgeByKey(rect, "ArrowLeft", true, VIEWPORT), {
      x: 101,
      y: 100,
      width: 199,
      height: 150,
    });
    assert.deepEqual(adjustSelectionEdgeByKey(rect, "ArrowUp", false, VIEWPORT), {
      x: 100,
      y: 99,
      width: 200,
      height: 151,
    });
    assert.deepEqual(adjustSelectionEdgeByKey(rect, "ArrowDown", true, VIEWPORT), {
      x: 100,
      y: 100,
      width: 200,
      height: 149,
    });

    // Respects minimum 8px dimension when shrinking
    const tiny: Rect = { x: 100, y: 100, width: 8, height: 8 };
    assert.equal(adjustSelectionEdgeByKey(tiny, "ArrowRight", true, VIEWPORT).width, 8);
    assert.equal(adjustSelectionEdgeByKey(tiny, "ArrowDown", true, VIEWPORT).height, 8);
  });

  it("translates all display-local overlay annotation nodes into selection-local coordinates", () => {
    const selection: Rect = { x: 120, y: 80, width: 400, height: 300 };
    const rectNode: AnnotationNode = {
      id: "n1",
      type: "rect",
      ink: "crimson",
      strokeWidth: 3.5,
      halo: true,
      rect: { x: 140, y: 100, width: 80, height: 50 },
      radius: 6,
      fillOpacity: 0,
    };
    const arrowNode: AnnotationNode = {
      id: "n2",
      type: "arrow",
      ink: "cobalt",
      strokeWidth: 3.5,
      halo: true,
      start: { x: 150, y: 120 },
      end: { x: 300, y: 200 },
    };
    const freehandNode: AnnotationNode = {
      id: "n3",
      type: "freehand",
      ink: "amber",
      strokeWidth: 3.5,
      halo: false,
      points: [
        { x: 130, y: 90 },
        { x: 145, y: 95 },
      ],
      highlighter: false,
    };
    const textNode: AnnotationNode = {
      id: "n4",
      type: "text",
      ink: "chalk",
      strokeWidth: 3.5,
      halo: false,
      position: { x: 200, y: 160 },
      text: "Hello",
      fontSize: 16,
      fontFamily: "sans",
      withPill: true,
      background: "obsidian",
    };

    const payload = buildSelectionAnnotationsPayload(
      { n1: rectNode, n2: arrowNode, n3: freehandNode, n4: textNode },
      ["n1", "n2", "n3", "n4"],
      selection,
    );
    assert.deepEqual(payload.nodeOrder, ["n1", "n2", "n3", "n4"]);
    assert.deepEqual((payload.nodes.n1 as typeof rectNode).rect, {
      x: 20,
      y: 20,
      width: 80,
      height: 50,
    });
    assert.deepEqual((payload.nodes.n2 as typeof arrowNode).start, { x: 30, y: 40 });
    assert.deepEqual((payload.nodes.n2 as typeof arrowNode).end, { x: 180, y: 120 });
    assert.deepEqual((payload.nodes.n3 as typeof freehandNode).points, [
      { x: 10, y: 10 },
      { x: 25, y: 15 },
    ]);
    assert.deepEqual((payload.nodes.n4 as typeof textNode).position, { x: 80, y: 80 });

    const single = translateAnnotationNodeToSelection(rectNode, 120, 80);
    assert.equal(single.type, "rect");

    const doc = buildOverlayRenderDocument({
      sessionId: "s1",
      displayWidth: 1440,
      displayHeight: 900,
      scaleFactor: 2,
      selection,
      nodes: { n1: rectNode },
      nodeOrder: ["n1"],
      draftNode: arrowNode,
    });
    assert.deepEqual(doc.cropRect, selection);
    assert.deepEqual(doc.nodeOrder, ["n1", "n2"]);
  });
});
