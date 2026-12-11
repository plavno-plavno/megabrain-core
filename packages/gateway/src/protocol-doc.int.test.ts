import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestGateway, type TestGateway } from "./testing.js";

// Task 8.9: the session example from docs/protocol.md replays via the test client without protocol errors.
describe("client-gateway: пример сессии из docs/protocol.md", () => {
  let t: TestGateway;
  beforeAll(async () => {
    t = await startTestGateway();
  });
  afterAll(async () => t?.close());

  it("каждое сообщение примера принимается шлюзом", async () => {
    const doc = await readFile(fileURLToPath(new URL("../../../docs/protocol.md", import.meta.url)), "utf8");
    const block = /```jsonl\n([\s\S]*?)```/.exec(doc)?.[1] ?? "";
    const messages = block.trim().split("\n").filter(Boolean);
    expect(messages.length).toBeGreaterThanOrEqual(5);
    t.runtime.approvals.set("harness/acme/user:42|call-2", "user:42");
    const c = await t.connect(await t.sessionToken("user:42", "dev-1"));
    for (const m of messages) {
      c.send(m);
      await new Promise((r) => setTimeout(r, 100));
    }
    // No protocol errors (the example cursor may be stale — in that case a snapshot is returned rather than an error).
    expect(c.received.filter((m) => m.type === "error")).toEqual([]);
    expect(t.runtime.messages.map((m) => m.text)).toEqual(["Найди договоры с поставщиком Ромашка"]);
    expect(t.runtime.decisions.map((d) => d.input.decision)).toEqual(["approve"]);
    expect((await t.presence.list("acme", "user:42")).map((p) => p.capabilities)).toEqual([["fs.search", "fs.read"]]);
  });
});
