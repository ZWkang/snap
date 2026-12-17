import type { Point, Rect } from "./geometry";

export type InkTokenId =
  | "crimson"
  | "amber"
  | "emerald"
  | "cobalt"
  | "violet"
  | "obsidian"
  | "chalk";

export interface InkSpec {
  readonly id: InkTokenId;
  readonly label: string;
  readonly hex: string;
  readonly halo: string;
  readonly fg: string;
}

export const ANNOTATION_INKS: readonly InkSpec[] = [
  {
    id: "crimson",
    label: "Crimson",
    hex: "#e5484d",
    halo: "rgba(17, 17, 19, 0.62)",
    fg: "#ffffff",
  },
  { id: "amber", label: "Amber", hex: "#f59e0b", halo: "rgba(17, 17, 19, 0.62)", fg: "#171717" },
  {
    id: "emerald",
    label: "Emerald",
    hex: "#10b981",
    halo: "rgba(17, 17, 19, 0.62)",
    fg: "#ffffff",
  },
  { id: "cobalt", label: "Cobalt", hex: "#2563eb", halo: "rgba(17, 17, 19, 0.62)", fg: "#ffffff" },
  { id: "violet", label: "Violet", hex: "#8b5cf6", halo: "rgba(17, 17, 19, 0.62)", fg: "#ffffff" },
  {
    id: "obsidian",
    label: "Obsidian",
    hex: "#171717",
    halo: "rgba(250, 250, 250, 0.88)",
    fg: "#ffffff",
  },
  { id: "chalk", label: "Chalk", hex: "#fafafa", halo: "rgba(17, 17, 19, 0.72)", fg: "#171717" },
] as const;

export function getInkSpec(id: InkTokenId): InkSpec {
  return ANNOTATION_INKS.find((ink) => ink.id === id) ?? ANNOTATION_INKS[0]!;
}

export type FramePresetId = "none" | "pr-compact" | "presentation-16-9" | "light-card";

export interface BackdropSpec {
  readonly preset: FramePresetId;
  readonly padding: number;
  readonly outerRadius: number;
  readonly innerRadius: number;
  readonly background: string;
  readonly shadow: boolean;
}

export const FRAME_PRESETS: Readonly<Record<FramePresetId, BackdropSpec>> = {
  none: {
    preset: "none",
    padding: 0,
    outerRadius: 0,
    innerRadius: 0,
    background: "transparent",
    shadow: false,
  },
  "pr-compact": {
    preset: "pr-compact",
    padding: 24,
    outerRadius: 14,
    innerRadius: 8,
    background: "#141416",
    shadow: true,
  },
  "presentation-16-9": {
    preset: "presentation-16-9",
    padding: 40,
    outerRadius: 16,
    innerRadius: 10,
    background: "#0a0a0a",
    shadow: true,
  },
  "light-card": {
    preset: "light-card",
    padding: 28,
    outerRadius: 14,
    innerRadius: 8,
    background: "#f4f4f5",
    shadow: true,
  },
};

export interface BaseNode {
  readonly id: string;
  readonly ink: InkTokenId;
  readonly strokeWidth: number;
  readonly halo: boolean;
}

export interface RectAnnotationNode extends BaseNode {
  readonly type: "rect";
  readonly rect: Rect;
  readonly radius: number;
  readonly fillOpacity: number;
}

export interface EllipseAnnotationNode extends BaseNode {
  readonly type: "ellipse";
  readonly rect: Rect;
}

export interface LineAnnotationNode extends BaseNode {
  readonly type: "line";
  readonly start: Point;
  readonly end: Point;
}

export interface ArrowAnnotationNode extends BaseNode {
  readonly type: "arrow";
  readonly start: Point;
  readonly end: Point;
  readonly curveOffset?: number;
}

export interface FreehandAnnotationNode extends BaseNode {
  readonly type: "freehand";
  readonly points: readonly Point[];
  readonly highlighter: boolean;
}

export type TextBackgroundTokenId = "none" | InkTokenId;

export interface TextAnnotationNode extends BaseNode {
  readonly type: "text";
  readonly position: Point;
  readonly text: string;
  readonly fontSize: number;
  readonly fontFamily: "sans" | "mono";
  readonly withPill: boolean;
  readonly background?: TextBackgroundTokenId;
}

export interface StepCounterAnnotationNode extends BaseNode {
  readonly type: "step";
  readonly position: Point;
  readonly stepNumber: number;
}

export interface RedactAnnotationNode extends BaseNode {
  readonly type: "redact";
  readonly rect: Rect;
  readonly mode: "solid" | "mosaic" | "blur";
  readonly blockSize: number;
  readonly source: "manual" | "auto-privacy";
  readonly label?: string;
}

export interface SpotlightAnnotationNode extends BaseNode {
  readonly type: "spotlight";
  readonly rect: Rect;
  readonly dimOpacity: number;
  readonly radius: number;
}

export type LoupeShape = "circle" | "rounded";

export interface LoupeAnnotationNode extends BaseNode {
  readonly type: "loupe";
  readonly rect: Rect;
  /** Zoom magnification factor inside the lens (1.5 ~ 4.0) */
  readonly magnification: number;
  readonly shape: LoupeShape;
}

export interface ImageOverlayAnnotationNode extends BaseNode {
  readonly type: "image";
  readonly rect: Rect;
  readonly dataUrl: string;
  readonly borderRadius: number;
  readonly opacity: number;
  readonly shadow: boolean;
}

export type CutoutAxis = "horizontal" | "vertical";
export type CutoutSeamStyle = "clean" | "line" | "torn";

export interface CutoutStrip {
  readonly id: string;
  readonly axis: CutoutAxis;
  /** Inclusive source-image start coordinate (y for horizontal, x for vertical) */
  readonly start: number;
  /** Exclusive source-image end coordinate (> start) */
  readonly end: number;
  readonly seamStyle: CutoutSeamStyle;
}

export interface CutoutSlice1D {
  readonly srcStart: number;
  readonly srcEnd: number;
  readonly dstStart: number;
  readonly dstEnd: number;
}

export interface CutoutSeam {
  readonly position: number;
  readonly style: CutoutSeamStyle;
}

export interface CutoutLayout {
  readonly effectiveWidth: number;
  readonly effectiveHeight: number;
  readonly slicesX: readonly CutoutSlice1D[];
  readonly slicesY: readonly CutoutSlice1D[];
  readonly seamsX: readonly CutoutSeam[];
  readonly seamsY: readonly CutoutSeam[];
}

export type AnnotationNode =
  | RectAnnotationNode
  | EllipseAnnotationNode
  | LineAnnotationNode
  | ArrowAnnotationNode
  | FreehandAnnotationNode
  | TextAnnotationNode
  | StepCounterAnnotationNode
  | RedactAnnotationNode
  | SpotlightAnnotationNode
  | LoupeAnnotationNode
  | ImageOverlayAnnotationNode;

export interface SnapDocumentSource {
  readonly width: number;
  readonly height: number;
  readonly scaleFactor: number;
  readonly colorSpace: "srgb" | "display-p3";
  readonly appName?: string;
  readonly windowTitle?: string;
}

export interface SnapDocument {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly createdAt: string;
  readonly source: SnapDocumentSource;
  readonly cropRect: Rect;
  readonly backdrop: BackdropSpec;
  readonly nodes: Readonly<Record<string, AnnotationNode>>;
  readonly nodeOrder: readonly string[];
  readonly cutouts?: readonly CutoutStrip[];
  readonly burnedInRedactions?: boolean;
}

export function createSnapDocument(
  id: string,
  source: SnapDocumentSource,
  createdAt = new Date().toISOString(),
): SnapDocument {
  return {
    schemaVersion: 1,
    id,
    createdAt,
    source,
    cropRect: { x: 0, y: 0, width: source.width, height: source.height },
    backdrop: FRAME_PRESETS.none,
    nodes: {},
    nodeOrder: [],
    burnedInRedactions: false,
  };
}

export function addAnnotationNode(doc: SnapDocument, node: AnnotationNode): SnapDocument {
  return {
    ...doc,
    nodes: { ...doc.nodes, [node.id]: node },
    nodeOrder: doc.nodeOrder.includes(node.id) ? doc.nodeOrder : [...doc.nodeOrder, node.id],
  };
}

export function updateAnnotationNode(
  doc: SnapDocument,
  id: string,
  updater: (node: AnnotationNode) => AnnotationNode,
): SnapDocument {
  const existing = doc.nodes[id];
  if (!existing) return doc;
  return {
    ...doc,
    nodes: { ...doc.nodes, [id]: updater(existing) },
  };
}

export function removeAnnotationNode(doc: SnapDocument, id: string): SnapDocument {
  if (!doc.nodes[id]) return doc;
  const nextNodes: Record<string, AnnotationNode> = {};
  for (const key of Object.keys(doc.nodes)) {
    if (key !== id) {
      const value = doc.nodes[key];
      if (value) nextNodes[key] = value;
    }
  }
  return {
    ...doc,
    nodes: nextNodes,
    nodeOrder: doc.nodeOrder.filter((item) => item !== id),
  };
}

export function nextStepNumber(doc: SnapDocument): number {
  let maxStep = 0;
  for (const id of doc.nodeOrder) {
    const node = doc.nodes[id];
    if (node?.type === "step" && node.stepNumber > maxStep) {
      maxStep = node.stepNumber;
    }
  }
  return maxStep + 1;
}

export function setDocumentBackdrop(doc: SnapDocument, preset: FramePresetId): SnapDocument {
  return {
    ...doc,
    backdrop: FRAME_PRESETS[preset],
  };
}

export function setDocumentCrop(doc: SnapDocument, cropRect: Rect): SnapDocument {
  return {
    ...doc,
    cropRect,
  };
}

export function addCutoutStrip(doc: SnapDocument, strip: CutoutStrip): SnapDocument {
  const start = Math.min(strip.start, strip.end);
  const end = Math.max(strip.start, strip.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end - start < 4) {
    return doc;
  }
  const existing = doc.cutouts ?? [];
  return {
    ...doc,
    cutouts: [...existing, { ...strip, start: Math.round(start), end: Math.round(end) }],
  };
}

export function removeCutoutStrip(doc: SnapDocument, id: string): SnapDocument {
  const existing = doc.cutouts;
  if (!existing || existing.length === 0) return doc;
  const next = existing.filter((s) => s.id !== id);
  if (next.length === existing.length) return doc;
  return {
    ...doc,
    cutouts: next.length > 0 ? next : undefined,
  };
}

export function clearCutoutStrips(doc: SnapDocument): SnapDocument {
  if (!doc.cutouts || doc.cutouts.length === 0) return doc;
  return {
    ...doc,
    cutouts: undefined,
  };
}

const MIN_POST_CUTOUT_EXTENT_PX = 16;

function computeAxisCutoutSlices(
  axisStart: number,
  axisExtent: number,
  strips: readonly CutoutStrip[],
): {
  readonly effectiveExtent: number;
  readonly slices: readonly CutoutSlice1D[];
  readonly seams: readonly CutoutSeam[];
} {
  const safeExtent = Math.max(1, Math.round(axisExtent));
  const axisEnd = axisStart + safeExtent;
  if (strips.length === 0 || safeExtent <= MIN_POST_CUTOUT_EXTENT_PX) {
    return {
      effectiveExtent: safeExtent,
      slices: [{ srcStart: axisStart, srcEnd: axisEnd, dstStart: 0, dstEnd: safeExtent }],
      seams: [],
    };
  }

  const clamped: { start: number; end: number; style: CutoutSeamStyle }[] = [];
  for (const strip of strips) {
    if (!Number.isFinite(strip.start) || !Number.isFinite(strip.end)) continue;
    const s = Math.max(axisStart, Math.min(axisEnd, Math.round(Math.min(strip.start, strip.end))));
    const e = Math.max(axisStart, Math.min(axisEnd, Math.round(Math.max(strip.start, strip.end))));
    if (e - s >= 2) {
      clamped.push({ start: s, end: e, style: strip.seamStyle });
    }
  }
  if (clamped.length === 0) {
    return {
      effectiveExtent: safeExtent,
      slices: [{ srcStart: axisStart, srcEnd: axisEnd, dstStart: 0, dstEnd: safeExtent }],
      seams: [],
    };
  }

  clamped.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: { start: number; end: number; style: CutoutSeamStyle }[] = [];
  for (const item of clamped) {
    const prev = merged[merged.length - 1];
    if (prev && item.start <= prev.end) {
      prev.end = Math.max(prev.end, item.end);
      if (item.style !== "clean") {
        prev.style = item.style;
      }
    } else {
      merged.push({ ...item });
    }
  }

  // Ensure total removed extent leaves at least MIN_POST_CUTOUT_EXTENT_PX remaining
  const maxRemovable = Math.max(0, safeExtent - MIN_POST_CUTOUT_EXTENT_PX);
  let removedSoFar = 0;
  const accepted: { start: number; end: number; style: CutoutSeamStyle }[] = [];
  for (const band of merged) {
    const bandLen = band.end - band.start;
    if (removedSoFar >= maxRemovable) break;
    if (removedSoFar + bandLen <= maxRemovable) {
      accepted.push(band);
      removedSoFar += bandLen;
    } else {
      const allowed = maxRemovable - removedSoFar;
      if (allowed >= 2) {
        accepted.push({ start: band.start, end: band.start + allowed, style: band.style });
        removedSoFar += allowed;
      }
      break;
    }
  }

  const slices: CutoutSlice1D[] = [];
  const seams: CutoutSeam[] = [];
  let cursor = axisStart;
  let dstCursor = 0;

  for (const band of accepted) {
    if (band.start > cursor) {
      const len = band.start - cursor;
      slices.push({
        srcStart: cursor,
        srcEnd: band.start,
        dstStart: dstCursor,
        dstEnd: dstCursor + len,
      });
      dstCursor += len;
    }
    // Emit a seam only between two kept slices (skip leading/trailing edge crops)
    if (band.start > axisStart && band.end < axisEnd) {
      seams.push({ position: dstCursor, style: band.style });
    }
    cursor = band.end;
  }

  if (cursor < axisEnd) {
    const len = axisEnd - cursor;
    slices.push({
      srcStart: cursor,
      srcEnd: axisEnd,
      dstStart: dstCursor,
      dstEnd: dstCursor + len,
    });
    dstCursor += len;
  }

  return {
    effectiveExtent: Math.max(1, dstCursor),
    slices,
    seams,
  };
}

/**
 * Computes kept source->destination slices and seam positions for non-destructive horizontal
 * and vertical cut-out strips inside `cropRect`.
 */
export function computeCutoutLayout(
  cropRect: Rect,
  cutouts?: readonly CutoutStrip[],
): CutoutLayout {
  const safeX = Math.round(cropRect.x);
  const safeY = Math.round(cropRect.y);
  const safeW = Math.max(1, Math.round(cropRect.width));
  const safeH = Math.max(1, Math.round(cropRect.height));
  const list = cutouts ?? [];
  const verticalStrips = list.filter((s) => s.axis === "vertical");
  const horizontalStrips = list.filter((s) => s.axis === "horizontal");

  const xRes = computeAxisCutoutSlices(safeX, safeW, verticalStrips);
  const yRes = computeAxisCutoutSlices(safeY, safeH, horizontalStrips);

  return {
    effectiveWidth: xRes.effectiveExtent,
    effectiveHeight: yRes.effectiveExtent,
    slicesX: xRes.slices,
    slicesY: yRes.slices,
    seamsX: xRes.seams,
    seamsY: yRes.seams,
  };
}

export function mapSourceCoordToCutout(coord: number, slices: readonly CutoutSlice1D[]): number {
  if (slices.length === 0) return coord;
  const first = slices[0]!;
  if (coord <= first.srcStart) {
    return first.dstStart - (first.srcStart - coord);
  }
  for (let i = 0; i < slices.length; i += 1) {
    const s = slices[i]!;
    if (coord >= s.srcStart && coord <= s.srcEnd) {
      return s.dstStart + (coord - s.srcStart);
    }
    const next = slices[i + 1];
    if (next && coord > s.srcEnd && coord < next.srcStart) {
      // Inside a cut-out band -> snap to the seam boundary
      return s.dstEnd;
    }
  }
  const last = slices[slices.length - 1]!;
  return last.dstEnd + (coord - last.srcEnd);
}

export function mapCutoutCoordToSource(coord: number, slices: readonly CutoutSlice1D[]): number {
  if (slices.length === 0) return coord;
  const first = slices[0]!;
  if (coord <= first.dstStart) {
    return first.srcStart - (first.dstStart - coord);
  }
  for (const s of slices) {
    if (coord >= s.dstStart && coord <= s.dstEnd) {
      return s.srcStart + (coord - s.dstStart);
    }
  }
  const last = slices[slices.length - 1]!;
  return last.srcEnd + (coord - last.dstEnd);
}

export interface SceneRenderLayers {
  readonly preSpotlightNodes: readonly AnnotationNode[];
  readonly spotlightNodes: readonly SpotlightAnnotationNode[];
  readonly postSpotlightNodes: readonly AnnotationNode[];
}

/**
 * Partitions nodes into render passes while preserving draw order (`doc.nodeOrder`) across
 * redactions and vector annotations. Leading redactions before the first non-redact annotation
 * stay under the unified spotlight dim scrim; once any vector annotation appears, subsequent
 * redactions and annotations render strictly in draw order above the spotlight scrim.
 */
export function partitionSceneRenderLayers(doc: SnapDocument): SceneRenderLayers {
  const spotlightNodes: SpotlightAnnotationNode[] = [];
  const nonSpotlightNodes: AnnotationNode[] = [];

  for (const id of doc.nodeOrder) {
    const node = doc.nodes[id];
    if (!node) continue;
    if (node.type === "spotlight") {
      spotlightNodes.push(node);
    } else {
      nonSpotlightNodes.push(node);
    }
  }

  const firstVectorIndex = nonSpotlightNodes.findIndex((node) => node.type !== "redact");
  if (firstVectorIndex === -1) {
    return {
      preSpotlightNodes: nonSpotlightNodes,
      spotlightNodes,
      postSpotlightNodes: [],
    };
  }

  return {
    preSpotlightNodes: nonSpotlightNodes.slice(0, firstVectorIndex),
    spotlightNodes,
    postSpotlightNodes: nonSpotlightNodes.slice(firstVectorIndex),
  };
}

/**
 * Returns nodes ordered from topmost interactive hit target to bottommost, matching visual
 * draw-order stacking while keeping redactions inside spotlight cutouts clickable.
 */
export function getHitTestOrder(doc: SnapDocument): readonly AnnotationNode[] {
  const { preSpotlightNodes, spotlightNodes, postSpotlightNodes } = partitionSceneRenderLayers(doc);
  const ordered: AnnotationNode[] = [];
  for (let i = postSpotlightNodes.length - 1; i >= 0; i -= 1) {
    const node = postSpotlightNodes[i];
    if (node) ordered.push(node);
  }
  for (let i = preSpotlightNodes.length - 1; i >= 0; i -= 1) {
    const node = preSpotlightNodes[i];
    if (node) ordered.push(node);
  }
  for (let i = spotlightNodes.length - 1; i >= 0; i -= 1) {
    const node = spotlightNodes[i];
    if (node) ordered.push(node);
  }
  return ordered;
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

function rectsIntersect(a: Rect, b: Rect, margin = 0): boolean {
  const na = normalizeRect(a);
  const nb = normalizeRect(b);
  return (
    na.x - margin < nb.x + nb.width &&
    na.x + na.width + margin > nb.x &&
    na.y - margin < nb.y + nb.height &&
    na.y + na.height + margin > nb.y
  );
}

/**
 * Collects all redact node IDs plus any earlier non-spotlight annotation nodes that transitively
 * overlap a later redaction, and any spotlight nodes when a post-spotlight node is burned, so
 * burning redactions into `raw.png` never flips visual stacking order while leaving unrelated,
 * post-redact, and pre-spotlight-only annotations/spotlights editable.
 */
export function collectBurnInNodeIds(
  doc: SnapDocument,
  getBounds: (node: AnnotationNode) => Rect,
  overlapMargin = 4,
): ReadonlySet<string> {
  const { preSpotlightNodes, spotlightNodes, postSpotlightNodes } = partitionSceneRenderLayers(doc);
  const nonSpotlightNodes = [...preSpotlightNodes, ...postSpotlightNodes];
  const postSpotlightIds = new Set(postSpotlightNodes.map((node) => node.id));

  const burnedIds = new Set<string>();
  const burnedRects: Rect[] = [];
  let hasRenderedPostSpotlightBurn = false;

  for (let i = nonSpotlightNodes.length - 1; i >= 0; i -= 1) {
    const node = nonSpotlightNodes[i];
    if (!node) continue;
    const bounds = normalizeRect(getBounds(node));
    if (node.type === "redact") {
      burnedIds.add(node.id);
      if (bounds.width >= 1 && bounds.height >= 1) {
        burnedRects.push(bounds);
        if (postSpotlightIds.has(node.id)) {
          hasRenderedPostSpotlightBurn = true;
        }
      }
    } else if (burnedRects.some((rect) => rectsIntersect(bounds, rect, overlapMargin))) {
      burnedIds.add(node.id);
      burnedRects.push(bounds);
      if (postSpotlightIds.has(node.id)) {
        hasRenderedPostSpotlightBurn = true;
      }
    }
  }

  if (spotlightNodes.length > 0 && hasRenderedPostSpotlightBurn) {
    for (const spot of spotlightNodes) {
      burnedIds.add(spot.id);
    }
  }

  return burnedIds;
}

export function stripBurnedNodes(doc: SnapDocument, burnedIds: ReadonlySet<string>): SnapDocument {
  if (burnedIds.size === 0) {
    return doc;
  }
  const nextNodes: Record<string, AnnotationNode> = {};
  const nextOrder: string[] = [];
  let strippedAny = false;
  for (const id of doc.nodeOrder) {
    const node = doc.nodes[id];
    if (!node) continue;
    if (burnedIds.has(id)) {
      strippedAny = true;
      continue;
    }
    nextNodes[id] = node;
    nextOrder.push(id);
  }
  if (!strippedAny) {
    return doc;
  }
  return {
    ...doc,
    nodes: nextNodes,
    nodeOrder: nextOrder,
    burnedInRedactions: true,
  };
}
