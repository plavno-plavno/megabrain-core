import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestGateway, type TestGateway } from "./testing.js";

describe("client-gateway: дымовой", () => {
  let t: TestGateway;
  beforeAll(async () => {
    t = await startTestGateway();
  });
  afterAll(async () => t?.close());

  it("реплика уходит в harness пользователя из токена, поток доходит до клиента", async () => {
    const c = await t.connect(await t.sessionToken("user:42", "dev-1"));
    c.send({ type: "client.hello", protocol: 1, deviceId: "dev-1", capabilities: [], roots: [] });
    c.send({ type: "stream.resume" });
    c.send({ type: "user.message", clientMessageId: "m1", text: "привет" });
    await new Promise((r) => setTimeout(r, 200));
    expect(t.runtime.messages).toEqual([{ tenant: "acme", userId: "user:42", clientMessageId: "m1", text: "привет", deviceId: "dev-1" }]);
    await t.stream.publish("harness/acme/user:42", { type: "assistant.message", responseId: "r1", text: "здравствуйте" });
    const m = await c.waitFor((x) => x.type === "assistant.message");
    expect(m).toMatchObject({ type: "assistant.message", text: "здравствуйте" });
  });
});
