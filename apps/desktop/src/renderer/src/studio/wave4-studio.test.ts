import { describe, expect, test } from "bun:test";
import {
  addCutoutStrip,
  computeCutoutLayout,
  createSnapDocument,
  type ImageOverlayAnnotationNode,
  type LoupeAnnotationNode,
} from "@snap/core";
import {
  computeBackdropLayout,
  getAnnotationNodeBounds,
  hasActiveCutouts,
  mapNodeToCutoutSpace,
  translateAnnotationNode,
  translateNodeInCutoutSpace,
} from "./render-scene";
import { computeHandleResizedNode, isResizableBoxNode } from "./shape-resize-geometry";

describe("Wave 4 Studio geometry & cutout mapping", () => {
  const sampleLoupe: LoupeAnnotationNode = {
    id: "loupe-1",
    type: "loupe",
    ink: "cobalt",
    strokeWidth: 4,
    halo: true,
    rect: { x: 100, y: 120, width: 120, height: 120 },
    magnification: 2,
    shape: "circle",
  };

  const sampleImage: ImageOverlayAnnotationNode = {
    id: "image-1",
    type: "image",
    ink: "obsidian",
    strokeWidth: 2,
    halo: false,
    rect: { x: 40, y: 50, width: 160, height: 100 },
    dataUrl: "data:image/png;base64,iVBORw0KGgo=",
    borderRadius: 10,
    opacity: 0.9,
    shadow: true,
  };

  test("treats loupe and image nodes as resizable box nodes with proper min bounds and circle lock", () => {
    expect(isResizableBoxNode(sampleLoupe)).toBe(true);
    expect(isResizableBoxNode(sampleImage)).toBe(true);

    // Circle loupe locks 1:1 square on corner drag and clamps min 48px
    const shrunkCircle = computeHandleResizedNode(sampleLoupe, "se", { x: 110, y: 125 });
    expect(shrunkCircle.rect.width).toBe(48);
    expect(shrunkCircle.rect.height).toBe(48);

    const grownCircle = computeHandleResizedNode(sampleLoupe, "se", { x: 300, y: 200 });
    expect(grownCircle.rect.width).toBe(grownCircle.rect.height);
    expect(grownCircle.rect.width).toBeGreaterThanOrEqual(190);

    // Rounded loupe can resize non-square freely without Shift
    const roundedLoupe: LoupeAnnotationNode = { ...sampleLoupe, shape: "rounded" };
    const wideLoupe = computeHandleResizedNode(roundedLoupe, "e", { x: 320, y: 180 });
    expect(wideLoupe.rect.width).toBe(220);
    expect(wideLoupe.rect.height).toBe(120);

    // Image overlay enforces 24px min and preserves aspect ratio with Shift
    const shrunkImage = computeHandleResizedNode(sampleImage, "se", { x: 45, y: 55 });
    expect(shrunkImage.rect.width).toBe(24);
    expect(shrunkImage.rect.height).toBe(24);

    const scaledImage = computeHandleResizedNode(
      sampleImage,
      "se",
      { x: 360, y: 150 },
      { preserveAspect: true },
    );
    expect(scaledImage.rect.width).toBe(320);
    expect(scaledImage.rect.height).toBe(200);
  });

  test("computes bounds and translates loupe and image nodes accurately", () => {
    const loupeBounds = getAnnotationNodeBounds(sampleLoupe);
    // strokeWidth 4 + halo 2 -> pad 3
    expect(loupeBounds).toEqual({ x: 97, y: 117, width: 126, height: 126 });

    const imgBounds = getAnnotationNodeBounds(sampleImage);
    expect(imgBounds).toEqual({ x: 40, y: 50, width: 160, height: 100 });

    const movedLoupe = translateAnnotationNode(sampleLoupe, 15, -10) as LoupeAnnotationNode;
    expect(movedLoupe.rect).toEqual({ x: 115, y: 110, width: 120, height: 120 });

    const movedImage = translateAnnotationNode(sampleImage, -5, 20) as ImageOverlayAnnotationNode;
    expect(movedImage.rect).toEqual({ x: 35, y: 70, width: 160, height: 100 });
  });

  test("reduces backdrop layout dimensions for non-destructive cutouts and moves loupes smoothly across seams", () => {
    let doc = createSnapDocument("doc-cutout", {
      width: 800,
      height: 1200,
      scaleFactor: 2,
      colorSpace: "srgb",
    });
    expect(hasActiveCutouts(doc)).toBe(false);
    expect(computeBackdropLayout(doc, false)).toMatchObject({
      canvasWidth: 800,
      canvasHeight: 1200,
    });

    // Remove vertical band y in [300, 600) -> 300px removed, effective height 900
    doc = addCutoutStrip(doc, {
      id: "cut-1",
      axis: "horizontal",
      start: 300,
      end: 600,
      seamStyle: "torn",
    });
    expect(hasActiveCutouts(doc)).toBe(true);
    expect(computeBackdropLayout(doc, false)).toMatchObject({
      canvasWidth: 800,
      canvasHeight: 900,
    });

    const cutoutLayout = computeCutoutLayout(doc.cropRect, doc.cutouts);
    // Loupe centered at y=280 (just above seam at y=300)
    const nearSeamLoupe: LoupeAnnotationNode = {
      ...sampleLoupe,
      rect: { x: 100, y: 230, width: 100, height: 100 }, // center y = 280
    };

    // Drag down 40px in visual cutout space -> visual center should move from 280 to 320 (past seam!)
    const moved = translateNodeInCutoutSpace(
      nearSeamLoupe,
      0,
      40,
      cutoutLayout,
    ) as LoupeAnnotationNode;
    const mapped = mapNodeToCutoutSpace(moved, cutoutLayout) as LoupeAnnotationNode;

    // Fixed diameter preserved across seam and visual center lands at 320
    expect(mapped.rect.width).toBe(100);
    expect(mapped.rect.height).toBe(100);
    expect(Math.round(mapped.rect.y + mapped.rect.height / 2)).toBe(320);
  });
});
