// A simple in-memory rate limit: at most `max` requests per key in each
// window. Pragnatics' API runs as one process, so memory is enough. Cloudflare's
// own rule sits in front of this on the public address.

export class RateLimiter {
  private readonly hits = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}

  /** Counts one request; false when the key is over its limit. */
  allow(key: string, now = Date.now()) {
    const hit = this.hits.get(key);
    if (!hit || now - hit.start >= this.windowMs) {
      if (this.hits.size > 50_000) this.sweep(now);
      this.hits.set(key, { start: now, count: 1 });
      return true;
    }
    hit.count++;
    return hit.count <= this.max;
  }

  /** Forgets keys whose window has ended. */
  sweep(now = Date.now()) {
    for (const [key, hit] of this.hits) if (now - hit.start >= this.windowMs) this.hits.delete(key);
  }
}
