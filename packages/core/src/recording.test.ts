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
  estimateVideoExportBytes,
  hasVideoEdits,
  isDiscardConfirmationActive,
  isGifAsset,
  isVideoAsset,
  isVideoProjectDocumentV1,
  isVideoProjectDocumentV2,
  migrateVideoDocumentToV2,
  normalizeMediaKind,
  placeExternalHud,
  pushHistoryState,
  redoHistory,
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

    test("creates clean v2 document, migrates v1 losslessly, and tracks trim, cuts, mute, and kept segments", () => {
      let doc = createVideoProjectDocument(baseSource);
      expect(doc.version).toBe(2);
      expect(doc.clips).toEqual([
        {
          id: "clip-1",
          sourceStartMs: 0,
          sourceEndMs: 10_000,
          speed: 1,
          mute: false,
          transitionIn: "none",
        },
      ]);
      expect(doc.audio.mute).toBe(false);
      expect(doc.exportPreset).toBe("mp4-original");
      expect(hasVideoEdits(doc)).toBe(false);
      expect(computeEffectiveDurationMs(doc)).toBe(10_000);

      // Export preset change alone is not a document edit
      doc = setVideoExportPreset(doc, "mp4-pr-10mb");
      expect(hasVideoEdits(doc)).toBe(false);

      // Trim clamping & inverted inputs
      doc = setVideoTrim(doc, { startMs: 9000, endMs: 1000 });
      expect(computeKeptSegments(doc)).toEqual([{ startMs: 1000, endMs: 9000 }]);
      expect(hasVideoEdits(doc)).toBe(true);

      // Overlapping & adjacent cut segments carve clips cleanly
      doc = addCutSegment(doc, { startMs: 3000, endMs: 4500 });
      doc = addCutSegment(doc, { startMs: 4000, endMs: 5500 });
      doc = addCutSegment(doc, { startMs: 5500, endMs: 6000 });
      doc = addCutSegment(doc, { startMs: 500, endMs: 1500 });

      expect(computeKeptSegments(doc)).toEqual([
        { startMs: 1500, endMs: 3000 },
        { startMs: 6000, endMs: 9000 },
      ]);
      expect(computeEffectiveDurationMs(doc)).toBe(4500);

      // Legacy v1 document with overlapping cuts migrates losslessly to identical v2 clips
      const migrated = migrateVideoDocumentToV2({
        version: 1,
        source: baseSource,
        trim: { startMs: 1000, endMs: 9000 },
        cutSegments: [
          { startMs: 3000, endMs: 4500 },
          { startMs: 4000, endMs: 5500 },
          { startMs: 5500, endMs: 6000 },
          { startMs: 500, endMs: 1500 },
        ],
        audio: { mute: false },
        exportPreset: "mp4-pr-10mb",
      });
      expect(migrated.version).toBe(2);
      expect(computeKeptSegments(migrated)).toEqual([
        { startMs: 1500, endMs: 3000 },
        { startMs: 6000, endMs: 9000 },
      ]);
      expect(computeEffectiveDurationMs(migrated)).toBe(4500);

      // Mute toggle counts as an edit only when the source has an audio track
      let muteOnly = createVideoProjectDocument(baseSource);
      muteOnly = setVideoMuted(muteOnly, true);
      expect(hasVideoEdits(muteOnly)).toBe(true);

      const silentMuted = setVideoMuted(
        createVideoProjectDocument({
          ...baseSource,
          hasSystemAudio: false,
          hasMicAudio: false,
        }),
        true,
      );
      expect(hasVideoEdits(silentMuted)).toBe(false);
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

      // 7. Cancelling/failing from selecting or arranging before recording starts must NOT overwrite lastSelection
      const draftTarget: RecordingTarget = {
        kind: "region",
        displayId: 2,
        localRect: { x: 10, y: 20, width: 200, height: 150 },
        scaleFactor: 2,
      };
      let selectingState = transitionRecordingSession(state, {
        type: "START_SELECTION",
        sessionId: "rec-draft",
        initialTarget: draftTarget,
      });
      selectingState = transitionRecordingSession(selectingState, { type: "DISCARD" });
      expect(selectingState.phase).toBe("idle");
      expect(selectingState.lastSelection).toEqual(regionTarget);

      let arrangingState = transitionRecordingSession(state, {
        type: "START_SELECTION",
        sessionId: "rec-arrange",
        initialTarget: draftTarget,
      });
      arrangingState = transitionRecordingSession(arrangingState, { type: "ENTER_ARRANGING" });
      arrangingState = transitionRecordingSession(arrangingState, { type: "CANCEL_ARRANGING" });
      expect(arrangingState.phase).toBe("idle");
      expect(arrangingState.lastSelection).toEqual(regionTarget);

      let failedSelection = transitionRecordingSession(state, {
        type: "START_SELECTION",
        sessionId: "rec-fail-select",
        initialTarget: draftTarget,
      });
      failedSelection = transitionRecordingSession(failedSelection, {
        type: "FAIL",
        message: "overlay mount failed",
      });
      expect(failedSelection.phase).toBe("failed");
      expect(failedSelection.lastSelection).toEqual(regionTarget);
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
      // Backward clock step must not block the stop hotkey
      expect(shouldDebounceStopHotkey(10_000, 9_500)).toBe(false);
      expect(requiresDiscardConfirmation(2999)).toBe(false);
      expect(requiresDiscardConfirmation(3000)).toBe(true);
      expect(isDiscardConfirmationActive(5000, 4999)).toBe(true);
      expect(isDiscardConfirmationActive(5000, 5001)).toBe(false);
    });

    test("estimates export sizes dynamically for original, PR <10MB budget, and GIF duration guards", () => {
      const base = createVideoProjectDocument({
        durationMs: 40_000,
        width: 1920,
        height: 1080,
        fps: 30,
        codec: "h264",
        hasSystemAudio: true,
        hasMicAudio: true,
        byteSize: 24 * 1024 * 1024,
      });

      const uneditedOriginal = estimateVideoExportBytes(base, "mp4-original");
      expect(uneditedOriginal.estimatedBytes).toBe(24 * 1024 * 1024);
      expect(uneditedOriginal.isOriginalDirectCopy).toBe(true);

      const longPr = estimateVideoExportBytes(base, "mp4-pr-10mb");
      expect(longPr.estimatedBytes).toBeLessThanOrEqual(RECORDING_LIMITS.prTargetBudgetBytes);
      expect(longPr.withinPrLimit).toBe(true);

      const longGif = estimateVideoExportBytes(base, "gif-compact");
      expect(longGif.gifTooLong).toBe(true);
      expect(longGif.gifWarnLong).toBe(true);

      // Trim & cut down to 12s -> original shrinks proportionally, GIF becomes valid and recommended
      const trimmed = addCutSegment(setVideoTrim(base, { startMs: 5_000, endMs: 20_000 }), {
        startMs: 10_000,
        endMs: 13_000,
      });
      const editedOriginal = estimateVideoExportBytes(trimmed, "mp4-original");
      expect(editedOriginal.effectiveDurationMs).toBe(12_000);
      expect(editedOriginal.isOriginalDirectCopy).toBe(false);
      expect(editedOriginal.estimatedBytes).toBeLessThan(uneditedOriginal.estimatedBytes);

      const mutedOriginal = estimateVideoExportBytes(setVideoMuted(trimmed, true), "mp4-original");
      expect(mutedOriginal.estimatedBytes).toBeLessThan(editedOriginal.estimatedBytes);

      const shortGif = estimateVideoExportBytes(trimmed, "gif-compact");
      expect(shortGif.gifTooLong).toBe(false);
      expect(shortGif.gifWarnLong).toBe(false);
      expect(shortGif.estimatedBytes).toBeGreaterThan(0);
    });

    test("handles estimateVideoExportBytes boundaries: zero duration, tiny files, GIF thresholds, portrait scaling, long PR floor, and invalid inputs", () => {
      // 1. Zero duration (native 0ms or cutSegments removing the whole clip)
      const zeroDoc = createVideoProjectDocument({
        durationMs: 0,
        width: 1920,
        height: 1080,
        fps: 30,
        codec: "h264",
        hasSystemAudio: true,
        hasMicAudio: false,
        byteSize: 500_000,
      });
      for (const preset of ["mp4-original", "mp4-pr-10mb", "gif-compact"] as const) {
        const est = estimateVideoExportBytes(zeroDoc, preset);
        expect(est.effectiveDurationMs).toBe(0);
        expect(est.estimatedBytes).toBe(0);
        expect(est.withinPrLimit).toBe(true);
        expect(est.gifWarnLong).toBe(false);
        expect(est.gifTooLong).toBe(false);
      }

      const fullCutDoc = addCutSegment(
        createVideoProjectDocument({
          durationMs: 5_000,
          width: 1280,
          height: 720,
          fps: 30,
          codec: "h264",
          hasSystemAudio: false,
          hasMicAudio: false,
          byteSize: 2_000_000,
        }),
        { startMs: 0, endMs: 5_000 },
      );
      for (const preset of ["mp4-original", "mp4-pr-10mb", "gif-compact"] as const) {
        const est = estimateVideoExportBytes(fullCutDoc, preset);
        expect(est.effectiveDurationMs).toBe(0);
        expect(est.estimatedBytes).toBe(0);
        expect(est.withinPrLimit).toBe(true);
        expect(est.gifWarnLong).toBe(false);
        expect(est.gifTooLong).toBe(false);
      }

      // 2. Tiny source file (< 32KB) must never inflate above sourceBytes on PR or edit
      const tinyDoc = createVideoProjectDocument({
        durationMs: 2_000,
        width: 640,
        height: 360,
        fps: 30,
        codec: "h264",
        hasSystemAudio: true,
        hasMicAudio: false,
        byteSize: 10_000,
      });
      const tinyOrig = estimateVideoExportBytes(tinyDoc, "mp4-original");
      const tinyPr = estimateVideoExportBytes(tinyDoc, "mp4-pr-10mb");
      const tinyTrimmed = estimateVideoExportBytes(
        setVideoTrim(tinyDoc, { startMs: 0, endMs: 1_000 }),
        "mp4-original",
      );
      const tinyMuted = estimateVideoExportBytes(setVideoMuted(tinyDoc, true), "mp4-original");
      const tinyGif = estimateVideoExportBytes(tinyDoc, "gif-compact");
      expect(tinyOrig.estimatedBytes).toBe(10_000);
      expect(tinyPr.estimatedBytes).toBeLessThanOrEqual(tinyOrig.estimatedBytes);
      expect(tinyTrimmed.estimatedBytes).toBeLessThanOrEqual(tinyOrig.estimatedBytes);
      expect(tinyMuted.estimatedBytes).toBeLessThanOrEqual(tinyOrig.estimatedBytes);
      expect(tinyGif.estimatedBytes).toBeGreaterThanOrEqual(24 * 1024);

      // 3. Exact GIF duration thresholds: 15_000 / 15_001 / 20_000 / 30_000 / 30_001
      const gifThresholdSamples = [
        { durationMs: 15_000, gifWarnLong: false, gifTooLong: false },
        { durationMs: 15_001, gifWarnLong: true, gifTooLong: false },
        { durationMs: 20_000, gifWarnLong: true, gifTooLong: false },
        { durationMs: 30_000, gifWarnLong: true, gifTooLong: false },
        { durationMs: 30_001, gifWarnLong: true, gifTooLong: true },
      ] as const;
      for (const sample of gifThresholdSamples) {
        const est = estimateVideoExportBytes(
          createVideoProjectDocument({
            durationMs: sample.durationMs,
            width: 1280,
            height: 720,
            fps: 30,
            codec: "h264",
            hasSystemAudio: false,
            hasMicAudio: false,
          }),
          "gif-compact",
        );
        expect(est).toMatchObject({
          gifWarnLong: sample.gifWarnLong,
          gifTooLong: sample.gifTooLong,
        });
      }

      // 4. Portrait GIF scaling clamps both width and height <= 720 (same area as landscape)
      const landscapeGif = estimateVideoExportBytes(
        createVideoProjectDocument({
          durationMs: 10_000,
          width: 1920,
          height: 1080,
          fps: 30,
          codec: "h264",
          hasSystemAudio: false,
          hasMicAudio: false,
        }),
        "gif-compact",
      );
      const portraitGif = estimateVideoExportBytes(
        createVideoProjectDocument({
          durationMs: 10_000,
          width: 1080,
          height: 1920,
          fps: 30,
          codec: "h264",
          hasSystemAudio: false,
          hasMicAudio: false,
        }),
        "gif-compact",
      );
      expect(portraitGif.estimatedBytes).toBe(landscapeGif.estimatedBytes);

      // 5. Long video PR physical floor (> ~7 min with audio) honestly reports withinPrLimit: false
      const longVideoDoc = createVideoProjectDocument({
        durationMs: 30 * 60 * 1000,
        width: 1920,
        height: 1080,
        fps: 30,
        codec: "h264",
        hasSystemAudio: true,
        hasMicAudio: false,
        byteSize: 200 * 1024 * 1024,
      });
      const longPr = estimateVideoExportBytes(longVideoDoc, "mp4-pr-10mb");
      expect(longPr.estimatedBytes).toBeGreaterThan(RECORDING_LIMITS.prMaxBytes);
      expect(longPr.withinPrLimit).toBe(false);

      // 40s video aligns with Swift 9_200_000 PR target budget (and 24MB original exceeds PR limit)
      const mediumDoc = createVideoProjectDocument({
        durationMs: 40_000,
        width: 1920,
        height: 1080,
        fps: 30,
        codec: "h264",
        hasSystemAudio: true,
        hasMicAudio: false,
        byteSize: 24 * 1024 * 1024,
      });
      expect(estimateVideoExportBytes(mediumDoc, "mp4-original").withinPrLimit).toBe(false);
      expect(estimateVideoExportBytes(mediumDoc, "mp4-pr-10mb").estimatedBytes).toBe(9_200_000);

      // 6. Missing / 0 / NaN byteSize heuristic fallback + invalid width/height/fps sanitization
      const heuristicDoc = createVideoProjectDocument({
        durationMs: 10_000,
        width: -1920,
        height: Number.POSITIVE_INFINITY,
        fps: Number.NaN,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
        byteSize: Number.NaN,
      });
      const heuristicOrig = estimateVideoExportBytes(heuristicDoc, "mp4-original");
      const heuristicGif = estimateVideoExportBytes(heuristicDoc, "gif-compact");
      expect(Number.isFinite(heuristicOrig.estimatedBytes)).toBe(true);
      expect(heuristicOrig.estimatedBytes).toBeGreaterThan(32 * 1024);
      expect(Number.isFinite(heuristicGif.estimatedBytes)).toBe(true);
      expect(heuristicGif.estimatedBytes).toBeGreaterThan(24 * 1024);

      // 7. Muting a source with no audio tracks does not artificially apply 0.94 audio discount
      const silentSrcDoc = createVideoProjectDocument({
        durationMs: 20_000,
        width: 1920,
        height: 1080,
        fps: 60,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
        byteSize: 8 * 1024 * 1024,
      });
      const trimmedNoAudio = setVideoTrim(silentSrcDoc, { startMs: 0, endMs: 10_000 });
      expect(
        estimateVideoExportBytes(setVideoMuted(trimmedNoAudio, true), "mp4-original")
          .estimatedBytes,
      ).toBe(estimateVideoExportBytes(trimmedNoAudio, "mp4-original").estimatedBytes);
    });
  });

  describe("bridged screenshot countdown transitions", () => {
    const regionTarget: RecordingTarget = {
      kind: "region",
      displayId: 1,
      localRect: { x: 20, y: 20, width: 400, height: 300 },
      scaleFactor: 2,
    };

    test("preserves bridgedFromFrozenStill during countdown and clears it upon entering recording", () => {
      let state = transitionRecordingSession(INITIAL_RECORDING_SESSION, {
        type: "START_SELECTION",
        sessionId: "still-bridge-1",
        bridgedFromFrozenStill: true,
        initialTarget: regionTarget,
        countdownSeconds: 3,
      });
      expect(state.bridgedFromFrozenStill).toBe(true);

      // Entering countdown preserves bridgedFromFrozenStill so CANCEL_COUNTDOWN can still revert
      state = transitionRecordingSession(state, {
        type: "BEGIN_RECORDING",
        target: regionTarget,
        nowMs: 1_000,
      });
      expect(state.phase).toBe("countdown");
      expect(state.bridgedFromFrozenStill).toBe(true);

      const cancelled = transitionRecordingSession(state, { type: "CANCEL_COUNTDOWN" });
      expect(cancelled.phase).toBe("selecting");
      expect(cancelled.bridgedFromFrozenStill).toBe(true);

      // Reaching recording via SKIP_COUNTDOWN clears bridgedFromFrozenStill
      const skipped = transitionRecordingSession(state, {
        type: "SKIP_COUNTDOWN",
        nowMs: 1_500,
      });
      expect(skipped.phase).toBe("recording");
      expect(skipped.bridgedFromFrozenStill).toBe(false);

      // Reaching recording via COUNTDOWN_TICK to 0 clears bridgedFromFrozenStill
      let ticked = transitionRecordingSession(state, {
        type: "COUNTDOWN_TICK",
        remaining: 2,
        nowMs: 2_000,
      });
      expect(ticked.phase).toBe("countdown");
      expect(ticked.bridgedFromFrozenStill).toBe(true);
      ticked = transitionRecordingSession(ticked, {
        type: "COUNTDOWN_TICK",
        remaining: 1,
        nowMs: 3_000,
      });
      expect(ticked.phase).toBe("countdown");
      expect(ticked.bridgedFromFrozenStill).toBe(true);
      ticked = transitionRecordingSession(ticked, {
        type: "COUNTDOWN_TICK",
        remaining: 0,
        nowMs: 4_000,
      });
      expect(ticked.phase).toBe("recording");
      expect(ticked.bridgedFromFrozenStill).toBe(false);

      // Direct countdownSeconds=0 entry clears bridgedFromFrozenStill immediately
      const zeroCountdown = transitionRecordingSession(cancelled, {
        type: "UPDATE_CONFIG",
        countdownSeconds: 0,
      });
      const direct = transitionRecordingSession(zeroCountdown, {
        type: "BEGIN_RECORDING",
        target: regionTarget,
        nowMs: 5_000,
      });
      expect(direct.phase).toBe("recording");
      expect(direct.bridgedFromFrozenStill).toBe(false);
    });
  });

  describe("Round-17 strict 1ms raw-span contract", () => {
    const baseSource = {
      durationMs: 2_000,
      width: 640,
      height: 360,
      fps: 30,
      codec: "h264",
      hasSystemAudio: false,
      hasMicAudio: false,
      byteSize: 1024,
    };

    test("rejects sub-1ms fractional spans that round to >= 1ms across V1 and V2", () => {
      // V1 fractional trim [0.4, 0.8] has raw span 0.4ms (< 1ms) even though round(0.4)=0, round(0.8)=1
      const v1SubTrim = {
        version: 1 as const,
        source: baseSource,
        trim: { startMs: 0.4, endMs: 0.8 },
        cutSegments: [],
        audio: { mute: false },
        exportPreset: "mp4-original" as const,
      };
      expect(migrateVideoDocumentToV2(v1SubTrim).clips).toEqual([]);

      // V1 cut leaving a 0.4ms sliver [0.4, 0.8] drops the sliver while keeping valid [100, 500]
      const v1Sliver = {
        version: 1 as const,
        source: baseSource,
        trim: { startMs: 0.4, endMs: 500 },
        cutSegments: [{ id: "cut-1", startMs: 0.8, endMs: 100 }],
        audio: { mute: false },
        exportPreset: "mp4-original" as const,
      };
      expect(computeKeptSegments(migrateVideoDocumentToV2(v1Sliver))).toEqual([
        { startMs: 100, endMs: 500 },
      ]);

      // V2 clip [0.4, 0.8] has raw span 0.4ms (< 1ms): rejected by guard and dropped by migration
      const baseV2 = createVideoProjectDocument(baseSource);
      const v2SubClip = {
        ...baseV2,
        clips: [
          { id: "c-sub", sourceStartMs: 0.4, sourceEndMs: 0.8, speed: 1 as const, mute: false },
        ],
      };
      expect(isVideoProjectDocumentV2(v2SubClip)).toBe(false);
      expect(migrateVideoDocumentToV2(v2SubClip).clips).toEqual([]);

      // Exact 1ms clip [1, 2] and V1 trim [1, 2] are accepted and preserved
      const v1Exact1ms = {
        ...v1SubTrim,
        trim: { startMs: 1, endMs: 2 },
      };
      expect(isVideoProjectDocumentV1(v1Exact1ms)).toBe(true);
      expect(computeKeptSegments(migrateVideoDocumentToV2(v1Exact1ms))).toEqual([
        { startMs: 1, endMs: 2 },
      ]);

      const v2Exact1ms = {
        ...v2SubClip,
        clips: [{ id: "c-1ms", sourceStartMs: 1, sourceEndMs: 2, speed: 1 as const, mute: false }],
      };
      expect(isVideoProjectDocumentV2(v2Exact1ms)).toBe(true);
      expect(migrateVideoDocumentToV2(v2Exact1ms).clips).toEqual([
        {
          id: "c-1ms",
          sourceStartMs: 1,
          sourceEndMs: 2,
          speed: 1,
          mute: false,
          transitionIn: "none",
        },
      ]);
    });

    test("Round-18 P2-4 & P2-5: keeps sub-1ms V1 cut intersections and rejects mixed invalid V2 clips", () => {
      // P2-4: trim=[1000, 2000), cuts=[0, 1000.8) & [1001.2, 2000) leaves only 0.4ms [1000.8, 1001.2)
      const v1CutSliver = {
        version: 1 as const,
        source: baseSource,
        trim: { startMs: 1_000, endMs: 2_000 },
        cutSegments: [
          { id: "cut-left", startMs: 0, endMs: 1_000.8 },
          { id: "cut-right", startMs: 1_001.2, endMs: 2_000 },
        ],
        audio: { mute: false },
        exportPreset: "mp4-original" as const,
      };
      expect(isVideoProjectDocumentV1(v1CutSliver)).toBe(false);
      expect(migrateVideoDocumentToV2(v1CutSliver).clips).toEqual([]);

      // P2-5: V2 document mixing a valid clip with a sub-1ms or reversed clip MUST be rejected
      const baseV2 = createVideoProjectDocument(baseSource);
      const mixedSub1ms = {
        ...baseV2,
        clips: [
          { id: "c-ok", sourceStartMs: 0, sourceEndMs: 1_000, speed: 1 as const, mute: false },
          { id: "c-bad", sourceStartMs: 0.4, sourceEndMs: 0.8, speed: 1 as const, mute: false },
        ],
      };
      expect(isVideoProjectDocumentV2(mixedSub1ms)).toBe(false);

      const mixedReversed = {
        ...baseV2,
        clips: [
          { id: "c-ok", sourceStartMs: 0, sourceEndMs: 1_000, speed: 1 as const, mute: false },
          { id: "c-rev", sourceStartMs: 800, sourceEndMs: 200, speed: 1 as const, mute: false },
        ],
      };
      expect(isVideoProjectDocumentV2(mixedReversed)).toBe(false);
    });
  });
});
