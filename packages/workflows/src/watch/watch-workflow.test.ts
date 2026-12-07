import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cancelSignal } from "../agent/messages.js";
import { createWatchTestEnv, watchSpec, type WatchTestEnv } from "../testing/watch-env.js";
import { watchStateQuery } from "./watch-workflow.js";

describe("watches: Остановка после срабатывания", () => {
  let t: WatchTestEnv;
  beforeAll(async () => {
    t = await createWatchTestEnv({
      page: (n) => ({ text: n < 3 ? "Цены обычные" : "Скидка" }),
      verdict: (text) => ({ matched: text.includes("Скидка"), evidence: text }),
    });
  }, 180_000);
  afterAll(async () => t?.teardown());

  it("watches: Остановка после срабатывания", async () => {
    const now = (await t.env.currentTimeMs?.()) ?? Date.now();
    const spec = watchSpec({}, Number(now));
    const result = await t.env.client.workflow.execute("watchWorkflow", { taskQueue: t.taskQueue, workflowId: spec.id, args: [{ spec }] });
    expect(result.status).toBe("matched");
    expect(t.notifications).toHaveLength(1);
    expect(t.notifications[0].body).toContain("Условие выполнено");
    expect(t.published.some((e) => e.type === "task.update" && e.status === "completed")).toBe(true);
  }, 120_000);
});

describe("watches: Содержимое не изменилось", () => {
  let t: WatchTestEnv;
  beforeAll(async () => {
    t = await createWatchTestEnv({
      page: () => ({ text: "Цены обычные" }),
      verdict: (text) => ({ matched: text.includes("Скидка"), evidence: text }),
    });
  }, 180_000);
  afterAll(async () => t?.teardown());

  it("watches: Содержимое не изменилось", async () => {
    const now = (await t.env.currentTimeMs?.()) ?? Date.now();
    const spec = watchSpec({ exit: { expiresAt: new Date(Number(now) + 30 * 86_400_000).toISOString(), maxChecks: 5, maxConsecutiveErrors: 3 } }, Number(now));
    const result = await t.env.client.workflow.execute("watchWorkflow", { taskQueue: t.taskQueue, workflowId: spec.id, args: [{ spec }] });
    expect(result.status).toBe("limit");
    expect(t.evaluations).toHaveLength(1);
    expect(result.checks).toBe(5);
  }, 120_000);
});

describe("watches: Изменилась только несущественная разметка", () => {
  let t: WatchTestEnv;
  beforeAll(async () => {
    t = await createWatchTestEnv({
      page: (n) => ({ text: n % 2 === 1 ? "Цены  обычные" : "Цены обычные" }),
      verdict: (text) => ({ matched: text.includes("Скидка"), evidence: text }),
    });
  }, 180_000);
  afterAll(async () => t?.teardown());

  it("watches: Изменилась только несущественная разметка", async () => {
    const now = (await t.env.currentTimeMs?.()) ?? Date.now();
    const spec = watchSpec({ exit: { expiresAt: new Date(Number(now) + 30 * 86_400_000).toISOString(), maxChecks: 4, maxConsecutiveErrors: 3 } }, Number(now));
    const result = await t.env.client.workflow.execute("watchWorkflow", { taskQueue: t.taskQueue, workflowId: spec.id, args: [{ spec }] });
    expect(result.status).toBe("limit");
    expect(t.evaluations).toHaveLength(1);
  }, 120_000);
});

describe("watches: Срок истёк", () => {
  let t: WatchTestEnv;
  beforeAll(async () => {
    t = await createWatchTestEnv({
      page: () => ({ text: "Цены обычные" }),
      verdict: (text) => ({ matched: text.includes("Скидка"), evidence: text }),
    });
  }, 180_000);
  afterAll(async () => t?.teardown());

  it("watches: Срок истёк", async () => {
    const now = (await t.env.currentTimeMs?.()) ?? Date.now();
    const spec = watchSpec({ exit: { expiresAt: new Date(Number(now) + 3 * 3_600_000).toISOString(), maxConsecutiveErrors: 3 } }, Number(now));
    const result = await t.env.client.workflow.execute("watchWorkflow", { taskQueue: t.taskQueue, workflowId: spec.id, args: [{ spec }] });
    expect(result.status).toBe("expired");
    expect(t.notifications).toHaveLength(1);
    expect(t.notifications[0].body).toContain("срок истёк");
  }, 120_000);
});

describe("watches: Страница стала недоступна", () => {
  let t: WatchTestEnv;
  beforeAll(async () => {
    t = await createWatchTestEnv({
      page: () => ({ error: "HTTP 503" }),
      verdict: (text) => ({ matched: text.includes("Скидка"), evidence: text }),
    });
  }, 180_000);
  afterAll(async () => t?.teardown());

  it("watches: Страница стала недоступна", async () => {
    const now = (await t.env.currentTimeMs?.()) ?? Date.now();
    const spec = watchSpec({}, Number(now));
    const result = await t.env.client.workflow.execute("watchWorkflow", { taskQueue: t.taskQueue, workflowId: spec.id, args: [{ spec }] });
    expect(result.status).toBe("failed");
    expect(t.checks).toEqual([1, 2, 3]);
    expect(t.notifications[0].body).toContain("страница недоступна");
  }, 120_000);
});

describe("watches: Единичная ошибка", () => {
  let t: WatchTestEnv;
  beforeAll(async () => {
    t = await createWatchTestEnv({
      page: (n) => (n === 2 ? { error: "HTTP 500" } : { text: n >= 4 ? "Скидка" : "Цены обычные" }),
      verdict: (text) => ({ matched: text.includes("Скидка"), evidence: text }),
    });
  }, 180_000);
  afterAll(async () => t?.teardown());

  it("watches: Единичная ошибка", async () => {
    const now = (await t.env.currentTimeMs?.()) ?? Date.now();
    const spec = watchSpec({}, Number(now));
    const result = await t.env.client.workflow.execute("watchWorkflow", { taskQueue: t.taskQueue, workflowId: spec.id, args: [{ spec }] });
    expect(result.status).toBe("matched");
  }, 120_000);
});

describe("watches: Бюджет исчерпан", () => {
  let t: WatchTestEnv;
  beforeAll(async () => {
    t = await createWatchTestEnv({
      page: (n) => ({ text: `v${n}` }),
      verdict: () => ({ matched: false, evidence: "" }),
    });
  }, 180_000);
  afterAll(async () => t?.teardown());

  it("watches: Бюджет исчерпан", async () => {
    const now = (await t.env.currentTimeMs?.()) ?? Date.now();
    const spec = watchSpec({ budget: { maxLlmCalls: 3 } }, Number(now));
    const result = await t.env.client.workflow.execute("watchWorkflow", { taskQueue: t.taskQueue, workflowId: spec.id, args: [{ spec }] });
    expect(result.status).toBe("limit");
    expect(t.evaluations).toHaveLength(3);
    expect(t.notifications[0].body).toContain("бюджет");
  }, 120_000);
});

describe("watches: Достигнут maxChecks", () => {
  let t: WatchTestEnv;
  beforeAll(async () => {
    t = await createWatchTestEnv({
      page: () => ({ text: "Цены обычные" }),
      verdict: (text) => ({ matched: text.includes("Скидка"), evidence: text }),
    });
  }, 180_000);
  afterAll(async () => t?.teardown());

  it("watches: Достигнут maxChecks", async () => {
    const now = (await t.env.currentTimeMs?.()) ?? Date.now();
    const spec = watchSpec({ exit: { expiresAt: new Date(Number(now) + 30 * 86_400_000).toISOString(), maxChecks: 2, maxConsecutiveErrors: 3 } }, Number(now));
    const result = await t.env.client.workflow.execute("watchWorkflow", { taskQueue: t.taskQueue, workflowId: spec.id, args: [{ spec }] });
    expect(result.status).toBe("limit");
    expect(t.checks).toEqual([1, 2]);
    expect(t.notifications).toHaveLength(0);
  }, 120_000);
});

describe("watches: Отмена владельцем", () => {
  let t: WatchTestEnv;
  beforeAll(async () => {
    t = await createWatchTestEnv({
      page: () => ({ text: "Цены обычные" }),
      verdict: (text) => ({ matched: text.includes("Скидка"), evidence: text }),
    });
  }, 180_000);
  afterAll(async () => t?.teardown());

  it("watches: Отмена владельцем", async () => {
    const now = (await t.env.currentTimeMs?.()) ?? Date.now();
    const spec = watchSpec({}, Number(now));
    const handle = await t.env.client.workflow.start("watchWorkflow", { taskQueue: t.taskQueue, workflowId: spec.id, args: [{ spec }] });
    const deadline = Date.now() + 10_000;
    while (t.checks.length < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(t.checks.length).toBeGreaterThanOrEqual(1);
    await t.env.client.workflow.getHandle(spec.id).signal(cancelSignal, { reason: "x" });
    const result = await handle.result();
    expect(result.status).toBe("cancelled");
    expect(t.checks.length).toBeLessThanOrEqual(2);
  }, 120_000);
});

describe("watches: Продолжение с паузой", () => {
  let t: WatchTestEnv;
  beforeAll(async () => {
    t = await createWatchTestEnv({
      page: (n) => ({ text: n % 2 === 1 ? "Скидка A" : "Скидка B" }),
      verdict: (text) => ({ matched: text.includes("Скидка"), evidence: text }),
    });
  }, 180_000);
  afterAll(async () => t?.teardown());

  it("watches: Продолжение с паузой", async () => {
    const now = (await t.env.currentTimeMs?.()) ?? Date.now();
    const spec = watchSpec(
      {
        onMatch: { then: { continueWithCooldown: "1d" } },
        exit: { expiresAt: new Date(Number(now) + 30 * 86_400_000).toISOString(), maxChecks: 6, maxConsecutiveErrors: 3 },
      },
      Number(now),
    );
    const result = await t.env.client.workflow.execute("watchWorkflow", { taskQueue: t.taskQueue, workflowId: spec.id, args: [{ spec }] });
    expect(result.status).toBe("limit");
    expect(t.notifications.length).toBeGreaterThanOrEqual(1);
    expect(t.notifications.length).toBeLessThan(6);
  }, 120_000);
});

describe("watches: Запрос статуса", () => {
  let t: WatchTestEnv;
  beforeAll(async () => {
    t = await createWatchTestEnv({
      page: () => ({ text: "Цены обычные" }),
      verdict: (text) => ({ matched: text.includes("Скидка"), evidence: text }),
    });
  }, 180_000);
  afterAll(async () => t?.teardown());

  it("watches: Запрос статуса", async () => {
    const now = (await t.env.currentTimeMs?.()) ?? Date.now();
    const spec = watchSpec({}, Number(now));
    const handle = await t.env.client.workflow.start("watchWorkflow", { taskQueue: t.taskQueue, workflowId: spec.id, args: [{ spec }] });
    const deadline = Date.now() + 10_000;
    while (t.checks.length < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(t.checks.length).toBeGreaterThanOrEqual(1);
    const state = await t.env.client.workflow.getHandle(spec.id).query(watchStateQuery);
    expect(state.checks).toBeGreaterThanOrEqual(1);
    expect(state.status).toBe("active");
    expect(state.expiresAt).toBe(spec.exit.expiresAt);
    expect(state.lastCheckAt).not.toBeNull();
    await t.env.client.workflow.getHandle(spec.id).signal(cancelSignal, { reason: "x" });
    await handle.result();
  }, 120_000);
});
