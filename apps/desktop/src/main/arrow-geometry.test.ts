import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  addAnnotationNode,
  createDocumentHistory,
  createSnapDocument,
  pushDocumentState,
  redoDocument,
  undoDocument,
  updateAnnotationNode,
  type ArrowAnnotationNode,
  type RectAnnotationNode,
} from "@snap/core";
import {
  ARROW_MIN_LENGTH_PX,
  computeArrowBounds,
  computeArrowCurveApex,
  computeArrowCurveOffsetFromPoint,
  computeArrowEndpointUpdate,
  computeArrowRotationUpdate,
  computeRotateHandlePosition,
  distanceToArrowShaft,
  translateVectorNode,
} from "../renderer/src/studio/arrow-geometry";

describe("arrow-geometry", () => {
  describe("endpoint length and angle adjustment", () => {
    it("updates endpoint freely and snaps to 15° increments when Shift is held", () => {
      const start = { x: 100, y: 100 };
      const freeEnd = computeArrowEndpointUpdate(start, { x: 240, y: 170 });
      assert.deepEqual(freeEnd, { x: 240, y: 170 });

      // ~43° vector of length ~100 snaps cleanly to 45°
      const snapped = computeArrowEndpointUpdate(start, { x: 173, y: 168 }, { snapAngle: true });
      assert.equal(snapped.x - start.x, snapped.y - start.y);
      assert.ok(Math.hypot(snapped.x - start.x, snapped.y - start.y) > 95);
    });

    it("enforces minimum length so an arrow cannot collapse to zero", () => {
      const start = { x: 100, y: 100 };
      const clamped = computeArrowEndpointUpdate(start, { x: 102, y: 100 });
      assert.equal(Math.hypot(clamped.x - start.x, clamped.y - start.y), ARROW_MIN_LENGTH_PX);
    });
  });

  describe("curve bend deformation and hit-testing", () => {
    it("tracks the dragged curve apex 1:1 and snaps back to straight near centerline", () => {
      const start = { x: 100, y: 200 };
      const end = { x: 300, y: 200 };

      // Drag midpoint 40px below the horizontal shaft -> curveOffset = 80, apex lands right on cursor
      const offset = computeArrowCurveOffsetFromPoint(start, end, { x: 200, y: 240 });
      assert.equal(offset, 80);
      const apex = computeArrowCurveApex(start, end, offset);
      assert.deepEqual(apex, { x: 200, y: 240 });

      // Drag within 4px of centerline -> snaps to 0 (straight)
      const snappedStraight = computeArrowCurveOffsetFromPoint(start, end, { x: 200, y: 203 });
      assert.equal(snappedStraight, 0);
    });

    it("expands curved arrow bounds and accurately hit-tests along the bowed Bezier arc", () => {
      const start = { x: 100, y: 200 };
      const end = { x: 300, y: 200 };
      const curveOffset = 80; // apex at (200, 240)

      const bounds = computeArrowBounds(start, end, curveOffset, 6);
      assert.equal(bounds.y, 194);
      assert.equal(bounds.y + bounds.height, 246);

      // Point directly on the curved apex hits within < 1px
      assert.ok(distanceToArrowShaft({ x: 200, y: 240 }, start, end, curveOffset) < 1);
      // Point on the empty chord midpoint is 40px away from the bowed shaft
      assert.ok(distanceToArrowShaft({ x: 200, y: 200 }, start, end, curveOffset) > 35);
    });
  });

  describe("center rotation and handle placement", () => {
    it("rotates an arrow around its midpoint preserving exact length and supporting 15° snap", () => {
      const start = { x: 100, y: 200 };
      const end = { x: 300, y: 200 }; // length 200, midpoint (200, 200), angle 0°

      const rotated90 = computeArrowRotationUpdate(start, end, Math.PI / 2, 0);
      assert.deepEqual(rotated90.start, { x: 200, y: 100 });
      assert.deepEqual(rotated90.end, { x: 200, y: 300 });
      assert.equal(rotated90.angleDeg, 90);

      // Slightly off 45° with Shift snaps cleanly to 45°
      const snapped45 = computeArrowRotationUpdate(start, end, 0.75, 0, { snapAngle: true });
      assert.equal(snapped45.angleDeg, 45);
      const nextLen = Math.hypot(
        snapped45.end.x - snapped45.start.x,
        snapped45.end.y - snapped45.start.y,
      );
      assert.ok(Math.abs(nextLen - 200) <= 2);
    });

    it("places the rotate handle opposite any curve bow so handles never collide", () => {
      const start = { x: 100, y: 200 };
      const end = { x: 300, y: 200 }; // normal = (0, 1)

      // Curve bows downward (+60 -> apex at y=230) -> rotate handle goes upward (y < 200)
      const downCurveRotate = computeRotateHandlePosition(start, end, 60, 1);
      assert.ok(downCurveRotate.point.y < 200);

      // Curve bows upward (-60 -> apex at y=170) -> rotate handle goes downward (y > 200)
      const upCurveRotate = computeRotateHandlePosition(start, end, -60, 1);
      assert.ok(upCurveRotate.point.y > 200);
    });
  });

  describe("style preservation, sibling isolation, undo/redo, and persistence", () => {
    it("preserves style & sibling nodes across deform/rotate/translate and supports atomic undo/redo", () => {
      const baseDoc = createSnapDocument(
        "cap-arrow-1",
        { width: 1200, height: 800, scaleFactor: 2, colorSpace: "srgb" },
        "2026-12-16T12:00:00.000Z",
      );
      const rect: RectAnnotationNode = {
        id: "rect-1",
        type: "rect",
        ink: "amber",
        strokeWidth: 3.5,
        halo: true,
        rect: { x: 40, y: 40, width: 120, height: 80 },
        radius: 6,
        fillOpacity: 0,
      };
      const arrow: ArrowAnnotationNode = {
        id: "arrow-1",
        type: "arrow",
        ink: "crimson",
        strokeWidth: 5,
        halo: false,
        start: { x: 100, y: 200 },
        end: { x: 300, y: 200 },
      };

      const initialDoc = addAnnotationNode(addAnnotationNode(baseDoc, rect), arrow);
      let history = createDocumentHistory(initialDoc);

      // 1. Curve bend
      const curvedOffset = computeArrowCurveOffsetFromPoint(arrow.start, arrow.end, {
        x: 200,
        y: 250,
      });
      const curvedDoc = updateAnnotationNode(history.present, arrow.id, (n) =>
        n.type === "arrow" ? { ...n, curveOffset: curvedOffset } : n,
      );
      history = pushDocumentState(history, curvedDoc);

      // 2. Rotate 90° around center
      const curArrow = history.present.nodes[arrow.id] as ArrowAnnotationNode;
      const rot = computeArrowRotationUpdate(curArrow.start, curArrow.end, Math.PI / 2, 0);
      const rotatedDoc = updateAnnotationNode(history.present, arrow.id, (n) =>
        n.type === "arrow" ? { ...n, start: rot.start, end: rot.end } : n,
      );
      history = pushDocumentState(history, rotatedDoc);

      // 3. Translate curved & rotated arrow (existing move behavior)
      const movedArrow = translateVectorNode(
        history.present.nodes[arrow.id] as ArrowAnnotationNode,
        30,
        -20,
      );
      const movedDoc = updateAnnotationNode(history.present, arrow.id, () => movedArrow);
      history = pushDocumentState(history, movedDoc);

      // Style, curveOffset, sibling rect, and JSON persistence stay intact
      const persisted = JSON.parse(JSON.stringify(history.present)) as typeof history.present;
      const savedArrow = persisted.nodes[arrow.id] as ArrowAnnotationNode;
      assert.equal(savedArrow.ink, "crimson");
      assert.equal(savedArrow.strokeWidth, 5);
      assert.equal(savedArrow.halo, false);
      assert.equal(savedArrow.curveOffset, 100);
      assert.deepEqual(savedArrow.start, { x: 230, y: 80 });
      assert.deepEqual(savedArrow.end, { x: 230, y: 280 });
      assert.deepEqual(persisted.nodes[rect.id], rect);

      // Undo reverses move -> rotate -> curve step by step; redo restores
      history = undoDocument(history);
      assert.deepEqual((history.present.nodes[arrow.id] as ArrowAnnotationNode).start, {
        x: 200,
        y: 100,
      });
      history = undoDocument(history);
      assert.equal((history.present.nodes[arrow.id] as ArrowAnnotationNode).curveOffset, 100);
      assert.deepEqual((history.present.nodes[arrow.id] as ArrowAnnotationNode).start, {
        x: 100,
        y: 200,
      });
      history = undoDocument(history);
      assert.equal((history.present.nodes[arrow.id] as ArrowAnnotationNode).curveOffset, undefined);

      history = redoDocument(history);
      assert.equal((history.present.nodes[arrow.id] as ArrowAnnotationNode).curveOffset, 100);
    });
  });
});
