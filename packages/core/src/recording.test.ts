import { describe, expect, test } from "bun:test";
import {
  DEFAULT_RECORDING_PREFERENCES,
  INITIAL_RECORDING_SESSION,
  RECORDING_LIMITS,
  addCutSegment,
  canRedoHistory,
  canUndoHistory,
  computeEffectiveDurationMs,
  computeKeptSegments,
  createHistoryStack,
  createVideoProjectDocument,
  hasVideoEdits,
  isDiscardConfirmationActive,
  isGifAsset,
  isVideoAsset,
  normalizeMediaKind,
  placeExternalHud,
  pushHistoryState,
  redoHistory,
  removeCutSegment,
  requiresDiscardConfirmation,
  resetHistory,
  setVideoExportPreset,
  setVideoMuted,
  setVideoTrim,
  shouldDebounceStopHotkey,
  toEvenPhysicalRect,
  transitionRecordingSession,
  undoHistory,
  type Rect,
  type RecordingTarget,
} from "./index";

function overlaps(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

describe("@snap/core recording & generic history contracts", () => {
  describe("HistoryStack<T>", () => {
    test("supports undo, redo, coalescing, maxDepth, reset, and falsy values", () => {
      let stack = createHistoryStack<number>(0, 2);
      expect(canUndoHistory(stack)).toBe(false);
      expect(canRedoHistory(stack)).toBe(false);

      stack = pushHistoryState(stack, 1, { coalesceKey: "drag", timestamp: 100 });
      stack = pushHistoryState(stack, 2, { coalesceKey: "drag", timestamp: 250 });
      expect(stack.present).toBe(2);
      expect(stack.past).toEqual([0]);

      stack = pushHistoryState(stack, 3, { timestamp: 1000 });
      stack = pushHistoryState(stack, 4, { timestamp: 2000 });
      // maxDepth = 2 prunes oldest (0)
      expect(stack.past).toEqual([2, 3]);

      stack = undoHistory(stack);
      expect(stack.present).toBe(3);
      expect(canRedoHistory(stack)).toBe(true);

      stack = redoHistory(stack);
      expect(stack.present).toBe(4);
      expect(canRedoHistory(stack)).toBe(false);

      // Falsy present/past values (0) are restored accurately
      let falsyStack = createHistoryStack<number>(0);
      falsyStack = pushHistoryState(falsyStack, 5);
      falsyStack = undoHistory(falsyStack);
      expect(falsyStack.present).toBe(0);
      expect(falsyStack.future).toEqual([5]);

      const reset = resetHistory(99, 5);
      expect(reset.present).toBe(99);
      expect(reset.past).toEqual([]);
      expect(reset.maxDepth).toBe(5);
    });
  });

  describe("toEvenPhysicalRect", () => {
    test("enforces even physical dimensions >= 16px and scales proportionally to maxSize", () => {
      const oddRect = toEvenPhysicalRect({ x: 10, y: 20, width: 301, height: 201 }, 1);
      expect(oddRect).toEqual({ x: 10, y: 20, width: 300, height: 200 });
      expect(oddRect.width % 2).toBe(0);
      expect(oddRect.height % 2).toBe(0);

      const tinyRect = toEvenPhysicalRect({ x: 5, y: 5, width: 3, height: 7 }, 1);
      expect(tinyRect).toEqual({ x: 5, y: 5, width: 16, height: 16 });

      // 5K Retina capture (2560x1440 @ 2x = 5120x2880) downscales proportionally to 3840x2160
      const fiveK = toEvenPhysicalRect({ x: 0, y: 0, width: 2560, height: 1440 }, 2);
      expect(fiveK).toEqual({ x: 0, y: 0, width: 3840, height: 2160 });

      // Non-16:9 oversized capture preserves aspect ratio and stays even
      const tallOversize = toEvenPhysicalRect({ x: 100, y: 50, width: 2000, height: 1500 }, 2);
      expect(tallOversize).toEqual({ x: 200, y: 100, width: 2880, height: 2160 });
      expect(tallOversize.width % 2).toBe(0);
      expect(tallOversize.height % 2).toBe(0);
    });
  });

  describe("placeExternalHud", () => {
    const viewport = { width: 1440, height: 900 };
    const hudSize = { width: 420, height: 44 };

    test("never overlaps 300x200 edge-pinned small selection and never falls back to inside-bottom", () => {
      const edgeCases: readonly Rect[] = [
        { x: 0, y: 0, width: 300, height: 200 },
        { x: 1140, y: 0, width: 300, height: 200 },
        { x: 0, y: 700, width: 300, height: 200 },
        { x: 1140, y: 700, width: 300, height: 200 },
      ];

      for (const selection of edgeCases) {
        const res = placeExternalHud(selection, hudSize, viewport);
        const hudRect: Rect = {
          x: res.x,
          y: res.y,
          width: hudSize.width,
          height: hudSize.height,
        };
        expect(overlaps(hudRect, selection)).toBe(false);
        expect(res.x).toBeGreaterThanOrEqual(0);
        expect(res.y).toBeGreaterThanOrEqual(0);
        expect(res.x + hudSize.width).toBeLessThanOrEqual(viewport.width);
        expect(res.y + hudSize.height).toBeLessThanOrEqual(viewport.height);
      }
    });

    test("follows bottom -> top -> right -> left -> nearest-free order strictly", () => {
      // Bottom fits
      const bottomRes = placeExternalHud(
        { x: 400, y: 200, width: 400, height: 300 },
        hudSize,
        viewport,
      );
      expect(bottomRes.placement).toBe("bottom");
      expect(bottomRes.y).toBe(508);

      // Bottom blocked -> flips to top
      const topRes = placeExternalHud(
        { x: 400, y: 580, width: 400, height: 300 },
        hudSize,
        viewport,
      );
      expect(topRes.placement).toBe("top");
      expect(topRes.y).toBe(528);

      // Full height on left -> bottom & top blocked -> places right
      const rightRes = placeExternalHud(
        { x: 20, y: 0, width: 300, height: 900 },
        hudSize,
        viewport,
      );
      expect(rightRes.placement).toBe("right");
      expect(rightRes.x).toBe(328);

      // Full height on right -> bottom, top & right blocked -> places left
      const leftRes = placeExternalHud(
        { x: 1120, y: 0, width: 300, height: 900 },
        hudSize,
        viewport,
      );
      expect(leftRes.placement).toBe("left");
      expect(leftRes.x).toBe(1120 - hudSize.width - 8);

      // Tight gap where primary right fails margin+gap but relaxed exterior space fits -> nearest-free
      const tightSelection: Rect = { x: 0, y: 0, width: 1015, height: 896 };
      const nearestRes = placeExternalHud(tightSelection, { width: 420, height: 44 }, viewport);
      expect(nearestRes.placement).toBe("nearest-free");
      expect(
        overlaps({ x: nearestRes.x, y: nearestRes.y, width: 420, height: 44 }, tightSelection),
      ).toBe(false);
    });

    test("handles >= 85% fullscreen selections with bottom-center or top-right pill anchors", () => {
      const fullSelection: Rect = { x: 0, y: 0, width: 1440, height: 900 };

      const preRecordDock = placeExternalHud(fullSelection, hudSize, viewport, {
        allowFullscreenBottomCenter: true,
      });
      expect(preRecordDock.placement).toBe("fullscreen-bottom-center");
      expect(preRecordDock.x).toBe(Math.round((1440 - 420) / 2));
      expect(preRecordDock.y).toBe(900 - 44 - 24);

      const liveHudPill = placeExternalHud(
        fullSelection,
        { width: 148, height: 30 },
        { x: 100, y: 40, width: 1440, height: 900 },
      );
      expect(liveHudPill.placement).toBe("fullscreen-top-right");
      expect(liveHudPill.x).toBe(100 + 1440 - 148 - 12);
      expect(liveHudPill.y).toBe(40 + 12);
    });
  });

  describe("media-asset helpers", () => {
    test("normalizes legacy undefined mediaKind to image and classifies video/gif", () => {
      expect(normalizeMediaKind(undefined)).toBe("image");
      expect(normalizeMediaKind(null)).toBe("image");
      expect(normalizeMediaKind("unknown")).toBe("image");
      expect(normalizeMediaKind("video")).toBe("video");
      expect(normalizeMediaKind("gif")).toBe("gif");

      expect(isVideoAsset({})).toBe(false);
      expect(isVideoAsset({ mediaKind: "image" })).toBe(false);
      expect(isVideoAsset({ mediaKind: "video" })).toBe(true);
      expect(isVideoAsset({ mediaKind: "gif" })).toBe(true);
      expect(isGifAsset({ mediaKind: "gif" })).toBe(true);
      expect(isGifAsset({ mediaKind: "video" })).toBe(false);
    });
  });

  describe("VideoProjectDocument pure operations", () => {
    const baseSource = {
      durationMs: 10_000,
      width: 1920,
      height: 1080,
      fps: 30,
      codec: "h264",
      hasSystemAudio: true,
      hasMicAudio: false,
    };

    test("creates clean v1 document and tracks trim, overlapping cut merges, mute, and kept segments", () => {
      let doc = createVideoProjectDocument(baseSource);
      expect(doc.version).toBe(1);
      expect(doc.trim).toEqual({ startMs: 0, endMs: 10_000 });
      expect(doc.cutSegments).toEqual([]);
      expect(doc.audio.mute).toBe(false);
      expect(doc.exportPreset).toBe("mp4-original");
      expect(hasVideoEdits(doc)).toBe(false);
      expect(computeEffectiveDurationMs(doc)).toBe(10_000);

      // Export preset change alone is not a document edit
      doc = setVideoExportPreset(doc, "mp4-pr-10mb");
      expect(hasVideoEdits(doc)).toBe(false);

      // Trim clamping & inverted inputs
      doc = setVideoTrim(doc, { startMs: 9000, endMs: 1000 });
      expect(doc.trim).toEqual({ startMs: 1000, endMs: 9000 });
      expect(hasVideoEdits(doc)).toBe(true);

      // Overlapping & adjacent cut segments merge cleanly
      doc = addCutSegment(doc, { startMs: 3000, endMs: 4500 });
      doc = addCutSegment(doc, { startMs: 4000, endMs: 5500 });
      doc = addCutSegment(doc, { startMs: 5500, endMs: 6000 });
      doc = addCutSegment(doc, { startMs: 500, endMs: 1500 });
      expect(doc.cutSegments).toEqual([
        { startMs: 500, endMs: 1500 },
        { startMs: 3000, endMs: 6000 },
      ]);

      // Kept segments clip cuts against trim [1000, 9000]
      expect(computeKeptSegments(doc)).toEqual([
        { startMs: 1500, endMs: 3000 },
        { startMs: 6000, endMs: 9000 },
      ]);
      expect(computeEffectiveDurationMs(doc)).toBe(4500);

      // Remove cut segment by index and by range
      doc = removeCutSegment(doc, 0);
      expect(doc.cutSegments).toEqual([{ startMs: 3000, endMs: 6000 }]);
      doc = removeCutSegment(doc, { startMs: 3000, endMs: 6000 });
      expect(doc.cutSegments).toEqual([]);
      expect(computeEffectiveDurationMs(doc)).toBe(8000);

      // Mute toggle
      let muteOnly = createVideoProjectDocument(baseSource);
      muteOnly = setVideoMuted(muteOnly, true);
      expect(hasVideoEdits(muteOnly)).toBe(true);
    });
  });

  describe("RecordingSessionState FSM", () => {
    const regionTarget: RecordingTarget = {
      kind: "region",
      displayId: 1,
      localRect: { x: 100, y: 120, width: 640, height: 360 },
      scaleFactor: 2,
    };

    test("supports bridged still revert, arranging round-trip preserving pendingSelection, countdown, pause/resume, restart, and finalize", () => {
      // 1. Bridge from frozen still -> revert cleanly via Esc
      const bridged = transitionRecordingSession(INITIAL_RECORDING_SESSION, {
        type: "START_SELECTION",
        sessionId: "rec-bridge",
        bridgedFromFrozenStill: true,
        initialTarget: regionTarget,
      });
      expect(bridged.phase).toBe("selecting");
      expect(bridged.bridgedFromFrozenStill).toBe(true);

      const reverted = transitionRecordingSession(bridged, { type: "REVERT_TO_STILL" });
      expect(reverted.phase).toBe("idle");
      expect(reverted.bridgedFromFrozenStill).toBe(false);

      // 2. Direct motion selection -> arranging -> resume preserving pendingSelection
      let state = transitionRecordingSession(INITIAL_RECORDING_SESSION, {
        type: "START_SELECTION",
        sessionId: "rec-1",
        initialTarget: regionTarget,
        countdownSeconds: 3,
      });
      // Non-bridged REVERT_TO_STILL is ignored
      expect(transitionRecordingSession(state, { type: "REVERT_TO_STILL" }).phase).toBe(
        "selecting",
      );

      state = transitionRecordingSession(state, { type: "ENTER_ARRANGING" });
      expect(state.phase).toBe("arranging");
      expect(state.pendingSelection).toEqual(regionTarget);

      state = transitionRecordingSession(state, { type: "RESUME_FROM_ARRANGING" });
      expect(state.phase).toBe("selecting");
      expect(state.target).toEqual(regionTarget);
      expect(state.pendingSelection).toBeNull();

      // 3. Countdown -> cancel returns to selecting; begin again -> skip to recording
      state = transitionRecordingSession(state, { type: "BEGIN_RECORDING" });
      expect(state.phase).toBe("countdown");
      expect(state.countdownRemaining).toBe(3);

      state = transitionRecordingSession(state, { type: "CANCEL_COUNTDOWN" });
      expect(state.phase).toBe("selecting");
      expect(state.target).toEqual(regionTarget);

      state = transitionRecordingSession(state, { type: "BEGIN_RECORDING" });
      state = transitionRecordingSession(state, { type: "SKIP_COUNTDOWN", nowMs: 1000 });
      expect(state.phase).toBe("recording");
      expect(state.startedAtMs).toBe(1000);

      // 4. Pause with space-changed reason & resume
      state = transitionRecordingSession(state, { type: "TICK_METER", elapsedMs: 4200 });
      state = transitionRecordingSession(state, {
        type: "PAUSE",
        reason: "space-changed",
        nowMs: 5200,
      });
      expect(state.phase).toBe("paused");
      expect(state.pauseReason).toBe("space-changed");

      state = transitionRecordingSession(state, { type: "RESUME" });
      expect(state.phase).toBe("recording");
      expect(state.pauseReason).toBeNull();

      // 5. Restart reuses target and resets elapsedMs
      state = transitionRecordingSession(state, { type: "RESTART", sessionId: "rec-2" });
      expect(state.phase).toBe("countdown");
      expect(state.sessionId).toBe("rec-2");
      expect(state.target).toEqual(regionTarget);
      expect(state.elapsedMs).toBe(0);

      state = transitionRecordingSession(state, {
        type: "COUNTDOWN_TICK",
        remaining: 0,
        nowMs: 8000,
      });
      expect(state.phase).toBe("recording");

      // 6. Stop -> finalizing -> finalized -> idle with lastSelection preserved
      state = transitionRecordingSession(state, { type: "STOP" });
      expect(state.phase).toBe("finalizing");

      state = transitionRecordingSession(state, { type: "FINALIZED" });
      expect(state.phase).toBe("idle");
      expect(state.lastSelection).toEqual(regionTarget);
      expect(state.target).toBeNull();
    });

    test("verifies RECORDING_LIMITS invariants and hotkey debounce/discard guards", () => {
      expect(DEFAULT_RECORDING_PREFERENCES.fps).toBe(30);
      expect(RECORDING_LIMITS.gifMaxWidth).toBe(720);
      expect(RECORDING_LIMITS.gifDefaultFps).toBe(10);
      expect(RECORDING_LIMITS.gifWarnDurationMs).toBe(15_000);
      expect(RECORDING_LIMITS.gifHardDurationMs).toBe(30_000);
      expect(RECORDING_LIMITS.prMaxBytes).toBe(10 * 1024 * 1024);
      expect(RECORDING_LIMITS.prTargetBudgetBytes).toBe(Math.floor(9.2 * 1024 * 1024));
      expect(RECORDING_LIMITS.stopHotkeyDebounceMs).toBe(600);
      expect(RECORDING_LIMITS.discardConfirmWindowMs).toBe(3_000);
      expect(RECORDING_LIMITS.pauseRemindMs).toBe(30 * 60 * 1000);
      expect(RECORDING_LIMITS.pauseAutoStopMs).toBe(60 * 60 * 1000);
      expect(RECORDING_LIMITS.diskRefuseBytes).toBe(500 * 1024 * 1024);
      expect(RECORDING_LIMITS.diskWarnBytes).toBe(2 * 1024 * 1024 * 1024);
      expect(RECORDING_LIMITS.diskForceStopBytes).toBe(300 * 1024 * 1024);
      expect(RECORDING_LIMITS.retentionMaxAgeDays).toBe(7);
      expect(RECORDING_LIMITS.retentionMaxBytes).toBe(2 * 1024 * 1024 * 1024);

      expect(shouldDebounceStopHotkey(1000, 1599)).toBe(true);
      expect(shouldDebounceStopHotkey(1000, 1600)).toBe(false);
      expect(requiresDiscardConfirmation(2999)).toBe(false);
      expect(requiresDiscardConfirmation(3000)).toBe(true);
      expect(isDiscardConfirmationActive(5000, 4999)).toBe(true);
      expect(isDiscardConfirmationActive(5000, 5001)).toBe(false);
    });
  });
});
