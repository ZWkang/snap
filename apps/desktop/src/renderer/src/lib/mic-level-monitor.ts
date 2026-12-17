import { computeMicLevelMetrics } from "./mic-level-math";

export {
  MIC_DBFS_FLOOR,
  computeMicLevelMetrics,
  formatMicDbfs,
  type MicLevelMetrics,
} from "./mic-level-math";

const DB_READOUT_INTERVAL_MS = 100;
const LEVEL_ATTACK = 0.45;
const LEVEL_RELEASE = 0.15;

export interface MicLevelSample {
  /** Smoothly ballistics-filtered meter fill in [0, 1] for 60fps bar animation. */
  readonly level: number;
  /** Throttled (~10Hz) peak-held dBFS reading for legible numeric readout, or null when silent. */
  readonly displayDbfs: number | null;
}

export interface MicLevelMonitorOptions {
  readonly coreAudioDeviceName?: string | null;
  readonly onSample: (sample: MicLevelSample) => void;
  readonly onError: (message: string) => void;
}

export interface MicLevelMonitorHandle {
  readonly stop: () => void;
}

function matchAudioInputByName(
  devices: readonly MediaDeviceInfo[],
  coreAudioDeviceName: string,
): string | null {
  const normalizedTarget = coreAudioDeviceName.trim().toLowerCase();
  if (!normalizedTarget) return null;
  const audioInputs = devices.filter((dev) => dev.kind === "audioinput");
  const exact = audioInputs.find((dev) => dev.label.trim().toLowerCase() === normalizedTarget);
  if (exact?.deviceId) return exact.deviceId;
  const partial = audioInputs.find((dev) => {
    const label = dev.label.trim().toLowerCase();
    return (
      label.length > 0 && (label.includes(normalizedTarget) || normalizedTarget.includes(label))
    );
  });
  return partial?.deviceId || null;
}

function buildAudioConstraints(browserDeviceId: string | null): MediaTrackConstraints {
  return browserDeviceId
    ? {
        deviceId: { exact: browserDeviceId },
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      }
    : {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      };
}

function stopMediaStream(stream: MediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    track.stop();
  }
}

async function openAudioStreamForTarget(
  mediaDevices: MediaDevices,
  coreAudioDeviceName: string | null | undefined,
): Promise<MediaStream> {
  const targetName = coreAudioDeviceName?.trim() ?? "";
  let matchedBrowserDeviceId: string | null = null;
  let labelsWereHidden = false;

  if (targetName && typeof mediaDevices.enumerateDevices === "function") {
    const devices = await mediaDevices.enumerateDevices();
    const audioInputs = devices.filter((dev) => dev.kind === "audioinput");
    labelsWereHidden = audioInputs.length > 0 && audioInputs.every((dev) => !dev.label.trim());
    matchedBrowserDeviceId = matchAudioInputByName(devices, targetName);
  }

  let nextStream: MediaStream;
  try {
    nextStream = await mediaDevices.getUserMedia({
      audio: buildAudioConstraints(matchedBrowserDeviceId),
      video: false,
    });
  } catch (constraintError) {
    if (
      matchedBrowserDeviceId &&
      constraintError instanceof DOMException &&
      (constraintError.name === "OverconstrainedError" || constraintError.name === "NotFoundError")
    ) {
      nextStream = await mediaDevices.getUserMedia({
        audio: buildAudioConstraints(null),
        video: false,
      });
    } else {
      throw constraintError;
    }
  }

  // On first grant, Chromium only reveals device labels after getUserMedia succeeds.
  // Re-enumerate once and switch if the user explicitly picked a non-default microphone.
  if (
    targetName &&
    labelsWereHidden &&
    !matchedBrowserDeviceId &&
    typeof mediaDevices.enumerateDevices === "function"
  ) {
    const unlockedDevices = await mediaDevices.enumerateDevices();
    const resolvedId = matchAudioInputByName(unlockedDevices, targetName);
    const activeTrackDeviceId = nextStream.getAudioTracks()[0]?.getSettings?.().deviceId ?? null;
    if (resolvedId && resolvedId !== activeTrackDeviceId) {
      try {
        const targetedStream = await mediaDevices.getUserMedia({
          audio: buildAudioConstraints(resolvedId),
          video: false,
        });
        stopMediaStream(nextStream);
        return targetedStream;
      } catch {
        // Keep the working default stream if the targeted device fails to open
      }
    }
  }

  return nextStream;
}

/**
 * Starts a renderer-side WebAudio true-dBFS RMS sampler for live microphone testing.
 * Callers must gate permission via `desktop.recording.testMicStart()` first.
 */
export function startMicLevelMonitor(options: MicLevelMonitorOptions): MicLevelMonitorHandle {
  let stopped = false;
  let stream: MediaStream | null = null;
  let audioCtx: AudioContext | null = null;
  let rafId: number | null = null;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    stopMediaStream(stream);
    stream = null;
    if (audioCtx) {
      const ctxToClose = audioCtx;
      audioCtx = null;
      void ctxToClose.close().catch(() => {
        // Ignore AudioContext close error if already closed
      });
    }
  };

  const mediaDevices = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
  if (!mediaDevices || typeof mediaDevices.getUserMedia !== "function") {
    options.onError("当前运行环境不支持麦克风实时采样");
    return { stop };
  }

  void (async () => {
    try {
      const nextStream = await openAudioStreamForTarget(mediaDevices, options.coreAudioDeviceName);
      if (stopped) {
        stopMediaStream(nextStream);
        return;
      }
      // Track immediately so calling stop() during AudioContext startup never leaks live tracks
      stream = nextStream;

      const nextCtx = new AudioContext();
      audioCtx = nextCtx;
      if (nextCtx.state === "suspended") {
        void nextCtx.resume().catch(() => {
          // Best-effort resume; AudioContext may already transition to running or close on stop()
        });
      }
      if (stopped) {
        stop();
        return;
      }

      const source = nextCtx.createMediaStreamSource(nextStream);
      const analyser = nextCtx.createAnalyser();
      analyser.fftSize = 2048;
      // Route through a 0-gain sink so Chromium always pulls MediaStreamAudioSourceNode
      // (including virtual/loopback CoreAudio devices) without playing back any mic audio.
      const silentSink = nextCtx.createGain();
      silentSink.gain.value = 0;
      source.connect(analyser);
      analyser.connect(silentSink);
      silentSink.connect(nextCtx.destination);

      const samples = new Float32Array(analyser.fftSize);
      let smoothedLevel = 0;
      let windowPeakDbfs: number | null = null;
      let displayedDbfs: number | null = null;
      let lastReadoutAt = performance.now();

      const sampleLoop = (now: number) => {
        if (stopped || !audioCtx) return;
        analyser.getFloatTimeDomainData(samples);

        // Remove any hardware DC offset before computing true RMS
        let mean = 0;
        for (let i = 0; i < samples.length; i++) {
          mean += samples[i] ?? 0;
        }
        mean /= Math.max(1, samples.length);

        let sumSquares = 0;
        for (let i = 0; i < samples.length; i++) {
          const centered = (samples[i] ?? 0) - mean;
          sumSquares += centered * centered;
        }
        const rawRms = Math.sqrt(sumSquares / Math.max(1, samples.length));
        const { dbfs, level: targetLevel } = computeMicLevelMetrics(rawRms);

        // Fast attack, smooth release ballistics for the bar meter
        const coeff = targetLevel >= smoothedLevel ? LEVEL_ATTACK : LEVEL_RELEASE;
        smoothedLevel += (targetLevel - smoothedLevel) * coeff;
        if (smoothedLevel < 0.005) smoothedLevel = 0;

        // Track window peak dBFS and update numeric display at ~10Hz so digits stay readable
        if (dbfs !== null && (windowPeakDbfs === null || dbfs > windowPeakDbfs)) {
          windowPeakDbfs = dbfs;
        }
        if (now - lastReadoutAt >= DB_READOUT_INTERVAL_MS) {
          displayedDbfs = windowPeakDbfs;
          windowPeakDbfs = null;
          lastReadoutAt = now;
        }

        options.onSample({ level: smoothedLevel, displayDbfs: displayedDbfs });
        rafId = requestAnimationFrame(sampleLoop);
      };
      rafId = requestAnimationFrame(sampleLoop);
    } catch (error) {
      if (stopped) return;
      stop();
      const message =
        error instanceof Error && error.message
          ? `麦克风采样失败：${error.message}`
          : "无法打开麦克风，请在系统设置中检查麦克风权限。";
      options.onError(message);
    }
  })();

  return { stop };
}
