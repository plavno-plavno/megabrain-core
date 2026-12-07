import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openClient, startTestGateway, type TestGateway } from "./testing.js";

// Задача 8.8: шлюз без состояния — два экземпляра, один перезапускается посреди диалога.
describe("client-gateway: Шлюз без состояния диалога", () => {
  let t: TestGateway;
  beforeAll(async () => {
    t = await startTestGateway();
  });
  afterAll(async () => t?.close());

  it("client-gateway: Перезапуск шлюза и harness: Диалог с разных устройств — клиент переподключается к другому экземпляру и продолжает диалог", async () => {
    const second = await t.startAnother();
    const key = "harness/acme/user:42";
    const desk = await openClient(t.gateway.url, await t.sessionToken("user:42", "dev-1"));
    const phone = await openClient(second.url, await t.sessionToken("user:42", "dev-2"));
    desk.send({ type: "stream.resume" });
    phone.send({ type: "stream.resume" });
    await new Promise((r) => setTimeout(r, 300));
    desk.send({ type: "user.message", clientMessageId: "m1", text: "начали" });
    await t.stream.publish(key, { type: "assistant.delta", responseId: "r1", text: "Отве" });
    const firstDelta = await desk.waitFor((m) => m.type === "assistant.delta");
    const cursor = "cursor" in firstDelta ? firstDelta.cursor : "";

    // Экземпляр шлюза десктопа упал посреди ответа.
    await t.gateway.close();
    await t.stream.publish(key, { type: "assistant.delta", responseId: "r1", text: "т" });
    await t.stream.publish(key, { type: "assistant.message", responseId: "r1", text: "Ответ" });

    // Десктоп переподключается ко второму экземпляру со своим курсором.
    const desk2 = await openClient(second.url, await t.sessionToken("user:42", "dev-1"));
    desk2.send({ type: "stream.resume", cursor });
    const final = await desk2.waitFor((m) => m.type === "assistant.message");
    expect(final).toMatchObject({ text: "Ответ" });
    expect(desk2.received.filter((m) => m.type === "assistant.delta").map((m) => ("text" in m ? m.text : ""))).toEqual(["т"]);
    // Второе устройство всё время было на втором экземпляре и получило весь ответ.
    await phone.waitFor((m) => m.type === "assistant.message");
    expect(phone.received.filter((m) => m.type === "assistant.delta")).toHaveLength(2);
    expect(t.runtime.messages.map((m) => m.text)).toEqual(["начали"]);
    await desk2.close();
    await phone.close();
    await desk.close();
  });
});
