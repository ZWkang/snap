import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CaptureMode } from "@snap/core";
import type { CaptureDelayStateSnapshot, CaptureInitialAction } from "../../shared/ipc";
import { CaptureDelayController } from "./delay-countdown";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await sleep(5);
  }
}

describe("CaptureDelayController", () => {
  it("ticks 3 -> 2 -> 1 and resets to idle strictly before invoking onFire", async () => {
    const emitted: CaptureDelayStateSnapshot[] = [];
    const fired: Array<{
      mode: CaptureMode;
      initialAction: CaptureInitialAction;
      activeDuringFire: boolean;
      remainingDuringFire: number;
    }> = [];

    const controller = new CaptureDelayController({
      tickIntervalMs: 15,
      onStateChanged: (state) => emitted.push(state),
    });

    assert.equal(controller.isActive(), false);
    assert.equal(controller.cancel(), false);

    const started = controller.start(3, "area", "default", (mode, initialAction) => {
      fired.push({
        mode,
        initialAction,
        activeDuringFire: controller.isActive(),
        remainingDuringFire: controller.getState().remainingSeconds,
      });
    });
    assert.equal(started, true);
    assert.equal(controller.isActive(), true);

    await waitFor(() => fired.length === 1);

    assert.deepEqual(
      emitted.map((s) => ({
        active: s.active,
        remaining: s.remainingSeconds,
        total: s.totalSeconds,
      })),
      [
        { active: true, remaining: 3, total: 3 },
        { active: true, remaining: 2, total: 3 },
        { active: true, remaining: 1, total: 3 },
        { active: false, remaining: 0, total: 0 },
      ],
    );
    assert.deepEqual(fired, [
      {
        mode: "area",
        initialAction: "default",
        activeDuringFire: false,
        remainingDuringFire: 0,
      },
    ]);
    assert.equal(controller.isActive(), false);
  });

  it("supports 5s countdown with fullscreen + ocr initialAction", async () => {
    const emitted: number[] = [];
    let firedArgs: { mode: CaptureMode; initialAction: CaptureInitialAction } | null = null;

    const controller = new CaptureDelayController({
      tickIntervalMs: 12,
      onStateChanged: (state) => {
        if (state.active) {
          emitted.push(state.remainingSeconds);
        }
      },
    });

    assert.equal(
      controller.start(5, "fullscreen", "ocr", (mode, initialAction) => {
        firedArgs = { mode, initialAction };
      }),
      true,
    );

    await waitFor(() => firedArgs !== null);
    assert.deepEqual(emitted, [5, 4, 3, 2, 1]);
    assert.deepEqual(firedArgs, { mode: "fullscreen", initialAction: "ocr" });
  });

  it("cancels cleanly mid-countdown without invoking onFire", async () => {
    const emitted: CaptureDelayStateSnapshot[] = [];
    let fireCount = 0;

    const controller = new CaptureDelayController({
      tickIntervalMs: 20,
      onStateChanged: (state) => emitted.push(state),
    });

    controller.start(3, "area", "scroll", () => {
      fireCount += 1;
    });

    await waitFor(() => controller.getState().remainingSeconds === 2);
    assert.equal(controller.cancel(), true);
    assert.equal(controller.cancel(), false);
    assert.equal(controller.isActive(), false);
    assert.equal(controller.getState().remainingSeconds, 0);

    await sleep(90);
    assert.equal(fireCount, 0);
    assert.equal(emitted[emitted.length - 1]?.active, false);
  });

  it("cancels prior countdown when starting a new one so stale timers never double-fire", async () => {
    const firedLabels: string[] = [];

    const controller = new CaptureDelayController({
      tickIntervalMs: 18,
    });

    controller.start(3, "area", "default", () => {
      firedLabels.push("first");
    });

    await waitFor(() => controller.getState().remainingSeconds === 2);

    controller.start(3, "fullscreen", "ocr", (mode, action) => {
      firedLabels.push(`second:${mode}:${action}`);
    });

    await waitFor(() => firedLabels.length === 1);
    await sleep(80);

    assert.deepEqual(firedLabels, ["second:fullscreen:ocr"]);
  });

  it("allows re-entrant start inside onFire and forwards async errors to onFireError", async () => {
    const errors: unknown[] = [];
    let fireCalls = 0;

    const controller = new CaptureDelayController({
      tickIntervalMs: 12,
      onFireError: (err) => errors.push(err),
    });

    controller.start(3, "area", "default", async () => {
      fireCalls += 1;
      if (fireCalls === 1) {
        controller.start(3, "fullscreen", "default", () => {
          fireCalls += 1;
        });
        throw new Error("boom-first");
      }
    });

    await waitFor(() => fireCalls === 2);
    await sleep(20);
    assert.equal(fireCalls, 2);
    assert.equal(errors.length, 1);
    assert.ok(errors[0] instanceof Error);
    assert.equal((errors[0] as Error).message, "boom-first");
    controller.dispose();
  });

  it("cancels active countdown on dispose", async () => {
    let fired = false;
    const controller = new CaptureDelayController({ tickIntervalMs: 15 });
    controller.start(3, "area", "default", () => {
      fired = true;
    });
    assert.equal(controller.isActive(), true);
    controller.dispose();
    assert.equal(controller.isActive(), false);
    await sleep(70);
    assert.equal(fired, false);
  });

  it("rejects invalid delaySeconds and catches synchronous throws inside onFire", async () => {
    const errors: unknown[] = [];
    const controller = new CaptureDelayController({
      tickIntervalMs: 12,
      onFireError: (err) => errors.push(err),
    });

    assert.equal(
      controller.start(0 as never, "area", "default", () => {}),
      false,
    );
    assert.equal(
      controller.start(-1 as never, "area", "default", () => {}),
      false,
    );
    assert.equal(
      controller.start(1.5 as never, "area", "default", () => {}),
      false,
    );
    assert.equal(
      controller.start(Number.NaN as never, "area", "default", () => {}),
      false,
    );
    assert.equal(controller.isActive(), false);

    assert.equal(
      controller.start(3, "area", "default", () => {
        throw new Error("sync-boom");
      }),
      true,
    );
    await waitFor(() => errors.length === 1);
    assert.ok(errors[0] instanceof Error);
    assert.equal((errors[0] as Error).message, "sync-boom");
  });
});
