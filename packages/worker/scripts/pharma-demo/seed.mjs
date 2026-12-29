import process from "node:process";
import { URL } from "node:url";
import console from "node:console";
import { Client, Connection } from "@temporalio/client";
import { spaceThreadWorkflowId, spaceThreadSearchAttributes, threadSnapshotQuery } from "@megabrain/workflows";
import { PostgresThreadStateStore, PostgresWorkspaceSearchStore } from "@megabrain/space";
import { RedisStreamPort, compactThreadPreview } from "@megabrain/stream";
import { ShownMessage } from "@megabrain/contracts";
import assert from "node:assert/strict";
import { rooms, profiles, query } from "./local.mjs";
import { spaces } from "./spaces.mjs";
import { agents, people } from "./team.mjs";
import { documentFor, fileKeys } from "./files.mjs";
import { dialogues } from "./dialogues.mjs";
import { chats } from "./chats.mjs";

const tenant = "acme",
  all = rooms(),
  users = profiles();
const address = "127.0.0.1:7233";
const db = process.env.MB_SPACE_DB ?? "postgres://megabrain_space:megabrain_space@127.0.0.1:15432/megabrain";
assert.equal(new URL(db).host, "127.0.0.1:15432");
const state = new PostgresThreadStateStore(db),
  search = new PostgresWorkspaceSearchStore(db);
const port = new RedisStreamPort({ redis: "redis://127.0.0.1:16379" });
const connection = await Connection.connect({ address });
const client = new Client({ connection, namespace: tenant });
const indexed = new Set(
  query("select thread_id from thread_index where tenant='acme' and thread_id like 'thr_tv_%'", "megabrain").map((x) => x.thread_id),
);
let count = 0,
  total = 0;
try {
  for (const [key, topics] of Object.entries(chats)) {
    const room = all[key],
      spaceId = room.id,
      scope = "shared:" + spaceId;
    const [, , team, bots] = spaces[key];
    for (const [i, [day, time, title, file, ...lines]] of topics.entries()) {
      const scene = dialogues.get(topics[i]);
      if (process.argv.includes("--dialogues") && !scene) continue;
      const threadId = "thr_tv_" + key + "_" + (i + 1);
      const workflowId = spaceThreadWorkflowId(tenant, spaceId, threadId);
      const start = Date.parse("2026-12-" + day + "T" + time + ":00+03:00");
      assert(fileKeys(key).includes(file));
      const messages = lines.map((line, j) => {
        const alias = line.split(" ")[0],
          agent = alias.startsWith("@"),
          code = alias.replace("@", "");
        assert((agent ? bots : team).split(" ").includes(code), threadId + " " + alias);
        const author = agent
          ? { kind: "agent", id: agents[code].id, name: agents[code].title, agentVersion: 1 }
          : { kind: "user", id: users[code], name: people[code][0] };
        const detail = scene?.[j];
        const ts = detail?.ts ?? new Date(start + [0, 2, 7, 10, 16, 19, 23, 29][j] * 60000).toISOString();
        const attachments = detail
          ? detail.attachments
          : j === (key === "board" && i === 0 ? 1 : 0)
            ? [documentFor(key, file).path]
            : undefined;
        const citations = detail?.citations?.map((c) => ({ ...c, scope, spaceId }));
        return ShownMessage.parse({
          id: threadId + "-m" + (j + 1),
          role: agent ? "assistant" : "user",
          text: line.slice(alias.length + 1),
          spaceId,
          threadId,
          author,
          seq: j + 1,
          ts,
          ...(attachments ? { attachments } : {}),
          ...(citations ? { citations } : {}),
        });
      });
      const createdBy = messages[0].author.id;
      const updatedAt = messages.at(-1).ts;
      const carried = {
        format: 1,
        title,
        updatedAt,
        nextSeq: messages.length,
        messages,
        seenMessageIds: messages.filter((m) => m.role === "user").map((m) => m.id),
        activeRuns: [],
      };
      const handle = await client.workflow.start("spaceThreadWorkflow", {
        workflowId,
        taskQueue: "harness-dev",
        workflowIdConflictPolicy: "USE_EXISTING",
        workflowIdReusePolicy: "REJECT_DUPLICATE",
        args: [{ tenant, spaceId, threadId, title, createdBy, carried }],
        typedSearchAttributes: spaceThreadSearchAttributes(tenant, spaceId, createdBy),
      });
      const snapshot = await handle.query(threadSnapshotQuery);
      assert.equal(snapshot.title, title);
      assert.deepEqual(snapshot.messages.slice(0, messages.length), messages);
      count++;
      total += messages.length;
      if (snapshot.messages.length > messages.length) continue;
      const previous = await port.readAfter(workflowId, undefined);
      const docs = [{ tenant, scope, entityType: "thread", entityId: threadId, spaceId, threadId, title, body: "", updatedAt }];
      for (const m of messages) {
        const { id, author, seq, ts, text, attachments, citations } = m;
        if (!previous.records.some((r) => r.event.seq === seq)) {
          const kind =
            m.role === "user"
              ? { type: "thread.message", messageId: id, attachments }
              : { type: "assistant.message", responseId: id, ...(citations ? { citations } : {}) };
          await port.publish(workflowId, { ...kind, spaceId, threadId, author, seq, ts, text });
        }
        if (!indexed.has(threadId))
          await state.recordMessage({
            tenant,
            spaceId,
            threadId,
            title,
            seq,
            messageId: id,
            ts,
            author,
            preview: compactThreadPreview(text),
            autoReadUserId: author.kind === "user" ? author.id : undefined,
          });
        docs.push({
          tenant,
          scope,
          entityType: "thread_message",
          entityId: threadId + ":" + seq,
          spaceId,
          threadId,
          messageId: id,
          messageSeq: seq,
          title,
          body: text,
          authorKind: author.kind,
          authorId: author.id,
          authorName: author.name,
          updatedAt: ts,
        });
      }
      if (!indexed.has(threadId)) {
        for (const ref of new Set(messages.filter((m) => m.role === "user").map((m) => m.author.id)))
          await state.markRead({ tenant, spaceId, threadId, userId: ref, seq: messages.length });
        await state.markRead({
          tenant,
          spaceId,
          threadId,
          userId: "user:" + room.owner_id,
          seq: messages.length - (scene || (day === 22 && i === 0) ? 1 : 0),
        });
      }
      await search.upsertMany(docs);
    }
    console.log(key, topics.length, "threads");
  }
  console.log({ count, total });
} finally {
  await Promise.all([connection.close(), port.close(), search.close(), state.close()]);
}
