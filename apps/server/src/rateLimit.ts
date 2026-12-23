/** Tiny in-memory fixed-window limiter. Good enough for a single instance. */
export class RateLimiter {
  private hits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}

  /** Returns false when `cost` more hits would take `key` over its limit. */
  allow(key: string, cost = 1): boolean {
    const now = Date.now();
    if (this.hits.size > 10_000) this.prune(now);
    const entry = this.hits.get(key);
    return !entry || entry.resetAt <= now || entry.count + cost <= this.max;
  }

  /** Record `cost` hits (one by default) for `key`. */
  hit(key: string, cost = 1): void {
    const now = Date.now();
    const entry = this.hits.get(key);
    if (!entry || entry.resetAt <= now) {
      this.hits.set(key, { count: cost, resetAt: now + this.windowMs });
    } else {
      entry.count += cost;
    }
  }

  /** When `key`'s count starts over (ms), or now if it isn't being counted. */
  resetAt(key: string): number {
    return Math.max(Date.now(), this.hits.get(key)?.resetAt ?? 0);
  }

  reset(key: string): void {
    this.hits.delete(key);
  }

  clear(): void {
    this.hits.clear();
  }

  private prune(now: number) {
    for (const [key, entry] of this.hits) if (entry.resetAt <= now) this.hits.delete(key);
  }
}
