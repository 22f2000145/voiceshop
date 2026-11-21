// Fixed-window counters. In-process for a single instance; swap for Redis (same interface) when scaling out.
export interface RateLimiter {
  /** returns seconds to wait if the limit is exceeded, else 0 */
  hit(key: string, limit: number, windowS: number): Promise<number>;
  reset(): void;
}

export class MemoryRateLimiter implements RateLimiter {
  private m = new Map<string, { n: number; until: number }>();
  private lastSweep = Date.now();

  async hit(key: string, limit: number, windowS: number): Promise<number> {
    const now = Date.now();
    if (now - this.lastSweep > 60_000 || this.m.size > 100_000) this.sweep(now);
    const e = this.m.get(key);
    if (!e || e.until <= now) {
      this.m.set(key, { n: 1, until: now + windowS * 1000 });
      return 0;
    }
    e.n++;
    return e.n > limit ? Math.ceil((e.until - now) / 1000) : 0;
  }

  reset(): void {
    this.m.clear();
  }

  private sweep(now: number) {
    for (const [k, v] of this.m) if (v.until <= now) this.m.delete(k);
    this.lastSweep = now;
  }
}
