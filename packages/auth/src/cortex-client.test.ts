import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startStub, type RunningStub } from "@megabrain/cortex-stub";
import { CortexClient } from "./cortex-client.js";

describe("CortexClient.listUserSpaces", () => {
  let stub: RunningStub;
  let client: CortexClient;

  beforeAll(async () => {
    stub = await startStub();
    client = new CortexClient(stub.clientOptions);
  });

  afterAll(async () => {
    await stub.close();
  });

  it("возвращает slug и description в списке пространств пользователя", async () => {
    const res = await client.listUserSpaces("user:42");
    expect(res.spaces).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "spc_finance",
          title: "Финансы и отчётность",
          slug: "finance",
          description: "Бюджеты, квартальные отчёты и инвойсы",
          role: "owner",
          status: "active",
        }),
        expect.objectContaining({
          id: "spc_archive",
          title: "Архивный проект",
          slug: "archive-2025",
          status: "archived",
        }),
      ]),
    );
  });
});
