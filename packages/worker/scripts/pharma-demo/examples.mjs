// Optional live generation on the local demo. Only use with the original synthetic conversations.
import { Client, Connection } from "@temporalio/client";
import { spaceThreadWorkflowId, threadSnapshotQuery, threadMessageSignal } from "@megabrain/workflows";
import { rooms, profiles, query, quote } from "./local.mjs";
import { agents, people } from "./team.mjs";
import { sheetPath } from "./workbook.mjs";
import { chats } from "./chats.mjs";
import assert from "node:assert/strict";
import console from "node:console";
import { setTimeout as sleep } from "node:timers/promises";

const examples = [
  [
    "board",
    7,
    "sale",
    "docs",
    "Мне через пять минут выступать. Дай одну фразу для совета про четвёртый сценарий из этой переписки. Назови оба условия, прогноз и разрыв до плана. До 35 слов, только текст в чат, файл не создавай.",
  ],
  [
    "board",
    4,
    "bi",
    "html",
    "Создай интерактивную HTML-страницу «Тервия · декабрь» с переключателем трёх сценариев для совета. План 120 000 упаковок, факт по 21.12.2026 — 84 600. Прогноз без БалтикЛайн 112 400, база 116 400, с допоставкой СеверМед 118 800. Переключатель меняет итог месяца, процент плана и разрыв в упаковках. Тёмная тема, компактный график, всё на русском.",
    "html",
  ],
  [
    "board",
    5,
    "ceo",
    "docs",
    "Создай в Word одностраничный проект протокола штаба «Тервия Фарма» за 22 декабря 2026. План отгрузок 120 000 уп., базовый прогноз 116 400. Таблица из трёх поручений. Артём Соколов сверяет платёж БалтикЛайн 23.12 к 16:00, Нина Белова сообщает статус OV-2612B 25.12 к 15:00, София Антонова пересчитывает прогноз 25.12 к 16:00. Время МСК. Дата второй поставки не подтверждена. Сохрани DOCX в этом пространстве.",
    "docx",
  ],
  [
    "orders",
    5,
    "cs",
    "terms",
    "Сверь 45006241 со снимком СМ-17 и живой выпиской по OV-2612B. Сравни 9 600 и 9 400 упаковок. В каком случае нужно отдельное согласование? Когда отправить EDI и дать статус по остатку? Приложи обе ссылки и короткий текст для СеверМед.",
  ],
];
const all = rooms(),
  users = profiles();
const connection = await Connection.connect({ address: "127.0.0.1:7233" });
try {
  const client = new Client({ connection, namespace: "acme" });
  for (const [key, n, person, bot, prompt, ext] of examples) {
    const spaceId = all[key].id,
      threadId = "thr_tv_" + key + "_" + n;
    const handle = client.workflow.getHandle(spaceThreadWorkflowId("acme", spaceId, threadId));
    const get = () => handle.query(threadSnapshotQuery);
    const send = (id, as, body) =>
      handle.signal(threadMessageSignal, { clientMessageId: threadId + "-" + id, userId: users[as], userName: people[as][0], ...body });
    const topic = chats[key][n - 1],
      prepared = topic.length - 4;
    let t = await get();
    assert.deepEqual(
      t.messages.slice(0, prepared).map((m) => m.text),
      topic.slice(4).map((s) => s.slice(s.indexOf(" ") + 1)),
    );
    const text = "@" + agents[bot].title + " " + prompt;
    if (t.messages.length === prepared) await send("example", person, { text, mentions: ["agent:" + agents[bot].id] });
    for (let i = 0; i < 140 && t.messages.length < prepared + 2; i++) {
      await sleep(2000);
      t = await get();
    }
    assert.equal(t.messages[prepared].text, text);
    assert.equal(t.messages[prepared + 1]?.author.id, agents[bot].id);
    if (!ext || t.messages.length > prepared + 2) continue;
    const files = query(
      "select path from files where current and deleted_at is null and space_id=" +
        quote("shared:" + spaceId) +
        " and origin_thread_id=" +
        quote(threadId) +
        " and path like 'artifacts/%." +
        ext +
        "'",
      "megabrain",
    );
    assert.equal(files.length, 1);
    const html = ext === "html";
    const attachments = [files[0].path, ...(html ? [sheetPath] : [])];
    await send("materials", html ? "scm" : "fin", {
      attachments,
      text: html
        ? "Собрала страницу и расчёт в Excel в одном сообщении. На совете начнём с базы, затем переключим на сценарий без БалтикЛайн."
        : "Прикладываю проект протокола. Свою строку по выписке проверю 23-го к 16:00. Дату второй поставки оставляем открытой.",
    });
    console.log(threadId, attachments);
  }
} finally {
  await connection.close();
}
