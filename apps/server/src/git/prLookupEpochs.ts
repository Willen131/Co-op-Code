export class PrLookupEpochs {
  private readonly epochs = new Map<string, number>();
  private generation = 0;

  private readonly capacity: number;

  constructor(capacity: number) {
    this.capacity = capacity;
  }

  current(cwd: string): number {
    return this.epochs.get(cwd) ?? this.bump(cwd);
  }

  bump(cwd: string): number {
    this.epochs.delete(cwd);
    if (this.epochs.size >= this.capacity) {
      const oldest = this.epochs.keys().next();
      if (!oldest.done) this.epochs.delete(oldest.value);
    }
    // A cached or in-flight result for an evicted directory must never match its next epoch.
    const epoch = ++this.generation;
    this.epochs.set(cwd, epoch);
    return epoch;
  }
}
