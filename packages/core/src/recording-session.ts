import type { Rect } from "./geometry";
import type { FramePresetId } from "./scene";

export type RecordingPhase =
  | "idle"
  | "selecting"
  | "arranging"
  | "countdown"
  | "recording"
  | "paused"
  | "finalizing"
  | "failed";

export type RecordingFormat = "mp4" | "gif";
export type RecordingFps = 30 | 60;
export type RecordingCountdownSeconds = 0 | 3;
export type RecordingPauseReason = "user" | "space-changed";

export interface RecordingRegionTarget {
  readonly kind: "region";
  readonly displayId: number;
  /** Display-local logical coordinates relative to `display.bounds.{x,y}`. */
  readonly localRect: Rect;
  readonly scaleFactor: number;
}

export interface RecordingWindowTarget {
  readonly kind: "window";
  readonly windowId: number;
  readonly displayId: number;
  readonly scaleFactor: number;
  /** Global logical screen coordinates (unclamped across displays). */
  readonly bounds?: Rect;
  readonly appName?: string;
  readonly windowTitle?: string;
}

export interface RecordingFullscreenTarget {
  readonly kind: "fullscreen";
  readonly displayId: number;
  readonly scaleFactor: number;
  /** Global logical display bounds (`display.bounds`). */
  readonly bounds?: Rect;
}

export type RecordingTarget =
  | RecordingRegionTarget
  | RecordingWindowTarget
  | RecordingFullscreenTarget;

export interface RecordingAudioConfig {
  readonly captureSystemAudio: boolean;
  readonly captureMicrophone: boolean;
  readonly microphoneDeviceId: string | null;
  readonly micMuted: boolean;
  readonly sysAudioMuted: boolean;
}

export type RecordingDefaultEffectsPreset = "demo-pro" | "clean-frame" | "raw";

export interface RecordingDefaultEffectsConfig {
  readonly preset: RecordingDefaultEffectsPreset;
  readonly backdropPreset: FramePresetId;
  readonly cursorEnhanced: boolean;
  readonly clickRipple: boolean;
  readonly autoZoom: boolean;
}

export const DEFAULT_RECORDING_EFFECTS: RecordingDefaultEffectsConfig = {
  preset: "demo-pro",
  backdropPreset: "pr-compact",
  cursorEnhanced: true,
  clickRipple: true,
  autoZoom: true,
};

export interface RecordingPreferences {
  readonly format: RecordingFormat;
  readonly fps: RecordingFps;
  readonly countdownSeconds: RecordingCountdownSeconds;
  readonly captureSystemAudio: boolean;
  readonly captureMicrophone: boolean;
  readonly microphoneDeviceId: string | null;
  readonly excludePins: boolean;
  readonly autoPauseOnSpaceChange: boolean;
  readonly hudCollapsedByDefault: boolean;
  readonly keystrokeOverlay: boolean;
  readonly defaultEffects: RecordingDefaultEffectsConfig;
}

export const DEFAULT_RECORDING_PREFERENCES: RecordingPreferences = {
  format: "mp4",
  fps: 30,
  countdownSeconds: 3,
  captureSystemAudio: false,
  captureMicrophone: false,
  microphoneDeviceId: null,
  excludePins: true,
  autoPauseOnSpaceChange: true,
  hudCollapsedByDefault: false,
  keystrokeOverlay: false,
  defaultEffects: DEFAULT_RECORDING_EFFECTS,
};

export const RECORDING_LIMITS = {
  maxVideoWidth: 3840,
  maxVideoHeight: 2160,
  minDimensionPx: 16,
  gifMaxWidth: 720,
  gifDefaultFps: 10,
  gifAltFps: 12,
  gifWarnDurationMs: 15_000,
  gifHardDurationMs: 30_000,
  prMaxBytes: 10 * 1024 * 1024,
  prTargetBudgetBytes: Math.floor(9.2 * 1024 * 1024),
  stopHotkeyDebounceMs: 600,
  discardConfirmThresholdMs: 3_000,
  discardConfirmWindowMs: 3_000,
  pauseRemindMs: 30 * 60 * 1000,
  pauseAutoStopMs: 60 * 60 * 1000,
  diskRefuseBytes: 500 * 1024 * 1024,
  diskWarnBytes: 2 * 1024 * 1024 * 1024,
  diskForceStopBytes: 300 * 1024 * 1024,
  retentionMaxAgeDays: 7,
  retentionMaxAgeMs: 7 * 24 * 60 * 60 * 1000,
  retentionMaxBytes: 2 * 1024 * 1024 * 1024,
  previewChipDurationMs: 8_000,
  previewChipHoverVideoDelayMs: 250,
  finalizingChipDelayMs: 250,
  fullscreenAreaThreshold: 0.85,
  meterHz: 10,
} as const;

export interface RecordingSessionState {
  readonly phase: RecordingPhase;
  readonly sessionId: string | null;
  readonly target: RecordingTarget | null;
  readonly pendingSelection: RecordingTarget | null;
  readonly lastSelection: RecordingTarget | null;
  readonly format: RecordingFormat;
  readonly fps: RecordingFps;
  readonly countdownSeconds: RecordingCountdownSeconds;
  readonly countdownRemaining: number;
  readonly audio: RecordingAudioConfig;
  readonly bridgedFromFrozenStill: boolean;
  readonly pauseReason: RecordingPauseReason | null;
  readonly startedAtMs: number | null;
  readonly elapsedMs: number;
  readonly pausedAtMs: number | null;
  readonly hudCollapsed: boolean;
  readonly discardConfirmExpiresAtMs: number | null;
  readonly lastError: string | null;
}

export const DEFAULT_RECORDING_AUDIO: RecordingAudioConfig = {
  captureSystemAudio: false,
  captureMicrophone: false,
  microphoneDeviceId: null,
  micMuted: false,
  sysAudioMuted: false,
};

export const INITIAL_RECORDING_SESSION: RecordingSessionState = {
  phase: "idle",
  sessionId: null,
  target: null,
  pendingSelection: null,
  lastSelection: null,
  format: DEFAULT_RECORDING_PREFERENCES.format,
  fps: DEFAULT_RECORDING_PREFERENCES.fps,
  countdownSeconds: DEFAULT_RECORDING_PREFERENCES.countdownSeconds,
  countdownRemaining: 0,
  audio: DEFAULT_RECORDING_AUDIO,
  bridgedFromFrozenStill: false,
  pauseReason: null,
  startedAtMs: null,
  elapsedMs: 0,
  pausedAtMs: null,
  hudCollapsed: false,
  discardConfirmExpiresAtMs: null,
  lastError: null,
};

export type RecordingSessionEvent =
  | {
      readonly type: "START_SELECTION";
      readonly sessionId: string;
      readonly bridgedFromFrozenStill?: boolean;
      readonly initialTarget?: RecordingTarget | null;
      readonly format?: RecordingFormat;
      readonly fps?: RecordingFps;
      readonly countdownSeconds?: RecordingCountdownSeconds;
      readonly audio?: Partial<RecordingAudioConfig>;
      readonly hudCollapsed?: boolean;
    }
  | { readonly type: "UPDATE_TARGET"; readonly target: RecordingTarget | null }
  | {
      readonly type: "UPDATE_CONFIG";
      readonly format?: RecordingFormat;
      readonly fps?: RecordingFps;
      readonly countdownSeconds?: RecordingCountdownSeconds;
      readonly audio?: Partial<RecordingAudioConfig>;
    }
  | { readonly type: "ENTER_ARRANGING" }
  | { readonly type: "RESUME_FROM_ARRANGING" }
  | { readonly type: "CANCEL_ARRANGING" }
  | { readonly type: "REVERT_TO_STILL" }
  | { readonly type: "BEGIN_RECORDING"; readonly target?: RecordingTarget; readonly nowMs?: number }
  | { readonly type: "COUNTDOWN_TICK"; readonly remaining: number; readonly nowMs?: number }
  | { readonly type: "SKIP_COUNTDOWN"; readonly nowMs?: number }
  | { readonly type: "CANCEL_COUNTDOWN" }
  | { readonly type: "RECORDING_STARTED"; readonly startedAtMs: number }
  | { readonly type: "TICK_METER"; readonly elapsedMs: number }
  | { readonly type: "PAUSE"; readonly reason: RecordingPauseReason; readonly nowMs?: number }
  | { readonly type: "RESUME" }
  | { readonly type: "TOGGLE_MIC_MUTE"; readonly muted?: boolean }
  | { readonly type: "TOGGLE_SYS_AUDIO_MUTE"; readonly muted?: boolean }
  | { readonly type: "SET_HUD_COLLAPSED"; readonly collapsed: boolean }
  | { readonly type: "ARM_DISCARD_CONFIRM"; readonly expiresAtMs: number }
  | { readonly type: "CLEAR_DISCARD_CONFIRM" }
  | { readonly type: "RESTART"; readonly sessionId: string; readonly nowMs?: number }
  | { readonly type: "STOP" }
  | { readonly type: "FINALIZED" }
  | { readonly type: "DISCARD" }
  | { readonly type: "FAIL"; readonly message: string }
  | { readonly type: "RESET" };

function mergeAudioConfig(
  current: RecordingAudioConfig,
  patch?: Partial<RecordingAudioConfig>,
): RecordingAudioConfig {
  if (!patch) {
    return current;
  }
  return {
    captureSystemAudio: patch.captureSystemAudio ?? current.captureSystemAudio,
    captureMicrophone: patch.captureMicrophone ?? current.captureMicrophone,
    microphoneDeviceId:
      patch.microphoneDeviceId !== undefined
        ? patch.microphoneDeviceId
        : current.microphoneDeviceId,
    micMuted: patch.micMuted ?? current.micMuted,
    sysAudioMuted: patch.sysAudioMuted ?? current.sysAudioMuted,
  };
}

function toIdleState(
  state: RecordingSessionState,
  lastSelection: RecordingTarget | null,
  lastError: string | null = null,
): RecordingSessionState {
  return {
    ...state,
    phase: "idle",
    sessionId: null,
    target: null,
    pendingSelection: null,
    lastSelection,
    countdownRemaining: 0,
    audio: {
      ...state.audio,
      micMuted: false,
      sysAudioMuted: false,
    },
    bridgedFromFrozenStill: false,
    pauseReason: null,
    startedAtMs: null,
    elapsedMs: 0,
    pausedAtMs: null,
    discardConfirmExpiresAtMs: null,
    lastError,
  };
}

export function transitionRecordingSession(
  state: RecordingSessionState,
  event: RecordingSessionEvent,
): RecordingSessionState {
  switch (event.type) {
    case "START_SELECTION": {
      if (state.phase !== "idle" && state.phase !== "failed") {
        return state;
      }
      const nextAudio = mergeAudioConfig(
        {
          ...state.audio,
          micMuted: false,
          sysAudioMuted: false,
        },
        event.audio,
      );
      return {
        ...state,
        phase: "selecting",
        sessionId: event.sessionId,
        target: event.initialTarget ?? null,
        pendingSelection: null,
        format: event.format ?? state.format,
        fps: event.fps ?? state.fps,
        countdownSeconds: event.countdownSeconds ?? state.countdownSeconds,
        countdownRemaining: 0,
        audio: nextAudio,
        bridgedFromFrozenStill: event.bridgedFromFrozenStill ?? false,
        pauseReason: null,
        startedAtMs: null,
        elapsedMs: 0,
        pausedAtMs: null,
        hudCollapsed: event.hudCollapsed ?? state.hudCollapsed,
        discardConfirmExpiresAtMs: null,
        lastError: null,
      };
    }

    case "UPDATE_TARGET": {
      if (state.phase !== "selecting") {
        return state;
      }
      return {
        ...state,
        target: event.target,
      };
    }

    case "UPDATE_CONFIG": {
      if (state.phase !== "selecting" && state.phase !== "arranging") {
        return state;
      }
      return {
        ...state,
        format: event.format ?? state.format,
        fps: event.fps ?? state.fps,
        countdownSeconds: event.countdownSeconds ?? state.countdownSeconds,
        audio: mergeAudioConfig(state.audio, event.audio),
      };
    }

    case "ENTER_ARRANGING": {
      if (state.phase !== "selecting") {
        return state;
      }
      return {
        ...state,
        phase: "arranging",
        pendingSelection: state.target,
      };
    }

    case "RESUME_FROM_ARRANGING": {
      if (state.phase !== "arranging") {
        return state;
      }
      return {
        ...state,
        phase: "selecting",
        target: state.pendingSelection ?? state.target,
        pendingSelection: null,
      };
    }

    case "CANCEL_ARRANGING": {
      if (state.phase !== "arranging") {
        return state;
      }
      return toIdleState(state, state.lastSelection);
    }

    case "REVERT_TO_STILL": {
      if (state.phase !== "selecting" || !state.bridgedFromFrozenStill) {
        return state;
      }
      return toIdleState(state, state.lastSelection);
    }

    case "BEGIN_RECORDING": {
      if (state.phase !== "selecting") {
        return state;
      }
      const activeTarget = event.target ?? state.target;
      if (!activeTarget) {
        return state;
      }
      if (state.countdownSeconds > 0) {
        return {
          ...state,
          phase: "countdown",
          target: activeTarget,
          pendingSelection: null,
          lastSelection: activeTarget,
          countdownRemaining: state.countdownSeconds,
          bridgedFromFrozenStill: state.bridgedFromFrozenStill,
          pauseReason: null,
          startedAtMs: null,
          elapsedMs: 0,
          pausedAtMs: null,
          discardConfirmExpiresAtMs: null,
          lastError: null,
        };
      }
      return {
        ...state,
        phase: "recording",
        target: activeTarget,
        pendingSelection: null,
        lastSelection: activeTarget,
        countdownRemaining: 0,
        bridgedFromFrozenStill: false,
        pauseReason: null,
        startedAtMs: event.nowMs ?? null,
        elapsedMs: 0,
        pausedAtMs: null,
        discardConfirmExpiresAtMs: null,
        lastError: null,
      };
    }

    case "COUNTDOWN_TICK": {
      if (state.phase !== "countdown") {
        return state;
      }
      const remaining = Math.max(0, Math.ceil(event.remaining));
      if (remaining === 0) {
        return {
          ...state,
          phase: "recording",
          countdownRemaining: 0,
          bridgedFromFrozenStill: false,
          startedAtMs: event.nowMs ?? state.startedAtMs,
          pauseReason: null,
        };
      }
      return {
        ...state,
        countdownRemaining: remaining,
      };
    }

    case "SKIP_COUNTDOWN": {
      if (state.phase !== "countdown") {
        return state;
      }
      return {
        ...state,
        phase: "recording",
        countdownRemaining: 0,
        bridgedFromFrozenStill: false,
        startedAtMs: event.nowMs ?? state.startedAtMs,
        pauseReason: null,
      };
    }

    case "CANCEL_COUNTDOWN": {
      if (state.phase !== "countdown") {
        return state;
      }
      return {
        ...state,
        phase: "selecting",
        countdownRemaining: 0,
        startedAtMs: null,
        elapsedMs: 0,
      };
    }

    case "RECORDING_STARTED": {
      if (state.phase !== "countdown" && state.phase !== "recording") {
        return state;
      }
      return {
        ...state,
        phase: "recording",
        countdownRemaining: 0,
        startedAtMs: event.startedAtMs,
        pauseReason: null,
      };
    }

    case "TICK_METER": {
      if (state.phase !== "recording" && state.phase !== "paused") {
        return state;
      }
      const nextElapsed = Number.isFinite(event.elapsedMs)
        ? Math.max(0, Math.round(event.elapsedMs))
        : state.elapsedMs;
      return {
        ...state,
        elapsedMs: nextElapsed,
      };
    }

    case "PAUSE": {
      if (state.phase !== "recording") {
        return state;
      }
      return {
        ...state,
        phase: "paused",
        pauseReason: event.reason,
        pausedAtMs: event.nowMs ?? null,
      };
    }

    case "RESUME": {
      if (state.phase !== "paused") {
        return state;
      }
      return {
        ...state,
        phase: "recording",
        pauseReason: null,
        pausedAtMs: null,
      };
    }

    case "TOGGLE_MIC_MUTE": {
      if (
        state.phase !== "selecting" &&
        state.phase !== "arranging" &&
        state.phase !== "countdown" &&
        state.phase !== "recording" &&
        state.phase !== "paused"
      ) {
        return state;
      }
      const nextMuted = event.muted ?? !state.audio.micMuted;
      return {
        ...state,
        audio: {
          ...state.audio,
          micMuted: nextMuted,
        },
      };
    }

    case "TOGGLE_SYS_AUDIO_MUTE": {
      if (
        state.phase !== "selecting" &&
        state.phase !== "arranging" &&
        state.phase !== "countdown" &&
        state.phase !== "recording" &&
        state.phase !== "paused"
      ) {
        return state;
      }
      const nextMuted = event.muted ?? !state.audio.sysAudioMuted;
      return {
        ...state,
        audio: {
          ...state.audio,
          sysAudioMuted: nextMuted,
        },
      };
    }

    case "SET_HUD_COLLAPSED": {
      if (state.hudCollapsed === event.collapsed) {
        return state;
      }
      return {
        ...state,
        hudCollapsed: event.collapsed,
      };
    }

    case "ARM_DISCARD_CONFIRM": {
      if (state.phase !== "recording" && state.phase !== "paused") {
        return state;
      }
      return {
        ...state,
        discardConfirmExpiresAtMs: event.expiresAtMs,
      };
    }

    case "CLEAR_DISCARD_CONFIRM": {
      if (state.discardConfirmExpiresAtMs === null) {
        return state;
      }
      return {
        ...state,
        discardConfirmExpiresAtMs: null,
      };
    }

    case "RESTART": {
      if (state.phase !== "recording" && state.phase !== "paused") {
        return state;
      }
      const reusedTarget = state.target ?? state.lastSelection;
      if (!reusedTarget) {
        return state;
      }
      if (state.countdownSeconds > 0) {
        return {
          ...state,
          phase: "countdown",
          sessionId: event.sessionId,
          target: reusedTarget,
          lastSelection: reusedTarget,
          countdownRemaining: state.countdownSeconds,
          pauseReason: null,
          startedAtMs: null,
          elapsedMs: 0,
          pausedAtMs: null,
          discardConfirmExpiresAtMs: null,
          lastError: null,
        };
      }
      return {
        ...state,
        phase: "recording",
        sessionId: event.sessionId,
        target: reusedTarget,
        lastSelection: reusedTarget,
        countdownRemaining: 0,
        pauseReason: null,
        startedAtMs: event.nowMs ?? null,
        elapsedMs: 0,
        pausedAtMs: null,
        discardConfirmExpiresAtMs: null,
        lastError: null,
      };
    }

    case "STOP": {
      if (state.phase !== "recording" && state.phase !== "paused") {
        return state;
      }
      return {
        ...state,
        phase: "finalizing",
        pauseReason: null,
        pausedAtMs: null,
        discardConfirmExpiresAtMs: null,
      };
    }

    case "FINALIZED": {
      if (state.phase !== "finalizing") {
        return state;
      }
      return toIdleState(state, state.target ?? state.lastSelection);
    }

    case "DISCARD": {
      if (state.phase === "idle") {
        return state;
      }
      const hadStartedRecording =
        state.phase === "countdown" ||
        state.phase === "recording" ||
        state.phase === "paused" ||
        state.phase === "finalizing";
      return toIdleState(
        state,
        hadStartedRecording ? (state.target ?? state.lastSelection) : state.lastSelection,
      );
    }

    case "FAIL": {
      const hadStartedRecording =
        state.phase === "countdown" ||
        state.phase === "recording" ||
        state.phase === "paused" ||
        state.phase === "finalizing";
      return {
        ...state,
        phase: "failed",
        sessionId: null,
        pendingSelection: null,
        lastSelection: hadStartedRecording
          ? (state.target ?? state.lastSelection)
          : state.lastSelection,
        countdownRemaining: 0,
        bridgedFromFrozenStill: false,
        pauseReason: null,
        startedAtMs: null,
        pausedAtMs: null,
        discardConfirmExpiresAtMs: null,
        lastError: event.message,
      };
    }

    case "RESET": {
      const hadStartedRecording =
        state.phase === "countdown" ||
        state.phase === "recording" ||
        state.phase === "paused" ||
        state.phase === "finalizing";
      return toIdleState(
        state,
        hadStartedRecording ? (state.target ?? state.lastSelection) : state.lastSelection,
      );
    }
  }
}

export function shouldDebounceStopHotkey(startedAtMs: number | null, nowMs: number): boolean {
  if (startedAtMs === null || !Number.isFinite(startedAtMs) || !Number.isFinite(nowMs)) {
    return false;
  }
  const elapsed = nowMs - startedAtMs;
  return elapsed >= 0 && elapsed < RECORDING_LIMITS.stopHotkeyDebounceMs;
}

export function requiresDiscardConfirmation(elapsedMs: number): boolean {
  return elapsedMs >= RECORDING_LIMITS.discardConfirmThresholdMs;
}

export function isDiscardConfirmationActive(expiresAtMs: number | null, nowMs: number): boolean {
  return expiresAtMs !== null && nowMs <= expiresAtMs;
}
