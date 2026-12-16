import type {
  AudioDevicesSnapshot,
  ClipboardFileHelperResult,
  ExtractFrameHelperResult,
  NativeRecordingPermissions,
  RecordHelperConfig,
  RecordingBackend,
  RecordingSessionHandle,
  RecoverHelperResult,
  TranscodeHelperConfig,
  TranscodeJobHandle,
} from "./backend";
import { MacOsSckRecordingBackend } from "./macos-sck-backend";
import {
  WindowsFfmpegRecordingBackend,
  type WindowsFfmpegRecordingBackendOptions,
} from "./windows-ffmpeg-backend";

export class UnsupportedRecordingBackend implements RecordingBackend {
  private readonly platform: NodeJS.Platform;

  constructor(platform: NodeJS.Platform = process.platform) {
    this.platform = platform;
  }

  isAvailable(): boolean {
    return false;
  }

  getUnavailableReason(): string {
    return `当前平台（${this.platform}）暂不支持录屏后端`;
  }

  async getPermissions(): Promise<NativeRecordingPermissions> {
    return {
      screen: "granted",
      microphone: "granted",
      macOsVersion: "",
      supportsSystemAudio: false,
      supportsNativeMicrophone: false,
    };
  }

  async listAudioDevices(): Promise<AudioDevicesSnapshot> {
    return { inputs: [], outputs: [], echoRisk: false };
  }

  async startRecording(_config: RecordHelperConfig): Promise<RecordingSessionHandle> {
    throw new Error(this.getUnavailableReason());
  }

  startTranscode(_config: TranscodeHelperConfig, jobId = "unsupported"): TranscodeJobHandle {
    const error = new Error(this.getUnavailableReason());
    const done = Promise.reject(error);
    done.catch(() => undefined);
    return {
      jobId,
      onEvent: () => () => undefined,
      cancel: () => undefined,
      done,
    };
  }

  async recoverRecording(): Promise<RecoverHelperResult> {
    return { ok: false, recovered: false, reason: this.getUnavailableReason() };
  }

  async extractFrame(
    _videoPath: string,
    _timeMs: number,
    outputPngPath: string,
  ): Promise<ExtractFrameHelperResult> {
    return {
      ok: false,
      outputPath: outputPngPath,
      width: 0,
      height: 0,
      error: this.getUnavailableReason(),
    };
  }

  async copyFileToClipboard(_filePath: string): Promise<ClipboardFileHelperResult> {
    return { ok: false, error: this.getUnavailableReason() };
  }
}

export function createRecordingBackend(
  platform: NodeJS.Platform = process.platform,
  windowsOptions: WindowsFfmpegRecordingBackendOptions = {},
): RecordingBackend {
  if (platform === "darwin") {
    return new MacOsSckRecordingBackend();
  }
  if (platform === "win32") {
    return new WindowsFfmpegRecordingBackend({
      ...windowsOptions,
      platform,
    });
  }
  return new UnsupportedRecordingBackend(platform);
}
