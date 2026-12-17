/// <reference types="bun" />
import { describe, expect, test } from "bun:test";
import {
  addAnnotationNode,
  collectBurnInNodeIds,
  createSnapDocument,
  type ArrowAnnotationNode,
  type InkTokenId,
  type RectAnnotationNode,
  type RedactAnnotationNode,
  type SpotlightAnnotationNode,
  type TextAnnotationNode,
} from "@snap/core";
import { exportBurnedRawPngBytes, getAnnotationNodeBounds } from "./render-scene";
import {
  estimateTextLineWidthFallback,
  getTextSurfaceSpec,
  getTextTypographySpec,
} from "./text-annotation-layout";

function FakeHtmlImage(): void {}

describe("text-annotation-layout regressions", () => {
  test("guards non-finite fontSize in estimateTextLineWidthFallback and text bounds", () => {
    const typo = getTextTypographySpec("sans", Number.NaN);
    expect(typo.fontSize).toBe(14);

    const expectedWidth = estimateTextLineWidthFallback("Hello world", 14);
    expect(estimateTextLineWidthFallback("Hello world", Number.NaN)).toBe(expectedWidth);
    expect(estimateTextLineWidthFallback("Hello world", Number.POSITIVE_INFINITY)).toBe(
      expectedWidth,
    );

    const nanTextNode: TextAnnotationNode = {
      id: "t-nan",
      type: "text",
      ink: "crimson",
      strokeWidth: 2,
      halo: true,
      position: { x: 100, y: 100 },
      text: "Hello world",
      fontSize: Number.NaN,
      fontFamily: "sans",
      withPill: true,
      background: "obsidian",
    };
    const bounds = getAnnotationNodeBounds(nanTextNode);
    expect(Number.isFinite(bounds.width)).toBe(true);
    expect(bounds.width).toBeGreaterThan(expectedWidth);
    expect(Number.isFinite(bounds.height)).toBe(true);
  });

  test("auto-contrasts unknown fallback ink tokens against crimson pill background", () => {
    const surface = getTextSurfaceSpec("legacy-unknown" as InkTokenId, true, "crimson");
    expect(surface.backgroundColor).toBe("#e5484d");
    expect(surface.textColor).toBe("#ffffff");
    expect(surface.textColor).not.toBe(surface.backgroundColor);
  });
});

describe("render-scene getAnnotationNodeBounds geometric coverage", () => {
  const source = { width: 800, height: 600, scaleFactor: 2, colorSpace: "srgb" as const };

  test("includes outer stroke and halo extents for rect and ellipse", () => {
    let doc = createSnapDocument("thick-rect", source, "2026-12-17T00:00:00.000Z");
    const rect: RectAnnotationNode = {
      id: "rect-thick",
      type: "rect",
      ink: "crimson",
      strokeWidth: 14,
      halo: true,
      rect: { x: 100, y: 250, width: 120, height: 80 },
      radius: 6,
      fillOpacity: 0,
    };
    const redact: RedactAnnotationNode = {
      id: "redact-edge",
      type: "redact",
      ink: "obsidian",
      strokeWidth: 2,
      halo: false,
      rect: { x: 120, y: 235, width: 60, height: 10 },
      mode: "solid",
      blockSize: 12,
      source: "manual",
    };
    doc = addAnnotationNode(doc, rect);
    doc = addAnnotationNode(doc, redact);

    expect(getAnnotationNodeBounds(rect)).toEqual({ x: 92, y: 242, width: 136, height: 96 });
    const burned = collectBurnInNodeIds(doc, getAnnotationNodeBounds, 0);
    expect(burned.has("rect-thick")).toBe(true);
  });

  test("includes exact arrowhead wing and halo extents for arrows", () => {
    let doc = createSnapDocument("thick-arrow", source, "2026-12-17T00:00:00.000Z");
    const arrow: ArrowAnnotationNode = {
      id: "arrow-thick",
      type: "arrow",
      ink: "crimson",
      strokeWidth: 10,
      halo: true,
      start: { x: 100, y: 100 },
      end: { x: 220, y: 100 },
      curveOffset: 0,
    };
    const redact: RedactAnnotationNode = {
      id: "redact-wing",
      type: "redact",
      ink: "obsidian",
      strokeWidth: 2,
      halo: false,
      rect: { x: 180, y: 80, width: 30, height: 9 },
      mode: "solid",
      blockSize: 12,
      source: "manual",
    };
    doc = addAnnotationNode(doc, arrow);
    doc = addAnnotationNode(doc, redact);

    const bounds = getAnnotationNodeBounds(arrow);
    const expectedWingTop =
      100 - Math.max(11, arrow.strokeWidth * 3.8) * Math.sin(Math.PI / 6.5) - 1.25;
    expect(bounds.y).toBeCloseTo(expectedWingTop, 5);

    const burned = collectBurnInNodeIds(doc, getAnnotationNodeBounds, 0);
    expect(burned.has("arrow-thick")).toBe(true);
  });

  test("exportBurnedRawPngBytes preserves pre -> spotlight -> post draw order even when unburned vector precedes post-spotlight redact", async () => {
    const ops: string[] = [];
    const fakeCtx = {
      canvas: { width: 800, height: 600 },
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineCap: "butt",
      lineJoin: "miter",
      font: "",
      textAlign: "left",
      textBaseline: "alphabetic",
      imageSmoothingEnabled: true,
      imageSmoothingQuality: "high",
      globalCompositeOperation: "source-over",
      globalAlpha: 1,
      setTransform() {},
      clearRect() {},
      save() {},
      restore() {},
      scale() {},
      translate() {},
      beginPath() {},
      closePath() {},
      rect() {},
      moveTo() {},
      lineTo() {},
      arcTo() {},
      clip() {},
      measureText(t: string) {
        return { width: t.length * 8 };
      },
      drawImage() {
        ops.push("drawImage");
      },
      fillRect(x: number, y: number, w: number, h: number) {
        ops.push(`redact:${x},${y},${w},${h}`);
      },
      fill(rule?: string) {
        if (rule === "evenodd") ops.push("spotlight");
      },
      stroke() {},
      fillText(text: string) {
        ops.push(`text:${text}`);
      },
    };
    const prevDocument = (globalThis as Record<string, unknown>).document;
    const prevHtmlImage = (globalThis as Record<string, unknown>).HTMLImageElement;
    (globalThis as Record<string, unknown>).HTMLImageElement = FakeHtmlImage;
    (globalThis as Record<string, unknown>).document = {
      createElement() {
        return {
          width: 800,
          height: 600,
          getContext: () => fakeCtx,
          toBlob: (cb: (b: Blob | null) => void) =>
            cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" })),
        };
      },
    };

    try {
      let doc = createSnapDocument(
        "burn-order-spotlight",
        { width: 800, height: 600, scaleFactor: 1, colorSpace: "srgb" },
        "2026-12-17T00:00:00.000Z",
      );
      const redactPre: RedactAnnotationNode = {
        id: "redact-pre",
        type: "redact",
        ink: "obsidian",
        strokeWidth: 2,
        halo: false,
        rect: { x: 10, y: 10, width: 40, height: 20 },
        mode: "solid",
        blockSize: 12,
        source: "manual",
      };
      const textUnburned: TextAnnotationNode = {
        id: "text-unburned",
        type: "text",
        ink: "crimson",
        strokeWidth: 2,
        halo: false,
        position: { x: 20, y: 200 },
        text: "KeepEditable",
        fontSize: 14,
        fontFamily: "sans",
        withPill: true,
        background: "obsidian",
      };
      const spotlight: SpotlightAnnotationNode = {
        id: "spot-1",
        type: "spotlight",
        ink: "obsidian",
        strokeWidth: 2,
        halo: false,
        rect: { x: 50, y: 50, width: 200, height: 200 },
        radius: 8,
        dimOpacity: 0.6,
      };
      const redactPost: RedactAnnotationNode = {
        id: "redact-post",
        type: "redact",
        ink: "obsidian",
        strokeWidth: 2,
        halo: false,
        rect: { x: 500, y: 400, width: 80, height: 30 },
        mode: "solid",
        blockSize: 12,
        source: "manual",
      };
      doc = addAnnotationNode(doc, redactPre);
      doc = addAnnotationNode(doc, textUnburned);
      doc = addAnnotationNode(doc, spotlight);
      doc = addAnnotationNode(doc, redactPost);

      const burnedIds = collectBurnInNodeIds(doc, getAnnotationNodeBounds);
      expect([...burnedIds].toSorted()).toEqual(["redact-post", "redact-pre", "spot-1"]);

      const fakeImage = { width: 800, height: 600 } as unknown as HTMLImageElement;
      await exportBurnedRawPngBytes(fakeImage, doc, burnedIds);
      expect(ops).toEqual(["drawImage", "redact:10,10,40,20", "spotlight", "redact:500,400,80,30"]);
    } finally {
      if (prevDocument === undefined) {
        delete (globalThis as Record<string, unknown>).document;
      } else {
        (globalThis as Record<string, unknown>).document = prevDocument;
      }
      if (prevHtmlImage === undefined) {
        delete (globalThis as Record<string, unknown>).HTMLImageElement;
      } else {
        (globalThis as Record<string, unknown>).HTMLImageElement = prevHtmlImage;
      }
    }
  });
});
