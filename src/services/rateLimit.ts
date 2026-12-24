/**
 * Per-workspace fixed-window rate limiter for the ask endpoint.
 *
 * In-memory on purpose for the MVP: it protects the AI budget from a single
 * workspace hammering the endpoint. It is per-process, so a multi-instance
 * deployment should move this to Redis; the interface stays the same.
 */
export class RateLimiter {
  private readonly windows = new Map<string, { windowStart: number; count: number }>();

  constructor(
    private readonly limitPerMinute: number,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** Returns true when the call is allowed, false when the limit is hit. */
  allow(key: string): boolean {
    const nowMs = this.now();
    const windowStart = Math.floor(nowMs / 60_000) * 60_000;
    const entry = this.windows.get(key);
    if (!entry || entry.windowStart !== windowStart) {
      this.windows.set(key, { windowStart, count: 1 });
      return true;
    }
    if (entry.count >= this.limitPerMinute) return false;
    entry.count += 1;
    return true;
  }
}
