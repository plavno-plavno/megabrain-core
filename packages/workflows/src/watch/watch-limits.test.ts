import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWatchTestEnv, watchSpec, type WatchTestEnv } from "../testing/watch-env.js";

// Found during load testing (14.3): domain rate limit defers the check; activity failure is a check error, not the end of the watch.
describe("watches: Сетевые ограничения и вежливость", () => {
  let t: WatchTestEnv;
  let calls = 0;
  beforeAll(async () => {
    t = await createWatchTestEnv({
      page: () => {
        calls += 1;
        if (calls <= 3) return { retryAfterMs: 30_000 };
        if (calls === 4 || calls === 5) return { throw: "heartbeat timeout" }; // both activity attempts
        return { text: "Скидка" };
      },
      verdict: (text) => ({ matched: text === "Скидка", evidence: text }),
    });
  }, 180_000);
  afterAll(async () => t?.teardown());

  it("watches: Много наблюдений за одним доменом — отложенная проверка не считается ни проверкой, ни ошибкой; сбой activity — ошибка проверки", async () => {
    const spec = watchSpec({ exit: { expiresAt: new Date(Number(await t.env.currentTimeMs()) + 30 * 86_400_000).toISOString(), maxConsecutiveErrors: 2 } }, Number(await t.env.currentTimeMs()));
    const result = await t.env.client.workflow.execute("watchWorkflow", { taskQueue: t.taskQueue, workflowId: spec.id, args: [{ spec }] });
    expect(result.status).toBe("matched");
    // Three deferred attempts do not count; failed activity (with retry) is one failed check; then a successful one.
    expect(result.checks).toBe(2);
  }, 120_000);
});
