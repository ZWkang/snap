import { describe, expect, test } from "bun:test";
import {
  addAnnotationNode,
  addCutoutStrip,
  collectBurnInNodeIds,
  computeCutoutLayout,
  createSnapDocument,
  setDocumentCrop,
  type ImageOverlayAnnotationNode,
  type LoupeAnnotationNode,
  type RedactAnnotationNode,
} from "@snap/core";
import {
  computeBackdropLayout,
  exportBurnedRawPngBytes,
  getAnnotationNodeBounds,
  hasActiveCutouts,
  mapCutoutCenteredRectToSource,
  mapNodeToCutoutSpace,
  preloadDocumentOverlayImages,
  renderDocumentToCanvas,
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

    // Round-trip helper for loupe/image draft creation & resize in cutout space
    const cutoutRect = { x: 80, y: 260, width: 120, height: 100 };
    const srcRect = mapCutoutCenteredRectToSource(cutoutRect, cutoutLayout);
    const roundTripped = mapNodeToCutoutSpace(
      { ...sampleLoupe, rect: srcRect },
      cutoutLayout,
    ) as LoupeAnnotationNode;
    expect(roundTripped.rect).toEqual(cutoutRect);
  });
});

interface RecordedCanvasOp {
  readonly canvasTag: string;
  readonly op: string;
  readonly fillStyle?: string;
  readonly globalAlpha?: number;
  readonly shadowBlur?: number;
  readonly sourceTag?: string;
  readonly args?: readonly number[];
}

function createFakeCanvasHarness(mainWidth: number, mainHeight: number) {
  const ops: RecordedCanvasOp[] = [];
  let offscreenCounter = 0;

  class FakeHtmlImage {
    naturalWidth = 100;
    naturalHeight = 80;
    width = 100;
    height = 80;
    complete = true;
    private listeners = new Map<string, Set<() => void>>();
    addEventListener(type: string, cb: () => void) {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(cb);
    }
    set src(_val: string) {
      queueMicrotask(() => {
        for (const cb of this.listeners.get("load") ?? []) cb();
      });
    }
  }

  function makeCanvas(tag: string, width: number, height: number) {
    const stateStack: {
      fillStyle: string;
      globalAlpha: number;
      shadowBlur: number;
      shadowColor: string;
    }[] = [];
    const canvasObj = {
      tag,
      width,
      height,
      getContext: () => ctx,
      toBlob: (cb: (b: Blob | null) => void) =>
        cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" })),
    };
    const ctx = {
      canvas: canvasObj,
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineCap: "butt",
      lineJoin: "miter",
      shadowColor: "transparent",
      shadowBlur: 0,
      shadowOffsetX: 0,
      shadowOffsetY: 0,
      filter: "none",
      font: "",
      textAlign: "left",
      textBaseline: "alphabetic",
      imageSmoothingEnabled: true,
      imageSmoothingQuality: "high",
      globalCompositeOperation: "source-over",
      globalAlpha: 1,
      setTransform() {},
      clearRect() {},
      save() {
        stateStack.push({
          fillStyle: this.fillStyle,
          globalAlpha: this.globalAlpha,
          shadowBlur: this.shadowBlur,
          shadowColor: this.shadowColor,
        });
      },
      restore() {
        const prev = stateStack.pop();
        if (prev) {
          this.fillStyle = prev.fillStyle;
          this.globalAlpha = prev.globalAlpha;
          this.shadowBlur = prev.shadowBlur;
          this.shadowColor = prev.shadowColor;
        }
      },
      scale() {},
      translate() {},
      beginPath() {},
      closePath() {},
      rect() {},
      moveTo() {},
      lineTo() {},
      arcTo() {},
      ellipse() {},
      arc() {},
      quadraticCurveTo() {},
      setLineDash() {},
      clip() {},
      measureText(t: string) {
        return { width: t.length * 8 };
      },
      drawImage(source: { tag?: string }, ...args: number[]) {
        ops.push({
          canvasTag: tag,
          op: "drawImage",
          sourceTag: source?.tag ?? "sourceImage",
          globalAlpha: this.globalAlpha,
          shadowBlur: this.shadowBlur,
          args,
        });
      },
      fillRect(x: number, y: number, w: number, h: number) {
        ops.push({
          canvasTag: tag,
          op: "fillRect",
          fillStyle: this.fillStyle,
          globalAlpha: this.globalAlpha,
          args: [x, y, w, h],
        });
      },
      fill() {
        ops.push({
          canvasTag: tag,
          op: "fill",
          fillStyle: this.fillStyle,
          globalAlpha: this.globalAlpha,
          shadowBlur: this.shadowBlur,
        });
      },
      stroke() {},
      fillText() {},
    };
    return { canvasObj, ctx };
  }

  const main = makeCanvas("main", mainWidth, mainHeight);
  const prevDocument = (globalThis as Record<string, unknown>).document;
  const prevHtmlImage = (globalThis as Record<string, unknown>).HTMLImageElement;
  const prevImage = (globalThis as Record<string, unknown>).Image;

  (globalThis as Record<string, unknown>).HTMLImageElement = FakeHtmlImage;
  (globalThis as Record<string, unknown>).Image = FakeHtmlImage;
  (globalThis as Record<string, unknown>).document = {
    createElement() {
      offscreenCounter += 1;
      const off = makeCanvas(`offscreen-${offscreenCounter}`, mainWidth, mainHeight);
      return off.canvasObj;
    },
  };

  return {
    ops,
    mainCtx: main.ctx as unknown as CanvasRenderingContext2D,
    cleanup() {
      if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDocument;
      if (prevHtmlImage === undefined)
        delete (globalThis as Record<string, unknown>).HTMLImageElement;
      else (globalThis as Record<string, unknown>).HTMLImageElement = prevHtmlImage;
      if (prevImage === undefined) delete (globalThis as Record<string, unknown>).Image;
      else (globalThis as Record<string, unknown>).Image = prevImage;
    },
  };
}

describe("Wave 4 audit regression tests: Loupe redaction, crop clamping & image overlay shadow", () => {
  const baseLoupe: LoupeAnnotationNode = {
    id: "loupe-1",
    type: "loupe",
    ink: "cobalt",
    strokeWidth: 3,
    halo: true,
    rect: { x: 100, y: 100, width: 120, height: 120 },
    magnification: 2,
    shape: "circle",
  };

  const overlappingRedact: RedactAnnotationNode = {
    id: "redact-1",
    type: "redact",
    ink: "obsidian",
    strokeWidth: 2,
    halo: false,
    rect: { x: 145, y: 145, width: 30, height: 20 },
    mode: "solid",
    blockSize: 12,
    source: "manual",
  };

  test("Redact before Loupe snapshots main canvas BEFORE Loupe paints #111113 fill", () => {
    const harness = createFakeCanvasHarness(800, 600);
    try {
      let doc = createSnapDocument("doc-redact-first", {
        width: 800,
        height: 600,
        scaleFactor: 1,
        colorSpace: "srgb",
      });
      doc = addAnnotationNode(doc, overlappingRedact);
      doc = addAnnotationNode(doc, baseLoupe);

      const fakeImage = {
        tag: "sourceImage",
        width: 800,
        height: 600,
      } as unknown as HTMLImageElement;
      renderDocumentToCanvas(harness.mainCtx, fakeImage, doc, 1, { includeBackdrop: false });

      // Redact painted onto main first
      const mainRedactIdx = harness.ops.findIndex(
        (o) => o.canvasTag === "main" && o.op === "fillRect" && o.fillStyle === "#171717",
      );
      // Offscreen snapshot of main canvas captured BEFORE Loupe paints its #111113 fill
      const snapshotIdx = harness.ops.findIndex(
        (o) => o.canvasTag === "offscreen-1" && o.op === "drawImage" && o.sourceTag === "main",
      );
      const loupeBlackFillIdx = harness.ops.findIndex(
        (o) => o.canvasTag === "main" && o.fillStyle === "#111113",
      );
      // Loupe draws offscreen snapshot (NOT raw sourceImage) into lens
      const drawSnapshotToMainIdx = harness.ops.findIndex(
        (o) => o.canvasTag === "main" && o.op === "drawImage" && o.sourceTag === "offscreen-1",
      );

      expect(mainRedactIdx).toBeGreaterThanOrEqual(0);
      expect(snapshotIdx).toBeGreaterThan(mainRedactIdx);
      expect(loupeBlackFillIdx).toBeGreaterThan(snapshotIdx);
      expect(drawSnapshotToMainIdx).toBeGreaterThan(loupeBlackFillIdx);

      // Raw sourceImage must only be drawn once (for the base image), never directly inside the Loupe
      const rawSourceDrawsOnMain = harness.ops.filter(
        (o) => o.canvasTag === "main" && o.op === "drawImage" && o.sourceTag === "sourceImage",
      );
      expect(rawSourceDrawsOnMain).toHaveLength(1);

      // Already-drawn redaction should not be redundantly repainted onto offscreen-1
      const redundantRedactOnOffscreen = harness.ops.filter(
        (o) => o.canvasTag === "offscreen-1" && o.op === "fillRect" && o.fillStyle === "#171717",
      );
      expect(redundantRedactOnOffscreen).toHaveLength(0);
    } finally {
      harness.cleanup();
    }
  });

  test("Loupe before Redact applies pending overlapping redaction onto snapshot before magnifying (preview & burn-in)", async () => {
    const harness = createFakeCanvasHarness(800, 600);
    try {
      let doc = createSnapDocument("doc-loupe-first", {
        width: 800,
        height: 600,
        scaleFactor: 1,
        colorSpace: "srgb",
      });
      doc = addAnnotationNode(doc, baseLoupe);
      doc = addAnnotationNode(doc, overlappingRedact);

      const fakeImage = {
        tag: "sourceImage",
        width: 800,
        height: 600,
      } as unknown as HTMLImageElement;
      renderDocumentToCanvas(harness.mainCtx, fakeImage, doc, 1, { includeBackdrop: false });

      // Snapshot captured from main, pending redact applied on offscreen-1, THEN drawn to main
      const snapshotIdx = harness.ops.findIndex(
        (o) => o.canvasTag === "offscreen-1" && o.op === "drawImage" && o.sourceTag === "main",
      );
      const pendingRedactIdx = harness.ops.findIndex(
        (o) => o.canvasTag === "offscreen-1" && o.op === "fillRect" && o.fillStyle === "#171717",
      );
      const drawSnapshotToMainIdx = harness.ops.findIndex(
        (o) => o.canvasTag === "main" && o.op === "drawImage" && o.sourceTag === "offscreen-1",
      );

      expect(snapshotIdx).toBeGreaterThanOrEqual(0);
      expect(pendingRedactIdx).toBeGreaterThan(snapshotIdx);
      expect(drawSnapshotToMainIdx).toBeGreaterThan(pendingRedactIdx);

      // Raw sourceImage never drawn directly into the Loupe lens
      const rawSourceDrawsOnMain = harness.ops.filter(
        (o) => o.canvasTag === "main" && o.op === "drawImage" && o.sourceTag === "sourceImage",
      );
      expect(rawSourceDrawsOnMain).toHaveLength(1);

      // Verify exportBurnedRawPngBytes also applies pending redact inside burned Loupe
      harness.ops.length = 0;
      const burnedIds = collectBurnInNodeIds(doc, getAnnotationNodeBounds);
      expect(burnedIds.has("loupe-1")).toBe(true);
      expect(burnedIds.has("redact-1")).toBe(true);
      await exportBurnedRawPngBytes(fakeImage, doc, burnedIds);

      const burnPendingRedact = harness.ops.find(
        (o) => o.canvasTag !== "offscreen-2" && o.op === "fillRect" && o.fillStyle === "#171717",
      );
      // offscreen-2 is the export canvas, offscreen-3 is the Loupe snapshot canvas
      const snapRedactInBurn = harness.ops.find(
        (o) => o.canvasTag === "offscreen-3" && o.op === "fillRect" && o.fillStyle === "#171717",
      );
      expect(burnPendingRedact).toBeDefined();
      expect(snapRedactInBurn).toBeDefined();
    } finally {
      harness.cleanup();
    }
  });

  test("Loupe clamps sample bounds strictly inside cropRect so cropped-out pixels never leak", () => {
    const harness = createFakeCanvasHarness(200, 150);
    try {
      let doc = createSnapDocument("doc-crop-clamp", {
        width: 800,
        height: 600,
        scaleFactor: 1,
        colorSpace: "srgb",
      });
      doc = setDocumentCrop(doc, { x: 100, y: 100, width: 200, height: 150 });
      // Loupe centered at (110, 110) with width/height=120 at 2x -> unclamped sampleRect is [80..140, 80..140]
      // which protrudes 20px outside crop's left/top edges (100, 100)!
      doc = addAnnotationNode(doc, {
        ...baseLoupe,
        rect: { x: 50, y: 50, width: 120, height: 120 },
      });

      const fakeImage = {
        tag: "sourceImage",
        width: 800,
        height: 600,
      } as unknown as HTMLImageElement;
      renderDocumentToCanvas(harness.mainCtx, fakeImage, doc, 1, { includeBackdrop: false });

      const sourceDraws = harness.ops.filter(
        (o) => o.canvasTag === "main" && o.op === "drawImage" && o.sourceTag === "sourceImage",
      );
      // 1st draw is base cropped image, 2nd draw is Loupe sample
      expect(sourceDraws).toHaveLength(2);
      const loupeDraw = sourceDraws[1]!;
      const [sx, sy, sw, sh, dstX, dstY, dstW, dstH] = loupeDraw.args!;
      expect(sx).toBe(100);
      expect(sy).toBe(100);
      expect(sw).toBe(40);
      expect(sh).toBe(40);
      // Offset inside lens preserves magnification alignment without stretching
      expect(dstX).toBe(90);
      expect(dstY).toBe(90);
      expect(dstW).toBe(80);
      expect(dstH).toBe(80);
    } finally {
      harness.cleanup();
    }
  });

  test("Image Overlay with shadow: true composites offscreen rounded image without opaque #ffffff backing fill", async () => {
    const harness = createFakeCanvasHarness(400, 300);
    try {
      let doc = createSnapDocument("doc-img-shadow", {
        width: 400,
        height: 300,
        scaleFactor: 1,
        colorSpace: "srgb",
      });
      const overlayNode: ImageOverlayAnnotationNode = {
        id: "img-1",
        type: "image",
        ink: "obsidian",
        strokeWidth: 2,
        halo: false,
        rect: { x: 40, y: 50, width: 160, height: 100 },
        dataUrl: "data:image/png;base64,iVBORw0KGgo=",
        borderRadius: 10,
        opacity: 0.65,
        shadow: true,
      };
      doc = addAnnotationNode(doc, overlayNode);
      await preloadDocumentOverlayImages(doc);

      const fakeImage = {
        tag: "sourceImage",
        width: 400,
        height: 300,
      } as unknown as HTMLImageElement;
      renderDocumentToCanvas(harness.mainCtx, fakeImage, doc, 2, { includeBackdrop: false });

      // Must NEVER paint an opaque #ffffff backing rectangle
      const whiteBackingFills = harness.ops.filter(
        (o) => o.op === "fill" && o.fillStyle?.toLowerCase() === "#ffffff",
      );
      expect(whiteBackingFills).toHaveLength(0);

      // Offscreen rounded image drawn at alpha = 1
      const offscreenImgDraw = harness.ops.find(
        (o) => o.canvasTag === "offscreen-1" && o.op === "drawImage",
      );
      expect(offscreenImgDraw).toBeDefined();
      expect(offscreenImgDraw?.globalAlpha).toBe(1);

      // Composited once onto main canvas with globalAlpha = 0.65 and drop shadow enabled
      const mainCompositeDraw = harness.ops.find(
        (o) => o.canvasTag === "main" && o.op === "drawImage" && o.sourceTag === "offscreen-1",
      );
      expect(mainCompositeDraw).toBeDefined();
      expect(mainCompositeDraw?.globalAlpha).toBeCloseTo(0.65, 5);
      expect(mainCompositeDraw?.shadowBlur).toBeGreaterThan(0);
    } finally {
      harness.cleanup();
    }
  });

  test("Loupe before Redact with active cutouts maps redaction to cutout space and clamps to cutout bounds", () => {
    const harness = createFakeCanvasHarness(800, 600);
    try {
      let doc = createSnapDocument("doc-cutout-loupe-redact", {
        width: 800,
        height: 900,
        scaleFactor: 1,
        colorSpace: "srgb",
      });
      // Remove y in [200, 500) -> 300px removed, effective height 600
      doc = addCutoutStrip(doc, {
        id: "cut-1",
        axis: "horizontal",
        start: 200,
        end: 500,
        seamStyle: "clean",
      });
      // Loupe centered at source y=550 -> cutout y=250 (sample y in [220, 280] in cutout space)
      doc = addAnnotationNode(doc, {
        ...baseLoupe,
        rect: { x: 100, y: 490, width: 120, height: 120 },
      });
      // Redact added AFTER Loupe at source y=[540..560] -> cutout y=[240..260], overlapping Loupe's sampleRect
      doc = addAnnotationNode(doc, {
        ...overlappingRedact,
        rect: { x: 145, y: 540, width: 30, height: 20 },
      });

      const fakeImage = {
        tag: "sourceImage",
        width: 800,
        height: 900,
      } as unknown as HTMLImageElement;
      renderDocumentToCanvas(harness.mainCtx, fakeImage, doc, 1, { includeBackdrop: false });

      // offscreen-1 is stitched cutout canvas, offscreen-2 is Loupe snapshot canvas
      const snapDrawFromMain = harness.ops.findIndex(
        (o) => o.canvasTag === "offscreen-2" && o.op === "drawImage" && o.sourceTag === "main",
      );
      const pendingRedactOnSnap = harness.ops.findIndex(
        (o) =>
          o.canvasTag === "offscreen-2" &&
          o.op === "fillRect" &&
          o.fillStyle === "#171717" &&
          o.args?.[1] === 240,
      );
      const loupeDrawSnap = harness.ops.findIndex(
        (o) => o.canvasTag === "main" && o.op === "drawImage" && o.sourceTag === "offscreen-2",
      );

      expect(snapDrawFromMain).toBeGreaterThanOrEqual(0);
      expect(pendingRedactOnSnap).toBeGreaterThan(snapDrawFromMain);
      expect(loupeDrawSnap).toBeGreaterThan(pendingRedactOnSnap);
    } finally {
      harness.cleanup();
    }
  });
});
