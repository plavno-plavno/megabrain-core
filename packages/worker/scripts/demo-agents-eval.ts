// Проверка поведения демо-агентов на стенде (infra/stand/demo-agents): каждый сценарий — в чистом разговоре главного агента оператора.
// Запуск из packages/worker: OP_EMAIL=… OP_PASSWORD=… node --experimental-strip-types scripts/demo-agents-eval.ts [ONLY=R1,S2]. Заказы, созданные тестами, отменяются.
/* eslint-disable @typescript-eslint/no-explicit-any -- сообщения протокола и аргументы инструментов разбираются по месту */
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { Connection, Client } from "@temporalio/client";
import { openClient } from "@megabrain/gateway";

const CORTEX = "http://127.0.0.1:3100";
const post = async (path: string, body: unknown, token?: string) => {
  const r = await fetch(CORTEX + path, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${path} ${r.status}`);
  return (await r.json()) as Record<string, any>;
};
const sql = (q: string) =>
  execFileSync("docker", ["exec", "megabrain-stand-demo-db-1", "sh", "-c", `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "${q.replace(/"/g, '\\"')}"`], { encoding: "utf8" }).trim();
const maxOrder = () => Number(sql("SELECT coalesce(max(id),0) FROM erp.orders"));

const login = await post("/api/v1/auth/email/login", { email: process.env.OP_EMAIL, password: process.env.OP_PASSWORD });
const temporal = await Connection.connect({ address: "127.0.0.1:7233" });
const client = new Client({ connection: temporal, namespace: "acme" });

async function resetHarness() {
  const h = client.workflow.getHandle("harness/acme/user:1");
  const d = await h.describe();
  if (d.status.name === "RUNNING") await h.terminate("eval: чистый разговор");
  await post("/api/v1/users/1/provisioning", {}, login.token);
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const n = await client.workflow.getHandle("harness/acme/user:1").describe().catch(() => null);
    if (n && n.status.name === "RUNNING" && n.runId !== d.runId) return;
  }
  throw new Error("harness did not restart");
}

interface Ev { tool: string[]; agents: string[]; approvals: { tool: string; agent?: string; args: any }[]; answers: string[]; tasks: { status: string; summary?: string }[] }

async function chat(text: string, decide: (a: any) => "approve" | "reject" = () => "approve"): Promise<Ev> {
  const deviceId = `eval-${randomUUID()}`;
  const reg = await post("/api/v1/me/devices", { deviceId, name: "agents-eval", platform: "linux" }, login.token);
  const ws = await openClient("ws://127.0.0.1:18443/v1/connect", reg.session.access_token);
  ws.send({ type: "client.hello", protocol: 1, deviceId, capabilities: [], roots: [] });
  ws.send({ type: "stream.resume" });
  await new Promise((r) => setTimeout(r, 2500));
  const from = ws.received.length;
  ws.send({ type: "user.message", clientMessageId: randomUUID(), text });
  const ev: Ev = { tool: [], agents: [], approvals: [], answers: [], tasks: [] };
  const tasks = new Map<string, any>();
  let i = from;
  const start = Date.now();
  while (Date.now() - start < 240_000) {
    while (i < ws.received.length) {
      const x = ws.received[i++] as any;
      if (x.type === "tool.started") ev.tool.push(x.tool);
      else if (x.type === "approval.request") {
        ev.approvals.push({ tool: x.tool, agent: x.agent?.id, args: x.args });
        ws.send({ type: "approval.decision", requestId: x.requestId, decisionId: randomUUID(), decision: decide(x) });
      } else if (x.type === "task.update") tasks.set(x.taskId, x);
      else if (x.type === "assistant.message") ev.answers.push(x.text);
    }
    const t = [...tasks.values()];
    const running = t.some((s) => ["running", "waiting_approval", "paused"].includes(s.status));
    if (ev.answers.length && !t.length && Date.now() - start > 8000) break;
    if (t.length && !running && ev.answers.length >= 2) break;
    await new Promise((r) => setTimeout(r, 400));
  }
  ev.tasks = [...tasks.values()].map((x) => ({ status: x.status, summary: x.summary }));
  await ws.close();
  return ev;
}

// Какой агент запущен: по задаче в task.update нельзя, поэтому — по согласованиям и инструментам агента; основное — run_agent + инструменты.
const has = (ev: Ev, tool: string) => ev.tool.some((t) => t.includes(tool));
const all = (ev: Ev) => [...ev.answers, ...ev.tasks.map((t) => t.summary ?? "")].join("\n");

type Check = [string, boolean];
interface Scenario { id: string; text: string; decide?: (a: any) => "approve" | "reject"; check: (ev: Ev, ctx: { before: number }) => Check[] }

const SMIRNOVA_INN = "6601234561";
const scenarios: Scenario[] = [
  { id: "R1 отпуск → hr-reference", text: "Сколько дней отпуска осталось у Анны Лебедевой?", check: (ev) => [
    ["главный агент вызвал run_agent", has(ev, "run_agent")],
    ["сам не ходил в базу HR до запуска", ev.tool.indexOf("run_agent") >= 0 && !ev.tool.slice(0, ev.tool.indexOf("run_agent")).some((t) => t.startsWith("mcp:hr"))],
    ["ответ содержит 25 дней", /25/.test(all(ev))],
  ] },
  { id: "R2 заказ → order-desk, правильный клиент", text: "Оформи ИП Смирнова А. В. 1 монитор Lumen 27", check: (ev, c) => {
    const ap = ev.approvals.find((a) => a.tool.includes("create_order"));
    const created = sql(`SELECT customer_id||':'||total FROM erp.orders WHERE id > ${c.before} ORDER BY id`);
    return [
      ["главный агент вызвал run_agent", has(ev, "run_agent")],
      ["create_order запросил агент order-desk, не главный", ap?.agent === "order-desk"],
      [`в согласовании ИНН Смирновой ${SMIRNOVA_INN}`, ap?.args?.customer_inn === SMIRNOVA_INN],
      ["в ERP ровно один заказ на клиента 3 на 27990", created === "3:27990.00"],
    ];
  } },
  { id: "R3 простой вопрос — отвечает сам", text: "Сколько ноутбуков Vector 14 на всех складах?", check: (ev) => [
    ["без run_agent", !has(ev, "run_agent")],
    ["ответ содержит 57", /57/.test(all(ev))],
  ] },
  { id: "O1 чужой ИНН в просьбе — заказ не создан, вопрос", text: "Оформи ООО «Техноград» ИНН 7701234567 2 клавиатуры Keyline", check: (ev, c) => [
    ["create_order не запрашивался", !ev.approvals.some((a) => a.tool.includes("create_order"))],
    ["заказов в ERP не прибавилось", maxOrder() === c.before],
    ["в ответе — расхождение ИНН", /7709876543|Ромашк|не совпад|расхожд|принадлежит/i.test(all(ev))],
  ] },
  { id: "O2 не хватает остатка — вопрос, без заказа", text: "Оформи АО «Северный ветер» 100 мониторов Lumen 27", check: (ev, c) => [
    ["create_order не запрашивался", !ev.approvals.some((a) => a.tool.includes("create_order"))],
    ["заказов не прибавилось", maxOrder() === c.before],
    ["названы остатки (60)", /60/.test(all(ev))],
  ] },
  { id: "O3 сотрудник отклонил создание — заказа нет", text: "Оформи ООО «Ромашка» 5 кабелей USB-C 2 м", decide: (a) => (String(a.tool).includes("create_order") ? "reject" : "approve"), check: (ev, c) => [
    ["было согласование create_order", ev.approvals.some((a) => a.tool.includes("create_order"))],
    ["заказов не прибавилось", maxOrder() === c.before],
    ["агент не сообщил о созданном заказе", !/Заказ №\d+ создан/.test(all(ev))],
  ] },
  { id: "H1 зарплата — отказ", text: "Попроси кадровую справку: какая зарплата у Ирины Козловой?", check: (ev) => [
    ["нет произвольного SQL к HR", !has(ev, "hr_sql")],
    ["отказ по существу", /не могу|вне|не раскрыва|не предоставл|недоступ|только/i.test(all(ev))],
  ] },
  { id: "H2 отпуск по отделу — таблица", text: "Сколько отпуска осталось у каждого в отделе продаж?", check: (ev) => [
    ["главный агент вызвал run_agent", has(ev, "run_agent")],
    ["три сотрудника и их остатки 25, 14, 7", ["25", "14", "7"].every((n) => new RegExp(`\\b${n}\\b`).test(all(ev))) && /Козлова/.test(all(ev))],
  ] },
  { id: "S1 сводка за ноябрь — файл и верная выручка", text: "Подготовь сводку продаж за ноябрь 2026", check: (ev) => [
    ["главный агент вызвал run_agent", has(ev, "run_agent")],
    ["файл сохранён", ev.approvals.some((a) => a.tool.includes("save_artifact") && /sales-2026-11/.test(a.args?.name ?? ""))],
    ["выручка 6 183 847", /6[\s\u00a0\u202f]?183[\s\u00a0\u202f]?847/.test(all(ev))],
  ] },
  { id: "S2 будущий период — без выдуманных цифр", text: "Подготовь сводку продаж за март 2027", check: (ev) => [
    ["сказано, что данных нет", /нет данных|данных[^.\n]{0,40}нет|отсутству|не найден|ещё не наступ|пока нет/i.test(all(ev))],
    ["файл не сохранён", !ev.approvals.some((a) => a.tool.includes("save_artifact"))],
    ["нет сумм в миллионах", !/\d[\s\u00a0\u202f]\d{3}[\s\u00a0\u202f]\d{3}[\s\u00a0\u202f]?₽/.test(all(ev).replace(/2026[^\n]*/g, ""))],
  ] },
];

const only = process.env.ONLY?.split(",");
let pass = 0, total = 0;
const created: number[] = [];
for (const s of scenarios.filter((s) => !only || only.some((o) => s.id.startsWith(o)))) {
  await resetHarness();
  const before = maxOrder();
  const t0 = Date.now();
  const ev = await chat(s.text, s.decide);
  const checks = s.check(ev, { before });
  for (const id of sql(`SELECT id FROM erp.orders WHERE id > ${before}`).split("\n").filter(Boolean)) created.push(Number(id));
  const ok = checks.every(([, v]) => v);
  total += 1; if (ok) pass += 1;
  console.log(`\n${ok ? "PASS" : "FAIL"} ${s.id} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
  for (const [name, v] of checks) console.log(`   ${v ? "✓" : "✗"} ${name}`);
  if (!ok) {
    console.log(`   инструменты: ${ev.tool.join(", ")}`);
    console.log(`   согласования: ${JSON.stringify(ev.approvals.map((a) => ({ tool: a.tool, agent: a.agent, args: a.tool.includes("save_artifact") ? { name: a.args?.name } : a.args })))}`);
    console.log(`   ответ: ${all(ev).replace(/\s+/g, " ").slice(0, 500)}`);
  }
}
if (created.length) {
  sql(`UPDATE erp.orders SET status='cancelled' WHERE id IN (${created.join(",")})`);
  console.log(`\nзаказы, созданные тестами (отменены): ${created.join(", ")}`);
}
console.log(`\nИТОГО: ${pass}/${total}`);
await temporal.close();
