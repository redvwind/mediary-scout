/**
 * Jittered request pacing for third-party subtitle sites.
 *
 * A constant interval is itself a fingerprint: evenly spaced requests look like
 * a script, not a person. Subf2m is a small site with no published limits, so
 * we stay polite: a base interval plus a random margin, serialized through a
 * promise tail so concurrent callers cannot both compute the same delta and
 * fire together (a race that would defeat the limiter).
 */
export type RandomFn = () => number;

export function jitteredDelayMs(baseMs: number, jitterRangeMs: number, rng: RandomFn = Math.random): number {
  return baseMs + rng() * jitterRangeMs;
}

export class JitteredIntervalLimiter {
  private last = 0;
  private tail: Promise<void> = Promise.resolve();

  constructor(
    private readonly baseMs: number,
    private readonly jitterRangeMs: number,
    private readonly rng: RandomFn = Math.random,
  ) {}

  /** Wait until at least the jittered interval has elapsed since the previous call. */
  async wait(): Promise<void> {
    const mine = this.tail.then(async () => {
      const now = Date.now();
      const target = jitteredDelayMs(this.baseMs, this.jitterRangeMs, this.rng);
      const delta = now - this.last;
      if (delta < target) {
        await new Promise((resolve) => setTimeout(resolve, target - delta));
      }
      this.last = Date.now();
    });
    this.tail = mine.catch(() => undefined);
    return mine;
  }
}
