import assert from "node:assert/strict";
import { execFile, type spawn as NodeSpawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import {
  FRAME_PRESETS,
  evaluateVideoFrame,
  serializeVideoTelemetryJsonl,
  type VideoEffectBlock,
  type VideoGlobalEffects,
  type VideoProjectDocument,
  type VideoTelemetryData,
} from "@snap/core";
import { decodePngToRgba } from "../../platform/windows-qr";
import { resolveFfmpegBinaryPath } from "../ffmpeg-path";
import { WindowsFfmpegRecordingBackend } from "../windows-ffmpeg-backend";
import { buildWindowsEffectsOverlayPlan } from "./effects-filter";
import {
  computeOverlayFrameCacheKey,
  renderEffectsOverlayFrame,
  streamEffectsOverlayToWritable,
} from "./effects-overlay";

const execFileAsync = promisify(execFile);

function hasSystemFfmpegPair(): { readonly ffmpeg: string; readonly ffprobe: string } | null {
  const ffmpeg = resolveFfmpegBinaryPath("ffmpeg");
  const ffprobe = resolveFfmpegBinaryPath("ffprobe");
  return ffmpeg && ffprobe ? { ffmpeg, ffprobe } : null;
}

function pixelAt(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  x: number,
  y: number,
): readonly [number, number, number, number] {
  const idx = (y * width + x) * 4;
  return [rgba[idx]!, rgba[idx + 1]!, rgba[idx + 2]!, rgba[idx + 3]!];
}

function countNonTransparentPixels(
  rgba: Uint8Array,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): number {
  let count = 0;
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      if (rgba[(y * width + x) * 4 + 3]! > 20) count += 1;
    }
  }
  return count;
}

function smallCornerCallout(clipId: string, endMs: number): VideoEffectBlock {
  return {
    id: `callout-${clipId}`,
    clipId,
    kind: "callout",
    sourceStartMs: 0,
    sourceEndMs: endMs,
    enabled: true,
    origin: "manual",
    fadeMs: 0,
    annotation: {
      id: `ann-${clipId}`,
      type: "rect",
      ink: "emerald",
      strokeWidth: 2,
      halo: false,
      rect: { x: 4, y: 4, width: 20, height: 16 },
      radius: 2,
      fillOpacity: 0.2,
    },
  };
}

describe("Windows Video Studio RGBA overlay rasterizer & streaming", () => {
  it("renders spotlight cutouts, all vector callout shapes, cursor/ripples, and keystroke pills", () => {
    const globalEffects: VideoGlobalEffects = {
      preset: "demo-pro",
      backdrop: FRAME_PRESETS.none,
      aspectRatio: "auto",
      cursor: {
        mode: "enhanced",
        scale: 1.4,
        smoothing: "none",
        clickRipple: "pulse",
        autoHideIdleMs: 0,
      },
      keystrokes: {
        enabled: true,
        scope: "shortcuts-only",
        position: "bottom-center",
      },
    };

    const telemetry: VideoTelemetryData = {
      version: 1,
      cursorSamples: [
        { tMs: 0, x: 0.75, y: 0.25, shape: "arrow", inside: true },
        { tMs: 1000, x: 0.75, y: 0.25, shape: "arrow", inside: true },
      ],
      clicks: [{ tMs: 420, x: 0.75, y: 0.25, button: "left" }],
      marks: [],
      keystrokes: [{ tMs: 300, label: "Ctrl+C", isShortcut: true }],
    };

    const effects: readonly VideoEffectBlock[] = [
      {
        id: "spot-1",
        clipId: "c1",
        kind: "spotlight",
        sourceStartMs: 0,
        sourceEndMs: 1000,
        enabled: true,
        origin: "manual",
        rect: { x: 0.2, y: 0.2, width: 0.3, height: 0.3 },
        dimOpacity: 0.65,
        radius: 6,
        fadeMs: 0,
      },
      {
        id: "call-rect",
        clipId: "c1",
        kind: "callout",
        sourceStartMs: 0,
        sourceEndMs: 1000,
        enabled: true,
        origin: "manual",
        fadeMs: 0,
        annotation: {
          id: "a-rect",
          type: "rect",
          ink: "crimson",
          strokeWidth: 3,
          halo: true,
          rect: { x: 20, y: 20, width: 60, height: 40 },
          radius: 4,
          fillOpacity: 0.2,
        },
      },
      {
        id: "call-ellipse",
        clipId: "c1",
        kind: "callout",
        sourceStartMs: 0,
        sourceEndMs: 1000,
        enabled: true,
        origin: "manual",
        fadeMs: 0,
        annotation: {
          id: "a-ellipse",
          type: "ellipse",
          ink: "emerald",
          strokeWidth: 3,
          halo: false,
          rect: { x: 100, y: 20, width: 50, height: 36 },
        },
      },
      {
        id: "call-arrow",
        clipId: "c1",
        kind: "callout",
        sourceStartMs: 0,
        sourceEndMs: 1000,
        enabled: true,
        origin: "manual",
        fadeMs: 0,
        annotation: {
          id: "a-arrow",
          type: "arrow",
          ink: "amber",
          strokeWidth: 3,
          halo: true,
          start: { x: 180, y: 30 },
          end: { x: 230, y: 60 },
          curveOffset: 10,
        },
      },
      {
        id: "call-freehand",
        clipId: "c1",
        kind: "callout",
        sourceStartMs: 0,
        sourceEndMs: 1000,
        enabled: true,
        origin: "manual",
        fadeMs: 0,
        annotation: {
          id: "a-free",
          type: "freehand",
          ink: "cobalt",
          strokeWidth: 3,
          halo: false,
          highlighter: true,
          points: [
            { x: 20, y: 150 },
            { x: 60, y: 160 },
            { x: 90, y: 150 },
          ],
        },
      },
      {
        id: "call-step",
        clipId: "c1",
        kind: "callout",
        sourceStartMs: 0,
        sourceEndMs: 1000,
        enabled: true,
        origin: "manual",
        fadeMs: 0,
        annotation: {
          id: "a-step",
          type: "step",
          ink: "violet",
          strokeWidth: 2,
          halo: true,
          position: { x: 140, y: 150 },
          stepNumber: 3,
        },
      },
      {
        id: "call-text",
        clipId: "c1",
        kind: "callout",
        sourceStartMs: 0,
        sourceEndMs: 1000,
        enabled: true,
        origin: "manual",
        fadeMs: 0,
        annotation: {
          id: "a-text",
          type: "text",
          ink: "crimson",
          strokeWidth: 2,
          halo: false,
          position: { x: 190, y: 135 },
          text: "OK!",
          fontSize: 14,
          fontFamily: "mono",
          withPill: true,
        },
      },
    ];

    const doc: VideoProjectDocument = {
      version: 2,
      source: {
        durationMs: 1000,
        width: 320,
        height: 240,
        fps: 30,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      },
      clips: [{ id: "c1", sourceStartMs: 0, sourceEndMs: 1000, speed: 1, mute: false }],
      audio: { mute: false },
      globalEffects,
      effects,
      exportPreset: "mp4-original",
    };

    const evaluated = evaluateVideoFrame(doc, telemetry, 500);
    const rgba = renderEffectsOverlayFrame(evaluated, globalEffects);
    assert.equal(rgba.byteLength, 320 * 240 * 4);

    // Inside spotlight cutout (0.35 * 320 = 112, 0.35 * 240 = 84) must be completely transparent
    const [, , , holeAlpha] = pixelAt(rgba, 320, 112, 84);
    assert.equal(holeAlpha, 0, "spotlight cutout interior must remain transparent");

    // Outside spotlight cutout in dim region (x=10, y=10) must be dimmed black
    const [dimR, dimG, dimB, dimA] = pixelAt(rgba, 320, 10, 10);
    assert.equal(dimR, 0);
    assert.equal(dimG, 0);
    assert.equal(dimB, 0);
    assert.ok(dimA > 140 && dimA < 190, `expected dim alpha ~166, got ${dimA}`);

    // Crimson rect top border (x=50, y=20) should have reddish pixels
    const [rectR, rectG, , rectA] = pixelAt(rgba, 320, 50, 20);
    assert.ok(rectA > 200 && rectR > rectG + 80, "crimson rect border should be drawn");

    // Step badge center area (140, 150) should have violet badge pixels
    const [stepR, stepG, stepB, stepA] = pixelAt(rgba, 320, 146, 150);
    assert.ok(
      stepA > 200 && stepB > stepG,
      `expected violet step badge, got [${stepR},${stepG},${stepB},${stepA}]`,
    );

    // Text pill around (190..240, 135..160) should contain opaque crimson pill pixels
    assert.ok(countNonTransparentPixels(rgba, 320, 192, 138, 225, 155) > 100);

    // Cursor & ripple around (240, 60) should draw bright white pixels
    const [curR, curG, curB, curA] = pixelAt(rgba, 320, 240, 60);
    assert.ok(curA > 180 && (curR > 180 || curG > 180 || curB > 180 || curR < 40));

    // Bottom-center keystroke pill area should have dark pill + bright text pixels
    let brightKeyPixels = 0;
    for (let y = 200; y <= 232; y += 1) {
      for (let x = 110; x <= 210; x += 1) {
        const [r, g, b, a] = pixelAt(rgba, 320, x, y);
        if (a > 200 && r > 220 && g > 220 && b > 220) brightKeyPixels += 1;
      }
    }
    assert.ok(
      brightKeyPixels > 15,
      `expected crisp keystroke pill text pixels, got ${brightKeyPixels}`,
    );

    // Keystroke isolation across cut gap (R-05)
    const cutDoc: VideoProjectDocument = {
      ...doc,
      clips: [
        { id: "c1", sourceStartMs: 0, sourceEndMs: 400, speed: 1, mute: false },
        { id: "c2", sourceStartMs: 800, sourceEndMs: 1000, speed: 1, mute: false },
      ],
      effects: [],
    };
    const afterCutFrame = evaluateVideoFrame(cutDoc, telemetry, 450); // maps to source 850ms in c2
    assert.equal(
      afterCutFrame.keystrokes?.length ?? 0,
      0,
      "keystrokes before cut gap must not leak into c2",
    );
  });

  it("reuses cached buffers on static frames, handles backpressure, AbortSignal, and EPIPE cleanly", async () => {
    const globalEffects: VideoGlobalEffects = {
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
    const doc: VideoProjectDocument = {
      version: 2,
      source: {
        durationMs: 1000,
        width: 64,
        height: 48,
        fps: 10,
        codec: "h264",
        hasSystemAudio: false,
        hasMicAudio: false,
      },
      clips: [{ id: "c1", sourceStartMs: 0, sourceEndMs: 1000, speed: 1, mute: false }],
      audio: { mute: false },
      globalEffects,
      effects: [
        {
          id: "static-step",
          clipId: "c1",
          kind: "callout",
          sourceStartMs: 200,
          sourceEndMs: 800,
          enabled: true,
          origin: "manual",
          fadeMs: 0,
          annotation: {
            id: "s1",
            type: "step",
            ink: "crimson",
            strokeWidth: 2,
            halo: false,
            position: { x: 32, y: 24 },
            stepNumber: 1,
          },
        },
      ],
      exportPreset: "mp4-original",
    };

    const plan = buildWindowsEffectsOverlayPlan({
      doc,
      telemetry: { version: 1, cursorSamples: [], clicks: [], marks: [] },
      fps: 10,
      totalOutputSec: 1,
    });
    assert.equal(plan.frameCount, 10);

    // Check cache key is empty outside active callout
    assert.equal(
      computeOverlayFrameCacheKey(evaluateVideoFrame(doc, plan.telemetry, 0), globalEffects),
      "",
    );
    assert.notEqual(
      computeOverlayFrameCacheKey(evaluateVideoFrame(doc, plan.telemetry, 400), globalEffects),
      "",
    );

    // Slow writable with tiny highWaterMark to exercise backpressure & drain
    let bytesReceived = 0;
    const slowSink = new Writable({
      highWaterMark: 16,
      write(chunk: Buffer, _enc, cb) {
        bytesReceived += chunk.byteLength;
        setTimeout(cb, 1);
      },
    });
    const stats = await streamEffectsOverlayToWritable(slowSink, plan);
    assert.equal(stats.framesWritten, plan.frameCount + plan.padFrames);
    // Static callout across frames 2..8 should only render ONCE!
    assert.equal(stats.framesRendered, 1);
    assert.equal(bytesReceived, (plan.frameCount + plan.padFrames) * 64 * 48 * 4);

    // AbortSignal stops streaming immediately
    const abortCtrl = new AbortController();
    let abortedFrames = 0;
    const abortSink = new Writable({
      highWaterMark: 16,
      write(_chunk: Buffer, _enc, cb) {
        abortedFrames += 1;
        if (abortedFrames === 2) abortCtrl.abort();
        setTimeout(cb, 2);
      },
    });
    const abortStats = await streamEffectsOverlayToWritable(abortSink, plan, abortCtrl.signal);
    assert.ok(abortStats.framesWritten <= 3);

    // EPIPE / broken pipe stops cleanly without throwing
    let epipeCount = 0;
    const epipeSink = new Writable({
      highWaterMark: 16,
      write(_chunk: Buffer, _enc, cb) {
        epipeCount += 1;
        if (epipeCount === 2) {
          const err = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
          cb(err);
          return;
        }
        cb();
      },
    });
    const epipeStats = await streamEffectsOverlayToWritable(epipeSink, plan);
    assert.ok(epipeStats.framesWritten <= 3);

    // Late async EPIPE emitted AFTER streamEffectsOverlayToWritable resolves must NOT throw uncaught error
    const lateErrorSink = new Writable({
      write(_chunk: Buffer, _enc, cb) {
        cb();
      },
    });
    const lateStats = await streamEffectsOverlayToWritable(lateErrorSink, plan);
    assert.equal(lateStats.framesWritten, plan.frameCount + plan.padFrames);
    assert.ok(
      lateErrorSink.listenerCount("error") >= 1,
      "error sink must remain attached after streamEffectsOverlayToWritable resolves",
    );
    assert.doesNotThrow(() => {
      lateErrorSink.emit("error", Object.assign(new Error("late write EPIPE"), { code: "EPIPE" }));
    });

    // Also verify late EPIPE after AbortSignal cancellation does not throw
    const lateAbortCtrl = new AbortController();
    const lateAbortSink = new Writable({
      highWaterMark: 16,
      write(_chunk: Buffer, _enc, cb) {
        lateAbortCtrl.abort();
        setTimeout(cb, 1);
      },
    });
    await streamEffectsOverlayToWritable(lateAbortSink, plan, lateAbortCtrl.signal);
    assert.doesNotThrow(() => {
      lateAbortSink.emit("error", Object.assign(new Error("late abort EPIPE"), { code: "EPIPE" }));
    });

    // Verify WindowsFfmpegRecordingBackend attaches a permanent stdin error sink immediately
    // after spawning ffmpeg so late async EPIPE on child.stdin never crashes Electron main.
    const { EventEmitter } = await import("node:events");
    const { PassThrough } = await import("node:stream");
    const mockDir = await mkdtemp(join(tmpdir(), "snap-win-epipe-backend-"));
    try {
      const mockStdin = new PassThrough();
      const mockStdout = new PassThrough();
      const mockStderr = new PassThrough();
      const mockChild = Object.assign(new EventEmitter(), {
        stdin: mockStdin,
        stdout: mockStdout,
        stderr: mockStderr,
        kill: () => true,
      });
      const fakeInput = join(mockDir, "in.mp4");
      const fakeOutput = join(mockDir, "out.mp4");
      await writeFile(fakeInput, "stub");

      let stdinListenersAtSpawn = 0;
      const backend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        execCommand: async (bin) => {
          if (bin === "/fake/ffprobe.exe") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                streams: [
                  {
                    codec_type: "video",
                    codec_name: "h264",
                    width: 320,
                    height: 180,
                    avg_frame_rate: "30/1",
                    r_frame_rate: "30/1",
                  },
                ],
                format: { duration: "0.5", size: "1024" },
              }),
            };
          }
          return { exitCode: 0, stderr: "", stdout: "" };
        },
        spawnProcess: (() => {
          queueMicrotask(() => {
            stdinListenersAtSpawn = mockStdin.listenerCount("error");
            mockStdout.end();
            mockStderr.end();
            mockChild.emit("close", 1);
          });
          return mockChild;
        }) as unknown as typeof NodeSpawn,
      });

      const job = backend.startTranscode({
        inputPath: fakeInput,
        outputPath: fakeOutput,
        format: "mp4-original",
        clips: [{ id: "c1", sourceStartMs: 0, sourceEndMs: 500, speed: 1, mute: false }],
        effects: [
          {
            id: "call-epipe",
            clipId: "c1",
            kind: "callout",
            sourceStartMs: 0,
            sourceEndMs: 500,
            enabled: true,
            origin: "manual",
            fadeMs: 0,
            annotation: {
              id: "a-epipe",
              type: "rect",
              ink: "crimson",
              strokeWidth: 2,
              halo: false,
              rect: { x: 10, y: 10, width: 30, height: 20 },
              radius: 2,
              fillOpacity: 0.1,
            },
          },
        ],
      });
      await assert.rejects(job.done, /ffmpeg/);
      assert.ok(
        stdinListenersAtSpawn >= 1,
        "child.stdin must have an error listener attached immediately after spawn",
      );
      assert.doesNotThrow(() => {
        mockStdin.emit(
          "error",
          Object.assign(new Error("post-close write EPIPE"), { code: "EPIPE" }),
        );
      });
    } finally {
      await rm(mockDir, { recursive: true, force: true });
    }
  });

  it(
    "transcodes real MP4 and GIF with zoom, spotlight, callout, cursor/ripple, keystroke overlay, and redaction-before-zoom safety",
    { timeout: 15_000 },
    async () => {
      const bins = hasSystemFfmpegPair();
      if (!bins) return;

      const workDir = await mkdtemp(join(tmpdir(), "snap-win-effects-e2e-"));
      try {
        const inputMp4 = join(workDir, "src.mp4");
        // Build a 1.6s 320x240 15fps test video:
        // Left half bright red (#ff0000, contains sensitive secret to be redacted!)
        // Right half bright blue (#0000ff)
        await execFileAsync(bins.ffmpeg, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=0xff0000:s=160x240:r=15:d=1.6",
          "-f",
          "lavfi",
          "-i",
          "color=c=0x0000ff:s=160x240:r=15:d=1.6",
          "-filter_complex",
          "[0:v][1:v]hstack=inputs=2[v]",
          "-map",
          "[v]",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          "-preset",
          "ultrafast",
          inputMp4,
        ]);

        const telemetryPath = join(workDir, "telemetry.jsonl");
        const telemetry: VideoTelemetryData = {
          version: 1,
          cursorSamples: [
            { tMs: 0, x: 0.75, y: 0.5, shape: "arrow", inside: true },
            { tMs: 1600, x: 0.75, y: 0.5, shape: "arrow", inside: true },
          ],
          clicks: [{ tMs: 800, x: 0.75, y: 0.5, button: "left" }],
          marks: [],
          keystrokes: [{ tMs: 200, label: "Ctrl+C", isShortcut: true }],
        };
        await writeFile(telemetryPath, serializeVideoTelemetryJsonl(telemetry), "utf8");

        const backend = new WindowsFfmpegRecordingBackend({
          platform: "win32",
          ffmpegPath: bins.ffmpeg,
          ffprobePath: bins.ffprobe,
          searchOptions: { isExecutable: () => true },
        });

        const effects: readonly VideoEffectBlock[] = [
          // Redact the ENTIRE left half (0..0.5) as solid dark so even zooming 2x onto the left half NEVER leaks red!
          {
            id: "redact-left",
            clipId: "c1",
            kind: "redact",
            sourceStartMs: 0,
            sourceEndMs: 1600,
            enabled: true,
            origin: "manual",
            rect: { x: 0, y: 0, width: 0.5, height: 1 },
            mode: "solid",
            intensity: 12,
          },
          // Zoom 2x directly into the redacted left half from 200ms..900ms (proves redaction happens BEFORE zoom!)
          {
            id: "zoom-left",
            clipId: "c1",
            kind: "zoom",
            sourceStartMs: 200,
            sourceEndMs: 900,
            enabled: true,
            origin: "manual",
            scale: 2,
            focusMode: "fixed-point",
            anchor: { x: 0.25, y: 0.5 },
            enterMs: 100,
            exitMs: 100,
            easing: "smooth",
          },
          // Zoom 2x into blue right half from 1000ms..1500ms
          {
            id: "zoom-right",
            clipId: "c1",
            kind: "zoom",
            sourceStartMs: 1000,
            sourceEndMs: 1500,
            enabled: true,
            origin: "manual",
            scale: 2,
            focusMode: "fixed-point",
            anchor: { x: 0.75, y: 0.5 },
            enterMs: 100,
            exitMs: 100,
            easing: "smooth",
          },
          // Spotlight + callout step badge
          {
            id: "spot-1",
            clipId: "c1",
            kind: "spotlight",
            sourceStartMs: 1000,
            sourceEndMs: 1500,
            enabled: true,
            origin: "manual",
            rect: { x: 0.55, y: 0.2, width: 0.4, height: 0.6 },
            dimOpacity: 0.5,
            radius: 6,
            fadeMs: 50,
          },
          {
            id: "call-step",
            clipId: "c1",
            kind: "callout",
            sourceStartMs: 1000,
            sourceEndMs: 1500,
            enabled: true,
            origin: "manual",
            fadeMs: 50,
            annotation: {
              id: "step-1",
              type: "step",
              ink: "emerald",
              strokeWidth: 2,
              halo: true,
              position: { x: 240, y: 120 },
              stepNumber: 1,
            },
          },
        ];

        const globalEffects: VideoGlobalEffects = {
          preset: "demo-pro",
          backdrop: FRAME_PRESETS.none,
          aspectRatio: "auto",
          cursor: {
            mode: "enhanced",
            scale: 1.3,
            smoothing: "none",
            clickRipple: "ring",
            autoHideIdleMs: 0,
          },
          keystrokes: {
            enabled: true,
            scope: "shortcuts-only",
            position: "bottom-center",
          },
        };

        const outMp4 = join(workDir, "out-effects.mp4");
        const mp4Done = await backend.startTranscode({
          inputPath: inputMp4,
          outputPath: outMp4,
          format: "mp4-original",
          clips: [{ id: "c1", sourceStartMs: 0, sourceEndMs: 1600, speed: 1, mute: false }],
          effects,
          globalEffects,
          telemetryPath,
        }).done;

        assert.equal(mp4Done.width, 320);
        assert.equal(mp4Done.height, 240);
        assert.ok(mp4Done.sizeBytes > 0);
        assert.ok(mp4Done.durationMs >= 1400 && mp4Done.durationMs <= 1800);

        // Extract frame at 550ms (mid-zoom into redacted left half) -> MUST have ZERO bright red pixels!
        const frame550 = join(workDir, "f550.png");
        await execFileAsync(bins.ffmpeg, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-ss",
          "0.55",
          "-i",
          outMp4,
          "-frames:v",
          "1",
          frame550,
        ]);
        const png550 = decodePngToRgba(
          await import("node:fs/promises").then((m) => m.readFile(frame550)),
        );
        assert.ok(png550);
        // Center of zoomed redacted region (160, 120) must be dark neutral solid redaction, NEVER red!
        const [r550, g550, b550] = pixelAt(png550.data, png550.width, 160, 120);
        assert.ok(
          r550 < 60 && g550 < 60 && b550 < 60,
          `redaction leaked under 2x zoom: rgb=(${r550},${g550},${b550})`,
        );

        // Extract frame at 1250ms (mid-zoom into blue right half with emerald step badge at center!)
        const frame1250 = join(workDir, "f1250.png");
        await execFileAsync(bins.ffmpeg, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-ss",
          "1.25",
          "-i",
          outMp4,
          "-frames:v",
          "1",
          frame1250,
        ]);
        const png1250 = decodePngToRgba(
          await import("node:fs/promises").then((m) => m.readFile(frame1250)),
        );
        assert.ok(png1250);
        // Right-half zoomed background at (40, 120) must be blue (zoomed into right half!)
        const [bgR, bgG, bgB] = pixelAt(png1250.data, png1250.width, 40, 120);
        assert.ok(
          bgB > bgR + 80 && bgB > bgG + 60,
          `expected zoomed blue background, got rgb=(${bgR},${bgG},${bgB})`,
        );
        // Center (160, 120) maps source (240, 120) where emerald step badge was placed -> green channel boosted!
        let emeraldPixels = 0;
        for (let y = 100; y <= 140; y += 1) {
          for (let x = 140; x <= 180; x += 1) {
            const [r, g] = pixelAt(png1250.data, png1250.width, x, y);
            if (g > r + 40 && g > 120) emeraldPixels += 1;
          }
        }
        assert.ok(
          emeraldPixels > 40,
          `expected emerald callout badge in zoomed output, found ${emeraldPixels} px`,
        );

        // Verify GIF export with extended effects succeeds cleanly
        const outGif = join(workDir, "out-effects.gif");
        const gifDone = await backend.startTranscode({
          inputPath: inputMp4,
          outputPath: outGif,
          format: "gif-compact",
          gifFps: 10,
          gifMaxWidth: 240,
          clips: [{ id: "c1", sourceStartMs: 0, sourceEndMs: 1600, speed: 1, mute: false }],
          effects,
          globalEffects,
          telemetryPath,
        }).done;
        assert.equal(existsSync(outGif), true);
        assert.equal(gifDone.width, 240);
        assert.ok(gifDone.sizeBytes > 1000);

        // Verify PR <10MB export with backdrop + zoom + overlay succeeds cleanly
        const outPr = join(workDir, "out-effects-pr.mp4");
        const prDone = await backend.startTranscode({
          inputPath: inputMp4,
          outputPath: outPr,
          format: "mp4-pr-10mb",
          clips: [{ id: "c1", sourceStartMs: 0, sourceEndMs: 1600, speed: 1, mute: false }],
          effects,
          globalEffects: {
            ...globalEffects,
            backdrop: FRAME_PRESETS["pr-compact"],
          },
          telemetryPath,
        }).done;
        assert.equal(existsSync(outPr), true);
        assert.ok(prDone.width > 320, "pr-compact backdrop padding should widen stage");
        assert.ok(prDone.sizeBytes > 0);

        // Verify -filter_complex_script spillover (> 4000 chars) executes cleanly and deletes temp script
        const manyEffects: VideoEffectBlock[] = [];
        for (let i = 0; i < 30; i += 1) {
          manyEffects.push({
            id: `r-many-${i}`,
            clipId: "c1",
            kind: "redact",
            sourceStartMs: i * 50,
            sourceEndMs: i * 50 + 40,
            enabled: true,
            origin: "manual",
            rect: { x: 0.05 + (i % 5) * 0.08, y: 0.1 + (i % 4) * 0.15, width: 0.06, height: 0.08 },
            mode: "solid",
            intensity: 10,
          });
        }
        manyEffects.push({
          id: "z-script",
          clipId: "c1",
          kind: "zoom",
          sourceStartMs: 200,
          sourceEndMs: 1400,
          enabled: true,
          origin: "manual",
          scale: 1.8,
          focusMode: "fixed-point",
          anchor: { x: 0.7, y: 0.5 },
          enterMs: 200,
          exitMs: 200,
          easing: "smooth",
        });
        const spawnedArgLists: Array<readonly string[]> = [];
        const { spawn } = await import("node:child_process");
        const scriptCheckBackend = new WindowsFfmpegRecordingBackend({
          platform: "win32",
          ffmpegPath: bins.ffmpeg,
          ffprobePath: bins.ffprobe,
          searchOptions: { isExecutable: () => true },
          spawnProcess: ((cmd: string, args: readonly string[], opts?: unknown) => {
            spawnedArgLists.push(args);
            return spawn(cmd, [...args], opts as Parameters<typeof spawn>[2]);
          }) as typeof spawn,
        });
        const outScriptMp4 = join(workDir, "out-script.mp4");
        const scriptDone = await scriptCheckBackend.startTranscode({
          inputPath: inputMp4,
          outputPath: outScriptMp4,
          format: "mp4-original",
          clips: [{ id: "c1", sourceStartMs: 0, sourceEndMs: 1600, speed: 1, mute: false }],
          effects: manyEffects,
          globalEffects: {
            ...globalEffects,
            cursor: {
              mode: "hidden",
              scale: 1,
              smoothing: "none",
              clickRipple: "none",
              autoHideIdleMs: 0,
            },
            keystrokes: undefined,
          },
        }).done;
        assert.equal(existsSync(outScriptMp4), true);
        assert.ok(scriptDone.sizeBytes > 0);
        const usedScript = spawnedArgLists.some((a) => a.includes("-filter_complex_script"));
        assert.equal(
          usedScript,
          true,
          "long filtergraph should spill over to -filter_complex_script",
        );

        // Ensure no leftover temp filter script or staging files remain in workDir
        const leftover = (await readdir(workDir)).filter((f) => f.startsWith(".snap-"));
        assert.deepEqual(leftover, []);
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    },
  );

  it(
    "preserves privacy redactions on 4x speed clips and non-contiguous trailing 1ms clips when extended effects run [vcfr]",
    { timeout: 15_000 },
    async () => {
      const bins = hasSystemFfmpegPair();
      if (!bins) return;

      const workDir = await mkdtemp(join(tmpdir(), "snap-win-redact-vcfr-"));
      try {
        const srcMp4 = join(workDir, "src-red-30fps.mp4");
        // Solid bright-red 30fps 1.0s video so any dropped solid redaction leaks obvious bright red.
        await execFileAsync(bins.ffmpeg, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=0xff0000:s=320x180:r=30:d=1.0",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          "-preset",
          "ultrafast",
          srcMp4,
        ]);

        const backend = new WindowsFfmpegRecordingBackend({
          platform: "win32",
          ffmpegPath: bins.ffmpeg,
          ffprobePath: bins.ffprobe,
          searchOptions: { isExecutable: () => true },
        });

        const { readFile } = await import("node:fs/promises");
        const extractAllFrames = async (mp4Path: string, prefix: string): Promise<string[]> => {
          const outPattern = join(workDir, `${prefix}-%03d.png`);
          await execFileAsync(bins.ffmpeg, [
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-i",
            mp4Path,
            "-vsync",
            "0",
            outPattern,
          ]);
          return (await readdir(workDir))
            .filter((f) => f.startsWith(`${prefix}-`) && f.endsWith(".png"))
            .toSorted()
            .map((f) => join(workDir, f));
        };

        // (a) 30fps 4x clip with a 50ms solid redaction [360, 410] + callout extended effect.
        // Output span [90ms, 102.5ms] overlaps 30fps output frames k=2 (66.7ms) and k=3 (100ms).
        const out4x = join(workDir, "out-4x-redact.mp4");
        await backend.startTranscode({
          inputPath: srcMp4,
          outputPath: out4x,
          format: "mp4-original",
          clips: [{ id: "c1", sourceStartMs: 0, sourceEndMs: 1000, speed: 4, mute: false }],
          effects: [
            {
              id: "r-50ms",
              clipId: "c1",
              kind: "redact",
              sourceStartMs: 360,
              sourceEndMs: 410,
              enabled: true,
              origin: "manual",
              rect: { x: 0, y: 0, width: 1, height: 1 },
              mode: "solid",
              intensity: 12,
            },
            smallCornerCallout("c1", 1000),
          ],
        }).done;

        const frames4x = await extractAllFrames(out4x, "f4x");
        assert.ok(frames4x.length >= 4, `expected >= 4 output frames, got ${frames4x.length}`);
        for (const frameIdx of [2, 3]) {
          const decoded = decodePngToRgba(await readFile(frames4x[frameIdx]!));
          assert.ok(decoded);
          const [r, g, b] = pixelAt(decoded.data, decoded.width, 160, 90);
          assert.ok(
            r < 60 && g < 60 && b < 60,
            `4x speed redaction leaked unredacted pixel on output frame k=${frameIdx}: rgb=(${r},${g},${b})`,
          );
        }

        // (b) Non-contiguous trailing 1ms redacted clip [600, 601] after [0, 299] + callout.
        // Without clipOutputGrid expansion onto [vcfr], trim=end=0.300 drops c2's frame and
        // every retained frame would leak bright red.
        const outTail = join(workDir, "out-tail-1ms-redact.mp4");
        await backend.startTranscode({
          inputPath: srcMp4,
          outputPath: outTail,
          format: "mp4-original",
          clips: [
            { id: "c1", sourceStartMs: 0, sourceEndMs: 299, speed: 1, mute: false },
            { id: "c2", sourceStartMs: 600, sourceEndMs: 601, speed: 1, mute: false },
          ],
          effects: [
            {
              id: "r-tail-1ms",
              clipId: "c2",
              kind: "redact",
              sourceStartMs: 600,
              sourceEndMs: 601,
              enabled: true,
              origin: "manual",
              rect: { x: 0, y: 0, width: 1, height: 1 },
              mode: "solid",
              intensity: 12,
            },
            smallCornerCallout("c1", 299),
          ],
        }).done;

        const framesTail = await extractAllFrames(outTail, "ftail");
        assert.ok(framesTail.length >= 1, "expected at least 1 output frame for trailing 1ms clip");
        const lastFrame = decodePngToRgba(await readFile(framesTail[framesTail.length - 1]!));
        assert.ok(lastFrame);
        const [tr, tg, tb] = pixelAt(lastFrame.data, lastFrame.width, 160, 90);
        assert.ok(
          tr < 60 && tg < 60 && tb < 60,
          `trailing 1ms redaction leaked unredacted pixel on last retained frame: rgb=(${tr},${tg},${tb})`,
        );
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    },
  );
});
