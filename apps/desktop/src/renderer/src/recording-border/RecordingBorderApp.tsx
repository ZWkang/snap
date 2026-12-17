import { useEffect, useState } from "react";
import type { RecordingStateSnapshot } from "../../../shared/ipc";
import { useAppTheme } from "../lib/use-app-theme";

/**
 * Click-through minimalist 2px monochrome perimeter instrument frame.
 * Zero neon glow, zero high-frequency flicker, dual-contrast hairline so it reads
 * cleanly on both pure light and pure dark desktop surfaces.
 */
export function RecordingBorderApp() {
  useAppTheme();

  const [snapshot, setSnapshot] = useState<RecordingStateSnapshot | null>(null);

  useEffect(() => {
    const desktop = window.desktop;
    if (!desktop) return;

    let cancelled = false;
    void desktop.recording
      .getState()
      .then((initial) => {
        if (!cancelled) {
          setSnapshot(initial);
        }
      })
      .catch(() => {
        // Ignore if state is not yet initialized
      });

    const unsub = desktop.recording.onStateChanged((next) => {
      setSnapshot(next);
    });

    return () => {
      cancelled = true;
      unsub();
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
    </div>
  );
}
