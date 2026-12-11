import type { Redis } from "ioredis";

/**
 * Shared per-domain request rate limit across all watches (spec `watches`, "Network limits and politeness"):
 * sliding window in Redis. If no slot is free, wait until one opens.
 */
export class DomainRateLimiter {
  constructor(
    private readonly redis: Redis,
    private readonly maxPerWindow = 10,
    private readonly windowMs = 60_000,
    private readonly prefix = "mb:domain-rate:",
  ) {}

  /**
   * Claims a slot for the domain, waiting at most `maxWaitMs`. Returns 0 if the slot was claimed, otherwise ms
   * until a free slot opens (the check should be deferred rather than holding the activity).
   */
  async tryAcquire(host: string, maxWaitMs: number, onWait?: () => void, signal?: AbortSignal): Promise<number> {
    const deadline = Date.now() + maxWaitMs;
    for (;;) {
      const wait = await this.take(host);
      if (wait < 0) return 0;
      if (Date.now() + wait > deadline) return wait;
      if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("aborted");
      onWait?.();
      await new Promise((r) => setTimeout(r, Math.max(10, Math.min(wait, 5_000))));
    }
  }

  /** Acquires a domain slot; returns wait time in ms. */
  async acquire(host: string, signal?: AbortSignal): Promise<number> {
    const started = Date.now();
    for (;;) {
      const res = await this.take(host);
      if (res < 0) return Date.now() - started;
      if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("aborted");
      await new Promise((r) => setTimeout(r, Math.max(10, Math.min(res, 5_000))));
    }
  }

  /** -1 — slot claimed; otherwise — ms until the next one frees up. */
  private async take(host: string): Promise<number> {
    const key = this.prefix + host.toLowerCase();
    const now = Date.now();
    const member = `${now}-${Math.random().toString(36).slice(2)}`;
    // Atomically: prune expired, count, and add if there is room.
      return (await this.redis.eval(
        `redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1] - ARGV[2])
         if redis.call('ZCARD', KEYS[1]) < tonumber(ARGV[3]) then
           redis.call('ZADD', KEYS[1], ARGV[1], ARGV[4]); redis.call('PEXPIRE', KEYS[1], ARGV[2]); return -1
         end
         local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
         return tonumber(oldest[2]) + tonumber(ARGV[2]) - tonumber(ARGV[1])`,
        1,
        key,
        String(now),
        String(this.windowMs),
        String(this.maxPerWindow),
        member,
      )) as number;
  }
}
