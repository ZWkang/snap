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

export interface TextAnnotationNode extends BaseNode {
  readonly type: "text";
  readonly position: Point;
  readonly text: string;
  readonly fontSize: number;
  readonly fontFamily: "sans" | "mono";
  readonly withPill: boolean;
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

export type AnnotationNode =
  | RectAnnotationNode
  | EllipseAnnotationNode
  | LineAnnotationNode
  | ArrowAnnotationNode
  | FreehandAnnotationNode
  | TextAnnotationNode
  | StepCounterAnnotationNode
  | RedactAnnotationNode
  | SpotlightAnnotationNode;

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
