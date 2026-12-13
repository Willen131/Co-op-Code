import { assert, describe, it } from "@effect/vitest";

import { OutputSpeedTracker } from "./OutputSpeedTracker.ts";

describe("OutputSpeedTracker", () => {
  it("excludes TTFT wait and reports zero for empty or single-delta segments", () => {
    const tracker = new OutputSpeedTracker();
    assert.strictEqual(tracker.currentDurationMs(), 0);

    tracker.startSegment();
    tracker.recordDelta(5_000);
    assert.strictEqual(tracker.currentDurationMs(), 0);
    assert.strictEqual(tracker.currentDurationMs(9_000), 0);

    tracker.endSegment();
    assert.strictEqual(tracker.currentDurationMs(), 0);
  });

  it("accumulates multiple streaming segments while excluding tool-wait gaps without endSegment jumps", () => {
    const tracker = new OutputSpeedTracker();

    tracker.startSegment();
    tracker.recordDelta(1_000);
    tracker.recordDelta(1_450.7);
    const beforeFirstEnd = tracker.currentDurationMs(2_000);
    assert.strictEqual(beforeFirstEnd, 450);

    tracker.endSegment();
    assert.strictEqual(tracker.currentDurationMs(), beforeFirstEnd);

    tracker.startSegment();
    tracker.recordDelta(8_000);
    tracker.recordDelta(8_250);
    tracker.recordDelta(8_600.9);
    const beforeSecondEnd = tracker.currentDurationMs(10_000);
    assert.strictEqual(beforeSecondEnd, 1_050);

    tracker.endSegment();
    assert.strictEqual(tracker.currentDurationMs(), beforeSecondEnd);
    assert.strictEqual(tracker.currentDurationMs(20_000), 1_050);
  });

  it("protects against clock rollback and ignores non-finite timestamps", () => {
    const tracker = new OutputSpeedTracker();

    tracker.startSegment();
    tracker.recordDelta(Number.NaN);
    tracker.recordDelta(Number.POSITIVE_INFINITY);
    tracker.recordDelta(Number.NEGATIVE_INFINITY);
    assert.strictEqual(tracker.currentDurationMs(), 0);

    tracker.recordDelta(2_000);
    tracker.recordDelta(1_500);
    assert.strictEqual(tracker.currentDurationMs(), 0);

    tracker.recordDelta(2_300);
    tracker.recordDelta(1_800);
    tracker.recordDelta(2_100);
    tracker.recordDelta(Number.NaN);
    assert.strictEqual(tracker.currentDurationMs(), 300);

    tracker.endSegment();
    assert.strictEqual(tracker.currentDurationMs(), 300);
  });

  it("clears accumulated and active segment state on reset", () => {
    const tracker = new OutputSpeedTracker();

    tracker.startSegment();
    tracker.recordDelta(100);
    tracker.recordDelta(350);
    tracker.endSegment();

    tracker.startSegment();
    tracker.recordDelta(500);
    tracker.recordDelta(650);
    assert.strictEqual(tracker.currentDurationMs(), 400);

    tracker.reset();
    assert.strictEqual(tracker.currentDurationMs(), 0);
    assert.strictEqual(tracker.effectiveDurationMs(2_000), 0);

    tracker.recordDelta(1_000);
    tracker.recordDelta(1_125);
    assert.strictEqual(tracker.currentDurationMs(), 125);
  });

  it("prefers multi-delta streaming duration over inference step fallback", () => {
    const tracker = new OutputSpeedTracker();

    tracker.beginInferenceStep(1_000);
    tracker.startSegment();
    tracker.recordDelta(3_000);
    tracker.recordDelta(3_420);
    tracker.endSegment();
    tracker.completeInferenceStep(3_500);

    assert.strictEqual(tracker.currentDurationMs(), 420);
    assert.strictEqual(tracker.effectiveDurationMs(4_000), 420);
  });

  it("falls back to inference step duration for single-chunk or delta-less turns while excluding startup and tool gaps", () => {
    const tracker = new OutputSpeedTracker();

    // Initial turn start, later re-anchored once userMessage completes (excluding MCP startup).
    tracker.beginInferenceStep(1_000);
    tracker.beginInferenceStep(2_500);
    assert.strictEqual(tracker.effectiveDurationMs(3_100), 600);

    // Tool starts at 3_300: stop step 1 (800ms). Tool runs until 8_000.
    tracker.completeInferenceStep(3_300);
    assert.strictEqual(tracker.effectiveDurationMs(6_000), 800);

    // Tool completes at 8_000: begin step 2. Single-chunk answer arrives at 8_450.9.
    tracker.beginInferenceStep(8_000);
    tracker.startSegment();
    tracker.recordDelta(8_450.9);
    tracker.endSegment();
    tracker.completeInferenceStep(8_450.9);

    assert.strictEqual(tracker.currentDurationMs(), 0);
    assert.strictEqual(tracker.effectiveDurationMs(12_000), 1_250);
  });

  it("cancels active inference steps, guards non-finite timestamps, and resets step state", () => {
    const tracker = new OutputSpeedTracker();

    tracker.beginInferenceStep(Number.NaN);
    tracker.completeInferenceStep(500);
    assert.strictEqual(tracker.effectiveDurationMs(1_000), 0);

    tracker.beginInferenceStep(1_000);
    tracker.cancelInferenceStep();
    assert.strictEqual(tracker.effectiveDurationMs(2_000), 0);

    tracker.beginInferenceStep(2_000);
    tracker.completeInferenceStep(1_500);
    assert.strictEqual(tracker.effectiveDurationMs(3_000), 0);

    tracker.beginInferenceStep(3_000);
    tracker.completeInferenceStep(3_250);
    assert.strictEqual(tracker.effectiveDurationMs(), 250);

    tracker.reset();
    assert.strictEqual(tracker.effectiveDurationMs(5_000), 0);
  });

  it("isolates latestStepDurationMs per request while summing whole-turn effectiveDurationMs", () => {
    const tracker = new OutputSpeedTracker();

    tracker.beginInferenceStep(1_000);
    tracker.startSegment();
    tracker.recordDelta(1_500);
    tracker.recordDelta(2_100);
    tracker.endSegment();
    tracker.completeInferenceStep(2_200);
    assert.strictEqual(tracker.latestStepDurationMs(), 600);
    assert.strictEqual(tracker.effectiveDurationMs(), 600);

    // Second request in same turn: multi-delta 400ms decode -> latestStep is 400ms, turn total is 1000ms.
    tracker.beginInferenceStep(5_000);
    tracker.startSegment();
    tracker.recordDelta(5_300);
    tracker.recordDelta(5_700);
    assert.strictEqual(tracker.latestStepDurationMs(5_800), 400);
    assert.strictEqual(tracker.effectiveDurationMs(5_800), 1_000);
    tracker.completeInferenceStep(5_800);
    assert.strictEqual(tracker.latestStepDurationMs(), 400);
    assert.strictEqual(tracker.effectiveDurationMs(), 1_000);

    // Third request: single-chunk reply -> latestStep falls back to step wall 500ms, turn total is 1500ms.
    tracker.beginInferenceStep(7_000);
    tracker.startSegment();
    tracker.recordDelta(7_500);
    tracker.completeInferenceStep(7_500);
    assert.strictEqual(tracker.latestStepDurationMs(), 500);
    assert.strictEqual(tracker.effectiveDurationMs(), 1_500);
  });
});
