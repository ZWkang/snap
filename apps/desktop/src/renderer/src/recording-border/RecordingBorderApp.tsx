import { useEffect, useRef, useState } from "react";
import type { RecordingKeystrokePayload, RecordingStateSnapshot } from "../../../shared/ipc";
import { useAppTheme } from "../lib/use-app-theme";

interface LiveKeystrokeChip {
  readonly id: number;
  readonly label: string;
  readonly isShortcut: boolean;
  readonly expiresAt: number;
}

const KEYSTROKE_TTL_MS = 1500;
const MAX_LIVE_KEYSTROKES = 3;

/**
 * Click-through minimalist 2px monochrome perimeter instrument frame
 * with optional live keystroke cap strip at bottom-center.
 */
export function RecordingBorderApp() {
  useAppTheme();

  const [snapshot, setSnapshot] = useState<RecordingStateSnapshot | null>(null);
  const [keystrokes, setKeystrokes] = useState<readonly LiveKeystrokeChip[]>([]);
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

    const pruneTimer = window.setInterval(() => {
      const now = Date.now();
      setKeystrokes((prev) => {
        if (prev.length === 0) return prev;
        const alive = prev.filter((item) => item.expiresAt > now);
        return alive.length === prev.length ? prev : alive;
      });
    }, 180);

    return () => {
      cancelled = true;
      unsub();
      unsubKey?.();
      window.clearInterval(pruneTimer);
    };
  }, []);

  const phase = snapshot?.phase;
  const visible = phase === "recording" || phase === "paused" || phase === "countdown";

  if (!visible) {
    return <div className="pointer-events-none fixed inset-0 bg-transparent select-none" />;
  }

  const isPaused = phase === "paused";

  return (
    <div className="pointer-events-none fixed inset-0 overflow-hidden bg-transparent select-none">
      {isPaused ? (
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
      )}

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
