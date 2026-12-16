import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { listFfmpegSearchPaths, resolveFfmpegBinaryPath } from "./ffmpeg-path";
import {
  WindowsFfmpegRecordingBackend,
  buildWindowsRecordArgs,
  buildWindowsTranscodeArgs,
  computePcm16RmsPeaks,
  findLoopbackAudioDevice,
  parseDirectShowDevices,
  parseFfmpegProgressBlock,
} from "./windows-ffmpeg-backend";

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
});

describe("WindowsFfmpegRecordingBackend parsers & builders", () => {
  it("parses modern and legacy DirectShow audio device lists and identifies loopback devices", () => {
    const modernStderr = [
      `[dshow @ 000001] "Integrated Webcam" (video)`,
      `[dshow @ 000001]   Alternative name "@device_pnp_video_1"`,
      `[dshow @ 000001] "Microphone Array (Realtek Audio)" (audio)`,
      `[dshow @ 000001]   Alternative name "@device_cm_mic_1"`,
      `[dshow @ 000001] "Stereo Mix (Realtek Audio)" (audio)`,
      `[dshow @ 000001]   Alternative name "@device_cm_loopback_1"`,
    ].join("\r\n");

    const parsed = parseDirectShowDevices(modernStderr);
    assert.equal(parsed.inputs.length, 2);
    assert.equal(parsed.inputs[0]?.id, "@device_cm_mic_1");
    assert.equal(parsed.inputs[0]?.name, "Microphone Array (Realtek Audio)");
    assert.equal(parsed.inputs[0]?.isDefault, true);
    assert.equal(parsed.inputs[0]?.isBuiltIn, true);
    assert.equal(findLoopbackAudioDevice(parsed)?.id, "@device_cm_loopback_1");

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
    // First half silent, second half loud square wave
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

  it("builds gdigrab recording args with even dimensions, cursor toggle, and mixed audio", () => {
    const { args, width, height } = buildWindowsRecordArgs({
      physicalRect: { x: 100, y: 200, width: 1281, height: 721 },
      fps: 60,
      hideSystemCursor: true,
      outputPath: "C:\\temp\\part-000.mp4",
      maxWidth: 3840,
      maxHeight: 2160,
      audioDeviceNames: ["Mic A", "Stereo Mix"],
    });

    assert.equal(width % 2, 0);
    assert.equal(height % 2, 0);
    assert.ok(args.includes("gdigrab"));
    assert.ok(args.includes("-draw_mouse"));
    assert.equal(args[args.indexOf("-draw_mouse") + 1], "0");
    assert.ok(args.includes("audio=Mic A"));
    assert.ok(args.includes("audio=Stereo Mix"));
    assert.ok(args.some((a) => a.includes("amix=inputs=2")));
    assert.ok(args.includes("+frag_keyframe+empty_moov+default_base_moof"));
  });

  it("builds transcode args for faststart remux, multi-clip PR <10MB with redactions, and GIF palette", () => {
    const source = {
      durationMs: 10_000,
      width: 1920,
      height: 1080,
      fps: 30,
      codec: "h264",
      hasAudio: true,
      sizeBytes: 15_000_000,
    };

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
        ],
      },
      source,
    );
    assert.equal(pr.expectedDurationMs, 6000);
    const fcIndex = pr.args.indexOf("-filter_complex");
    assert.ok(fcIndex >= 0);
    const fc = pr.args[fcIndex + 1] ?? "";
    assert.ok(fc.includes("concat=n=2:v=1:a=1"));
    assert.ok(fc.includes("volume=0"));
    assert.ok(fc.includes("fade=t=in"));
    assert.ok(fc.includes("drawbox="));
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

  it("degrades gracefully when ffmpeg is missing on Windows", async () => {
    const backend = new WindowsFfmpegRecordingBackend({
      platform: "win32",
      searchOptions: {
        env: { PATH: "" },
        resourcesPath: null,
        isExecutable: () => false,
      },
    });

    assert.equal(backend.isAvailable(), false);
    assert.ok(backend.getUnavailableReason().includes("ffmpeg"));
    const frame = await backend.extractFrame("a.mp4", 1000, "out.png");
    assert.equal(frame.ok, false);
    const recovered = await backend.recoverRecording("bad.mp4", "ok.mp4", "p.jpg");
    assert.equal(recovered.ok, false);
    const preview = await backend.getTimelinePreview("a.mp4");
    assert.equal(preview.ok, false);
  });
});
