import { expect, it, vi } from "vitest";
import { publishTaskBatch, taskTopic } from "./task-outbox.js";

const row = { eventId: "evt-1", name: "orders", object: "4321" };
function fake(rows: unknown[]) {
  const query = vi.fn(async (_sql: string, _params?: string[]) => ({ rows }));
  const release = vi.fn();
  const db = { connect: async () => ({ query, release }) };
  const run = (send: Parameters<typeof publishTaskBatch>[2]) => publishTaskBatch(db as never, "acme", send);
  return { query, release, run };
}
it("публикует только ключи своего tenant и дожидается подтверждения перед COMMIT", async () => {
  const { query, run, release } = fake([row]);
  const count = await run(async (messages) => {
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1]?.[1]).toEqual(["acme"]);
    expect(messages).toEqual([{ topic: "mb.in.acme.tasks", key: '["orders","4321"]', value: JSON.stringify(row) }]);
  });
  expect(count).toBe(1);
  expect(query).toHaveBeenLastCalledWith("COMMIT");
  expect(release).toHaveBeenCalledWith(false);
});
it("пустая очередь не обращается к брокеру", async () => {
  const send = vi.fn();
  expect(await fake([]).run(send)).toBe(0);
  expect(send).not.toHaveBeenCalled();
});
it("при сбое брокера возвращает всю пачку", async () => {
  const { query, run } = fake([row, { ...row, eventId: "evt-2" }]);
  await expect(
    run(async () => {
      throw Error("offline");
    }),
  ).rejects.toThrow("offline");
  expect(query).toHaveBeenLastCalledWith("ROLLBACK");
});
it("не пересылает содержимое записи даже при неверной выборке", async () => {
  const { query, run } = fake([{ ...row, tracking: "private" }]);
  const send = vi.fn();
  await expect(run(send)).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
  expect(query).toHaveBeenLastCalledWith("ROLLBACK");
  expect(() => taskTopic("a.b")).toThrow();
});
