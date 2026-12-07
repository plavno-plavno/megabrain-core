import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWatchTestEnv, watchSpec, type WatchTestEnv } from "../testing/watch-env.js";

// Задача 12.3: расписание переживает перезапуск воркеров; длинное наблюдение уходит в Continue-As-New.
describe("watches: Цикл проверки по расписанию", () => {
  let t: WatchTestEnv;
  beforeAll(async () => {
    t = await createWatchTestEnv({
      page: (n) => ({ text: n < 4 ? "Цены обычные" : "Скидка" }),
      verdict: (text) => ({ matched: text === "Скидка", evidence: text }),
      realTime: true,
    });
  }, 180_000);
  afterAll(async () => t?.teardown());

  it("watches: Перезапуск воркеров — следующая проверка по расписанию с сохранённым прошлым снимком", async () => {
    const spec = watchSpec({ schedule: { interval: "1s" } });
    const h = await t.env.client.workflow.start("watchWorkflow", { taskQueue: t.taskQueue, workflowId: spec.id, args: [{ spec }] });
    const deadline = Date.now() + 10_000;
    while (t.checks.length < 2 && Date.now() < deadline) await delay(50);
    await t.restartWorkers();
    const result = await h.result();
    expect(result.status).toBe("matched");
    expect(result.checks).toBe(4);
    // Прошлый хэш сохранён: неизменная страница после перезапуска модель не будит.
    expect(t.evaluations).toEqual(["Цены обычные", "Скидка"]);
  }, 120_000);
});

describe("watches: Continue-As-New длинного наблюдения", () => {
  let t: WatchTestEnv;
  beforeAll(async () => {
    t = await createWatchTestEnv({ page: () => ({ text: "Без изменений" }) });
  }, 180_000);
  afterAll(async () => t?.teardown());

  it("watches: после 500 проверок история обрезается, счётчики продолжаются", async () => {
    const spec = watchSpec({ schedule: { interval: "1m" }, exit: { expiresAt: new Date(Number(await t.env.currentTimeMs()) + 30 * 86_400_000).toISOString(), maxConsecutiveErrors: 3, maxChecks: 520 } }, Number(await t.env.currentTimeMs()));
    const h = await t.env.client.workflow.start("watchWorkflow", { taskQueue: t.taskQueue, workflowId: spec.id, args: [{ spec }] });
    const result = await h.result();
    expect(result.status).toBe("limit");
    expect(result.checks).toBe(520);
    expect(t.evaluations).toHaveLength(1);
    const d = await t.env.client.workflow.getHandle(spec.id).describe();
    expect(d.runId).not.toBe(h.firstExecutionRunId);
  }, 180_000);
});
