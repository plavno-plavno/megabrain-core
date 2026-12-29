import { createServer } from "node:http";
import { once } from "node:events";
import { timingSafeEqual } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Pool } from "pg";
import { z } from "zod";
import { Bao } from "./bao.js";
import { ChatIndex } from "./chat-index.js";
import { Health } from "./health.js";
import { Control, envelope } from "./control.js";
import { Projection, registry } from "./projection.js";

const safe = new Set([
  "not_found",
  "forbidden",
  "group_access_denied",
  "invalid_group",
  "invalid_stage",
  "login_pending",
  "bot_unavailable",
  "password_rejected",
  "not_ready",
  "invalid_selection",
  "expired",
]);
export async function listen(
  control: Pick<Control, "execute">,
  token: string,
  port: number,
  index?: ChatIndex,
  health?: Health,
) {
  if (token.length < 32) throw new Error("invalid_service_token");
  const expected = Buffer.from("Bearer " + token);
  const key = process.env.MB_CONNECTORS_INDEX_TOKEN;
  if (key && (key.length < 32 || key === token)) throw new Error("invalid_index_token");
  const internal = key ? Buffer.from("Bearer " + key) : undefined;
  const server = createServer({ requestTimeout: 15000 }, async (req, res) => {
    res.setHeader("cache-control", "no-store");
    res.setHeader("content-type", "application/json");
    if (health && req.method === "GET") {
      if (req.url === "/metrics") {
        res.setHeader("content-type", "text/plain; version=0.0.4");
        res.end(health.metrics());
        return;
      }
      if (req.url === "/readyz") {
        const state = health.snapshot();
        res.writeHead(state.ready ? 200 : 503).end(JSON.stringify(state));
        return;
      }
    }
    const auth = Buffer.from(req.headers.authorization ?? "");
    const isIndex = req.url === "/internal/chat-index" && index && internal;
    const required = isIndex ? internal : expected;
    if (
      req.method !== "POST" ||
      (!isIndex && req.url !== "/internal/connectors") ||
      auth.length !== required.length ||
      !timingSafeEqual(auth, required)
    ) {
      res.writeHead(403).end("{}");
      return;
    }
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        if ((size += chunk.length) > (isIndex ? 512000 : 16384)) {
          res.writeHead(413).end("{}");
          return;
        }
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (health?.locked) {
        if (isIndex) {
          if (!["pending", "search"].includes(body?.op)) throw new Error("forbidden");
          if (body.op === "pending") health.polled();
          res.end("[]");
          return;
        }
        if (envelope.parse(body).command.op !== "list") throw new Error("forbidden");
      }
      const result = await (isIndex ? index : control).execute(body);
      if (isIndex && body.op === "pending") health?.polled();
      res.end(JSON.stringify(result));
    } catch (e) {
      const code =
        e instanceof Error && safe.has(e.message)
          ? e.message
          : e instanceof z.ZodError || e instanceof SyntaxError
            ? "invalid_request"
            : "unavailable";
      res
        .writeHead(code === "not_found" ? 404 : code === "forbidden" ? 403 : code === "unavailable" ? 503 : 400)
        .end(JSON.stringify({ code }));
    }
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return server;
}

const settings = z.object({
  MB_TENANT: z.string().regex(/^[\w-]{1,100}$/),
  MB_CONNECTORS_PORT: z.coerce.number().int().min(1).max(65535),
  MB_CONNECTORS_TOKEN: z.string().min(32),
  MB_CONNECTORS_CORTEX_URL: z.string(),
  MB_CONNECTORS_CORTEX_TOKEN: z.string().min(1),
  MB_VAULT_ADDR: z.string(),
  MB_VAULT_TOKEN: z.string().min(1),
  MB_CONNECTORS_LOCKED: z.enum(["0", "1"]).default("0"),
  MB_CONNECTORS_BOT: z.enum(["0", "1"]).default("0"),
});
export async function manage(pool: Pool, root: string, signal: AbortSignal) {
  const env = settings.parse(process.env);
  const vault = new Bao(env.MB_VAULT_ADDR, env.MB_VAULT_TOKEN, env.MB_TENANT);
  const locked = env.MB_CONNECTORS_LOCKED === "1";
  const bot = !locked && env.MB_CONNECTORS_BOT === "1" ? await vault.bot() : undefined;
  const call = registry(env.MB_CONNECTORS_CORTEX_URL, env.MB_CONNECTORS_CORTEX_TOKEN, env.MB_TENANT);
  const projection = new Projection(pool, env.MB_TENANT, call, bot);
  const control = new Control(projection, vault, root, bot?.token);
  const health = new Health(locked, () => control.unavailableCount, !!process.env.MB_CONNECTORS_INDEX_TOKEN);
  const handler = locked
    ? {
        async execute(raw: unknown) {
          const actor = envelope.parse(raw);
          if (actor.tenant !== env.MB_TENANT || actor.command.op !== "list") throw new Error("forbidden");
          await call({ op: "list", owner: actor.owner, space: actor.space });
          return { locked: true, policy: { account: false, bot: false }, sources: [] };
        },
      }
    : control;
  const server = await listen(
    handler,
    env.MB_CONNECTORS_TOKEN,
    env.MB_CONNECTORS_PORT,
    new ChatIndex(projection),
    health,
  );
  try {
    while (!signal.aborted) {
      try {
        if (locked) {
          const state = (await call({ op: "snapshot" })) as {
            policy: { account: boolean; bot: boolean; externalModels: boolean };
          };
          if (state.policy.account || state.policy.bot || state.policy.externalModels)
            throw new Error("policy_mismatch");
        } else await control.tick();
        await health.check(pool, env.MB_TENANT);
      } catch {
        health.failed();
        console.error("meridian-connectors: registry reconciliation failed");
      }
      await delay(5000, undefined, { signal }).catch(() => undefined);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await control.close();
  }
}
