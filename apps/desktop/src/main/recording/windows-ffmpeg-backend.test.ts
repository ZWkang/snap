import assert from "node:assert/strict";
import { execFileSync, type ChildProcess, type spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { CaptureLibraryStore } from "../storage";
import type { RecordHelperEvent } from "./backend";
import { listFfmpegSearchPaths, resolveFfmpegBinaryPath } from "./ffmpeg-path";
import {
  WINDOWS_RECORDING_PARTS_DIR,
  WindowsFfmpegRecordingBackend,
  buildWindowsRecordArgs,
  buildWindowsTranscodeArgs,
  clampBoxBlurParamsForYuv420p,
  computePcm16RmsPeaks,
  computePr10MbEncodingPlan,
  findLoopbackAudioDevice,
  parseDirectShowDevices,
  parseFfmpegProgressBlock,
} from "./windows-ffmpeg-backend";

function detectLocalBinary(name: "ffmpeg" | "ffprobe"): string | null {
  try {
    const out = execFileSync(process.platform === "win32" ? "where" : "which", [name], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const first = out.trim().split(/\r?\n/)[0]?.trim();
    return first && existsSync(first) ? first : null;
  } catch {
    return null;
  }
}

const LOCAL_FFMPEG = detectLocalBinary("ffmpeg");
const LOCAL_FFPROBE = detectLocalBinary("ffprobe");

interface MockChildHandle {
  readonly child: ChildProcess;
  readonly stdinWrites: string[];
  emitSpawn(): void;
  emitProgress(text: string): void;
  emitError(err: Error): void;
  emitClose(code: number | null): void;
}

function createMockChild(): MockChildHandle {
  const emitter = new EventEmitter() as ChildProcess & {
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
  };
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdinWrites: string[] = [];
  stdin.on("data", (chunk: Buffer) => {
    stdinWrites.push(chunk.toString("utf8"));
  });

  Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    exitCode: null,
    signalCode: null,
    kill(signal?: NodeJS.Signals | number) {
      emitter.signalCode = typeof signal === "string" ? signal : "SIGKILL";
      queueMicrotask(() => {
        emitter.emit("close", null, emitter.signalCode);
      });
      return true;
    },
  });

  return {
    child: emitter,
    stdinWrites,
    emitSpawn() {
      emitter.emit("spawn");
    },
    emitProgress(text: string) {
      stdout.write(text);
    },
    emitError(err: Error) {
      emitter.emit("error", err);
    },
    emitClose(code: number | null) {
      emitter.exitCode = code;
      emitter.emit("close", code, null);
    },
  };
}

describe("ffmpeg binary resolver", () => {
  it("searches explicit path, env override, bundled bin, and Windows PATH with .exe suffix", () => {
    const paths = listFfmpegSearchPaths("ffmpeg", {
      platform: "win32",
      explicitPath: "D:/custom/ffmpeg.exe",
      env: {
        SNAP_FFMPEG_PATH: "C:/snap-env/ffmpeg.exe",
        PATH: '"C:/Program Files/ffmpeg/bin";C:/tools/bin',
      },
      resourcesPath: "C:/Program Files/snap/resources",
      cwd: "C:/workspace",
    });

    assert.ok(paths[0]?.endsWith("ffmpeg.exe"));
    assert.ok(paths.some((p) => p.includes("snap-env")));
    assert.ok(paths.some((p) => p.includes("Program Files") && p.endsWith("ffmpeg.exe")));

    const hit = resolveFfmpegBinaryPath("ffmpeg", {
      platform: "win32",
      env: { PATH: "C:/tools/bin" },
      resourcesPath: null,
      isExecutable: (p) => p.includes("tools") && p.endsWith("ffmpeg.exe"),
    });
    assert.ok(hit && hit.endsWith("ffmpeg.exe"));
  });

  it("never searches cwd dev directories when isPackaged is true", () => {
    const paths = listFfmpegSearchPaths("ffmpeg", {
      platform: "win32",
      isPackaged: true,
      env: { PATH: "C:/system/ffmpeg/bin" },
      resourcesPath: "C:/Program Files/snap/resources",
      cwd: "C:/untrusted/downloads",
    });

    assert.equal(
      paths.some((p) => p.includes("untrusted")),
      false,
    );
    assert.ok(paths.some((p) => p.includes("Program Files")));
    assert.ok(paths.some((p) => p.includes("system")));
  });
});

describe("WindowsFfmpegRecordingBackend parsers & builders", () => {
  it("parses modern and legacy DirectShow audio device lists and separates loopback devices from default microphones", () => {
    // Stereo Mix listed BEFORE real microphone must NOT become default microphone!
    const modernStderr = [
      `[dshow @ 000001] "Integrated Webcam" (video)`,
      `[dshow @ 000001]   Alternative name "@device_pnp_video_1"`,
      `[dshow @ 000001] "Stereo Mix (Realtek Audio)" (audio)`,
      `[dshow @ 000001]   Alternative name "@device_cm_loopback_1"`,
      `[dshow @ 000001] "Microphone Array (Realtek Audio)" (audio)`,
      `[dshow @ 000001]   Alternative name "@device_cm_mic_1"`,
    ].join("\r\n");

    const parsed = parseDirectShowDevices(modernStderr);
    assert.equal(parsed.inputs.length, 1);
    assert.equal(parsed.outputs.length, 1);
    assert.equal(parsed.inputs[0]?.id, "@device_cm_mic_1");
    assert.equal(parsed.inputs[0]?.name, "Microphone Array (Realtek Audio)");
    assert.equal(parsed.inputs[0]?.isDefault, true);
    assert.equal(parsed.inputs[0]?.isBuiltIn, true);
    assert.equal(findLoopbackAudioDevice(parsed)?.id, "@device_cm_loopback_1");

    const loopbackOnlyStderr = [
      `[dshow @ 000001] "Stereo Mix (Realtek Audio)" (audio)`,
      `[dshow @ 000001]   Alternative name "@loop"`,
    ].join("\n");
    const loopbackOnly = parseDirectShowDevices(loopbackOnlyStderr);
    assert.equal(loopbackOnly.inputs.length, 0);
    assert.equal(findLoopbackAudioDevice(loopbackOnly)?.id, "@loop");

    const legacyStderr = [
      `[dshow @ 000001] DirectShow video devices`,
      `[dshow @ 000001]  "OBS Virtual Camera"`,
      `[dshow @ 000001] DirectShow audio devices`,
      `[dshow @ 000001]  "USB Yeti Mic"`,
    ].join("\n");
    const legacy = parseDirectShowDevices(legacyStderr);
    assert.equal(legacy.inputs.length, 1);
    assert.equal(legacy.inputs[0]?.name, "USB Yeti Mic");
    assert.equal(findLoopbackAudioDevice(legacy), null);
  });

  it("parses ffmpeg -progress pipe:1 updates cleanly", () => {
    const update = parseFfmpegProgressBlock(
      ["frame=120", "out_time_us=4000000", "total_size=524288", "progress=continue"].join("\n"),
    );
    assert.deepEqual(update, {
      outTimeMs: 4000,
      totalSizeBytes: 524288,
      progress: "continue",
    });
  });

  it("computes normalized RMS waveform peaks from 16-bit PCM mono audio", () => {
    const samples = 40;
    const buf = Buffer.alloc(samples * 2);
    for (let i = 20; i < samples; i += 1) {
      buf.writeInt16LE(i % 2 === 0 ? 16384 : -16384, i * 2);
    }
    const peaks = computePcm16RmsPeaks(buf, 4);
    assert.equal(peaks.length, 4);
    assert.equal(peaks[0], 0);
    assert.equal(peaks[1], 0);
    assert.ok((peaks[2] ?? 0) > 0.9);
    assert.ok((peaks[3] ?? 0) > 0.9);
  });

  it("clamps boxblur luma and chroma radii for yuv420p small crops and computes PR <10MB budgets", () => {
    // 640x360 with height 0.14 -> 50px -> chroma height 25px -> max chroma radius = 12
    const clamped = clampBoxBlurParamsForYuv420p(205, 50, 16);
    assert.equal(clamped.lumaRadius, 16);
    assert.equal(clamped.chromaRadius, 12);

    const tiny = clampBoxBlurParamsForYuv420p(2, 2, 16);
    assert.equal(tiny.lumaRadius, 1);
    assert.equal(tiny.chromaRadius, 0);

    const plan300s = computePr10MbEncodingPlan({ durationSec: 300, hasAudio: false });
    assert.ok(plan300s.videoKbps <= 260);
    assert.ok(plan300s.maxWidth !== null && plan300s.maxWidth <= 640);

    assert.throws(
      () => computePr10MbEncodingPlan({ durationSec: 10_000, hasAudio: true }),
      /无法在 PR 大小限制内完成压缩/,
    );
  });

  it("builds gdigrab recording args with even dimensions, cursor toggle, and mixed audio", () => {
    const { args, width, height } = buildWindowsRecordArgs({
      physicalRect: { x: 100, y: 200, width: 1281, height: 721 },
      fps: 60,
      hideSystemCursor: false,
      outputPath: "C:\\temp\\part-000.mp4",
      maxWidth: 3840,
      maxHeight: 2160,
      audioDeviceNames: ["Mic A", "Stereo Mix"],
    });

    assert.equal(width % 2, 0);
    assert.equal(height % 2, 0);
    assert.ok(args.includes("gdigrab"));
    assert.ok(args.includes("-draw_mouse"));
    assert.equal(args[args.indexOf("-draw_mouse") + 1], "1");
    assert.ok(args.includes("audio=Mic A"));
    assert.ok(args.includes("audio=Stereo Mix"));
    assert.ok(args.some((a) => a.includes("amix=inputs=2")));
    assert.ok(args.includes("+frag_keyframe+empty_moov+default_base_moof"));
  });

  it("builds per-clip source-time redaction filters, rejects invalid 0x0 metadata, and builds GIF palette", () => {
    const source = {
      durationMs: 10_000,
      width: 1920,
      height: 1080,
      fps: 30,
      codec: "h264",
      hasAudio: true,
      sizeBytes: 15_000_000,
    };

    assert.throws(
      () =>
        buildWindowsTranscodeArgs(
          { inputPath: "in.mp4", outputPath: "out.mp4", format: "mp4-original" },
          { ...source, width: 0, height: 0 },
        ),
      /有效分辨率或时长/,
    );

    const remux = buildWindowsTranscodeArgs(
      { inputPath: "in.mp4", outputPath: "out.mp4", format: "faststart-remux" },
      source,
    );
    assert.ok(remux.args.includes("copy"));
    assert.ok(remux.args.includes("+faststart"));

    const pr = buildWindowsTranscodeArgs(
      {
        inputPath: "in.mp4",
        outputPath: "pr.mp4",
        format: "mp4-pr-10mb",
        clips: [
          {
            id: "c1",
            sourceStartMs: 0,
            sourceEndMs: 4000,
            speed: 2,
            mute: false,
            transitionIn: "fade",
          },
          { id: "c2", sourceStartMs: 5000, sourceEndMs: 9000, speed: 1, mute: true },
        ],
        effects: [
          {
            id: "r1",
            clipId: "c1",
            kind: "redact",
            sourceStartMs: 1000,
            sourceEndMs: 3000,
            enabled: true,
            origin: "manual",
            rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.1 },
            mode: "solid",
            intensity: 12,
          },
          {
            id: "r2",
            clipId: "c2",
            kind: "redact",
            sourceStartMs: 5000,
            sourceEndMs: 9000,
            enabled: true,
            origin: "manual",
            rect: { x: 0.2, y: 0.2, width: 0.3, height: 0.2 },
            mode: "mosaic",
            intensity: 16,
          },
        ],
      },
      source,
    );
    assert.equal(pr.expectedDurationMs, 6000);
    const fc = pr.args[pr.args.indexOf("-filter_complex") + 1] ?? "";
    assert.ok(fc.includes("concat=n=2:v=1:a=1"));
    assert.ok(fc.includes("volume=0"));
    assert.ok(fc.includes("fade=t=in"));
    assert.ok(fc.includes("drawbox="));
    assert.ok(fc.includes("flags=neighbor"));
    // Redactions must be applied BEFORE concat
    assert.ok(fc.indexOf("drawbox=") < fc.indexOf("concat="));
    assert.ok(fc.indexOf("flags=neighbor") < fc.indexOf("concat="));
    assert.ok(pr.args.includes("-b:v"));

    const gif = buildWindowsTranscodeArgs(
      {
        inputPath: "in.mp4",
        outputPath: "out.gif",
        format: "gif-compact",
        gifFps: 12,
        gifMaxWidth: 640,
      },
      source,
    );
    const gifFc = gif.args[gif.args.indexOf("-filter_complex") + 1] ?? "";
    assert.ok(gifFc.includes("palettegen"));
    assert.ok(gifFc.includes("paletteuse"));
    assert.ok(gifFc.includes("fps=12"));
    assert.ok(gifFc.includes("640"));
  });

  it("requires both ffmpeg and ffprobe, reports honest capabilities, and rejects window capture & live mute", async () => {
    const missingBoth = new WindowsFfmpegRecordingBackend({
      platform: "win32",
      searchOptions: {
        env: { PATH: "" },
        resourcesPath: null,
        isExecutable: () => false,
      },
    });
    assert.equal(missingBoth.isAvailable(), false);
    assert.deepEqual(missingBoth.getCapabilities(), {
      supportsWindowCapture: false,
      supportsLiveMute: false,
      hidesCursorInRaw: false,
    });
    assert.ok(missingBoth.getUnavailableReason().includes("ffmpeg"));

    const missingFfprobe = new WindowsFfmpegRecordingBackend({
      platform: "win32",
      ffmpegPath: "C:\\tools\\ffmpeg.exe",
      searchOptions: {
        env: { PATH: "" },
        resourcesPath: null,
        isExecutable: (p) => p.endsWith("ffmpeg.exe"),
      },
    });
    assert.equal(missingFfprobe.isAvailable(), false);
    assert.ok(missingFfprobe.getUnavailableReason().includes("ffprobe"));

    const frame = await missingFfprobe.extractFrame("a.mp4", 1000, "out.png");
    assert.equal(frame.ok, false);
    const recovered = await missingFfprobe.recoverRecording("bad.mp4", "ok.mp4", "p.jpg");
    assert.equal(recovered.ok, false);
    const preview = await missingFfprobe.getTimelinePreview("a.mp4");
    assert.equal(preview.ok, false);

    // Reject single-window capture and null geometry immediately
    const configured = new WindowsFfmpegRecordingBackend({
      platform: "win32",
      ffmpegPath: "C:\\tools\\ffmpeg.exe",
      ffprobePath: "C:\\tools\\ffprobe.exe",
      searchOptions: { isExecutable: () => true },
      resolveCaptureGeometry: async () => null,
    });

    await assert.rejects(
      () =>
        configured.startRecording({
          sessionId: "s1",
          outputPath: "C:\\tmp\\raw.mp4",
          posterPath: "C:\\tmp\\poster.jpg",
          target: { kind: "window", windowId: 123, displayId: 1, scaleFactor: 1 },
          excludeWindowIds: [],
          fps: 30,
          captureSystemAudio: false,
          captureMicrophone: false,
          microphoneDeviceId: null,
          maxWidth: 1920,
          maxHeight: 1080,
        }),
      /单窗口录屏/,
    );

    await assert.rejects(
      () =>
        configured.startRecording({
          sessionId: "s2",
          outputPath: "C:\\tmp\\raw.mp4",
          posterPath: "C:\\tmp\\poster.jpg",
          target: { kind: "fullscreen", displayId: 1, scaleFactor: 1 },
          excludeWindowIds: [],
          fps: 30,
          captureSystemAudio: false,
          captureMicrophone: false,
          microphoneDeviceId: null,
          maxWidth: 1920,
          maxHeight: 1080,
        }),
      /无法解析录制目标/,
    );
  });

  it("buffers startup events, serializes pause/resume/stop, rejects live mute, and preserves segments on failure or kill", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-win-lifecycle-test-"));
    try {
      const mockChildren: MockChildHandle[] = [];
      let failNextSpawn = false;
      let muxShouldFail = true;

      const backend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "C:\\tools\\ffmpeg.exe",
        ffprobePath: "C:\\tools\\ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        startupConfirmMs: 10,
        resolveCaptureGeometry: async () => ({
          logicalRect: { x: 0, y: 0, width: 640, height: 360 },
          physicalRect: { x: 0, y: 0, width: 640, height: 360 },
        }),
        spawnProcess: ((_bin: string, args: readonly string[]) => {
          const mock = createMockChild();
          mockChildren.push(mock);
          const outPart = args[args.length - 1];
          queueMicrotask(() => {
            if (failNextSpawn) {
              failNextSpawn = false;
              mock.emitError(new Error("ffmpeg missing on resume"));
              return;
            }
            if (outPart) {
              void writeFile(outPart, "fragment-data").then(() => {
                mock.emitSpawn();
                mock.emitProgress("out_time_us=100000\nprogress=continue\n");
              });
            } else {
              mock.emitSpawn();
            }
          });
          return mock.child;
        }) as unknown as typeof spawn,
        execCommand: async (binary, args) => {
          if (args.includes("-list_devices")) {
            return { stdout: "", stderr: "", exitCode: 0 };
          }
          if (binary.includes("ffprobe")) {
            return {
              stdout: JSON.stringify({
                format: { duration: "1.0", size: "13" },
                streams: [{ codec_type: "video", codec_name: "h264", width: 640, height: 360 }],
              }),
              stderr: "",
              exitCode: 0,
            };
          }
          if (binary.includes("ffmpeg") && muxShouldFail) {
            return { stdout: "", stderr: "disk full during mux", exitCode: 1 };
          }
          return { stdout: "", stderr: "", exitCode: 0 };
        },
      });

      const outputPath = join(workDir, "raw.mp4");
      const handle = await backend.startRecording({
        sessionId: "sess-lifecycle",
        outputPath,
        posterPath: join(workDir, "poster.jpg"),
        target: {
          kind: "region",
          displayId: 1,
          localRect: { x: 0, y: 0, width: 640, height: 360 },
          scaleFactor: 1,
        },
        excludeWindowIds: [],
        fps: 30,
        captureSystemAudio: true,
        captureMicrophone: true,
        microphoneDeviceId: "nonexistent-mic-id",
        maxWidth: 1920,
        maxHeight: 1080,
      });

      // Subscribe AFTER startRecording resolves -> buffered startup + merged audio warnings must replay!
      const events: RecordHelperEvent[] = [];
      handle.onEvent((ev) => events.push(ev));
      assert.equal(events[0]?.type, "started");
      const audioWarnings = events.filter((e) => e.type === "audio-warning");
      assert.equal(audioWarnings.length, 1);
      assert.equal(audioWarnings[0]?.code, "audio_inputs_unavailable");
      assert.ok(audioWarnings[0]?.message.includes("麦克风"));
      assert.ok(audioWarnings[0]?.message.includes("系统声音"));

      // Live mute commands must reject explicitly
      await assert.rejects(
        () => handle.sendCommand({ type: "set-mic-muted", muted: true }),
        /不支持录制中动态静音/,
      );
      await assert.rejects(
        () => handle.sendCommand({ type: "set-sys-audio-muted", muted: true }),
        /不支持录制中动态静音/,
      );

      // Pause cleanly stops segment 0
      const child0 = mockChildren[0]!;
      const pausePromise = handle.sendCommand({ type: "pause" });
      await new Promise((r) => setTimeout(r, 15));
      child0.emitClose(0);
      await pausePromise;
      assert.equal(child0.stdinWrites.join(""), "q\n");

      // Resume spawn failure must reject cleanly (not hang!) and keep session paused
      failNextSpawn = true;
      await assert.rejects(
        () => handle.sendCommand({ type: "resume" }),
        /ffmpeg missing on resume/,
      );

      // Repeated concurrent stop calls share finalization; mux failure must emit error and PRESERVE win-parts
      await Promise.all([
        handle.sendCommand({ type: "stop" }),
        handle.sendCommand({ type: "stop" }),
      ]);
      const exitResult = await handle.waitForExit();
      assert.equal(exitResult.code, 1);
      assert.ok(events.some((e) => e.type === "error" && e.code === "finalize_failed"));
      assert.equal(
        events.some((e) => e.type === "stopped"),
        false,
      );
      assert.equal(existsSync(join(workDir, WINDOWS_RECORDING_PARTS_DIR, "part-000.mp4")), true);

      // Also verify kill() preserves win-parts for crash recovery
      const workDir2 = join(workDir, "kill-session");
      await mkdir(workDir2, { recursive: true });
      muxShouldFail = false;
      const handle2 = await backend.startRecording({
        sessionId: "sess-kill",
        outputPath: join(workDir2, "raw.mp4"),
        posterPath: join(workDir2, "poster.jpg"),
        target: {
          kind: "region",
          displayId: 1,
          localRect: { x: 0, y: 0, width: 640, height: 360 },
          scaleFactor: 1,
        },
        excludeWindowIds: [],
        fps: 30,
        captureSystemAudio: false,
        captureMicrophone: false,
        microphoneDeviceId: null,
        maxWidth: 1920,
        maxHeight: 1080,
      });
      handle2.kill();
      const killExit = await handle2.waitForExit();
      assert.equal(killExit.signal, "SIGKILL");
      assert.equal(existsSync(join(workDir2, WINDOWS_RECORDING_PARTS_DIR, "part-000.mp4")), true);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });
});

describe("WindowsFfmpegRecordingBackend real FFmpeg regressions", () => {
  it(
    "applies multi-clip redactions per clip with zero leaked frames across non-aligned trims and speed changes",
    { skip: !LOCAL_FFMPEG || !LOCAL_FFPROBE },
    async () => {
      const workDir = await mkdtemp(join(tmpdir(), "snap-ffmpeg-redact-test-"));
      try {
        const inputPath = join(workDir, "src.mp4");
        // 0..0.9s: dark gray (luma ~60); 0.9..2.5s: bright white (luma ~235)
        execFileSync(LOCAL_FFMPEG!, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=0x404040:s=160x120:r=30:d=0.9",
          "-f",
          "lavfi",
          "-i",
          "color=c=white:s=160x120:r=30:d=1.6",
          "-filter_complex",
          "[0:v][1:v]concat=n=2:v=1:a=0[v]",
          "-map",
          "[v]",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-pix_fmt",
          "yuv420p",
          inputPath,
        ]);

        const backend = new WindowsFfmpegRecordingBackend({
          platform: "win32",
          ffmpegPath: LOCAL_FFMPEG!,
          ffprobePath: LOCAL_FFPROBE!,
          searchOptions: { isExecutable: () => true },
        });

        const cutStarts = [100, 110, 133, 134];
        for (const c1Start of cutStarts) {
          const outPath = join(workDir, `out-${c1Start}.mp4`);
          const job = backend.startTranscode({
            inputPath,
            outputPath: outPath,
            format: "mp4-original",
            clips: [
              { id: "c1", sourceStartMs: c1Start, sourceEndMs: 600, speed: 1.5, mute: false },
              { id: "c2", sourceStartMs: 1000, sourceEndMs: 2000, speed: 1, mute: false },
            ],
            effects: [
              {
                id: "redact-c2",
                clipId: "c2",
                kind: "redact",
                sourceStartMs: 1000,
                sourceEndMs: 2000,
                enabled: true,
                origin: "manual",
                rect: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
                mode: "solid",
                intensity: 12,
              },
            ],
          });
          await job.done;

          const rawGray = execFileSync(LOCAL_FFMPEG!, [
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            outPath,
            "-f",
            "rawvideo",
            "-pix_fmt",
            "gray",
            "pipe:1",
          ]);
          const frameBytes = 160 * 120;
          const totalFrames = Math.floor(rawGray.length / frameBytes);
          assert.ok(totalFrames >= 25);

          let whiteClipFrames = 0;
          let leakedFrames = 0;
          for (let f = 0; f < totalFrames; f += 1) {
            const base = f * frameBytes;
            const cornerLuma = rawGray[base + 4 * 160 + 4] ?? 0;
            const centerLuma = rawGray[base + 60 * 160 + 80] ?? 0;
            if (cornerLuma > 200) {
              whiteClipFrames += 1;
              if (centerLuma > 30) {
                leakedFrames += 1;
              }
            }
          }
          assert.ok(whiteClipFrames >= 25, `cut=${c1Start}: expected >=25 clip2 frames`);
          assert.equal(leakedFrames, 0, `cut=${c1Start}: leaked ${leakedFrames} unredacted frames`);
        }
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    },
  );

  it(
    "encodes default blur, mosaic, and tiny crops cleanly on small 640x360 and 320x240 yuv420p videos",
    { skip: !LOCAL_FFMPEG || !LOCAL_FFPROBE },
    async () => {
      const workDir = await mkdtemp(join(tmpdir(), "snap-ffmpeg-blur-test-"));
      try {
        const backend = new WindowsFfmpegRecordingBackend({
          platform: "win32",
          ffmpegPath: LOCAL_FFMPEG!,
          ffprobePath: LOCAL_FFPROBE!,
          searchOptions: { isExecutable: () => true },
        });

        for (const [w, h] of [
          [640, 360],
          [320, 240],
        ] as const) {
          const src = join(workDir, `small-${w}x${h}.mp4`);
          const out = join(workDir, `out-${w}x${h}.mp4`);
          execFileSync(LOCAL_FFMPEG!, [
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            `testsrc2=size=${w}x${h}:rate=30:duration=1`,
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            src,
          ]);

          const done = await backend.startTranscode({
            inputPath: src,
            outputPath: out,
            format: "mp4-original",
            clips: [{ id: "clip-1", sourceStartMs: 0, sourceEndMs: 1000, speed: 1, mute: false }],
            effects: [
              {
                id: "blur-default",
                clipId: "clip-1",
                kind: "redact",
                sourceStartMs: 0,
                sourceEndMs: 1000,
                enabled: true,
                origin: "manual",
                rect: { x: 0.34, y: 0.38, width: 0.32, height: 0.14 },
                mode: "blur",
                intensity: 16,
              },
              {
                id: "mosaic-block",
                clipId: "clip-1",
                kind: "redact",
                sourceStartMs: 0,
                sourceEndMs: 1000,
                enabled: true,
                origin: "manual",
                rect: { x: 0.05, y: 0.05, width: 0.25, height: 0.2 },
                mode: "mosaic",
                intensity: 16,
              },
              {
                id: "blur-tiny",
                clipId: "clip-1",
                kind: "redact",
                sourceStartMs: 0,
                sourceEndMs: 1000,
                enabled: true,
                origin: "manual",
                rect: { x: 0.98, y: 0.98, width: 0.01, height: 0.01 },
                mode: "blur",
                intensity: 24,
              },
            ],
          }).done;

          assert.equal(done.width, w);
          assert.equal(done.height, h);
          assert.ok(done.sizeBytes > 0);
        }
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    },
  );

  it(
    "enforces PR size cap even when target bitrate falls below 350 kbps",
    { skip: !LOCAL_FFMPEG || !LOCAL_FFPROBE },
    async () => {
      const workDir = await mkdtemp(join(tmpdir(), "snap-ffmpeg-pr-cap-test-"));
      try {
        const src = join(workDir, "long-noisy.mp4");
        const out = join(workDir, "pr-out.mp4");
        execFileSync(LOCAL_FFMPEG!, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "testsrc2=size=320x240:rate=30:duration=25",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-pix_fmt",
          "yuv420p",
          src,
        ]);

        const capBytes = 512 * 1024; // 512 KiB over 25s -> ~144 kbps (< old 350 kbps floor)
        const backend = new WindowsFfmpegRecordingBackend({
          platform: "win32",
          ffmpegPath: LOCAL_FFMPEG!,
          ffprobePath: LOCAL_FFPROBE!,
          searchOptions: { isExecutable: () => true },
        });

        const done = await backend.startTranscode({
          inputPath: src,
          outputPath: out,
          format: "mp4-pr-10mb",
          prMaxBytes: capBytes,
        }).done;

        assert.ok(
          done.sizeBytes > 0 && done.sizeBytes <= capBytes,
          `Expected output <= ${capBytes} bytes, got ${done.sizeBytes}`,
        );
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    },
  );

  it(
    "samples long-video timeline thumbnails across full duration and recovers multi-segment win-parts",
    { skip: !LOCAL_FFMPEG || !LOCAL_FFPROBE },
    async () => {
      const workDir = await mkdtemp(join(tmpdir(), "snap-ffmpeg-preview-recover-test-"));
      try {
        const backend = new WindowsFfmpegRecordingBackend({
          platform: "win32",
          ffmpegPath: LOCAL_FFMPEG!,
          ffprobePath: LOCAL_FFPROBE!,
          searchOptions: { isExecutable: () => true },
        });

        // 300s 1fps video: first 250s black, last 50s bright white.
        // Old 0.05 fps floor would stop at ~240s and miss the white tail completely.
        const longVid = join(workDir, "long300.mp4");
        execFileSync(LOCAL_FFMPEG!, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=black:s=160x120:r=1:d=250",
          "-f",
          "lavfi",
          "-i",
          "color=c=white:s=160x120:r=1:d=50",
          "-filter_complex",
          "[0:v][1:v]concat=n=2:v=1:a=0[v]",
          "-map",
          "[v]",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-pix_fmt",
          "yuv420p",
          longVid,
        ]);

        const preview = await backend.getTimelinePreview(longVid, { frameCount: 12 });
        assert.equal(preview.ok, true);
        assert.equal(preview.thumbnails.length, 12);
        // First thumbnail (black) and last thumbnail (white tail past 250s) must differ!
        assert.notEqual(preview.thumbnails[0]?.dataUrl, preview.thumbnails[11]?.dataUrl);

        // Failing ffmpeg thumbnail extraction must return ok: false (never fake success)
        const failingPreviewBackend = new WindowsFfmpegRecordingBackend({
          platform: "win32",
          ffmpegPath: LOCAL_FFMPEG!,
          ffprobePath: LOCAL_FFPROBE!,
          searchOptions: { isExecutable: () => true },
          execCommand: async (binary, args) => {
            if (binary === LOCAL_FFPROBE) {
              const out = execFileSync(LOCAL_FFPROBE!, [...args], { encoding: "utf8" });
              return { stdout: out, stderr: "", exitCode: 0 };
            }
            return { stdout: "", stderr: "simulated thumbnail decode error", exitCode: 1 };
          },
        });
        const failedPreview = await failingPreviewBackend.getTimelinePreview(longVid, {
          frameCount: 12,
        });
        assert.equal(failedPreview.ok, false);
        assert.ok(failedPreview.error?.includes("simulated thumbnail decode error"));

        // Crash recovery discovery + multi-segment recovery from win-parts
        const storeRoot = join(workDir, "library");
        const store = new CaptureLibraryStore({ baseDir: storeRoot });
        await store.init();
        const staging = await store.createStagingSession("win-crash-session");
        const partsDir = join(staging.dirPath, WINDOWS_RECORDING_PARTS_DIR);
        await mkdir(partsDir, { recursive: true });

        for (let i = 0; i < 2; i += 1) {
          execFileSync(LOCAL_FFMPEG!, [
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            `color=c=${i === 0 ? "red" : "blue"}:s=160x120:r=15:d=1`,
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+frag_keyframe+empty_moov+default_base_moof",
            join(partsDir, `part-00${i}.mp4`),
          ]);
        }

        const recoverable = await store.listRecoverableStagingDirs();
        assert.equal(recoverable.length, 1);
        assert.equal(recoverable[0]?.id, "win-crash-session");
        assert.ok((recoverable[0]?.byteSize ?? 0) > 0);

        const recoveredMp4 = join(staging.dirPath, "recovered.mp4");
        const recoveredPoster = join(staging.dirPath, "recovered-poster.jpg");
        const recovered = await backend.recoverRecording(
          staging.rawVideoPath,
          recoveredMp4,
          recoveredPoster,
        );
        assert.equal(recovered.ok, true);
        assert.equal(recovered.recovered, true);
        assert.equal(recovered.partial, false);
        assert.equal(recovered.width, 160);
        assert.equal(recovered.height, 120);
        assert.ok((recovered.durationMs ?? 0) >= 1800);
        assert.equal(existsSync(recoveredPoster), true);
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    },
  );

  it(
    "covers sub-frame redaction starts (1001ms/1016ms), even-aligns odd YUV420p edges, burns redactions into extractFrame, and preserves aspectRatio 1:1",
    { skip: !LOCAL_FFMPEG || !LOCAL_FFPROBE },
    async () => {
      const workDir = await mkdtemp(join(tmpdir(), "snap-ffmpeg-subframe-test-"));
      try {
        const src = join(workDir, "white30.mp4");
        execFileSync(LOCAL_FFMPEG!, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=white:s=320x180:r=30:d=2",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:duration=2",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-pix_fmt",
          "yuv420p",
          "-c:a",
          "aac",
          src,
        ]);

        const backend = new WindowsFfmpegRecordingBackend({
          platform: "win32",
          ffmpegPath: LOCAL_FFMPEG!,
          ffprobePath: LOCAL_FFPROBE!,
          searchOptions: { isExecutable: () => true },
        });

        // 1) Sub-frame starts 1000ms, 1001ms, 1016ms must ALL mask the 1000ms frame (frame 30)
        for (const startMs of [1000, 1001, 1016]) {
          const out = join(workDir, `sub-${startMs}.mp4`);
          await backend.startTranscode({
            inputPath: src,
            outputPath: out,
            format: "mp4-original",
            clips: [{ id: "c1", sourceStartMs: 0, sourceEndMs: 2000, speed: 1, mute: false }],
            effects: [
              {
                id: "r1",
                clipId: "c1",
                kind: "redact",
                sourceStartMs: startMs,
                sourceEndMs: 1500,
                enabled: true,
                origin: "manual",
                rect: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
                mode: "solid",
                intensity: 12,
              },
            ],
          }).done;

          const rawGray = execFileSync(
            LOCAL_FFMPEG!,
            [
              "-hide_banner",
              "-loglevel",
              "error",
              "-i",
              out,
              "-f",
              "rawvideo",
              "-pix_fmt",
              "gray",
              "pipe:1",
            ],
            { maxBuffer: 16 * 1024 * 1024 },
          );
          const frameBytes = 320 * 180;
          const frame30Center = rawGray[30 * frameBytes + 90 * 320 + 160] ?? 255;
          assert.ok(
            frame30Center < 20,
            `startMs=${startMs}: expected frame 30 center luma <20, got ${frame30Center}`,
          );
        }

        // 2) Redacted extractFrame must burn solid black mask into extracted PNG
        const redactedPng = join(workDir, "frame-redacted.png");
        const frameRes = await backend.extractFrame(src, 1000, redactedPng, {
          redactions: [
            {
              id: "ef-r1",
              clipId: "c1",
              kind: "redact",
              sourceStartMs: 0,
              sourceEndMs: 2000,
              enabled: true,
              origin: "manual",
              rect: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
              mode: "solid",
              intensity: 12,
            },
          ],
        });
        assert.equal(frameRes.ok, true);
        assert.equal(frameRes.redactionsApplied, true);
        const pngGray = execFileSync(LOCAL_FFMPEG!, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-i",
          redactedPng,
          "-f",
          "rawvideo",
          "-pix_fmt",
          "gray",
          "pipe:1",
        ]);
        assert.ok((pngGray[90 * 320 + 160] ?? 255) < 20);

        // 3) 1:1 aspect ratio stage layout + explicit mute drops audio cleanly
        const squareOut = join(workDir, "square-muted.mp4");
        const squareDone = await backend.startTranscode({
          inputPath: src,
          outputPath: squareOut,
          format: "mp4-original",
          muteAudio: true,
          globalEffects: {
            preset: "raw",
            backdrop: {
              preset: "none",
              background: "#000000",
              padding: 0,
              innerRadius: 0,
              outerRadius: 0,
              shadow: false,
            },
            aspectRatio: "1:1",
            cursor: {
              mode: "hidden",
              scale: 1,
              smoothing: "none",
              clickRipple: "none",
              autoHideIdleMs: 0,
            },
          },
        }).done;
        assert.equal(squareDone.width, 320);
        assert.equal(squareDone.height, 320);
        const squareProbed = await backend.probeMedia(squareOut);
        assert.equal(squareProbed.hasAudio, false);

        // 4) Failed transcode onto an existing file must NOT destroy or truncate original file
        const existingTarget = join(workDir, "precious-existing.mp4");
        await writeFile(existingTarget, "ORIGINAL-PRECIOUS-BYTES", "utf8");
        await assert.rejects(
          () =>
            backend.startTranscode({
              inputPath: join(workDir, "missing-source.mp4"),
              outputPath: existingTarget,
              format: "mp4-original",
            }).done,
        );
        assert.equal(await readFile(existingTarget, "utf8"), "ORIGINAL-PRECIOUS-BYTES");
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    },
  );

  it(
    "salvages intact segments around a corrupted middle segment and reports partial + hasAudio",
    { skip: !LOCAL_FFMPEG || !LOCAL_FFPROBE },
    async () => {
      const workDir = await mkdtemp(join(tmpdir(), "snap-ffmpeg-corrupt-mid-test-"));
      try {
        const backend = new WindowsFfmpegRecordingBackend({
          platform: "win32",
          ffmpegPath: LOCAL_FFMPEG!,
          ffprobePath: LOCAL_FFPROBE!,
          searchOptions: { isExecutable: () => true },
        });

        const partsDir = join(workDir, WINDOWS_RECORDING_PARTS_DIR);
        await mkdir(partsDir, { recursive: true });

        // Part 0: valid 1s with audio; Part 1: non-empty corrupted garbage; Part 2: valid 1s with audio
        for (const [idx, color] of [
          [0, "red"],
          [2, "blue"],
        ] as const) {
          execFileSync(LOCAL_FFMPEG!, [
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            `color=c=${color}:s=160x120:r=15:d=1`,
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=1",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-movflags",
            "+frag_keyframe+empty_moov+default_base_moof",
            join(partsDir, `part-00${idx}.mp4`),
          ]);
        }
        await writeFile(join(partsDir, "part-001.mp4"), Buffer.alloc(4096, 0xde));

        const recoveredMp4 = join(workDir, "recovered.mp4");
        const recoveredPoster = join(workDir, "recovered.jpg");
        const recovered = await backend.recoverRecording(
          join(workDir, "raw.mp4"),
          recoveredMp4,
          recoveredPoster,
        );
        assert.equal(recovered.ok, true);
        assert.equal(recovered.recovered, true);
        assert.equal(recovered.partial, true);
        assert.equal(recovered.hasAudio, true);
        // Must recover BOTH part 0 and part 2 (~2000ms), NOT stop at corrupt part 1 (1000ms)
        assert.ok(
          (recovered.durationMs ?? 0) >= 1800,
          `Expected >=1800ms recovered across parts 0 & 2, got ${recovered.durationMs}ms`,
        );
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    },
  );
});
