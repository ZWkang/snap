import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  EMPTY_VIDEO_TELEMETRY,
  FRAME_PRESETS,
  type VideoEffectBlock,
  type VideoGlobalEffects,
  type VideoTelemetryData,
} from "@snap/core";
import { buildWindowsTranscodeArgs, type ProbedMediaInfo } from "./args";
import {
  analyzeWindowsExtendedEffects,
  buildBalancedPiecewiseExpr,
  buildWindowsEffectsProjectDoc,
  buildWindowsZoompanFilter,
  simplifySeriesToSegments,
} from "./effects-filter";

const BASE_SOURCE: ProbedMediaInfo = {
  durationMs: 4000,
  width: 640,
  height: 360,
  fps: 30,
  codec: "h264",
  hasAudio: true,
  sizeBytes: 2_000_000,
};

const BASE_GLOBAL_EFFECTS: VideoGlobalEffects = {
  preset: "raw",
  backdrop: FRAME_PRESETS.none,
  aspectRatio: "auto",
  cursor: {
    mode: "hidden",
    scale: 1,
    smoothing: "none",
    clickRipple: "none",
    autoHideIdleMs: 0,
  },
};

function evalBalancedExpr(expr: string, on: number): number {
  const jsExpr = expr.replace(/\bon\b/g, String(on));
  const fn = new Function("ifFn", "lt", "min", `return ${jsExpr.replace(/\bif\(/g, "ifFn(")};`) as (
    ifFn: (cond: number, a: number, b: number) => number,
    lt: (a: number, b: number) => number,
    min: (a: number, b: number) => number,
  ) => number;
  return fn(
    (c, a, b) => (c ? a : b),
    (a, b) => (a < b ? 1 : 0),
    (a, b) => Math.min(a, b),
  );
}

describe("Windows Video Studio effects filter graph", () => {
  it("preserves exact fast-path args when no extended visual effects are active", () => {
    const built = buildWindowsTranscodeArgs(
      {
        inputPath: "in.mp4",
        outputPath: "out.mp4",
        format: "mp4-original",
        globalEffects: {
          ...BASE_GLOBAL_EFFECTS,
          backdrop: FRAME_PRESETS["pr-compact"],
          cursor: {
            mode: "enhanced",
            scale: 1.2,
            smoothing: "gentle",
            clickRipple: "ring",
            autoHideIdleMs: 2500,
          },
        },
        effects: [
          {
            id: "r1",
            clipId: "seg-0",
            kind: "redact",
            sourceStartMs: 0,
            sourceEndMs: 2000,
            enabled: true,
            origin: "manual",
            rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
            mode: "solid",
            intensity: 12,
          },
        ],
      },
      BASE_SOURCE,
    );

    // Enhanced cursor without telemetry must NOT trigger an empty RGBA overlay pipe
    assert.equal(built.overlayPlan, undefined);
    assert.equal(built.args.includes("pipe:0"), false);
    const fc = built.args[built.args.indexOf("-filter_complex") + 1] ?? "";
    assert.equal(fc.includes("zoompan="), false);
    assert.equal(fc.includes("[1:v]overlay="), false);
    assert.ok(fc.includes("drawbox="));
    assert.ok(fc.includes("pad="));
  });

  it("accurately detects zoom, spotlight, callout, cursor (with telemetry), and keystrokes", () => {
    const telemetry: VideoTelemetryData = {
      version: 1,
      cursorSamples: [{ tMs: 100, x: 0.5, y: 0.5, shape: "arrow", inside: true }],
      clicks: [],
      marks: [],
      keystrokes: [{ tMs: 200, label: "a", isShortcut: false }],
    };

    const docShortcutsOnly = buildWindowsEffectsProjectDoc(
      {
        inputPath: "in.mp4",
        outputPath: "out.mp4",
        format: "mp4-original",
        globalEffects: {
          ...BASE_GLOBAL_EFFECTS,
          keystrokes: { enabled: true, scope: "shortcuts-only", position: "bottom-center" },
        },
      },
      BASE_SOURCE,
      [{ id: "c1", sourceStartMs: 0, sourceEndMs: 4000, speed: 1, mute: false }],
    );
    // Plain keystroke "a" should not trigger overlay when scope is shortcuts-only
    assert.equal(analyzeWindowsExtendedEffects(docShortcutsOnly, telemetry).hasKeystrokes, false);

    const docAllKeys = buildWindowsEffectsProjectDoc(
      {
        inputPath: "in.mp4",
        outputPath: "out.mp4",
        format: "mp4-original",
        globalEffects: {
          ...BASE_GLOBAL_EFFECTS,
          cursor: {
            mode: "enhanced",
            scale: 1.2,
            smoothing: "gentle",
            clickRipple: "ring",
            autoHideIdleMs: 2500,
          },
          keystrokes: { enabled: true, scope: "all", position: "bottom-center" },
        },
      },
      BASE_SOURCE,
      [{ id: "c1", sourceStartMs: 0, sourceEndMs: 4000, speed: 1, mute: false }],
    );
    const flags = analyzeWindowsExtendedEffects(docAllKeys, telemetry);
    assert.equal(flags.hasCursor, true);
    assert.equal(flags.hasKeystrokes, true);
    assert.equal(flags.hasOverlay, true);
    assert.equal(flags.hasZoom, false);
  });

  it("simplifies scalar trajectories into balanced piecewise expressions preserving cut jumps without bleed", () => {
    const samples: number[] = [];
    // Frames 0..19: constant 1.0
    for (let i = 0; i < 20; i += 1) samples.push(1);
    // Frames 20..39: smooth ramp 1 -> 2
    for (let i = 0; i < 20; i += 1) {
      const t = i / 19;
      samples.push(1 + (3 * t * t - 2 * t * t * t));
    }
    // Hard cut at frame 40 back to 1.0 (frames 40..59)
    for (let i = 0; i < 20; i += 1) samples.push(1);

    const segments = simplifySeriesToSegments(samples, 0.005, 0.25);
    assert.ok(segments.length < 15, `expected compact segments, got ${segments.length}`);

    const expr = buildBalancedPiecewiseExpr(segments, "1");
    for (let i = 0; i < samples.length; i += 1) {
      const actual = evalBalancedExpr(expr, i);
      assert.ok(
        Math.abs(actual - samples[i]!) <= 0.01,
        `frame ${i}: expected ${samples[i]}, got ${actual}`,
      );
    }
    // Verify hard cut boundary has zero interpolation bleed
    assert.ok(Math.abs(evalBalancedExpr(expr, 39) - 2) < 0.01);
    assert.ok(Math.abs(evalBalancedExpr(expr, 40) - 1) < 0.01);
    // Extrapolation past final frame stays clamped
    assert.ok(Math.abs(evalBalancedExpr(expr, 70) - 1) < 0.01);
  });

  it("keeps redaction strictly BEFORE zoompan and overlay, preserves cross-split zoom continuity, and runs overlay BEFORE GIF palette & PR downscale", () => {
    const effects: readonly VideoEffectBlock[] = [
      {
        id: "red-1",
        clipId: "c1",
        kind: "redact",
        sourceStartMs: 0,
        sourceEndMs: 2000,
        enabled: true,
        origin: "manual",
        rect: { x: 0.05, y: 0.05, width: 0.2, height: 0.2 },
        mode: "solid",
        intensity: 12,
      },
      // Cross-split spanning zoom across c1 [0,2000] and c2 [2000,4000]
      {
        id: "z-1",
        clipId: "c1",
        kind: "zoom",
        sourceStartMs: 500,
        sourceEndMs: 2000,
        enabled: true,
        origin: "manual",
        scale: 2,
        focusMode: "fixed-point",
        anchor: { x: 0.75, y: 0.25 },
        enterMs: 300,
        exitMs: 0,
        easing: "smooth",
      },
      {
        id: "z-2",
        clipId: "c2",
        kind: "zoom",
        sourceStartMs: 2000,
        sourceEndMs: 3500,
        enabled: true,
        origin: "manual",
        scale: 2,
        focusMode: "fixed-point",
        anchor: { x: 0.75, y: 0.25 },
        enterMs: 0,
        exitMs: 300,
        easing: "smooth",
      },
      {
        id: "sp-1",
        clipId: "c1",
        kind: "spotlight",
        sourceStartMs: 200,
        sourceEndMs: 1800,
        enabled: true,
        origin: "manual",
        rect: { x: 0.3, y: 0.3, width: 0.4, height: 0.4 },
        dimOpacity: 0.6,
        radius: 8,
        fadeMs: 120,
      },
    ];

    const clips = [
      { id: "c1", sourceStartMs: 0, sourceEndMs: 2000, speed: 1 as const, mute: false },
      { id: "c2", sourceStartMs: 2000, sourceEndMs: 4000, speed: 2 as const, mute: false },
    ];

    // Verify cross-split zoom continuity at the exact 2000ms output seam (frame 59 -> frame 60 at 30fps)
    const doc = buildWindowsEffectsProjectDoc(
      {
        inputPath: "in.mp4",
        outputPath: "out.mp4",
        format: "mp4-original",
        clips,
        effects,
      },
      BASE_SOURCE,
      clips,
    );
    const zp = buildWindowsZoompanFilter({
      doc,
      telemetry: EMPTY_VIDEO_TELEMETRY,
      fps: 30,
      totalOutputSec: 3, // c1=2s @1x + c2=1s @2x
      outWidth: 640,
      outHeight: 360,
    });
    assert.ok(Math.abs(evalBalancedExpr(zp.zExpr, 59) - 2) < 0.01);
    assert.ok(Math.abs(evalBalancedExpr(zp.zExpr, 60) - 2) < 0.01);
    assert.ok(Math.abs(evalBalancedExpr(zp.zExpr, 65) - 2) < 0.01);

    // Verify filtergraph ordering for MP4 original
    const mp4Built = buildWindowsTranscodeArgs(
      {
        inputPath: "in.mp4",
        outputPath: "out.mp4",
        format: "mp4-original",
        clips,
        effects,
        globalEffects: { ...BASE_GLOBAL_EFFECTS, backdrop: FRAME_PRESETS["pr-compact"] },
      },
      BASE_SOURCE,
    );
    assert.ok(mp4Built.overlayPlan);
    assert.ok(mp4Built.args.includes("pipe:0"));
    const mp4Fc = mp4Built.args[mp4Built.args.indexOf("-filter_complex") + 1] ?? "";
    const drawboxPos = mp4Fc.indexOf("drawbox=");
    const concatPos = mp4Fc.indexOf("concat=");
    const zoompanPos = mp4Fc.indexOf("zoompan=");
    const padPos = mp4Fc.indexOf("[vzoom]pad=");
    const overlayPos = mp4Fc.indexOf("[1:v]overlay=0:0:shortest=1:format=auto");
    assert.ok(drawboxPos >= 0 && drawboxPos < concatPos, "redaction must happen before concat");
    assert.ok(concatPos < zoompanPos, "concat must happen before zoompan");
    assert.ok(zoompanPos < padPos, "zoompan must happen before backdrop pad");
    assert.ok(padPos < overlayPos, "backdrop pad must happen before RGBA overlay");

    // Verify GIF pipeline runs overlay BEFORE palettegen/paletteuse
    const gifBuilt = buildWindowsTranscodeArgs(
      {
        inputPath: "in.mp4",
        outputPath: "out.gif",
        format: "gif-compact",
        gifFps: 10,
        gifMaxWidth: 480,
        clips,
        effects,
      },
      BASE_SOURCE,
    );
    assert.equal(gifBuilt.overlayPlan?.fps, 10);
    const gifFc = gifBuilt.args[gifBuilt.args.indexOf("-filter_complex") + 1] ?? "";
    const gifOverlayPos = gifFc.indexOf("[1:v]overlay=0:0:shortest=1:format=auto");
    const palettePos = gifFc.indexOf("palettegen=");
    assert.ok(
      gifOverlayPos > 0 && gifOverlayPos < palettePos,
      "overlay must precede GIF palettegen",
    );
  });

  it("keeps hidden cursor on fast path with cursor telemetry while still supporting follow-cursor zoom", () => {
    const telemetry: VideoTelemetryData = {
      version: 1,
      cursorSamples: [
        { tMs: 0, x: 0.2, y: 0.3, shape: "arrow", inside: true },
        { tMs: 1000, x: 0.8, y: 0.7, shape: "arrow", inside: true },
        { tMs: 1200, x: 0.8, y: 0.7, shape: "arrow", inside: true },
        { tMs: 2000, x: 0.8, y: 0.7, shape: "arrow", inside: true },
      ],
      clicks: [{ tMs: 500, x: 0.35, y: 0.4, button: "left" }],
      marks: [],
    };
    const clips = [
      { id: "c1", sourceStartMs: 0, sourceEndMs: 2000, speed: 1 as const, mute: false },
    ];

    // Untouched raw recording with cursor.mode="hidden" + telemetry must stay on fast path
    const rawDoc = buildWindowsEffectsProjectDoc(
      {
        inputPath: "in.mp4",
        outputPath: "out.mp4",
        format: "mp4-original",
        clips,
        globalEffects: BASE_GLOBAL_EFFECTS,
      },
      BASE_SOURCE,
      clips,
    );
    const rawFlags = analyzeWindowsExtendedEffects(rawDoc, telemetry);
    assert.equal(rawFlags.hasCursor, false);
    assert.equal(rawFlags.hasOverlay, false);
    assert.equal(rawFlags.hasAny, false);

    const rawBuilt = buildWindowsTranscodeArgs(
      {
        inputPath: "in.mp4",
        outputPath: "out.mp4",
        format: "mp4-original",
        clips,
        globalEffects: BASE_GLOBAL_EFFECTS,
      },
      BASE_SOURCE,
      { telemetry },
    );
    assert.equal(rawBuilt.overlayPlan, undefined);
    assert.equal(rawBuilt.args.includes("pipe:0"), false);

    // Enabling follow-cursor zoom with cursor.mode="hidden" still activates zoompan tracking without overlay pipe
    const followZoomEffects: readonly VideoEffectBlock[] = [
      {
        id: "z-follow",
        clipId: "c1",
        kind: "zoom",
        sourceStartMs: 0,
        sourceEndMs: 2000,
        enabled: true,
        origin: "manual",
        scale: 2,
        focusMode: "follow-cursor",
        anchor: { x: 0.5, y: 0.5 },
        enterMs: 0,
        exitMs: 0,
        easing: "smooth",
      },
    ];
    const followDoc = buildWindowsEffectsProjectDoc(
      {
        inputPath: "in.mp4",
        outputPath: "out.mp4",
        format: "mp4-original",
        clips,
        effects: followZoomEffects,
        globalEffects: BASE_GLOBAL_EFFECTS,
      },
      BASE_SOURCE,
      clips,
    );
    const followFlags = analyzeWindowsExtendedEffects(followDoc, telemetry);
    assert.equal(followFlags.hasCursor, false);
    assert.equal(followFlags.hasOverlay, false);
    assert.equal(followFlags.hasZoom, true);
    assert.equal(followFlags.hasAny, true);

    const zp = buildWindowsZoompanFilter({
      doc: followDoc,
      telemetry,
      fps: 30,
      totalOutputSec: 2,
      outWidth: 640,
      outHeight: 360,
    });
    const earlyX = evalBalancedExpr(zp.xExpr, 1);
    const lateX = evalBalancedExpr(zp.xExpr, 58);
    assert.ok(
      lateX > earlyX + 100,
      `expected follow-cursor zoom x to track rightward cursor motion: earlyX=${earlyX}, lateX=${lateX}`,
    );
  });
});
