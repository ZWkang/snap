import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractSnapUrlFromArgv,
  SNAP_URL_TRIGGER_COOLDOWN_MS,
  SnapUrlSchemeController,
} from "./url-scheme";

describe("extractSnapUrlFromArgv", () => {
  it("extracts the first snap: URL and ignores flags", () => {
    assert.equal(
      extractSnapUrlFromArgv(["/Applications/snap.app", "--hidden", "snap://capture?mode=window"]),
      "snap://capture?mode=window",
    );
    assert.equal(extractSnapUrlFromArgv(["snap", "--foo", "https://example.com"]), null);
    assert.equal(
      extractSnapUrlFromArgv(["SNAP://settings?tab=integrations"]),
      "SNAP://settings?tab=integrations",
    );
  });
});

describe("SnapUrlSchemeController", () => {
  it("buffers URLs before ready and flushes them in order once ready", async () => {
    const events: string[] = [];
    let currentTime = 10_000;
    const controller = new SnapUrlSchemeController({
      isEnabled: () => true,
      now: () => currentTime,
      handlers: {
        onCapture: (action) => {
          events.push(`capture:${action.mode}`);
        },
        onOcr: (action) => {
          events.push(`ocr:${action.itemId ?? "interactive"}`);
        },
        onOpen: (action) => {
          events.push(`open:${action.itemId}`);
        },
        onPin: (action) => {
          events.push(`pin:${action.itemId}`);
        },
        onSettings: (action) => {
          events.push(`settings:${action.tab ?? "default"}`);
        },
      },
    });

    const queued = await controller.handleUrl("snap://open?id=cap_1");
    assert.equal(queued.ok, true);
    assert.equal(queued.skippedReason, "queued");
    controller.enqueuePendingUrl("snap://settings?tab=integrations");
    assert.deepEqual(events, []);

    const flushed = await controller.flushPendingUrls();
    assert.equal(flushed.length, 2);
    assert.equal(flushed[0]?.ok, true);
    assert.equal(flushed[1]?.ok, true);
    assert.deepEqual(events, ["open:cap_1", "settings:integrations"]);
  });

  it("enforces 1500ms cooldown on capture and ocr while allowing open/pin/settings", async () => {
    const events: string[] = [];
    let nowMs = 5_000;
    const controller = new SnapUrlSchemeController({
      isEnabled: () => true,
      cooldownMs: SNAP_URL_TRIGGER_COOLDOWN_MS,
      now: () => nowMs,
      handlers: {
        onCapture: (a) => {
          events.push(`capture:${a.mode}`);
        },
        onOcr: () => {
          events.push("ocr");
        },
        onOpen: (a) => {
          events.push(`open:${a.itemId}`);
        },
        onPin: (a) => {
          events.push(`pin:${a.itemId}`);
        },
        onSettings: () => {
          events.push("settings");
        },
      },
    });
    await controller.flushPendingUrls();

    const first = await controller.handleUrl("snap://capture?mode=fullscreen");
    assert.equal(first.ok, true);

    nowMs += 500;
    const throttled = await controller.handleUrl("snap://ocr");
    assert.equal(throttled.ok, false);
    assert.equal(throttled.skippedReason, "cooldown");

    // Non-capture actions remain allowed during capture cooldown
    const pinResult = await controller.handleUrl("snap://pin?id=cap_9");
    assert.equal(pinResult.ok, true);

    nowMs += 1_000;
    const afterCooldown = await controller.handleUrl("snap://ocr");
    assert.equal(afterCooldown.ok, true);
    assert.deepEqual(events, ["capture:fullscreen", "pin:cap_9", "ocr"]);
  });

  it("respects urlSchemeEnabled preference and rejects disallowed URLs", async () => {
    let enabled = false;
    const controller = new SnapUrlSchemeController({
      isEnabled: () => enabled,
      handlers: {
        onCapture: () => undefined,
        onOcr: () => undefined,
        onOpen: () => undefined,
        onPin: () => undefined,
        onSettings: () => undefined,
      },
    });
    await controller.flushPendingUrls();

    const disabled = await controller.handleUrl("snap://capture");
    assert.equal(disabled.ok, false);
    assert.equal(disabled.skippedReason, "disabled");

    enabled = true;
    const rejected = await controller.handleUrl("snap://delete?id=cap_1");
    assert.equal(rejected.ok, false);
    assert.equal(rejected.skippedReason, undefined);
  });
});
