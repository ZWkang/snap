import {
  ANNOTATION_INKS,
  type AnnotationNode,
  type InkTokenId,
  type TextBackgroundTokenId,
} from "@snap/core";
import type { StudioTool } from "./AnnotationCanvas";
import {
  getContrastingBackgroundForInk,
  getContrastingInkForBackground,
} from "./text-annotation-layout";

export type RedactMode = "solid" | "mosaic" | "blur";

export const STYLEABLE_STUDIO_TOOLS = [
  "arrow",
  "line",
  "rect",
  "ellipse",
  "freehand",
  "text",
  "highlight",
  "step",
  "spotlight",
  "loupe",
  "blur",
  "redact",
] as const;

export type StyleableStudioTool = (typeof STYLEABLE_STUDIO_TOOLS)[number];

export interface ToolStyleProfile {
  readonly ink: InkTokenId;
  readonly strokeWidth: number;
  readonly halo: boolean;
  readonly redactMode?: RedactMode;
  readonly textBackground?: TextBackgroundTokenId;
}

export type ToolStyleMemory = Readonly<Record<StyleableStudioTool, ToolStyleProfile>>;

export type ToolStylePatch = Partial<ToolStyleProfile>;

export type ToolStyleStorage = Pick<Storage, "getItem" | "setItem">;

export const TOOL_STYLE_STORAGE_KEY = "snap.studio.toolStyles.v1";
export const MIN_STROKE_WIDTH = 1;
export const MAX_STROKE_WIDTH = 16;

const VALID_INK_TOKENS: ReadonlySet<string> = new Set<string>(
  ANNOTATION_INKS.map((spec) => spec.id),
);

const STYLEABLE_TOOL_SET: ReadonlySet<string> = new Set<string>(STYLEABLE_STUDIO_TOOLS);

export const DEFAULT_TOOL_STYLE_PROFILES: ToolStyleMemory = {
  arrow: { ink: "crimson", strokeWidth: 3.5, halo: true },
  line: { ink: "crimson", strokeWidth: 3.5, halo: true },
  rect: { ink: "crimson", strokeWidth: 3.5, halo: true },
  ellipse: { ink: "crimson", strokeWidth: 3.5, halo: true },
  freehand: { ink: "crimson", strokeWidth: 3.5, halo: true },
  text: { ink: "crimson", strokeWidth: 3.5, halo: true, textBackground: "obsidian" },
  highlight: { ink: "amber", strokeWidth: 5, halo: false },
  step: { ink: "crimson", strokeWidth: 3.5, halo: true },
  spotlight: { ink: "obsidian", strokeWidth: 2, halo: false },
  loupe: { ink: "cobalt", strokeWidth: 3.5, halo: true },
  blur: { ink: "obsidian", strokeWidth: 2, halo: false, redactMode: "mosaic" },
  redact: { ink: "obsidian", strokeWidth: 2, halo: false, redactMode: "solid" },
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidInkToken(value: unknown): value is InkTokenId {
  return typeof value === "string" && VALID_INK_TOKENS.has(value);
}

function isValidBlurRedactMode(value: unknown): value is "mosaic" | "blur" {
  return value === "mosaic" || value === "blur";
}

function isValidTextBackground(value: unknown): value is TextBackgroundTokenId {
  return value === "none" || isValidInkToken(value);
}

function isValidStrokeWidth(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= MIN_STROKE_WIDTH &&
    value <= MAX_STROKE_WIDTH
  );
}

function resolveTextContrast(
  ink: InkTokenId,
  textBackground: TextBackgroundTokenId,
  preferBackground: boolean,
): { readonly ink: InkTokenId; readonly textBackground: TextBackgroundTokenId } {
  if (textBackground === "none" || ink !== textBackground) {
    return { ink, textBackground };
  }
  if (preferBackground) {
    return { ink: getContrastingInkForBackground(textBackground), textBackground };
  }
  return { ink, textBackground: getContrastingBackgroundForInk(ink) };
}

function sanitizeProfile(
  tool: StyleableStudioTool,
  candidate: unknown,
  fallback: ToolStyleProfile,
  preferBackground?: boolean,
): ToolStyleProfile {
  const raw = isPlainRecord(candidate) ? candidate : {};
  const rawInk = isValidInkToken(raw.ink) ? raw.ink : null;
  const ink: InkTokenId = rawInk ?? fallback.ink;
  const strokeWidth = isValidStrokeWidth(raw.strokeWidth) ? raw.strokeWidth : fallback.strokeWidth;
  const halo = typeof raw.halo === "boolean" ? raw.halo : fallback.halo;

  if (tool === "blur") {
    const fallbackMode = isValidBlurRedactMode(fallback.redactMode)
      ? fallback.redactMode
      : "mosaic";
    const redactMode = isValidBlurRedactMode(raw.redactMode) ? raw.redactMode : fallbackMode;
    return { ink, strokeWidth, halo, redactMode };
  }

  if (tool === "redact") {
    return { ink, strokeWidth, halo, redactMode: "solid" };
  }

  if (tool === "text") {
    const rawBg = isValidTextBackground(raw.textBackground) ? raw.textBackground : null;
    const fallbackBg = fallback.textBackground ?? "obsidian";
    const resolved = resolveTextContrast(
      ink,
      rawBg ?? fallbackBg,
      preferBackground ?? (rawBg !== null && rawInk === null),
    );
    return { ink: resolved.ink, strokeWidth, halo, textBackground: resolved.textBackground };
  }

  return { ink, strokeWidth, halo };
}

function isSameProfile(a: ToolStyleProfile, b: ToolStyleProfile): boolean {
  return (
    a.ink === b.ink &&
    a.strokeWidth === b.strokeWidth &&
    a.halo === b.halo &&
    a.redactMode === b.redactMode &&
    a.textBackground === b.textBackground
  );
}

function resolveDefaultStorage(): ToolStyleStorage | null {
  try {
    if (typeof globalThis !== "undefined" && "localStorage" in globalThis) {
      return globalThis.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function isStyleableStudioTool(tool: StudioTool): tool is StyleableStudioTool {
  return STYLEABLE_TOOL_SET.has(tool);
}

export function createDefaultToolStyleMemory(): ToolStyleMemory {
  return {
    arrow: { ...DEFAULT_TOOL_STYLE_PROFILES.arrow },
    line: { ...DEFAULT_TOOL_STYLE_PROFILES.line },
    rect: { ...DEFAULT_TOOL_STYLE_PROFILES.rect },
    ellipse: { ...DEFAULT_TOOL_STYLE_PROFILES.ellipse },
    freehand: { ...DEFAULT_TOOL_STYLE_PROFILES.freehand },
    text: { ...DEFAULT_TOOL_STYLE_PROFILES.text },
    highlight: { ...DEFAULT_TOOL_STYLE_PROFILES.highlight },
    step: { ...DEFAULT_TOOL_STYLE_PROFILES.step },
    spotlight: { ...DEFAULT_TOOL_STYLE_PROFILES.spotlight },
    loupe: { ...DEFAULT_TOOL_STYLE_PROFILES.loupe },
    blur: { ...DEFAULT_TOOL_STYLE_PROFILES.blur },
    redact: { ...DEFAULT_TOOL_STYLE_PROFILES.redact },
  };
}

export function getStyleForTool(memory: ToolStyleMemory, tool: StudioTool): ToolStyleProfile {
  if (isStyleableStudioTool(tool)) {
    return memory[tool] ?? DEFAULT_TOOL_STYLE_PROFILES[tool];
  }
  return memory.arrow ?? DEFAULT_TOOL_STYLE_PROFILES.arrow;
}

export function getStyleToolForAnnotationNode(node: AnnotationNode): StyleableStudioTool {
  switch (node.type) {
    case "arrow":
      return "arrow";
    case "line":
      return "line";
    case "rect":
      return "rect";
    case "ellipse":
      return "ellipse";
    case "freehand":
      return node.highlighter ? "highlight" : "freehand";
    case "text":
      return "text";
    case "step":
      return "step";
    case "spotlight":
      return "spotlight";
    case "loupe":
      return "loupe";
    case "image":
      return "rect";
    case "redact":
      return node.mode === "solid" ? "redact" : "blur";
  }
}

export function updateStyleForTool(
  memory: ToolStyleMemory,
  tool: StudioTool,
  patch: ToolStylePatch,
): ToolStyleMemory {
  if (!isStyleableStudioTool(tool)) {
    return memory;
  }
  const current = memory[tool] ?? DEFAULT_TOOL_STYLE_PROFILES[tool];
  const preferBackground =
    tool === "text" && isValidTextBackground(patch.textBackground) && !isValidInkToken(patch.ink);
  const nextProfile = sanitizeProfile(tool, { ...current, ...patch }, current, preferBackground);
  if (isSameProfile(current, nextProfile)) {
    return memory;
  }
  return {
    ...memory,
    [tool]: nextProfile,
  };
}

export function loadToolStyleMemory(storage?: ToolStyleStorage | null): ToolStyleMemory {
  const defaults = createDefaultToolStyleMemory();
  const target = storage === undefined ? resolveDefaultStorage() : storage;
  if (!target) {
    return defaults;
  }

  let raw: string | null = null;
  try {
    raw = target.getItem(TOOL_STYLE_STORAGE_KEY);
  } catch {
    return defaults;
  }
  if (!raw) {
    return defaults;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return defaults;
  }
  if (!isPlainRecord(parsed)) {
    return defaults;
  }

  const next: Record<StyleableStudioTool, ToolStyleProfile> = { ...defaults };
  for (const tool of STYLEABLE_STUDIO_TOOLS) {
    if (Object.prototype.hasOwnProperty.call(parsed, tool)) {
      next[tool] = sanitizeProfile(tool, parsed[tool], DEFAULT_TOOL_STYLE_PROFILES[tool]);
    }
  }
  return next;
}

export function saveToolStyleMemory(
  storage: ToolStyleStorage | null | undefined,
  memory: ToolStyleMemory,
): boolean {
  const target = storage === undefined ? resolveDefaultStorage() : storage;
  if (!target) {
    return false;
  }
  const payload: Record<StyleableStudioTool, ToolStyleProfile> = createDefaultToolStyleMemory();
  for (const tool of STYLEABLE_STUDIO_TOOLS) {
    payload[tool] = sanitizeProfile(tool, memory[tool], DEFAULT_TOOL_STYLE_PROFILES[tool]);
  }
  try {
    target.setItem(TOOL_STYLE_STORAGE_KEY, JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}
