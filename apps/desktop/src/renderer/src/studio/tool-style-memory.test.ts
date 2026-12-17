/// <reference types="bun" />
import { describe, expect, test } from "bun:test";
import type { AnnotationNode } from "@snap/core";
import {
  DEFAULT_TOOL_STYLE_PROFILES,
  MAX_STROKE_WIDTH,
  MIN_STROKE_WIDTH,
  STYLEABLE_STUDIO_TOOLS,
  TOOL_STYLE_STORAGE_KEY,
  createDefaultToolStyleMemory,
  getStyleForTool,
  getStyleToolForAnnotationNode,
  loadToolStyleMemory,
  saveToolStyleMemory,
  updateStyleForTool,
  type ToolStyleStorage,
} from "./tool-style-memory";

function createMemoryStorage(initial?: Record<string, string>): ToolStyleStorage & {
  readonly data: Map<string, string>;
} {
  const data = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    data,
    getItem(key: string): string | null {
      return data.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      data.set(key, value);
    },
  };
}

describe("tool-style-memory", () => {
  test("provides intuitive out-of-the-box defaults per drawing tool", () => {
    const memory = createDefaultToolStyleMemory();

    expect(getStyleForTool(memory, "highlight")).toEqual({
      ink: "amber",
      strokeWidth: 5,
      halo: false,
    });

    for (const tool of ["arrow", "rect", "ellipse", "step", "line", "freehand"] as const) {
      expect(getStyleForTool(memory, tool)).toEqual({
        ink: "crimson",
        strokeWidth: 3.5,
        halo: true,
      });
    }

    expect(getStyleForTool(memory, "text")).toEqual({
      ink: "crimson",
      strokeWidth: 3.5,
      halo: true,
      textBackground: "obsidian",
    });

    expect(getStyleForTool(memory, "blur")).toEqual({
      ink: "obsidian",
      strokeWidth: 2,
      halo: false,
      redactMode: "mosaic",
    });

    expect(getStyleForTool(memory, "redact")).toEqual({
      ink: "obsidian",
      strokeWidth: 2,
      halo: false,
      redactMode: "solid",
    });

    expect(getStyleForTool(memory, "spotlight")).toEqual({
      ink: "obsidian",
      strokeWidth: 2,
      halo: false,
    });
  });

  test("falls back safely for non-drawing tools without throwing or mutating defaults", () => {
    const memory = createDefaultToolStyleMemory();

    expect(getStyleForTool(memory, "select")).toEqual(DEFAULT_TOOL_STYLE_PROFILES.arrow);
    expect(getStyleForTool(memory, "crop")).toEqual(DEFAULT_TOOL_STYLE_PROFILES.arrow);

    const afterSelectPatch = updateStyleForTool(memory, "select", {
      ink: "emerald",
      strokeWidth: 2,
    });
    const afterCropPatch = updateStyleForTool(memory, "crop", { ink: "violet", halo: false });

    expect(afterSelectPatch).toBe(memory);
    expect(afterCropPatch).toBe(memory);
    expect(getStyleForTool(memory, "arrow")).toEqual(DEFAULT_TOOL_STYLE_PROFILES.arrow);
  });

  test("updates one tool immutably without leaking style changes to any other tool", () => {
    const initial = createDefaultToolStyleMemory();
    const updatedHighlight = updateStyleForTool(initial, "highlight", {
      ink: "emerald",
      strokeWidth: 2,
      halo: true,
    });

    expect(updatedHighlight).not.toBe(initial);
    expect(getStyleForTool(initial, "highlight")).toEqual({
      ink: "amber",
      strokeWidth: 5,
      halo: false,
    });
    expect(getStyleForTool(updatedHighlight, "highlight")).toEqual({
      ink: "emerald",
      strokeWidth: 2,
      halo: true,
    });

    for (const tool of STYLEABLE_STUDIO_TOOLS) {
      if (tool === "highlight") continue;
      expect(updatedHighlight[tool]).toBe(initial[tool]);
      expect(getStyleForTool(updatedHighlight, tool)).toEqual(DEFAULT_TOOL_STYLE_PROFILES[tool]);
    }

    const updatedBlur = updateStyleForTool(updatedHighlight, "blur", { redactMode: "blur" });
    expect(getStyleForTool(updatedBlur, "blur").redactMode).toBe("blur");
    expect(getStyleForTool(updatedBlur, "redact").redactMode).toBe("solid");

    const updatedText = updateStyleForTool(updatedBlur, "text", {
      ink: "chalk",
      textBackground: "cobalt",
    });
    expect(getStyleForTool(updatedText, "text")).toEqual({
      ink: "chalk",
      strokeWidth: 3.5,
      halo: true,
      textBackground: "cobalt",
    });
    expect(getStyleForTool(updatedText, "arrow")).toEqual(DEFAULT_TOOL_STYLE_PROFILES.arrow);
  });

  test("preserves reference identity on no-op or invalid patches", () => {
    const memory = createDefaultToolStyleMemory();

    expect(updateStyleForTool(memory, "arrow", { ink: "crimson" })).toBe(memory);
    expect(updateStyleForTool(memory, "arrow", { strokeWidth: Number.NaN })).toBe(memory);
    expect(updateStyleForTool(memory, "arrow", { strokeWidth: Number.POSITIVE_INFINITY })).toBe(
      memory,
    );
    expect(updateStyleForTool(memory, "arrow", { strokeWidth: MIN_STROKE_WIDTH - 0.5 })).toBe(
      memory,
    );
    expect(updateStyleForTool(memory, "arrow", { strokeWidth: MAX_STROKE_WIDTH + 1 })).toBe(memory);
    expect(updateStyleForTool(memory, "arrow", { redactMode: "solid" })).toBe(memory);
    expect(getStyleForTool(memory, "arrow").redactMode).toBeUndefined();
  });

  test("enforces strict blur vs redact mode boundaries across updates and persistence", () => {
    const base = createDefaultToolStyleMemory();
    const withBlurMode = updateStyleForTool(base, "blur", { redactMode: "blur" });
    expect(getStyleForTool(withBlurMode, "blur").redactMode).toBe("blur");

    // Reject cross-tool redactMode patches without clobbering existing valid modes
    expect(updateStyleForTool(base, "blur", { redactMode: "solid" })).toBe(base);
    expect(updateStyleForTool(withBlurMode, "blur", { redactMode: "solid" })).toBe(withBlurMode);
    expect(getStyleForTool(withBlurMode, "blur").redactMode).toBe("blur");

    expect(updateStyleForTool(base, "redact", { redactMode: "mosaic" })).toBe(base);
    expect(updateStyleForTool(base, "redact", { redactMode: "blur" })).toBe(base);
    expect(getStyleForTool(base, "redact").redactMode).toBe("solid");

    // Sanitize stale or cross-contaminated persisted payloads on load
    const contaminatedStorage = createMemoryStorage({
      [TOOL_STYLE_STORAGE_KEY]: JSON.stringify({
        blur: { ink: "obsidian", strokeWidth: 2, halo: false, redactMode: "solid" },
        redact: { ink: "obsidian", strokeWidth: 2, halo: false, redactMode: "mosaic" },
      }),
    });
    const loadedFromContaminated = loadToolStyleMemory(contaminatedStorage);
    expect(loadedFromContaminated.blur.redactMode).toBe("mosaic");
    expect(loadedFromContaminated.redact.redactMode).toBe("solid");

    const contaminatedBlurOnRedact = createMemoryStorage({
      [TOOL_STYLE_STORAGE_KEY]: JSON.stringify({
        blur: { ink: "obsidian", strokeWidth: 2, halo: false, redactMode: "blur" },
        redact: { ink: "obsidian", strokeWidth: 2, halo: false, redactMode: "blur" },
      }),
    });
    const loadedBlurValid = loadToolStyleMemory(contaminatedBlurOnRedact);
    expect(loadedBlurValid.blur.redactMode).toBe("blur");
    expect(loadedBlurValid.redact.redactMode).toBe("solid");

    // Sanitize out-of-domain modes on save too
    const saveStorage = createMemoryStorage();
    const tampered = {
      ...base,
      blur: { ...base.blur, redactMode: "solid" as const },
      redact: { ...base.redact, redactMode: "blur" as const },
    };
    expect(saveToolStyleMemory(saveStorage, tampered)).toBe(true);
    const persistedRaw = JSON.parse(saveStorage.data.get(TOOL_STYLE_STORAGE_KEY) ?? "{}") as {
      blur?: { redactMode?: string };
      redact?: { redactMode?: string };
    };
    expect(persistedRaw.blur?.redactMode).toBe("mosaic");
    expect(persistedRaw.redact?.redactMode).toBe("solid");
    const reloadedAfterSave = loadToolStyleMemory(saveStorage);
    expect(reloadedAfterSave.blur.redactMode).toBe("mosaic");
    expect(reloadedAfterSave.redact.redactMode).toBe("solid");
  });

  test("maps existing canvas nodes to their owning tool so selecting/editing never clobbers another tool", () => {
    const highlightNode: AnnotationNode = {
      id: "h-1",
      type: "freehand",
      ink: "amber",
      strokeWidth: 5,
      halo: false,
      points: [{ x: 0, y: 0 }],
      highlighter: true,
    };
    const penNode: AnnotationNode = {
      ...highlightNode,
      id: "p-1",
      highlighter: false,
    };
    const mosaicNode: AnnotationNode = {
      id: "r-1",
      type: "redact",
      ink: "obsidian",
      strokeWidth: 2,
      halo: false,
      rect: { x: 0, y: 0, width: 20, height: 20 },
      mode: "mosaic",
      blockSize: 12,
      source: "manual",
    };
    const solidNode: AnnotationNode = {
      ...mosaicNode,
      id: "r-2",
      mode: "solid",
    };

    expect(getStyleToolForAnnotationNode(highlightNode)).toBe("highlight");
    expect(getStyleToolForAnnotationNode(penNode)).toBe("freehand");
    expect(getStyleToolForAnnotationNode(mosaicNode)).toBe("blur");
    expect(getStyleToolForAnnotationNode(solidNode)).toBe("redact");

    const memory = createDefaultToolStyleMemory();
    const afterEditingHighlight = updateStyleForTool(
      memory,
      getStyleToolForAnnotationNode(highlightNode),
      { ink: "violet" },
    );
    expect(getStyleForTool(afterEditingHighlight, "highlight").ink).toBe("violet");
    expect(getStyleForTool(afterEditingHighlight, "arrow").ink).toBe("crimson");
  });

  test("persists and reloads tool styles under the versioned localStorage key", () => {
    const storage = createMemoryStorage();
    let memory = createDefaultToolStyleMemory();
    memory = updateStyleForTool(memory, "highlight", { ink: "cobalt", strokeWidth: 3.5 });
    memory = updateStyleForTool(memory, "arrow", { ink: "emerald", halo: false });
    memory = updateStyleForTool(memory, "blur", { redactMode: "blur" });
    memory = updateStyleForTool(memory, "text", { ink: "chalk", textBackground: "none" });

    expect(saveToolStyleMemory(storage, memory)).toBe(true);
    expect(storage.data.has(TOOL_STYLE_STORAGE_KEY)).toBe(true);

    const reloaded = loadToolStyleMemory(storage);
    expect(reloaded).toEqual(memory);
  });

  test("recovers gracefully from corrupt JSON and non-object storage payloads", () => {
    for (const raw of ["{broken-json", "null", "[]", "42", '"crimson"', ""]) {
      const storage = createMemoryStorage({ [TOOL_STYLE_STORAGE_KEY]: raw });
      expect(loadToolStyleMemory(storage)).toEqual(DEFAULT_TOOL_STYLE_PROFILES);
    }
  });

  test("validates every field independently and falls back to tool defaults for invalid tokens or out-of-range widths", () => {
    const storage = createMemoryStorage({
      [TOOL_STYLE_STORAGE_KEY]: JSON.stringify({
        highlight: {
          ink: "not-a-real-ink",
          strokeWidth: 2,
          halo: "yes",
        },
        arrow: {
          ink: "cobalt",
          strokeWidth: 999,
          halo: false,
          redactMode: "solid",
          textBackground: "chalk",
        },
        rect: {
          ink: "emerald",
          strokeWidth: 0,
          halo: true,
        },
        ellipse: {
          ink: "violet",
          strokeWidth: "5",
          halo: true,
        },
        blur: {
          ink: "obsidian",
          strokeWidth: -2,
          halo: false,
          redactMode: "pixelate",
        },
        redact: {
          redactMode: "invalid-mode",
        },
        text: {
          ink: "amber",
          strokeWidth: 3.5,
          halo: false,
          textBackground: "neon",
        },
        unknownTool: {
          ink: "chalk",
          strokeWidth: 4,
          halo: true,
        },
      }),
    });

    const loaded = loadToolStyleMemory(storage);

    expect(loaded.highlight).toEqual({
      ink: "amber",
      strokeWidth: 2,
      halo: false,
    });
    expect(loaded.arrow).toEqual({
      ink: "cobalt",
      strokeWidth: 3.5,
      halo: false,
    });
    expect(loaded.arrow.redactMode).toBeUndefined();
    expect(loaded.arrow.textBackground).toBeUndefined();
    expect(loaded.rect).toEqual({
      ink: "emerald",
      strokeWidth: 3.5,
      halo: true,
    });
    expect(loaded.ellipse).toEqual({
      ink: "violet",
      strokeWidth: 3.5,
      halo: true,
    });
    expect(loaded.blur).toEqual({
      ink: "obsidian",
      strokeWidth: 2,
      halo: false,
      redactMode: "mosaic",
    });
    expect(loaded.redact).toEqual({
      ink: "obsidian",
      strokeWidth: 2,
      halo: false,
      redactMode: "solid",
    });
    expect(loaded.text).toEqual({
      ink: "amber",
      strokeWidth: 3.5,
      halo: false,
      textBackground: "obsidian",
    });
    expect(loaded.step).toEqual(DEFAULT_TOOL_STYLE_PROFILES.step);
    expect("unknownTool" in loaded).toBe(false);
  });

  test("handles throwing or unavailable storage safely without crashing", () => {
    const throwingStorage: ToolStyleStorage = {
      getItem(): string | null {
        throw new Error("SecurityError: storage blocked");
      },
      setItem(): void {
        throw new Error("QuotaExceededError: storage full");
      },
    };

    expect(loadToolStyleMemory(throwingStorage)).toEqual(DEFAULT_TOOL_STYLE_PROFILES);
    expect(saveToolStyleMemory(throwingStorage, createDefaultToolStyleMemory())).toBe(false);

    expect(loadToolStyleMemory(null)).toEqual(DEFAULT_TOOL_STYLE_PROFILES);
    expect(saveToolStyleMemory(null, createDefaultToolStyleMemory())).toBe(false);
  });

  test("prevents colliding text ink and pill background across updates and storage loads", () => {
    const defaults = createDefaultToolStyleMemory();

    // Updating ink to match current obsidian pill background flips textBackground to chalk
    const obsidianInk = updateStyleForTool(defaults, "text", { ink: "obsidian" });
    expect(obsidianInk.text.ink).toBe("obsidian");
    expect(obsidianInk.text.textBackground).toBe("chalk");

    // Updating textBackground to match current crimson ink flips ink to chalk
    const crimsonBg = updateStyleForTool(defaults, "text", { textBackground: "crimson" });
    expect(crimsonBg.text.textBackground).toBe("crimson");
    expect(crimsonBg.text.ink).toBe("chalk");

    // Transparent background ("none") never collides with any ink and stays untouched
    const transparentText = updateStyleForTool(defaults, "text", { textBackground: "none" });
    const transparentObsidian = updateStyleForTool(transparentText, "text", { ink: "obsidian" });
    expect(transparentObsidian.text.ink).toBe("obsidian");
    expect(transparentObsidian.text.textBackground).toBe("none");

    // Loading colliding localStorage payload resolves contrast cleanly
    const collidingStorage = createMemoryStorage({
      [TOOL_STYLE_STORAGE_KEY]: JSON.stringify({
        text: { ink: "obsidian", strokeWidth: 3.5, halo: true, textBackground: "obsidian" },
      }),
    });
    const loadedColliding = loadToolStyleMemory(collidingStorage);
    expect(loadedColliding.text.ink).toBe("obsidian");
    expect(loadedColliding.text.textBackground).toBe("chalk");

    // Loading partial payload where only textBackground collides with default ink preserves stored background
    const partialBgStorage = createMemoryStorage({
      [TOOL_STYLE_STORAGE_KEY]: JSON.stringify({
        text: { textBackground: "crimson" },
      }),
    });
    const loadedPartialBg = loadToolStyleMemory(partialBgStorage);
    expect(loadedPartialBg.text.textBackground).toBe("crimson");
    expect(loadedPartialBg.text.ink).toBe("chalk");

    // Saving a tampered colliding profile sanitizes before persisting
    const saveStorage = createMemoryStorage();
    const tampered = {
      ...defaults,
      text: { ...defaults.text, ink: "cobalt" as const, textBackground: "cobalt" as const },
    };
    expect(saveToolStyleMemory(saveStorage, tampered)).toBe(true);
    const reloaded = loadToolStyleMemory(saveStorage);
    expect(reloaded.text.ink).toBe("cobalt");
    expect(reloaded.text.textBackground).toBe("obsidian");
  });
});
