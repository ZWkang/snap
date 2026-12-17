import {
  FRAME_PRESETS,
  collectBurnInNodeIds,
  computeCutoutLayout,
  getInkSpec,
  mapCutoutCoordToSource,
  mapSourceCoordToCutout,
  partitionSceneRenderLayers,
  type AnnotationNode,
  type ArrowAnnotationNode,
  type CutoutLayout,
  type EllipseAnnotationNode,
  type FreehandAnnotationNode,
  type ImageOverlayAnnotationNode,
  type LineAnnotationNode,
  type LoupeAnnotationNode,
  type Point,
  type Rect,
  type RectAnnotationNode,
  type RedactAnnotationNode,
  type SceneRenderLayers,
  type SnapDocument,
  type SpotlightAnnotationNode,
  type StepCounterAnnotationNode,
  type TextAnnotationNode,
} from "@snap/core";
import {
  computeArrowBounds,
  computeArrowControlPoint,
  translateVectorNode,
} from "./arrow-geometry";
import {
  TEXT_MONO_FONT_STACK,
  TEXT_PILL_RADIUS,
  computeTextVisualBounds,
  estimateTextLineWidthFallback,
  getTextSurfaceSpec,
  getTextTypographySpec,
  resolveTextBackground,
} from "./text-annotation-layout";

export interface ExportOptions {
  readonly scale: "original" | "1x" | "2x" | "ai-1568";
  readonly includeBackdrop: boolean;
}

export interface BackdropLayout {
  readonly canvasWidth: number;
  readonly canvasHeight: number;
  readonly imageOffsetX: number;
  readonly imageOffsetY: number;
  readonly cropWidth: number;
  readonly cropHeight: number;
}

const STEP_RADIUS = 12;
const AI_MAX_LONGEST_EDGE = 1568;
const MAX_OVERLAY_IMAGE_CACHE = 64;

const overlayImageCache = new Map<string, HTMLImageElement>();
const overlayImagePending = new Map<string, Promise<HTMLImageElement | null>>();
const overlayImageListeners = new Map<string, Set<() => void>>();

function isAllowedOverlayDataUrl(url: string): boolean {
  return typeof url === "string" && url.startsWith("data:image/");
}

function loadOverlayImageAsync(dataUrl: string): Promise<HTMLImageElement | null> {
  if (!isAllowedOverlayDataUrl(dataUrl) || typeof Image === "undefined") {
    return Promise.resolve(null);
  }
  const existing = overlayImageCache.get(dataUrl);
  if (existing && existing.complete && existing.naturalWidth > 0) {
    overlayImageCache.delete(dataUrl);
    overlayImageCache.set(dataUrl, existing);
    return Promise.resolve(existing);
  }
  const pending = overlayImagePending.get(dataUrl);
  if (pending) {
    return pending;
  }

  const promise = new Promise<HTMLImageElement | null>((resolve) => {
    const img = new Image();
    img.addEventListener(
      "load",
      () => {
        overlayImagePending.delete(dataUrl);
        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
          if (overlayImageCache.size >= MAX_OVERLAY_IMAGE_CACHE) {
            const oldest = overlayImageCache.keys().next().value;
            if (oldest !== undefined) overlayImageCache.delete(oldest);
          }
          overlayImageCache.set(dataUrl, img);
          const listeners = overlayImageListeners.get(dataUrl);
          if (listeners) {
            overlayImageListeners.delete(dataUrl);
            for (const listener of listeners) {
              try {
                listener();
              } catch {
                // Ignore listener callback error
              }
            }
          }
          resolve(img);
        } else {
          overlayImageListeners.delete(dataUrl);
          resolve(null);
        }
      },
      { once: true },
    );
    img.addEventListener(
      "error",
      () => {
        overlayImagePending.delete(dataUrl);
        overlayImageListeners.delete(dataUrl);
        resolve(null);
      },
      { once: true },
    );
    img.src = dataUrl;
  });

  overlayImagePending.set(dataUrl, promise);
  return promise;
}

export function getCachedOverlayImage(
  dataUrl: string,
  onLoad?: () => void,
): HTMLImageElement | null {
  if (!isAllowedOverlayDataUrl(dataUrl)) return null;
  const cached = overlayImageCache.get(dataUrl);
  if (cached && cached.complete && cached.naturalWidth > 0) {
    overlayImageCache.delete(dataUrl);
    overlayImageCache.set(dataUrl, cached);
    return cached;
  }
  if (onLoad) {
    let set = overlayImageListeners.get(dataUrl);
    if (!set) {
      set = new Set();
      overlayImageListeners.set(dataUrl, set);
    }
    set.add(onLoad);
  }
  void loadOverlayImageAsync(dataUrl);
  return null;
}

export async function preloadDocumentOverlayImages(doc: SnapDocument): Promise<void> {
  const urls = new Set<string>();
  for (const id of doc.nodeOrder) {
    const node = doc.nodes[id];
    if (node?.type === "image" && isAllowedOverlayDataUrl(node.dataUrl)) {
      urls.add(node.dataUrl);
    }
  }
  if (urls.size === 0) return;
  await Promise.all(Array.from(urls).map((url) => loadOverlayImageAsync(url)));
}

function rectsOverlap(a: Rect, b: Rect): boolean {
  return (
    a.width > 0 &&
    a.height > 0 &&
    b.width > 0 &&
    b.height > 0 &&
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

function clampNumber(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

function normalizeRect(rect: Rect): Rect {
  const x = rect.width < 0 ? rect.x + rect.width : rect.x;
  const y = rect.height < 0 ? rect.y + rect.height : rect.y;
  return {
    x,
    y,
    width: Math.abs(rect.width),
    height: Math.abs(rect.height),
  };
}

function hexToRgba(hex: string, alpha: number): string {
  const cleaned = hex.replace("#", "");
  if (cleaned.length !== 6) return `rgba(229, 72, 77, ${alpha})`;
  const r = Number.parseInt(cleaned.slice(0, 2), 16);
  const g = Number.parseInt(cleaned.slice(2, 4), 16);
  const b = Number.parseInt(cleaned.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function getSourceImageDimensions(image: HTMLImageElement | ImageBitmap | HTMLCanvasElement): {
  readonly width: number;
  readonly height: number;
} {
  if (image instanceof HTMLImageElement) {
    return {
      width: image.naturalWidth || image.width || 1,
      height: image.naturalHeight || image.height || 1,
    };
  }
  return {
    width: image.width || 1,
    height: image.height || 1,
  };
}

function addRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const w = Math.max(0, width);
  const h = Math.max(0, height);
  const r = Math.min(Math.max(0, radius), w / 2, h / 2);

  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  if (r > 0) ctx.arcTo(x + w, y, x + w, y + r, r);
  ctx.lineTo(x + w, y + h - r);
  if (r > 0) ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  ctx.lineTo(x + r, y + h);
  if (r > 0) ctx.arcTo(x, y + h, x, y + h - r, r);
  ctx.lineTo(x, y + r);
  if (r > 0) ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
}

function traceRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  ctx.beginPath();
  addRoundedRectPath(ctx, x, y, width, height, radius);
}

export function getEffectiveCropRect(doc: SnapDocument): Rect {
  const maxW = Math.max(1, doc.source.width);
  const maxH = Math.max(1, doc.source.height);
  const x = clampNumber(Math.round(doc.cropRect.x), 0, Math.max(0, maxW - 1));
  const y = clampNumber(Math.round(doc.cropRect.y), 0, Math.max(0, maxH - 1));
  const width = clampNumber(Math.round(doc.cropRect.width), 1, maxW - x);
  const height = clampNumber(Math.round(doc.cropRect.height), 1, maxH - y);
  return { x, y, width, height };
}

export function computeBackdropLayout(doc: SnapDocument, includeBackdrop = true): BackdropLayout {
  const crop = getEffectiveCropRect(doc);
  const cutout = computeCutoutLayout(crop, doc.cutouts);
  const contentWidth = cutout.effectiveWidth;
  const contentHeight = cutout.effectiveHeight;
  if (!includeBackdrop || doc.backdrop.preset === "none") {
    return {
      canvasWidth: contentWidth,
      canvasHeight: contentHeight,
      imageOffsetX: 0,
      imageOffsetY: 0,
      cropWidth: contentWidth,
      cropHeight: contentHeight,
    };
  }

  const padding = Math.max(0, doc.backdrop.padding);
  let canvasWidth = contentWidth + padding * 2;
  let canvasHeight = contentHeight + padding * 2;

  if (doc.backdrop.preset === "presentation-16-9") {
    const targetRatio = 16 / 9;
    const currentRatio = canvasWidth / Math.max(1, canvasHeight);
    if (currentRatio < targetRatio) {
      canvasWidth = Math.ceil(canvasHeight * targetRatio);
    } else if (currentRatio > targetRatio) {
      canvasHeight = Math.ceil(canvasWidth / targetRatio);
    }
  }

  return {
    canvasWidth,
    canvasHeight,
    imageOffsetX: Math.round((canvasWidth - contentWidth) / 2),
    imageOffsetY: Math.round((canvasHeight - contentHeight) / 2),
    cropWidth: contentWidth,
    cropHeight: contentHeight,
  };
}

export function hasActiveCutouts(doc: SnapDocument): boolean {
  if (!doc.cutouts || doc.cutouts.length === 0) return false;
  const crop = getEffectiveCropRect(doc);
  const cutout = computeCutoutLayout(crop, doc.cutouts);
  return (
    cutout.effectiveWidth !== crop.width ||
    cutout.effectiveHeight !== crop.height ||
    cutout.seamsX.length > 0 ||
    cutout.seamsY.length > 0
  );
}

export function mapNodeToCutoutSpace(node: AnnotationNode, cutout: CutoutLayout): AnnotationNode {
  const mapX = (x: number) => mapSourceCoordToCutout(x, cutout.slicesX);
  const mapY = (y: number) => mapSourceCoordToCutout(y, cutout.slicesY);
  switch (node.type) {
    case "rect":
    case "ellipse":
    case "redact":
    case "spotlight": {
      const r = normalizeRect(node.rect);
      const x0 = mapX(r.x);
      const y0 = mapY(r.y);
      const x1 = mapX(r.x + r.width);
      const y1 = mapY(r.y + r.height);
      return {
        ...node,
        rect: {
          x: x0,
          y: y0,
          width: Math.max(0, x1 - x0),
          height: Math.max(0, y1 - y0),
        },
      };
    }
    case "loupe":
    case "image": {
      const r = normalizeRect(node.rect);
      const cx = mapX(r.x + r.width / 2);
      const cy = mapY(r.y + r.height / 2);
      return {
        ...node,
        rect: {
          x: cx - r.width / 2,
          y: cy - r.height / 2,
          width: r.width,
          height: r.height,
        },
      };
    }
    case "line":
    case "arrow":
      return {
        ...node,
        start: { x: mapX(node.start.x), y: mapY(node.start.y) },
        end: { x: mapX(node.end.x), y: mapY(node.end.y) },
      };
    case "freehand":
      return {
        ...node,
        points: node.points.map((pt) => ({ x: mapX(pt.x), y: mapY(pt.y) })),
      };
    case "step":
    case "text":
      return {
        ...node,
        position: { x: mapX(node.position.x), y: mapY(node.position.y) },
      };
  }
}

export function mapCutoutCenteredRectToSource(rect: Rect, cutout: CutoutLayout): Rect {
  const r = normalizeRect(rect);
  const srcCx = mapCutoutCoordToSource(r.x + r.width / 2, cutout.slicesX);
  const srcCy = mapCutoutCoordToSource(r.y + r.height / 2, cutout.slicesY);
  return {
    x: Math.round(srcCx - r.width / 2),
    y: Math.round(srcCy - r.height / 2),
    width: Math.round(r.width),
    height: Math.round(r.height),
  };
}

export function translateNodeInCutoutSpace(
  node: AnnotationNode,
  dxDst: number,
  dyDst: number,
  cutout: CutoutLayout,
): AnnotationNode {
  const shiftX = (srcX: number) =>
    Math.round(
      mapCutoutCoordToSource(mapSourceCoordToCutout(srcX, cutout.slicesX) + dxDst, cutout.slicesX),
    );
  const shiftY = (srcY: number) =>
    Math.round(
      mapCutoutCoordToSource(mapSourceCoordToCutout(srcY, cutout.slicesY) + dyDst, cutout.slicesY),
    );
  switch (node.type) {
    case "loupe":
    case "image": {
      const r = normalizeRect(node.rect);
      const newCx = shiftX(r.x + r.width / 2);
      const newCy = shiftY(r.y + r.height / 2);
      return {
        ...node,
        rect: {
          x: Math.round(newCx - r.width / 2),
          y: Math.round(newCy - r.height / 2),
          width: r.width,
          height: r.height,
        },
      };
    }
    case "rect":
    case "ellipse":
    case "redact":
    case "spotlight": {
      const r = normalizeRect(node.rect);
      const x0 = shiftX(r.x);
      const y0 = shiftY(r.y);
      const x1 = shiftX(r.x + r.width);
      const y1 = shiftY(r.y + r.height);
      return {
        ...node,
        rect: {
          x: x0,
          y: y0,
          width: Math.max(1, x1 - x0),
          height: Math.max(1, y1 - y0),
        },
      };
    }
    case "line":
    case "arrow":
      return {
        ...node,
        start: { x: shiftX(node.start.x), y: shiftY(node.start.y) },
        end: { x: shiftX(node.end.x), y: shiftY(node.end.y) },
      };
    case "freehand":
      return {
        ...node,
        points: node.points.map((pt) => ({ x: shiftX(pt.x), y: shiftY(pt.y) })),
      };
    case "step":
    case "text":
      return {
        ...node,
        position: { x: shiftX(node.position.x), y: shiftY(node.position.y) },
      };
  }
}

function drawRedactNode(
  ctx: CanvasRenderingContext2D,
  image: HTMLImageElement | ImageBitmap | HTMLCanvasElement,
  doc: SnapDocument,
  node: RedactAnnotationNode,
  targetScale: number,
): void {
  const x = clampNumber(node.rect.x, 0, doc.source.width);
  const y = clampNumber(node.rect.y, 0, doc.source.height);
  const right = clampNumber(node.rect.x + node.rect.width, x, doc.source.width);
  const bottom = clampNumber(node.rect.y + node.rect.height, y, doc.source.height);
  const width = right - x;
  const height = bottom - y;
  if (width < 1 || height < 1) return;

  if (node.mode === "solid") {
    ctx.save();
    ctx.fillStyle = "#171717";
    ctx.fillRect(x, y, width, height);
    ctx.restore();
    return;
  }

  const imgDim = getSourceImageDimensions(image);
  const ratioX = imgDim.width / Math.max(1, doc.source.width);
  const ratioY = imgDim.height / Math.max(1, doc.source.height);

  if (node.mode === "mosaic") {
    const blockSize = Math.max(8, node.blockSize || 12);
    const cols = Math.max(1, Math.round(width / blockSize));
    const rows = Math.max(1, Math.round(height / blockSize));

    const tempCanvas = document.createElement("canvas");
    tempCanvas.width = cols;
    tempCanvas.height = rows;
    const tempCtx = tempCanvas.getContext("2d");
    if (!tempCtx) return;

    const sx = x * ratioX;
    const sy = y * ratioY;
    const sw = Math.max(1, width * ratioX);
    const sh = Math.max(1, height * ratioY);

    tempCtx.imageSmoothingEnabled = true;
    tempCtx.drawImage(image, sx, sy, sw, sh, 0, 0, cols, rows);

    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, width, height);
    ctx.clip();
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(tempCanvas, 0, 0, cols, rows, x, y, width, height);
    ctx.restore();
    return;
  }

  // Irreversible Gaussian blur clipped strictly to the redact rect.
  // Render onto an edge-extended opaque offscreen canvas with `pad = ceil(blurPx * 3)`
  // so Gaussian kernels at image borders and 2x+ export scales never bleed unblurred pixels underneath.
  const blurPx = Math.max(8, Math.round(10 * targetScale));
  const pad = Math.ceil(blurPx * 3);
  const fullW = Math.max(1, Math.ceil(width + pad * 2));
  const fullH = Math.max(1, Math.ceil(height + pad * 2));

  const srcCanvas = document.createElement("canvas");
  srcCanvas.width = fullW;
  srcCanvas.height = fullH;
  const srcCtx = srcCanvas.getContext("2d");

  const blurCanvas = document.createElement("canvas");
  blurCanvas.width = fullW;
  blurCanvas.height = fullH;
  const blurCtx = blurCanvas.getContext("2d");

  if (!srcCtx || !blurCtx) {
    ctx.save();
    ctx.fillStyle = "#171717";
    ctx.fillRect(x, y, width, height);
    ctx.restore();
    return;
  }

  const sx0 = clampNumber(x - pad, 0, doc.source.width);
  const sy0 = clampNumber(y - pad, 0, doc.source.height);
  const sx1 = clampNumber(x + width + pad, sx0 + 1, doc.source.width);
  const sy1 = clampNumber(y + height + pad, sy0 + 1, doc.source.height);
  const sw = sx1 - sx0;
  const sh = sy1 - sy0;

  const dx = sx0 - (x - pad);
  const dy = sy0 - (y - pad);

  // Fill base canvas with stretched edge-matched pixels first so out-of-bounds margins stay 100% opaque
  srcCtx.drawImage(
    image,
    sx0 * ratioX,
    sy0 * ratioY,
    Math.max(1, sw * ratioX),
    Math.max(1, sh * ratioY),
    0,
    0,
    fullW,
    fullH,
  );
  // Draw exact aligned region on top
  srcCtx.drawImage(
    image,
    sx0 * ratioX,
    sy0 * ratioY,
    Math.max(1, sw * ratioX),
    Math.max(1, sh * ratioY),
    dx,
    dy,
    sw,
    sh,
  );
  // Extend 1px edges cleanly into any out-of-bounds padding strips
  if (dx > 0) {
    srcCtx.drawImage(srcCanvas, dx, dy, 1, sh, 0, dy, dx, sh);
  }
  const rightGap = fullW - (dx + sw);
  if (rightGap > 0) {
    srcCtx.drawImage(srcCanvas, dx + sw - 1, dy, 1, sh, dx + sw, dy, rightGap, sh);
  }
  if (dy > 0) {
    srcCtx.drawImage(srcCanvas, 0, dy, fullW, 1, 0, 0, fullW, dy);
  }
  const bottomGap = fullH - (dy + sh);
  if (bottomGap > 0) {
    srcCtx.drawImage(srcCanvas, 0, dy + sh - 1, fullW, 1, 0, dy + sh, fullW, bottomGap);
  }

  blurCtx.filter = `blur(${blurPx}px)`;
  blurCtx.drawImage(srcCanvas, 0, 0);
  blurCtx.filter = "none";

  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, width, height);
  ctx.clip();
  ctx.drawImage(blurCanvas, pad, pad, width, height, x, y, width, height);
  ctx.restore();
}

function drawSpotlights(
  ctx: CanvasRenderingContext2D,
  crop: Rect,
  spotlights: readonly SpotlightAnnotationNode[],
): void {
  if (spotlights.length === 0) return;
  const dimOpacity = clampNumber(spotlights[0]?.dimOpacity ?? 0.58, 0.1, 0.92);

  ctx.save();
  if (spotlights.length === 1 || typeof document === "undefined") {
    ctx.beginPath();
    ctx.rect(crop.x, crop.y, crop.width, crop.height);
    for (const node of spotlights) {
      if (node.rect.width < 1 || node.rect.height < 1) continue;
      addRoundedRectPath(
        ctx,
        node.rect.x,
        node.rect.y,
        node.rect.width,
        node.rect.height,
        node.radius,
      );
    }
    ctx.fillStyle = `rgba(0, 0, 0, ${dimOpacity})`;
    ctx.fill("evenodd");
  } else {
    // Use a destination-out mask so overlapping spotlight rects union into lit cutouts instead of inverting dark
    const maskCanvas = document.createElement("canvas");
    maskCanvas.width = Math.max(1, Math.ceil(crop.width));
    maskCanvas.height = Math.max(1, Math.ceil(crop.height));
    const maskCtx = maskCanvas.getContext("2d");
    if (maskCtx) {
      maskCtx.fillStyle = `rgba(0, 0, 0, ${dimOpacity})`;
      maskCtx.fillRect(0, 0, maskCanvas.width, maskCanvas.height);
      maskCtx.globalCompositeOperation = "destination-out";
      maskCtx.fillStyle = "#000000";
      for (const node of spotlights) {
        if (node.rect.width < 1 || node.rect.height < 1) continue;
        traceRoundedRect(
          maskCtx,
          node.rect.x - crop.x,
          node.rect.y - crop.y,
          node.rect.width,
          node.rect.height,
          node.radius,
        );
        maskCtx.fill();
      }
      ctx.drawImage(
        maskCanvas,
        0,
        0,
        maskCanvas.width,
        maskCanvas.height,
        crop.x,
        crop.y,
        crop.width,
        crop.height,
      );
    }
  }

  // Crisp subtle edge highlight around spotlight cutouts
  ctx.strokeStyle = "rgba(255, 255, 255, 0.22)";
  ctx.lineWidth = 1;
  for (const node of spotlights) {
    if (node.rect.width < 1 || node.rect.height < 1) continue;
    traceRoundedRect(ctx, node.rect.x, node.rect.y, node.rect.width, node.rect.height, node.radius);
    ctx.stroke();
  }
  ctx.restore();
}

function drawRectNode(ctx: CanvasRenderingContext2D, node: RectAnnotationNode): void {
  if (node.rect.width < 1 || node.rect.height < 1) return;
  const ink = getInkSpec(node.ink);
  ctx.save();
  traceRoundedRect(ctx, node.rect.x, node.rect.y, node.rect.width, node.rect.height, node.radius);
  if (node.fillOpacity > 0) {
    ctx.fillStyle = hexToRgba(ink.hex, clampNumber(node.fillOpacity, 0, 1));
    ctx.fill();
  }
  if (node.halo) {
    ctx.strokeStyle = ink.halo;
    ctx.lineWidth = node.strokeWidth + 2;
    ctx.lineJoin = "round";
    ctx.stroke();
  }
  ctx.strokeStyle = ink.hex;
  ctx.lineWidth = node.strokeWidth;
  ctx.lineJoin = "round";
  ctx.stroke();
  ctx.restore();
}

function drawEllipseNode(ctx: CanvasRenderingContext2D, node: EllipseAnnotationNode): void {
  const rx = node.rect.width / 2;
  const ry = node.rect.height / 2;
  if (rx < 0.5 || ry < 0.5) return;
  const cx = node.rect.x + rx;
  const cy = node.rect.y + ry;
  const ink = getInkSpec(node.ink);

  ctx.save();
  ctx.beginPath();
  ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
  if (node.halo) {
    ctx.strokeStyle = ink.halo;
    ctx.lineWidth = node.strokeWidth + 2;
    ctx.stroke();
  }
  ctx.strokeStyle = ink.hex;
  ctx.lineWidth = node.strokeWidth;
  ctx.stroke();
  ctx.restore();
}

function drawLineNode(ctx: CanvasRenderingContext2D, node: LineAnnotationNode): void {
  const ink = getInkSpec(node.ink);
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.beginPath();
  ctx.moveTo(node.start.x, node.start.y);
  ctx.lineTo(node.end.x, node.end.y);
  if (node.halo) {
    ctx.strokeStyle = ink.halo;
    ctx.lineWidth = node.strokeWidth + 2;
    ctx.stroke();
  }
  ctx.strokeStyle = ink.hex;
  ctx.lineWidth = node.strokeWidth;
  ctx.stroke();
  ctx.restore();
}

function computeArrowHeadGeometry(node: ArrowAnnotationNode): {
  readonly hasCurve: boolean;
  readonly ctrl: Point;
  readonly tip: Point;
  readonly leftWing: Point;
  readonly rightWing: Point;
  readonly shaftEnd: Point;
} | null {
  const dx = node.end.x - node.start.x;
  const dy = node.end.y - node.start.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 2) return null;

  const curveOffset = node.curveOffset ?? 0;
  const hasCurve = Math.abs(curveOffset) > 0.5;
  const ctrl = hasCurve ? computeArrowControlPoint(node.start, node.end, curveOffset) : node.start;

  const tangentX = node.end.x - ctrl.x;
  const tangentY = node.end.y - ctrl.y;
  const angle = Math.atan2(tangentY, tangentX);

  const headLength = Math.max(11, node.strokeWidth * 3.8);
  const headSpread = Math.PI / 6.5;

  const tip = node.end;
  const leftWing: Point = {
    x: tip.x - headLength * Math.cos(angle - headSpread),
    y: tip.y - headLength * Math.sin(angle - headSpread),
  };
  const rightWing: Point = {
    x: tip.x - headLength * Math.cos(angle + headSpread),
    y: tip.y - headLength * Math.sin(angle + headSpread),
  };

  // Pull the shaft end back slightly inside the arrowhead base
  const shaftPullback = Math.min(dist * 0.45, headLength * 0.65);
  const shaftEnd: Point = {
    x: tip.x - shaftPullback * Math.cos(angle),
    y: tip.y - shaftPullback * Math.sin(angle),
  };

  return { hasCurve, ctrl, tip, leftWing, rightWing, shaftEnd };
}

function drawArrowNode(ctx: CanvasRenderingContext2D, node: ArrowAnnotationNode): void {
  const geometry = computeArrowHeadGeometry(node);
  if (!geometry) return;

  const ink = getInkSpec(node.ink);
  const { hasCurve, ctrl, tip, leftWing, rightWing, shaftEnd } = geometry;

  const traceShaft = () => {
    ctx.beginPath();
    ctx.moveTo(node.start.x, node.start.y);
    if (hasCurve) {
      ctx.quadraticCurveTo(ctrl.x, ctrl.y, shaftEnd.x, shaftEnd.y);
    } else {
      ctx.lineTo(shaftEnd.x, shaftEnd.y);
    }
  };

  const traceHead = () => {
    ctx.beginPath();
    ctx.moveTo(tip.x, tip.y);
    ctx.lineTo(leftWing.x, leftWing.y);
    ctx.lineTo(rightWing.x, rightWing.y);
    ctx.closePath();
  };

  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  if (node.halo) {
    traceShaft();
    ctx.strokeStyle = ink.halo;
    ctx.lineWidth = node.strokeWidth + 2;
    ctx.stroke();

    traceHead();
    ctx.strokeStyle = ink.halo;
    ctx.lineWidth = 2.5;
    ctx.stroke();
  }

  traceShaft();
  ctx.strokeStyle = ink.hex;
  ctx.lineWidth = node.strokeWidth;
  ctx.stroke();

  traceHead();
  ctx.fillStyle = ink.hex;
  ctx.fill();
  ctx.restore();
}

function traceSmoothPolyline(ctx: CanvasRenderingContext2D, points: readonly Point[]): void {
  const first = points[0];
  if (!first) return;
  ctx.beginPath();
  ctx.moveTo(first.x, first.y);
  if (points.length === 1) {
    ctx.lineTo(first.x + 0.1, first.y + 0.1);
    return;
  }
  if (points.length === 2) {
    const second = points[1];
    if (second) ctx.lineTo(second.x, second.y);
    return;
  }
  for (let i = 1; i < points.length - 1; i += 1) {
    const curr = points[i];
    const next = points[i + 1];
    if (!curr || !next) continue;
    const midX = (curr.x + next.x) / 2;
    const midY = (curr.y + next.y) / 2;
    ctx.quadraticCurveTo(curr.x, curr.y, midX, midY);
  }
  const last = points[points.length - 1];
  if (last) ctx.lineTo(last.x, last.y);
}

function drawFreehandNode(ctx: CanvasRenderingContext2D, node: FreehandAnnotationNode): void {
  if (node.points.length === 0) return;
  const ink = getInkSpec(node.ink);

  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  traceSmoothPolyline(ctx, node.points);

  if (node.highlighter) {
    ctx.globalCompositeOperation = "multiply";
    ctx.globalAlpha = 0.36;
    ctx.strokeStyle = ink.hex;
    ctx.lineWidth = Math.max(16, node.strokeWidth * 4.5);
    ctx.stroke();
    ctx.restore();
    return;
  }

  if (node.halo) {
    ctx.strokeStyle = ink.halo;
    ctx.lineWidth = node.strokeWidth + 2;
    ctx.stroke();
  }
  ctx.strokeStyle = ink.hex;
  ctx.lineWidth = node.strokeWidth;
  ctx.stroke();
  ctx.restore();
}

function drawStepNode(ctx: CanvasRenderingContext2D, node: StepCounterAnnotationNode): void {
  const ink = getInkSpec(node.ink);
  const { x, y } = node.position;

  ctx.save();
  if (node.halo) {
    ctx.beginPath();
    ctx.arc(x, y, STEP_RADIUS + 1, 0, Math.PI * 2);
    ctx.strokeStyle = ink.halo;
    ctx.lineWidth = 2;
    ctx.stroke();
  }

  ctx.beginPath();
  ctx.arc(x, y, STEP_RADIUS, 0, Math.PI * 2);
  ctx.fillStyle = ink.hex;
  ctx.fill();

  ctx.font = `700 12px ${TEXT_MONO_FONT_STACK}`;
  ctx.fillStyle = ink.fg;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(String(node.stepNumber), x, y + 0.5);
  ctx.restore();
}

function drawTextNode(ctx: CanvasRenderingContext2D, node: TextAnnotationNode): void {
  if (!node.text.trim()) return;
  const ink = getInkSpec(node.ink);
  const lines = node.text.split("\n");
  const typography = getTextTypographySpec(node.fontFamily, node.fontSize);
  const resolvedBg = resolveTextBackground(node.ink, node.withPill, node.background);
  const hasPill = resolvedBg !== "none";
  const surface = getTextSurfaceSpec(node.ink, hasPill, resolvedBg);

  ctx.save();
  ctx.font = typography.canvasFont;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";

  const visualBounds = computeTextVisualBounds({
    position: node.position,
    lines,
    fontFamily: node.fontFamily,
    fontSize: node.fontSize,
    withPill: hasPill,
    measureLine: (line) => ctx.measureText(line).width,
  });

  const { x, y } = node.position;
  const { lineHeight } = typography;

  if (hasPill) {
    traceRoundedRect(
      ctx,
      visualBounds.x,
      visualBounds.y,
      visualBounds.width,
      visualBounds.height,
      TEXT_PILL_RADIUS,
    );
    ctx.fillStyle = surface.backgroundColor;
    ctx.fill();
    ctx.strokeStyle = surface.borderColor;
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.fillStyle = surface.textColor;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      ctx.fillText(line, x, y + i * lineHeight + lineHeight / 2);
    }
  } else {
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const ly = y + i * lineHeight + lineHeight / 2;
      if (node.halo) {
        ctx.strokeStyle = ink.halo;
        ctx.lineWidth = 3;
        ctx.lineJoin = "round";
        ctx.strokeText(line, x, ly);
      }
      ctx.fillStyle = surface.textColor;
      ctx.fillText(line, x, ly);
    }
  }
  ctx.restore();
}

function drawCutoutSeams(ctx: CanvasRenderingContext2D, cutout: CutoutLayout): void {
  const { effectiveWidth, effectiveHeight, seamsX, seamsY } = cutout;
  if (seamsX.length === 0 && seamsY.length === 0) return;

  for (const seam of seamsY) {
    if (seam.style === "clean") continue;
    const y = seam.position;
    ctx.save();
    if (seam.style === "line") {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(effectiveWidth, y);
      ctx.strokeStyle = "rgba(0, 0, 0, 0.32)";
      ctx.lineWidth = 1.5;
      ctx.stroke();

      ctx.beginPath();
      ctx.setLineDash([5, 4]);
      ctx.moveTo(0, y);
      ctx.lineTo(effectiveWidth, y);
      ctx.strokeStyle = "rgba(255, 255, 255, 0.8)";
      ctx.lineWidth = 1;
      ctx.stroke();
    } else {
      const step = 12;
      const amp = 3;
      const traceZigzag = () => {
        ctx.beginPath();
        ctx.moveTo(0, y);
        let dir = 1;
        for (let x = step / 2; x < effectiveWidth; x += step) {
          ctx.lineTo(x, y + amp * dir);
          ctx.lineTo(Math.min(effectiveWidth, x + step / 2), y);
          dir *= -1;
        }
        ctx.lineTo(effectiveWidth, y);
      };
      ctx.shadowColor = "rgba(0, 0, 0, 0.28)";
      ctx.shadowBlur = 3;
      ctx.shadowOffsetY = 1;
      traceZigzag();
      ctx.strokeStyle = "rgba(255, 255, 255, 0.9)";
      ctx.lineWidth = 1.6;
      ctx.lineJoin = "round";
      ctx.stroke();

      ctx.shadowColor = "transparent";
      traceZigzag();
      ctx.strokeStyle = "rgba(23, 23, 23, 0.28)";
      ctx.lineWidth = 0.8;
      ctx.stroke();
    }
    ctx.restore();
  }

  for (const seam of seamsX) {
    if (seam.style === "clean") continue;
    const x = seam.position;
    ctx.save();
    if (seam.style === "line") {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, effectiveHeight);
      ctx.strokeStyle = "rgba(0, 0, 0, 0.32)";
      ctx.lineWidth = 1.5;
      ctx.stroke();

      ctx.beginPath();
      ctx.setLineDash([5, 4]);
      ctx.moveTo(x, 0);
      ctx.lineTo(x, effectiveHeight);
      ctx.strokeStyle = "rgba(255, 255, 255, 0.8)";
      ctx.lineWidth = 1;
      ctx.stroke();
    } else {
      const step = 12;
      const amp = 3;
      const traceZigzag = () => {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        let dir = 1;
        for (let y = step / 2; y < effectiveHeight; y += step) {
          ctx.lineTo(x + amp * dir, y);
          ctx.lineTo(x, Math.min(effectiveHeight, y + step / 2));
          dir *= -1;
        }
        ctx.lineTo(x, effectiveHeight);
      };
      ctx.shadowColor = "rgba(0, 0, 0, 0.28)";
      ctx.shadowBlur = 3;
      ctx.shadowOffsetX = 1;
      traceZigzag();
      ctx.strokeStyle = "rgba(255, 255, 255, 0.9)";
      ctx.lineWidth = 1.6;
      ctx.lineJoin = "round";
      ctx.stroke();

      ctx.shadowColor = "transparent";
      traceZigzag();
      ctx.strokeStyle = "rgba(23, 23, 23, 0.28)";
      ctx.lineWidth = 0.8;
      ctx.stroke();
    }
    ctx.restore();
  }
}

function traceLoupePath(
  ctx: CanvasRenderingContext2D,
  rect: Rect,
  shape: LoupeAnnotationNode["shape"],
): void {
  if (shape === "circle") {
    ctx.beginPath();
    ctx.ellipse(
      rect.x + rect.width / 2,
      rect.y + rect.height / 2,
      Math.max(1, rect.width / 2),
      Math.max(1, rect.height / 2),
      0,
      0,
      Math.PI * 2,
    );
    ctx.closePath();
    return;
  }
  const radius = Math.min(16, rect.width * 0.18, rect.height * 0.18);
  traceRoundedRect(ctx, rect.x, rect.y, rect.width, rect.height, radius);
}

function drawLoupeNode(
  ctx: CanvasRenderingContext2D,
  sourceImage: HTMLImageElement | ImageBitmap | HTMLCanvasElement,
  doc: SnapDocument,
  node: LoupeAnnotationNode,
  scale: number,
  renderMeta: {
    readonly imageOffsetX: number;
    readonly imageOffsetY: number;
    readonly originX: number;
    readonly originY: number;
    readonly allRedactNodes: readonly RedactAnnotationNode[];
    readonly drawnRedactIds: ReadonlySet<string>;
  },
): void {
  const rect = normalizeRect(node.rect);
  if (rect.width < 8 || rect.height < 8) return;

  const mag = clampNumber(node.magnification || 2, 1.5, 4);
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  const sampleW = rect.width / mag;
  const sampleH = rect.height / mag;
  const sampleX = cx - sampleW / 2;
  const sampleY = cy - sampleH / 2;

  // Clamp sample region strictly to visible crop / cutout bounds so cropped-out pixels never leak
  const crop = getEffectiveCropRect(doc);
  const sx0 = clampNumber(sampleX, crop.x, crop.x + crop.width);
  const sy0 = clampNumber(sampleY, crop.y, crop.y + crop.height);
  const sx1 = clampNumber(sampleX + sampleW, sx0, crop.x + crop.width);
  const sy1 = clampNumber(sampleY + sampleH, sy0, crop.y + crop.height);
  const sw = sx1 - sx0;
  const sh = sy1 - sy0;
  const clampedSampleRect: Rect = { x: sx0, y: sy0, width: sw, height: sh };

  const overlappingRedacts =
    sw >= 0.5 && sh >= 0.5 && renderMeta.allRedactNodes.length > 0
      ? renderMeta.allRedactNodes.filter((r) =>
          rectsOverlap(normalizeRect(r.rect), clampedSampleRect),
        )
      : [];
  const intersectsRedact = overlappingRedacts.length > 0;

  // Snapshot underlying canvas BEFORE painting the Loupe's #111113 fill/shadow so prior redactions
  // are preserved instead of sampling black void, and apply any not-yet-drawn overlapping redacts
  // onto the snapshot so secrets never leak regardless of nodeOrder.
  let redactedSnapshot: {
    readonly canvas: HTMLCanvasElement;
    readonly dstX: number;
    readonly dstY: number;
    readonly dstW: number;
    readonly dstH: number;
  } | null = null;

  if (intersectsRedact && sw >= 0.5 && sh >= 0.5 && typeof document !== "undefined") {
    const safeScale = Math.max(1e-6, scale);
    const rawCanvasX0 = (sx0 - renderMeta.originX + renderMeta.imageOffsetX) * safeScale;
    const rawCanvasY0 = (sy0 - renderMeta.originY + renderMeta.imageOffsetY) * safeScale;
    const rawCanvasX1 = (sx1 - renderMeta.originX + renderMeta.imageOffsetX) * safeScale;
    const rawCanvasY1 = (sy1 - renderMeta.originY + renderMeta.imageOffsetY) * safeScale;
    const cSx0 = clampNumber(rawCanvasX0, 0, ctx.canvas.width);
    const cSy0 = clampNumber(rawCanvasY0, 0, ctx.canvas.height);
    const cSx1 = clampNumber(rawCanvasX1, cSx0, ctx.canvas.width);
    const cSy1 = clampNumber(rawCanvasY1, cSy0, ctx.canvas.height);
    const cSw = cSx1 - cSx0;
    const cSh = cSy1 - cSy0;
    if (cSw > 0 && cSh > 0) {
      const snapCanvas = document.createElement("canvas");
      snapCanvas.width = Math.max(1, Math.ceil(cSw));
      snapCanvas.height = Math.max(1, Math.ceil(cSh));
      const snapCtx = snapCanvas.getContext("2d");
      if (snapCtx) {
        snapCtx.drawImage(
          ctx.canvas,
          cSx0,
          cSy0,
          cSw,
          cSh,
          0,
          0,
          snapCanvas.width,
          snapCanvas.height,
        );

        const pendingRedacts = overlappingRedacts.filter(
          (redactNode) => !renderMeta.drawnRedactIds.has(redactNode.id),
        );
        const clampedLogicalX0 = renderMeta.originX - renderMeta.imageOffsetX + cSx0 / safeScale;
        const clampedLogicalY0 = renderMeta.originY - renderMeta.imageOffsetY + cSy0 / safeScale;
        const clampedLogicalW = cSw / safeScale;
        const clampedLogicalH = cSh / safeScale;

        if (pendingRedacts.length > 0 && clampedLogicalW > 0 && clampedLogicalH > 0) {
          snapCtx.save();
          snapCtx.scale(snapCanvas.width / clampedLogicalW, snapCanvas.height / clampedLogicalH);
          snapCtx.translate(-clampedLogicalX0, -clampedLogicalY0);
          for (const redactNode of pendingRedacts) {
            drawRedactNode(snapCtx, sourceImage, doc, redactNode, scale);
          }
          snapCtx.restore();
        }

        redactedSnapshot = {
          canvas: snapCanvas,
          dstX: rect.x + (clampedLogicalX0 - sampleX) * mag,
          dstY: rect.y + (clampedLogicalY0 - sampleY) * mag,
          dstW: clampedLogicalW * mag,
          dstH: clampedLogicalH * mag,
        };
      }
    }
  }

  const ink = getInkSpec(node.ink);
  const borderWidth = Math.max(2, node.strokeWidth);

  // 1. Subtle drop shadow under lens
  ctx.save();
  ctx.shadowColor = "rgba(0, 0, 0, 0.36)";
  ctx.shadowBlur = 16;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 6;
  traceLoupePath(ctx, rect, node.shape);
  ctx.fillStyle = "#111113";
  ctx.fill();
  ctx.restore();

  // 2. Clipped magnified content
  ctx.save();
  traceLoupePath(ctx, rect, node.shape);
  ctx.clip();
  ctx.fillStyle = "#111113";
  ctx.fillRect(rect.x, rect.y, rect.width, rect.height);

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  if (intersectsRedact) {
    if (redactedSnapshot) {
      ctx.drawImage(
        redactedSnapshot.canvas,
        0,
        0,
        redactedSnapshot.canvas.width,
        redactedSnapshot.canvas.height,
        redactedSnapshot.dstX,
        redactedSnapshot.dstY,
        redactedSnapshot.dstW,
        redactedSnapshot.dstH,
      );
    }
  } else if (sw >= 0.5 && sh >= 0.5) {
    const imgDim = getSourceImageDimensions(sourceImage);
    const ratioX = imgDim.width / Math.max(1, doc.source.width);
    const ratioY = imgDim.height / Math.max(1, doc.source.height);
    const dstX = rect.x + (sx0 - sampleX) * mag;
    const dstY = rect.y + (sy0 - sampleY) * mag;
    const dstW = sw * mag;
    const dstH = sh * mag;
    ctx.drawImage(
      sourceImage,
      sx0 * ratioX,
      sy0 * ratioY,
      Math.max(1, sw * ratioX),
      Math.max(1, sh * ratioY),
      dstX,
      dstY,
      dstW,
      dstH,
    );
  }
  ctx.restore();

  // 3. Outer rim (with optional auto-halo contrast ring)
  ctx.save();
  if (node.halo) {
    traceLoupePath(ctx, rect, node.shape);
    ctx.strokeStyle = ink.halo;
    ctx.lineWidth = borderWidth + 2.5;
    ctx.stroke();
  }
  traceLoupePath(ctx, rect, node.shape);
  ctx.strokeStyle = ink.hex;
  ctx.lineWidth = borderWidth;
  ctx.stroke();
  ctx.restore();
}

function drawImageOverlayNode(
  ctx: CanvasRenderingContext2D,
  node: ImageOverlayAnnotationNode,
  scale: number,
  onOverlayImageLoad?: () => void,
): void {
  const rect = normalizeRect(node.rect);
  if (rect.width < 2 || rect.height < 2) return;

  const img = getCachedOverlayImage(node.dataUrl, onOverlayImageLoad);
  const opacity = clampNumber(node.opacity ?? 1, 0.05, 1);
  const radius = Math.max(0, node.borderRadius || 0);

  ctx.save();
  ctx.globalAlpha = opacity;

  if (!img) {
    traceRoundedRect(ctx, rect.x, rect.y, rect.width, rect.height, radius);
    ctx.fillStyle = "rgba(128, 128, 136, 0.16)";
    ctx.fill();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = "rgba(128, 128, 136, 0.5)";
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();
    return;
  }

  if (node.shadow && typeof document !== "undefined") {
    const offScale = Math.min(4, Math.max(1, scale));
    const maxDim = Math.max(1, rect.width, rect.height);
    const clampedScale = Math.min(offScale, 4096 / maxDim);
    const offW = Math.max(1, Math.round(rect.width * clampedScale));
    const offH = Math.max(1, Math.round(rect.height * clampedScale));
    const offCanvas = document.createElement("canvas");
    offCanvas.width = offW;
    offCanvas.height = offH;
    const offCtx = offCanvas.getContext("2d");
    if (offCtx) {
      offCtx.save();
      offCtx.scale(offW / rect.width, offH / rect.height);
      if (radius > 0) {
        traceRoundedRect(offCtx, 0, 0, rect.width, rect.height, radius);
        offCtx.clip();
      }
      offCtx.imageSmoothingEnabled = true;
      offCtx.imageSmoothingQuality = "high";
      offCtx.drawImage(img, 0, 0, rect.width, rect.height);
      offCtx.restore();

      ctx.shadowColor = "rgba(0, 0, 0, 0.28)";
      ctx.shadowBlur = 16;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 6;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(offCanvas, 0, 0, offW, offH, rect.x, rect.y, rect.width, rect.height);
      ctx.restore();
      return;
    }
  }

  ctx.save();
  traceRoundedRect(ctx, rect.x, rect.y, rect.width, rect.height, radius);
  ctx.clip();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, rect.x, rect.y, rect.width, rect.height);
  ctx.restore();

  ctx.restore();
}

function drawSceneNode(
  ctx: CanvasRenderingContext2D,
  image: HTMLImageElement | ImageBitmap | HTMLCanvasElement,
  doc: SnapDocument,
  node: AnnotationNode,
  scale: number,
  renderMeta: {
    readonly imageOffsetX: number;
    readonly imageOffsetY: number;
    readonly originX: number;
    readonly originY: number;
    readonly allRedactNodes: readonly RedactAnnotationNode[];
    readonly drawnRedactIds: Set<string>;
    readonly onOverlayImageLoad?: () => void;
  },
): void {
  switch (node.type) {
    case "redact":
      drawRedactNode(ctx, image, doc, node, scale);
      renderMeta.drawnRedactIds.add(node.id);
      break;
    case "rect":
      drawRectNode(ctx, node);
      break;
    case "ellipse":
      drawEllipseNode(ctx, node);
      break;
    case "line":
      drawLineNode(ctx, node);
      break;
    case "arrow":
      drawArrowNode(ctx, node);
      break;
    case "freehand":
      drawFreehandNode(ctx, node);
      break;
    case "step":
      drawStepNode(ctx, node);
      break;
    case "text":
      drawTextNode(ctx, node);
      break;
    case "loupe":
      drawLoupeNode(ctx, image, doc, node, scale, renderMeta);
      break;
    case "image":
      drawImageOverlayNode(ctx, node, scale, renderMeta.onOverlayImageLoad);
      break;
    default:
      break;
  }
}

export function renderDocumentToCanvas(
  ctx: CanvasRenderingContext2D,
  image: HTMLImageElement | ImageBitmap,
  doc: SnapDocument,
  targetScale: number,
  options?: {
    readonly includeBackdrop?: boolean;
    readonly layers?: SceneRenderLayers;
    readonly onOverlayImageLoad?: () => void;
  },
): void {
  const includeBackdrop = options?.includeBackdrop ?? true;
  const scale = targetScale > 0 ? targetScale : 1;
  const crop = getEffectiveCropRect(doc);
  const cutoutLayout = computeCutoutLayout(crop, doc.cutouts);
  const cutoutsActive =
    (doc.cutouts?.length ?? 0) > 0 &&
    (cutoutLayout.effectiveWidth !== crop.width ||
      cutoutLayout.effectiveHeight !== crop.height ||
      cutoutLayout.seamsX.length > 0 ||
      cutoutLayout.seamsY.length > 0);
  const layout = computeBackdropLayout(doc, includeBackdrop);
  const isFramed = includeBackdrop && doc.backdrop.preset !== "none";
  const isLightBackdrop = doc.backdrop.preset === "light-card";

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);

  ctx.save();
  ctx.scale(scale, scale);

  // 1. Presentation Frame backdrop
  if (isFramed) {
    traceRoundedRect(ctx, 0, 0, layout.canvasWidth, layout.canvasHeight, doc.backdrop.outerRadius);
    ctx.fillStyle = doc.backdrop.background;
    ctx.fill();

    // Subtle outer hairline border
    ctx.strokeStyle = isLightBackdrop ? "rgba(23, 23, 23, 0.08)" : "rgba(255, 255, 255, 0.08)";
    ctx.lineWidth = 1;
    ctx.stroke();

    // Drop shadow behind inner screenshot card
    if (doc.backdrop.shadow) {
      ctx.save();
      ctx.shadowColor = isLightBackdrop ? "rgba(0, 0, 0, 0.16)" : "rgba(0, 0, 0, 0.45)";
      ctx.shadowBlur = 24;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 10;
      traceRoundedRect(
        ctx,
        layout.imageOffsetX,
        layout.imageOffsetY,
        layout.cropWidth,
        layout.cropHeight,
        doc.backdrop.innerRadius,
      );
      ctx.fillStyle = isLightBackdrop ? "#ffffff" : "#000000";
      ctx.fill();
      ctx.restore();
    }
  }

  // 2. Clipped inner screenshot + redactions + spotlights + vector annotations
  ctx.save();
  if (isFramed && doc.backdrop.innerRadius > 0) {
    traceRoundedRect(
      ctx,
      layout.imageOffsetX,
      layout.imageOffsetY,
      layout.cropWidth,
      layout.cropHeight,
      doc.backdrop.innerRadius,
    );
  } else {
    ctx.beginPath();
    ctx.rect(layout.imageOffsetX, layout.imageOffsetY, layout.cropWidth, layout.cropHeight);
  }
  ctx.clip();

  const imgDim = getSourceImageDimensions(image);
  const ratioX = imgDim.width / Math.max(1, doc.source.width);
  const ratioY = imgDim.height / Math.max(1, doc.source.height);
  const rawLayers = options?.layers ?? partitionSceneRenderLayers(doc);
  const allRawRedactNodes: RedactAnnotationNode[] = [];
  for (const id of doc.nodeOrder) {
    const node = doc.nodes[id];
    if (node?.type === "redact") {
      allRawRedactNodes.push(node);
    }
  }

  if (cutoutsActive) {
    ctx.translate(layout.imageOffsetX, layout.imageOffsetY);
    const maxEdge = Math.max(1, cutoutLayout.effectiveWidth, cutoutLayout.effectiveHeight);
    const idealScale = Math.max(scale, ratioX, ratioY);
    const stitchScale = Math.min(4, idealScale, 8192 / maxEdge);
    let drawSource: HTMLImageElement | ImageBitmap | HTMLCanvasElement = image;

    if (typeof document !== "undefined") {
      const stitchedCanvas = document.createElement("canvas");
      stitchedCanvas.width = Math.max(1, Math.round(cutoutLayout.effectiveWidth * stitchScale));
      stitchedCanvas.height = Math.max(1, Math.round(cutoutLayout.effectiveHeight * stitchScale));
      const stitchCtx = stitchedCanvas.getContext("2d");
      if (stitchCtx) {
        stitchCtx.imageSmoothingEnabled = true;
        stitchCtx.imageSmoothingQuality = "high";
        for (const sx of cutoutLayout.slicesX) {
          for (const sy of cutoutLayout.slicesY) {
            const srcW = sx.srcEnd - sx.srcStart;
            const srcH = sy.srcEnd - sy.srcStart;
            const dstW = sx.dstEnd - sx.dstStart;
            const dstH = sy.dstEnd - sy.dstStart;
            if (srcW <= 0 || srcH <= 0 || dstW <= 0 || dstH <= 0) continue;
            stitchCtx.drawImage(
              image,
              sx.srcStart * ratioX,
              sy.srcStart * ratioY,
              Math.max(1, srcW * ratioX),
              Math.max(1, srcH * ratioY),
              sx.dstStart * stitchScale,
              sy.dstStart * stitchScale,
              dstW * stitchScale,
              dstH * stitchScale,
            );
          }
        }
        drawSource = stitchedCanvas;
      }
    }

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    if (drawSource !== image) {
      ctx.drawImage(
        drawSource,
        0,
        0,
        drawSource.width,
        drawSource.height,
        0,
        0,
        cutoutLayout.effectiveWidth,
        cutoutLayout.effectiveHeight,
      );
    } else {
      for (const sx of cutoutLayout.slicesX) {
        for (const sy of cutoutLayout.slicesY) {
          const srcW = sx.srcEnd - sx.srcStart;
          const srcH = sy.srcEnd - sy.srcStart;
          if (srcW <= 0 || srcH <= 0) continue;
          ctx.drawImage(
            image,
            sx.srcStart * ratioX,
            sy.srcStart * ratioY,
            Math.max(1, srcW * ratioX),
            Math.max(1, srcH * ratioY),
            sx.dstStart,
            sy.dstStart,
            sx.dstEnd - sx.dstStart,
            sy.dstEnd - sy.dstStart,
          );
        }
      }
    }

    drawCutoutSeams(ctx, cutoutLayout);

    const effectiveCrop: Rect = {
      x: 0,
      y: 0,
      width: cutoutLayout.effectiveWidth,
      height: cutoutLayout.effectiveHeight,
    };
    const effectiveDoc: SnapDocument = {
      ...doc,
      source: {
        ...doc.source,
        width: cutoutLayout.effectiveWidth,
        height: cutoutLayout.effectiveHeight,
      },
      cropRect: effectiveCrop,
    };
    const renderMeta = {
      imageOffsetX: layout.imageOffsetX,
      imageOffsetY: layout.imageOffsetY,
      originX: 0,
      originY: 0,
      allRedactNodes: allRawRedactNodes.map(
        (node) => mapNodeToCutoutSpace(node, cutoutLayout) as RedactAnnotationNode,
      ),
      drawnRedactIds: new Set<string>(),
      onOverlayImageLoad: options?.onOverlayImageLoad,
    };

    for (const node of rawLayers.preSpotlightNodes) {
      drawSceneNode(
        ctx,
        drawSource,
        effectiveDoc,
        mapNodeToCutoutSpace(node, cutoutLayout),
        scale,
        renderMeta,
      );
    }
    const mappedSpotlights = rawLayers.spotlightNodes.map(
      (node) => mapNodeToCutoutSpace(node, cutoutLayout) as SpotlightAnnotationNode,
    );
    drawSpotlights(ctx, effectiveCrop, mappedSpotlights);
    for (const node of rawLayers.postSpotlightNodes) {
      drawSceneNode(
        ctx,
        drawSource,
        effectiveDoc,
        mapNodeToCutoutSpace(node, cutoutLayout),
        scale,
        renderMeta,
      );
    }
  } else {
    // Translate into source logical coordinate space
    ctx.translate(layout.imageOffsetX - crop.x, layout.imageOffsetY - crop.y);

    // Draw cropped source image at full targetScale resolution
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(
      image,
      crop.x * ratioX,
      crop.y * ratioY,
      Math.max(1, crop.width * ratioX),
      Math.max(1, crop.height * ratioY),
      crop.x,
      crop.y,
      crop.width,
      crop.height,
    );

    const renderMeta = {
      imageOffsetX: layout.imageOffsetX,
      imageOffsetY: layout.imageOffsetY,
      originX: crop.x,
      originY: crop.y,
      allRedactNodes: allRawRedactNodes,
      drawnRedactIds: new Set<string>(),
      onOverlayImageLoad: options?.onOverlayImageLoad,
    };

    // 2a. Leading redactions directly over pixels (dimmed cleanly by spotlights if present)
    for (const node of rawLayers.preSpotlightNodes) {
      drawSceneNode(ctx, image, doc, node, scale, renderMeta);
    }

    // 2b. Spotlight dim scrim with unioned cutouts
    drawSpotlights(ctx, crop, rawLayers.spotlightNodes);

    // 2c. Foreground annotations and subsequent redactions strictly in document draw order
    for (const node of rawLayers.postSpotlightNodes) {
      drawSceneNode(ctx, image, doc, node, scale, renderMeta);
    }
  }

  ctx.restore();

  // 3. Crisp inner frame hairline
  if (isFramed) {
    traceRoundedRect(
      ctx,
      layout.imageOffsetX,
      layout.imageOffsetY,
      layout.cropWidth,
      layout.cropHeight,
      doc.backdrop.innerRadius,
    );
    ctx.strokeStyle = isLightBackdrop ? "rgba(23, 23, 23, 0.1)" : "rgba(255, 255, 255, 0.12)";
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  ctx.restore();
}

export function resolveExportScale(doc: SnapDocument, options: ExportOptions): number {
  const layout = computeBackdropLayout(doc, options.includeBackdrop);
  const baseScale = doc.source.scaleFactor > 0 ? doc.source.scaleFactor : 1;

  if (options.scale === "1x") return 1;
  if (options.scale === "2x") return 2;
  if (options.scale === "original") return baseScale;

  // "ai-1568": clamp longest physical output side to <= 1568px
  const longestLogical = Math.max(1, layout.canvasWidth, layout.canvasHeight);
  const longestAtBase = longestLogical * baseScale;
  if (longestAtBase <= AI_MAX_LONGEST_EDGE) {
    return baseScale;
  }
  return AI_MAX_LONGEST_EDGE / longestLogical;
}

function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error("Failed to encode canvas as PNG"));
        return;
      }
      void blob
        .arrayBuffer()
        .then((buf) => resolve(new Uint8Array(buf)))
        .catch(reject);
    }, "image/png");
  });
}

function renderDocumentToPngBytes(
  image: HTMLImageElement,
  doc: SnapDocument,
  options: ExportOptions & { readonly layers?: SceneRenderLayers },
): Promise<Uint8Array> {
  const layout = computeBackdropLayout(doc, options.includeBackdrop);
  const targetScale = resolveExportScale(doc, options);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(layout.canvasWidth * targetScale));
  canvas.height = Math.max(1, Math.round(layout.canvasHeight * targetScale));

  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Could not acquire 2D canvas context for export");
  }

  renderDocumentToCanvas(ctx, image, doc, targetScale, {
    includeBackdrop: options.includeBackdrop,
    layers: options.layers,
  });

  return canvasToPngBytes(canvas);
}

export async function exportDocumentToPngBytes(
  image: HTMLImageElement,
  doc: SnapDocument,
  options: ExportOptions,
): Promise<Uint8Array> {
  await preloadDocumentOverlayImages(doc);
  return renderDocumentToPngBytes(image, doc, options);
}

/**
 * Renders the raw uncropped image with all redact nodes (plus any earlier covered annotations
 * and spotlights required to preserve layer order) irreversibly applied in exact visual order.
 */
export async function exportBurnedRawPngBytes(
  image: HTMLImageElement,
  doc: SnapDocument,
  burnedIds: ReadonlySet<string> = collectBurnInNodeIds(doc, getAnnotationNodeBounds),
): Promise<Uint8Array> {
  await preloadDocumentOverlayImages(doc);
  const { preSpotlightNodes, spotlightNodes, postSpotlightNodes } = partitionSceneRenderLayers(doc);
  const burnedLayers: SceneRenderLayers = {
    preSpotlightNodes: preSpotlightNodes.filter((node) => burnedIds.has(node.id)),
    spotlightNodes: spotlightNodes.filter((node) => burnedIds.has(node.id)),
    postSpotlightNodes: postSpotlightNodes.filter((node) => burnedIds.has(node.id)),
  };

  const rawOnlyDoc: SnapDocument = {
    ...doc,
    cropRect: { x: 0, y: 0, width: doc.source.width, height: doc.source.height },
    backdrop: FRAME_PRESETS.none,
    cutouts: [],
  };

  return renderDocumentToPngBytes(image, rawOnlyDoc, {
    scale: "original",
    includeBackdrop: false,
    layers: burnedLayers,
  });
}

/**
 * Computes approximate logical bounding box of an annotation node for selection
 * hit-testing and visual selection outlines in AnnotationCanvas.
 */
let cachedMeasureCtx: CanvasRenderingContext2D | null | undefined;

function measureTextLineWidth(line: string, node: TextAnnotationNode): number {
  if (line.length === 0) return 0;
  if (typeof document !== "undefined") {
    if (cachedMeasureCtx === undefined) {
      cachedMeasureCtx = document.createElement("canvas").getContext("2d");
    }
    if (cachedMeasureCtx) {
      cachedMeasureCtx.font = getTextTypographySpec(node.fontFamily, node.fontSize).canvasFont;
      const measured = cachedMeasureCtx.measureText(line).width;
      if (Number.isFinite(measured) && measured > 0) {
        return measured;
      }
    }
  }
  return estimateTextLineWidthFallback(line, node.fontSize);
}

export function getAnnotationNodeBounds(node: AnnotationNode): Rect {
  switch (node.type) {
    case "rect":
    case "ellipse":
    case "loupe": {
      const base = normalizeRect(node.rect);
      const pad = (Math.max(0, node.strokeWidth) + (node.halo ? 2 : 0)) / 2;
      return {
        x: base.x - pad,
        y: base.y - pad,
        width: base.width + pad * 2,
        height: base.height + pad * 2,
      };
    }
    case "redact":
    case "spotlight":
    case "image":
      return normalizeRect(node.rect);
    case "line": {
      const pad = Math.max(6, (Math.max(0, node.strokeWidth) + (node.halo ? 2 : 0)) / 2);
      return computeArrowBounds(node.start, node.end, 0, pad);
    }
    case "arrow": {
      const shaftPad = Math.max(6, (Math.max(0, node.strokeWidth) + (node.halo ? 2 : 0)) / 2);
      const shaftBounds = computeArrowBounds(node.start, node.end, node.curveOffset ?? 0, shaftPad);
      const head = computeArrowHeadGeometry(node);
      if (!head) return shaftBounds;

      const headPad = node.halo ? 1.25 : 0;
      const minX = Math.min(
        shaftBounds.x,
        head.tip.x - headPad,
        head.leftWing.x - headPad,
        head.rightWing.x - headPad,
      );
      const minY = Math.min(
        shaftBounds.y,
        head.tip.y - headPad,
        head.leftWing.y - headPad,
        head.rightWing.y - headPad,
      );
      const maxX = Math.max(
        shaftBounds.x + shaftBounds.width,
        head.tip.x + headPad,
        head.leftWing.x + headPad,
        head.rightWing.x + headPad,
      );
      const maxY = Math.max(
        shaftBounds.y + shaftBounds.height,
        head.tip.y + headPad,
        head.leftWing.y + headPad,
        head.rightWing.y + headPad,
      );
      return {
        x: minX,
        y: minY,
        width: maxX - minX,
        height: maxY - minY,
      };
    }
    case "freehand": {
      if (node.points.length === 0) return { x: 0, y: 0, width: 0, height: 0 };
      let minX = Number.POSITIVE_INFINITY;
      let minY = Number.POSITIVE_INFINITY;
      let maxX = Number.NEGATIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      for (const pt of node.points) {
        if (pt.x < minX) minX = pt.x;
        if (pt.y < minY) minY = pt.y;
        if (pt.x > maxX) maxX = pt.x;
        if (pt.y > maxY) maxY = pt.y;
      }
      const stroke = Math.max(0, node.strokeWidth);
      const pad = node.highlighter ? Math.max(8, stroke * 2.25) : stroke + 4;
      return {
        x: minX - pad,
        y: minY - pad,
        width: Math.max(12, maxX - minX + pad * 2),
        height: Math.max(12, maxY - minY + pad * 2),
      };
    }
    case "step": {
      const r = STEP_RADIUS + (node.halo ? 2 : 0);
      return {
        x: node.position.x - r,
        y: node.position.y - r,
        width: r * 2,
        height: r * 2,
      };
    }
    case "text": {
      const hasPill = resolveTextBackground(node.ink, node.withPill, node.background) !== "none";
      return computeTextVisualBounds({
        position: node.position,
        lines: node.text.split("\n"),
        fontFamily: node.fontFamily,
        fontSize: node.fontSize,
        withPill: hasPill,
        measureLine: (line) => measureTextLineWidth(line, node),
      });
    }
  }
}

export function translateAnnotationNode(
  node: AnnotationNode,
  dx: number,
  dy: number,
): AnnotationNode {
  switch (node.type) {
    case "rect":
    case "ellipse":
    case "redact":
    case "spotlight":
    case "loupe":
    case "image":
      return {
        ...node,
        rect: {
          ...node.rect,
          x: Math.round(node.rect.x + dx),
          y: Math.round(node.rect.y + dy),
        },
      };
    case "line":
    case "arrow":
      return translateVectorNode(node, dx, dy);
    case "freehand":
      return {
        ...node,
        points: node.points.map((pt) => ({ x: pt.x + dx, y: pt.y + dy })),
      };
    case "step":
    case "text":
      return {
        ...node,
        position: {
          x: Math.round(node.position.x + dx),
          y: Math.round(node.position.y + dy),
        },
      };
  }
}
