// Local demonstration records only. No proxy, URL, arbitrary SQL or access to real ERP tables.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import process from "node:process";
import console from "node:console";
import { Pool } from "pg";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { initial, sources, scenarios, fields } from "./cases.mjs";

const port = Number(process.env.MB_LAB_PORT ?? 18771);
const host = "127.0.0.1:" + port;
const db = new Pool({
  host: "127.0.0.1",
  port: Number(process.env.DEMO_DB_PORT ?? 15433),
  database: "erp",
  user: "mb_lab_service",
  password: process.env.MB_LAB_PASSWORD,
  statement_timeout: 5000,
  connectionTimeoutMillis: 5000,
});
db.on("error", () => console.error("Demo database disconnected"));
for (const { id } of scenarios) await db.query("INSERT INTO mb_lab.orders(id,data) VALUES ($1,$2) ON CONFLICT DO NOTHING", [id, initial]);
const id = z.enum(scenarios.map((s) => s.id));
const track = z.string().regex(/^[a-zA-Z0-9._/-]{1,128}$/);
const quantity = z.number().int().min(0).max(10000000);
const data = z.strictObject({
  stock: quantity,
  reserved: quantity,
  sold: quantity,
  price: quantity,
  cost: quantity,
  tracking: track.nullable(),
  quote: quantity,
  stage: z.string().trim().min(1).max(80),
  comment: z.string().trim().min(1).max(1000),
  debt: quantity,
  days: quantity,
  posted: track.nullable(),
});
const edit = z.discriminatedUnion("action", [
  z.strictObject({ id, revision: quantity, action: z.literal("save"), patch: data.partial() }),
  z.strictObject({ id, revision: quantity, action: z.literal("reset") }),
  z.strictObject({ id, revision: quantity, action: z.literal("step"), step: z.number().int().min(0).max(9) }),
]);
class Conflict extends Error {}
async function change(cmd) {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const {
      rows: [row],
    } = await client.query("SELECT * FROM mb_lab.orders WHERE id=$1 FOR UPDATE", [cmd.id]);
    if (!row) throw new Conflict();
    const write = cmd.action === "post";
    if (write) {
      if (row.operation === cmd.idempotencyKey && row.data.posted === cmd.value) {
        await client.query("COMMIT");
        return row.data;
      }
      if (row.data.posted !== null || row.data.tracking !== cmd.value) throw new Conflict();
    } else if (row.revision !== cmd.revision) throw new Conflict();
    const patch = write
      ? { posted: cmd.value }
      : cmd.action === "save"
        ? cmd.patch
        : cmd.action === "reset"
          ? initial
          : scenarios.find((s) => s.id === cmd.id).steps[cmd.step];
    if (!patch) throw new Conflict();
    const next = data.parse({ ...row.data, ...patch });
    const changed = Object.keys(next).filter((k) => next[k] !== row.data[k]);
    if (changed.length) {
      const operation = write ? cmd.idempotencyKey : changed.includes("posted") ? null : row.operation;
      await client.query("UPDATE mb_lab.orders SET data=$2,operation=$3,revision=revision+1,updated_at=now() WHERE id=$1", [
        cmd.id,
        next,
        operation,
      ]);
      await client.query("INSERT INTO mb_lab.changes(id,actor,fields) VALUES ($1,$2,$3)", [cmd.id, cmd.action, changed]);
      for (const [name, s] of Object.entries(sources)) {
        if (changed.some((k) => (s.variables ?? [s.field]).includes(k)))
          await client.query("INSERT INTO mb_tasks.outbox(tenant,source,object_key) VALUES ('acme',$1,$2)", [name, cmd.id]);
      }
    }
    await client.query("COMMIT");
    return next;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}
const output = (record) => ({ content: [{ type: "text", text: JSON.stringify(record) }], structuredContent: record });
async function mcp(req, res, body) {
  const server = new McpServer({ name: "task-lab", version: "1.0.0" });
  const readers = {
    read_erp: ["ERP", ["tracking", "stock", "reserved", "sold", "price", "cost"]],
    read_crm: ["CRM", ["stage", "comment", "quote"]],
    read_ledger: ["Учёт", ["posted", "days", "debt"]],
    read_metrics: ["Показатели ERP, CRM, учёта", sources.metrics.variables],
  };
  for (const [name, [label, keys]] of Object.entries(readers)) {
    server.registerTool(
      name,
      { description: label + ". Только демонстрационные заказы D-101…D-118", inputSchema: { id }, annotations: { readOnlyHint: true } },
      async ({ id }) => {
        const {
          rows: [row],
        } = await db.query("SELECT data FROM mb_lab.orders WHERE id=$1", [id]);
        return output(Object.fromEntries(keys.map((k) => [k, row.data[k]])));
      },
    );
  }
  server.registerTool(
    "fill_ledger",
    {
      description: "Демо. Условная запись трека после подтверждения владельца поручения.",
      inputSchema: { id, value: track, ifEmpty: z.literal(true), idempotencyKey: z.string().regex(/^[a-f0-9]{64}$/) },
    },
    async (input) => {
      try {
        const result = await change({ ...input, action: "post" });
        return output({ posted: result.posted });
      } catch {
        return { isError: true, content: [{ type: "text", text: "Запись не подтверждена. Сверьте источник и назначение." }] };
      }
    },
  );
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.once("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}
async function json(req) {
  let size = 0;
  const chunks = [];
  for await (const b of req) {
    size += b.length;
    if (size > 65536) throw new Conflict();
    chunks.push(b);
  }
  return JSON.parse(globalThis.Buffer.concat(chunks).toString("utf8"));
}
const runtime = process.env.MB_LAB_MODEL
  ? await (await import("./runtime.mjs")).startLab(db, host, { provider: process.env.MB_LAB_PROVIDER, id: process.env.MB_LAB_MODEL })
  : null;
const assets = new Map([
  ["/", "text/html"],
  ["/lab.css", "text/css"],
  ["/lab.js", "text/javascript"],
]);
const app = createServer(async (req, res) => {
  const path = req.url;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  const respond = (status, obj) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(obj));
  try {
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== "http://" + host)) return respond(403, {});
    if (req.method === "GET" && assets.has(path)) {
      const content = await readFile(new globalThis.URL(path === "/" ? "index.html" : path.slice(1), import.meta.url));
      return res.writeHead(200, { "Content-Type": assets.get(path) + "; charset=utf-8" }).end(content);
    }
    if (req.method === "GET" && path === "/state") {
      const rows = await db.query("SELECT id,data,revision,updated_at FROM mb_lab.orders ORDER BY id");
      const events = await db.query("SELECT id,seq,at,actor,fields FROM mb_lab.changes ORDER BY seq DESC LIMIT 60");
      return respond(200, { orders: rows.rows, events: events.rows, fields, scenarios, runs: await runtime?.state() });
    }
    if (req.method === "POST" && req.headers["content-type"]?.startsWith("application/json")) {
      if (path === "/mcp" && !req.headers.origin) return await mcp(req, res, await json(req));
      if (runtime && path === "/task" && req.headers["x-lab"] === "1" && req.headers.origin === "http://" + host)
        return respond(200, await runtime.run(await json(req)));
      if (path === "/change" && req.headers["x-lab"] === "1" && req.headers.origin === "http://" + host) {
        const next = await change(edit.parse(await json(req)));
        return respond(200, next);
      }
    }
    respond(405, {});
  } catch (e) {
    if (res.headersSent) return res.end();
    if (e instanceof Conflict) return respond(409, {});
    if (e instanceof z.ZodError || e instanceof SyntaxError) return respond(400, {});
    console.error("Lab request failed", e.code ?? e.name);
    respond(503, {});
  }
});
app.listen(port, "127.0.0.1", () => console.log("Demo stand ready", host));

process.once("SIGTERM", async () => {
  await runtime?.close();
  app.close();
  await db.end();
});
