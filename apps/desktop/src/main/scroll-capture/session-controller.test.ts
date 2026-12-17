import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RgbaFrame } from "@snap/core";
import type { ScrollCaptureStartRequest, ScrollCaptureStateSnapshot } from "../../shared/ipc";
import { bgraToRgba, makeDownscaledTailPreviewRgba, rgbaToBgra } from "./pixel-format";
import { ScrollCaptureController } from "./session-controller";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await sleep(5);
  }
}

function deterministicHash(a: number, b: number, c: number): number {
  let x = (a * 374_761_393 + b * 668_265_263 + c * 2_147_483_647) | 0;
  x = Math.imul(x ^ (x >>> 13), 1_274_126_177);
  return (x ^ (x >>> 16)) >>> 0;
}

function createTexturedDocument(width: number, totalHeight: number, seed = 7): RgbaFrame {
  const data = new Uint8ClampedArray(width * totalHeight * 4);
  for (let y = 0; y < totalHeight; y++) {
    const lineIndex = Math.floor(y / 12);
    const inLineY = y % 12;
    const hLine = deterministicHash(lineIndex, seed, 19);
    const indent = 6 + (hLine % 4) * 10;
    const lineLen = Math.min(width - indent - 6, 30 + ((hLine >>> 5) % Math.max(20, width - 40)));
    const bandR = lineIndex % 2 === 0 ? 242 : 228;
    const bandG = lineIndex % 2 === 0 ? 245 : 234;
    const bandB = lineIndex % 2 === 0 ? 250 : 242;

    for (let x = 0; x < width; x++) {
      let r = bandR;
      let g = bandG;
      let b = bandB;

      if (inLineY >= 2 && inLineY <= 8 && x >= indent && x < indent + lineLen) {
        const bit = deterministicHash(x >>> 1, y, seed) & 7;
        if (bit >= 2) {
          r = 30 + ((hLine >>> 3) % 120);
          g = 40 + ((hLine >>> 11) % 110);
          b = 55 + ((hLine >>> 19) % 120);
        }
      }

      if (y % 48 === 0) {
        r = 160;
        g = 172;
        b = 188;
      }

      const idx = (y * width + x) * 4;
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = 255;
    }
  }
  return { width, height: totalHeight, data };
}

function sliceViewport(doc: RgbaFrame, scrollY: number, viewportHeight: number): RgbaFrame {
  const rowBytes = doc.width * 4;
  const start = scrollY * rowBytes;
  const end = (scrollY + viewportHeight) * rowBytes;
  return {
    width: doc.width,
    height: viewportHeight,
    data: new Uint8ClampedArray(doc.data.subarray(start, end)),
  };
}

function makeStartRequest(
  overrides: Partial<ScrollCaptureStartRequest> = {},
): ScrollCaptureStartRequest {
  return {
    sessionId: "scroll-test-session",
    displayId: 1,
    rect: { x: 100, y: 120, width: 120, height: 120 },
    scaleFactor: 1,
    appName: "Safari",
    windowTitle: "Long Article",
    ...overrides,
  };
}

describe("scroll-capture pixel-format", () => {
  it("round-trips BGRA <-> RGBA accurately and validates byte lengths", () => {
    const width = 2;
    const height = 2;
    const bgra = Uint8Array.from([
      // Pixel (0,0): B=10, G=20, R=30, A=255
      10, 20, 30, 255,
      // Pixel (1,0): B=40, G=50, R=60, A=200
      40, 50, 60, 200,
      // Pixel (0,1): B=70, G=80, R=90, A=128
      70, 80, 90, 128,
      // Pixel (1,1): B=0, G=255, R=128, A=64
      0, 255, 128, 64,
    ]);

    const rgba = bgraToRgba(bgra, width, height);
    assert.equal(rgba.width, width);
    assert.equal(rgba.height, height);
    assert.deepEqual(
      Array.from(rgba.data),
      [30, 20, 10, 255, 60, 50, 40, 200, 90, 80, 70, 128, 128, 255, 0, 64],
    );

    const roundTripped = rgbaToBgra(rgba);
    assert.ok(Buffer.isBuffer(roundTripped));
    assert.deepEqual(Array.from(roundTripped), Array.from(bgra));

    assert.throws(() => bgraToRgba(bgra.subarray(0, 8), width, height), RangeError);
    assert.throws(() => bgraToRgba(bgra, 0, height), RangeError);
    assert.throws(() => rgbaToBgra({ width: 2, height: 2, data: new Uint8Array(4) }), RangeError);
  });

  it("downscales only the bottom tail of tall frames within maxWidth x maxHeight", () => {
    const width = 200;
    const height = 1_000;
    const data = new Uint8ClampedArray(width * height * 4);

    // Top 600 rows pure red; bottom 400 rows pure green.
    for (let y = 0; y < height; y++) {
      const isBottomTail = y >= 600;
      for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * 4;
        data[idx] = isBottomTail ? 10 : 240;
        data[idx + 1] = isBottomTail ? 220 : 20;
        data[idx + 2] = 30;
        data[idx + 3] = 255;
      }
    }

    const preview = makeDownscaledTailPreviewRgba({ width, height, data }, 100, 100);
    assert.equal(preview.width, 100);
    assert.equal(preview.height, 100);

    // At 0.5 scale, 100px maxHeight covers the bottom 200 source rows (all green).
    for (let i = 0; i < preview.data.length; i += 4) {
      assert.equal(preview.data[i], 10);
      assert.equal(preview.data[i + 1], 220);
      assert.equal(preview.data[i + 2], 30);
      assert.equal(preview.data[i + 3], 255);
    }
  });
});

describe("ScrollCaptureController", () => {
  it("aborts cleanly to idle when initial frame grab fails", async () => {
    const snapshots: ScrollCaptureStateSnapshot[] = [];
    const controller = new ScrollCaptureController({
      grabRegionFrame: async () => null,
      encodePng: () => Buffer.from("png"),
      onStateChanged: (s) => snapshots.push(s),
    });

    const res = await controller.start(makeStartRequest());
    assert.equal(res.ok, false);
    assert.ok(res.error);
    assert.equal(controller.isActive(), false);
    assert.equal(controller.getState().phase, "idle");
    assert.equal(snapshots.length, 0);
    controller.dispose();
  });

  it("auto-stitches multiple scrolled frames, updates preview only on append, and finishes with logical dimensions", async () => {
    const doc = createTexturedDocument(160, 600, 11);
    const offsets = [0, 48, 96, 96, 144];
    let grabIndex = 0;
    let previewEncodeCount = 0;
    const snapshots: ScrollCaptureStateSnapshot[] = [];
    let encodedFrame: RgbaFrame | null = null;
    let encodedScale = 0;

    const controller = new ScrollCaptureController({
      pollIntervalMs: 25,
      grabRegionFrame: async () => {
        const offset = offsets[Math.min(grabIndex, offsets.length - 1)] ?? 144;
        grabIndex += 1;
        return sliceViewport(doc, offset, 120);
      },
      encodePng: (frame, scaleFactor) => {
        encodedFrame = frame;
        encodedScale = scaleFactor;
        return Buffer.from(`png:${frame.width}x${frame.height}`);
      },
      encodePreviewDataUrl: (preview) => {
        previewEncodeCount += 1;
        return `data:image/png;base64,p${previewEncodeCount}-${preview.width}x${preview.height}`;
      },
      onStateChanged: (s) => snapshots.push(s),
    });

    const startRes = await controller.start(
      makeStartRequest({
        rect: { x: 100, y: 120, width: 80, height: 60 },
        scaleFactor: 2,
      }),
    );
    assert.equal(startRes.ok, true);
    assert.equal(controller.getState().lastStatus, "initialized");
    assert.equal(controller.getState().statusMessage, "已捕获首帧，请缓慢向下滚动");
    assert.equal(controller.getState().canUndo, false);
    assert.equal(previewEncodeCount, 1);

    await waitFor(() => controller.getState().frameCount >= 4);

    const midState = controller.getState();
    assert.equal(midState.frameCount, 4);
    // Physical total height = 120 + 48 + 48 + 48 = 264; logical at 2x = 132.
    assert.equal(midState.width, 80);
    assert.equal(midState.totalHeight, 132);
    assert.equal(midState.canUndo, true);
    assert.equal(previewEncodeCount, 4);
    assert.ok(
      snapshots.some(
        (s) =>
          s.lastStatus === "duplicate-no-movement" &&
          s.statusMessage === "继续向下滚动以拼接更多内容",
      ),
    );
    assert.ok(
      snapshots.some((s) => s.lastStatus === "appended" && s.statusMessage === "已拼接第 4 帧"),
    );

    const finishRes = await controller.finish();
    assert.equal(finishRes.ok, true);
    assert.equal(finishRes.width, 80);
    assert.equal(finishRes.height, 132);
    assert.equal(finishRes.physicalWidth, 160);
    assert.equal(finishRes.physicalHeight, 264);
    assert.equal(finishRes.scaleFactor, 2);
    assert.equal(finishRes.frameCount, 4);
    assert.equal(finishRes.appName, "Safari");
    assert.equal(finishRes.windowTitle, "Long Article");
    assert.equal(finishRes.pngBuffer?.toString(), "png:160x264");
    assert.ok(encodedFrame);
    assert.equal(encodedScale, 2);

    assert.equal(controller.isActive(), false);
    assert.equal(controller.getState().phase, "idle");
    assert.ok(snapshots.some((s) => s.phase === "finalizing"));
    assert.equal(snapshots[snapshots.length - 1]?.phase, "idle");
  });

  it("enforces non-overlapping sequential polls and coalesces concurrent manual captureStep calls", async () => {
    const doc = createTexturedDocument(140, 500, 23);
    let activeGrabs = 0;
    let maxConcurrentGrabs = 0;
    let totalGrabs = 0;
    let releaseSlowGrab: (() => void) | null = null;

    const controller = new ScrollCaptureController({
      pollIntervalMs: 20,
      grabRegionFrame: async () => {
        totalGrabs += 1;
        const idx = totalGrabs;
        activeGrabs += 1;
        maxConcurrentGrabs = Math.max(maxConcurrentGrabs, activeGrabs);
        try {
          if (idx === 1) {
            return sliceViewport(doc, 0, 120);
          }
          if (idx === 2) {
            await new Promise<void>((resolve) => {
              releaseSlowGrab = resolve;
            });
            return sliceViewport(doc, 40, 120);
          }
          await sleep(35);
          return sliceViewport(doc, Math.min(200, (idx - 1) * 40), 120);
        } finally {
          activeGrabs -= 1;
        }
      },
      encodePng: () => Buffer.from("png"),
    });

    const started = await controller.start(makeStartRequest());
    assert.equal(started.ok, true);

    // Wait for auto-poll #2 to enter slow grab.
    await waitFor(() => releaseSlowGrab !== null);
    assert.equal(totalGrabs, 2);

    // Trigger manual captureStep while auto-poll #2 is still in-flight: must coalesce!
    const manualPromiseA = controller.captureStep();
    const manualPromiseB = controller.captureStep();
    assert.equal(totalGrabs, 2);

    const release = releaseSlowGrab as (() => void) | null;
    release?.();
    const [resA, resB] = await Promise.all([manualPromiseA, manualPromiseB]);
    assert.equal(resA.ok, true);
    assert.equal(resB.ok, true);
    assert.equal(resA.state.frameCount, 2);
    assert.equal(resB.state.frameCount, 2);

    await waitFor(() => totalGrabs >= 4);
    assert.equal(maxConcurrentGrabs, 1);

    controller.cancel();
  });

  it("supports undo, blocks undoing base frame, and invalidates pre-undo in-flight grabs", async () => {
    const doc = createTexturedDocument(140, 500, 37);
    let step = 0;
    let releaseStaleGrab: (() => void) | null = null;
    let previewCalls = 0;

    const controller = new ScrollCaptureController({
      pollIntervalMs: 20,
      grabRegionFrame: async () => {
        step += 1;
        if (step === 1) return sliceViewport(doc, 0, 120);
        if (step === 2) return sliceViewport(doc, 45, 120);
        if (step === 3) {
          await new Promise<void>((resolve) => {
            releaseStaleGrab = resolve;
          });
          return sliceViewport(doc, 90, 120);
        }
        return sliceViewport(doc, 0, 120);
      },
      encodePng: () => Buffer.from("png"),
      encodePreviewDataUrl: () => {
        previewCalls += 1;
        return `data:image/png;base64,prev-${previewCalls}`;
      },
    });

    await controller.start(makeStartRequest());
    // Cannot undo base frame alone
    assert.equal(controller.undo().ok, false);

    // Wait until frame 2 is stitched and grab #3 is suspended mid-flight
    await waitFor(() => controller.getState().frameCount === 2 && releaseStaleGrab !== null);
    assert.equal(controller.getState().totalHeight, 165);
    assert.equal(controller.getState().canUndo, true);

    const undoRes = controller.undo();
    assert.equal(undoRes.ok, true);
    assert.equal(undoRes.state.frameCount, 1);
    assert.equal(undoRes.state.totalHeight, 120);
    assert.equal(undoRes.state.canUndo, false);
    assert.equal(previewCalls, 3);

    // Release the stale grab #3 that began before undo: must be ignored!
    const release = releaseStaleGrab as (() => void) | null;
    release?.();
    await sleep(60);

    assert.equal(controller.getState().frameCount, 1);
    assert.equal(controller.getState().totalHeight, 120);
    controller.cancel();
  });

  it("reports low-confidence mismatch, respects maxOutputHeightPx, and resumes after undo", async () => {
    const docA = createTexturedDocument(140, 420, 51);
    const docB = createTexturedDocument(140, 200, 999);
    const queue: RgbaFrame[] = [
      sliceViewport(docA, 0, 120),
      sliceViewport(docB, 0, 120), // unrelated screen -> low-confidence-mismatch
      sliceViewport(docA, 50, 120), // 120 + 50 = 170 <= 190
      sliceViewport(docA, 100, 120), // 170 + 50 = 220 > 190 -> max-height-reached
    ];
    let idx = 0;

    const controller = new ScrollCaptureController({
      pollIntervalMs: 5_000, // drive deterministically via captureStep
      maxOutputHeightPx: 190,
      grabRegionFrame: async () =>
        queue[Math.min(idx++, queue.length - 1)] ?? sliceViewport(docA, 100, 120),
      encodePng: () => Buffer.from("png"),
    });

    await controller.start(makeStartRequest());
    assert.equal(controller.getState().frameCount, 1);

    const mismatch = await controller.captureStep();
    assert.equal(mismatch.state.lastStatus, "low-confidence-mismatch");
    assert.equal(mismatch.state.statusMessage, "滚动过快，请回滚一点重试");
    assert.equal(mismatch.state.frameCount, 1);

    const appended = await controller.captureStep();
    assert.equal(appended.state.lastStatus, "appended");
    assert.equal(appended.state.frameCount, 2);
    assert.equal(appended.state.totalHeight, 170);

    const capped = await controller.captureStep();
    assert.equal(capped.state.lastStatus, "max-height-reached");
    assert.equal(capped.state.statusMessage, "已达最大高度上限，请点击完成");
    assert.equal(capped.state.autoCapturing, false);
    assert.equal(capped.state.frameCount, 2);

    const undone = controller.undo();
    assert.equal(undone.ok, true);
    assert.equal(undone.state.autoCapturing, true);
    assert.equal(undone.state.frameCount, 1);

    controller.cancel();
  });

  it("resumes auto-polling after undo from max-height-reached and handles in-flight start/finish/error races", async () => {
    const doc = createTexturedDocument(140, 420, 123);

    // 1) isActive() must be true while start() awaits Frame 1, and cancel() aborts it cleanly
    let releaseStartGrab: (() => void) | null = null;
    const startupController = new ScrollCaptureController({
      pollIntervalMs: 20,
      grabRegionFrame: async () => {
        await new Promise<void>((resolve) => {
          releaseStartGrab = resolve;
        });
        return sliceViewport(doc, 0, 120);
      },
      encodePng: () => Buffer.from("png"),
    });
    const pendingStart = startupController.start(makeStartRequest());
    await waitFor(() => releaseStartGrab !== null);
    assert.equal(startupController.isActive(), true);
    startupController.cancel();
    assert.equal(startupController.isActive(), false);
    (releaseStartGrab as (() => void) | null)?.();
    const startRes = await pendingStart;
    assert.equal(startRes.ok, false);
    assert.equal(startupController.getState().phase, "idle");

    // 2) Concurrent finish() during finalizing & empty/rejected encodePng must fail cleanly and reset to idle
    let releaseEncode2: (() => void) | null = null;
    const finishController = new ScrollCaptureController({
      pollIntervalMs: 5_000,
      grabRegionFrame: async () => sliceViewport(doc, 0, 120),
      encodePng: async () => {
        await new Promise<void>((resolve) => {
          releaseEncode2 = resolve;
        });
        return Buffer.alloc(0);
      },
    });
    assert.equal((await finishController.start(makeStartRequest())).ok, true);
    const firstFinish = finishController.finish();
    await waitFor(() => releaseEncode2 !== null);
    const duplicateFinish = await finishController.finish();
    assert.equal(duplicateFinish.ok, false);
    (releaseEncode2 as (() => void) | null)?.();
    const emptyPngFinish = await firstFinish;
    assert.equal(emptyPngFinish.ok, false);
    assert.equal(finishController.getState().phase, "idle");

    // 3) Auto-polling resumes after undo from max-height-reached and recovers from mid-session grab errors
    let stepIdx = 0;
    const resumeController = new ScrollCaptureController({
      pollIntervalMs: 20,
      maxOutputHeightPx: 190,
      grabRegionFrame: async () => {
        stepIdx += 1;
        if (stepIdx === 1) return sliceViewport(doc, 0, 120);
        if (stepIdx === 2) throw new Error("transient-grab-error");
        if (stepIdx === 3) return null;
        if (stepIdx === 4) return sliceViewport(doc, 50, 120); // 170px
        if (stepIdx === 5) return sliceViewport(doc, 100, 120); // exceeds 190px -> max-height-reached
        return sliceViewport(doc, 40, 120); // after undo -> 160px auto-polled!
      },
      encodePng: () => Buffer.from("ok-png"),
    });
    assert.equal((await resumeController.start(makeStartRequest())).ok, true);
    await waitFor(() => resumeController.getState().lastStatus === "max-height-reached");
    assert.equal(resumeController.getState().autoCapturing, false);

    const undone = resumeController.undo();
    assert.equal(undone.ok, true);
    assert.equal(undone.state.frameCount, 1);

    await waitFor(() => resumeController.getState().frameCount === 2);
    assert.equal(resumeController.getState().totalHeight, 160);
    resumeController.cancel();
  });

  it("handles makeDownscaledTailPreviewRgba edge cases (2x2 averaging, small no-upscale, tall-narrow, invalid args)", () => {
    // 2x2 checkerboard averaging on 4x4 -> 2x2
    const checker = new Uint8ClampedArray(4 * 4 * 4);
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        const idx = (y * 4 + x) * 4;
        const val = (x + y) % 2 === 0 ? 200 : 0;
        checker[idx] = val;
        checker[idx + 1] = val;
        checker[idx + 2] = val;
        checker[idx + 3] = 255;
      }
    }
    const avg = makeDownscaledTailPreviewRgba({ width: 4, height: 4, data: checker }, 2, 2);
    assert.equal(avg.width, 2);
    assert.equal(avg.height, 2);
    assert.equal(avg.data[0], 100);

    // Small frame: no upscaling
    const small = { width: 16, height: 12, data: new Uint8ClampedArray(16 * 12 * 4) };
    const kept = makeDownscaledTailPreviewRgba(small, 120, 160);
    assert.equal(kept.width, 16);
    assert.equal(kept.height, 12);

    // Tall-narrow frame: width stays unchanged, tail height clipped to maxHeight
    const narrow = { width: 40, height: 500, data: new Uint8ClampedArray(40 * 500 * 4) };
    const clipped = makeDownscaledTailPreviewRgba(narrow, 120, 80);
    assert.equal(clipped.width, 40);
    assert.equal(clipped.height, 80);

    // Invalid max dimensions rejected
    assert.throws(() => makeDownscaledTailPreviewRgba(small, 0, 100), RangeError);
    assert.throws(() => makeDownscaledTailPreviewRgba(small, 100, -5), RangeError);
  });

  it("prevents stale in-flight poll or finish from mutating state after cancel", async () => {
    const doc = createTexturedDocument(140, 360, 77);
    let grabCalls = 0;
    let releaseGrab: (() => void) | null = null;
    let releaseEncode: (() => void) | null = null;
    const snapshots: ScrollCaptureStateSnapshot[] = [];

    const controller = new ScrollCaptureController({
      pollIntervalMs: 20,
      grabRegionFrame: async () => {
        grabCalls += 1;
        if (grabCalls === 1) return sliceViewport(doc, 0, 120);
        await new Promise<void>((resolve) => {
          releaseGrab = resolve;
        });
        return sliceViewport(doc, 40, 120);
      },
      encodePng: async () => {
        await new Promise<void>((resolve) => {
          releaseEncode = resolve;
        });
        return Buffer.from("late-png");
      },
      onStateChanged: (s) => snapshots.push(s),
    });

    await controller.start(makeStartRequest());
    await waitFor(() => releaseGrab !== null);

    controller.cancel();
    assert.equal(controller.getState().phase, "idle");
    const countAfterCancel = snapshots.length;

    const releaseFirst = releaseGrab as (() => void) | null;
    releaseFirst?.();
    await sleep(60);

    // No further grabs or emissions after cancel
    assert.equal(grabCalls, 2);
    assert.equal(snapshots.length, countAfterCancel);
    assert.equal(controller.getState().phase, "idle");

    // Also test cancel during async finish()
    grabCalls = 0;
    releaseGrab = null;
    await controller.start(makeStartRequest());
    const finishPromise = controller.finish();
    await waitFor(() => releaseEncode !== null);
    controller.cancel();
    const releasePng = releaseEncode as (() => void) | null;
    releasePng?.();
    const finishRes = await finishPromise;
    assert.equal(finishRes.ok, false);
    assert.equal(controller.getState().phase, "idle");
  });

  it("reports narrowed stitched width in finish() when horizontal drift triggers crop mode", async () => {
    const doc = createTexturedDocument(220, 460, 91);
    const vw = 160;
    const vh = 140;
    const slice2d = (scrollX: number, scrollY: number): RgbaFrame => {
      const data = new Uint8ClampedArray(vw * vh * 4);
      for (let y = 0; y < vh; y++) {
        const srcOff = ((scrollY + y) * doc.width + scrollX) * 4;
        data.set(doc.data.subarray(srcOff, srcOff + vw * 4), y * vw * 4);
      }
      return { width: vw, height: vh, data };
    };

    const frames = [slice2d(20, 0), slice2d(30, 44), slice2d(24, 88)]; // offsets: 0, +10, +4 => cropped width = 150
    let idx = 0;
    let encodedWidth = 0;

    const controller = new ScrollCaptureController({
      pollIntervalMs: 5_000,
      grabRegionFrame: async () => frames[Math.min(idx++, frames.length - 1)] ?? null,
      encodePng: (frame) => {
        encodedWidth = frame.width;
        return Buffer.from("stitched-2d-png");
      },
    });

    const startRes = await controller.start(
      makeStartRequest({ rect: { x: 0, y: 0, width: 80, height: 70 }, scaleFactor: 2 }),
    );
    assert.equal(startRes.ok, true);

    const step1 = await controller.captureStep();
    assert.equal(step1.ok, true);
    assert.equal(step1.state.frameCount, 2);
    assert.equal(step1.state.width, 75); // 150 physical / 2x scale = 75 logical

    const step2 = await controller.captureStep();
    assert.equal(step2.ok, true);
    assert.equal(step2.state.frameCount, 3);

    const finishRes = await controller.finish();
    assert.equal(finishRes.ok, true);
    assert.equal(finishRes.physicalWidth, 150);
    assert.equal(finishRes.width, 75);
    assert.equal(finishRes.physicalHeight, 140 + 44 + 44);
    assert.equal(encodedWidth, 150);
    controller.dispose();
  });
});
