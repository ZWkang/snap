import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  addVideoEffect,
  createVideoProjectDocument,
  setVideoClipSpeed,
  splitVideoClip,
  timelineMsToSourceTime,
  trimVideoClip,
  type CalloutEffectBlock,
} from "@snap/core";
import {
  computeDraggedEffectSourceRange,
  computeEffectHandleLayout,
  computeNudgedEffectSourceEndMs,
  computePlayheadScrollTarget,
  computeTrackWidthPx,
  computeTrimmedClipSourceRange,
  computeZoomAnchoredScrollLeft,
  getPlayheadVisibility,
  resolveClipTimeBasis,
  resolveEffectTimeBasis,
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
});
