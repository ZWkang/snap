import { useEffect, useRef, useState } from "react";
import type {
  RecordingClickPayload,
  RecordingKeystrokePayload,
  RecordingStateSnapshot,
} from "../../../shared/ipc";
import { useAppTheme } from "../lib/use-app-theme";

interface LiveKeystrokeChip {
  readonly id: number;
  readonly label: string;
  readonly isShortcut: boolean;
  readonly expiresAt: number;
}

interface LiveClickRipple {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly button: "left" | "right";
  readonly expiresAt: number;
}

const KEYSTROKE_TTL_MS = 1500;
const MAX_LIVE_KEYSTROKES = 3;
const CLICK_RIPPLE_TTL_MS = 380;
const MAX_LIVE_RIPPLES = 8;

/**
 * Click-through recording overlay (excluded from capture so live feedback stays non-destructive):
 * - Region recordings show the 2px monochrome perimeter instrument frame
 * - Region & fullscreen recordings render live click ripples and optional keystroke chips
 */
export function RecordingBorderApp() {
  useAppTheme();

  const [snapshot, setSnapshot] = useState<RecordingStateSnapshot | null>(null);
  const [keystrokes, setKeystrokes] = useState<readonly LiveKeystrokeChip[]>([]);
  const [ripples, setRipples] = useState<readonly LiveClickRipple[]>([]);
  const nextIdRef = useRef(1);
  const phaseRef = useRef<RecordingStateSnapshot["phase"] | undefined>(undefined);

  useEffect(() => {
    const desktop = window.desktop;
    if (!desktop) return;

    let cancelled = false;
    void desktop.recording
      .getState()
      .then((initial) => {
        if (!cancelled) {
          phaseRef.current = initial.phase;
          setSnapshot(initial);
        }
      })
      .catch(() => {
        // Ignore if state is not yet initialized
      });

    const unsub = desktop.recording.onStateChanged((next) => {
      phaseRef.current = next.phase;
      setSnapshot(next);
      if (next.phase !== "recording") {
        setKeystrokes([]);
        setRipples([]);
      }
    });

    const unsubKey = desktop.recording.onKeystroke?.((payload: RecordingKeystrokePayload) => {
      if (phaseRef.current !== "recording" || !payload.isShortcut) return;
      const now = Date.now();
      const chip: LiveKeystrokeChip = {
        id: nextIdRef.current++,
        label: payload.label,
        isShortcut: payload.isShortcut,
        expiresAt: now + KEYSTROKE_TTL_MS,
      };
      setKeystrokes((prev) =>
        [...prev.filter((item) => item.expiresAt > now), chip].slice(-MAX_LIVE_KEYSTROKES),
      );
    });

    const unsubClick = desktop.recording.onClick?.((payload: RecordingClickPayload) => {
      if (phaseRef.current !== "recording") return;
      const now = Date.now();
      const ripple: LiveClickRipple = {
        id: nextIdRef.current++,
        x: Math.min(1, Math.max(0, payload.x)),
        y: Math.min(1, Math.max(0, payload.y)),
        button: payload.button === "right" ? "right" : "left",
        expiresAt: now + CLICK_RIPPLE_TTL_MS,
      };
      setRipples((prev) =>
        [...prev.filter((item) => item.expiresAt > now), ripple].slice(-MAX_LIVE_RIPPLES),
      );
    });

    const pruneTimer = window.setInterval(() => {
      const now = Date.now();
      setKeystrokes((prev) => {
        if (prev.length === 0) return prev;
        const alive = prev.filter((item) => item.expiresAt > now);
        return alive.length === prev.length ? prev : alive;
      });
      setRipples((prev) => {
        if (prev.length === 0) return prev;
        const alive = prev.filter((item) => item.expiresAt > now);
        return alive.length === prev.length ? prev : alive;
      });
    }, 120);

    return () => {
      cancelled = true;
      unsub();
      unsubKey?.();
      unsubClick?.();
      window.clearInterval(pruneTimer);
    };
  }, []);

  const phase = snapshot?.phase;
  const visible = phase === "recording" || phase === "paused" || phase === "countdown";

  if (!visible) {
    return <div className="pointer-events-none fixed inset-0 bg-transparent select-none" />;
  }

  const isPaused = phase === "paused";
  const showPerimeter = snapshot?.target?.kind !== "fullscreen";

  return (
    <div className="pointer-events-none fixed inset-0 overflow-hidden bg-transparent select-none">
      {showPerimeter ? (
        isPaused ? (
          <div
            className="fixed inset-0 border-2 border-dashed border-warning"
            style={{ boxShadow: "inset 0 0 0 1px rgba(0, 0, 0, 0.5)" }}
          />
        ) : (
          <div
            className="fixed inset-0"
            style={{
              border: "2px solid rgba(255, 255, 255, 0.92)",
              boxShadow: "inset 0 0 0 1px rgba(0, 0, 0, 0.72)",
            }}
          >
            {/* Precision 8px monochrome corner instrument ticks */}
            <span className="absolute top-0 left-0 h-2 w-0.5 bg-foreground/80" />
            <span className="absolute top-0 left-0 h-0.5 w-2 bg-foreground/80" />
            <span className="absolute top-0 right-0 h-2 w-0.5 bg-foreground/80" />
            <span className="absolute top-0 right-0 h-0.5 w-2 bg-foreground/80" />
            <span className="absolute bottom-0 left-0 h-2 w-0.5 bg-foreground/80" />
            <span className="absolute bottom-0 left-0 h-0.5 w-2 bg-foreground/80" />
            <span className="absolute right-0 bottom-0 h-2 w-0.5 bg-foreground/80" />
            <span className="absolute right-0 bottom-0 h-0.5 w-2 bg-foreground/80" />
          </div>
        )
      ) : null}

      {phase === "recording" && ripples.length > 0 ? (
        <div
          className={
            showPerimeter
              ? "pointer-events-none fixed inset-[3px] overflow-hidden"
              : "pointer-events-none fixed inset-0 overflow-hidden"
          }
        >
          {ripples.map((ripple) => {
            const isRight = ripple.button === "right";
            return (
              <div
                key={ripple.id}
                className="pointer-events-none absolute size-14 rounded-full"
                style={{
                  left: `${(ripple.x * 100).toFixed(3)}%`,
                  top: `${(ripple.y * 100).toFixed(3)}%`,
                  border: isRight
                    ? "2px solid rgba(245, 158, 11, 0.95)"
                    : "2px solid rgba(255, 255, 255, 0.92)",
                  backgroundColor: isRight
                    ? "rgba(245, 158, 11, 0.16)"
                    : "rgba(255, 255, 255, 0.14)",
                  boxShadow: "0 0 0 1px rgba(0, 0, 0, 0.35), inset 0 0 0 1px rgba(0, 0, 0, 0.2)",
                  animation: "snap-live-click-ripple 340ms cubic-bezier(0.16, 1, 0.3, 1) forwards",
                }}
              />
            );
          })}
        </div>
      ) : null}

      {phase === "recording" && keystrokes.length > 0 ? (
        <div className="pointer-events-none fixed inset-x-0 bottom-4 flex items-center justify-center gap-1.5">
          {keystrokes.map((chip) => (
            <div
              key={chip.id}
              className="inline-flex h-7 min-w-7 items-center justify-center rounded-lg px-2.5 font-mono text-xs font-semibold tracking-tight whitespace-nowrap text-optical-pill-foreground"
              style={{
                backgroundColor: "rgba(15, 15, 18, 0.88)",
                boxShadow: "0 0 0 1px rgba(255, 255, 255, 0.22), 0 6px 18px rgba(0, 0, 0, 0.4)",
              }}
            >
              {chip.label}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
