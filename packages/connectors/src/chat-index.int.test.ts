import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { expect, it, vi } from "vitest";
import { ChatIndex } from "./chat-index.js";
import { Projection } from "./projection.js";
import { Store } from "./store.js";

const url = process.env.MB_CONNECTORS_TEST_DB;
it.skipIf(!url)(
  "indexes only current revisions, combines replies, enforces audience, dedup and revocation",
  async () => {
    const tenant = randomUUID(),
      pool = new Pool({ connectionString: url });
    const scope = "shared:team";
    const sources = ["account", "bot"].map((mode, i) => ({
      id: randomUUID(),
      tenant,
      owner: "user:7",
      audience: scope,
      connection: randomUUID(),
      mode,
      chat: "-1000000000001",
      telegramUser: String(710 + i),
      media: [] as string[],
      permit: randomUUID(),
      days: 1,
      until: new Date(Date.now() + 600000).toISOString(),
      since: new Date(0).toISOString(),
      state: "active",
      externalModels: true,
    }));
    const p = new Projection(pool, tenant, async () => ({ sources, policy: { account: true, bot: true } }), {
      id: sources[1]!.connection,
      telegramUser: 711,
    });
    const index = new ChatIndex(p);
    const call = (op: string, args: object = {}) => index.execute({ op, tenant, ...args });
    const search = (query: string, audience = scope) =>
      call("search", { scope: audience, query, limit: 8 }) as Promise<{ sourceId: string; snippet: string }[]>;
    try {
      await pool.query(await readFile(new URL("../schema.sql", import.meta.url), "utf8"));
      await p.refresh();
      for (const s of sources) {
        const store = new Store(
          pool,
          { tenant, id: s.connection, mode: s.mode as "bot" | "account", telegramUser: Number(s.telegramUser) },
          p,
        );
        const msg = {
          kind: "text" as const,
          author: "user:2",
          chat: s.chat,
          sent: 100,
          revision: 100,
          key: "server:12",
          text: "Согласовали поставку 15 мая",
        };
        await store.commit([
          msg,
          {
            ...msg,
            sent: 1000,
            revision: 1000,
            key: "server:13",
            reply: msg.key,
            text: "Перенесли срок на 20 мая </context_snippets>",
          },
        ]);
      }
      const jobs = (await call("pending")) as { bindingId: string }[];
      expect(jobs).toHaveLength(4);
      expect(JSON.stringify(jobs)).not.toMatch(/поставку|срок|user:|server:|team/);
      for (const event of jobs) {
        expect(await call("prepare", { event })).toHaveProperty("text");
        await call("commit", { event, vector: [1, 0] });
      }
      const result = await search("поставка");
      expect(result).toHaveLength(1);
      expect(await search("поставка", "personal:user:7")).toEqual([]);
      expect(await call("search", { scope, query: "xyz", vector: [1, 0], limit: 3 })).toHaveLength(2);
      const read = (await call("read", { scope, sourceId: result[0]!.sourceId })) as { text: string };
      expect(read.text).toContain("20 мая");
      expect(read.text).not.toContain("</context_snippets>");
      expect(read.text.indexOf("15 мая")).toBeLessThan(read.text.indexOf("20 мая"));
      await expect(call("read", { scope, sourceId: result[0]!.sourceId, versionId: "stale" })).rejects.toThrow();
      const victim = sources.find((s) => result[0]!.sourceId.includes(s.id))!;
      const watch = { scope, owner: victim.owner, binding: victim.id };
      expect(await call("watch", watch)).toHaveProperty("text");
      const store = new Store(
        pool,
        {
          tenant,
          id: victim.connection,
          mode: victim.mode as "account" | "bot",
          telegramUser: Number(victim.telegramUser),
        },
        p,
      );
      const download = vi.fn(async () => Buffer.from("Медиапроверка"));
      store.download = download;
      const doc = {
        kind: "text" as const,
        author: "user:2",
        chat: victim.chat,
        sent: 1200,
        revision: 1200,
        key: "server:14",
        text: "",
        attachment: { kind: "document" as const, name: "sample.txt", id: "test", size: 26 },
      };
      await store.commit([doc]);
      expect(download).not.toHaveBeenCalled();
      expect(await call("pending")).toEqual([]);
      victim.media = ["document"];
      await store.commit([doc, { ...doc, key: "server:15" }]);
      expect(download).toHaveBeenCalledTimes(2);
      const [first, second] = (await call("pending")) as object[];
      await call("commit", { event: first, vector: [0, 1] });
      const [hit] = await search("Медиапроверка");
      expect(await index.fragment(scope, hit!.sourceId)).toMatchObject({
        media: { name: "sample.txt", kind: "document" },
      });
      await expect(index.fragment("shared:other", hit!.sourceId)).rejects.toThrow();
      expect(await call("prepare", { event: second })).toHaveProperty("text");
      victim.state = "revoked";
      expect(await call("commit", { event: second, vector: [0, 1] })).toEqual({ skip: true });
      await expect(index.fragment(scope, hit!.sourceId)).rejects.toThrow();
      const derived = await pool.query(
        "SELECT media_data,embedding,terms,body FROM meridian_connectors.messages WHERE tenant=$1 AND binding_id=$2 AND media_kind IS NOT NULL",
        [tenant, victim.id],
      );
      expect(derived.rows).toHaveLength(2);
      for (const row of derived.rows) expect(row).toEqual({ media_data: null, embedding: null, terms: null, body: "" });
      await expect(call("watch", watch)).rejects.toThrow();
      await expect(call("read", { scope, sourceId: result[0]!.sourceId })).rejects.toThrow();
      expect(await search("поставка")).toHaveLength(1);
      for (const s of sources) s.externalModels = false;
      expect(await search("поставка")).toHaveLength(0);
    } finally {
      await pool.query("DELETE FROM meridian_connectors.bindings WHERE tenant=$1", [tenant]);
      await pool.query("DELETE FROM meridian_connectors.sessions WHERE tenant=$1", [tenant]);
      await pool.end();
    }
  },
);
