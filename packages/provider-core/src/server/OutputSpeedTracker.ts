export class OutputSpeedTracker {
  private accumulatedDurationMs = 0;
  private firstDeltaAt: number | null = null;
  private lastDeltaAt: number | null = null;
  private accumulatedEffectiveStepMs = 0;
  private stepDecodeDurationMs = 0;
  private lastCompletedStepEffectiveMs = 0;
  private stepStartedAtMs: number | null = null;

  startSegment(): void {
    this.firstDeltaAt = null;
    this.lastDeltaAt = null;
  }

  // @effect-diagnostics-next-line globalDate:off -- Synchronous streaming helper outside Effect.
  recordDelta(nowMs: number = Date.now()): void {
    if (!Number.isFinite(nowMs)) {
      return;
    }
    if (this.firstDeltaAt === null || this.lastDeltaAt === null) {
      this.firstDeltaAt = nowMs;
      this.lastDeltaAt = nowMs;
      return;
    }
    this.lastDeltaAt = Math.max(this.lastDeltaAt, nowMs);
  }

  endSegment(): void {
    const segmentMs = this.activeSegmentDurationMs();
    this.accumulatedDurationMs += segmentMs;
    this.stepDecodeDurationMs += segmentMs;
    this.firstDeltaAt = null;
    this.lastDeltaAt = null;
  }

  beginInferenceStep(nowMs: number): void {
    if (!Number.isFinite(nowMs)) {
      return;
    }
    this.endSegment();
    if (this.stepDecodeDurationMs > 0) {
      this.accumulatedEffectiveStepMs += this.stepDecodeDurationMs;
    }
    this.stepStartedAtMs = nowMs;
    this.stepDecodeDurationMs = 0;
    this.lastCompletedStepEffectiveMs = 0;
  }

  completeInferenceStep(nowMs: number): void {
    if (this.stepStartedAtMs === null || !Number.isFinite(nowMs)) {
      return;
    }
    this.endSegment();
    const wallMs = nowMs > this.stepStartedAtMs ? Math.floor(nowMs - this.stepStartedAtMs) : 0;
    const effectiveStepMs = this.stepDecodeDurationMs > 0 ? this.stepDecodeDurationMs : wallMs;
    this.lastCompletedStepEffectiveMs = effectiveStepMs;
    this.accumulatedEffectiveStepMs += effectiveStepMs;
    this.stepDecodeDurationMs = 0;
    this.stepStartedAtMs = null;
  }

  cancelInferenceStep(): void {
    this.stepStartedAtMs = null;
  }

  currentDurationMs(_nowMs?: number): number {
    return this.accumulatedDurationMs + this.activeSegmentDurationMs();
  }

  latestStepDurationMs(nowMs?: number): number {
    const stepDecodeMs = this.stepDecodeDurationMs + this.activeSegmentDurationMs();
    if (stepDecodeMs > 0) {
      return stepDecodeMs;
    }
    if (this.stepStartedAtMs !== null) {
      return typeof nowMs === "number" && Number.isFinite(nowMs) && nowMs > this.stepStartedAtMs
        ? Math.floor(nowMs - this.stepStartedAtMs)
        : 0;
    }
    return this.lastCompletedStepEffectiveMs;
  }

  effectiveDurationMs(nowMs?: number): number {
    if (this.accumulatedEffectiveStepMs > 0 || this.stepStartedAtMs !== null) {
      const openMs =
        this.stepStartedAtMs !== null
          ? this.latestStepDurationMs(nowMs)
          : this.stepDecodeDurationMs + this.activeSegmentDurationMs();
      return this.accumulatedEffectiveStepMs + openMs;
    }
    return this.currentDurationMs();
  }

  reset(): void {
    this.accumulatedDurationMs = 0;
    this.firstDeltaAt = null;
    this.lastDeltaAt = null;
    this.accumulatedEffectiveStepMs = 0;
    this.stepDecodeDurationMs = 0;
    this.lastCompletedStepEffectiveMs = 0;
    this.stepStartedAtMs = null;
  }

  private activeSegmentDurationMs(): number {
    if (
      this.firstDeltaAt === null ||
      this.lastDeltaAt === null ||
      this.lastDeltaAt <= this.firstDeltaAt
    ) {
      return 0;
    }
    return Math.floor(this.lastDeltaAt - this.firstDeltaAt);
  }
}
