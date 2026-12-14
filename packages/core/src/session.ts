import type { Rect } from "./geometry";

export type CaptureMode = "area" | "fullscreen";

export type CapturePhase = "idle" | "preparing" | "selecting" | "exporting" | "studio";

export interface CaptureSessionState {
  readonly phase: CapturePhase;
  readonly sessionId: string | null;
  readonly mode: CaptureMode;
  readonly activeDisplayId: number | null;
  readonly selection: Rect | null;
  readonly lastSelection: Rect | null;
  readonly lastError: string | null;
}

export type CaptureSessionEvent =
  | { readonly type: "START"; readonly sessionId: string; readonly mode: CaptureMode }
  | { readonly type: "FRAMES_READY"; readonly displayId: number }
  | { readonly type: "UPDATE_SELECTION"; readonly displayId: number; readonly selection: Rect }
  | { readonly type: "CLEAR_SELECTION" }
  | { readonly type: "BEGIN_EXPORT" }
  | { readonly type: "OPEN_STUDIO" }
  | { readonly type: "COMPLETE" }
  | { readonly type: "CANCEL" }
  | { readonly type: "FAIL"; readonly message: string };

export const INITIAL_CAPTURE_SESSION: CaptureSessionState = {
  phase: "idle",
  sessionId: null,
  mode: "area",
  activeDisplayId: null,
  selection: null,
  lastSelection: null,
  lastError: null,
};

export function transitionCaptureSession(
  state: CaptureSessionState,
  event: CaptureSessionEvent,
): CaptureSessionState {
  switch (event.type) {
    case "START": {
      if (state.phase === "preparing" || state.phase === "exporting") {
        return state;
      }
      return {
        ...state,
        phase: "preparing",
        sessionId: event.sessionId,
        mode: event.mode,
        selection: null,
        lastError: null,
      };
    }

    case "FRAMES_READY": {
      if (state.phase !== "preparing") {
        return state;
      }
      return {
        ...state,
        phase: "selecting",
        activeDisplayId: event.displayId,
      };
    }

    case "UPDATE_SELECTION": {
      if (state.phase !== "selecting") {
        return state;
      }
      return {
        ...state,
        activeDisplayId: event.displayId,
        selection: event.selection,
      };
    }

    case "CLEAR_SELECTION": {
      if (state.phase !== "selecting") {
        return state;
      }
      return {
        ...state,
        selection: null,
      };
    }

    case "BEGIN_EXPORT": {
      if (state.phase !== "selecting" && state.phase !== "studio") {
        return state;
      }
      return {
        ...state,
        phase: "exporting",
        lastSelection: state.selection ?? state.lastSelection,
      };
    }

    case "OPEN_STUDIO": {
      if (state.phase !== "selecting" && state.phase !== "idle") {
        return state;
      }
      return {
        ...state,
        phase: "studio",
        lastSelection: state.selection ?? state.lastSelection,
      };
    }

    case "COMPLETE": {
      return {
        ...state,
        phase: "idle",
        sessionId: null,
        selection: null,
        lastError: null,
      };
    }

    case "CANCEL": {
      return {
        ...state,
        phase: "idle",
        sessionId: null,
        selection: null,
        lastError: null,
      };
    }

    case "FAIL": {
      return {
        ...state,
        phase: "idle",
        sessionId: null,
        selection: null,
        lastError: event.message,
      };
    }
  }
}
