import type {
  RecordingFps,
  Rect,
  RedactEffectBlock,
  VideoClip,
  VideoEffectBlock,
  VideoGlobalEffects,
  VideoTrimRange,
} from "@snap/core";
import type {
  AudioDeviceInfo,
  AudioDevicesSnapshot,
  NativeRecordingPermissions,
  OcrResult,
  VideoTimelinePreview,
  WindowSnapTarget,
} from "../../shared/ipc";

export type { AudioDeviceInfo, AudioDevicesSnapshot, NativeRecordingPermissions };

export type RecordHelperTarget =
  | {
      readonly kind: "region";
      readonly displayId: number;
      readonly localRect: Rect;
      readonly scaleFactor: number;
    }
  | {
      readonly kind: "fullscreen";
      readonly displayId: number;
      readonly scaleFactor: number;
    }
  | {
      readonly kind: "window";
      readonly windowId: number;
      readonly displayId: number;
      readonly scaleFactor: number;
    };

export interface RecordHelperConfig {
  readonly sessionId: string;
  readonly outputPath: string;
  readonly posterPath: string;
  readonly target: RecordHelperTarget;
  readonly excludeWindowIds: readonly number[];
  readonly fps: RecordingFps;
  readonly captureSystemAudio: boolean;
  readonly captureMicrophone: boolean;
  readonly microphoneDeviceId: string | null;
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly telemetryPath?: string;
  readonly hideSystemCursor?: boolean;
  readonly captureKeystrokes?: boolean;
}

export type RecordHelperCommand =
  | { readonly type: "pause" }
  | { readonly type: "resume" }
  | { readonly type: "set-mic-muted"; readonly muted: boolean }
  | { readonly type: "set-sys-audio-muted"; readonly muted: boolean }
  | { readonly type: "update-exclusions"; readonly windowIds: readonly number[] }
  | { readonly type: "mark-highlight" }
  | { readonly type: "stop" }
  | { readonly type: "abort" };

export type RecordHelperEvent =
  | {
      readonly type: "started";
      readonly sessionId: string;
      readonly width: number;
      readonly height: number;
      readonly fps: number;
      readonly codec: string;
      readonly hasSystemAudio: boolean;
      readonly hasMicAudio: boolean;
    }
  | {
      readonly type: "meter";
      readonly elapsedMs: number;
      readonly micRms: number;
      readonly sysRms: number;
      readonly bytesWritten: number;
    }
  | {
      readonly type: "paused";
      readonly elapsedMs: number;
    }
  | {
      readonly type: "resumed";
      readonly elapsedMs: number;
    }
  | {
      readonly type: "space-changed";
    }
  | {
      readonly type: "audio-warning";
      readonly code: string;
      readonly message: string;
    }
  | {
      readonly type: "target-closed";
      readonly windowId: number;
    }
  | {
      readonly type: "permission-revoked";
      readonly message: string;
    }
  | {
      readonly type: "stopped";
      readonly sessionId: string;
      readonly outputPath: string;
      readonly posterPath: string;
      readonly telemetryPath?: string;
      readonly durationMs: number;
      readonly width: number;
      readonly height: number;
      readonly fps: number;
      readonly codec: string;
      readonly sizeBytes: number;
      readonly hasSystemAudio: boolean;
      readonly hasMicAudio: boolean;
      readonly aborted: boolean;
    }
  | {
      readonly type: "keystroke";
      readonly elapsedMs: number;
      readonly label: string;
      readonly isShortcut: boolean;
    }
  | {
      readonly type: "click";
      readonly elapsedMs: number;
      readonly x: number;
      readonly y: number;
      readonly button: "left" | "right";
    }
  | {
      readonly type: "error";
      readonly code: string;
      readonly message: string;
    };

export type TranscodeHelperFormat =
  | "faststart-remux"
  | "mp4-original"
  | "mp4-pr-10mb"
  | "gif-compact";

export interface TranscodeCutSegment extends VideoTrimRange {
  readonly id?: string;
}

export interface TranscodeHelperConfig {
  readonly inputPath: string;
  readonly outputPath: string;
  readonly posterPath?: string;
  readonly format: TranscodeHelperFormat;
  readonly trim?: VideoTrimRange;
  readonly cutSegments?: readonly TranscodeCutSegment[];
  readonly muteAudio?: boolean;
  readonly gifMaxWidth?: number;
  readonly gifFps?: number;
  readonly prMaxBytes?: number;
  readonly clips?: readonly VideoClip[];
  readonly globalEffects?: VideoGlobalEffects;
  readonly effects?: readonly VideoEffectBlock[];
  readonly telemetryPath?: string;
}

export type TranscodeHelperEvent =
  | {
      readonly type: "progress";
      readonly progress: number;
      readonly stage?: string;
    }
  | {
      readonly type: "done";
      readonly outputPath: string;
      readonly posterPath?: string | null;
      readonly durationMs: number;
      readonly width: number;
      readonly height: number;
      readonly sizeBytes: number;
      readonly format: TranscodeHelperFormat;
    }
  | {
      readonly type: "error";
      readonly code: string;
      readonly message: string;
    };

export interface RecoverHelperResult {
  readonly ok: boolean;
  readonly recovered: boolean;
  readonly partial?: boolean;
  readonly hasAudio?: boolean;
  readonly fps?: number;
  readonly codec?: string;
  readonly durationMs?: number;
  readonly width?: number;
  readonly height?: number;
  readonly sizeBytes?: number;
  readonly reason?: string;
}

export interface ExtractFrameHelperOptions {
  readonly redactions?: readonly RedactEffectBlock[];
}

export interface ExtractFrameHelperResult {
  readonly ok: boolean;
  readonly outputPath: string;
  readonly width: number;
  readonly height: number;
  readonly actualTimeMs?: number;
  readonly actualFrameDurationMs?: number;
  readonly redactionsApplied?: boolean;
  readonly error?: string;
}

export interface ClipboardFileHelperResult {
  readonly ok: boolean;
  readonly error?: string;
}

export interface RecordingSessionHandle {
  readonly sessionId: string;
  sendCommand(command: RecordHelperCommand): Promise<void>;
  onEvent(listener: (event: RecordHelperEvent) => void): () => void;
  waitForExit(): Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }>;
  kill(): void;
}

export interface TranscodeJobHandle {
  readonly jobId: string;
  onEvent(listener: (event: TranscodeHelperEvent) => void): () => void;
  cancel(): void;
  readonly done: Promise<Extract<TranscodeHelperEvent, { readonly type: "done" }>>;
}

export interface StartRecordingOptions {
  readonly signal?: AbortSignal;
}

export interface RecordingBackendCapabilities {
  readonly supportsWindowCapture?: boolean;
  readonly supportsLiveMute?: boolean;
  readonly hidesCursorInRaw?: boolean;
}

export interface RecordingBackend {
  isAvailable(): boolean;
  getUnavailableReason?(): string;
  getCapabilities?(): RecordingBackendCapabilities;
  getPermissions(): Promise<NativeRecordingPermissions>;
  listAudioDevices(): Promise<AudioDevicesSnapshot>;
  startRecording(
    config: RecordHelperConfig,
    options?: StartRecordingOptions,
  ): Promise<RecordingSessionHandle>;
  reapLingeringProcesses?(timeoutMs?: number): Promise<boolean>;
  startTranscode(config: TranscodeHelperConfig, jobId?: string): TranscodeJobHandle;
  recoverRecording(
    damagedPath: string,
    outputPath: string,
    posterPath: string,
  ): Promise<RecoverHelperResult>;
  extractFrame(
    videoPath: string,
    timeMs: number,
    outputPngPath: string,
    options?: ExtractFrameHelperOptions,
  ): Promise<ExtractFrameHelperResult>;
  copyFileToClipboard(filePath: string): Promise<ClipboardFileHelperResult>;
  getTimelinePreview?(
    videoPath: string,
    options?: {
      readonly frameCount?: number;
      readonly peakCount?: number;
      readonly thumbWidth?: number;
    },
  ): Promise<VideoTimelinePreview>;
  listWindows?(excludePid?: number): Promise<readonly WindowSnapTarget[]>;
  recognizeOcr?(imagePath: string): Promise<OcrResult>;
}
