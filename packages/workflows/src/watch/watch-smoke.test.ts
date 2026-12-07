import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWatchTestEnv, watchSpec, type WatchTestEnv } from "../testing/watch-env.js";

describe("watches: дымовой", () => {
  let t: WatchTestEnv;
  beforeAll(async () => {
    t = await createWatchTestEnv({
      page: (n) => ({ text: n < 3 ? "Цены обычные" : "Скидка 20% на всё" }),
      verdict: (text) => ({ matched: text.includes("Скидка"), evidence: text }),
    });
  }, 180_000);
  afterAll(async () => t?.teardown());

  it("watches: Ожидание между проверками — наблюдение спит на durable-таймере между проверками и срабатывает при изменении", async () => {
    const now = (await t.env.currentTimeMs?.()) ?? Date.now();
    const spec = watchSpec({}, Number(now));
    const result = await t.env.client.workflow.execute("watchWorkflow", { taskQueue: t.taskQueue, workflowId: spec.id, args: [{ spec }] });
    expect(result.status).toBe("matched");
    expect(t.checks).toEqual([1, 2, 3]);
    expect(t.evaluations).toEqual(["Цены обычные", "Скидка 20% на всё"]);
    expect(t.notifications).toHaveLength(1);
  }, 120_000);
});
