import assert from "node:assert/strict";
import { execFileSync, type ChildProcess, type spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { CaptureLibraryStore } from "../storage";
import type { RecordHelperEvent } from "./backend";
import { listFfmpegSearchPaths, resolveFfmpegBinaryPath } from "./ffmpeg-path";
import {
  WINDOWS_RECORDING_PARTS_ABNORMAL_FILE,
  WINDOWS_RECORDING_PARTS_DIR,
  WINDOWS_RECORDING_PARTS_META_FILE,
  WindowsFfmpegRecordingBackend,
  buildWindowsRecordArgs,
  buildWindowsTranscodeArgs,
  clampBoxBlurParamsForYuv420p,
  computePcm16RmsPeaks,
  computePr10MbEncodingPlan,
  computeRecoverTimeoutMs,
  findLoopbackAudioDevice,
  parseDirectShowDevices,
  parseFfmpegProgressBlock,
  resolveWindowsTargetLogicalRect,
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

function readCenterLuma(frame: Buffer, width: number, height: number): number {
  return frame[Math.floor(height / 2) * width + Math.floor(width / 2)] ?? 255;
}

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
      `[dshow @ 000001] "Stereomix (Realtek(R) Audio)" (audio)`,
      `[dshow @ 000001]   Alternative name "@device_cm_stereomix_de"`,
      `[dshow @ 000001] "CABLE-A Output (VB-Audio Cable A)" (audio)`,
      `[dshow @ 000001]   Alternative name "@device_cm_cable_a"`,
      `[dshow @ 000001] "What You Hear (Sound Blaster Z)" (audio)`,
      `[dshow @ 000001]   Alternative name "@device_cm_wyh"`,
      `[dshow @ 000001] "Wave Out Mix (Realtek Audio)" (audio)`,
      `[dshow @ 000001]   Alternative name "@device_cm_waveout"`,
      `[dshow @ 000001] "Microphone Array (Realtek Audio)" (audio)`,
      `[dshow @ 000001]   Alternative name "@device_cm_mic_1"`,
    ].join("\r\n");

    const parsed = parseDirectShowDevices(modernStderr);
    assert.equal(parsed.inputs.length, 1);
    assert.equal(parsed.outputs.length, 5);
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
      frame: 120,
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
        startupTimeoutMs: 250,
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
          if (binary.includes("ffmpeg") && !args.includes("null") && muxShouldFail) {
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

  it("rejects startup timeout with zero FFmpeg progress and re-resolves capture geometry on resume", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-win-resume-startup-test-"));
    try {
      // 1) Startup timeout when FFmpeg spawns but emits ZERO progress (e.g. hung DirectShow open)
      const hungChildren: MockChildHandle[] = [];
      const hungBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "C:\\tools\\ffmpeg.exe",
        ffprobePath: "C:\\tools\\ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        startupTimeoutMs: 60,
        resolveCaptureGeometry: async () => ({
          logicalRect: { x: 0, y: 0, width: 640, height: 360 },
          physicalRect: { x: 0, y: 0, width: 640, height: 360 },
        }),
        spawnProcess: ((_bin: string, args: readonly string[]) => {
          const mock = createMockChild();
          hungChildren.push(mock);
          const outPart = args[args.length - 1];
          queueMicrotask(() => {
            if (outPart) {
              void writeFile(outPart, "").then(() => {
                mock.emitSpawn();
                // Zero-frame initial progress must NOT confirm startup!
                mock.emitProgress("frame=0\nout_time_us=0\nprogress=continue\n");
              });
            } else {
              mock.emitSpawn();
            }
          });
          return mock.child;
        }) as unknown as typeof spawn,
        execCommand: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
      });

      const hungOutDir = join(workDir, "hung");
      await mkdir(hungOutDir, { recursive: true });
      await assert.rejects(
        () =>
          hungBackend.startRecording({
            sessionId: "sess-hung",
            outputPath: join(hungOutDir, "raw.mp4"),
            posterPath: join(hungOutDir, "poster.jpg"),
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
          }),
        /启动超时/,
      );
      assert.equal(hungChildren[0]!.child.signalCode, "SIGKILL");

      // 2) Resume re-resolves capture geometry: tracks moved display origin, rejects disconnect & resolution change
      let currentGeometry: {
        logicalRect: { x: number; y: number; width: number; height: number };
        physicalRect: { x: number; y: number; width: number; height: number };
      } | null = {
        logicalRect: { x: 0, y: 0, width: 640, height: 360 },
        physicalRect: { x: 0, y: 0, width: 640, height: 360 },
      };
      const spawnedArgs: Array<readonly string[]> = [];
      const mockChildren: MockChildHandle[] = [];
      const resumeBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "C:\\tools\\ffmpeg.exe",
        ffprobePath: "C:\\tools\\ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        startupTimeoutMs: 250,
        resolveCaptureGeometry: async () => currentGeometry,
        spawnProcess: ((_bin: string, args: readonly string[]) => {
          spawnedArgs.push(args);
          const mock = createMockChild();
          mockChildren.push(mock);
          const outPart = args[args.length - 1];
          queueMicrotask(() => {
            if (outPart) {
              void writeFile(outPart, "seg").then(() => {
                mock.emitSpawn();
                mock.emitProgress("frame=1\nout_time_us=33000\nprogress=continue\n");
              });
            }
          });
          return mock.child;
        }) as unknown as typeof spawn,
        execCommand: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
      });

      const resumeDir = join(workDir, "resume");
      await mkdir(resumeDir, { recursive: true });
      const handle = await resumeBackend.startRecording({
        sessionId: "sess-resume-geom",
        outputPath: join(resumeDir, "raw.mp4"),
        posterPath: join(resumeDir, "poster.jpg"),
        target: {
          kind: "region",
          displayId: 2,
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

      // Pause segment 0
      const pause0 = handle.sendCommand({ type: "pause" });
      await new Promise((r) => setTimeout(r, 15));
      mockChildren[0]!.emitClose(0);
      await pause0;

      // Display disconnects -> resume rejects cleanly while staying paused
      currentGeometry = null;
      await assert.rejects(() => handle.sendCommand({ type: "resume" }), /无法解析录制目标/);

      // Display reconnects with incompatible resolution -> resume rejects cleanly
      currentGeometry = {
        logicalRect: { x: 0, y: 0, width: 1280, height: 720 },
        physicalRect: { x: 0, y: 0, width: 1280, height: 720 },
      };
      await assert.rejects(() => handle.sendCommand({ type: "resume" }), /分辨率或缩放已变化/);

      // Display reconnects at shifted virtual desktop origin (same dimensions) -> resume succeeds with updated offset!
      currentGeometry = {
        logicalRect: { x: 1920, y: 100, width: 640, height: 360 },
        physicalRect: { x: 1920, y: 100, width: 640, height: 360 },
      };
      await handle.sendCommand({ type: "resume" });
      assert.equal(spawnedArgs.length, 2);
      const seg1Args = spawnedArgs[1]!;
      assert.equal(seg1Args[seg1Args.indexOf("-offset_x") + 1], "1920");
      assert.equal(seg1Args[seg1Args.indexOf("-offset_y") + 1], "100");
      handle.kill();
      await handle.waitForExit();

      // 3) P1-9 cross-screen bleed guard: shrunk left display rejects out-of-bounds region
      assert.equal(
        resolveWindowsTargetLogicalRect(
          {
            kind: "region",
            displayId: 1,
            localRect: { x: 1400, y: 100, width: 400, height: 300 },
            scaleFactor: 1,
          },
          { x: -1280, y: 0, width: 1280, height: 720 },
        ),
        null,
      );
      assert.deepEqual(
        resolveWindowsTargetLogicalRect(
          {
            kind: "region",
            displayId: 1,
            localRect: { x: 100, y: 50, width: 400, height: 300 },
            scaleFactor: 1,
          },
          { x: -1280, y: 0, width: 1280, height: 720 },
        ),
        { x: -1180, y: 50, width: 400, height: 300 },
      );

      // 4) P2-2 + P1-A: system audio unavailable with working mic gives accurate copy,
      //    and non-zero ffmpeg stop exit prevents finalizeOutputs from deleting win-parts/
      const stopErrChildren: MockChildHandle[] = [];
      const stopErrDir = join(workDir, "stop-err");
      await mkdir(stopErrDir, { recursive: true });
      const stopErrBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "C:\\tools\\ffmpeg.exe",
        ffprobePath: "C:\\tools\\ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        startupTimeoutMs: 250,
        resolveCaptureGeometry: async () => ({
          logicalRect: { x: 0, y: 0, width: 640, height: 360 },
          physicalRect: { x: 0, y: 0, width: 640, height: 360 },
        }),
        spawnProcess: ((_bin: string, args: readonly string[]) => {
          const mock = createMockChild();
          stopErrChildren.push(mock);
          const outPart = args[args.length - 1];
          queueMicrotask(() => {
            if (outPart) {
              void writeFile(outPart, "valid-moof").then(() => {
                mock.emitSpawn();
                mock.emitProgress("frame=2\nout_time_us=66000\nprogress=continue\n");
              });
            }
          });
          return mock.child;
        }) as unknown as typeof spawn,
        execCommand: async (bin, args) => {
          if (args.includes("-list_devices")) {
            return {
              stdout: "",
              stderr: `[dshow @ 1] "USB Mic" (audio)\n[dshow @ 1]   Alternative name "@mic1"\n`,
              exitCode: 0,
            };
          }
          if (bin.includes("ffprobe")) {
            return {
              stdout: JSON.stringify({
                format: { duration: "1.0", size: "10" },
                streams: [
                  {
                    codec_type: "video",
                    codec_name: "h264",
                    width: 640,
                    height: 360,
                    nb_read_packets: "30",
                  },
                ],
              }),
              stderr: "",
              exitCode: 0,
            };
          }
          return { stdout: "", stderr: "", exitCode: 0 };
        },
      });
      const stopErrHandle = await stopErrBackend.startRecording({
        sessionId: "sess-stop-err",
        outputPath: join(stopErrDir, "raw.mp4"),
        posterPath: join(stopErrDir, "poster.jpg"),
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
        microphoneDeviceId: null,
        maxWidth: 1920,
        maxHeight: 1080,
      });
      const stopErrEvents: RecordHelperEvent[] = [];
      stopErrHandle.onEvent((ev) => stopErrEvents.push(ev));
      const sysWarn = stopErrEvents.find((e) => e.type === "audio-warning");
      assert.ok(sysWarn && sysWarn.message.includes("画面与麦克风声音"));

      const stopP = stopErrHandle.sendCommand({ type: "stop" });
      await new Promise((r) => setTimeout(r, 15));
      // Simulate ffmpeg crashing with non-zero exit during stop (e.g. clean moof boundary truncation)
      stopErrChildren[0]!.emitClose(1);
      await stopP;
      const stopExit = await stopErrHandle.waitForExit();
      assert.equal(stopExit.code, 1);
      assert.ok(stopErrEvents.some((e) => e.type === "error" && e.code === "segment_incomplete"));
      assert.equal(existsSync(join(stopErrDir, WINDOWS_RECORDING_PARTS_DIR, "part-000.mp4")), true);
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

  it(
    "prevents frame leak across sub-frame clip splits, catches truncated segments, reports extractFrame actualTimeMs, and resets SAR on extreme aspect ratios",
    { skip: !LOCAL_FFMPEG || !LOCAL_FFPROBE },
    async () => {
      const workDir = await mkdtemp(join(tmpdir(), "snap-ffmpeg-round3-test-"));
      try {
        const backend = new WindowsFfmpegRecordingBackend({
          platform: "win32",
          ffmpegPath: LOCAL_FFMPEG!,
          ffprobePath: LOCAL_FFPROBE!,
          searchOptions: { isExecutable: () => true },
        });

        // 1) P0-2: Split 30fps white video right at 1001ms / 1016ms with redaction starting on clip-2
        const white30 = join(workDir, "white30.mp4");
        execFileSync(LOCAL_FFMPEG!, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=white:s=160x120:r=30:d=2",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-pix_fmt",
          "yuv420p",
          white30,
        ]);

        for (const [splitMs, redactStartMs] of [
          [1001, 1001],
          [1016, 1016],
          [1001, 1016],
        ] as const) {
          const out = join(workDir, `split-${splitMs}-${redactStartMs}.mp4`);
          await backend.startTranscode({
            inputPath: white30,
            outputPath: out,
            format: "mp4-original",
            clips: [
              { id: "c1", sourceStartMs: 0, sourceEndMs: splitMs, speed: 1, mute: false },
              { id: "c2", sourceStartMs: splitMs, sourceEndMs: 2000, speed: 1, mute: false },
            ],
            effects: [
              {
                id: "r-split",
                clipId: "c2",
                kind: "redact",
                sourceStartMs: redactStartMs,
                sourceEndMs: 2000,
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
          const frameBytes = 160 * 120;
          const frame30Center = rawGray[30 * frameBytes + 60 * 160 + 80] ?? 255;
          assert.ok(
            frame30Center < 20,
            `split=${splitMs}, redact=${redactStartMs}: leaked frame 30 (center luma=${frame30Center})`,
          );
        }

        // 2) P1-6: extractFrame at 979ms on 30fps video reports actualTimeMs=1000
        const extracted979 = await backend.extractFrame(white30, 979, join(workDir, "f979.png"));
        assert.equal(extracted979.ok, true);
        assert.equal(extracted979.actualTimeMs, 1000);

        // 3) P0-1: 3-part recording with 65%-truncated middle fMP4 segment must be caught by
        //    BOTH finalizeOutputs (preserving win-parts) AND recoverRecording (salvaging with partial: true)
        const truncDir = join(workDir, "trunc-session");
        const partsDir = join(truncDir, WINDOWS_RECORDING_PARTS_DIR);
        await mkdir(partsDir, { recursive: true });
        for (const i of [0, 1, 2]) {
          execFileSync(LOCAL_FFMPEG!, [
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=160x120:rate=30:duration=2",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=2",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-g",
            "30",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-movflags",
            "+frag_keyframe+empty_moov+default_base_moof",
            join(partsDir, `part-00${i}.mp4`),
          ]);
        }
        const midPath = join(partsDir, "part-001.mp4");
        const midBytes = await readFile(midPath);
        await truncate(midPath, Math.floor(midBytes.byteLength * 0.65));

        // 3a) finalizeOutputs must reject the truncated middle segment and PRESERVE win-parts/
        const finChildren: MockChildHandle[] = [];
        const finBackend = new WindowsFfmpegRecordingBackend({
          platform: "win32",
          ffmpegPath: LOCAL_FFMPEG!,
          ffprobePath: LOCAL_FFPROBE!,
          searchOptions: { isExecutable: () => true },
          startupTimeoutMs: 500,
          resolveCaptureGeometry: async () => ({
            logicalRect: { x: 0, y: 0, width: 160, height: 120 },
            physicalRect: { x: 0, y: 0, width: 160, height: 120 },
          }),
          spawnProcess: (() => {
            const mock = createMockChild();
            finChildren.push(mock);
            queueMicrotask(() => {
              mock.emitSpawn();
              mock.emitProgress("frame=1\nout_time_us=100000\nprogress=continue\n");
            });
            return mock.child;
          }) as unknown as typeof spawn,
        });
        const finHandle = await finBackend.startRecording({
          sessionId: "sess-trunc-finalize",
          outputPath: join(truncDir, "raw.mp4"),
          posterPath: join(truncDir, "poster.jpg"),
          target: {
            kind: "region",
            displayId: 1,
            localRect: { x: 0, y: 0, width: 160, height: 120 },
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
        const finEvents: RecordHelperEvent[] = [];
        finHandle.onEvent((ev) => finEvents.push(ev));
        // Pause & resume twice so segmentPaths contains part-000, part-001 (truncated!), part-002
        for (const idx of [0, 1]) {
          const p = finHandle.sendCommand({ type: "pause" });
          await new Promise((r) => setTimeout(r, 15));
          finChildren[idx]!.emitClose(0);
          await p;
          await finHandle.sendCommand({ type: "resume" });
        }
        const stopP = finHandle.sendCommand({ type: "stop" });
        await new Promise((r) => setTimeout(r, 15));
        finChildren[2]!.emitClose(0);
        await stopP;
        const finExit = await finHandle.waitForExit();
        assert.equal(finExit.code, 1);
        assert.ok(finEvents.some((e) => e.type === "error" && e.code === "segment_corrupt"));
        assert.equal(
          finEvents.some((e) => e.type === "stopped"),
          false,
        );
        // CRITICAL: win-parts/ MUST be preserved intact on finalize failure!
        assert.equal(existsSync(join(partsDir, "part-000.mp4")), true);
        assert.equal(existsSync(midPath), true);
        assert.equal(existsSync(join(partsDir, "part-002.mp4")), true);

        // 3b) recoverRecording must detect the truncated middle segment, salvage cleanly, and report partial: true
        const salvagedOut = join(truncDir, "recovered.mp4");
        const salvagedPoster = join(truncDir, "recovered.jpg");
        const truncRecovered = await backend.recoverRecording(
          join(truncDir, "raw.mp4"),
          salvagedOut,
          salvagedPoster,
        );
        assert.equal(truncRecovered.ok, true);
        assert.equal(truncRecovered.recovered, true);
        assert.equal(truncRecovered.partial, true);
        assert.equal(truncRecovered.hasAudio, true);
        // Raw win-parts must still exist intact on disk
        assert.equal(existsSync(midPath), true);
        // Salvaged output itself must decode cleanly with -xerror
        execFileSync(LOCAL_FFMPEG!, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-xerror",
          "-i",
          salvagedOut,
          "-map",
          "0:v:0",
          "-map",
          "0:a?",
          "-f",
          "null",
          "-",
        ]);

        // 4) P2-13: Extreme narrow 3840x24 video exported as 1:1 must output 2160x2160 with SAR 1:1 and DAR 1:1
        const ultraWide = join(workDir, "narrow-3840x24.mp4");
        execFileSync(LOCAL_FFMPEG!, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=blue:s=3840x24:r=15:d=0.5",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-pix_fmt",
          "yuv420p",
          ultraWide,
        ]);
        const ultraSquare = join(workDir, "narrow-1x1.mp4");
        await backend.startTranscode({
          inputPath: ultraWide,
          outputPath: ultraSquare,
          format: "mp4-original",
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

        const probeJson = JSON.parse(
          execFileSync(
            LOCAL_FFPROBE!,
            ["-v", "error", "-print_format", "json", "-show_streams", ultraSquare],
            { encoding: "utf8" },
          ),
        ) as {
          streams: Array<{
            codec_type?: string;
            width?: number;
            height?: number;
            sample_aspect_ratio?: string;
            display_aspect_ratio?: string;
          }>;
        };
        const vStream = probeJson.streams.find((s) => s.codec_type === "video");
        assert.equal(vStream?.width, 2160);
        assert.equal(vStream?.height, 2160);
        assert.equal(vStream?.sample_aspect_ratio, "1:1");
        assert.equal(vStream?.display_aspect_ratio, "1:1");

        // 5) P0-2 VFR long held frame (1000..1520ms) + redaction starting at 1100ms must NOT leak
        const vfrF0 = join(workDir, "vfr-f0.png");
        const vfrF1 = join(workDir, "vfr-f1.png");
        const vfrF2 = join(workDir, "vfr-f2.png");
        for (const [fn, color] of [
          [vfrF0, "0x404040"],
          [vfrF1, "white"],
          [vfrF2, "0xc0c0c0"],
        ] as const) {
          execFileSync(LOCAL_FFMPEG!, [
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            `color=c=${color}:s=160x120:d=0.04`,
            "-frames:v",
            "1",
            fn,
          ]);
        }
        const vfrList = join(workDir, "vfr.txt");
        await writeFile(
          vfrList,
          [
            `file '${vfrF0}'`,
            "duration 1.0",
            `file '${vfrF1}'`,
            "duration 0.5",
            `file '${vfrF2}'`,
            "duration 0.5",
            `file '${vfrF2}'`,
          ].join("\n"),
          "utf8",
        );
        const vfrSrc = join(workDir, "vfr-long-frame.mp4");
        execFileSync(LOCAL_FFMPEG!, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "concat",
          "-safe",
          "0",
          "-i",
          vfrList,
          "-vsync",
          "vfr",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-pix_fmt",
          "yuv420p",
          vfrSrc,
        ]);

        const vfrOut = join(workDir, "vfr-redacted.mp4");
        await backend.startTranscode({
          inputPath: vfrSrc,
          outputPath: vfrOut,
          format: "mp4-original",
          clips: [{ id: "vc1", sourceStartMs: 0, sourceEndMs: 2000, speed: 1, mute: false }],
          effects: [
            {
              id: "vfr-r1",
              clipId: "vc1",
              kind: "redact",
              sourceStartMs: 1100,
              sourceEndMs: 2000,
              enabled: true,
              origin: "manual",
              rect: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
              mode: "solid",
              intensity: 12,
            },
          ],
        }).done;

        const vfrGray = execFileSync(
          LOCAL_FFMPEG!,
          [
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            vfrOut,
            "-f",
            "rawvideo",
            "-pix_fmt",
            "gray",
            "pipe:1",
          ],
          { maxBuffer: 16 * 1024 * 1024 },
        );
        const vfrFrameBytes = 160 * 120;
        for (const ms of [1100, 1200, 1400, 1467, 1500]) {
          const fIdx = Math.round((ms * 30) / 1000);
          const center = vfrGray[fIdx * vfrFrameBytes + 60 * 160 + 80] ?? 255;
          assert.ok(
            center < 20,
            `VFR t=${ms}ms (frame ${fIdx}): leaked unredacted frame (center luma=${center})`,
          );
        }

        // extractFrame on VFR long frame must also report actualFrameDurationMs >= 480
        const vfrFrame = await backend.extractFrame(vfrSrc, 979, join(workDir, "vfr-f979.png"));
        assert.equal(vfrFrame.ok, true);
        assert.equal(vfrFrame.actualTimeMs, 1000);
        assert.ok(
          (vfrFrame.actualFrameDurationMs ?? 0) >= 480,
          `Expected actualFrameDurationMs >= 480, got ${vfrFrame.actualFrameDurationMs}`,
        );

        // 6) P1-A: Missing or 0-byte middle segment in win-parts/ MUST report partial: true
        const gapDir = join(workDir, "gap-session");
        const gapParts = join(gapDir, WINDOWS_RECORDING_PARTS_DIR);
        await mkdir(gapParts, { recursive: true });
        for (const i of [0, 2]) {
          execFileSync(LOCAL_FFMPEG!, [
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=c=green:s=160x120:r=15:d=1",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+frag_keyframe+empty_moov+default_base_moof",
            join(gapParts, `part-00${i}.mp4`),
          ]);
        }
        // Missing part-001.mp4 -> partial: true
        const gapRecovered = await backend.recoverRecording(
          join(gapDir, "raw.mp4"),
          join(gapDir, "rec-missing.mp4"),
          join(gapDir, "rec-missing.jpg"),
        );
        assert.equal(gapRecovered.ok, true);
        assert.equal(gapRecovered.partial, true);

        // 0-byte part-001.mp4 -> partial: true
        await writeFile(join(gapParts, "part-001.mp4"), "");
        const emptyMidRecovered = await backend.recoverRecording(
          join(gapDir, "raw.mp4"),
          join(gapDir, "rec-empty.mp4"),
          join(gapDir, "rec-empty.jpg"),
        );
        assert.equal(emptyMidRecovered.ok, true);
        assert.equal(emptyMidRecovered.partial, true);

        // 7) Round-5 P0-1: CFR fps + settb=AVTB must NEVER leak left-clip trailing 1000ms frame
        // across non-aligned split boundaries (1001ms / 1016ms / 1017ms) when ONLY left clip is redacted
        for (const splitMs of [1001, 1016, 1017]) {
          const leftRedactedOut = join(workDir, `left-only-split-${splitMs}.mp4`);
          await backend.startTranscode({
            inputPath: white30,
            outputPath: leftRedactedOut,
            format: "mp4-original",
            clips: [
              { id: "lc1", sourceStartMs: 0, sourceEndMs: splitMs, speed: 1, mute: false },
              { id: "lc2", sourceStartMs: splitMs, sourceEndMs: 2000, speed: 1, mute: false },
            ],
            effects: [
              {
                id: "left-r1",
                clipId: "lc1",
                kind: "redact",
                sourceStartMs: 0,
                sourceEndMs: splitMs,
                enabled: true,
                origin: "manual",
                rect: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
                mode: "solid",
                intensity: 12,
              },
            ],
          }).done;

          const leftGray = execFileSync(
            LOCAL_FFMPEG!,
            [
              "-hide_banner",
              "-loglevel",
              "error",
              "-i",
              leftRedactedOut,
              "-f",
              "rawvideo",
              "-pix_fmt",
              "gray",
              "pipe:1",
            ],
            { maxBuffer: 16 * 1024 * 1024 },
          );
          const frameBytes = 160 * 120;
          const center30 = leftGray[30 * frameBytes + 60 * 160 + 80] ?? 255;
          const center31 = leftGray[31 * frameBytes + 60 * 160 + 80] ?? 0;
          assert.ok(
            center30 < 20,
            `Left-clip-only split@${splitMs}ms leaked 1000ms frame 30 (luma=${center30})`,
          );
          assert.ok(
            center31 > 200,
            `Left-clip-only split@${splitMs}ms unexpectedly masked unredacted frame 31 (luma=${center31})`,
          );
        }

        // 8) Round-5 P1-1B: Clean moof-boundary truncation (6s -> 2s valid fMP4) with parts-meta.json
        // MUST return partial: true so raw staging is quarantined instead of deleted
        const moofDir = join(workDir, "moof-trunc-session");
        const moofParts = join(moofDir, WINDOWS_RECORDING_PARTS_DIR);
        await mkdir(moofParts, { recursive: true });
        execFileSync(LOCAL_FFMPEG!, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=blue:s=160x120:r=30:d=2",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-pix_fmt",
          "yuv420p",
          "-movflags",
          "+frag_keyframe+empty_moov+default_base_moof",
          join(moofParts, "part-000.mp4"),
        ]);
        await writeFile(
          join(moofParts, WINDOWS_RECORDING_PARTS_META_FILE),
          JSON.stringify({
            expectedSegmentCount: 1,
            expectedDurationMs: 6_000,
          }),
          "utf8",
        );
        const moofRecovered = await backend.recoverRecording(
          join(moofDir, "raw.mp4"),
          join(moofDir, "rec-moof.mp4"),
          join(moofDir, "rec-moof.jpg"),
        );
        assert.equal(moofRecovered.ok, true);
        assert.equal(moofRecovered.partial, true);

        // Also abnormalStop: true with matching duration still forces partial: true
        await writeFile(
          join(moofParts, WINDOWS_RECORDING_PARTS_META_FILE),
          JSON.stringify({
            expectedSegmentCount: 1,
            expectedDurationMs: 2_000,
            abnormalStop: true,
          }),
          "utf8",
        );
        const abnormalRecovered = await backend.recoverRecording(
          join(moofDir, "raw.mp4"),
          join(moofDir, "rec-abn.mp4"),
          join(moofDir, "rec-abn.jpg"),
        );
        assert.equal(abnormalRecovered.ok, true);
        assert.equal(abnormalRecovered.partial, true);

        // 9) Round-6 P0-1: VFR source frame at 1016.667ms (WHITE, held to 1066.667ms) crossing
        // left-only redacted split seams at 1017ms / 1021ms / 1033ms MUST NOT leak into right clip,
        // including when other clips in the same timeline overlap in source time.
        const vfrCrossSrc = join(workDir, "vfr-cross-split.mp4");
        const ptsExpr =
          "eq(N,0)*0+eq(N,1)*90000+eq(N,2)*91500+eq(N,3)*96000+eq(N,4)*135000+eq(N,5)*180000";
        execFileSync(LOCAL_FFMPEG!, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=0x404040:s=160x120:r=1:d=6",
          "-vf",
          `drawbox=x=0:y=0:w=160:h=120:color=white:t=fill:enable='eq(n,2)',settb=1/90000,setpts='${ptsExpr}'`,
          "-fps_mode",
          "passthrough",
          "-enc_time_base",
          "1/90000",
          "-video_track_timescale",
          "90000",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-pix_fmt",
          "yuv420p",
          vfrCrossSrc,
        ]);
        for (const splitMs of [1017, 1021, 1033]) {
          for (const includeOverlap of [false, true]) {
            const vfrCrossOut = join(
              workDir,
              `vfr-cross-${splitMs}${includeOverlap ? "-overlap" : ""}.mp4`,
            );
            await backend.startTranscode({
              inputPath: vfrCrossSrc,
              outputPath: vfrCrossOut,
              format: "mp4-original",
              clips: [
                { id: "vlc1", sourceStartMs: 0, sourceEndMs: splitMs, speed: 1, mute: false },
                { id: "vlc2", sourceStartMs: splitMs, sourceEndMs: 2000, speed: 1, mute: false },
                ...(includeOverlap
                  ? [
                      {
                        id: "vlc3",
                        sourceStartMs: 1500,
                        sourceEndMs: 2000,
                        speed: 1 as const,
                        mute: false,
                      },
                    ]
                  : []),
              ],
              effects: [
                {
                  id: "vfr-left-r1",
                  clipId: "vlc1",
                  kind: "redact",
                  sourceStartMs: 0,
                  sourceEndMs: splitMs,
                  enabled: true,
                  origin: "manual",
                  rect: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
                  mode: "solid",
                  intensity: 12,
                },
              ],
            }).done;

            const crossGray = execFileSync(
              LOCAL_FFMPEG!,
              [
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                vfrCrossOut,
                "-f",
                "rawvideo",
                "-pix_fmt",
                "gray",
                "pipe:1",
              ],
              { maxBuffer: 16 * 1024 * 1024 },
            );
            const fBytes = 160 * 120;
            const luma30 = crossGray[30 * fBytes + 60 * 160 + 80] ?? 255;
            const luma31 = crossGray[31 * fBytes + 60 * 160 + 80] ?? 255;
            assert.ok(
              luma30 < 20,
              `VFR split@${splitMs}ms (overlap=${includeOverlap}) frame 30 must be redacted (got ${luma30})`,
            );
            assert.ok(
              luma31 < 20,
              `VFR split@${splitMs}ms (overlap=${includeOverlap}) leaked sensitive 1016.667ms white frame into right clip frame 31 (luma=${luma31})`,
            );
          }
        }

        // 10) Round-6 P1-1B: 22s -> 20s clean moof truncation MUST still return partial: true
        const moof22Dir = join(workDir, "moof-22-20");
        const moof22Parts = join(moof22Dir, WINDOWS_RECORDING_PARTS_DIR);
        await mkdir(moof22Parts, { recursive: true });
        execFileSync(LOCAL_FFMPEG!, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=green:s=160x120:r=15:d=20",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-pix_fmt",
          "yuv420p",
          "-movflags",
          "+frag_keyframe+empty_moov+default_base_moof",
          join(moof22Parts, "part-000.mp4"),
        ]);
        await writeFile(
          join(moof22Parts, WINDOWS_RECORDING_PARTS_META_FILE),
          JSON.stringify({ expectedSegmentCount: 1, expectedDurationMs: 22_000 }),
          "utf8",
        );
        const moof22Res = await backend.recoverRecording(
          join(moof22Dir, "raw.mp4"),
          join(moof22Dir, "rec-22.mp4"),
          join(moof22Dir, "rec-22.jpg"),
        );
        assert.equal(moof22Res.ok, true);
        assert.equal(moof22Res.partial, true);

        // 11) Round-6 P1-1B: Pausing after 6s recorded when part-000 on disk is truncated to 2s
        // MUST reject normal stop finalize and preserve win-parts/ instead of deleting it
        const truncStopDir = join(workDir, "pause-trunc-stop");
        const truncStopParts = join(truncStopDir, WINDOWS_RECORDING_PARTS_DIR);
        await mkdir(truncStopParts, { recursive: true });
        execFileSync(LOCAL_FFMPEG!, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=red:s=160x120:r=15:d=2",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-pix_fmt",
          "yuv420p",
          "-movflags",
          "+frag_keyframe+empty_moov+default_base_moof",
          join(truncStopParts, "part-000.mp4"),
        ]);
        const truncStopChildren: MockChildHandle[] = [];
        const truncStopBackend = new WindowsFfmpegRecordingBackend({
          platform: "win32",
          ffmpegPath: LOCAL_FFMPEG!,
          ffprobePath: LOCAL_FFPROBE!,
          searchOptions: { isExecutable: () => true },
          resolveCaptureGeometry: async () => ({
            logicalRect: { x: 0, y: 0, width: 160, height: 120 },
            physicalRect: { x: 0, y: 0, width: 160, height: 120 },
          }),
          spawnProcess: (() => {
            const mock = createMockChild();
            truncStopChildren.push(mock);
            queueMicrotask(() => {
              mock.emitSpawn();
              mock.emitProgress("frame=180\nout_time_us=6000000\nprogress=continue\n");
            });
            return mock.child;
          }) as unknown as typeof spawn,
        });
        const truncStopHandle = await truncStopBackend.startRecording({
          sessionId: "pause-trunc-stop",
          outputPath: join(truncStopDir, "raw.mp4"),
          posterPath: join(truncStopDir, "poster.jpg"),
          target: {
            kind: "region",
            displayId: 1,
            localRect: { x: 0, y: 0, width: 160, height: 120 },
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
        const truncStopEvents: RecordHelperEvent[] = [];
        truncStopHandle.onEvent((ev) => truncStopEvents.push(ev));
        const pauseP = truncStopHandle.sendCommand({ type: "pause" });
        await new Promise((r) => setTimeout(r, 15));
        truncStopChildren[0]!.emitClose(0);
        await pauseP;
        await truncStopHandle.sendCommand({ type: "stop" });
        assert.ok(
          truncStopEvents.some((ev) => ev.type === "error" && ev.code === "segment_incomplete"),
          "Normal stop must reject a paused segment truncated from 6s to 2s",
        );
        assert.equal(existsSync(join(truncStopParts, "part-000.mp4")), true);
        assert.equal(existsSync(join(truncStopParts, WINDOWS_RECORDING_PARTS_ABNORMAL_FILE)), true);
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    },
  );

  it("handles Round-5 P1 races: synchronous stopActiveSegment exit, startRecording AbortSignal, single-segment validation, and dynamic recovery timeouts", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-win-r5-races-"));
    try {
      // 1) P1-2: Child already has exitCode === 0 before pause -> activeStopPromise MUST clear so 2nd pause sends q\n
      const spawnedChildren: MockChildHandle[] = [];
      const backend1 = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        resolveCaptureGeometry: async () => ({
          logicalRect: { x: 0, y: 0, width: 640, height: 360 },
          physicalRect: { x: 0, y: 0, width: 640, height: 360 },
        }),
        spawnProcess: (() => {
          const mock = createMockChild();
          spawnedChildren.push(mock);
          queueMicrotask(() => {
            mock.emitSpawn();
            mock.emitProgress("frame=5\nout_time_us=100000\ntotal_size=4096\nprogress=continue\n");
          });
          return mock.child;
        }) as unknown as typeof spawn,
      });

      const session = await backend1.startRecording({
        sessionId: "sync-stop-test",
        outputPath: join(workDir, "sync-stop", "raw.mp4"),
        posterPath: join(workDir, "sync-stop", "poster.jpg"),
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
      assert.equal(spawnedChildren.length, 1);
      // Simulate process already exited cleanly before close event fires
      (spawnedChildren[0]!.child as { exitCode: number | null }).exitCode = 0;
      await session.sendCommand({ type: "pause" });
      await session.sendCommand({ type: "resume" });
      assert.equal(spawnedChildren.length, 2);
      const secondChild = spawnedChildren[1]!;
      const secondPauseP = session.sendCommand({ type: "pause" });
      await new Promise((r) => setTimeout(r, 15));
      assert.ok(
        secondChild.stdinWrites.some((w) => w.includes("q")),
        "Second pause must write 'q' to new ffmpeg child instead of returning stale activeStopPromise",
      );
      secondChild.emitClose(0);
      await secondPauseP;
      session.kill();

      // 2) P1-3: startRecording AbortSignal prevents spawning when aborted during geometry resolution
      let spawnCountBeforeAbort = 0;
      let releaseGeometry!: () => void;
      const geometryGate = new Promise<void>((resolve) => {
        releaseGeometry = resolve;
      });
      const backend2 = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        resolveCaptureGeometry: async () => {
          await geometryGate;
          return {
            logicalRect: { x: 0, y: 0, width: 640, height: 360 },
            physicalRect: { x: 0, y: 0, width: 640, height: 360 },
          };
        },
        spawnProcess: (() => {
          spawnCountBeforeAbort += 1;
          return createMockChild().child;
        }) as unknown as typeof spawn,
      });

      const preSpawnController = new AbortController();
      const preSpawnP = backend2.startRecording(
        {
          sessionId: "abort-pre-spawn",
          outputPath: join(workDir, "abort-pre", "raw.mp4"),
          posterPath: join(workDir, "abort-pre", "poster.jpg"),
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
        },
        { signal: preSpawnController.signal },
      );
      preSpawnController.abort();
      releaseGeometry();
      await assert.rejects(preSpawnP, /已取消/);
      assert.equal(spawnCountBeforeAbort, 0);

      // Mid-startup abort after spawn (before first frame) immediately SIGKILLs child
      const midStartupChildren: MockChildHandle[] = [];
      const backend3 = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        resolveCaptureGeometry: async () => ({
          logicalRect: { x: 0, y: 0, width: 640, height: 360 },
          physicalRect: { x: 0, y: 0, width: 640, height: 360 },
        }),
        spawnProcess: (() => {
          const mock = createMockChild();
          midStartupChildren.push(mock);
          queueMicrotask(() => mock.emitSpawn());
          return mock.child;
        }) as unknown as typeof spawn,
      });
      const midController = new AbortController();
      const midP = backend3.startRecording(
        {
          sessionId: "abort-mid-spawn",
          outputPath: join(workDir, "abort-mid", "raw.mp4"),
          posterPath: join(workDir, "abort-mid", "poster.jpg"),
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
        },
        { signal: midController.signal },
      );
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(midStartupChildren.length, 1);
      midController.abort();
      await assert.rejects(midP, /已取消/);
      assert.equal(midStartupChildren[0]!.child.signalCode, "SIGKILL");

      // 3) P1-1A: Single healthy segment whose direct copy AND re-encode both drop frames MUST fail recovery
      const singleDir = join(workDir, "single-trunc");
      const singleParts = join(singleDir, WINDOWS_RECORDING_PARTS_DIR);
      await mkdir(singleParts, { recursive: true });
      const part0 = join(singleParts, "part-000.mp4");
      const recOut = join(singleDir, "recovered.mp4");
      await writeFile(part0, Buffer.alloc(1024, 0xaa));

      const recordedTimeouts: number[] = [];
      let copyAttempts = 0;
      let reencAttempts = 0;
      const backend4 = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        execCommand: async (binary, args, timeoutMs) => {
          recordedTimeouts.push(timeoutMs);
          if (binary === "/fake/ffprobe.exe") {
            const target = args.at(-1) ?? "";
            const isOutput = target === recOut;
            return {
              stdout: JSON.stringify({
                format: { duration: isOutput ? "2.0" : "6.0", size: "1024" },
                streams: [
                  {
                    codec_type: "video",
                    codec_name: "h264",
                    width: 640,
                    height: 360,
                    avg_frame_rate: "30/1",
                    nb_read_packets: isOutput ? "60" : "180",
                  },
                ],
              }),
              stderr: "",
              exitCode: 0,
            };
          }
          if (args.includes("-f") && args.includes("null")) {
            return { stdout: "", stderr: "", exitCode: 0 };
          }
          const outArg = args.at(-1) ?? "";
          if (outArg === recOut) {
            if (args.includes("copy")) copyAttempts += 1;
            if (args.includes("libx264")) reencAttempts += 1;
            await writeFile(recOut, Buffer.alloc(512, 0xbb));
          }
          return { stdout: "", stderr: "", exitCode: 0 };
        },
      });
      const truncRes = await backend4.recoverRecording(
        join(singleDir, "raw.mp4"),
        recOut,
        join(singleDir, "poster.jpg"),
      );
      assert.equal(truncRes.ok, false);
      assert.equal(truncRes.recovered, false);
      assert.equal(copyAttempts, 1, "Must NOT blindly retry unvalidated -c copy on single segment");
      assert.equal(reencAttempts, 1, "Must fall back to validated re-encode");

      // 4) P1-6: Dynamic recovery timeouts scale above 90s for large files / long durations
      assert.equal(computeRecoverTimeoutMs(0, 0), 90_000);
      assert.equal(computeRecoverTimeoutMs(1_000, 1024), 90_500);
      assert.ok(computeRecoverTimeoutMs(1_800_000, 0) > 90_000);
      assert.ok(computeRecoverTimeoutMs(undefined, 1024 * 1024 * 1024) > 90_000);
      assert.ok(computeRecoverTimeoutMs(100_000_000, 100 * 1024 * 1024 * 1024) <= 30 * 60_000);

      // 5) Round-6 P1-1A: Single-segment re-encode losing even 1 packet (180 -> 179) OR missing
      // packet count MUST be rejected instead of accepted as recovered
      for (const badPackets of ["179", undefined] as const) {
        const dropDir = join(workDir, `drop-${badPackets ?? "undef"}`);
        const dropParts = join(dropDir, WINDOWS_RECORDING_PARTS_DIR);
        await mkdir(dropParts, { recursive: true });
        await writeFile(join(dropParts, "part-000.mp4"), Buffer.alloc(1024, 0xaa));
        const dropOut = join(dropDir, "recovered.mp4");
        const dropBackend = new WindowsFfmpegRecordingBackend({
          platform: "win32",
          ffmpegPath: "/fake/ffmpeg.exe",
          ffprobePath: "/fake/ffprobe.exe",
          searchOptions: { isExecutable: () => true },
          execCommand: async (binary, args) => {
            if (binary === "/fake/ffprobe.exe") {
              const target = args.at(-1) ?? "";
              const isOutput = target === dropOut;
              return {
                stdout: JSON.stringify({
                  format: { duration: "6.0", size: "1024" },
                  streams: [
                    {
                      codec_type: "video",
                      codec_name: "h264",
                      width: 640,
                      height: 360,
                      avg_frame_rate: "30/1",
                      ...(isOutput
                        ? badPackets !== undefined
                          ? { nb_read_packets: badPackets }
                          : {}
                        : { nb_read_packets: "180" }),
                    },
                  ],
                }),
                stderr: "",
                exitCode: 0,
              };
            }
            if (args.includes("-f") && args.includes("null")) {
              return { stdout: "", stderr: "", exitCode: 0 };
            }
            if (args.at(-1) === dropOut) {
              await writeFile(dropOut, Buffer.alloc(512, 0xbb));
            }
            return { stdout: "", stderr: "", exitCode: 0 };
          },
        });
        const dropRes = await dropBackend.recoverRecording(
          join(dropDir, "raw.mp4"),
          dropOut,
          join(dropDir, "poster.jpg"),
        );
        assert.equal(
          dropRes.recovered,
          false,
          `Single-segment recovery must reject output with packets=${String(badPackets)}`,
        );
      }

      // 6) Round-6 P1: Stale child delayed close(0) after pause + resume MUST NOT kill new session
      const lateCloseChildren: MockChildHandle[] = [];
      const lateCloseBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        resolveCaptureGeometry: async () => ({
          logicalRect: { x: 0, y: 0, width: 640, height: 360 },
          physicalRect: { x: 0, y: 0, width: 640, height: 360 },
        }),
        spawnProcess: (() => {
          const mock = createMockChild();
          lateCloseChildren.push(mock);
          queueMicrotask(() => {
            mock.emitSpawn();
            mock.emitProgress("frame=5\nout_time_us=100000\nprogress=continue\n");
          });
          return mock.child;
        }) as unknown as typeof spawn,
      });
      const lateSession = await lateCloseBackend.startRecording({
        sessionId: "late-close-test",
        outputPath: join(workDir, "late-close", "raw.mp4"),
        posterPath: join(workDir, "late-close", "poster.jpg"),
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
      const lateEvents: RecordHelperEvent[] = [];
      lateSession.onEvent((ev) => lateEvents.push(ev));
      (lateCloseChildren[0]!.child as { exitCode: number | null }).exitCode = 0;
      await lateSession.sendCommand({ type: "pause" });
      await lateSession.sendCommand({ type: "resume" });
      // Delayed close from segment 0 arrives while segment 1 is actively recording!
      lateCloseChildren[0]!.emitClose(0);
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(
        lateEvents.some((ev) => ev.type === "error"),
        false,
        "Delayed close from stopped segment 0 must NOT emit ffmpeg_unexpected_exit",
      );
      assert.equal(lateCloseChildren[1]!.child.signalCode, null);
      lateSession.kill();
      assert.equal(
        existsSync(
          join(
            workDir,
            "late-close",
            WINDOWS_RECORDING_PARTS_DIR,
            WINDOWS_RECORDING_PARTS_ABNORMAL_FILE,
          ),
        ),
        true,
        "kill() must persist monotonic parts-abnormal.json",
      );

      // 7) Round-6 P1: Stop/pause during resume() before 2nd segment first frame MUST abort immediately
      const resumeAbortChildren: MockChildHandle[] = [];
      const resumeAbortBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        startupTimeoutMs: 5_000,
        searchOptions: { isExecutable: () => true },
        resolveCaptureGeometry: async () => ({
          logicalRect: { x: 0, y: 0, width: 640, height: 360 },
          physicalRect: { x: 0, y: 0, width: 640, height: 360 },
        }),
        spawnProcess: (() => {
          const mock = createMockChild();
          const idx = resumeAbortChildren.length;
          resumeAbortChildren.push(mock);
          queueMicrotask(() => {
            mock.emitSpawn();
            if (idx === 0) {
              mock.emitProgress("frame=5\nout_time_us=100000\nprogress=continue\n");
            }
          });
          return mock.child;
        }) as unknown as typeof spawn,
      });
      const resumeAbortSession = await resumeAbortBackend.startRecording({
        sessionId: "resume-abort-test",
        outputPath: join(workDir, "resume-abort", "raw.mp4"),
        posterPath: join(workDir, "resume-abort", "poster.jpg"),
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
      const firstPauseP = resumeAbortSession.sendCommand({ type: "pause" });
      await new Promise((r) => setTimeout(r, 15));
      resumeAbortChildren[0]!.emitClose(0);
      await firstPauseP;

      const t0 = Date.now();
      const pendingResumeP = resumeAbortSession.sendCommand({ type: "resume" });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(resumeAbortChildren.length, 2);
      const abortP = resumeAbortSession.sendCommand({ type: "abort" });
      await assert.rejects(pendingResumeP, /已取消/);
      await abortP;
      assert.equal(resumeAbortChildren[1]!.child.signalCode, "SIGKILL");
      assert.ok(Date.now() - t0 < 1_000, "Abort during resume startup must NOT wait 5s timeout");

      // 8) Round-6 P2-1: Damaged segment whose probeMedia succeeded (1h, 20MiB) but verifyMediaDecode failed
      // MUST preserve known durationMs so recovery timeout scales to 30m (1_800_000ms), NOT 100s
      const dmgDir = join(workDir, "damaged-long-timeout");
      const dmgParts = join(dmgDir, WINDOWS_RECORDING_PARTS_DIR);
      await mkdir(dmgParts, { recursive: true });
      await writeFile(join(dmgParts, "part-000.mp4"), Buffer.alloc(1024, 0xaa));
      const dmgTimeouts: number[] = [];
      const dmgBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        execCommand: async (binary, args, timeoutMs) => {
          if (binary === "/fake/ffprobe.exe") {
            return {
              stdout: JSON.stringify({
                format: { duration: "3600.0", size: String(20 * 1024 * 1024) },
                streams: [
                  {
                    codec_type: "video",
                    codec_name: "h264",
                    width: 640,
                    height: 360,
                    avg_frame_rate: "30/1",
                    nb_read_packets: "108000",
                  },
                ],
              }),
              stderr: "",
              exitCode: 0,
            };
          }
          if (args.includes("-err_detect")) {
            dmgTimeouts.push(timeoutMs);
          }
          return { stdout: "", stderr: "decode error", exitCode: 1 };
        },
      });
      await dmgBackend.recoverRecording(
        join(dmgDir, "raw.mp4"),
        join(dmgDir, "out.mp4"),
        join(dmgDir, "poster.jpg"),
      );
      assert.ok(
        dmgTimeouts.length >= 1 && dmgTimeouts.every((t) => t >= 1_800_000),
        `Expected damaged 1h segment salvage timeout >= 1_800_000ms, got ${JSON.stringify(dmgTimeouts)}`,
      );

      // 9) Round-7 P1-3: Trailing `progress=end` out_time_us emitted AFTER `q\n` during pause MUST update
      // expectedDurationMs so a subsequent 2000ms moof truncation is caught instead of passing!
      const tailDir = join(workDir, "tail-progress-pause");
      const tailChildren: Array<ReturnType<typeof createMockChild>> = [];
      const tailBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        resolveCaptureGeometry: async () => ({
          logicalRect: { x: 0, y: 0, width: 640, height: 360 },
          physicalRect: { x: 0, y: 0, width: 640, height: 360 },
        }),
        spawnProcess: (() => {
          const mock = createMockChild();
          tailChildren.push(mock);
          queueMicrotask(() => {
            mock.emitSpawn();
            mock.emitProgress("frame=60\nout_time_us=2033000\nprogress=continue\n");
          });
          return mock.child;
        }) as unknown as typeof spawn,
      });
      const tailSession = await tailBackend.startRecording({
        sessionId: "tail-progress",
        outputPath: join(tailDir, "raw.mp4"),
        posterPath: join(tailDir, "poster.jpg"),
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
      const tailPauseP = tailSession.sendCommand({ type: "pause" });
      await new Promise((r) => setTimeout(r, 15));
      // FFmpeg flushes final 500ms after receiving `q\n` and emits progress=end at 2533ms
      tailChildren[0]!.emitProgress("frame=76\nout_time_us=2533000\nprogress=end\n");
      tailChildren[0]!.emitClose(0);
      await tailPauseP;
      const tailMeta = JSON.parse(
        await readFile(
          join(tailDir, WINDOWS_RECORDING_PARTS_DIR, WINDOWS_RECORDING_PARTS_META_FILE),
          "utf8",
        ),
      ) as { expectedDurationMs: number };
      assert.ok(
        tailMeta.expectedDurationMs >= 2_533,
        `Pause must preserve trailing progress=end duration (got ${tailMeta.expectedDurationMs})`,
      );
      await tailSession.sendCommand({ type: "abort" });

      // 10) Round-7 P1-4: Missing source/output videoPackets in finalizeOutputs AND damaged segment salvage
      // dropping packets (180 -> 179) MUST be rejected!
      const noPktDir = join(workDir, "no-pkt-finalize");
      const noPktParts = join(noPktDir, WINDOWS_RECORDING_PARTS_DIR);
      const noPktChildren: Array<ReturnType<typeof createMockChild>> = [];
      const noPktBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        resolveCaptureGeometry: async () => ({
          logicalRect: { x: 0, y: 0, width: 640, height: 360 },
          physicalRect: { x: 0, y: 0, width: 640, height: 360 },
        }),
        spawnProcess: (() => {
          const mock = createMockChild();
          noPktChildren.push(mock);
          queueMicrotask(() => {
            mock.emitSpawn();
            mock.emitProgress("frame=30\nout_time_us=1000000\nprogress=continue\n");
          });
          return mock.child;
        }) as unknown as typeof spawn,
        execCommand: async (binary, args) => {
          if (binary === "/fake/ffprobe.exe") {
            return {
              stdout: JSON.stringify({
                format: { duration: "1.0", size: "1024" },
                streams: [
                  {
                    codec_type: "video",
                    codec_name: "h264",
                    width: 640,
                    height: 360,
                    avg_frame_rate: "30/1",
                    // nb_read_packets intentionally omitted on BOTH source & output
                  },
                ],
              }),
              stderr: "",
              exitCode: 0,
            };
          }
          const outArg = args.at(-1);
          if (outArg && outArg.endsWith(".mp4")) {
            await writeFile(outArg, Buffer.alloc(512, 0x22));
          }
          return { stdout: "", stderr: "", exitCode: 0 };
        },
      });
      const noPktSession = await noPktBackend.startRecording({
        sessionId: "no-pkt",
        outputPath: join(noPktDir, "raw.mp4"),
        posterPath: join(noPktDir, "poster.jpg"),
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
      await writeFile(join(noPktParts, "part-000.mp4"), Buffer.alloc(1024, 0x11));
      const noPktEvents: RecordHelperEvent[] = [];
      noPktSession.onEvent((ev) => noPktEvents.push(ev));
      const noPktStopP = noPktSession.sendCommand({ type: "stop" });
      await new Promise((r) => setTimeout(r, 15));
      noPktChildren[0]!.emitClose(0);
      await noPktStopP;
      assert.ok(noPktEvents.some((e) => e.type === "error" && e.code === "finalize_truncated"));
      assert.equal(existsSync(join(noPktParts, "part-000.mp4")), true);

      // Damaged segment probed as 180 packets (decode fails), salvage produces 179 packets -> MUST reject
      const dmgDropDir = join(workDir, "dmg-drop-180-179");
      const dmgDropParts = join(dmgDropDir, WINDOWS_RECORDING_PARTS_DIR);
      await mkdir(dmgDropParts, { recursive: true });
      await writeFile(join(dmgDropParts, "part-000.mp4"), Buffer.alloc(1024, 0x33));
      const dmgDropBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        execCommand: async (binary, args) => {
          if (binary === "/fake/ffprobe.exe") {
            const target = args.at(-1) ?? "";
            const isSource = target.endsWith("part-000.mp4");
            return {
              stdout: JSON.stringify({
                format: { duration: "6.0", size: "1024" },
                streams: [
                  {
                    codec_type: "video",
                    codec_name: "h264",
                    width: 640,
                    height: 360,
                    avg_frame_rate: "30/1",
                    nb_read_packets: isSource ? "180" : "179",
                  },
                ],
              }),
              stderr: "",
              exitCode: 0,
            };
          }
          if (args.includes("-f") && args.includes("null")) {
            const inIdx = args.indexOf("-i");
            const inPath = inIdx >= 0 ? (args[inIdx + 1] ?? "") : "";
            return {
              stdout: "",
              stderr: inPath.endsWith("part-000.mp4") ? "corrupt" : "",
              exitCode: inPath.endsWith("part-000.mp4") ? 1 : 0,
            };
          }
          const outArg = args.at(-1);
          if (outArg && outArg.endsWith(".mp4")) {
            await writeFile(outArg, Buffer.alloc(512, 0x44));
          }
          return { stdout: "", stderr: "", exitCode: 0 };
        },
      });
      const dmgDropRes = await dmgDropBackend.recoverRecording(
        join(dmgDropDir, "raw.mp4"),
        join(dmgDropDir, "out.mp4"),
        join(dmgDropDir, "poster.jpg"),
      );
      assert.equal(dmgDropRes.recovered, false);

      // 11) Round-7 P1-5: Unreadable parts-abnormal.json (non-ENOENT) MUST fail closed as partial: true
      // Use a directory at parts-abnormal.json (EISDIR on readFile) instead of chmod(0o000) for Windows NTFS portability.
      const unreadAbnDir = join(workDir, "unreadable-abnormal");
      const unreadAbnParts = join(unreadAbnDir, WINDOWS_RECORDING_PARTS_DIR);
      await mkdir(unreadAbnParts, { recursive: true });
      await writeFile(join(unreadAbnParts, "part-000.mp4"), Buffer.alloc(1024, 0x55));
      const abnFilePath = join(unreadAbnParts, WINDOWS_RECORDING_PARTS_ABNORMAL_FILE);
      await mkdir(abnFilePath, { recursive: true });
      try {
        const unreadBackend = new WindowsFfmpegRecordingBackend({
          platform: "win32",
          ffmpegPath: "/fake/ffmpeg.exe",
          ffprobePath: "/fake/ffprobe.exe",
          searchOptions: { isExecutable: () => true },
          execCommand: async (binary, args) => {
            if (binary === "/fake/ffprobe.exe") {
              return {
                stdout: JSON.stringify({
                  format: { duration: "2.0", size: "1024" },
                  streams: [
                    {
                      codec_type: "video",
                      codec_name: "h264",
                      width: 640,
                      height: 360,
                      avg_frame_rate: "30/1",
                      nb_read_packets: "60",
                    },
                  ],
                }),
                stderr: "",
                exitCode: 0,
              };
            }
            const outArg = args.at(-1);
            if (outArg && (outArg.endsWith(".mp4") || outArg.endsWith(".jpg"))) {
              await writeFile(outArg, Buffer.alloc(512, 0x66));
            }
            return { stdout: "", stderr: "", exitCode: 0 };
          },
        });
        const unreadRes = await unreadBackend.recoverRecording(
          join(unreadAbnDir, "raw.mp4"),
          join(unreadAbnDir, "out.mp4"),
          join(unreadAbnDir, "poster.jpg"),
        );
        assert.equal(unreadRes.ok, true);
        assert.equal(unreadRes.partial, true);
      } finally {
        await rm(abnFilePath, { recursive: true, force: true }).catch(() => undefined);
      }

      // 12) Round-7 P1-6: If child.kill() returns false during resume abort, pause MUST reject AND
      // subsequent handle.kill() MUST retry SIGKILL on the still-alive child!
      const stubbornChildren: Array<ReturnType<typeof createMockChild>> = [];
      let stubbornKillAttempts = 0;
      const stubbornBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        startupTimeoutMs: 5_000,
        searchOptions: { isExecutable: () => true },
        resolveCaptureGeometry: async () => ({
          logicalRect: { x: 0, y: 0, width: 640, height: 360 },
          physicalRect: { x: 0, y: 0, width: 640, height: 360 },
        }),
        spawnProcess: (() => {
          const mock = createMockChild();
          const idx = stubbornChildren.length;
          stubbornChildren.push(mock);
          if (idx === 1) {
            (mock.child as unknown as { kill: () => boolean }).kill = () => {
              stubbornKillAttempts += 1;
              return false;
            };
          }
          queueMicrotask(() => {
            mock.emitSpawn();
            if (idx === 0) {
              mock.emitProgress("frame=5\nout_time_us=100000\nprogress=continue\n");
            }
          });
          return mock.child;
        }) as unknown as typeof spawn,
      });
      const stubbornSession = await stubbornBackend.startRecording({
        sessionId: "stubborn-kill",
        outputPath: join(workDir, "stubborn", "raw.mp4"),
        posterPath: join(workDir, "stubborn", "poster.jpg"),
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
      const sp0 = stubbornSession.sendCommand({ type: "pause" });
      await new Promise((r) => setTimeout(r, 15));
      stubbornChildren[0]!.emitClose(0);
      await sp0;
      const stubbornResumeP = stubbornSession.sendCommand({ type: "resume" });
      await new Promise((r) => setTimeout(r, 15));
      const stubbornPauseP = stubbornSession.sendCommand({ type: "pause" });
      await assert.rejects(stubbornResumeP, /已取消/);
      await assert.rejects(stubbornPauseP, /无法中止旧坐标录屏子进程/);
      const attemptsBeforeHandleKill = stubbornKillAttempts;
      assert.ok(attemptsBeforeHandleKill >= 2);
      stubbornSession.kill();
      assert.ok(
        stubbornKillAttempts > attemptsBeforeHandleKill,
        "handle.kill() must retry killing previously unterminated resume child",
      );
      const stubbornExit = await stubbornSession.waitForExit();
      assert.equal(
        stubbornExit.code,
        1,
        "handle.kill() with persistent kill failure must resolve with error code 1, not SIGKILL",
      );
      assert.equal(stubbornExit.signal, null);

      // Round-8 P1-5: Persistent kill(false) during resume startup MUST cause stop AND abort to fail
      // (never emit stopped / exitCode 0 while stale capture child is still alive)
      for (const cmd of ["stop", "abort"] as const) {
        const p5Children: Array<ReturnType<typeof createMockChild>> = [];
        const p5Backend = new WindowsFfmpegRecordingBackend({
          platform: "win32",
          ffmpegPath: "/fake/ffmpeg.exe",
          ffprobePath: "/fake/ffprobe.exe",
          startupTimeoutMs: 5_000,
          searchOptions: { isExecutable: () => true },
          resolveCaptureGeometry: async () => ({
            logicalRect: { x: 0, y: 0, width: 640, height: 360 },
            physicalRect: { x: 0, y: 0, width: 640, height: 360 },
          }),
          spawnProcess: (() => {
            const mock = createMockChild();
            const idx = p5Children.length;
            p5Children.push(mock);
            if (idx === 1) {
              (mock.child as unknown as { kill: () => boolean }).kill = () => false;
            }
            queueMicrotask(() => {
              mock.emitSpawn();
              if (idx === 0) {
                mock.emitProgress("frame=5\nout_time_us=100000\nprogress=continue\n");
              }
            });
            return mock.child;
          }) as unknown as typeof spawn,
        });
        const p5Session = await p5Backend.startRecording({
          sessionId: `stubborn-${cmd}`,
          outputPath: join(workDir, `stubborn-${cmd}`, "raw.mp4"),
          posterPath: join(workDir, `stubborn-${cmd}`, "poster.jpg"),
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
        const p5Events: RecordHelperEvent[] = [];
        p5Session.onEvent((ev) => p5Events.push(ev));
        const p5PauseP = p5Session.sendCommand({ type: "pause" });
        await new Promise((r) => setTimeout(r, 15));
        p5Children[0]!.emitClose(0);
        await p5PauseP;
        const p5ResumeP = p5Session.sendCommand({ type: "resume" });
        await new Promise((r) => setTimeout(r, 15));
        const p5EndP = p5Session.sendCommand({ type: cmd });
        await assert.rejects(p5ResumeP, /已取消/);
        await assert.rejects(p5EndP, /无法终止旧坐标录屏子进程/);
        assert.equal(
          p5Events.some((e) => e.type === "stopped"),
          false,
          `${cmd} must NOT emit stopped when stale child survived kill()`,
        );
        const p5Exit = await p5Session.waitForExit();
        assert.equal(p5Exit.code, 1);
      }

      // 13) Round-8 P1-4: Damaged segment with N/A duration + 180 packets salvaged to 179 packets,
      // OR damaged segment with missing source packets, MUST be rejected!
      for (const variant of ["na-duration-180", "missing-src-packets"] as const) {
        const dDir = join(workDir, `r8-dmg-${variant}`);
        const dParts = join(dDir, WINDOWS_RECORDING_PARTS_DIR);
        await mkdir(dParts, { recursive: true });
        await writeFile(join(dParts, "part-000.mp4"), Buffer.alloc(1024, 0x33));
        const dBackend = new WindowsFfmpegRecordingBackend({
          platform: "win32",
          ffmpegPath: "/fake/ffmpeg.exe",
          ffprobePath: "/fake/ffprobe.exe",
          searchOptions: { isExecutable: () => true },
          execCommand: async (binary, args) => {
            if (binary === "/fake/ffprobe.exe") {
              const target = args.at(-1) ?? "";
              const isSource = target.endsWith("part-000.mp4");
              return {
                stdout: JSON.stringify({
                  format: {
                    duration: isSource && variant === "na-duration-180" ? "N/A" : "6.0",
                    size: "1024",
                  },
                  streams: [
                    {
                      codec_type: "video",
                      codec_name: "h264",
                      width: 640,
                      height: 360,
                      avg_frame_rate: "30/1",
                      ...(isSource && variant === "missing-src-packets"
                        ? {}
                        : { nb_read_packets: isSource ? "180" : "179" }),
                    },
                  ],
                }),
                stderr: "",
                exitCode: 0,
              };
            }
            if (args.includes("-f") && args.includes("null")) {
              const inIdx = args.indexOf("-i");
              const inPath = inIdx >= 0 ? (args[inIdx + 1] ?? "") : "";
              return {
                stdout: "",
                stderr: inPath.endsWith("part-000.mp4") ? "corrupt" : "",
                exitCode: inPath.endsWith("part-000.mp4") ? 1 : 0,
              };
            }
            const outArg = args.at(-1);
            if (outArg && outArg.endsWith(".mp4")) {
              await writeFile(outArg, Buffer.alloc(512, 0x44));
            }
            return { stdout: "", stderr: "", exitCode: 0 };
          },
        });
        const dRes = await dBackend.recoverRecording(
          join(dDir, "raw.mp4"),
          join(dDir, "out.mp4"),
          join(dDir, "poster.jpg"),
        );
        assert.equal(dRes.recovered, false, `Damaged salvage ${variant} must NOT pass`);
      }

      // 14) Round-8 P1-6 & Round-9 P1-8: Corrupt or schema-invalid parts-meta.json MUST fail closed as partial: true
      for (const [label, rawJson, expectedPartial] of [
        ["truncated", "{", true],
        ["empty-obj", "{}", true],
        [
          "string-duration",
          JSON.stringify({ expectedSegmentCount: 1, expectedDurationMs: "12000" }),
          true,
        ],
        ["missing-duration", JSON.stringify({ expectedSegmentCount: 1 }), true],
        ["zero-duration", JSON.stringify({ expectedSegmentCount: 1, expectedDurationMs: 0 }), true],
        [
          "bad-abnormal-type",
          JSON.stringify({
            expectedSegmentCount: 1,
            expectedDurationMs: 2000,
            abnormalStop: "yes",
          }),
          true,
        ],
        [
          "valid-meta",
          JSON.stringify({ expectedSegmentCount: 1, expectedDurationMs: 2000 }),
          false,
        ],
      ] as const) {
        const cDir = join(workDir, `corrupt-meta-${label}`);
        const cParts = join(cDir, WINDOWS_RECORDING_PARTS_DIR);
        await mkdir(cParts, { recursive: true });
        await writeFile(join(cParts, "part-000.mp4"), Buffer.alloc(1024, 0x77));
        await writeFile(join(cParts, WINDOWS_RECORDING_PARTS_META_FILE), rawJson, "utf8");
        const cBackend = new WindowsFfmpegRecordingBackend({
          platform: "win32",
          ffmpegPath: "/fake/ffmpeg.exe",
          ffprobePath: "/fake/ffprobe.exe",
          searchOptions: { isExecutable: () => true },
          execCommand: async (binary, args) => {
            if (binary === "/fake/ffprobe.exe") {
              return {
                stdout: JSON.stringify({
                  format: { duration: "2.0", size: "1024" },
                  streams: [
                    {
                      codec_type: "video",
                      codec_name: "h264",
                      width: 640,
                      height: 360,
                      avg_frame_rate: "30/1",
                      nb_read_packets: "60",
                    },
                  ],
                }),
                stderr: "",
                exitCode: 0,
              };
            }
            const outArg = args.at(-1);
            if (outArg && (outArg.endsWith(".mp4") || outArg.endsWith(".jpg"))) {
              await writeFile(outArg, Buffer.alloc(512, 0x88));
            }
            return { stdout: "", stderr: "", exitCode: 0 };
          },
        });
        const cRes = await cBackend.recoverRecording(
          join(cDir, "raw.mp4"),
          join(cDir, "out.mp4"),
          join(cDir, "poster.jpg"),
        );
        assert.equal(cRes.ok, true);
        assert.equal(
          cRes.partial,
          expectedPartial,
          `parts-meta.json (${label}) partial expectation mismatch`,
        );
      }

      // 15) Round-9 P1-2: Synchronous error replay inside onEvent() calling handle.kill() MUST NOT recurse
      const syncErrDir = join(workDir, "sync-startup-err");
      await mkdir(syncErrDir, { recursive: true });
      let syncErrMock!: MockChildHandle;
      const syncErrBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        spawnProcess: (() => {
          const mock = createMockChild();
          syncErrMock = mock;
          queueMicrotask(() => {
            mock.emitSpawn();
            mock.emitProgress("frame=1\nout_time_us=33000\nprogress=continue\n");
          });
          return mock.child;
        }) as unknown as typeof spawn,
      });
      const syncErrHandle = await syncErrBackend.startRecording({
        sessionId: "r9-sync-err",
        outputPath: join(syncErrDir, "raw.mp4"),
        posterPath: join(syncErrDir, "poster.jpg"),
        telemetryPath: join(syncErrDir, "telemetry.jsonl"),
        target: {
          kind: "region",
          displayId: 1,
          localRect: { x: 0, y: 0, width: 320, height: 240 },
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
      // Immediate post-confirmation crash before onEvent attaches -> error enters bufferedEvents after started
      syncErrMock.emitClose(1);
      const syncErrEvents: RecordHelperEvent[] = [];
      syncErrHandle.onEvent((ev) => {
        syncErrEvents.push(ev);
        if (ev.type === "error") {
          // Simulates RecordingManager calling kill() synchronously before unsubscribe is assigned
          syncErrHandle.kill();
          syncErrHandle.kill();
        }
      });
      assert.equal(
        syncErrEvents.filter((e) => e.type === "error").length,
        1,
        "kill() inside synchronous startup error replay MUST NOT recurse or emit duplicate errors",
      );

      // 16) Round-9 P1-3: Normal capture timeout with persistent kill()===false MUST fail pause/abort/stop cleanly
      for (const action of ["pause", "abort", "stop"] as const) {
        const capDir = join(workDir, `unkillable-${action}`);
        await mkdir(capDir, { recursive: true });
        const capBackend = new WindowsFfmpegRecordingBackend({
          platform: "win32",
          ffmpegPath: "/fake/ffmpeg.exe",
          ffprobePath: "/fake/ffprobe.exe",
          searchOptions: { isExecutable: () => true },
          gracefulStopTimeoutMs: 40,
          spawnProcess: (() => {
            const mock = createMockChild();
            // Ignore q\n on stdin AND fail every kill() without emitting close
            mock.child.kill = () => false;
            queueMicrotask(() => {
              mock.emitSpawn();
              mock.emitProgress("frame=3\nout_time_us=100000\nprogress=continue\n");
            });
            return mock.child;
          }) as unknown as typeof spawn,
        });
        const capHandle = await capBackend.startRecording({
          sessionId: `r9-unkillable-${action}`,
          outputPath: join(capDir, "raw.mp4"),
          posterPath: join(capDir, "poster.jpg"),
          telemetryPath: join(capDir, "telemetry.jsonl"),
          target: {
            kind: "region",
            displayId: 1,
            localRect: { x: 0, y: 0, width: 320, height: 240 },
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
        const capEvents: RecordHelperEvent[] = [];
        capHandle.onEvent((ev) => capEvents.push(ev));

        await assert.rejects(
          capHandle.sendCommand({ type: action }),
          /无法终止/,
          `Unkillable active child must reject ${action}`,
        );
        assert.equal(
          capEvents.some((e) => e.type === "paused"),
          false,
          `${action} must NOT emit paused on unkillable child`,
        );
        assert.equal(
          capEvents.some((e) => e.type === "stopped"),
          false,
          `${action} must NOT emit stopped on unkillable child`,
        );
        assert.equal(
          existsSync(join(capDir, WINDOWS_RECORDING_PARTS_DIR)),
          true,
          `${action} must preserve win-parts/ when child cannot be terminated`,
        );
        if (action === "abort" || action === "stop") {
          assert.ok(
            capEvents.some((e) => e.type === "error" && e.code === "segment_kill_failed"),
            `${action} must emit segment_kill_failed (not SIGKILL)`,
          );
          const capExit = await capHandle.waitForExit();
          assert.equal(capExit.code, 1);
          assert.equal(capExit.signal, null);
        } else {
          capHandle.kill();
        }
      }

      // 17) Round-9 P2-2: handle.kill() whose 3rd attempt (retryUnterminatedChildren) succeeds MUST report SIGKILL
      const retryDir = join(workDir, "kill-retry-ok");
      await mkdir(retryDir, { recursive: true });
      let retryKillAttempts = 0;
      const retryBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        spawnProcess: (() => {
          const mock = createMockChild();
          const origKill = mock.child.kill.bind(mock.child);
          mock.child.kill = ((signal?: NodeJS.Signals | number) => {
            retryKillAttempts += 1;
            if (retryKillAttempts <= 2) {
              return false;
            }
            return origKill(signal);
          }) as ChildProcess["kill"];
          queueMicrotask(() => {
            mock.emitSpawn();
            mock.emitProgress("frame=2\nout_time_us=66000\nprogress=continue\n");
          });
          return mock.child;
        }) as unknown as typeof spawn,
      });
      const retryHandle = await retryBackend.startRecording({
        sessionId: "r9-kill-retry",
        outputPath: join(retryDir, "raw.mp4"),
        posterPath: join(retryDir, "poster.jpg"),
        telemetryPath: join(retryDir, "telemetry.jsonl"),
        target: {
          kind: "region",
          displayId: 1,
          localRect: { x: 0, y: 0, width: 320, height: 240 },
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
      const retryEvents: RecordHelperEvent[] = [];
      retryHandle.onEvent((ev) => retryEvents.push(ev));
      retryHandle.kill();
      const retryExit = await retryHandle.waitForExit();
      assert.equal(retryKillAttempts, 3);
      assert.equal(retryExit.code, null);
      assert.equal(retryExit.signal, "SIGKILL");
      assert.ok(retryEvents.some((e) => e.type === "error" && e.code === "killed"));
      assert.equal(
        retryEvents.some((e) => e.type === "error" && e.code === "kill_failed"),
        false,
      );

      // 18) Round-9 P1-3b: Resume startup timeout with kill()===false tracks unterminated child so
      // subsequent resume/pause/stop/abort refuses to proceed while the timed-out child is alive
      const resumeTimeoutDir = join(workDir, "resume-timeout-unkillable");
      await mkdir(resumeTimeoutDir, { recursive: true });
      let rtSpawnCount = 0;
      const rtBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        startupTimeoutMs: 50,
        spawnProcess: (() => {
          rtSpawnCount += 1;
          const mock = createMockChild();
          if (rtSpawnCount === 1) {
            queueMicrotask(() => {
              mock.emitSpawn();
              mock.emitProgress("frame=2\nout_time_us=66000\nprogress=continue\n");
            });
            mock.child.stdin?.on("data", (chunk: Buffer) => {
              if (chunk.toString("utf8").includes("q")) {
                queueMicrotask(() => mock.emitClose(0));
              }
            });
          } else {
            // 2nd segment hangs on startup without progress AND resists SIGKILL
            mock.child.kill = () => false;
            queueMicrotask(() => {
              mock.emitSpawn();
            });
          }
          return mock.child;
        }) as unknown as typeof spawn,
      });
      const rtHandle = await rtBackend.startRecording({
        sessionId: "r9-resume-timeout",
        outputPath: join(resumeTimeoutDir, "raw.mp4"),
        posterPath: join(resumeTimeoutDir, "poster.jpg"),
        telemetryPath: join(resumeTimeoutDir, "telemetry.jsonl"),
        target: {
          kind: "region",
          displayId: 1,
          localRect: { x: 0, y: 0, width: 320, height: 240 },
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
      await rtHandle.sendCommand({ type: "pause" });
      await assert.rejects(rtHandle.sendCommand({ type: "resume" }), /超时|强制终止/);
      await assert.rejects(rtHandle.sendCommand({ type: "resume" }), /无法终止/);
      assert.equal(
        rtSpawnCount,
        2,
        "Second resume MUST NOT spawn another process while child 2 is alive",
      );
      await assert.rejects(rtHandle.sendCommand({ type: "abort" }), /无法终止/);
      const rtExit = await rtHandle.waitForExit();
      assert.equal(rtExit.code, 1);
      assert.equal(existsSync(join(resumeTimeoutDir, WINDOWS_RECORDING_PARTS_DIR)), true);

      // 19) Round-10 P1-3: kill() returning true WITHOUT exit/close (exitCode===null && signalCode===null)
      // MUST NOT be treated as exited; abort/kill must fail closed, preserve win-parts/, and block
      // startRecording() until the lingering process actually emits close/exit.
      const zombieDir = join(workDir, "zombie-kill-true");
      await mkdir(zombieDir, { recursive: true });
      let zombieMock!: ReturnType<typeof createMockChild>;
      let zombieSpawnCount = 0;
      const zombieBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        gracefulStopTimeoutMs: 40,
        spawnProcess: (() => {
          zombieSpawnCount += 1;
          const mock = createMockChild();
          if (zombieSpawnCount === 1) {
            zombieMock = mock;
            // Ignore 'q' AND make kill() return true WITHOUT emitting exit/close
            mock.child.kill = () => true;
          }
          queueMicrotask(() => {
            mock.emitSpawn();
            mock.emitProgress("frame=2\nout_time_us=66000\nprogress=continue\n");
          });
          return mock.child;
        }) as unknown as typeof spawn,
      });
      const zombieHandle = await zombieBackend.startRecording({
        sessionId: "r10-zombie-1",
        outputPath: join(zombieDir, "raw.mp4"),
        posterPath: join(zombieDir, "poster.jpg"),
        telemetryPath: join(zombieDir, "telemetry.jsonl"),
        target: {
          kind: "region",
          displayId: 1,
          localRect: { x: 0, y: 0, width: 320, height: 240 },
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
      const zombieEvents: RecordHelperEvent[] = [];
      zombieHandle.onEvent((ev) => zombieEvents.push(ev));
      await assert.rejects(zombieHandle.sendCommand({ type: "abort" }), /无法终止/);
      assert.equal(
        existsSync(join(zombieDir, WINDOWS_RECORDING_PARTS_DIR)),
        true,
        "abort MUST preserve win-parts/ when kill() returned true without child exit/close",
      );
      assert.equal(await zombieBackend.reapLingeringProcesses(30), false);
      // Starting a new recording while zombie child is still alive MUST be rejected
      const zombieDir2 = join(workDir, "zombie-kill-true-2");
      await mkdir(zombieDir2, { recursive: true });
      await assert.rejects(
        zombieBackend.startRecording({
          sessionId: "r10-zombie-2",
          outputPath: join(zombieDir2, "raw.mp4"),
          posterPath: join(zombieDir2, "poster.jpg"),
          telemetryPath: join(zombieDir2, "telemetry.jsonl"),
          target: {
            kind: "region",
            displayId: 1,
            localRect: { x: 0, y: 0, width: 320, height: 240 },
            scaleFactor: 1,
          },
          excludeWindowIds: [],
          fps: 30,
          captureSystemAudio: false,
          captureMicrophone: false,
          microphoneDeviceId: null,
          maxWidth: 1920,
          maxHeight: 1080,
        }),
        /尚未退出/,
      );
      assert.equal(zombieSpawnCount, 1);

      // Once zombie actually closes, reapLingeringProcesses() returns true and new recording succeeds
      zombieMock.emitClose(null);
      assert.equal(await zombieBackend.reapLingeringProcesses(30), true);
      const unblockedHandle = await zombieBackend.startRecording({
        sessionId: "r10-zombie-unblocked",
        outputPath: join(zombieDir2, "raw.mp4"),
        posterPath: join(zombieDir2, "poster.jpg"),
        telemetryPath: join(zombieDir2, "telemetry.jsonl"),
        target: {
          kind: "region",
          displayId: 1,
          localRect: { x: 0, y: 0, width: 320, height: 240 },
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
      unblockedHandle.kill();
      await unblockedHandle.waitForExit();

      // Also verify handle.kill() alone with kill()===true but no exit/close reports kill_failed (code 1)
      const zombieKillDir = join(workDir, "zombie-handle-kill");
      await mkdir(zombieKillDir, { recursive: true });
      let zombieKillMock!: ReturnType<typeof createMockChild>;
      const zombieKillBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        gracefulStopTimeoutMs: 40,
        spawnProcess: (() => {
          const mock = createMockChild();
          zombieKillMock = mock;
          mock.child.kill = () => true;
          queueMicrotask(() => {
            mock.emitSpawn();
            mock.emitProgress("frame=2\nout_time_us=66000\nprogress=continue\n");
          });
          return mock.child;
        }) as unknown as typeof spawn,
      });
      const zkHandle = await zombieKillBackend.startRecording({
        sessionId: "r10-zk",
        outputPath: join(zombieKillDir, "raw.mp4"),
        posterPath: join(zombieKillDir, "poster.jpg"),
        telemetryPath: join(zombieKillDir, "telemetry.jsonl"),
        target: {
          kind: "region",
          displayId: 1,
          localRect: { x: 0, y: 0, width: 320, height: 240 },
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
      const zkEvents: RecordHelperEvent[] = [];
      zkHandle.onEvent((ev) => zkEvents.push(ev));
      zkHandle.kill();
      const zkExit = await zkHandle.waitForExit();
      assert.equal(zkExit.code, 1);
      assert.equal(zkExit.signal, null);
      assert.ok(zkEvents.some((e) => e.type === "error" && e.code === "kill_failed"));
      assert.equal(
        zkEvents.some((e) => e.type === "error" && e.code === "killed"),
        false,
      );
      zombieKillMock.emitClose(null);
      assert.equal(await zombieKillBackend.reapLingeringProcesses(30), true);

      // 20) Round-10 P2-3: resume() where segment 2 emits first frame immediately followed by
      // synchronous close(1) MUST reject resume() and NEVER emit resumed.
      const syncCloseResumeDir = join(workDir, "resume-sync-close");
      await mkdir(syncCloseResumeDir, { recursive: true });
      let scrSpawnCount = 0;
      const scrBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        spawnProcess: (() => {
          scrSpawnCount += 1;
          const mock = createMockChild();
          if (scrSpawnCount === 1) {
            queueMicrotask(() => {
              mock.emitSpawn();
              mock.emitProgress("frame=2\nout_time_us=66000\nprogress=continue\n");
            });
            mock.child.stdin?.on("data", (chunk: Buffer) => {
              if (chunk.toString("utf8").includes("q")) {
                queueMicrotask(() => mock.emitClose(0));
              }
            });
          } else {
            queueMicrotask(() => {
              mock.emitSpawn();
              // Emit first frame AND synchronously close with exit code 1 in the same tick
              mock.emitProgress("frame=1\nout_time_us=33000\nprogress=continue\n");
              mock.emitClose(1);
            });
          }
          return mock.child;
        }) as unknown as typeof spawn,
      });
      const scrHandle = await scrBackend.startRecording({
        sessionId: "r10-resume-sync-close",
        outputPath: join(syncCloseResumeDir, "raw.mp4"),
        posterPath: join(syncCloseResumeDir, "poster.jpg"),
        telemetryPath: join(syncCloseResumeDir, "telemetry.jsonl"),
        target: {
          kind: "region",
          displayId: 1,
          localRect: { x: 0, y: 0, width: 320, height: 240 },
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
      const scrEvents: RecordHelperEvent[] = [];
      scrHandle.onEvent((ev) => scrEvents.push(ev));
      await scrHandle.sendCommand({ type: "pause" });
      await assert.rejects(scrHandle.sendCommand({ type: "resume" }), /意外退出|失败/);
      assert.equal(
        scrEvents.some((e) => e.type === "resumed"),
        false,
        "resume() with synchronous close(1) during first-frame confirmation MUST NOT emit resumed",
      );
      await scrHandle.sendCommand({ type: "abort" });
      await scrHandle.waitForExit();

      // 21) Round-11 P1-7: `exit` arriving BEFORE trailing stdout `out_time_us`/`progress=end` + `close`
      // MUST wait for stdout drain before clearing activeChildEntry so truncated segments are caught
      // as `segment_incomplete` and win-parts/ is preserved.
      const exitBeforeDrainDir = join(workDir, "exit-before-stdout-drain");
      await mkdir(exitBeforeDrainDir, { recursive: true });
      const exitBeforeDrainBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        gracefulStopTimeoutMs: 500,
        searchOptions: { isExecutable: () => true },
        spawnProcess: (() => {
          const mock = createMockChild();
          const rawChild = mock.child as ChildProcess & {
            exitCode: number | null;
            signalCode: NodeJS.Signals | null;
          };
          queueMicrotask(() => {
            mock.emitSpawn();
            mock.emitProgress("frame=60\nout_time_us=2000000\nprogress=continue\n");
          });
          mock.child.stdin?.on("data", (chunk: Buffer) => {
            if (chunk.toString("utf8").includes("q")) {
              // Emit `exit` FIRST while trailing stdout chunk is still buffered in pipe
              setTimeout(() => {
                rawChild.exitCode = 0;
                rawChild.emit("exit", 0, null);
                setTimeout(() => {
                  mock.emitProgress("out_time_us=2533000\nprogress=end\n");
                  mock.emitClose(0);
                }, 15);
              }, 5);
            }
          });
          return mock.child;
        }) as unknown as typeof spawn,
        execCommand: async (binary, args) => {
          if (binary.includes("ffprobe")) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                format: { duration: "2.000", size: "65536" },
                streams: [
                  {
                    codec_type: "video",
                    codec_name: "h264",
                    width: 320,
                    height: 240,
                    avg_frame_rate: "30/1",
                    nb_frames: "60",
                    nb_read_packets: "60",
                  },
                ],
              }),
              stderr: "",
            };
          }
          // Create dummy segment file if needed (ffmpeg mux won't be reached when incomplete)
          const outArg = args.at(-1);
          if (outArg && !outArg.startsWith("-")) {
            await writeFile(outArg, Buffer.from("fake-mp4"));
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });
      const exitBeforeDrainOut = join(exitBeforeDrainDir, "raw.mp4");
      const exitBeforeDrainPartsDir = join(exitBeforeDrainDir, WINDOWS_RECORDING_PARTS_DIR);
      const exitDrainHandle = await exitBeforeDrainBackend.startRecording({
        sessionId: "r11-p1-7-exit-before-drain",
        outputPath: exitBeforeDrainOut,
        posterPath: join(exitBeforeDrainDir, "poster.jpg"),
        telemetryPath: join(exitBeforeDrainDir, "telemetry.jsonl"),
        target: {
          kind: "region",
          displayId: 1,
          localRect: { x: 0, y: 0, width: 320, height: 240 },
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
      // Ensure part-000.mp4 exists on disk for ffprobe
      await writeFile(join(exitBeforeDrainPartsDir, "part-000.mp4"), Buffer.from("part-0-bytes"));
      const exitDrainEvents: RecordHelperEvent[] = [];
      exitDrainHandle.onEvent((ev) => exitDrainEvents.push(ev));
      await exitDrainHandle.sendCommand({ type: "stop" });
      assert.ok(
        exitDrainEvents.some((e) => e.type === "error" && e.code === "segment_incomplete"),
        "Trailing out_time_us=2533000 after exit MUST be drained and trigger segment_incomplete",
      );
      assert.equal(
        exitDrainEvents.some((e) => e.type === "stopped"),
        false,
        "Truncated segment after exit->stdout->close MUST NOT emit stopped",
      );
      assert.equal(
        existsSync(exitBeforeDrainPartsDir),
        true,
        "win-parts/ MUST be preserved when trailing stdout detects truncation",
      );

      // 22) Round-11 P2-2: Synchronous exit error + listener synchronously calling handle.kill()
      // MUST preserve real exit { code: 1, signal: null } instead of overwriting with SIGKILL.
      const syncKillOrderDir = join(workDir, "sync-error-kill-order");
      await mkdir(syncKillOrderDir, { recursive: true });
      let skoSpawnCount = 0;
      let skoResumedMock: MockChildHandle | null = null;
      const skoBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        spawnProcess: (() => {
          skoSpawnCount += 1;
          const mock = createMockChild();
          if (skoSpawnCount === 1) {
            queueMicrotask(() => {
              mock.emitSpawn();
              mock.emitProgress("frame=2\nout_time_us=66000\nprogress=continue\n");
            });
            mock.child.stdin?.on("data", (chunk: Buffer) => {
              if (chunk.toString("utf8").includes("q")) {
                queueMicrotask(() => mock.emitClose(0));
              }
            });
          } else {
            skoResumedMock = mock;
            queueMicrotask(() => {
              mock.emitSpawn();
              mock.emitProgress("frame=1\nout_time_us=33000\nprogress=continue\n");
            });
          }
          return mock.child;
        }) as unknown as typeof spawn,
      });
      const skoHandle = await skoBackend.startRecording({
        sessionId: "r11-p2-2-exit-order",
        outputPath: join(syncKillOrderDir, "raw.mp4"),
        posterPath: join(syncKillOrderDir, "poster.jpg"),
        telemetryPath: join(syncKillOrderDir, "telemetry.jsonl"),
        target: {
          kind: "region",
          displayId: 1,
          localRect: { x: 0, y: 0, width: 320, height: 240 },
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
      // Mirror RecordingManager.handleHelperEvent calling handle.kill() synchronously on error
      skoHandle.onEvent((ev) => {
        if (ev.type === "error") {
          skoHandle.kill();
        }
      });
      await skoHandle.sendCommand({ type: "pause" });
      await skoHandle.sendCommand({ type: "resume" });
      assert.ok(skoResumedMock);
      (skoResumedMock as MockChildHandle).emitClose(1);
      const skoExit = await skoHandle.waitForExit();
      assert.deepEqual(
        skoExit,
        { code: 1, signal: null },
        "Real exit code 1 MUST be recorded before emitting error so synchronous handle.kill() cannot overwrite it with SIGKILL",
      );

      // 23) Round-12 P1-7: Unconfirmed stdout drain timeout after `exit` MUST fail closed
      // (preserve win-parts/ and never emit `stopped` with exit code 0)
      const drainTimeoutDir = join(workDir, "r12-p1-7-drain-timeout");
      await mkdir(drainTimeoutDir, { recursive: true });
      const drainTimeoutPartsDir = join(drainTimeoutDir, WINDOWS_RECORDING_PARTS_DIR);
      const drainTimeoutBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        gracefulStopTimeoutMs: 120,
        searchOptions: { isExecutable: () => true },
        spawnProcess: (() => {
          const mock = createMockChild();
          const rawChild = mock.child as ChildProcess & {
            exitCode: number | null;
            signalCode: NodeJS.Signals | null;
          };
          queueMicrotask(() => {
            mock.emitSpawn();
            mock.emitProgress("frame=60\nout_time_us=2000000\nprogress=continue\n");
          });
          mock.child.stdin?.on("data", (chunk: Buffer) => {
            if (chunk.toString("utf8").includes("q")) {
              // Emit `exit` while stdout stays open beyond drainWaitMs (250ms) and only arrives at 350ms
              setTimeout(() => {
                rawChild.exitCode = 0;
                rawChild.emit("exit", 0, null);
                setTimeout(() => {
                  mock.emitProgress("out_time_us=2533000\nprogress=end\n");
                  mock.emitClose(0);
                }, 350);
              }, 5);
            }
          });
          return mock.child;
        }) as unknown as typeof spawn,
        execCommand: async (binary) => {
          if (binary.includes("ffprobe")) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                format: { duration: "2.000", size: "65536" },
                streams: [
                  {
                    codec_type: "video",
                    codec_name: "h264",
                    width: 320,
                    height: 240,
                    avg_frame_rate: "30/1",
                    nb_frames: "60",
                    nb_read_packets: "60",
                  },
                ],
              }),
              stderr: "",
            };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });
      const drainTimeoutHandle = await drainTimeoutBackend.startRecording({
        sessionId: "r12-p1-7-drain-timeout",
        outputPath: join(drainTimeoutDir, "raw.mp4"),
        posterPath: join(drainTimeoutDir, "poster.jpg"),
        telemetryPath: join(drainTimeoutDir, "telemetry.jsonl"),
        target: {
          kind: "region",
          displayId: 1,
          localRect: { x: 0, y: 0, width: 320, height: 240 },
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
      await writeFile(join(drainTimeoutPartsDir, "part-000.mp4"), Buffer.from("truncated-seg"));
      const drainTimeoutEvents: RecordHelperEvent[] = [];
      drainTimeoutHandle.onEvent((ev) => drainTimeoutEvents.push(ev));
      await drainTimeoutHandle.sendCommand({ type: "stop" }).catch(() => undefined);
      const drainTimeoutExit = await drainTimeoutHandle.waitForExit();
      assert.equal(
        drainTimeoutEvents.some((e) => e.type === "stopped"),
        false,
        "Drain timeout before stdout end MUST NOT emit clean stopped",
      );
      assert.equal(
        drainTimeoutEvents.some((e) => e.type === "error" && e.code === "segment_incomplete"),
        true,
        "Drain timeout MUST emit segment_incomplete error",
      );
      assert.equal(drainTimeoutExit.code, 1, "Drain timeout MUST exit non-zero");
      assert.equal(
        existsSync(join(drainTimeoutPartsDir, "part-000.mp4")),
        true,
        "Drain timeout MUST preserve part-000.mp4 for recovery",
      );
      assert.equal(
        existsSync(join(drainTimeoutPartsDir, "parts-abnormal.json")),
        true,
        "Drain timeout MUST write parts-abnormal.json metadata",
      );

      // 24) Round-12 P2-3 (verified P2-6): Unwritable stdin triggering SIGINT fallback MUST fail
      // closed even when ffprobe/mux would otherwise succeed on the actual first segment part-000.mp4.
      const sigintDir = join(workDir, "r12-p2-3-stdin-sigint");
      await mkdir(sigintDir, { recursive: true });
      const sigintPartsDir = join(sigintDir, WINDOWS_RECORDING_PARTS_DIR);
      let sigintChildRef: ReturnType<typeof createMockChild> | null = null;
      const sigintBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        gracefulStopTimeoutMs: 200,
        searchOptions: { isExecutable: () => true },
        spawnProcess: (() => {
          const mock = createMockChild();
          sigintChildRef = mock;
          const rawChild = mock.child as ChildProcess & {
            kill: (signal?: NodeJS.Signals | number) => boolean;
          };
          rawChild.kill = (signal?: NodeJS.Signals | number) => {
            if (signal === "SIGINT") {
              // Simulate FFmpeg catching SIGINT and exiting code 0 after abrupt interrupt
              queueMicrotask(() => mock.emitClose(0));
              return true;
            }
            return true;
          };
          queueMicrotask(() => {
            mock.emitSpawn();
            mock.emitProgress("frame=30\nout_time_us=1000000\nprogress=continue\n");
          });
          return mock.child;
        }) as unknown as typeof spawn,
        execCommand: async (binary, args) => {
          if (binary.includes("ffprobe")) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                format: { duration: "2.000", size: "65536" },
                streams: [
                  {
                    codec_type: "video",
                    codec_name: "h264",
                    width: 320,
                    height: 240,
                    avg_frame_rate: "30/1",
                    nb_frames: "60",
                    nb_read_packets: "60",
                  },
                ],
              }),
              stderr: "",
            };
          }
          const outArg = args.at(-1);
          if (outArg && !outArg.startsWith("-")) {
            await writeFile(outArg, Buffer.from("muxed-video"));
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });
      const sigintHandle = await sigintBackend.startRecording({
        sessionId: "r12-p2-3-sigint",
        outputPath: join(sigintDir, "raw.mp4"),
        posterPath: join(sigintDir, "poster.jpg"),
        telemetryPath: join(sigintDir, "telemetry.jsonl"),
        target: {
          kind: "region",
          displayId: 1,
          localRect: { x: 0, y: 0, width: 320, height: 240 },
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
      await writeFile(join(sigintPartsDir, "part-000.mp4"), Buffer.from("seg-bytes"));
      // Close stdin so stopActiveSegment falls back to SIGINT
      sigintChildRef!.child.stdin?.end();
      const sigintEvents: RecordHelperEvent[] = [];
      sigintHandle.onEvent((ev) => sigintEvents.push(ev));
      await sigintHandle.sendCommand({ type: "stop" }).catch(() => undefined);
      const sigintExit = await sigintHandle.waitForExit();
      assert.equal(
        sigintEvents.some((e) => e.type === "stopped"),
        false,
        "SIGINT fallback when stdin is closed MUST NOT emit clean stopped",
      );
      assert.equal(sigintExit.code, 1);
      const sigintErrorEvent = sigintEvents.find((e) => e.type === "error");
      assert.equal(sigintErrorEvent?.type, "error");
      assert.equal(
        sigintErrorEvent.code,
        "segment_incomplete",
        "SIGINT fallback MUST fail specifically via segment_incomplete (not finalize_truncated)",
      );
      assert.ok(
        sigintErrorEvent.message.includes("中断信号"),
        `Expected SIGINT fallback stop detail, got: ${sigintErrorEvent.message}`,
      );
      assert.equal(
        existsSync(join(sigintPartsDir, "part-000.mp4")),
        true,
        "SIGINT fallback MUST preserve part-000.mp4 instead of deleting raw segments",
      );
      assert.equal(
        existsSync(join(sigintPartsDir, "parts-abnormal.json")),
        true,
        "SIGINT fallback MUST write parts-abnormal.json metadata",
      );

      // 25) Round-12 P2-4 (verified P2-6): Late `close` after startup timeout + kill failure MUST
      // NOT delete actual first segment part-000.mp4 written before the child exited.
      const r12LateCloseDir = join(workDir, "r12-p2-4-late-close");
      await mkdir(r12LateCloseDir, { recursive: true });
      const r12LateClosePartsDir = join(r12LateCloseDir, WINDOWS_RECORDING_PARTS_DIR);
      let r12LateCloseMock: ReturnType<typeof createMockChild> | null = null;
      const r12LateCloseBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        startupTimeoutMs: 40,
        gracefulStopTimeoutMs: 60,
        searchOptions: { isExecutable: () => true },
        spawnProcess: (() => {
          const mock = createMockChild();
          r12LateCloseMock = mock;
          const rawChild = mock.child as ChildProcess & {
            kill: (signal?: NodeJS.Signals | number) => boolean;
          };
          rawChild.kill = () => false; // Refuse kill on startup timeout
          queueMicrotask(() => {
            mock.emitSpawn();
          });
          return mock.child;
        }) as unknown as typeof spawn,
      });
      await assert.rejects(
        r12LateCloseBackend.startRecording({
          sessionId: "r12-p2-4-late-close",
          outputPath: join(r12LateCloseDir, "raw.mp4"),
          posterPath: join(r12LateCloseDir, "poster.jpg"),
          telemetryPath: join(r12LateCloseDir, "telemetry.jsonl"),
          target: {
            kind: "region",
            displayId: 1,
            localRect: { x: 0, y: 0, width: 320, height: 240 },
            scaleFactor: 1,
          },
          excludeWindowIds: [],
          fps: 30,
          captureSystemAudio: false,
          captureMicrophone: false,
          microphoneDeviceId: null,
          maxWidth: 1920,
          maxHeight: 1080,
        }),
        /启动超时/,
      );
      const latePartPath = join(r12LateClosePartsDir, "part-000.mp4");
      await writeFile(latePartPath, Buffer.from("playable-2s-segment-bytes"));
      r12LateCloseMock!.emitClose(0);
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(
        existsSync(latePartPath),
        true,
        "Late close after startup timeout + kill failure MUST preserve non-empty part-000.mp4",
      );

      // 26) Round-13 P1-10: Startup timeout where child IS cleanly killed after writing non-empty
      // part-000.mp4 MUST synchronously write parts-abnormal.json and tag error with preserveStaging=true.
      const r13TimeoutDir = join(workDir, "r13-p1-10-timeout-preserve");
      await mkdir(r13TimeoutDir, { recursive: true });
      const r13TimeoutPartsDir = join(r13TimeoutDir, WINDOWS_RECORDING_PARTS_DIR);
      const r13TimeoutPartPath = join(r13TimeoutPartsDir, "part-000.mp4");
      const r13TimeoutBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        startupTimeoutMs: 40,
        gracefulStopTimeoutMs: 60,
        searchOptions: { isExecutable: () => true },
        spawnProcess: (() => {
          const mock = createMockChild();
          const rawChild = mock.child as ChildProcess & {
            kill: (signal?: NodeJS.Signals | number) => boolean;
          };
          rawChild.kill = () => {
            queueMicrotask(() => mock.emitClose(1));
            return true;
          };
          queueMicrotask(async () => {
            mock.emitSpawn();
            await writeFile(r13TimeoutPartPath, Buffer.alloc(5000, 0x42));
          });
          return mock.child;
        }) as unknown as typeof spawn,
      });
      let r13TimeoutErr: unknown = null;
      try {
        await r13TimeoutBackend.startRecording({
          sessionId: "r13-p1-10-timeout-preserve",
          outputPath: join(r13TimeoutDir, "raw.mp4"),
          posterPath: join(r13TimeoutDir, "poster.jpg"),
          telemetryPath: join(r13TimeoutDir, "telemetry.jsonl"),
          target: {
            kind: "region",
            displayId: 1,
            localRect: { x: 0, y: 0, width: 320, height: 240 },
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
      } catch (err) {
        r13TimeoutErr = err;
      }
      assert.ok(r13TimeoutErr instanceof Error, "Startup timeout MUST reject");
      assert.equal(
        (r13TimeoutErr as { preserveStaging?: unknown }).preserveStaging,
        true,
        "Startup timeout with non-empty part-000.mp4 MUST signal preserveStaging=true",
      );
      assert.equal(
        existsSync(r13TimeoutPartPath),
        true,
        "Non-empty part-000.mp4 MUST remain on disk immediately after startup timeout rejection",
      );
      assert.equal(
        existsSync(join(r13TimeoutPartsDir, "parts-abnormal.json")),
        true,
        "parts-abnormal.json MUST be persisted synchronously before rejection",
      );

      // 27) Round-14 P1-9: Non-ENOENT statSync error (e.g. EBUSY/EACCES) during startup timeout
      // MUST preserve the segment file and report preserveStaging=true instead of deleting media.
      if (process.platform !== "win32") {
        const r14StatErrDir = join(workDir, "r14-p1-9-stat-err");
        await mkdir(r14StatErrDir, { recursive: true });
        const r14StatErrPartsDir = join(r14StatErrDir, WINDOWS_RECORDING_PARTS_DIR);
        const r14StatErrPartPath = join(r14StatErrPartsDir, "part-000.mp4");
        const r14StatErrBackend = new WindowsFfmpegRecordingBackend({
          platform: "win32",
          ffmpegPath: "/fake/ffmpeg.exe",
          ffprobePath: "/fake/ffprobe.exe",
          startupTimeoutMs: 40,
          gracefulStopTimeoutMs: 60,
          searchOptions: { isExecutable: () => true },
          spawnProcess: (() => {
            const mock = createMockChild();
            const rawChild = mock.child as ChildProcess & {
              kill: (signal?: NodeJS.Signals | number) => boolean;
            };
            rawChild.kill = () => {
              // Lock partsDir right before finishStartupTimeout calls statSync(partPath) so
              // statSync throws EACCES (non-ENOENT).
              try {
                chmodSync(r14StatErrPartsDir, 0o000);
              } catch {
                // Ignore if chmod unsupported
              }
              queueMicrotask(() => mock.emitClose(1));
              return true;
            };
            queueMicrotask(async () => {
              mock.emitSpawn();
              await writeFile(r14StatErrPartPath, Buffer.alloc(5000, 0x55));
            });
            return mock.child;
          }) as unknown as typeof spawn,
        });
        let r14StatErr: unknown = null;
        try {
          await r14StatErrBackend.startRecording({
            sessionId: "r14-p1-9-stat-err",
            outputPath: join(r14StatErrDir, "raw.mp4"),
            posterPath: join(r14StatErrDir, "poster.jpg"),
            telemetryPath: join(r14StatErrDir, "telemetry.jsonl"),
            target: {
              kind: "region",
              displayId: 1,
              localRect: { x: 0, y: 0, width: 320, height: 240 },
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
        } catch (err) {
          r14StatErr = err;
        } finally {
          try {
            chmodSync(r14StatErrPartsDir, 0o755);
          } catch {
            // Ignore cleanup error
          }
        }
        assert.ok(
          r14StatErr instanceof Error,
          "P1-9: Startup timeout with statSync error MUST reject",
        );
        assert.equal(
          (r14StatErr as { preserveStaging?: unknown }).preserveStaging,
          true,
          "P1-9: Non-ENOENT statSync error MUST fail closed with preserveStaging=true",
        );
        assert.equal(
          existsSync(r14StatErrPartPath),
          true,
          "P1-9: Non-ENOENT statSync error MUST NOT delete 5000-byte part-000.mp4",
        );
        assert.equal(statSync(r14StatErrPartPath).size, 5000);
      }

      // 28) Round-15 P1-10: Failed resume attempt writing non-empty part-001.mp4 before first frame
      // MUST isolate the unconfirmed part without poisoning hadSegmentStopError, so a subsequent
      // 2nd resume + stop completes cleanly with `stopped` and exit code 0.
      const r15ResumeDir = join(workDir, "r15-p1-10-resume-recovery");
      await mkdir(r15ResumeDir, { recursive: true });
      const r15PartsDir = join(r15ResumeDir, WINDOWS_RECORDING_PARTS_DIR);
      const r15FinalOut = join(r15ResumeDir, "raw.mp4");
      const r15PosterOut = join(r15ResumeDir, "poster.jpg");
      let r15SpawnIdx = 0;
      const r15Backend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        startupTimeoutMs: 250,
        gracefulStopTimeoutMs: 120,
        searchOptions: { isExecutable: () => true },
        spawnProcess: ((_bin: string, args: readonly string[]) => {
          r15SpawnIdx += 1;
          const mock = createMockChild();
          const outArg = args.at(-1) ?? "";
          if (r15SpawnIdx === 1) {
            // Segment 0: normal start + clean stop on "q"
            queueMicrotask(async () => {
              mock.emitSpawn();
              await writeFile(outArg, Buffer.alloc(4096, 0x11));
              mock.emitProgress(
                "frame=15\nout_time_us=500000\ntotal_size=4096\nprogress=continue\n",
              );
            });
            mock.child.stdin?.on("data", (chunk: Buffer) => {
              if (chunk.toString("utf8").includes("q")) {
                queueMicrotask(() => {
                  mock.emitProgress("out_time_us=1000000\nprogress=end\n");
                  mock.emitClose(0);
                });
              }
            });
          } else if (r15SpawnIdx === 2) {
            // 1st resume: writes non-empty unconfirmed part-001.mp4 then exits code 1 BEFORE first frame!
            queueMicrotask(async () => {
              mock.emitSpawn();
              await writeFile(outArg, Buffer.alloc(3000, 0x22));
              mock.child.stderr?.emit("data", "gdigrab transient open error\n");
              mock.emitClose(1);
            });
          } else if (r15SpawnIdx === 3) {
            // 2nd resume: succeeds cleanly on part-002.mp4 and stops cleanly on "q"
            queueMicrotask(async () => {
              mock.emitSpawn();
              await writeFile(outArg, Buffer.alloc(4096, 0x33));
              mock.emitProgress(
                "frame=20\nout_time_us=600000\ntotal_size=4096\nprogress=continue\n",
              );
            });
            mock.child.stdin?.on("data", (chunk: Buffer) => {
              if (chunk.toString("utf8").includes("q")) {
                queueMicrotask(() => {
                  mock.emitProgress("out_time_us=1000000\nprogress=end\n");
                  mock.emitClose(0);
                });
              }
            });
          } else {
            // Final concat / poster commands: write valid non-empty output and exit 0
            queueMicrotask(async () => {
              mock.emitSpawn();
              if (outArg) {
                await writeFile(outArg, Buffer.alloc(8192, 0x44));
              }
              mock.emitClose(0);
            });
          }
          return mock.child;
        }) as unknown as typeof spawn,
        execCommand: async (binary, args) => {
          if (binary.includes("ffprobe")) {
            const target = args.at(-1) ?? "";
            const isFinal = target.includes("raw.finalizing.mp4") || target.includes("raw.mp4");
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                streams: [
                  {
                    codec_type: "video",
                    codec_name: "h264",
                    width: 320,
                    height: 240,
                    avg_frame_rate: "30/1",
                    nb_frames: isFinal ? "60" : "30",
                    nb_read_packets: isFinal ? "60" : "30",
                  },
                ],
                format: {
                  duration: isFinal ? "2.0" : "1.0",
                  size: isFinal ? "8192" : "4096",
                },
              }),
              stderr: "",
            };
          }
          const outArg = args.at(-1);
          if (outArg && !outArg.startsWith("-")) {
            await writeFile(outArg, Buffer.alloc(8192, 0x44));
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });

      const r15Handle = await r15Backend.startRecording({
        sessionId: "r15-p1-10-resume-recovery",
        outputPath: r15FinalOut,
        posterPath: r15PosterOut,
        telemetryPath: join(r15ResumeDir, "telemetry.jsonl"),
        target: {
          kind: "region",
          displayId: 1,
          localRect: { x: 0, y: 0, width: 320, height: 240 },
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
      const r15Events: RecordHelperEvent[] = [];
      r15Handle.onEvent((ev) => r15Events.push(ev));

      await r15Handle.sendCommand({ type: "pause" });
      await assert.rejects(
        r15Handle.sendCommand({ type: "resume" }),
        /gdigrab transient open error|ffmpeg 启动失败/,
      );
      assert.equal(
        existsSync(join(r15PartsDir, "part-001.mp4")),
        false,
        "P1-10: Unconfirmed failed resume part-001.mp4 MUST be isolated out of part-*.mp4",
      );
      assert.equal(
        existsSync(join(r15PartsDir, "unconfirmed-resume-part-001.mp4")),
        true,
        "P1-10: Failed resume part MUST be isolated as unconfirmed-resume-part-001.mp4",
      );
      assert.equal(
        existsSync(join(r15PartsDir, "parts-abnormal.json")),
        false,
        "P1-10: Failed resume before first frame MUST NOT mark session as permanently abnormal",
      );

      // 2nd resume succeeds and final stop MUST emit clean `stopped` with exit code 0!
      await r15Handle.sendCommand({ type: "resume" });
      await r15Handle.sendCommand({ type: "stop" });
      const r15Exit = await r15Handle.waitForExit();
      assert.equal(
        r15Exit.code,
        0,
        "P1-10: Final stop after failed 1st resume + successful 2nd resume MUST exit with code 0",
      );
      assert.equal(
        r15Events.some((ev) => ev.type === "stopped" && !ev.aborted),
        true,
        "P1-10: Final stop MUST emit clean stopped event (NOT segment_incomplete)",
      );
      assert.equal(
        r15Events.some((ev) => ev.type === "error" && ev.code === "segment_incomplete"),
        false,
      );

      // 29) Round-15 P1-11: buildWindowsTranscodeArgs MUST reject empty timelines (V2 clips: [],
      // V1 fully-cut trim/cutSegments, and faststart-remux with empty clips) instead of falling
      // back to exporting the full uncut source video.
      const r15SourceProbe = {
        width: 640,
        height: 360,
        durationMs: 2_000,
        fps: 30,
        codec: "h264",
        sizeBytes: 100_000,
        hasAudio: false,
      };
      assert.throws(
        () =>
          buildWindowsTranscodeArgs(
            {
              inputPath: "/in.mp4",
              outputPath: "/out.mp4",
              format: "mp4-original",
              clips: [],
            },
            r15SourceProbe,
          ),
        /时间线为空/,
        "P1-11: V2 clips: [] MUST throw instead of exporting full raw video",
      );
      assert.throws(
        () =>
          buildWindowsTranscodeArgs(
            {
              inputPath: "/in.mp4",
              outputPath: "/out.mp4",
              format: "mp4-original",
              trim: { startMs: 0, endMs: 2_000 },
              cutSegments: [{ startMs: 0, endMs: 2_000 }],
            },
            r15SourceProbe,
          ),
        /时间线为空/,
        "P1-11: Fully-cut V1 trim/cutSegments MUST throw instead of exporting full raw video",
      );
      assert.throws(
        () =>
          buildWindowsTranscodeArgs(
            {
              inputPath: "/in.mp4",
              outputPath: "/out.mp4",
              format: "faststart-remux",
              clips: [],
            },
            r15SourceProbe,
          ),
        /时间线为空/,
        "P1-11: faststart-remux with explicit clips: [] MUST throw",
      );
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it(
    "closes Round-16 Windows timeline, 1ms redaction, strict trim end, and unconfirmed resume isolation regressions (P1-1, P1-11, P1-12, P2-6)",
    { skip: !LOCAL_FFMPEG || !LOCAL_FFPROBE },
    async () => {
      const workDir = await mkdtemp(join(tmpdir(), "snap-win-r16-"));
      try {
        const backend = new WindowsFfmpegRecordingBackend({
          platform: "win32",
          ffmpegPath: LOCAL_FFMPEG!,
          ffprobePath: LOCAL_FFPROBE!,
        });

        // 1) Round-16 P1-1: 1ms redacted clip B [1001, 1002) adjacent to clip A [0, 1001)
        // MUST preserve redaction ownership (drawbox present) and mask frame 30 (no white leak).
        const white2s = join(workDir, "white-2s.mp4");
        execFileSync(LOCAL_FFMPEG!, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=white:s=160x120:r=30:d=2",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          white2s,
        ]);
        const p11Config = {
          inputPath: white2s,
          outputPath: join(workDir, "p11-out.mp4"),
          format: "mp4-original" as const,
          clips: [
            { id: "clip-a", sourceStartMs: 0, sourceEndMs: 1_001, speed: 1 as const, mute: false },
            {
              id: "clip-b",
              sourceStartMs: 1_001,
              sourceEndMs: 1_002,
              speed: 1 as const,
              mute: false,
            },
          ],
          effects: [
            {
              id: "red-b",
              kind: "redact" as const,
              clipId: "clip-b",
              sourceStartMs: 1_001,
              sourceEndMs: 1_002,
              enabled: true,
              origin: "manual" as const,
              rect: { x: 0, y: 0, width: 1, height: 1 },
              mode: "solid" as const,
              intensity: 12,
            },
          ],
        };
        const p11Args = buildWindowsTranscodeArgs(p11Config, {
          width: 160,
          height: 120,
          fps: 30,
          codec: "h264",
          durationMs: 2_000,
          hasAudio: false,
          sizeBytes: 1000,
        });
        assert.ok(
          p11Args.args.some((arg) => arg.includes("drawbox=")),
          "P1-1: 1ms redacted clip [1001, 1002) MUST NOT be dropped or lose its drawbox mask",
        );
        const p11Job = backend.startTranscode(p11Config);
        await p11Job.done;
        const p11Gray = execFileSync(LOCAL_FFMPEG!, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-i",
          p11Config.outputPath,
          "-f",
          "rawvideo",
          "-pix_fmt",
          "gray",
          "pipe:1",
        ]);
        const frameBytes = 160 * 120;
        const p11Frames = Math.floor(p11Gray.length / frameBytes);
        assert.ok(p11Frames >= 31, `expected >= 31 decoded frames, got ${p11Frames}`);
        const frame30Center = p11Gray[30 * frameBytes + 60 * 160 + 80] ?? 255;
        assert.ok(
          frame30Center < 40,
          `P1-1: Frame 30 overlapping 1ms redacted clip MUST be masked dark, got luma=${frame30Center}`,
        );

        // Orphan redaction whose owner clip is missing/dropped MUST fail closed (throw)
        assert.throws(
          () =>
            buildWindowsTranscodeArgs(
              {
                ...p11Config,
                clips: [
                  { id: "clip-a", sourceStartMs: 0, sourceEndMs: 1_001, speed: 1, mute: false },
                ],
              },
              {
                width: 160,
                height: 120,
                fps: 30,
                codec: "h264",
                durationMs: 2_000,
                hasAudio: false,
                sizeBytes: 1000,
              },
            ),
          /隐私遮罩/,
          "P1-1: Orphan redaction referencing non-existent clip MUST abort export",
        );

        // 2) Round-16 P1-12 & P2-6: Out-of-bounds clips on faststart-remux MUST throw;
        // [0, 2) trim MUST NOT expand to 50ms and leak frame 1 (white at 33ms);
        // 1ms clip accepted, <1ms clip rejected.
        assert.throws(
          () =>
            buildWindowsTranscodeArgs(
              {
                inputPath: white2s,
                outputPath: join(workDir, "oob-remux.mp4"),
                format: "faststart-remux",
                clips: [
                  { id: "oob", sourceStartMs: 2_100, sourceEndMs: 2_400, speed: 1, mute: false },
                ],
              },
              {
                width: 160,
                height: 120,
                fps: 30,
                codec: "h264",
                durationMs: 2_000,
                hasAudio: false,
                sizeBytes: 1000,
              },
            ),
          /时间线为空/,
          "P1-12: Out-of-bounds clips [2100, 2400) on 2000ms faststart-remux MUST throw",
        );
        assert.doesNotThrow(() =>
          buildWindowsTranscodeArgs(
            {
              inputPath: white2s,
              outputPath: join(workDir, "one-ms.mp4"),
              format: "mp4-original",
              clips: [{ id: "c1", sourceStartMs: 0, sourceEndMs: 1, speed: 1, mute: false }],
            },
            {
              width: 160,
              height: 120,
              fps: 30,
              codec: "h264",
              durationMs: 1,
              hasAudio: false,
              sizeBytes: 1000,
            },
          ),
        );
        assert.throws(
          () =>
            buildWindowsTranscodeArgs(
              {
                inputPath: white2s,
                outputPath: join(workDir, "sub-ms.mp4"),
                format: "mp4-original",
                clips: [{ id: "c1", sourceStartMs: 0, sourceEndMs: 0.999, speed: 1, mute: false }],
              },
              {
                width: 160,
                height: 120,
                fps: 30,
                codec: "h264",
                durationMs: 0.999,
                hasAudio: false,
                sizeBytes: 1000,
              },
            ),
          /时间线为空/,
          "P2-6: Sub-millisecond clip (< 1ms) MUST be rejected",
        );

        // Two-frame source: frame 0 (t=0ms) black, frame 1 (t=33.3ms) white.
        // Clip [0, 2) MUST output ONLY black frame(s) and NEVER expand to 50ms to leak white frame 1.
        const black1f = join(workDir, "f0-black.mp4");
        const white1f = join(workDir, "f1-white.mp4");
        const twoFrameSrc = join(workDir, "two-frame.mp4");
        execFileSync(LOCAL_FFMPEG!, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=black:s=160x120:r=30:d=0.034",
          "-frames:v",
          "1",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          black1f,
        ]);
        execFileSync(LOCAL_FFMPEG!, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=white:s=160x120:r=30:d=0.034",
          "-frames:v",
          "1",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          white1f,
        ]);
        execFileSync(LOCAL_FFMPEG!, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-i",
          black1f,
          "-i",
          white1f,
          "-filter_complex",
          "[0:v][1:v]concat=n=2:v=1:a=0[v]",
          "-map",
          "[v]",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          twoFrameSrc,
        ]);
        const strict2msOut = join(workDir, "strict-2ms-out.mp4");
        const strict2msJob = backend.startTranscode({
          inputPath: twoFrameSrc,
          outputPath: strict2msOut,
          format: "mp4-original",
          clips: [{ id: "c0", sourceStartMs: 0, sourceEndMs: 2, speed: 1, mute: false }],
        });
        await strict2msJob.done;
        const strict2msGray = execFileSync(LOCAL_FFMPEG!, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-i",
          strict2msOut,
          "-f",
          "rawvideo",
          "-pix_fmt",
          "gray",
          "pipe:1",
        ]);
        const strict2msFrames = Math.floor(strict2msGray.length / frameBytes);
        assert.ok(strict2msFrames >= 1);
        for (let f = 0; f < strict2msFrames; f += 1) {
          const centerLuma = strict2msGray[f * frameBytes + 60 * 160 + 80] ?? 255;
          assert.ok(
            centerLuma < 40,
            `P1-12: Clip [0, 2) MUST NOT expand to 50ms and leak trimmed white frame (frame ${f} luma=${centerLuma})`,
          );
        }

        // 3) Round-16 P1-11: Unconfirmed resume part recovery
        // Generate real 1s black, 1s white, 1s black segments
        const black1s = join(workDir, "seg-black.mp4");
        const white1s = join(workDir, "seg-white.mp4");
        execFileSync(LOCAL_FFMPEG!, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=black:s=160x120:r=30:d=1",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          black1s,
        ]);
        execFileSync(LOCAL_FFMPEG!, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=white:s=160x120:r=30:d=1",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          white1s,
        ]);

        // Case A: Normal isolation (part-001 renamed to unconfirmed-resume-part-001.mp4)
        // MUST recover ONLY [part-000, part-002] (2000ms, all black) with partial === false!
        const normalPartsDir = join(workDir, "case-normal", WINDOWS_RECORDING_PARTS_DIR);
        await mkdir(normalPartsDir, { recursive: true });
        const blackBytes = await readFile(black1s);
        const whiteBytes = await readFile(white1s);
        await writeFile(join(normalPartsDir, "part-000.mp4"), blackBytes);
        await writeFile(join(normalPartsDir, "unconfirmed-resume-part-001.mp4"), whiteBytes);
        await writeFile(join(normalPartsDir, "part-002.mp4"), blackBytes);
        await writeFile(
          join(normalPartsDir, WINDOWS_RECORDING_PARTS_META_FILE),
          JSON.stringify({
            expectedSegmentCount: 2,
            expectedDurationMs: 2_000,
            confirmedParts: ["part-000.mp4", "part-002.mp4"],
            unconfirmedParts: ["part-001.mp4"],
          }),
          "utf8",
        );
        const normalOut = join(workDir, "case-normal", "recovered.mp4");
        const normalRes = await backend.recoverRecording(
          normalPartsDir,
          normalOut,
          join(workDir, "case-normal", "poster.jpg"),
        );
        assert.equal(normalRes.ok, true);
        assert.equal(normalRes.recovered, true);
        assert.equal(
          normalRes.partial,
          false,
          "P1-11: Normal isolated unconfirmed resume part MUST NOT trigger false partial: true",
        );
        assert.ok(
          (normalRes.durationMs ?? 0) >= 1_800 && (normalRes.durationMs ?? 0) <= 2_300,
          `expected ~2000ms recovered duration, got ${normalRes.durationMs}`,
        );

        // Case B: Rename failed with EBUSY (part-001.mp4 still sits in win-parts/), recorded in unconfirmedParts
        // MUST exclude part-001.mp4 (0 white frames!) and recover ONLY [part-000, part-002] (~2000ms).
        const ebusyPartsDir = join(workDir, "case-ebusy", WINDOWS_RECORDING_PARTS_DIR);
        await mkdir(ebusyPartsDir, { recursive: true });
        await writeFile(join(ebusyPartsDir, "part-000.mp4"), blackBytes);
        await writeFile(join(ebusyPartsDir, "part-001.mp4"), whiteBytes);
        await writeFile(join(ebusyPartsDir, "part-002.mp4"), blackBytes);
        await writeFile(
          join(ebusyPartsDir, WINDOWS_RECORDING_PARTS_META_FILE),
          JSON.stringify({
            expectedSegmentCount: 2,
            expectedDurationMs: 2_000,
            confirmedParts: ["part-000.mp4", "part-002.mp4"],
            unconfirmedParts: ["part-001.mp4"],
          }),
          "utf8",
        );
        const ebusyOut = join(workDir, "case-ebusy", "recovered.mp4");
        const ebusyRes = await backend.recoverRecording(
          ebusyPartsDir,
          ebusyOut,
          join(workDir, "case-ebusy", "poster.jpg"),
        );
        assert.equal(ebusyRes.ok, true);
        assert.equal(ebusyRes.recovered, true);
        assert.ok(
          (ebusyRes.durationMs ?? 0) >= 1_800 && (ebusyRes.durationMs ?? 0) <= 2_300,
          `P1-11: EBUSY-unrenamed part-001 MUST NOT leak into recovery (got ${ebusyRes.durationMs}ms)`,
        );
        const ebusyGray = execFileSync(LOCAL_FFMPEG!, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-i",
          ebusyOut,
          "-vf",
          "fps=2",
          "-f",
          "rawvideo",
          "-pix_fmt",
          "gray",
          "pipe:1",
        ]);
        const sampledFrames = Math.floor(ebusyGray.length / frameBytes);
        assert.ok(sampledFrames >= 3);
        for (let f = 0; f < sampledFrames; f += 1) {
          const luma = ebusyGray[f * frameBytes + 60 * 160 + 80] ?? 255;
          assert.ok(
            luma < 40,
            `P1-11: Unconfirmed white resume segment leaked into recovered video (sample ${f} luma=${luma})`,
          );
        }
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    },
  );

  it("closes Round-17 Windows pre-spawn unconfirmedParts persistence and recoverRecording symlink guards", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-win-r17-meta-sym-"));
    try {
      // 1) Pre-spawn unconfirmedParts persistence on resume() BEFORE first-frame confirmation
      const children: MockChildHandle[] = [];
      let metaSnapshotAtResumeSpawn: {
        confirmedParts?: string[];
        unconfirmedParts?: string[];
      } | null = null;
      const recDir = join(workDir, "rec-prespawn");
      const metaPath = join(recDir, WINDOWS_RECORDING_PARTS_DIR, WINDOWS_RECORDING_PARTS_META_FILE);

      const backend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        startupTimeoutMs: 5_000,
        searchOptions: { isExecutable: () => true },
        resolveCaptureGeometry: async () => ({
          logicalRect: { x: 0, y: 0, width: 640, height: 360 },
          physicalRect: { x: 0, y: 0, width: 640, height: 360 },
        }),
        spawnProcess: (() => {
          const mock = createMockChild();
          const idx = children.length;
          children.push(mock);
          if (idx === 1 && existsSync(metaPath)) {
            metaSnapshotAtResumeSpawn = JSON.parse(
              execFileSync(
                process.execPath,
                [
                  "-e",
                  "const fs=require('fs');process.stdout.write(fs.readFileSync(process.argv[1],'utf8'));",
                  metaPath,
                ],
                { encoding: "utf8" },
              ),
            ) as { confirmedParts?: string[]; unconfirmedParts?: string[] };
          }
          queueMicrotask(() => {
            mock.emitSpawn();
            if (idx === 0) {
              mock.emitProgress("frame=5\nout_time_us=100000\nprogress=continue\n");
            }
          });
          return mock.child;
        }) as unknown as typeof spawn,
      });

      const handle = await backend.startRecording({
        sessionId: "r17-prespawn",
        outputPath: join(recDir, "raw.mp4"),
        posterPath: join(recDir, "poster.jpg"),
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

      const pauseP = handle.sendCommand({ type: "pause" });
      await new Promise((r) => setTimeout(r, 15));
      children[0]!.emitClose(0);
      await pauseP;

      const resumeP = handle.sendCommand({ type: "resume" });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(children.length, 2);
      assert.ok(
        metaSnapshotAtResumeSpawn !== null,
        "Round-17: parts-meta.json MUST be persisted synchronously BEFORE spawning resumed segment",
      );
      assert.deepEqual(
        (metaSnapshotAtResumeSpawn as { confirmedParts?: string[] }).confirmedParts,
        ["part-000.mp4"],
      );
      assert.deepEqual(
        (metaSnapshotAtResumeSpawn as { unconfirmedParts?: string[] }).unconfirmedParts,
        ["part-001.mp4"],
      );

      // Once first frame arrives, part-001.mp4 moves from unconfirmedParts to confirmedParts
      children[1]!.emitProgress("frame=1\nout_time_us=33333\nprogress=continue\n");
      await resumeP;
      await new Promise((r) => setTimeout(r, 20));
      const confirmedMeta = JSON.parse(await readFile(metaPath, "utf8")) as {
        confirmedParts?: string[];
        unconfirmedParts?: string[];
      };
      assert.deepEqual(confirmedMeta.confirmedParts, ["part-000.mp4", "part-001.mp4"]);
      assert.equal(confirmedMeta.unconfirmedParts?.includes("part-001.mp4") ?? false, false);

      const abortP = handle.sendCommand({ type: "abort" });
      children[1]!.emitClose(0);
      await abortP;

      // 2) recoverRecording rejects symlinks (file, win-parts dir, and part-000.mp4 inside win-parts)
      const victimDir = join(workDir, "external-victim");
      await mkdir(victimDir, { recursive: true });
      const victimMp4 = join(victimDir, "part-000.mp4");
      await writeFile(victimMp4, Buffer.alloc(1024, 0x11));

      const symFileDir = join(workDir, "sym-file-case");
      await mkdir(symFileDir, { recursive: true });
      const symDamagedMp4 = join(symFileDir, "raw.mp4");
      await symlink(victimMp4, symDamagedMp4);
      const symFileRes = await backend.recoverRecording(
        symDamagedMp4,
        join(symFileDir, "recovered.mp4"),
        join(symFileDir, "poster.jpg"),
      );
      assert.equal(symFileRes.recovered, false);

      const symDirCase = join(workDir, "sym-dir-case");
      await mkdir(symDirCase, { recursive: true });
      const symWinParts = join(symDirCase, WINDOWS_RECORDING_PARTS_DIR);
      await symlink(victimDir, symWinParts);
      const symDirRes = await backend.recoverRecording(
        symWinParts,
        join(symDirCase, "recovered.mp4"),
        join(symDirCase, "poster.jpg"),
      );
      assert.equal(symDirRes.recovered, false);

      const symChildCase = join(workDir, "sym-child-case", WINDOWS_RECORDING_PARTS_DIR);
      await mkdir(symChildCase, { recursive: true });
      await symlink(victimMp4, join(symChildCase, "part-000.mp4"));
      const symChildRes = await backend.recoverRecording(
        symChildCase,
        join(workDir, "sym-child-case", "recovered.mp4"),
        join(workDir, "sym-child-case", "poster.jpg"),
      );
      assert.equal(symChildRes.recovered, false);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it(
    "closes Round-17 Windows sub-frame short-clip export ([1,2), [1001,1002), [1001,1031), [960,990)) with and without redaction",
    { skip: !LOCAL_FFMPEG || !LOCAL_FFPROBE },
    async () => {
      const workDir = await mkdtemp(join(tmpdir(), "snap-win-r17-shortclip-"));
      try {
        const backend = new WindowsFfmpegRecordingBackend({
          platform: "win32",
          ffmpegPath: LOCAL_FFMPEG!,
          ffprobePath: LOCAL_FFPROBE!,
          searchOptions: { isExecutable: () => true },
        });
        const black1s = join(workDir, "black1s.mp4");
        const white1s = join(workDir, "white1s.mp4");
        const src2s = join(workDir, "black-then-white-2s.mp4");
        execFileSync(LOCAL_FFMPEG!, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=black:s=160x120:r=30:d=1",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          black1s,
        ]);
        execFileSync(LOCAL_FFMPEG!, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=white:s=160x120:r=30:d=1",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          white1s,
        ]);
        execFileSync(LOCAL_FFMPEG!, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-i",
          black1s,
          "-i",
          white1s,
          "-filter_complex",
          "[0:v][1:v]concat=n=2:v=1:a=0[v]",
          "-map",
          "[v]",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          src2s,
        ]);

        const frameBytes = 160 * 120;
        const readCenterLumas = (mp4Path: string): number[] => {
          const gray = execFileSync(LOCAL_FFMPEG!, [
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            mp4Path,
            "-f",
            "rawvideo",
            "-pix_fmt",
            "gray",
            "pipe:1",
          ]);
          const count = Math.floor(gray.length / frameBytes);
          const lumas: number[] = [];
          for (let f = 0; f < count; f += 1) {
            lumas.push(gray[f * frameBytes + 60 * 160 + 80] ?? -1);
          }
          return lumas;
        };

        const cases: Array<{
          readonly name: string;
          readonly startMs: number;
          readonly endMs: number;
          readonly redact: boolean;
          readonly expectDark: boolean;
        }> = [
          { name: "clip-1-2-plain", startMs: 1, endMs: 2, redact: false, expectDark: true },
          {
            name: "clip-1001-1002-plain",
            startMs: 1001,
            endMs: 1002,
            redact: false,
            expectDark: false,
          },
          {
            name: "clip-1001-1002-redact",
            startMs: 1001,
            endMs: 1002,
            redact: true,
            expectDark: true,
          },
          {
            name: "clip-1001-1031-plain",
            startMs: 1001,
            endMs: 1031,
            redact: false,
            expectDark: false,
          },
          {
            name: "clip-1001-1031-redact",
            startMs: 1001,
            endMs: 1031,
            redact: true,
            expectDark: true,
          },
          { name: "clip-960-990-plain", startMs: 960, endMs: 990, redact: false, expectDark: true },
        ];

        for (const tc of cases) {
          const outPath = join(workDir, `${tc.name}.mp4`);
          const job = backend.startTranscode({
            inputPath: src2s,
            outputPath: outPath,
            format: "mp4-original",
            clips: [
              { id: "c1", sourceStartMs: tc.startMs, sourceEndMs: tc.endMs, speed: 1, mute: true },
            ],
            ...(tc.redact
              ? {
                  effects: [
                    {
                      id: "r1",
                      kind: "redact" as const,
                      clipId: "c1",
                      sourceStartMs: tc.startMs,
                      sourceEndMs: tc.endMs,
                      enabled: true,
                      origin: "manual" as const,
                      rect: { x: 0, y: 0, width: 1, height: 1 },
                      mode: "solid" as const,
                      intensity: 1,
                    },
                  ],
                }
              : {}),
          });
          await job.done;
          const lumas = readCenterLumas(outPath);
          assert.ok(
            lumas.length >= 1,
            `Round-17 ${tc.name}: expected >= 1 frame, got ${lumas.length}`,
          );
          for (const luma of lumas) {
            if (tc.expectDark) {
              assert.ok(
                luma < 45,
                `Round-17 ${tc.name}: expected dark frame (<45), got luma=${luma}`,
              );
            } else {
              assert.ok(
                luma > 200,
                `Round-17 ${tc.name}: expected white frame (>200), got luma=${luma}`,
              );
            }
          }
        }
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    },
  );

  it(
    "closes Round-18 Windows NTSC sub-frame strict-end trim, 1ms GIF export, and unexplained trailing part recovery (P1-1, P1-3, P2-3)",
    { skip: !LOCAL_FFMPEG || !LOCAL_FFPROBE },
    async () => {
      const workDir = await mkdtemp(join(tmpdir(), "snap-win-r18-"));
      try {
        const backend = new WindowsFfmpegRecordingBackend({
          ffmpegPath: LOCAL_FFMPEG!,
          ffprobePath: LOCAL_FFPROBE!,
        });

        // 1) P1-1: 30000/1001 NTSC video (black for 60 frames = 0..2002ms, white for 60 frames >= 2002ms)
        const ntscBlack = join(workDir, "ntsc-black.mp4");
        const ntscWhite = join(workDir, "ntsc-white.mp4");
        const ntscSrc = join(workDir, "ntsc-2s.mp4");
        const ntscList = join(workDir, "ntsc-concat.txt");
        execFileSync(LOCAL_FFMPEG!, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=black:s=160x120:r=30000/1001",
          "-frames:v",
          "60",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          ntscBlack,
        ]);
        execFileSync(LOCAL_FFMPEG!, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=white:s=160x120:r=30000/1001",
          "-frames:v",
          "60",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          ntscWhite,
        ]);
        await writeFile(
          ntscList,
          `file '${ntscBlack.replace(/'/g, "'\\''")}'\nfile '${ntscWhite.replace(/'/g, "'\\''")}'\n`,
          "utf8",
        );
        execFileSync(LOCAL_FFMPEG!, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "concat",
          "-safe",
          "0",
          "-i",
          ntscList,
          "-c",
          "copy",
          ntscSrc,
        ]);

        const frameBytes = 160 * 120;
        const readPixelLumas = (mp4Path: string, x: number, y: number): number[] => {
          const gray = execFileSync(LOCAL_FFMPEG!, [
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            mp4Path,
            "-f",
            "rawvideo",
            "-pix_fmt",
            "gray",
            "pipe:1",
          ]);
          const count = Math.floor(gray.length / frameBytes);
          const lumas: number[] = [];
          for (let f = 0; f < count; f += 1) {
            lumas.push(gray[f * frameBytes + y * 160 + x] ?? -1);
          }
          return lumas;
        };

        // 1a) [2001, 2002) plain: MUST output >= 1 frame and ALL pixels dark (no white frame at 2002ms!)
        const ntsc2001Plain = join(workDir, "ntsc-2001-plain.mp4");
        await backend.startTranscode({
          inputPath: ntscSrc,
          outputPath: ntsc2001Plain,
          format: "mp4-original",
          clips: [{ id: "c1", sourceStartMs: 2_001, sourceEndMs: 2_002, speed: 1, mute: true }],
        }).done;
        const lumasPlain = readPixelLumas(ntsc2001Plain, 80, 60);
        assert.ok(
          lumasPlain.length >= 1,
          "Round-18 P1-1: NTSC [2001,2002) plain MUST yield >= 1 frame",
        );
        for (const luma of lumasPlain) {
          assert.ok(
            luma < 45,
            `Round-18 P1-1: NTSC [2001,2002) plain leaked white frame (luma=${luma})`,
          );
        }

        // 1b) [2001, 2002) partial redaction (top-left quarter): unredacted bottom-right pixel MUST remain dark
        const ntsc2001Partial = join(workDir, "ntsc-2001-partial.mp4");
        await backend.startTranscode({
          inputPath: ntscSrc,
          outputPath: ntsc2001Partial,
          format: "mp4-original",
          clips: [{ id: "c1", sourceStartMs: 2_001, sourceEndMs: 2_002, speed: 1, mute: true }],
          effects: [
            {
              id: "r1",
              kind: "redact",
              clipId: "c1",
              sourceStartMs: 2_001,
              sourceEndMs: 2_002,
              enabled: true,
              origin: "manual",
              rect: { x: 0, y: 0, width: 0.25, height: 0.25 },
              mode: "solid",
              intensity: 1,
            },
          ],
        }).done;
        const lumasUnredacted = readPixelLumas(ntsc2001Partial, 120, 90);
        assert.ok(lumasUnredacted.length >= 1);
        for (const luma of lumasUnredacted) {
          assert.ok(
            luma < 45,
            `Round-18 P1-1: NTSC [2001,2002) partial redaction leaked white frame into unredacted region (luma=${luma})`,
          );
        }

        // 1c) [1000, 1001) plain: MUST output >= 1 dark frame (never 0 frames)
        const ntsc1000Plain = join(workDir, "ntsc-1000-plain.mp4");
        await backend.startTranscode({
          inputPath: ntscSrc,
          outputPath: ntsc1000Plain,
          format: "mp4-original",
          clips: [{ id: "c1", sourceStartMs: 1_000, sourceEndMs: 1_001, speed: 1, mute: true }],
        }).done;
        const lumas1000 = readPixelLumas(ntsc1000Plain, 80, 60);
        assert.ok(
          lumas1000.length >= 1,
          "Round-18 P1-1: NTSC [1000,1001) plain MUST yield >= 1 frame",
        );
        for (const luma of lumas1000) {
          assert.ok(luma < 45, `Round-18 P1-1: expected dark frame, got luma=${luma}`);
        }

        // 2) P2-3: 1ms GIF exports ([1, 2) plain and [1001, 1002) with redaction) MUST produce valid non-empty GIFs
        for (const gifCase of [
          { name: "gif-1-2", startMs: 1, endMs: 2, redact: false },
          { name: "gif-1001-1002-redact", startMs: 1_001, endMs: 1_002, redact: true },
        ]) {
          const gifOut = join(workDir, `${gifCase.name}.gif`);
          await backend.startTranscode({
            inputPath: ntscSrc,
            outputPath: gifOut,
            format: "gif-compact",
            gifFps: 10,
            gifMaxWidth: 160,
            clips: [
              {
                id: "c1",
                sourceStartMs: gifCase.startMs,
                sourceEndMs: gifCase.endMs,
                speed: 1,
                mute: true,
              },
            ],
            ...(gifCase.redact
              ? {
                  effects: [
                    {
                      id: "r1",
                      kind: "redact" as const,
                      clipId: "c1",
                      sourceStartMs: gifCase.startMs,
                      sourceEndMs: gifCase.endMs,
                      enabled: true,
                      origin: "manual" as const,
                      rect: { x: 0, y: 0, width: 1, height: 1 },
                      mode: "solid" as const,
                      intensity: 1,
                    },
                  ],
                }
              : {}),
          }).done;
          const gifBytes = await readFile(gifOut);
          assert.ok(
            gifBytes.byteLength > 32,
            `Round-18 P2-3: ${gifCase.name} MUST produce non-empty GIF (got ${gifBytes.byteLength} bytes)`,
          );
          assert.equal(gifBytes.subarray(0, 6).toString("ascii"), "GIF89a");
        }

        // 3) P1-3: Unexplained non-empty trailing part-001.mp4 MUST be excluded from merge AND mark partial: true
        const trailingPartsDir = join(workDir, "trailing-unexplained", WINDOWS_RECORDING_PARTS_DIR);
        await mkdir(trailingPartsDir, { recursive: true });
        await writeFile(join(trailingPartsDir, "part-000.mp4"), await readFile(ntscBlack));
        await writeFile(join(trailingPartsDir, "part-001.mp4"), await readFile(ntscWhite));
        await writeFile(
          join(trailingPartsDir, WINDOWS_RECORDING_PARTS_META_FILE),
          JSON.stringify({
            expectedSegmentCount: 1,
            expectedDurationMs: 2_000,
            confirmedParts: ["part-000.mp4"],
            unconfirmedParts: ["part-001.mp4"],
          }),
          "utf8",
        );
        const recOut = join(workDir, "trailing-unexplained", "recovered.mp4");
        const recRes = await backend.recoverRecording(
          trailingPartsDir,
          recOut,
          join(workDir, "trailing-unexplained", "poster.jpg"),
        );
        assert.equal(recRes.ok, true);
        assert.equal(recRes.recovered, true);
        assert.equal(
          recRes.partial,
          true,
          "Round-18 P1-3: Unexplained non-empty trailing part-001.mp4 MUST force partial: true to preserve staging",
        );

        // 4) P1-3: Failed pre-spawn metadata persistence MUST abort resume() BEFORE spawning child
        if (process.platform !== "win32") {
          const roChildren: MockChildHandle[] = [];
          const roRecDir = join(workDir, "r18-ro-resume");
          const roPartsDir = join(roRecDir, WINDOWS_RECORDING_PARTS_DIR);
          const roBackend = new WindowsFfmpegRecordingBackend({
            platform: "win32",
            ffmpegPath: "/fake/ffmpeg.exe",
            ffprobePath: "/fake/ffprobe.exe",
            startupTimeoutMs: 5_000,
            searchOptions: { isExecutable: () => true },
            resolveCaptureGeometry: async () => ({
              logicalRect: { x: 0, y: 0, width: 640, height: 360 },
              physicalRect: { x: 0, y: 0, width: 640, height: 360 },
            }),
            spawnProcess: (() => {
              const mock = createMockChild();
              const idx = roChildren.length;
              roChildren.push(mock);
              queueMicrotask(() => {
                mock.emitSpawn();
                if (idx === 0) {
                  mock.emitProgress("frame=5\nout_time_us=100000\nprogress=continue\n");
                }
              });
              return mock.child;
            }) as unknown as typeof spawn,
          });
          const roHandle = await roBackend.startRecording({
            sessionId: "r18-ro-resume",
            outputPath: join(roRecDir, "raw.mp4"),
            posterPath: join(roRecDir, "poster.jpg"),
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
          const roPauseP = roHandle.sendCommand({ type: "pause" });
          await new Promise((r) => setTimeout(r, 15));
          roChildren[0]!.emitClose(0);
          await roPauseP;

          chmodSync(roPartsDir, 0o555);
          try {
            await assert.rejects(
              () => roHandle.sendCommand({ type: "resume" }),
              /无法持久化录屏分段元数据/,
            );
            assert.equal(
              roChildren.length,
              1,
              "Round-18 P1-3: Failed metadata persistence MUST prevent spawning resume FFmpeg child",
            );
          } finally {
            chmodSync(roPartsDir, 0o755);
            const roAbortP = roHandle.sendCommand({ type: "abort" });
            await roAbortP;
          }
        }
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    },
  );

  it(
    "closes Round-19 GIF redaction pixel loss, CFR periodic frame drops, resume cancel/metadata races & raw.mp4 sibling guard (P0-1, P1-1..P1-4)",
    { timeout: 30_000 },
    async () => {
      const workDir = await mkdtemp(join(tmpdir(), "snap-r19-win-"));
      try {
        if (LOCAL_FFMPEG && LOCAL_FFPROBE) {
          const backend = new WindowsFfmpegRecordingBackend({
            platform: "win32",
            ffmpegPath: LOCAL_FFMPEG,
            ffprobePath: LOCAL_FFPROBE,
          });

          const decodeGrayFrames = (mediaPath: string, width: number, height: number): Buffer[] => {
            const raw = execFileSync(
              LOCAL_FFMPEG,
              [
                "-v",
                "error",
                "-i",
                mediaPath,
                "-vsync",
                "0",
                "-f",
                "rawvideo",
                "-pix_fmt",
                "gray",
                "-",
              ],
              { maxBuffer: 64 * 1024 * 1024 },
            );
            const frameSize = width * height;
            const frames: Buffer[] = [];
            for (let offset = 0; offset + frameSize <= raw.length; offset += frameSize) {
              frames.push(raw.subarray(offset, offset + frameSize));
            }
            return frames;
          };

          // 1) P0-1: Real FFmpeg 30fps & 60fps white video with short solid black redactions -> 10fps GIF
          // MUST preserve redaction pixels in every overlapping output frame (single-clip AND multi-clip 1ms).
          for (const srcFps of [30, 60] as const) {
            const whiteSrc = join(workDir, `white-${srcFps}fps.mp4`);
            execFileSync(LOCAL_FFMPEG, [
              "-y",
              "-v",
              "error",
              "-f",
              "lavfi",
              "-i",
              `color=c=white:s=160x120:r=${srcFps}:d=1`,
              "-c:v",
              "libx264",
              "-pix_fmt",
              "yuv420p",
              whiteSrc,
            ]);

            for (const rc of [
              { name: "0-50", startMs: 0, endMs: 50, redactedFrameIdx: 0, cleanFrameIdx: 4 },
              { name: "100-150", startMs: 100, endMs: 150, redactedFrameIdx: 1, cleanFrameIdx: 5 },
              { name: "210-250", startMs: 210, endMs: 250, redactedFrameIdx: 2, cleanFrameIdx: 6 },
            ]) {
              const gifOut = join(workDir, `p0-1-${srcFps}fps-${rc.name}.gif`);
              await backend.startTranscode({
                inputPath: whiteSrc,
                outputPath: gifOut,
                format: "gif-compact",
                gifFps: 10,
                gifMaxWidth: 160,
                clips: [{ id: "c1", sourceStartMs: 0, sourceEndMs: 1_000, speed: 1, mute: true }],
                effects: [
                  {
                    id: `red-${rc.name}`,
                    kind: "redact",
                    clipId: "c1",
                    sourceStartMs: rc.startMs,
                    sourceEndMs: rc.endMs,
                    enabled: true,
                    origin: "manual",
                    rect: { x: 0.2, y: 0.2, width: 0.6, height: 0.6 },
                    mode: "solid",
                    intensity: 1,
                  },
                ],
              }).done;
              const gifFrames = decodeGrayFrames(gifOut, 160, 120);
              assert.ok(
                gifFrames.length > rc.cleanFrameIdx,
                `P0-1 (${srcFps}fps ${rc.name}): expected > ${rc.cleanFrameIdx} GIF frames, got ${gifFrames.length}`,
              );
              const maskedLuma = readCenterLuma(gifFrames[rc.redactedFrameIdx]!, 160, 120);
              const cleanLuma = readCenterLuma(gifFrames[rc.cleanFrameIdx]!, 160, 120);
              assert.ok(
                maskedLuma < 40,
                `Round-19 P0-1 (${srcFps}fps [${rc.startMs},${rc.endMs})): GIF frame ${rc.redactedFrameIdx} center MUST be redacted (luma=${maskedLuma})`,
              );
              assert.ok(
                cleanLuma > 200,
                `Round-19 P0-1 (${srcFps}fps [${rc.startMs},${rc.endMs})): unredacted GIF frame ${rc.cleanFrameIdx} MUST remain white (luma=${cleanLuma})`,
              );
            }

            // Multi-clip 1ms redacted clip [100, 101) between unredacted [0, 100) and [101, 500) -> 10fps GIF
            if (srcFps === 30) {
              const multiGifOut = join(workDir, "p0-1-multi-1ms.gif");
              await backend.startTranscode({
                inputPath: whiteSrc,
                outputPath: multiGifOut,
                format: "gif-compact",
                gifFps: 10,
                gifMaxWidth: 160,
                clips: [
                  { id: "c0", sourceStartMs: 0, sourceEndMs: 100, speed: 1, mute: true },
                  { id: "c1", sourceStartMs: 100, sourceEndMs: 101, speed: 1, mute: true },
                  { id: "c2", sourceStartMs: 101, sourceEndMs: 500, speed: 1, mute: true },
                ],
                effects: [
                  {
                    id: "red-1ms-mid",
                    kind: "redact",
                    clipId: "c1",
                    sourceStartMs: 100,
                    sourceEndMs: 101,
                    enabled: true,
                    origin: "manual",
                    rect: { x: 0.2, y: 0.2, width: 0.6, height: 0.6 },
                    mode: "solid",
                    intensity: 1,
                  },
                ],
              }).done;
              const multiFrames = decodeGrayFrames(multiGifOut, 160, 120);
              assert.ok(multiFrames.length >= 4);
              const midLuma = readCenterLuma(multiFrames[1]!, 160, 120);
              const laterLuma = readCenterLuma(multiFrames[3]!, 160, 120);
              assert.ok(
                midLuma < 40,
                `Round-19 P0-1 multi-clip 1ms: GIF frame 1 MUST stay redacted across clip boundary (luma=${midLuma})`,
              );
              assert.ok(
                laterLuma > 200,
                `Round-19 P0-1 multi-clip 1ms: GIF frame 3 MUST remain white (luma=${laterLuma})`,
              );
            }
          }

          // 2) P1-1: Real FFmpeg periodic flash-white (every 3rd frame) at 30/60/24/25fps MUST NOT drop white frames
          for (const cfrCase of [
            { fps: 30, expectedWhite: 10 },
            { fps: 60, expectedWhite: 20 },
            { fps: 24, expectedWhite: 8 },
            { fps: 25, expectedWhite: 9 },
          ]) {
            const flashSrc = join(workDir, `flash-${cfrCase.fps}fps.mp4`);
            execFileSync(LOCAL_FFMPEG, [
              "-y",
              "-v",
              "error",
              "-f",
              "lavfi",
              "-i",
              `color=c=black:s=64x64:r=${cfrCase.fps}:d=1,geq=lum='if(eq(mod(N,3),0),255,0)':cb=128:cr=128`,
              "-c:v",
              "libx264",
              "-pix_fmt",
              "yuv420p",
              flashSrc,
            ]);
            const flashOut = join(workDir, `flash-${cfrCase.fps}fps-out.mp4`);
            await backend.startTranscode({
              inputPath: flashSrc,
              outputPath: flashOut,
              format: "mp4-original",
              clips: [{ id: "c1", sourceStartMs: 0, sourceEndMs: 1_000, speed: 1, mute: true }],
            }).done;
            const outFrames = decodeGrayFrames(flashOut, 64, 64);
            const whiteCount = outFrames.filter((f) => readCenterLuma(f, 64, 64) > 200).length;
            assert.equal(
              whiteCount,
              cfrCase.expectedWhite,
              `Round-19 P1-1 (${cfrCase.fps}fps): MUST retain all ${cfrCase.expectedWhite} periodic white frames without AVTB round=down drops (got ${whiteCount}/${outFrames.length})`,
            );
          }

          // 3) P1-4: Existing raw.mp4 alongside win-parts with confirmed part-000 + unconfirmed non-empty part-001
          // MUST propagate partial: true so staging is quarantined instead of deleted.
          const p14Dir = join(workDir, "p14-raw-and-parts");
          const p14PartsDir = join(p14Dir, WINDOWS_RECORDING_PARTS_DIR);
          await mkdir(p14PartsDir, { recursive: true });
          const sampleVid = await readFile(join(workDir, "white-30fps.mp4"));
          const p14RawPath = join(p14Dir, "raw.mp4");
          await writeFile(p14RawPath, sampleVid);
          await writeFile(join(p14PartsDir, "part-000.mp4"), sampleVid);
          await writeFile(join(p14PartsDir, "part-001.mp4"), sampleVid);
          await writeFile(
            join(p14PartsDir, WINDOWS_RECORDING_PARTS_META_FILE),
            JSON.stringify({
              expectedSegmentCount: 1,
              expectedDurationMs: 1_000,
              confirmedParts: ["part-000.mp4"],
            }),
            "utf8",
          );
          const p14Res = await backend.recoverRecording(
            p14RawPath,
            join(p14Dir, "recovered.mp4"),
            join(p14Dir, "poster.jpg"),
          );
          assert.equal(p14Res.ok, true);
          assert.equal(p14Res.recovered, true);
          assert.equal(
            p14Res.partial,
            true,
            "Round-19 P1-4: Recovering raw.mp4 with unconfirmed non-empty sibling part-001.mp4 MUST report partial: true",
          );
        }

        // 4) P1-2: Cancelling resume (via pause) while first-frame metadata write is blocked MUST NOT
        // confirm part-001.mp4 or include it in confirmedParts / final stop concat.
        {
          const p12Dir = join(workDir, "p12-resume-cancel");
          const p12PartsDir = join(p12Dir, WINDOWS_RECORDING_PARTS_DIR);
          const p12Children: MockChildHandle[] = [];
          let blockSecondConfirm = false;
          let secondConfirmEntered!: () => void;
          const secondConfirmGate = new Promise<void>((r) => {
            secondConfirmEntered = r;
          });
          let releaseSecondConfirm!: () => void;
          const secondConfirmRelease = new Promise<void>((r) => {
            releaseSecondConfirm = r;
          });
          const concatArgsSeen: string[][] = [];

          const p12Backend = new WindowsFfmpegRecordingBackend({
            platform: "win32",
            ffmpegPath: "/fake/ffmpeg.exe",
            ffprobePath: "/fake/ffprobe.exe",
            startupTimeoutMs: 5_000,
            searchOptions: { isExecutable: () => true },
            resolveCaptureGeometry: async () => ({
              logicalRect: { x: 0, y: 0, width: 640, height: 360 },
              physicalRect: { x: 0, y: 0, width: 640, height: 360 },
            }),
            writeMetaFile: async (filePath, data) => {
              if (
                blockSecondConfirm &&
                data.includes("part-001.mp4") &&
                data.includes('"confirmedParts":["part-000.mp4","part-001.mp4"]')
              ) {
                blockSecondConfirm = false;
                secondConfirmEntered();
                await secondConfirmRelease;
              }
              await writeFile(filePath, data, "utf8");
            },
            spawnProcess: ((_bin: string, args: readonly string[]) => {
              const mock = createMockChild();
              const idx = p12Children.length;
              p12Children.push(mock);
              if (idx === 1) {
                mock.child.kill = (() => {
                  queueMicrotask(() => mock.emitClose(1));
                  return true;
                }) as unknown as ChildProcess["kill"];
              }
              queueMicrotask(async () => {
                const outArg = args[args.length - 1];
                if (outArg?.endsWith(".mp4")) {
                  await writeFile(outArg, Buffer.from(`SEG_${idx}_BYTES`));
                }
                mock.emitSpawn();
                mock.emitProgress("frame=5\nout_time_us=100000\nprogress=continue\n");
              });
              return mock.child;
            }) as unknown as typeof spawn,
            execCommand: async (_bin, args) => {
              concatArgsSeen.push([...args]);
              return { stdout: "", stderr: "", exitCode: 0 };
            },
          });

          const p12Handle = await p12Backend.startRecording({
            sessionId: "r19-p12",
            outputPath: join(p12Dir, "raw.mp4"),
            posterPath: join(p12Dir, "poster.jpg"),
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
          const p12Events: RecordHelperEvent[] = [];
          p12Handle.onEvent((ev) => p12Events.push(ev));

          const pause1P = p12Handle.sendCommand({ type: "pause" });
          await new Promise((r) => setTimeout(r, 15));
          p12Children[0]!.emitClose(0);
          await pause1P;

          blockSecondConfirm = true;
          const resumeP = p12Handle.sendCommand({ type: "resume" });
          await secondConfirmGate;

          // Trigger display-change pause while part-001 confirmation metadata write is blocked
          const pause2P = p12Handle.sendCommand({ type: "pause" });
          await new Promise((r) => setTimeout(r, 15));
          releaseSecondConfirm();

          await assert.rejects(() => resumeP, /录屏已取消/);
          await pause2P;
          assert.equal(
            p12Events.some((e) => e.type === "resumed"),
            false,
            "Round-19 P1-2: Aborted resume MUST NEVER emit resumed",
          );
          const metaAfterCancel = JSON.parse(
            await readFile(join(p12PartsDir, WINDOWS_RECORDING_PARTS_META_FILE), "utf8"),
          ) as { confirmedParts?: string[]; unconfirmedParts?: string[] };
          assert.deepEqual(
            metaAfterCancel.confirmedParts,
            ["part-000.mp4"],
            "Round-19 P1-2: Cancelled part-001.mp4 MUST NOT be in confirmedParts",
          );
          assert.equal(
            existsSync(join(p12PartsDir, "part-001.mp4")),
            false,
            "Round-19 P1-2: Cancelled part-001.mp4 MUST be removed or isolated",
          );
          await p12Handle.sendCommand({ type: "abort" });
        }

        // 5) P1-3: Initial segment metadata failure (ENOSPC/EACCES) AND child crash during confirmation
        // MUST reject startRecording() without emitting `started` while preserving non-empty media.
        if (process.platform !== "win32") {
          const p13FailDir = join(workDir, "p13-meta-fail");
          const p13FailPartsDir = join(p13FailDir, WINDOWS_RECORDING_PARTS_DIR);
          let failMeta = false;
          const p13FailBackend = new WindowsFfmpegRecordingBackend({
            platform: "win32",
            ffmpegPath: "/fake/ffmpeg.exe",
            ffprobePath: "/fake/ffprobe.exe",
            startupTimeoutMs: 5_000,
            searchOptions: { isExecutable: () => true },
            resolveCaptureGeometry: async () => ({
              logicalRect: { x: 0, y: 0, width: 640, height: 360 },
              physicalRect: { x: 0, y: 0, width: 640, height: 360 },
            }),
            writeMetaFile: async (filePath, data) => {
              if (failMeta) {
                throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
              }
              await writeFile(filePath, data, "utf8");
            },
            spawnProcess: ((_bin: string, args: readonly string[]) => {
              const mock = createMockChild();
              mock.child.kill = (() => {
                queueMicrotask(() => mock.emitClose(1));
                return true;
              }) as unknown as ChildProcess["kill"];
              queueMicrotask(async () => {
                const outArg = args[args.length - 1];
                if (outArg?.endsWith(".mp4")) {
                  await writeFile(outArg, Buffer.from("NON_EMPTY_PART_000"));
                }
                chmodSync(p13FailPartsDir, 0o555);
                failMeta = true;
                mock.emitSpawn();
                mock.emitProgress("frame=5\nout_time_us=100000\nprogress=continue\n");
              });
              return mock.child;
            }) as unknown as typeof spawn,
          });
          try {
            let rejectedErr: unknown = null;
            try {
              await p13FailBackend.startRecording({
                sessionId: "r19-p13-fail",
                outputPath: join(p13FailDir, "raw.mp4"),
                posterPath: join(p13FailDir, "poster.jpg"),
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
            } catch (err) {
              rejectedErr = err;
            }
            assert.ok(
              rejectedErr instanceof Error,
              "Round-19 P1-3: startRecording MUST reject on metadata ENOSPC",
            );
            assert.match(rejectedErr.message, /无法持久化已确认录屏分段元数据/);
            assert.equal(
              (rejectedErr as { preserveStaging?: boolean }).preserveStaging,
              true,
              "Round-19 P1-3: Rejected startRecording with non-empty part-000.mp4 MUST set preserveStaging: true",
            );
            assert.equal(
              existsSync(join(p13FailPartsDir, "part-000.mp4")),
              true,
              "Round-19 P1-3: Non-empty part-000.mp4 MUST be preserved for recovery",
            );
          } finally {
            chmodSync(p13FailPartsDir, 0o755);
          }
        }

        // Child crashes while first-segment confirmation metadata write is in flight -> MUST reject, never emit started
        {
          const p13CrashDir = join(workDir, "p13-mid-confirm-crash");
          const p13CrashPartsDir = join(p13CrashDir, WINDOWS_RECORDING_PARTS_DIR);
          let crashMock!: MockChildHandle;
          let confirmStarted!: () => void;
          const confirmStartedGate = new Promise<void>((r) => {
            confirmStarted = r;
          });
          let releaseConfirm!: () => void;
          const releaseConfirmGate = new Promise<void>((r) => {
            releaseConfirm = r;
          });
          let blockedOnce = false;
          const p13CrashBackend = new WindowsFfmpegRecordingBackend({
            platform: "win32",
            ffmpegPath: "/fake/ffmpeg.exe",
            ffprobePath: "/fake/ffprobe.exe",
            startupTimeoutMs: 5_000,
            searchOptions: { isExecutable: () => true },
            resolveCaptureGeometry: async () => ({
              logicalRect: { x: 0, y: 0, width: 640, height: 360 },
              physicalRect: { x: 0, y: 0, width: 640, height: 360 },
            }),
            writeMetaFile: async (filePath, data) => {
              if (!blockedOnce && data.includes("part-000.mp4")) {
                blockedOnce = true;
                confirmStarted();
                await releaseConfirmGate;
              }
              await writeFile(filePath, data, "utf8");
            },
            spawnProcess: ((_bin: string, args: readonly string[]) => {
              crashMock = createMockChild();
              queueMicrotask(async () => {
                const outArg = args[args.length - 1];
                if (outArg?.endsWith(".mp4")) {
                  await writeFile(outArg, Buffer.from("MID_CONFIRM_CRASH_BYTES"));
                }
                crashMock.emitSpawn();
                crashMock.emitProgress("frame=5\nout_time_us=100000\nprogress=continue\n");
              });
              return crashMock.child;
            }) as unknown as typeof spawn,
          });
          const startP = p13CrashBackend.startRecording({
            sessionId: "r19-p13-crash",
            outputPath: join(p13CrashDir, "raw.mp4"),
            posterPath: join(p13CrashDir, "poster.jpg"),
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
          await confirmStartedGate;
          crashMock.emitClose(1);
          releaseConfirm();
          await assert.rejects(() => startP, /ffmpeg 启动失败/);
          const crashMeta = JSON.parse(
            await readFile(join(p13CrashPartsDir, WINDOWS_RECORDING_PARTS_META_FILE), "utf8"),
          ) as { confirmedParts?: string[]; abnormalStop?: boolean };
          assert.deepEqual(
            crashMeta.confirmedParts,
            [],
            "Round-19 P1-3: Crashed segment during confirmation MUST NOT remain in confirmedParts",
          );
          assert.equal(
            crashMeta.abnormalStop,
            true,
            "Round-19 P1-3: Crashed segment with non-empty media MUST preserve abnormalStop: true",
          );
        }
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    },
  );

  it(
    "closes Round-20 trailing-segment GIF/PR redaction, cancelled-resume timing, error-branch preservation & unreadable win-parts guard (P0-1, P1-2..P1-4)",
    { timeout: 30_000 },
    async () => {
      const workDir = await mkdtemp(join(tmpdir(), "snap-r20-win-"));
      try {
        // 1) P0-1: Real FFmpeg trailing 1ms redaction MUST survive GIF 10fps & PR 15fps downsampling
        if (LOCAL_FFMPEG && LOCAL_FFPROBE) {
          const backend = new WindowsFfmpegRecordingBackend({
            platform: "win32",
            ffmpegPath: LOCAL_FFMPEG,
            ffprobePath: LOCAL_FFPROBE,
          });
          const decodeGrayFrames = (mediaPath: string, width: number, height: number): Buffer[] => {
            const raw = execFileSync(
              LOCAL_FFMPEG,
              [
                "-v",
                "error",
                "-i",
                mediaPath,
                "-vsync",
                "0",
                "-f",
                "rawvideo",
                "-pix_fmt",
                "gray",
                "-",
              ],
              { maxBuffer: 64 * 1024 * 1024 },
            );
            const frameSize = width * height;
            const frames: Buffer[] = [];
            for (let offset = 0; offset + frameSize <= raw.length; offset += frameSize) {
              frames.push(raw.subarray(offset, offset + frameSize));
            }
            return frames;
          };

          for (const srcFps of [30, 60] as const) {
            const whiteSrc = join(workDir, `r20-white-${srcFps}fps.mp4`);
            execFileSync(LOCAL_FFMPEG, [
              "-y",
              "-v",
              "error",
              "-f",
              "lavfi",
              "-i",
              `color=c=white:s=160x120:r=${srcFps}:d=1`,
              "-c:v",
              "libx264",
              "-pix_fmt",
              "yuv420p",
              whiteSrc,
            ]);

            const gifOut = join(workDir, `r20-tail-${srcFps}fps.gif`);
            await backend.startTranscode({
              inputPath: whiteSrc,
              outputPath: gifOut,
              format: "gif-compact",
              gifFps: 10,
              gifMaxWidth: 160,
              clips: [
                { id: "c0", sourceStartMs: 0, sourceEndMs: 299, speed: 1, mute: true },
                { id: "c1", sourceStartMs: 299, sourceEndMs: 300, speed: 1, mute: true },
              ],
              effects: [
                {
                  id: "red-tail",
                  kind: "redact",
                  clipId: "c1",
                  sourceStartMs: 299,
                  sourceEndMs: 300,
                  enabled: true,
                  origin: "manual",
                  rect: { x: 0.2, y: 0.2, width: 0.6, height: 0.6 },
                  mode: "solid",
                  intensity: 1,
                },
              ],
            }).done;

            const gifFrames = decodeGrayFrames(gifOut, 160, 120);
            assert.ok(gifFrames.length >= 3, `Expected >= 3 GIF frames, got ${gifFrames.length}`);
            const firstLuma = readCenterLuma(gifFrames[0]!, 160, 120);
            const lastLuma = readCenterLuma(gifFrames.at(-1)!, 160, 120);
            assert.ok(firstLuma > 200, `${srcFps}fps GIF frame 0 should stay white (${firstLuma})`);
            assert.ok(
              lastLuma < 40,
              `Round-20 P0-1 (${srcFps}fps [0,299)+[299,300) -> 10fps GIF): last retained frame MUST be redacted (luma=${lastLuma})`,
            );

            if (srcFps === 30) {
              const prOut = join(workDir, "r20-tail-pr15.mp4");
              await backend.startTranscode({
                inputPath: whiteSrc,
                outputPath: prOut,
                format: "mp4-pr-10mb",
                prMaxBytes: 30_000,
                clips: [
                  { id: "c0", sourceStartMs: 0, sourceEndMs: 999, speed: 1, mute: true },
                  { id: "c1", sourceStartMs: 999, sourceEndMs: 1_000, speed: 1, mute: true },
                ],
                effects: [
                  {
                    id: "red-pr-tail",
                    kind: "redact",
                    clipId: "c1",
                    sourceStartMs: 999,
                    sourceEndMs: 1_000,
                    enabled: true,
                    origin: "manual",
                    rect: { x: 0.2, y: 0.2, width: 0.6, height: 0.6 },
                    mode: "solid",
                    intensity: 1,
                  },
                ],
              }).done;
              const prFrames = decodeGrayFrames(prOut, 160, 120);
              assert.ok(prFrames.length >= 10, `Expected PR frames, got ${prFrames.length}`);
              const prLastLuma = readCenterLuma(prFrames.at(-1)!, 160, 120);
              assert.ok(
                prLastLuma < 40,
                `Round-20 P0-1 (30fps [0,999)+[999,1000) -> PR 15fps): last retained frame MUST be redacted (luma=${prLastLuma})`,
              );
            }
          }
        }

        // Also assert filter projection for long 600s PR 10MB 15fps case (`[0,599999)+[599999,600000)`)
        const longPrBuilt = buildWindowsTranscodeArgs(
          {
            inputPath: "/in.mp4",
            outputPath: "/out.mp4",
            format: "mp4-pr-10mb",
            clips: [
              { id: "c0", sourceStartMs: 0, sourceEndMs: 599_999, speed: 1, mute: true },
              { id: "c1", sourceStartMs: 599_999, sourceEndMs: 600_000, speed: 1, mute: true },
            ],
            effects: [
              {
                id: "red-long-pr",
                kind: "redact",
                clipId: "c1",
                sourceStartMs: 599_999,
                sourceEndMs: 600_000,
                enabled: true,
                origin: "manual",
                rect: { x: 0.2, y: 0.2, width: 0.6, height: 0.6 },
                mode: "solid",
                intensity: 1,
              },
            ],
          },
          {
            durationMs: 600_000,
            width: 1280,
            height: 720,
            fps: 30,
            codec: "h264",
            hasAudio: false,
            sizeBytes: 1,
          },
        );
        const longFilterComplex =
          longPrBuilt.args[longPrBuilt.args.indexOf("-filter_complex") + 1] ?? "";
        assert.equal(longPrBuilt.prPlan?.maxFps, 15);
        assert.match(
          longFilterComplex,
          /v0_red0/,
          "Round-20 P0-1: 600s PR 15fps trailing 1ms redaction MUST project into retained frame of clip 0",
        );

        // 2) P1-2: Cancelled resume after emitting progress MUST NOT inflate expectedDurationMs or emit meter
        {
          const r20P2Dir = join(workDir, "r20-p1-2-resume-cancel");
          const r20P2Parts = join(r20P2Dir, WINDOWS_RECORDING_PARTS_DIR);
          const mocks: MockChildHandle[] = [];
          let resumeConfirmBlocked!: () => void;
          const resumeConfirmBlockedGate = new Promise<void>((r) => {
            resumeConfirmBlocked = r;
          });
          let releaseResumeConfirm!: () => void;
          const releaseResumeConfirmGate = new Promise<void>((r) => {
            releaseResumeConfirm = r;
          });
          let blockedPart1 = false;
          const p2Backend = new WindowsFfmpegRecordingBackend({
            platform: "win32",
            ffmpegPath: "/fake/ffmpeg.exe",
            ffprobePath: "/fake/ffprobe.exe",
            startupTimeoutMs: 5_000,
            searchOptions: { isExecutable: () => true },
            resolveCaptureGeometry: async () => ({
              logicalRect: { x: 0, y: 0, width: 640, height: 360 },
              physicalRect: { x: 0, y: 0, width: 640, height: 360 },
            }),
            writeMetaFile: async (filePath, data) => {
              if (!blockedPart1 && data.includes("part-001.mp4")) {
                blockedPart1 = true;
                resumeConfirmBlocked();
                await releaseResumeConfirmGate;
              }
              await writeFile(filePath, data, "utf8");
            },
            execCommand: async (binary, args) => {
              if (binary === "/fake/ffprobe.exe") {
                return {
                  stdout: JSON.stringify({
                    format: { duration: "1.0", size: "1024" },
                    streams: [
                      {
                        codec_type: "video",
                        codec_name: "h264",
                        width: 640,
                        height: 360,
                        avg_frame_rate: "30/1",
                        nb_read_packets: "30",
                      },
                    ],
                  }),
                  stderr: "",
                  exitCode: 0,
                };
              }
              const outArg = args.at(-1);
              if (outArg && (outArg.endsWith(".mp4") || outArg.endsWith(".jpg"))) {
                await writeFile(outArg, Buffer.alloc(512, 0x44));
              }
              return { stdout: "", stderr: "", exitCode: 0 };
            },
            spawnProcess: ((_bin: string, args: readonly string[]) => {
              const mock = createMockChild();
              mocks.push(mock);
              mock.child.kill = (() => {
                queueMicrotask(() => mock.emitClose(1));
                return true;
              }) as unknown as ChildProcess["kill"];
              queueMicrotask(async () => {
                const outArg = args.at(-1);
                if (outArg?.endsWith(".mp4")) {
                  await writeFile(outArg, Buffer.alloc(1024, 0x33));
                }
                mock.emitSpawn();
                mock.emitProgress(
                  "frame=30\nout_time_us=1000000\ntotal_size=4096\nprogress=continue\n",
                );
              });
              return mock.child;
            }) as unknown as typeof spawn,
          });
          const handle = await p2Backend.startRecording({
            sessionId: "r20-p1-2",
            outputPath: join(r20P2Dir, "raw.mp4"),
            posterPath: join(r20P2Dir, "poster.jpg"),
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
          const events: RecordHelperEvent[] = [];
          handle.onEvent((ev) => events.push(ev));

          const pauseP = handle.sendCommand({ type: "pause" });
          await new Promise((r) => setTimeout(r, 15));
          mocks[0]!.emitClose(0);
          await pauseP;

          const metersBeforeResume = events.filter((e) => e.type === "meter").length;
          const resumeP = handle.sendCommand({ type: "resume" });
          await resumeConfirmBlockedGate;
          assert.equal(
            events.filter((e) => e.type === "meter").length,
            metersBeforeResume,
            "Round-20 P1-2: Unconfirmed resume MUST NOT emit meter events",
          );
          const stopP = handle.sendCommand({ type: "stop" });
          releaseResumeConfirm();
          await assert.rejects(() => resumeP, /录屏已取消/);
          await stopP;
          assert.equal(
            events.some((e) => e.type === "stopped"),
            true,
            "Round-20 P1-2: Healthy part-000.mp4 MUST save cleanly instead of failing segment_incomplete",
          );
          assert.equal(
            events.some((e) => e.type === "error"),
            false,
            `Round-20 P1-2: Unexpected errors: ${JSON.stringify(events.filter((e) => e.type === "error"))}`,
          );
          assert.equal(existsSync(join(r20P2Parts, "part-001.mp4")), false);
        }

        // 3) P1-3: Child `error` during initial confirmation MUST preserve non-empty media & set preserveStaging
        {
          const r20P3Dir = join(workDir, "r20-p1-3-error-confirm");
          const r20P3Parts = join(r20P3Dir, WINDOWS_RECORDING_PARTS_DIR);
          let errMock!: MockChildHandle;
          let enteredConfirm!: () => void;
          const enteredConfirmGate = new Promise<void>((r) => {
            enteredConfirm = r;
          });
          let releaseConfirm!: () => void;
          const releaseConfirmGate = new Promise<void>((r) => {
            releaseConfirm = r;
          });
          let blockedOnce = false;
          const p3Backend = new WindowsFfmpegRecordingBackend({
            platform: "win32",
            ffmpegPath: "/fake/ffmpeg.exe",
            ffprobePath: "/fake/ffprobe.exe",
            startupTimeoutMs: 5_000,
            searchOptions: { isExecutable: () => true },
            resolveCaptureGeometry: async () => ({
              logicalRect: { x: 0, y: 0, width: 640, height: 360 },
              physicalRect: { x: 0, y: 0, width: 640, height: 360 },
            }),
            writeMetaFile: async (filePath, data) => {
              if (!blockedOnce && data.includes("part-000.mp4")) {
                blockedOnce = true;
                enteredConfirm();
                await releaseConfirmGate;
              }
              await writeFile(filePath, data, "utf8");
            },
            spawnProcess: ((_bin: string, args: readonly string[]) => {
              errMock = createMockChild();
              queueMicrotask(async () => {
                const outArg = args.at(-1);
                if (outArg?.endsWith(".mp4")) {
                  await writeFile(outArg, Buffer.from("NON_EMPTY_ERROR_BRANCH_MEDIA"));
                }
                errMock.emitSpawn();
                errMock.emitProgress("frame=5\nout_time_us=100000\nprogress=continue\n");
              });
              return errMock.child;
            }) as unknown as typeof spawn,
          });
          const startP = p3Backend.startRecording({
            sessionId: "r20-p1-3",
            outputPath: join(r20P3Dir, "raw.mp4"),
            posterPath: join(r20P3Dir, "poster.jpg"),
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
          await enteredConfirmGate;
          errMock.child.emit("error", new Error("synthetic spawn stream error"));
          errMock.emitClose(1);
          releaseConfirm();
          let errCaught: unknown = null;
          try {
            await startP;
          } catch (err) {
            errCaught = err;
          }
          assert.ok(errCaught instanceof Error);
          assert.equal(
            (errCaught as { preserveStaging?: boolean }).preserveStaging,
            true,
            "Round-20 P1-3: error branch with non-empty part-000.mp4 MUST set preserveStaging: true",
          );
          assert.equal(
            existsSync(join(r20P3Parts, "part-000.mp4")),
            true,
            "Round-20 P1-3: error branch MUST NOT delete non-empty part-000.mp4",
          );
          const errMeta = JSON.parse(
            await readFile(join(r20P3Parts, WINDOWS_RECORDING_PARTS_META_FILE), "utf8"),
          ) as { confirmedParts?: string[]; abnormalStop?: boolean };
          assert.deepEqual(errMeta.confirmedParts, []);
          assert.equal(errMeta.abnormalStop, true);
        }

        // 4) P1-4: Unreadable sibling win-parts dir while raw.mp4 exists MUST mark partial: true
        if (process.platform !== "win32") {
          const r20P4Dir = join(workDir, "r20-p1-4-unreadable-parts");
          const r20P4Parts = join(r20P4Dir, WINDOWS_RECORDING_PARTS_DIR);
          await mkdir(r20P4Parts, { recursive: true });
          await writeFile(join(r20P4Dir, "raw.mp4"), Buffer.alloc(1024, 0x55));
          await writeFile(join(r20P4Parts, "part-000.mp4"), Buffer.alloc(1024, 0x55));
          await writeFile(join(r20P4Parts, "part-001.mp4"), Buffer.alloc(1024, 0x66));
          chmodSync(r20P4Parts, 0o000);
          try {
            const p4Backend = new WindowsFfmpegRecordingBackend({
              platform: "win32",
              ffmpegPath: "/fake/ffmpeg.exe",
              ffprobePath: "/fake/ffprobe.exe",
              searchOptions: { isExecutable: () => true },
              execCommand: async (binary, args) => {
                if (binary === "/fake/ffprobe.exe") {
                  return {
                    stdout: JSON.stringify({
                      format: { duration: "1.0", size: "1024" },
                      streams: [
                        {
                          codec_type: "video",
                          codec_name: "h264",
                          width: 640,
                          height: 360,
                          avg_frame_rate: "30/1",
                          nb_read_packets: "30",
                        },
                      ],
                    }),
                    stderr: "",
                    exitCode: 0,
                  };
                }
                const outArg = args.at(-1);
                if (outArg && (outArg.endsWith(".mp4") || outArg.endsWith(".jpg"))) {
                  await writeFile(outArg, Buffer.alloc(512, 0x77));
                }
                return { stdout: "", stderr: "", exitCode: 0 };
              },
            });
            const recRes = await p4Backend.recoverRecording(
              join(r20P4Dir, "raw.mp4"),
              join(r20P4Dir, "recovered.mp4"),
              join(r20P4Dir, "poster.jpg"),
            );
            assert.equal(recRes.ok, true);
            assert.equal(recRes.recovered, true);
            assert.equal(
              recRes.partial,
              true,
              "Round-20 P1-4: Unreadable sibling win-parts MUST return partial: true so staging is preserved",
            );
          } finally {
            chmodSync(r20P4Parts, 0o755);
          }
        }
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    },
  );
});
