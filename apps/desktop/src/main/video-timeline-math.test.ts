import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeEffectHandleLayout,
  computePlayheadScrollTarget,
  computeTrackWidthPx,
  computeZoomAnchoredScrollLeft,
  getPlayheadVisibility,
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
});
