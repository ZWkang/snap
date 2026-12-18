import { describe, expect, test } from "bun:test";
import {
  CLIP_FADE_IN_DURATION_MS,
  DEFAULT_RECORDING_EFFECTS,
  FRAME_PRESETS,
  addVideoEffect,
  applyVideoEffectPreset,
  buildSmoothedCursorTrack,
  computeEffectiveDurationMs,
  computeStageLayout,
  computeVideoTimelineLayout,
  createVideoProjectDocument,
  deleteVideoClip,
  estimateVideoExportBytes,
  evaluateActiveKeystrokes,
  evaluateVideoFrame,
  generateAutoZoomBlocks,
  hasUnexportedPrivacyProtections,
  hasVideoEdits,
  migrateVideoDocumentToV2,
  needsVideoCompositeExport,
  parseVideoTelemetryJsonl,
  resetVideoProjectEdits,
  serializeVideoTelemetryJsonl,
  setVideoClipSpeed,
  setVideoClipTransitionIn,
  setVideoGlobalEffects,
  sourceNormToStage,
  sourceTimeToTimelineMs,
  splitVideoClip,
  stageToSourceNorm,
  synthesizeInitialVideoDocument,
  timelineMsToSourceTime,
  trimVideoClip,
  type RedactEffectBlock,
  type VideoProjectSource,
  type VideoTelemetryData,
  type ZoomEffectBlock,
} from "./index";

const SAMPLE_SOURCE: VideoProjectSource = {
  durationMs: 16_000,
  width: 1920,
  height: 1080,
  fps: 60,
  codec: "h264",
  hasSystemAudio: true,
  hasMicAudio: false,
  byteSize: 12_000_000,
  cursorHiddenInRaw: true,
};

describe("@snap/core video effects v2, telemetry & render evaluation", () => {
  test("clip split cleanly splits spanning redact/zoom effects, and ripple delete causes zero drift on later clips", () => {
    let doc = createVideoProjectDocument(SAMPLE_SOURCE);

    const redact: RedactEffectBlock = {
      id: "redact-api-key",
      kind: "redact",
      clipId: "clip-1",
      sourceStartMs: 8_000,
      sourceEndMs: 13_000,
      enabled: true,
      origin: "manual",
      rect: { x: 0.2, y: 0.3, width: 0.25, height: 0.08 },
      mode: "mosaic",
      intensity: 14,
    };
    doc = addVideoEffect(doc, redact);
    expect(hasUnexportedPrivacyProtections(doc)).toBe(true);

    // Split at 5_000ms (before redact) -> redact moves cleanly onto clip-2
    doc = splitVideoClip(doc, "clip-1", 5_000);
    expect(doc.clips.map((c) => [c.id, c.sourceStartMs, c.sourceEndMs])).toEqual([
      ["clip-1", 0, 5_000],
      ["clip-2", 5_000, 16_000],
    ]);
    expect(doc.effects).toHaveLength(1);
    expect(doc.effects[0]?.clipId).toBe("clip-2");
    expect(doc.effects[0]?.sourceStartMs).toBe(8_000);
    expect(doc.effects[0]?.sourceEndMs).toBe(13_000);

    // Speed up clip-1 to 2x -> clip-2 redact stays rigidly anchored to source [8_000, 13_000]
    doc = setVideoClipSpeed(doc, "clip-1", 2);
    expect(computeEffectiveDurationMs(doc)).toBe(2_500 + 11_000);
    // Timeline 5_500ms maps to clip-2 source 5_000 + (5_500 - 2_500) = 8_000ms
    const mappingAtRedactStart = timelineMsToSourceTime(doc, 5_500);
    expect(mappingAtRedactStart?.clip.id).toBe("clip-2");
    expect(mappingAtRedactStart?.sourceTimeMs).toBe(8_000);
    expect(sourceTimeToTimelineMs(doc, 8_000, "clip-2")).toBe(5_500);

    const frameAtRedactStart = evaluateVideoFrame(doc, undefined, 5_500);
    expect(frameAtRedactStart.redacts).toHaveLength(1);
    expect(frameAtRedactStart.redacts[0]?.block.id).toBe("redact-api-key");

    // Split clip-2 right through the middle of the redact block at 10_000ms
    doc = splitVideoClip(doc, "clip-2", 10_000);
    expect(doc.effects).toHaveLength(2);
    const leftRedact = doc.effects.find((e) => e.clipId === "clip-2");
    const rightRedact = doc.effects.find((e) => e.clipId === "clip-3");
    expect(leftRedact?.sourceStartMs).toBe(8_000);
    expect(leftRedact?.sourceEndMs).toBe(10_000);
    expect(rightRedact?.sourceStartMs).toBe(10_000);
    expect(rightRedact?.sourceEndMs).toBe(13_000);

    // Ripple delete clip-1 -> clip-2 starts at timeline 0ms, redact still covers source [8_000, 10_000]
    doc = deleteVideoClip(doc, "clip-1");
    expect(doc.clips.map((c) => c.id)).toEqual(["clip-2", "clip-3"]);
    const frameAfterDelete = evaluateVideoFrame(doc, undefined, 3_000); // source 5_000 + 3_000 = 8_000
    expect(frameAfterDelete.sourceTimeMs).toBe(8_000);
    expect(frameAfterDelete.redacts).toHaveLength(1);

    // Trimming clip-2 clamps its effect cleanly without touching clip-3
    doc = trimVideoClip(doc, "clip-2", { startMs: 6_000, endMs: 9_000 });
    expect(doc.effects.find((e) => e.clipId === "clip-2")?.sourceEndMs).toBe(9_000);
    expect(doc.effects.find((e) => e.clipId === "clip-3")?.sourceStartMs).toBe(10_000);

    // Cannot delete last remaining clip
    const oneClip = deleteVideoClip(doc, "clip-3");
    expect(oneClip.clips).toHaveLength(1);
    expect(deleteVideoClip(oneClip, oneClip.clips[0]!.id)).toBe(oneClip);
  });

  test("enforces non-overlapping zoom blocks on the same clip", () => {
    let doc = createVideoProjectDocument(SAMPLE_SOURCE);
    const baseZoom: ZoomEffectBlock = {
      id: "zoom-1",
      kind: "zoom",
      clipId: "clip-1",
      sourceStartMs: 2_000,
      sourceEndMs: 8_000,
      enabled: true,
      origin: "manual",
      scale: 1.8,
      focusMode: "fixed-point",
      anchor: { x: 0.3, y: 0.3 },
      enterMs: 300,
      exitMs: 300,
      easing: "smooth",
    };
    doc = addVideoEffect(doc, baseZoom);

    // Insert middle zoom -> splits zoom-1 cleanly into left + right remnants
    doc = addVideoEffect(doc, {
      ...baseZoom,
      id: "zoom-2",
      sourceStartMs: 4_000,
      sourceEndMs: 6_000,
      scale: 2.2,
    });
    const zooms = doc.effects
      .filter((e): e is ZoomEffectBlock => e.kind === "zoom")
      .toSorted((a, b) => a.sourceStartMs - b.sourceStartMs);
    expect(zooms.map((z) => [z.sourceStartMs, z.sourceEndMs, z.scale])).toEqual([
      [2_000, 4_000, 1.8],
      [4_000, 6_000, 2.2],
      [6_000, 8_000, 1.8],
    ]);
  });

  test("parses telemetry JSONL resiliently (ignoring crash-truncated trailing line) and synthesizes demo-pro vs raw", () => {
    const rawTelemetry: VideoTelemetryData = {
      version: 1,
      cursorSamples: [
        { tMs: 0, x: 0.1, y: 0.2, shape: "arrow", inside: true },
        { tMs: 500, x: 0.25, y: 0.35, shape: "pointer", inside: true },
        { tMs: 1_000, x: 0.28, y: 0.36, shape: "pointer", inside: true },
        { tMs: 5_000, x: 0.8, y: 0.75, shape: "ibeam", inside: true },
      ],
      clicks: [
        { tMs: 1_000, x: 0.28, y: 0.36, button: "left" },
        { tMs: 1_900, x: 0.31, y: 0.38, button: "left" }, // clustered with 1_000ms click
        { tMs: 6_000, x: 0.8, y: 0.75, button: "right" }, // distinct cluster
      ],
      marks: [{ tMs: 10_000, x: 0.5, y: 0.5 }],
    };

    const jsonl = `${serializeVideoTelemetryJsonl(rawTelemetry)}{"t":15000,"k":"c","x":0.4`;
    const parsed = parseVideoTelemetryJsonl(jsonl, 16_000);
    expect(parsed.cursorSamples).toHaveLength(4);
    expect(parsed.clicks).toHaveLength(3);
    expect(parsed.marks).toHaveLength(1);

    const autoZooms = generateAutoZoomBlocks(parsed, "clip-1", 0, 16_000);
    expect(autoZooms).toHaveLength(3);
    expect(autoZooms[0]?.scale).toBe(1.6);
    expect(autoZooms[2]?.scale).toBe(1.85); // manual highlight mark

    // Default demo-pro synthesis
    const demoDoc = synthesizeInitialVideoDocument(
      SAMPLE_SOURCE,
      parsed,
      DEFAULT_RECORDING_EFFECTS,
    );
    expect(demoDoc.globalEffects.preset).toBe("demo-pro");
    expect(demoDoc.globalEffects.backdrop.preset).toBe("pr-compact");
    expect(demoDoc.globalEffects.cursor.mode).toBe("enhanced");
    expect(demoDoc.effects).toHaveLength(3);
    expect(needsVideoCompositeExport(demoDoc)).toBe(true);
    expect(hasVideoEdits(demoDoc)).toBe(true);

    // Switching to raw preserves native-position cursor AND preserves manual redact blocks
    const withManualRedact = addVideoEffect(demoDoc, {
      id: "redact-1",
      kind: "redact",
      clipId: "clip-1",
      sourceStartMs: 2_000,
      sourceEndMs: 4_000,
      enabled: true,
      origin: "manual",
      rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.1 },
      mode: "blur",
      intensity: 16,
    });
    const rawSwitched = applyVideoEffectPreset(withManualRedact, "raw", parsed);
    expect(rawSwitched.globalEffects.preset).toBe("raw");
    expect(rawSwitched.globalEffects.backdrop.preset).toBe("none");
    expect(rawSwitched.globalEffects.cursor.mode).toBe("native-position");
    expect(rawSwitched.effects.map((e) => e.id)).toEqual(["redact-1"]);

    // Explicitly hiding cursor on clean raw doc allows direct passthrough copy
    const purePassthrough = setVideoGlobalEffects(
      createVideoProjectDocument({ ...SAMPLE_SOURCE, cursorHiddenInRaw: false }),
      { cursor: { mode: "hidden" } },
    );
    expect(needsVideoCompositeExport(purePassthrough)).toBe(false);
    expect(estimateVideoExportBytes(purePassthrough, "mp4-original").isOriginalDirectCopy).toBe(
      true,
    );
  });

  test("golden frame evaluation parity fixture (stage layout, clamped zoom crop, spring cursor, coordinate round-trip)", () => {
    const stage = computeStageLayout(1920, 1080, FRAME_PRESETS["pr-compact"], "auto");
    // 1080 / 720 = 1.5 scale -> padding 24 * 1.5 = 36, innerRadius 8 * 1.5 = 12
    expect(stage.padding).toBe(36);
    expect(stage.innerRadius).toBe(12);
    expect(stage.stageWidth).toBe(1992);
    expect(stage.stageHeight).toBe(1152);
    expect(stage.videoFrameRect).toEqual({ x: 36, y: 36, width: 1920, height: 1080 });

    const telemetry: VideoTelemetryData = {
      version: 1,
      cursorSamples: [
        { tMs: 0, x: 0.05, y: 0.05, shape: "arrow", inside: true },
        { tMs: 100, x: 0.25, y: 0.25, shape: "arrow", inside: true },
        { tMs: 200, x: 0.45, y: 0.35, shape: "arrow", inside: true },
        { tMs: 1_000, x: 0.08, y: 0.08, shape: "pointer", inside: true },
      ],
      clicks: [{ tMs: 1_000, x: 0.08, y: 0.08, button: "left" }],
      marks: [],
    };

    let doc = createVideoProjectDocument(SAMPLE_SOURCE, {
      preset: "demo-pro",
      backdropPreset: "pr-compact",
      telemetryRef: "telemetry.jsonl",
    });
    doc = addVideoEffect(doc, {
      id: "zoom-corner",
      kind: "zoom",
      clipId: "clip-1",
      sourceStartMs: 500,
      sourceEndMs: 2_500,
      enabled: true,
      origin: "manual",
      scale: 2.0,
      focusMode: "fixed-point",
      // Corner focus (0.05, 0.05) MUST clamp to (0.25, 0.25) at 2.0x so cropRect stays >= 0
      anchor: { x: 0.05, y: 0.05 },
      enterMs: 300,
      exitMs: 300,
      easing: "smooth",
    });

    const smoothed = buildSmoothedCursorTrack(
      telemetry.cursorSamples,
      doc.globalEffects.cursor.smoothing,
      telemetry.clicks,
    );
    const frame = evaluateVideoFrame(doc, telemetry, 1_140, smoothed);
    expect(frame.camera.scale).toBeCloseTo(2.0, 5);
    expect(frame.camera.centerX).toBeCloseTo(0.25, 5);
    expect(frame.camera.centerY).toBeCloseTo(0.25, 5);
    expect(frame.camera.cropRect).toEqual({ x: 0, y: 0, width: 0.5, height: 0.5 });
    expect(frame.cursor.ripples).toHaveLength(1);
    expect(frame.cursor.ripples[0]?.progress).toBeCloseTo(0.5, 5);

    // Stage <-> Source normalized coordinate round-trip accuracy < 1e-6
    const stagePt = sourceNormToStage(0.25, 0.25, frame.stage, frame.camera);
    expect(stagePt.x).toBeCloseTo(36 + 960, 4);
    expect(stagePt.y).toBeCloseTo(36 + 540, 4);
    const back = stageToSourceNorm(stagePt.x, stagePt.y, frame.stage, frame.camera);
    expect(back.x).toBeCloseTo(0.25, 6);
    expect(back.y).toBeCloseTo(0.25, 6);

    // Timeline layout tracks exact speed scaling
    const fastDoc = setVideoClipSpeed(doc, "clip-1", 2);
    expect(computeVideoTimelineLayout(fastDoc)[0]?.timelineDurationMs).toBe(8_000);
  });

  test("clip transitionIn fade only dims video alpha over opening 200ms (0.2s) and reaches 1.0 at 0.2s", () => {
    let baseDoc = createVideoProjectDocument({
      width: 1920,
      height: 1080,
      durationMs: 20_000,
      fps: 30,
      codec: "h264",
      hasSystemAudio: true,
      hasMicAudio: false,
    });
    const clipId = baseDoc.clips[0]!.id;
    // Trim clip to 1.7s–18.7s (17.0s output), matching user test scenario
    baseDoc = trimVideoClip(baseDoc, clipId, { startMs: 1_700, endMs: 18_700 });
    const fadeDoc = setVideoClipTransitionIn(baseDoc, clipId, "fade");

    expect(CLIP_FADE_IN_DURATION_MS).toBe(200);
    // Inside [0, 200ms): strictly ramps 0 -> 1 in output time
    expect(evaluateVideoFrame(fadeDoc, undefined, 0).clipFadeAlpha).toBe(0);
    expect(evaluateVideoFrame(baseDoc, undefined, 0).clipFadeAlpha).toBe(1);
    expect(evaluateVideoFrame(fadeDoc, undefined, 100).clipFadeAlpha).toBeCloseTo(0.5, 5);
    expect(evaluateVideoFrame(fadeDoc, undefined, 150).clipFadeAlpha).toBeCloseTo(0.75, 5);

    // At exactly 0.2s (200ms) and beyond (e.g. 1.5s): already 1.0, identical to transitionIn="none"
    expect(evaluateVideoFrame(fadeDoc, undefined, 200).clipFadeAlpha).toBe(1);
    expect(evaluateVideoFrame(baseDoc, undefined, 200).clipFadeAlpha).toBe(1);
    expect(evaluateVideoFrame(fadeDoc, undefined, 1_500).clipFadeAlpha).toBe(1);

    // On a split 2x-speed second clip, fade still spans 200ms in output time at clip start
    let splitDoc = splitVideoClip(baseDoc, clipId, 6_700); // clip1: 1.7–6.7s (5s), clip2: 6.7–18.7s (12s)
    const clip2Id = splitDoc.clips[1]!.id;
    splitDoc = setVideoClipSpeed(splitDoc, clip2Id, 2);
    splitDoc = setVideoClipTransitionIn(splitDoc, clip2Id, "fade");
    expect(evaluateVideoFrame(splitDoc, undefined, 5_000).clipFadeAlpha).toBe(0);
    expect(evaluateVideoFrame(splitDoc, undefined, 5_100).clipFadeAlpha).toBeCloseTo(0.5, 5);
    expect(evaluateVideoFrame(splitDoc, undefined, 5_200).clipFadeAlpha).toBe(1);
  });

  test("splitting a clip across spanning spotlight, callout, and zoom preserves seamless continuity at the split seam", () => {
    let doc = createVideoProjectDocument({
      width: 1440,
      height: 900,
      durationMs: 3_858,
      fps: 30,
      codec: "h264",
      hasSystemAudio: false,
      hasMicAudio: false,
    });
    const clipId = doc.clips[0]!.id;

    // Spotlight spanning 2.5s (1.0s–3.5s, fadeMs=180) matching exact user repro
    doc = addVideoEffect(doc, {
      id: "spot-1",
      kind: "spotlight",
      clipId,
      sourceStartMs: 1_000,
      sourceEndMs: 3_500,
      enabled: true,
      origin: "manual",
      rect: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
      dimOpacity: 0.58,
      radius: 10,
      fadeMs: 180,
    });
    // Faded callout & zoom also spanning 2.5s
    doc = addVideoEffect(doc, {
      id: "call-1",
      kind: "callout",
      clipId,
      sourceStartMs: 1_000,
      sourceEndMs: 3_500,
      enabled: true,
      origin: "manual",
      fadeMs: 180,
      annotation: {
        id: "ann-1",
        type: "rect",
        ink: "crimson",
        strokeWidth: 3.5,
        halo: true,
        rect: { x: 200, y: 200, width: 300, height: 180 },
        radius: 6,
        fillOpacity: 0,
      },
    });
    doc = addVideoEffect(doc, {
      id: "zoom-1",
      kind: "zoom",
      clipId,
      sourceStartMs: 1_000,
      sourceEndMs: 3_500,
      enabled: true,
      origin: "manual",
      scale: 1.8,
      focusMode: "fixed-point",
      anchor: { x: 0.5, y: 0.5 },
      enterMs: 320,
      exitMs: 380,
      easing: "smooth",
    });

    // Split clip right through the middle at 2.5s
    const splitDoc = splitVideoClip(doc, clipId, 2_500);
    expect(splitDoc.clips).toHaveLength(2);

    const spots = splitDoc.effects.filter((e) => e.kind === "spotlight");
    expect(spots).toHaveLength(2);
    expect(spots[0]?.fadeInMs).toBe(180);
    expect(spots[0]?.fadeOutMs).toBe(0);
    expect(spots[1]?.fadeInMs).toBe(0);
    expect(spots[1]?.fadeOutMs).toBe(180);

    // No brightness flash or disappearance at 2.4s, 2.499s, 2.5s, 2.501s, 2.6s!
    for (const tMs of [2_350, 2_400, 2_499, 2_500, 2_501, 2_600, 2_650]) {
      const frame = evaluateVideoFrame(splitDoc, undefined, tMs);
      expect(frame.spotlights).toHaveLength(1);
      expect(frame.spotlights[0]?.opacity).toBeCloseTo(1, 5);
      expect(frame.callouts).toHaveLength(1);
      expect(frame.callouts[0]?.opacity).toBeCloseTo(1, 5);
      expect(frame.camera.scale).toBeCloseTo(1.8, 5);
    }

    // Outer start (1.0s) and outer end (3.5s) still fade smoothly as before
    expect(evaluateVideoFrame(splitDoc, undefined, 1_090).spotlights[0]?.opacity).toBeCloseTo(
      0.5,
      5,
    );
    expect(evaluateVideoFrame(splitDoc, undefined, 3_410).spotlights[0]?.opacity).toBeCloseTo(
      0.5,
      5,
    );

    // Second split inside the right clip (at 3.0s) leaves middle piece seamless on BOTH sides
    const clip2Id = splitDoc.clips[1]!.id;
    const doubleSplitDoc = splitVideoClip(splitDoc, clip2Id, 3_000);
    const middleSpots = doubleSplitDoc.effects
      .filter((e) => e.kind === "spotlight")
      .filter((e) => e.clipId === clip2Id);
    expect(middleSpots).toHaveLength(1);
    expect(middleSpots[0]?.fadeInMs).toBe(0);
    expect(middleSpots[0]?.fadeOutMs).toBe(0);
    expect(evaluateVideoFrame(doubleSplitDoc, undefined, 2_500).spotlights[0]?.opacity).toBe(1);
    expect(evaluateVideoFrame(doubleSplitDoc, undefined, 2_950).spotlights[0]?.opacity).toBe(1);
    expect(evaluateVideoFrame(doubleSplitDoc, undefined, 3_000).spotlights[0]?.opacity).toBe(1);
  });

  test("parses, serializes, and evaluates telemetry keystrokes across shortcuts-only and all scopes", () => {
    const raw = [
      JSON.stringify({ t: 500, k: "key", label: "⌘K", s: true }),
      JSON.stringify({ t: 900, k: "key", label: "A", s: false }),
      JSON.stringify({ t: 1200, k: "key", label: "⌘C", s: true }),
    ].join("\n");
    const parsed = parseVideoTelemetryJsonl(raw);
    expect(parsed.keystrokes).toHaveLength(3);

    const roundTrip = parseVideoTelemetryJsonl(serializeVideoTelemetryJsonl(parsed));
    expect(roundTrip.keystrokes).toEqual(parsed.keystrokes);

    const shortcutsOnly = evaluateActiveKeystrokes(parsed.keystrokes, 1_400, {
      scope: "shortcuts-only",
    });
    expect(shortcutsOnly.map((p) => p.label)).toEqual(["⌘K", "⌘C"]);

    const allKeys = evaluateActiveKeystrokes(parsed.keystrokes, 1_400, { scope: "all" });
    expect(allKeys.map((p) => p.label)).toEqual(["⌘K", "A", "⌘C"]);

    // Keystrokes trigger composite export and populate EvaluatedVideoFrame.keystrokes when enabled
    let doc = createVideoProjectDocument(SAMPLE_SOURCE);
    doc = setVideoGlobalEffects(doc, {
      ...doc.globalEffects,
      keystrokes: { enabled: true, scope: "shortcuts-only", position: "bottom-center" },
    });
    expect(needsVideoCompositeExport(doc)).toBe(true);
    const frame = evaluateVideoFrame(doc, parsed, 1_400);
    expect(frame.keystrokes?.map((p) => p.label)).toEqual(["⌘K", "⌘C"]);
  });

  test("isolates keystrokes across trimmed-start and cut-out gaps while preserving zero-gap split continuity and clip speed timing", () => {
    const telemetry = parseVideoTelemetryJsonl(
      [
        JSON.stringify({ t: 1_800, k: "key", label: "⌘A", s: true }),
        JSON.stringify({ t: 2_300, k: "key", label: "⌘B", s: true }),
        JSON.stringify({ t: 3_800, k: "key", label: "⌘C", s: true }),
        JSON.stringify({ t: 4_200, k: "key", label: "⌘D", s: true }),
        JSON.stringify({ t: 6_000, k: "key", label: "⌘E", s: true }),
      ].join("\n"),
    );

    const baseDoc = setVideoGlobalEffects(createVideoProjectDocument(SAMPLE_SOURCE), {
      keystrokes: { enabled: true, scope: "shortcuts-only", position: "bottom-center" },
    });

    // 1) Trimmed-before start: clip starts at 2000ms, keystroke at 1800ms MUST NOT bleed in at 2100ms
    const trimmedDoc = trimVideoClip(baseDoc, baseDoc.clips[0]!.id, {
      startMs: 2_000,
      endMs: 6_000,
    });
    const trimmedFrame = evaluateVideoFrame(trimmedDoc, telemetry, 100); // sourceTimeMs = 2100
    expect(trimmedFrame.sourceTimeMs).toBe(2_100);
    expect(trimmedFrame.keystrokes ?? []).toHaveLength(0);

    // 2) Zero-gap split at 2500ms: keystroke at 2300ms MUST carry smoothly into right clip at 2600ms
    const splitDoc = splitVideoClip(trimmedDoc, trimmedDoc.clips[0]!.id, 2_500);
    const afterSeamFrame = evaluateVideoFrame(splitDoc, telemetry, 600); // sourceTimeMs = 2600
    expect(afterSeamFrame.sourceTimeMs).toBe(2_600);
    expect(afterSeamFrame.keystrokes?.map((p) => p.label)).toEqual(["⌘B"]);
    expect(afterSeamFrame.keystrokes?.[0]?.ageMs).toBeCloseTo(300, 5);
    expect(afterSeamFrame.keystrokes?.[0]?.alpha).toBeCloseTo(1, 5);

    // 3) Cut-out gap [2500, 4000): keystrokes at 2300ms (before cut) and 3800ms (inside cut) MUST NOT bleed into [4000, 8000]
    const cutDoc = splitVideoClip(splitDoc, splitDoc.clips[1]!.id, 4_000);
    const withGapDoc = deleteVideoClip(cutDoc, cutDoc.clips[1]!.id);
    // Clip 0 = [2000, 2500] (500ms timeline), Clip 1 = [4000, 6000]
    const afterGapFrame = evaluateVideoFrame(withGapDoc, telemetry, 600); // timeline 600 => clip 1 local 100 => source 4100
    expect(afterGapFrame.sourceTimeMs).toBe(4_100);
    expect(afterGapFrame.keystrokes ?? []).toHaveLength(0);
    // Keystroke at 4200ms inside clip 1 appears normally at source 4300ms
    const insideClip1Frame = evaluateVideoFrame(withGapDoc, telemetry, 800); // source 4300
    expect(insideClip1Frame.keystrokes?.map((p) => p.label)).toEqual(["⌘D"]);

    // 4) Speed-adjusted hold & fade: at 2x speed, keystroke at 6000ms has real age = (source - 6000) / 2
    const fastDoc = setVideoClipSpeed(baseDoc, baseDoc.clips[0]!.id, 2);
    // At timeline 3750ms => source 7500ms => ageMs = (7500 - 6000) / 2 = 750ms (still full alpha 1.0, NOT expired!)
    const fastMidFrame = evaluateVideoFrame(fastDoc, telemetry, 3_750);
    expect(fastMidFrame.sourceTimeMs).toBe(7_500);
    expect(fastMidFrame.keystrokes?.map((p) => p.label)).toEqual(["⌘E"]);
    expect(fastMidFrame.keystrokes?.[0]?.ageMs).toBeCloseTo(750, 5);
    expect(fastMidFrame.keystrokes?.[0]?.alpha).toBeCloseTo(1, 5);
    // At timeline 4420ms => source 8840ms => ageMs = 1420ms => remaining 80ms => alpha = 80 / 320 = 0.25
    const fastFadeFrame = evaluateVideoFrame(fastDoc, telemetry, 4_420);
    expect(fastFadeFrame.sourceTimeMs).toBe(8_840);
    expect(fastFadeFrame.keystrokes?.[0]?.ageMs).toBeCloseTo(1_420, 5);
    expect(fastFadeFrame.keystrokes?.[0]?.alpha).toBeCloseTo(0.25, 5);
    // At timeline 4500ms => source 9000ms => ageMs = 1500ms => faded out
    const fastExpiredFrame = evaluateVideoFrame(fastDoc, telemetry, 4_500);
    expect(fastExpiredFrame.keystrokes ?? []).toHaveLength(0);
  });

  test("preserves keystroke settings across applyVideoEffectPreset and normalizes malformed keystrokes JSON", () => {
    const keystrokesOnlyTelemetry: VideoTelemetryData = {
      version: 1,
      cursorSamples: [],
      clicks: [],
      marks: [],
      keystrokes: [{ tMs: 400, label: "⌘S", isShortcut: true }],
    };

    const initial = setVideoGlobalEffects(createVideoProjectDocument(SAMPLE_SOURCE), {
      keystrokes: { enabled: true, scope: "all", position: "bottom-right" },
    });
    const afterPreset = applyVideoEffectPreset(initial, "clean-frame", keystrokesOnlyTelemetry);
    expect(afterPreset.globalEffects.keystrokes).toEqual({
      enabled: true,
      scope: "all",
      position: "bottom-right",
    });
    // Keystrokes-only telemetry counts as hasTelemetry so clean-frame keeps enhanced cursor (not hidden)
    expect(afterPreset.globalEffects.cursor.mode).toBe("enhanced");
    const afterRawPreset = applyVideoEffectPreset(initial, "raw", keystrokesOnlyTelemetry);
    expect(afterRawPreset.globalEffects.cursor.mode).toBe("native-position");
    expect(afterRawPreset.globalEffects.keystrokes).toEqual({
      enabled: true,
      scope: "all",
      position: "bottom-right",
    });

    // Malformed keystrokes JSON must be normalized cleanly so Swift JSONDecoder never crashes
    const malformedDoc = {
      ...initial,
      globalEffects: {
        ...initial.globalEffects,
        keystrokes: { enabled: "truthy", scope: 123, position: "invalid-corner" },
      },
    } as unknown as ReturnType<typeof createVideoProjectDocument>;
    const normalized = migrateVideoDocumentToV2(malformedDoc);
    expect(normalized.globalEffects.keystrokes).toEqual({
      enabled: true,
      scope: "shortcuts-only",
      position: "bottom-center",
    });

    const nonObjectMalformed = {
      ...initial,
      globalEffects: {
        ...initial.globalEffects,
        keystrokes: "not-an-object",
      },
    } as unknown as ReturnType<typeof createVideoProjectDocument>;
    expect(migrateVideoDocumentToV2(nonObjectMalformed).globalEffects.keystrokes).toBeUndefined();
  });

  test("defaults baked-cursor recordings (cursorHiddenInRaw: false) to hidden vector cursor while preserving auto-zoom telemetry", () => {
    const bakedSource: VideoProjectSource = {
      ...SAMPLE_SOURCE,
      cursorHiddenInRaw: false,
    };
    const telemetry = {
      version: 1 as const,
      cursorSamples: [
        { tMs: 0, x: 0.2, y: 0.2, shape: "arrow" as const, inside: true },
        { tMs: 1_000, x: 0.6, y: 0.5, shape: "pointer" as const, inside: true },
      ],
      clicks: [{ tMs: 1_000, x: 0.6, y: 0.5, button: "left" as const }],
      marks: [],
    };
    const demoDoc = synthesizeInitialVideoDocument(bakedSource, telemetry, {
      ...DEFAULT_RECORDING_EFFECTS,
      preset: "demo-pro",
      autoZoom: true,
    });
    expect(demoDoc.globalEffects.cursor.mode).toBe("hidden");
    expect(demoDoc.effects.some((e) => e.kind === "zoom")).toBe(true);

    const rawDoc = synthesizeInitialVideoDocument(bakedSource, telemetry, {
      ...DEFAULT_RECORDING_EFFECTS,
      preset: "raw",
    });
    expect(rawDoc.globalEffects.cursor.mode).toBe("hidden");
    expect(needsVideoCompositeExport(rawDoc)).toBe(false);

    const switched = applyVideoEffectPreset(rawDoc, "clean-frame", telemetry);
    expect(switched.globalEffects.cursor.mode).toBe("hidden");

    const reset = resetVideoProjectEdits(demoDoc);
    expect(reset.globalEffects.cursor.mode).toBe("hidden");
  });

  test("recovers legacy epoch-shifted telemetry.jsonl and preserves late end-of-clip auto-zoom clicks", () => {
    // Reproduces legacy pre-fix macOS recordings where t was shifted by CFAbsoluteTime - monotonicHost (~817B ms)
    const epochBase = 817_199_138_777;
    const legacyJsonl = [
      JSON.stringify({ t: epochBase, k: "c", x: 0.2, y: 0.3, s: "arrow", in: true }),
      JSON.stringify({ t: epochBase + 6_418, k: "click", x: 0.55, y: 0.37, b: "left" }),
      JSON.stringify({ t: epochBase + 8_850, k: "click", x: 0.82, y: 0.22, b: "right" }),
      JSON.stringify({ t: epochBase + 8_917, k: "c", x: 0.82, y: 0.22, s: "pointer", in: true }),
    ].join("\n");

    const parsed = parseVideoTelemetryJsonl(legacyJsonl, 9_090);
    expect(parsed.cursorSamples).toHaveLength(2);
    expect(parsed.cursorSamples[0]?.tMs).toBe(0);
    expect(parsed.clicks.map((c) => [c.tMs, c.button])).toEqual([
      [6_418, "left"],
      [8_850, "right"],
    ]);

    // Both the mid-clip click and the late click (240ms before clip end) generate valid >=500ms zoom blocks
    const zooms = generateAutoZoomBlocks(parsed, "clip-1", 0, 9_090);
    expect(zooms).toHaveLength(2);
    expect(zooms[1]?.sourceEndMs).toBe(9_090);
    expect((zooms[1]?.sourceEndMs ?? 0) - (zooms[1]?.sourceStartMs ?? 0)).toBeGreaterThanOrEqual(
      500,
    );

    // Corrupt file with implausible multi-hour span MUST NOT be rebased
    const corruptJsonl = [
      JSON.stringify({ t: epochBase, k: "c", x: 0.2, y: 0.3, s: "arrow", in: true }),
      JSON.stringify({ t: epochBase + 60_000, k: "click", x: 0.5, y: 0.5, b: "left" }),
    ].join("\n");
    const corruptParsed = parseVideoTelemetryJsonl(corruptJsonl, 9_090);
    expect(corruptParsed.cursorSamples).toHaveLength(0);
    expect(corruptParsed.clicks).toHaveLength(0);
  });

  test("splits distinct click regions into fixed-point zooms, trims tail on departure/exit, and never chases off-screen cursor in follow-cursor mode", () => {
    // Reproduces real 5.1s recording where clicks at two distinct buttons were followed by moving down to hit HUD Stop
    const telemetry: VideoTelemetryData = {
      version: 1,
      cursorSamples: [
        { tMs: 900, x: 0.8, y: 0.08, shape: "arrow", inside: true },
        { tMs: 1_700, x: 0.81, y: 0.09, shape: "pointer", inside: true },
        { tMs: 2_400, x: 0.78, y: 0.13, shape: "arrow", inside: true },
        { tMs: 3_050, x: 0.72, y: 0.2, shape: "arrow", inside: true },
        { tMs: 3_500, x: 0.72, y: 0.2, shape: "arrow", inside: true },
        { tMs: 3_820, x: 0.66, y: 0.48, shape: "arrow", inside: true },
        { tMs: 4_140, x: 0.72, y: 1.0, shape: "arrow", inside: false },
      ],
      clicks: [
        { tMs: 994, x: 0.8, y: 0.084, button: "left" },
        { tMs: 1_673, x: 0.811, y: 0.094, button: "left" },
        { tMs: 3_095, x: 0.722, y: 0.197, button: "left" },
        { tMs: 3_339, x: 0.722, y: 0.197, button: "left" },
        { tMs: 3_491, x: 0.722, y: 0.197, button: "left" },
      ],
      marks: [],
    };

    const zooms = generateAutoZoomBlocks(telemetry, "clip-1", 0, 5_127);
    expect(zooms).toHaveLength(2);
    expect(zooms[0]?.focusMode).toBe("fixed-point");
    expect(zooms[1]?.focusMode).toBe("fixed-point");
    expect(zooms[0]?.anchor.x).toBeCloseTo(0.8055, 2);
    expect(zooms[1]?.anchor.y).toBeCloseTo(0.197, 2);
    // Block 1 cleanly releases before Block 2 starts; Block 2 finishes before cursor exits frame at 4140ms
    expect(zooms[0]!.sourceEndMs).toBeLessThan(zooms[1]!.sourceStartMs);
    expect(zooms[1]!.sourceEndMs).toBeLessThan(4_140);

    // Manual follow-cursor zoom MUST hold last inside position rather than slamming to clamped y=1.0 when cursor exits
    const followDoc = addVideoEffect(
      createVideoProjectDocument({ ...SAMPLE_SOURCE, durationMs: 5_127 }, { preset: "raw" }),
      {
        id: "manual-follow",
        kind: "zoom",
        clipId: "clip-1",
        sourceStartMs: 3_000,
        sourceEndMs: 5_000,
        enabled: true,
        origin: "manual",
        scale: 2.0,
        focusMode: "follow-cursor",
        anchor: { x: 0.5, y: 0.5 },
        enterMs: 0,
        exitMs: 0,
        easing: "smooth",
      },
    );
    const insideFrame = evaluateVideoFrame(followDoc, telemetry, 3_820);
    const exitedFrame = evaluateVideoFrame(followDoc, telemetry, 4_500);
    expect(exitedFrame.camera.centerY).toBeCloseTo(insideFrame.camera.centerY, 4);
    expect(exitedFrame.camera.centerY).toBeLessThan(0.6);
  });
});
