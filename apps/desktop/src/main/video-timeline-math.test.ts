import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  EMPTY_VIDEO_TELEMETRY,
  addVideoEffect,
  createHistoryStack,
  createVideoProjectDocument,
  evaluateVideoFrame,
  pushHistoryState,
  setVideoClipSpeed,
  setVideoGlobalEffects,
  splitVideoClip,
  timelineMsToSourceTime,
  trimVideoClip,
  undoHistory,
  updateVideoEffect,
  type CalloutAnnotationNode,
  type CalloutEffectBlock,
  type VideoTelemetryData,
} from "@snap/core";
import {
  applyCalloutStageDrag,
  buildClipWaveformSvgPaths,
  centerCalloutAnnotation,
  computeDraggedEffectSourceRange,
  computeEffectHandleLayout,
  computeNudgedEffectSourceEndMs,
  computePlayheadScrollTarget,
  computeTrackWidthPx,
  computeTrimmedClipSourceRange,
  computeVideoExportSyncState,
  computeZoomAnchoredScrollLeft,
  estimateCalloutSourceBounds,
  getPlayheadVisibility,
  hitTestCalloutAnnotation,
  resolveClipTimeBasis,
  resolveEffectTimeBasis,
  resolveInitialExportedArtifact,
  resolveVideoCursorCapability,
  WAVEFORM_SILENCE_FLOOR,
} from "../renderer/src/studio/video-timeline-math";

describe("video-timeline-math", () => {
  it("keeps a 2s playhead anchored inside the viewport across high-zoom changes instead of sticking at 0s", () => {
    const viewportWidth = 720;
    const totalDurationMs = 4000;
    const playheadMs = 2000;

    // 1x -> 4x: track grows from 720px to 2880px; 2s moves from 360px to 1440px.
    // Preserving the 360px viewport anchor yields scrollLeft = 1080px instead of 0px.
    const scroll4x = computeZoomAnchoredScrollLeft({
      prevZoom: 1,
      nextZoom: 4,
      prevScrollLeft: 0,
      viewportWidth,
      playheadMs,
      totalDurationMs,
    });
    const track4x = computeTrackWidthPx(viewportWidth, 4);
    const playhead4x = (playheadMs / totalDurationMs) * track4x;
    assert.equal(scroll4x, 1080);
    assert.equal(getPlayheadVisibility(playhead4x, scroll4x, viewportWidth), "visible");

    // 4x -> 8x: track grows to 5760px; 2s moves to 2880px -> scrollLeft = 2520px
    const scroll8x = computeZoomAnchoredScrollLeft({
      prevZoom: 4,
      nextZoom: 8,
      prevScrollLeft: scroll4x,
      viewportWidth,
      playheadMs,
      totalDurationMs,
    });
    const track8x = computeTrackWidthPx(viewportWidth, 8);
    const playhead8x = (playheadMs / totalDurationMs) * track8x;
    assert.equal(scroll8x, 2520);
    assert.equal(getPlayheadVisibility(playhead8x, scroll8x, viewportWidth), "visible");

    // 8x -> 1x fit resets strictly to scrollLeft = 0
    assert.equal(
      computeZoomAnchoredScrollLeft({
        prevZoom: 8,
        nextZoom: 1,
        prevScrollLeft: scroll8x,
        viewportWidth,
        playheadMs,
        totalDurationMs,
      }),
      0,
    );
  });

  it("re-centers the playhead when zooming in while the playhead was scrolled off-screen", () => {
    const viewportWidth = 720;
    const totalDurationMs = 6000;
    const playheadMs = 2000;

    // Suppose user scrolled back to 0px while at 4x (2s is at 960px, outside [0, 720])
    const scroll6x = computeZoomAnchoredScrollLeft({
      prevZoom: 4,
      nextZoom: 6,
      prevScrollLeft: 0,
      viewportWidth,
      playheadMs,
      totalDurationMs,
    });
    const track6x = computeTrackWidthPx(viewportWidth, 6);
    const playhead6x = (playheadMs / totalDurationMs) * track6x;
    assert.equal(scroll6x, Math.round(playhead6x - viewportWidth * 0.5));
    assert.equal(getPlayheadVisibility(playhead6x, scroll6x, viewportWidth), "visible");
  });

  it("keeps playhead visible at extreme start and end timestamps for all zoom levels", () => {
    const viewportWidth = 640;
    const totalDurationMs = 5000;
    for (const playheadMs of [0, 150, 2500, 4850, 5000]) {
      for (const nextZoom of [1, 2, 4, 8]) {
        const scroll = computeZoomAnchoredScrollLeft({
          prevZoom: 1,
          nextZoom,
          prevScrollLeft: 0,
          viewportWidth,
          playheadMs,
          totalDurationMs,
        });
        const track = computeTrackWidthPx(viewportWidth, nextZoom);
        const playheadPx = (playheadMs / totalDurationMs) * track;
        assert.ok(scroll >= 0);
        assert.ok(scroll <= Math.max(0, track - viewportWidth));
        assert.equal(getPlayheadVisibility(playheadPx, scroll, viewportWidth), "visible");
      }
    }
  });

  it("computes playhead visibility, playback follow paging, and explicit centering accurately", () => {
    assert.equal(getPlayheadVisibility(100, 300, 720), "left");
    assert.equal(getPlayheadVisibility(500, 300, 720), "visible");
    assert.equal(getPlayheadVisibility(1200, 300, 720), "right");

    // Within safe interior margin during playback -> no scroll jitter
    assert.equal(
      computePlayheadScrollTarget({
        playheadPx: 600,
        scrollLeft: 300,
        viewportWidth: 720,
        trackWidthPx: 2880,
        mode: "follow",
      }),
      300,
    );

    // Crossing right margin during playback -> pages forward leaving 25% lead-in
    assert.equal(
      computePlayheadScrollTarget({
        playheadPx: 1000,
        scrollLeft: 300,
        viewportWidth: 720,
        trackWidthPx: 2880,
        mode: "follow",
      }),
      820,
    );

    // Explicit center mode centers playhead in viewport
    assert.equal(
      computePlayheadScrollTarget({
        playheadPx: 1440,
        scrollLeft: 0,
        viewportWidth: 720,
        trackWidthPx: 2880,
        mode: "center",
      }),
      1080,
    );
  });

  it("enlarges effect edge handle hit zones while reserving a central move zone on narrow blocks", () => {
    const regular = computeEffectHandleLayout(120);
    assert.equal(regular.hitWidthPx, 14);
    assert.equal(regular.outsidePx, 5);
    assert.equal(regular.insidePx, 9);

    const narrow = computeEffectHandleLayout(18);
    assert.equal(narrow.hitWidthPx, 10);
    assert.ok(18 - narrow.insidePx * 2 >= 8);
  });

  it("reproduces trimmed-clip offset and resolves output 6.0-8.5s alongside explicit source 7.7-10.2s", () => {
    let doc = createVideoProjectDocument({
      width: 1280,
      height: 720,
      durationMs: 20_000,
      fps: 30,
      codec: "h264",
      hasSystemAudio: false,
      hasMicAudio: false,
    });
    const clipId = doc.clips[0]!.id;
    // Trim source to 1.7s - 18.7s -> 17.0s output clip
    doc = trimVideoClip(doc, clipId, { startMs: 1_700, endMs: 18_700 });

    const mapping = timelineMsToSourceTime(doc, 6_000);
    assert.ok(mapping);
    assert.equal(mapping.sourceTimeMs, 7_700);

    const callout: CalloutEffectBlock = {
      id: "callout-1",
      kind: "callout",
      clipId,
      sourceStartMs: 7_700,
      sourceEndMs: 10_200,
      enabled: true,
      origin: "manual",
      fadeMs: 180,
      annotation: {
        id: "ann-1",
        type: "rect",
        ink: "crimson",
        strokeWidth: 3.5,
        halo: true,
        rect: { x: 100, y: 100, width: 200, height: 120 },
        radius: 6,
        fillOpacity: 0,
      },
    };
    doc = addVideoEffect(doc, callout);

    const effectBasis = resolveEffectTimeBasis(doc, callout);
    assert.ok(effectBasis);
    // Primary output time matches timeline & preview (6.0s - 8.5s)
    assert.equal(effectBasis.timelineStartMs, 6_000);
    assert.equal(effectBasis.timelineEndMs, 8_500);
    assert.equal(effectBasis.timelineDurationMs, 2_500);
    // Secondary explicit source time preserves exact media anchor (7.7s - 10.2s)
    assert.equal(effectBasis.sourceStartMs, 7_700);
    assert.equal(effectBasis.sourceEndMs, 10_200);
    assert.equal(effectBasis.differsFromSource, true);

    const clipBasis = resolveClipTimeBasis(doc, clipId);
    assert.ok(clipBasis);
    assert.equal(clipBasis.timelineStartMs, 0);
    assert.equal(clipBasis.timelineEndMs, 17_000);
    assert.equal(clipBasis.sourceStartMs, 1_700);
    assert.equal(clipBasis.sourceEndMs, 18_700);
    assert.equal(clipBasis.differsFromSource, true);

    // Further trimming 1s off the front shifts output range to 5.0-7.5s while keeping source locked at 7.7-10.2s
    const retrimmed = trimVideoClip(doc, clipId, { startMs: 2_700, endMs: 18_700 });
    const afterTrimBasis = resolveEffectTimeBasis(retrimmed, retrimmed.effects[0]!);
    assert.ok(afterTrimBasis);
    assert.equal(afterTrimBasis.timelineStartMs, 5_000);
    assert.equal(afterTrimBasis.timelineEndMs, 7_500);
    assert.equal(afterTrimBasis.sourceStartMs, 7_700);
    assert.equal(afterTrimBasis.sourceEndMs, 10_200);
  });

  it("handles speed-adjusted multi-clip output nudging and drag/trim conversions accurately", () => {
    let doc = createVideoProjectDocument({
      width: 1280,
      height: 720,
      durationMs: 20_000,
      fps: 30,
      codec: "h264",
      hasSystemAudio: false,
      hasMicAudio: false,
    });
    const firstClipId = doc.clips[0]!.id;
    // Split at 10s, trim clip 1 to 0-4s, set clip 2 (10-20s) to 2x speed (output 4s - 9s)
    doc = splitVideoClip(doc, firstClipId, 10_000);
    const clip1 = doc.clips[0]!;
    const clip2 = doc.clips[1]!;
    doc = trimVideoClip(doc, clip1.id, { startMs: 0, endMs: 4_000 });
    doc = setVideoClipSpeed(doc, clip2.id, 2);

    const effect: CalloutEffectBlock = {
      id: "callout-speed",
      kind: "callout",
      clipId: clip2.id,
      sourceStartMs: 12_000, // 1s into 2x clip -> output 5.0s
      sourceEndMs: 16_000, // 3s into 2x clip -> output 7.0s (2.0s output duration)
      enabled: true,
      origin: "manual",
      fadeMs: 180,
      annotation: {
        id: "ann-2",
        type: "arrow",
        ink: "crimson",
        strokeWidth: 3.5,
        halo: true,
        start: { x: 100, y: 100 },
        end: { x: 220, y: 160 },
      },
    };
    doc = addVideoEffect(doc, effect);

    const basis = resolveEffectTimeBasis(doc, effect);
    assert.ok(basis);
    assert.equal(basis.timelineStartMs, 5_000);
    assert.equal(basis.timelineEndMs, 7_000);
    assert.equal(basis.timelineDurationMs, 2_000);

    // +0.5s output nudge on a 2x clip adds +1000ms source -> output 7.5s
    const nudgedEnd = computeNudgedEffectSourceEndMs({
      effect,
      clip: basis.clip,
      deltaTimelineMs: 500,
    });
    assert.equal(nudgedEnd, 17_000);

    // Dragging effect right by +500ms timeline moves source by +1000ms (with snapping support)
    const moved = computeDraggedEffectSourceRange({
      mode: "move",
      origSourceStartMs: 12_000,
      origSourceEndMs: 16_000,
      clipSourceStartMs: 10_000,
      clipSourceEndMs: 20_000,
      clipTimelineStartMs: 4_000,
      speed: 2,
      deltaTimelineMs: 500,
    });
    assert.equal(moved.sourceStartMs, 13_000);
    assert.equal(moved.sourceEndMs, 17_000);

    // Right-edge trim snapping to timeline anchor 7.5s converts cleanly back to 17.0s source
    const trimmedRight = computeDraggedEffectSourceRange({
      mode: "right",
      origSourceStartMs: 12_000,
      origSourceEndMs: 16_000,
      clipSourceStartMs: 10_000,
      clipSourceEndMs: 20_000,
      clipTimelineStartMs: 4_000,
      speed: 2,
      deltaTimelineMs: 480,
      snapTimelineMs: () => ({ ms: 7_500, snapped: 7_500 }),
    });
    assert.equal(trimmedRight.sourceEndMs, 17_000);
    assert.equal(trimmedRight.snappedTimelineMs, 7_500);

    // Clip trim using stable startPxPerMs converts linearly without 1x-zoom feedback drift
    const clipTrim = computeTrimmedClipSourceRange({
      edge: "left",
      origStartMs: 1_700,
      origEndMs: 18_700,
      sourceDurationMs: 20_000,
      speed: 1,
      deltaPx: 50,
      startPxPerMs: 0.05, // 50px = 1000ms
    });
    assert.deepEqual(clipTrim, { startMs: 2_700, endMs: 18_700 });
  });

  it("classifies baked-in cursor recordings honestly across all 4 cursor capability states", () => {
    const trackTelemetry: VideoTelemetryData = {
      ...EMPTY_VIDEO_TELEMETRY,
      cursorSamples: [
        { tMs: 1_000, x: 0.4, y: 0.5, shape: "ibeam", inside: true },
        { tMs: 2_400, x: 0.6, y: 0.5, shape: "arrow", inside: true },
      ],
    };

    // Case 2 (exact 3.8s legacy recording repro): cursor baked into raw.mp4 + no telemetry
    const legacyBakedDoc = createVideoProjectDocument({
      width: 1440,
      height: 900,
      durationMs: 3_858,
      fps: 30,
      codec: "h264",
      hasSystemAudio: false,
      hasMicAudio: false,
    });
    assert.equal(legacyBakedDoc.globalEffects.cursor.mode, "hidden");
    const legacyNativeDoc = setVideoGlobalEffects(legacyBakedDoc, {
      cursor: { mode: "native-position" },
    });
    // Vector cursor overlay is invisible in BOTH "hidden" and "native-position" when telemetry is absent
    assert.equal(
      evaluateVideoFrame(legacyBakedDoc, EMPTY_VIDEO_TELEMETRY, 1_000).cursor.visible,
      false,
    );
    assert.equal(
      evaluateVideoFrame(legacyNativeDoc, EMPTY_VIDEO_TELEMETRY, 1_000).cursor.visible,
      false,
    );
    assert.equal(
      evaluateVideoFrame(legacyBakedDoc, EMPTY_VIDEO_TELEMETRY, 2_400).cursor.visible,
      false,
    );

    const bakedCap = resolveVideoCursorCapability(legacyBakedDoc, EMPTY_VIDEO_TELEMETRY);
    assert.equal(bakedCap.canHideSystemCursor, false);
    assert.equal(bakedCap.hasCursorTrack, false);
    assert.equal(bakedCap.controlsUnavailable, true);
    assert.equal(bakedCap.pillLabel, "内置光标");
    assert.equal(bakedCap.notice?.tone, "warning");

    // Case 1: v2 recording with cursorHiddenInRaw=true + cursor telemetry -> full controls, no notice
    const v2Doc = createVideoProjectDocument(
      {
        width: 1440,
        height: 900,
        durationMs: 3_858,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
        cursorHiddenInRaw: true,
      },
      { telemetryRef: "telemetry.jsonl", cursorMode: "hidden" },
    );
    const fullCap = resolveVideoCursorCapability(v2Doc, trackTelemetry);
    assert.equal(fullCap.canHideSystemCursor, true);
    assert.equal(fullCap.hasCursorTrack, true);
    assert.equal(fullCap.controlsUnavailable, false);
    assert.equal(fullCap.disabledModes.size, 0);
    assert.equal(fullCap.pillLabel, "隐藏光标");
    assert.equal(fullCap.notice, null);

    // Case 3: raw video has baked-in cursor, yet telemetry track also exists -> warns that hidden only hides overlay
    const hybridCap = resolveVideoCursorCapability(legacyBakedDoc, trackTelemetry);
    assert.equal(hybridCap.canHideSystemCursor, false);
    assert.equal(hybridCap.hasCursorTrack, true);
    assert.equal(hybridCap.controlsUnavailable, false);
    assert.equal(hybridCap.pillLabel, "内置光标");
    assert.equal(hybridCap.notice?.tone, "warning");

    // Case 4: raw video hid cursor, but telemetry track is empty -> disables enhanced / native-position
    const noTrackCap = resolveVideoCursorCapability(v2Doc, EMPTY_VIDEO_TELEMETRY);
    assert.equal(noTrackCap.canHideSystemCursor, true);
    assert.equal(noTrackCap.hasCursorTrack, false);
    assert.equal(noTrackCap.controlsUnavailable, false);
    assert.equal(noTrackCap.disabledModes.has("enhanced"), true);
    assert.equal(noTrackCap.disabledModes.has("native-position"), true);
    assert.equal(noTrackCap.disabledModes.has("hidden"), false);
    assert.equal(noTrackCap.pillLabel, "隐藏光标");
    assert.equal(noTrackCap.notice?.tone, "info");
  });

  it("renders newly added callouts immediately at start frame, coalesces continuous text edits into one undo step, and supports stage hit-test & drag", () => {
    // 1. Reproduce start-frame visibility: fadeMs=180 was invisible at exact 2.0s start; fadeMs=0 is immediately visible at 2.0s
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

    const fadedLegacyCallout: CalloutEffectBlock = {
      id: "callout-faded",
      kind: "callout",
      clipId,
      sourceStartMs: 2_000,
      sourceEndMs: 3_858,
      enabled: true,
      origin: "manual",
      fadeMs: 180,
      annotation: {
        id: "ann-faded",
        type: "arrow",
        ink: "crimson",
        strokeWidth: 3.5,
        halo: true,
        start: { x: 460, y: 560 },
        end: { x: 750, y: 410 },
      },
    };
    const fadedDoc = addVideoEffect(doc, fadedLegacyCallout);
    assert.equal(evaluateVideoFrame(fadedDoc, EMPTY_VIDEO_TELEMETRY, 2_000).callouts.length, 0);
    assert.equal(evaluateVideoFrame(fadedDoc, EMPTY_VIDEO_TELEMETRY, 2_500).callouts.length, 1);

    const immediateTextCallout: CalloutEffectBlock = {
      id: "callout-text",
      kind: "callout",
      clipId,
      sourceStartMs: 2_000,
      sourceEndMs: 3_858,
      enabled: true,
      origin: "manual",
      fadeMs: 0,
      annotation: {
        id: "ann-text",
        type: "text",
        ink: "obsidian",
        strokeWidth: 2,
        halo: true,
        position: { x: 520, y: 200 },
        text: "重点说明",
        fontSize: 28,
        fontFamily: "sans",
        withPill: true,
      },
    };
    doc = addVideoEffect(doc, immediateTextCallout);
    const frameAtStart = evaluateVideoFrame(doc, EMPTY_VIDEO_TELEMETRY, 2_000);
    assert.equal(frameAtStart.callouts.length, 1);
    assert.equal(frameAtStart.callouts[0]?.opacity, 1);

    // 2. Continuous text editing ("测试文字") coalesces into a single undo step even across IME pauses
    let history = createHistoryStack(doc);
    const sessionKey = "callout-text:callout-text:1";
    const typingSteps = ["测", "测试", "测试文", "测试文字"];
    let t = 1_000;
    for (const nextText of typingSteps) {
      t += 900; // simulate slower Chinese IME commit pauses (>400ms default window)
      const nextDoc = updateVideoEffect(history.present, "callout-text", (eff) =>
        eff.kind === "callout" && eff.annotation.type === "text"
          ? { ...eff, annotation: { ...eff.annotation, text: nextText } }
          : eff,
      );
      history = pushHistoryState(history, nextDoc, {
        coalesceKey: sessionKey,
        coalesceWindowMs: Number.POSITIVE_INFINITY,
        timestamp: t,
      });
    }
    assert.equal(history.past.length, 1);
    const afterOneUndo = undoHistory(history);
    const restoredEff = afterOneUndo.present.effects.find((e) => e.id === "callout-text");
    assert.ok(
      restoredEff && restoredEff.kind === "callout" && restoredEff.annotation.type === "text",
    );
    assert.equal(restoredEff.annotation.text, "重点说明");

    // 3. Stage hit-testing, direct drag, arrow endpoint resize, and centering work cleanly
    const textAnn = immediateTextCallout.annotation;
    const textBounds = estimateCalloutSourceBounds(textAnn);
    const textHit = hitTestCalloutAnnotation(
      textAnn,
      { x: textBounds.x + textBounds.width / 2, y: textBounds.y + textBounds.height / 2 },
      1440,
      900,
    );
    assert.equal(textHit, "callout-move");
    const movedText = applyCalloutStageDrag(textAnn, "callout-move", { x: 120, y: -40 }, 1440, 900);
    assert.equal(movedText.type, "text");
    if (movedText.type === "text") {
      assert.deepEqual(movedText.position, { x: 640, y: 160 });
    }

    const arrowAnn: CalloutAnnotationNode = fadedLegacyCallout.annotation;
    assert.equal(
      hitTestCalloutAnnotation(arrowAnn, { x: 752, y: 412 }, 1440, 900),
      "callout-arrow-end",
    );
    assert.equal(
      hitTestCalloutAnnotation(arrowAnn, { x: 462, y: 558 }, 1440, 900),
      "callout-arrow-start",
    );
    assert.equal(hitTestCalloutAnnotation(arrowAnn, { x: 605, y: 485 }, 1440, 900), "callout-move");
    const aimedArrow = applyCalloutStageDrag(
      arrowAnn,
      "callout-arrow-end",
      { x: 50, y: -30 },
      1440,
      900,
    );
    assert.equal(aimedArrow.type, "arrow");
    if (aimedArrow.type === "arrow") {
      assert.deepEqual(aimedArrow.start, { x: 460, y: 560 });
      assert.deepEqual(aimedArrow.end, { x: 800, y: 380 });
    }

    const centeredText = centerCalloutAnnotation(textAnn, 1440, 900);
    const centeredBounds = estimateCalloutSourceBounds(centeredText);
    assert.ok(Math.abs(centeredBounds.x + centeredBounds.width / 2 - 720) <= 2);
    assert.ok(Math.abs(centeredBounds.y + centeredBounds.height / 2 - 450) <= 2);
  });

  it("closes Round-17 Studio export preset sync: detects verifiedExportPreset mismatch against document.exportPreset", () => {
    const baseSource = {
      durationMs: 4_000,
      width: 1280,
      height: 720,
      fps: 30,
      codec: "h264",
      hasSystemAudio: false,
      hasMicAudio: false,
      byteSize: 2_000_000,
      cursorHiddenInRaw: false,
    };

    // Document requests mp4-pr-10mb, but verified exported.mp4 on disk was produced by mp4-original
    const prDoc = createVideoProjectDocument(baseSource, { exportPreset: "mp4-pr-10mb" });
    const mismatchedInitial = resolveInitialExportedArtifact(
      prDoc,
      "/tmp/captures/item-1/exported.mp4",
      1_500_000,
      "mp4-original",
    );
    assert.ok(mismatchedInitial);
    assert.equal(mismatchedInitial.preset, "mp4-original");

    const mismatchedSync = computeVideoExportSyncState(prDoc, mismatchedInitial);
    assert.equal(mismatchedSync.activeExportMatchesDoc, false);
    assert.equal(mismatchedSync.needsExportSync, true);

    // Switching doc back to mp4-original matches the verified mp4-original artifact
    const matchingOrigSync = computeVideoExportSyncState(
      { ...prDoc, exportPreset: "mp4-original" },
      mismatchedInitial,
    );
    assert.equal(matchingOrigSync.activeExportMatchesDoc, true);
    assert.equal(matchingOrigSync.needsExportSync, false);

    // Reversed: doc has mp4-original, verified artifact on disk was produced by mp4-pr-10mb
    const origDoc = createVideoProjectDocument(baseSource, { exportPreset: "mp4-original" });
    const prArtifact = resolveInitialExportedArtifact(
      origDoc,
      "/tmp/captures/item-1/exported.mp4",
      900_000,
      "mp4-pr-10mb",
    );
    assert.equal(prArtifact?.preset, "mp4-pr-10mb");
    const origWithPrExportSync = computeVideoExportSyncState(origDoc, prArtifact);
    assert.equal(origWithPrExportSync.activeExportMatchesDoc, false);
    assert.equal(
      origWithPrExportSync.needsExportSync,
      true,
      "Round-18 P2-7: Unedited mp4-original doc with temporary PR export MUST require sync",
    );

    // Switching doc preset to mp4-pr-10mb aligns cleanly with the PR artifact
    const switchedToPrSync = computeVideoExportSyncState(
      { ...origDoc, exportPreset: "mp4-pr-10mb" },
      prArtifact,
    );
    assert.equal(switchedToPrSync.activeExportMatchesDoc, true);
    assert.equal(switchedToPrSync.needsExportSync, false);

    // Round-18 P2-7: Legacy exported.mp4 with missing verifiedExportPreset MUST NOT fabricate sync
    const gifDoc = createVideoProjectDocument(baseSource, { exportPreset: "gif-compact" });
    assert.equal(
      resolveInitialExportedArtifact(gifDoc, "/tmp/captures/item-1/exported.mp4", 900_000),
      null,
    );
    assert.equal(
      resolveInitialExportedArtifact(prDoc, "/tmp/captures/item-1/exported.mp4", 900_000),
      null,
    );
    assert.equal(
      resolveInitialExportedArtifact(
        origDoc,
        "/tmp/captures/item-1/exported.mp4",
        900_000,
        "gif-compact",
      ),
      null,
    );

    // Matching mp4-pr-10mb artifact marks export in sync
    const matchingPrArtifact = resolveInitialExportedArtifact(
      prDoc,
      "/tmp/captures/item-1/exported.mp4",
      900_000,
      "mp4-pr-10mb",
    );
    const syncedPr = computeVideoExportSyncState(prDoc, matchingPrArtifact);
    assert.equal(syncedPr.activeExportMatchesDoc, true);
    assert.equal(syncedPr.needsExportSync, false);

    // Round-19 P2-2: Legacy cross-preset export flagged verifiedExportStale MUST yield needsExportSync=true
    const staleArtifact = resolveInitialExportedArtifact(
      origDoc,
      undefined,
      900_000,
      undefined,
      true,
    );
    assert.ok(staleArtifact);
    assert.equal(staleArtifact.docSignature, "__stale_export__");
    const staleSync = computeVideoExportSyncState(origDoc, staleArtifact);
    assert.equal(staleSync.activeExportMatchesDoc, false);
    assert.equal(
      staleSync.needsExportSync,
      true,
      "Round-19 P2-2: Stale legacy cross-preset export MUST force needsExportSync=true on unedited mp4-original doc",
    );
  });

  it("returns null for silent or sub-noise-floor clips and builds segmented SVG area paths for audible runs", () => {
    // Pure silence, sub-floor noise, empty, and invalid durations must render nothing
    assert.equal(
      buildClipWaveformSvgPaths({
        peaks: [0, 0, WAVEFORM_SILENCE_FLOOR, -0.2, Number.NaN],
        sourceStartMs: 0,
        sourceEndMs: 5_000,
        sourceDurationMs: 5_000,
      }),
      null,
    );
    assert.equal(
      buildClipWaveformSvgPaths({
        peaks: [],
        sourceStartMs: 0,
        sourceEndMs: 5_000,
        sourceDurationMs: 5_000,
      }),
      null,
    );
    assert.equal(
      buildClipWaveformSvgPaths({
        peaks: [0.5, 0.8],
        sourceStartMs: 2_000,
        sourceEndMs: 2_000,
        sourceDurationMs: 5_000,
      }),
      null,
    );

    // Two speech islands separated by silence produce two independent closed area sub-paths and two stroke sub-paths
    const segmented = buildClipWaveformSvgPaths({
      peaks: [0, 0.5, 0.9, 0, 0, 0.4, 0],
      sourceStartMs: 0,
      sourceEndMs: 7_000,
      sourceDurationMs: 7_000,
      viewBoxWidth: 600,
      viewBoxHeight: 100,
    });
    assert.ok(segmented);
    assert.equal(segmented.areaPath.split("Z").length - 1, 2);
    assert.equal(segmented.strokePath.split("M ").length - 1, 2);
    // First run ramps up from x=0 (silent index 0) to index 1 (x=100), index 2 (x=200), back down to index 3 (x=300)
    assert.ok(segmented.areaPath.startsWith("M 0 100 L 100 "));
    assert.ok(segmented.areaPath.includes("L 300 100 Z"));
    // Second run ramps up from index 4 (x=400) to index 5 (x=500) and down to index 6 (x=600)
    assert.ok(segmented.areaPath.includes("M 400 100 L 500 "));
    assert.ok(segmented.areaPath.endsWith("L 600 100 Z"));

    // Trimmed clip whose boundaries cut across active speech starts/ends vertically on clip edges
    const trimmed = buildClipWaveformSvgPaths({
      peaks: [0, 0, 0.6, 1.0, 0.7, 0, 0],
      sourceStartMs: 2_100,
      sourceEndMs: 4_900,
      sourceDurationMs: 7_000,
      viewBoxWidth: 1000,
      viewBoxHeight: 100,
    });
    assert.ok(trimmed);
    assert.ok(trimmed.areaPath.startsWith("M 0 100 L 0 "));
    assert.ok(trimmed.areaPath.endsWith("L 1000 100 Z"));
    // Max peak 1.0 respects 12% top headroom (y = 12, never 0)
    assert.ok(trimmed.strokePath.includes(" 12 "));

    // Single audible bin clip renders a clean full-width plateau
    const single = buildClipWaveformSvgPaths({
      peaks: [0.8],
      sourceStartMs: 0,
      sourceEndMs: 500,
      sourceDurationMs: 500,
    });
    assert.ok(single);
    assert.ok(single.areaPath.startsWith("M 0 100 L 0 "));
    assert.ok(single.areaPath.endsWith("L 1000 100 Z"));
  });
});
