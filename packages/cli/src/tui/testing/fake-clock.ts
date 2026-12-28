import type { Clock } from "../clock.ts";

interface Timer {
  readonly at: number;
  readonly run: () => void;
}

/** A clock that moves only when a test says so. */
export class FakeClock implements Clock {
  private time = 1_000_000;
  private readonly timers = new Set<Timer>();

  readonly now = (): number => this.time;

  readonly after = (ms: number, run: () => void): (() => void) => {
    const timer: Timer = { at: this.time + ms, run };
    this.timers.add(timer);
    return () => {
      this.timers.delete(timer);
    };
  };

  /** Runs what comes due on the way, in order, each at its own time. */
  advance(ms: number): void {
    const end = this.time + ms;
    let next = this.due(end);
    while (next !== undefined) {
      this.timers.delete(next);
      this.time = next.at;
      next.run();
      next = this.due(end);
    }
    this.time = end;
  }

  get pending(): number {
    return this.timers.size;
  }

  private due(end: number): Timer | undefined {
    return [...this.timers].filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
  }
}
