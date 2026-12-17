import type { CaptureMode } from "@snap/core";
import type {
  CaptureDelaySeconds,
  CaptureDelayStateSnapshot,
  CaptureInitialAction,
} from "../../shared/ipc";

const DEFAULT_TICK_INTERVAL_MS = 1_000;

export interface CaptureDelayControllerOptions {
  readonly onStateChanged?: (state: CaptureDelayStateSnapshot) => void;
  readonly tickIntervalMs?: number;
  readonly onFireError?: (error: unknown) => void;
}

export type CaptureDelayFireCallback = (
  mode: CaptureMode,
  initialAction: CaptureInitialAction,
) => void | Promise<void>;

function createIdleDelayState(
  mode: CaptureMode = "area",
  initialAction: CaptureInitialAction = "default",
): CaptureDelayStateSnapshot {
  return {
    active: false,
    remainingSeconds: 0,
    totalSeconds: 0,
    mode,
    initialAction,
  };
}

/**
 * Pure, generation-guarded delayed capture countdown controller (3s / 5s).
 * Zero Electron imports so Bun tests run without mocks.
 */
export class CaptureDelayController {
  private readonly options: CaptureDelayControllerOptions;
  private readonly tickIntervalMs: number;
  private generation = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private state: CaptureDelayStateSnapshot = createIdleDelayState();

  constructor(options: CaptureDelayControllerOptions = {}) {
    this.options = options;
    this.tickIntervalMs = Math.max(
      1,
      Math.round(options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS),
    );
  }

  getState(): CaptureDelayStateSnapshot {
    return this.state;
  }

  isActive(): boolean {
    return this.state.active;
  }

  start(
    delaySeconds: CaptureDelaySeconds,
    mode: CaptureMode,
    initialAction: CaptureInitialAction,
    onFire: CaptureDelayFireCallback,
  ): boolean {
    if (!Number.isInteger(delaySeconds) || delaySeconds <= 0) {
      return false;
    }

    const token = ++this.generation;
    this.clearTimer();

    this.state = {
      active: true,
      remainingSeconds: delaySeconds,
      totalSeconds: delaySeconds,
      mode,
      initialAction,
    };
    this.options.onStateChanged?.(this.state);
    this.scheduleNextTick(token, delaySeconds, delaySeconds, mode, initialAction, onFire);
    return true;
  }

  cancel(): boolean {
    if (!this.state.active) {
      return false;
    }
    this.generation += 1;
    this.clearTimer();
    this.state = createIdleDelayState(this.state.mode, this.state.initialAction);
    this.options.onStateChanged?.(this.state);
    return true;
  }

  dispose(): void {
    this.generation += 1;
    this.clearTimer();
    if (this.state.active) {
      this.state = createIdleDelayState(this.state.mode, this.state.initialAction);
      this.options.onStateChanged?.(this.state);
    }
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleNextTick(
    token: number,
    remainingSeconds: number,
    totalSeconds: number,
    mode: CaptureMode,
    initialAction: CaptureInitialAction,
    onFire: CaptureDelayFireCallback,
  ): void {
    this.timer = setTimeout(() => {
      this.timer = null;
      if (token !== this.generation) {
        return;
      }

      const nextRemaining = remainingSeconds - 1;
      if (nextRemaining > 0) {
        this.state = {
          active: true,
          remainingSeconds: nextRemaining,
          totalSeconds,
          mode,
          initialAction,
        };
        this.options.onStateChanged?.(this.state);
        this.scheduleNextTick(token, nextRemaining, totalSeconds, mode, initialAction, onFire);
        return;
      }

      // Reset to idle BEFORE invoking onFire so re-entrant callers see clean state.
      this.state = createIdleDelayState(mode, initialAction);
      this.options.onStateChanged?.(this.state);

      try {
        const result = onFire(mode, initialAction);
        if (result && typeof (result as Promise<void>).catch === "function") {
          void (result as Promise<void>).catch((error: unknown) => {
            this.options.onFireError?.(error);
          });
        }
      } catch (error) {
        this.options.onFireError?.(error);
      }
    }, this.tickIntervalMs);
  }
}
