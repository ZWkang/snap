import assert from "node:assert/strict";
import type { ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { parseVideoTelemetryJsonl } from "@snap/core";
import type { RecordHelperEvent } from "../backend";
import { WindowsFfmpegRecordingBackend } from "../windows-ffmpeg-backend";
import {
  SNAP_WIN32_INPUT_MONITOR_CSHARP_SOURCE,
  WINDOWS_INPUT_MONITOR_SCRIPT,
  computeWin32InputMonitorSourceHash,
  createDefaultWindowsKeystrokeMonitorSpawner,
  formatWindowsKeyEvent,
  parseWindowsInputMonitorLine,
  resolveWin32InputMonitorCacheDllPath,
  startWindowsInputMonitor,
  type WindowsInputMonitorEvent,
  type WindowsKeystrokeMonitorSpawnOptions,
} from "./keystroke-monitor";

interface MockProcessHandle {
  readonly child: ChildProcess;
  readonly stdin: PassThrough;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  stdinEnded: boolean;
  killCalls: Array<NodeJS.Signals | number | undefined>;
  emitSpawn(): void;
  emitClose(code: number | null, signal?: NodeJS.Signals | null): void;
}

function createMockProcess(options?: {
  readonly closeOnStdinEnd?: boolean;
  readonly closeOnKill?: boolean;
  readonly killReturnValue?: boolean;
}): MockProcessHandle {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let closed = false;

  const handle: MockProcessHandle = {
    child: emitter as unknown as ChildProcess,
    stdin,
    stdout,
    stderr,
    stdinEnded: false,
    killCalls: [],
    emitSpawn(): void {
      emitter.emit("spawn");
    },
    emitClose(code: number | null, signal: NodeJS.Signals | null = null): void {
      if (closed) return;
      closed = true;
      (emitter as unknown as { exitCode: number | null }).exitCode = code;
      (emitter as unknown as { signalCode: NodeJS.Signals | null }).signalCode = signal;
      stdout.end();
      stderr.end();
      emitter.emit("exit", code, signal);
      emitter.emit("close", code, signal);
    },
  };

  Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    pid: 4242,
    exitCode: null,
    signalCode: null,
    killed: false,
    kill(signal?: NodeJS.Signals | number): boolean {
      handle.killCalls.push(signal);
      if (options?.killReturnValue === false) {
        return false;
      }
      (emitter as unknown as { killed: boolean }).killed = true;
      if (options?.closeOnKill !== false) {
        queueMicrotask(() => handle.emitClose(null, "SIGKILL"));
      }
      return true;
    },
  });

  stdin.on("finish", () => {
    handle.stdinEnded = true;
    if (options?.closeOnStdinEnd) {
      queueMicrotask(() => handle.emitClose(0, null));
    }
  });

  return handle;
}

describe("Windows keystroke & click monitor", () => {
  it("formats Windows shortcuts, special keys, printable keys, and skips bare modifiers", () => {
    // Bare modifiers must be ignored
    for (const vk of [0x10, 0x11, 0x12, 0x5b, 0x5c, 0xa0, 0xa1, 0xa2, 0xa3, 0xa4, 0xa5]) {
      assert.equal(formatWindowsKeyEvent({ vkCode: vk, ctrl: true }), null);
    }

    assert.deepEqual(formatWindowsKeyEvent({ vkCode: 0x43, ctrl: true, char: "\x03" }), {
      key: "Ctrl+C",
      isShortcut: true,
    });
    assert.deepEqual(formatWindowsKeyEvent({ vkCode: 0x09, alt: true }), {
      key: "Alt+Tab",
      isShortcut: true,
    });
    assert.deepEqual(formatWindowsKeyEvent({ vkCode: 0x53, win: true, shift: true }), {
      key: "Shift+Win+S",
      isShortcut: true,
    });
    assert.deepEqual(formatWindowsKeyEvent({ vkCode: 0x0d }), {
      key: "Enter",
      isShortcut: true,
    });
    assert.deepEqual(formatWindowsKeyEvent({ vkCode: 0x1b }), {
      key: "Esc",
      isShortcut: true,
    });
    assert.deepEqual(formatWindowsKeyEvent({ vkCode: 0x26 }), {
      key: "↑",
      isShortcut: true,
    });
    assert.deepEqual(formatWindowsKeyEvent({ vkCode: 0x74 }), {
      key: "F5",
      isShortcut: true,
    });
    assert.deepEqual(formatWindowsKeyEvent({ vkCode: 0x41, char: "a" }), {
      key: "A",
      isShortcut: false,
    });
    assert.deepEqual(formatWindowsKeyEvent({ vkCode: 0x31, shift: true, char: "!" }), {
      key: "!",
      isShortcut: false,
    });
    assert.deepEqual(formatWindowsKeyEvent({ vkCode: 0xbb, ctrl: true }), {
      key: "Ctrl+=",
      isShortcut: true,
    });
  });

  it("parses valid NDJSON key/click lines and ignores malformed input", () => {
    assert.deepEqual(
      parseWindowsInputMonitorLine('{"type":"key","key":"Ctrl+C","isShortcut":true}'),
      { type: "key", key: "Ctrl+C", isShortcut: true },
    );
    assert.deepEqual(
      parseWindowsInputMonitorLine('{"type":"click","x":123,"y":456,"button":"right"}'),
      { type: "click", x: 123, y: 456, button: "right" },
    );
    assert.deepEqual(
      parseWindowsInputMonitorLine('{"type":"click","x":10,"y":20,"button":"unknown"}'),
      { type: "click", x: 10, y: 20, button: "left" },
    );
    assert.equal(parseWindowsInputMonitorLine(""), null);
    assert.equal(parseWindowsInputMonitorLine("{bad json"), null);
    assert.equal(parseWindowsInputMonitorLine('{"type":"key","key":"   "}'), null);
    assert.equal(parseWindowsInputMonitorLine('{"type":"click","x":"10","y":20}'), null);
    assert.equal(parseWindowsInputMonitorLine('{"type":"other"}'), null);
  });

  it("hashes C# input monitor source deterministically and enforces DLL cache, password suppression, and stdin EOF orphan guard", () => {
    const hashA = computeWin32InputMonitorSourceHash();
    const hashB = computeWin32InputMonitorSourceHash();
    assert.equal(hashA, hashB);
    assert.match(hashA, /^[0-9a-f]{12}$/);
    assert.notEqual(
      computeWin32InputMonitorSourceHash("class A {}"),
      computeWin32InputMonitorSourceHash("class B {}"),
    );

    const trickyDir = "C:\\Users\\Alice [Work] & 'Test'\\Temp";
    const cachePath = resolveWin32InputMonitorCacheDllPath(trickyDir);
    assert.equal(cachePath, join(trickyDir, `snap-win32-input-${hashA}.dll`));

    // Verify PowerShell script safety & DLL caching
    assert.ok(WINDOWS_INPUT_MONITOR_SCRIPT.includes("$ErrorActionPreference = 'Stop'"));
    assert.ok(WINDOWS_INPUT_MONITOR_SCRIPT.includes("$dllPath = $env:SNAP_INPUT_CACHE_DLL"));
    assert.ok(
      WINDOWS_INPUT_MONITOR_SCRIPT.includes("Test-Path -LiteralPath $dllPath -PathType Leaf"),
    );
    assert.ok(
      WINDOWS_INPUT_MONITOR_SCRIPT.includes(
        "Move-Item -LiteralPath $tmpDll -Destination $dllPath -Force",
      ),
    );

    // Verify C# source has hooks, password field guards, and stdin EOF orphan guard
    assert.ok(SNAP_WIN32_INPUT_MONITOR_CSHARP_SOURCE.includes("WH_KEYBOARD_LL = 13"));
    assert.ok(SNAP_WIN32_INPUT_MONITOR_CSHARP_SOURCE.includes("WH_MOUSE_LL = 14"));
    assert.ok(SNAP_WIN32_INPUT_MONITOR_CSHARP_SOURCE.includes("EM_GETPASSWORDCHAR"));
    assert.ok(SNAP_WIN32_INPUT_MONITOR_CSHARP_SOURCE.includes("IsPassword"));
    assert.ok(
      SNAP_WIN32_INPUT_MONITOR_CSHARP_SOURCE.includes(
        "if (!hasPrimary && IsFocusedControlPassword())",
      ),
      "password guard must suppress all non-primary keys including Space/Backspace/Enter/arrows",
    );
    assert.equal(
      SNAP_WIN32_INPUT_MONITOR_CSHARP_SOURCE.includes(
        "if (!isShortcut && IsFocusedControlPassword())",
      ),
      false,
    );
    assert.ok(SNAP_WIN32_INPUT_MONITOR_CSHARP_SOURCE.includes("Console.In.Read()"));
    assert.ok(
      SNAP_WIN32_INPUT_MONITOR_CSHARP_SOURCE.includes("PostThreadMessage(mainThreadId, WM_QUIT"),
    );
    assert.equal(
      SNAP_WIN32_INPUT_MONITOR_CSHARP_SOURCE.includes("Application.ExitThread()"),
      false,
      "stdinGuard must not call wrong-thread no-op Application.ExitThread()",
    );
    assert.ok(
      SNAP_WIN32_INPUT_MONITOR_CSHARP_SOURCE.includes("if (!_stopping) Application.Run();"),
      "main thread must skip Application.Run() if stdin EOF arrived early",
    );

    // Verify default spawner passes env vars rather than interpolating paths
    const seenSpawn: Array<{ cmd: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];
    const spawner = createDefaultWindowsKeystrokeMonitorSpawner(
      ((cmd: string, args: readonly string[], opts?: { env?: NodeJS.ProcessEnv }) => {
        seenSpawn.push({ cmd, args, env: opts?.env });
        return createMockProcess().child;
      }) as unknown as typeof spawn,
      trickyDir,
    );
    spawner({ captureKeys: true, captureClicks: true });
    assert.equal(seenSpawn.length, 1);
    assert.equal(seenSpawn[0]!.cmd, "powershell.exe");
    assert.ok(seenSpawn[0]!.args.includes("-STA"));
    assert.ok(seenSpawn[0]!.args.includes("-EncodedCommand"));
    assert.equal(seenSpawn[0]!.env?.SNAP_INPUT_CACHE_DLL, cachePath);
    assert.equal(seenSpawn[0]!.env?.SNAP_CAPTURE_KEYS, "1");
    assert.equal(seenSpawn[0]!.env?.SNAP_CAPTURE_CLICKS, "1");
  });

  it("streams split NDJSON chunks cleanly and stops forwarding on stop()", () => {
    const proc = createMockProcess({ closeOnStdinEnd: true });
    const received: WindowsInputMonitorEvent[] = [];
    const handle = startWindowsInputMonitor(
      () => proc.child,
      { captureKeys: true, captureClicks: true },
      (ev) => received.push(ev),
    );

    proc.stdout.write('{"type":"key","key":"Ctrl+K","isSho');
    proc.stdout.write('rtcut":true}\n{"type":"click","x":150,"y":250,"button":"left"}\n');
    assert.equal(received.length, 2);
    assert.deepEqual(received[0], { type: "key", key: "Ctrl+K", isShortcut: true });
    assert.deepEqual(received[1], { type: "click", x: 150, y: 250, button: "left" });

    handle.stop();
    proc.stdout.write('{"type":"key","key":"Ctrl+Z","isShortcut":true}\n');
    assert.equal(received.length, 2);
  });

  it("records cursor samples without hideSystemCursor, filters events across pause/resume, emits live keystrokes, writes telemetry.jsonl, and cleans up monitor on stop/kill", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-win-keystroke-session-"));
    try {
      const ffmpegChildren: MockProcessHandle[] = [];
      let monitorMock: MockProcessHandle | null = null;
      const monitorSpawnOpts: WindowsKeystrokeMonitorSpawnOptions[] = [];

      const outputPath = join(workDir, "raw.mp4");
      const posterPath = join(workDir, "poster.jpg");
      const telemetryPath = join(workDir, "telemetry.jsonl");

      const backend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        gracefulStopTimeoutMs: 120,
        resolveCaptureGeometry: async () => ({
          logicalRect: { x: 100, y: 50, width: 500, height: 400 },
          physicalRect: { x: 200, y: 100, width: 1000, height: 800 },
        }),
        getCursorScreenPoint: () => ({ x: 350, y: 250 }),
        spawnProcess: ((_cmd: string, args: readonly string[]) => {
          const mock = createMockProcess({ closeOnStdinEnd: true });
          ffmpegChildren.push(mock);
          const partPath = args[args.length - 1]!;
          queueMicrotask(async () => {
            await mkdir(join(workDir, "win-parts"), { recursive: true });
            await writeFile(partPath, Buffer.from("fake-mp4-data"));
            mock.emitSpawn();
            mock.stdout.write("frame=15\nout_time_us=500000\nprogress=continue\n");
          });
          return mock.child;
        }) as unknown as typeof spawn,
        spawnKeystrokeMonitor: (opts) => {
          monitorSpawnOpts.push(opts);
          monitorMock = createMockProcess({ closeOnStdinEnd: true });
          return monitorMock.child;
        },
        execCommand: async (binary, args) => {
          if (binary.includes("ffprobe")) {
            const targetPath = args[args.length - 1] ?? "";
            const isFinal = targetPath.includes("raw.finalizing.mp4");
            return {
              stdout: JSON.stringify({
                format: { duration: isFinal ? "1.000" : "0.500", size: "1234" },
                streams: [
                  {
                    codec_type: "video",
                    codec_name: "h264",
                    width: 1000,
                    height: 800,
                    avg_frame_rate: "30/1",
                    nb_read_packets: isFinal ? "30" : "15",
                  },
                ],
              }),
              stderr: "",
              exitCode: 0,
            };
          }
          // Handle mux / poster / verify calls
          const outArg = args[args.length - 1]!;
          if (outArg.endsWith(".mp4") || outArg.endsWith(".jpg")) {
            await writeFile(outArg, Buffer.from("fake-media-output"));
          }
          return { stdout: "", stderr: "", exitCode: 0 };
        },
      });

      const session = await backend.startRecording({
        sessionId: "ks-session-1",
        outputPath,
        posterPath,
        telemetryPath,
        target: {
          kind: "region",
          displayId: 1,
          localRect: { x: 100, y: 50, width: 500, height: 400 },
          scaleFactor: 2,
        },
        excludeWindowIds: [],
        fps: 30,
        captureSystemAudio: false,
        captureMicrophone: false,
        microphoneDeviceId: null,
        maxWidth: 1920,
        maxHeight: 1080,
        hideSystemCursor: false,
        captureKeystrokes: true,
      });

      const events: RecordHelperEvent[] = [];
      session.onEvent((ev) => events.push(ev));

      assert.equal(monitorSpawnOpts.length, 1);
      assert.deepEqual(monitorSpawnOpts[0], { captureKeys: true, captureClicks: true });
      assert.ok(monitorMock);
      const monitor: MockProcessHandle = monitorMock;

      // Allow at least one cursor poll tick while hideSystemCursor is false
      await new Promise((resolve) => setTimeout(resolve, 60));

      // Active segment 1 at elapsedMs = 500
      monitor.stdout.write('{"type":"key","key":"Ctrl+C","isShortcut":true}\n');
      // In-bounds click at physical (700, 500) -> normalized (0.5, 0.5)
      monitor.stdout.write('{"type":"click","x":700,"y":500,"button":"left"}\n');
      // Out-of-bounds click at physical (50, 50) -> ignored
      monitor.stdout.write('{"type":"click","x":50,"y":50,"button":"right"}\n');

      await session.sendCommand({ type: "mark-highlight" });

      // Pause recording: keystrokes & clicks during pause MUST be dropped
      await session.sendCommand({ type: "pause" });
      monitor.stdout.write('{"type":"key","key":"Ctrl+P","isShortcut":true}\n');
      monitor.stdout.write('{"type":"click","x":700,"y":500,"button":"right"}\n');

      // Resume recording (segment 2 runs at base 500ms + 500ms = 1000ms)
      await session.sendCommand({ type: "resume" });
      monitor.stdout.write('{"type":"key","key":"Enter","isShortcut":true}\n');
      monitor.stdout.write('{"type":"click","x":450,"y":300,"button":"right"}\n');

      // Stop recording cleanly
      await session.sendCommand({ type: "stop" });
      await session.waitForExit();

      // Monitor stdin must have been ended cleanly (orphan guard)
      assert.equal(monitor.stdinEnded, true);

      // Live keystroke events emitted (excluding paused Ctrl+P)
      const liveKeystrokes = events.filter(
        (ev): ev is Extract<RecordHelperEvent, { type: "keystroke" }> => ev.type === "keystroke",
      );
      assert.deepEqual(
        liveKeystrokes.map((k) => ({
          label: k.label,
          elapsedMs: k.elapsedMs,
          isShortcut: k.isShortcut,
        })),
        [
          { label: "Ctrl+C", elapsedMs: 500, isShortcut: true },
          { label: "Enter", elapsedMs: 1000, isShortcut: true },
        ],
      );

      // Verify serialized telemetry.jsonl includes cursor samples, clicks, marks, and keystrokes
      const rawJsonl = await readFile(telemetryPath, "utf8");
      const parsed = parseVideoTelemetryJsonl(rawJsonl);
      assert.ok(
        parsed.cursorSamples.length > 0,
        "cursor samples should be recorded even when hideSystemCursor=false",
      );
      assert.equal(parsed.marks.length, 1);
      assert.deepEqual(parsed.clicks, [
        { tMs: 500, x: 0.5, y: 0.5, button: "left" },
        { tMs: 1000, x: 0.25, y: 0.25, button: "right" },
      ]);
      assert.deepEqual(parsed.keystrokes, [
        { tMs: 500, label: "Ctrl+C", isShortcut: true },
        { tMs: 1000, label: "Enter", isShortcut: true },
      ]);

      // Verify force-kill cleans up a monitor that ignores stdin EOF
      const killDir = join(workDir, "kill-monitor");
      await mkdir(killDir, { recursive: true });
      let stubbornMonitor: MockProcessHandle | null = null;
      const killBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        gracefulStopTimeoutMs: 80,
        spawnProcess: (() => {
          const mock = createMockProcess({ closeOnKill: true });
          queueMicrotask(() => {
            mock.emitSpawn();
            mock.stdout.write("frame=2\nout_time_us=66000\nprogress=continue\n");
          });
          return mock.child;
        }) as unknown as typeof spawn,
        spawnKeystrokeMonitor: () => {
          stubbornMonitor = createMockProcess({ closeOnStdinEnd: false, closeOnKill: true });
          return stubbornMonitor.child;
        },
      });

      const killSession = await killBackend.startRecording({
        sessionId: "ks-kill-1",
        outputPath: join(killDir, "raw.mp4"),
        posterPath: join(killDir, "poster.jpg"),
        telemetryPath: join(killDir, "telemetry.jsonl"),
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
        captureKeystrokes: true,
      });

      assert.ok(stubbornMonitor);
      killSession.kill();
      const exitInfo = await killSession.waitForExit();
      assert.equal(exitInfo.signal, "SIGKILL");
      assert.ok(
        (stubbornMonitor as MockProcessHandle).killCalls.length > 0,
        "stubborn input monitor must receive kill signal on session.kill()",
      );

      // Verify abort stops monitor cleanly and telemetry-only mode suppresses live keystrokes
      const abortDir = join(workDir, "abort-monitor");
      await mkdir(abortDir, { recursive: true });
      let abortMonitor: MockProcessHandle | null = null;
      let abortSpawnOpts: WindowsKeystrokeMonitorSpawnOptions | null = null;
      const abortBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        gracefulStopTimeoutMs: 80,
        spawnProcess: (() => {
          const mock = createMockProcess({ closeOnStdinEnd: true });
          queueMicrotask(() => {
            mock.emitSpawn();
            mock.stdout.write("frame=2\nout_time_us=66000\nprogress=continue\n");
          });
          return mock.child;
        }) as unknown as typeof spawn,
        spawnKeystrokeMonitor: (opts) => {
          abortSpawnOpts = opts;
          abortMonitor = createMockProcess({ closeOnStdinEnd: false, closeOnKill: true });
          return abortMonitor.child;
        },
      });
      const abortSession = await abortBackend.startRecording({
        sessionId: "ks-abort-1",
        outputPath: join(abortDir, "raw.mp4"),
        posterPath: join(abortDir, "poster.jpg"),
        telemetryPath: join(abortDir, "telemetry.jsonl"),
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
        captureKeystrokes: false,
      });
      const abortEvents: RecordHelperEvent[] = [];
      abortSession.onEvent((ev) => abortEvents.push(ev));
      assert.deepEqual(abortSpawnOpts, { captureKeys: false, captureClicks: true });
      // Even if a stray key event arrives, captureKeystrokes=false must not emit live keystroke events
      (abortMonitor as unknown as MockProcessHandle).stdout.write(
        '{"type":"key","key":"Ctrl+A","isShortcut":true}\n',
      );
      assert.equal(
        abortEvents.some((e) => e.type === "keystroke"),
        false,
      );

      await abortSession.sendCommand({ type: "abort" });
      await abortSession.waitForExit();
      assert.equal((abortMonitor as unknown as MockProcessHandle).stdinEnded, true);
      assert.ok((abortMonitor as unknown as MockProcessHandle).killCalls.length > 0);

      // Verify concurrent session.kill() during stopInputMonitorGracefully()'s 150ms exit wait
      // still tracks and signals the still-alive monitor child instead of dropping it.
      const raceDir = join(workDir, "kill-during-graceful-stop");
      await mkdir(raceDir, { recursive: true });
      let raceMonitor: MockProcessHandle | null = null;
      const raceBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        gracefulStopTimeoutMs: 500,
        spawnProcess: (() => {
          const mock = createMockProcess({ closeOnKill: true });
          queueMicrotask(() => {
            mock.emitSpawn();
            mock.stdout.write("frame=2\nout_time_us=66000\nprogress=continue\n");
          });
          return mock.child;
        }) as unknown as typeof spawn,
        spawnKeystrokeMonitor: () => {
          raceMonitor = createMockProcess({ closeOnStdinEnd: false, closeOnKill: true });
          return raceMonitor.child;
        },
      });

      const raceSession = await raceBackend.startRecording({
        sessionId: "ks-race-kill-1",
        outputPath: join(raceDir, "raw.mp4"),
        posterPath: join(raceDir, "poster.jpg"),
        telemetryPath: join(raceDir, "telemetry.jsonl"),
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
        captureKeystrokes: true,
      });

      assert.ok(raceMonitor);
      const raceHandle = raceMonitor as MockProcessHandle;
      // Enter stopInputMonitorGracefully()'s 150ms wait window (monitor ignores stdin EOF)
      const pendingStop = raceSession.sendCommand({ type: "stop" });
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(raceHandle.stdinEnded, true);
      assert.equal(
        raceHandle.killCalls.length,
        0,
        "monitor should still be inside the 150ms graceful wait before kill()",
      );

      raceSession.kill();
      const raceExit = await raceSession.waitForExit();
      await pendingStop.catch(() => undefined);
      assert.equal(raceExit.signal, "SIGKILL");
      assert.ok(
        raceHandle.killCalls.length > 0,
        "session.kill() during graceful monitor stop must still signal the monitor child",
      );
      assert.equal(
        await raceBackend.reapLingeringProcesses(50),
        true,
        "killed monitor child must be cleaned from lingeringChildren after exit",
      );

      // Verify monitor spawn "error" cleans up tracking so subsequent stop/restart never hangs
      const errDir = join(workDir, "monitor-spawn-error");
      await mkdir(errDir, { recursive: true });
      let errMonitor: MockProcessHandle | null = null;
      const errBackend = new WindowsFfmpegRecordingBackend({
        platform: "win32",
        ffmpegPath: "/fake/ffmpeg.exe",
        ffprobePath: "/fake/ffprobe.exe",
        searchOptions: { isExecutable: () => true },
        gracefulStopTimeoutMs: 200,
        spawnProcess: (() => {
          const mock = createMockProcess({ closeOnStdinEnd: true, closeOnKill: true });
          queueMicrotask(() => {
            mock.emitSpawn();
            mock.stdout.write("frame=2\nout_time_us=66000\nprogress=continue\n");
          });
          return mock.child;
        }) as unknown as typeof spawn,
        spawnKeystrokeMonitor: () => {
          errMonitor = createMockProcess({ closeOnStdinEnd: false, closeOnKill: false });
          return errMonitor.child;
        },
      });
      const errSession = await errBackend.startRecording({
        sessionId: "ks-err-1",
        outputPath: join(errDir, "raw.mp4"),
        posterPath: join(errDir, "poster.jpg"),
        telemetryPath: join(errDir, "telemetry.jsonl"),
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
        captureKeystrokes: true,
      });
      assert.ok(errMonitor);
      (errMonitor as MockProcessHandle).child.emit("error", new Error("spawn powershell ENOENT"));
      await errSession.sendCommand({ type: "abort" });
      await errSession.waitForExit();
      assert.equal(await errBackend.reapLingeringProcesses(50), true);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });
});
