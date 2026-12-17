import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computeMicLevelMetrics, formatMicDbfs } from "../renderer/src/lib/mic-level-math";

describe("mic-level-monitor true dBFS conversion", () => {
  it("maps silence and sub-floor signals to null dBFS and zero level", () => {
    assert.deepEqual(computeMicLevelMetrics(0), { dbfs: null, level: 0 });
    assert.deepEqual(computeMicLevelMetrics(-0.1), { dbfs: null, level: 0 });
    assert.deepEqual(computeMicLevelMetrics(Number.NaN), { dbfs: null, level: 0 });
    assert.deepEqual(computeMicLevelMetrics(0.0005), { dbfs: null, level: 0 });
    assert.equal(formatMicDbfs(null), "-∞ dB");
    assert.equal(formatMicDbfs(-60), "-∞ dB");
  });

  it("maps speech and full-scale RMS accurately on [-60 dBFS, 0 dBFS]", () => {
    const speech = computeMicLevelMetrics(0.1);
    assert.ok(speech.dbfs !== null && Math.abs(speech.dbfs - -20) < 0.01);
    assert.ok(Math.abs(speech.level - 2 / 3) < 0.005);
    assert.equal(formatMicDbfs(speech.dbfs), "-20 dB");

    const full = computeMicLevelMetrics(1);
    assert.deepEqual(full, { dbfs: 0, level: 1 });
    assert.equal(formatMicDbfs(full.dbfs), "0 dB");

    assert.equal(formatMicDbfs(-0.2), "0 dB");
    assert.equal(formatMicDbfs(-1.6), "-2 dB");
  });
});
