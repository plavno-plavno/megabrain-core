import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { Pool } from "pg";
import { it, expect } from "vitest";
import { Bao } from "./bao.js";
import { ChatIndex } from "./chat-index.js";
import { Control } from "./control.js";
import { Projection } from "./projection.js";
import { listen } from "./http.js";
import { Store } from "./store.js";

const url = process.env.MB_CONNECTORS_TEST_DB;
it.skipIf(!url)("gateway -> controller -> registry projection: deny, pause, revoke, purge", async () => {
  const { connectorsRoute } = await import("../../gateway/dist/connectors.js");
  const pool = new Pool({ connectionString: url });
  const tenant = randomUUID();
  const key = randomUUID();
  const user = Math.ceil(Math.random() * 1e11);
  const source = {
    tenant,
    connection: randomUUID(),
    id: randomUUID(),
    mode: "bot",
    telegramUser: String(user),
    owner: "user:7",
    chat: "-13",
    audience: "shared:team",
    state: "active",
    since: new Date(0).toISOString(),
    days: 0,
    permit: randomUUID(),
    until: new Date(Date.now() + 600000).toISOString(),
  };
  const policy = { bot: true, account: false };
  let available = true;
  const projection = new Projection(
    pool,
    tenant,
    async (raw) => {
      const req = raw as { op: string; owner: string; space: string };
      if (!available) throw new Error("offline");
      if (req.op === "snapshot") return { sources: [source], policy };
      if (req.op === "view" && req.owner === "user:9" && req.space === "team") return { allowed: true };
      if (req.owner !== source.owner || req.space !== "team") throw new Error("not_found");
      if (req.op === "list") return { sources: [source], policy };
      source.state = (
        { pause: "paused", resume: "active", revoke: "revoked", delete: "deleted" } as Record<string, string>
      )[req.op]!;
      return { state: source.state };
    },
    { telegramUser: user, id: source.connection },
  );
  const control = new Control(projection, new Bao("http://127.0.0.1", "fake", tenant), "/unused");
  const internal = await listen(control, key, 0);
  const handler = connectorsRoute(
    {
      verifier: {
        verifySession: async (token: string) => ({
          tenant: token === "foreign" ? "wrong" : tenant,
          sub: token === "foreignUser" ? "user:9" : "user:7",
          device_id: token,
          sid: "test",
        }),
      },
      revocations: { isRevoked: async (id: string) => id === "blocked" },
      spaceAccess: {
        getMember: async (_: string, space: string, userId: string) => ({
          role: space === "viewer" || userId === "user:9" ? "viewer" : "editor",
        }),
      },
    } as never,
    (internal.address() as AddressInfo).port,
    key,
  )!;
  const gateway = createServer(handler);
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const send = (op: string, token = "ok", space = "team", extra = {}) =>
    fetch("http://127.0.0.1:" + (gateway.address() as AddressInfo).port + "/v1/connectors", {
      method: "POST",
      headers: { authorization: "Bearer " + token },
      body: JSON.stringify({ command: op === "list" ? { op } : { op, id: source.id }, space, ...extra }),
    });
  try {
    await pool.query(await readFile(new URL("../schema.sql", import.meta.url), "utf8"));
    expect((await send("list", "foreign")).status).toBe(404);
    expect((await send("list", "foreignUser")).status).toBe(403);
    expect((await send("list", "blocked")).status).toBe(403);
    expect((await send("list", "ok", "viewer")).status).toBe(403);
    expect((await send("list", "ok", "team", { owner: "user:8" })).status).toBe(400);
    expect(await (await send("list")).json()).toMatchObject({ sources: [{ state: "active" }] });
    const store = new Store(pool, { id: source.connection, tenant, telegramUser: user, mode: "bot" }, projection);
    const write = (n: number) =>
      store.commit(
        [{ kind: "text", author: "a", key: "bot:" + n, chat: "-13", text: "synthetic", sent: 120, revision: 120 }],
        n,
      );
    const count = async () =>
      (await pool.query("SELECT * FROM meridian_connectors.messages WHERE tenant=$1", [tenant])).rowCount;
    await write(1);
    const index = new ChatIndex(projection);
    const [event] = (await index.execute({ tenant, op: "pending" })) as object[];
    await index.execute({ tenant, op: "commit", event });
    const view = (space = "team") =>
      send("fragment", "foreignUser", space, {
        command: { op: "fragment", sourceId: "external_chat/" + source.id + "/bot:1", versionId: "120" },
      });
    expect(await (await view()).json()).toMatchObject({ text: expect.stringContaining("synthetic") });
    expect((await view("another")).status).toBe(404);
    expect((await send("pause", "foreignUser")).status).toBe(403);
    available = false;
    await expect(write(2)).rejects.toThrow("offline");
    expect(await store.offset()).toBe(1);
    available = true;
    expect((await send("pause")).status).toBe(200);
    await write(2);
    expect(await count()).toBe(1);
    expect((await send("resume")).status).toBe(200);
    await write(3);
    expect(await count()).toBe(2);
    expect((await send("revoke")).status).toBe(200);
    expect((await view()).status).toBe(404);
    await write(4);
    expect(await count()).toBe(2);
    expect(await store.selections()).toEqual([]);
    expect((await send("delete")).status).toBe(200);
    expect(await count()).toBe(0);
  } finally {
    gateway.close();
    internal.close();
    await control.close();
    await pool.query("DELETE FROM meridian_connectors.bindings WHERE tenant=$1", [tenant]);
    await pool.query("DELETE FROM meridian_connectors.sessions WHERE tenant=$1", [tenant]);
    await pool.end();
  }
});
