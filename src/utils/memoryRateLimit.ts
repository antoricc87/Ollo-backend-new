/**
 * Fixed-window rate limiter kept IN MEMORY. Single instance only: a second
 * server process has its own counters, and a restart clears them. Move to a
 * shared store (Redis / Postgres) before running more than one instance.
 */
export class MemoryRateLimit {
  private hits = new Map<string, { count: number; resetAt: number }>();
  constructor(private readonly max: number, private readonly windowMs: number, private readonly now: () => number = Date.now) {}

  /** Counts one hit; false once `key` has used up its window. */
  hit(key: string): boolean {
    const t = this.now();
    const cur = this.hits.get(key);
    if (!cur || cur.resetAt <= t) {
      this.hits.set(key, { count: 1, resetAt: t + this.windowMs });
      if (this.hits.size > 10_000) this.sweep(t);
      return true;
    }
    cur.count += 1;
    return cur.count <= this.max;
  }

  reset() {
    this.hits.clear();
  }

  private sweep(t: number) {
    for (const [k, v] of this.hits) if (v.resetAt <= t) this.hits.delete(k);
  }
}
