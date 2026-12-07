import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { afterAll, describe, expect, it } from "vitest";
import { DomainRateLimiter } from "./domain-limit.js";

// Задача 12.7: 50 наблюдений за одним доменом не превышают общий лимит.
const redis = new Redis(process.env.MB_REDIS_URL ?? "redis://127.0.0.1:16379");
afterAll(() => redis.disconnect());

describe("watches: Много наблюдений за одним доменом", () => {
  it("watches: Много наблюдений за одним доменом — частота запросов не выше лимита", async () => {
    const prefix = `test:${randomUUID().slice(0, 8)}:rate:`;
    const limiter = new DomainRateLimiter(redis, 10, 1_000, prefix);
    const times: number[] = [];
    const start = Date.now();
    await Promise.all(Array.from({ length: 50 }, async () => {
      await limiter.acquire("shop.example.com");
      times.push(Date.now() - start);
    }));
    times.sort((a, b) => a - b);
    // В любом окне в 1 секунду — не больше 10 запросов.
    for (let i = 10; i < times.length; i += 1) expect((times[i] as number) - (times[i - 10] as number)).toBeGreaterThanOrEqual(950);
    // Другой домен не ждёт.
    const t0 = Date.now();
    await limiter.acquire("other.example.com");
    expect(Date.now() - t0).toBeLessThan(200);
  }, 30_000);
});
