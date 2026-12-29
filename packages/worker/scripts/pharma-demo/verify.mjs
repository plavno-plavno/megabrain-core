import { sheetPath } from "./workbook.mjs";
import { Buffer } from "node:buffer";
import { URL } from "node:url";
import console from "node:console";
import { checkContexts } from "./contexts.mjs";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { withGateway } from "./gateway.mjs";
import { cortex } from "./local.mjs";
import { feeds, tables } from "./data.mjs";
import { spaces } from "./spaces.mjs";
import { dialogues } from "./dialogues.mjs";
import { chats } from "./chats.mjs";
import { documentFor, fileKeys } from "./files.mjs";
const require = createRequire(cortex + "package.json");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = require("@modelcontextprotocol/sdk/client/streamableHttp.js");
for (const [feed, [, tools]] of Object.entries(feeds)) {
  const client = new Client({ name: "tervia-verification", version: "1.0.0" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:15000/mcp/" + feed)));
    assert.deepEqual((await client.listTools()).tools.map((t) => t.name).sort(), [...tools].sort());
    for (const name of tools) {
      const r = await client.callTool({ name, arguments: {} });
      assert(!r.isError);
      assert.deepEqual(
        r.content.map((c) => JSON.parse(c.text)),
        tables[name][1],
      );
    }
    console.log(feed, tools.length, "tool results match");
  } finally {
    await client.close();
  }
}
await withGateway(async ({ api, rooms, call }) => {
  assert.equal(rooms.length, Object.keys(spaces).length);
  await checkContexts({ rooms, call });
  let threads = 0,
    messages = 0,
    prepared = 0,
    files = 0;
  const stats = { discussions: 0, employees: 0, agents: 0, handOffs: 0, citations: 0 };
  const speakers = new Set();
  for (const room of rooms) {
    const spaceId = room.id,
      key = room.slug.slice(7);
    const detail = await api("/spaces/" + spaceId);
    assert.equal(detail.agents.length, spaces[key][3].split(" ").length);
    const listed = await call("threads.list", { spaceId });
    const docs = await call("files.list", { spaceId, prefix: "docs/" });
    if (key === "board") {
      assert(docs.files.some((x) => x.path === sheetPath && x.size > 1000));
      files++;
    }
    for (const f of fileKeys(key)) {
      const doc = documentFor(key, f);
      assert(
        docs.files.some((x) => x.path === doc.path && x.size === Buffer.byteLength(doc.content)),
        doc.path,
      );
      files++;
    }
    for (const [i, topic] of chats[key].entries()) {
      const threadId = "thr_tv_" + key + "_" + (i + 1);
      assert(listed.threads.some((t) => t.id === threadId && t.title === topic[2]));
      const trans = await call("threads.read", { spaceId, threadId });
      const scene = dialogues.get(topic);
      if (scene) stats.discussions++;
      for (const [j, s] of topic.slice(4).entries()) {
        const msg = trans.messages[j];
        assert.equal(msg.text, s.slice(s.indexOf(" ") + 1));
        if (scene) {
          const actor = msg.author,
            prev = trans.messages[j - 1]?.author;
          speakers.add(actor.id);
          assert.equal(msg.ts, scene[j].ts);
          assert.deepEqual(msg.attachments ?? [], scene[j].attachments ?? []);
          assert.deepEqual(
            msg.citations ?? [],
            (scene[j].citations ?? []).map((c) => ({ ...c, spaceId, scope: "shared:" + spaceId })),
          );
          for (const c of msg.citations ?? []) {
            assert(docs.files.some((x) => x.path === c.filePath));
            stats.citations++;
          }
          if (actor.kind === "agent") {
            stats.agents++;
            if (prev?.kind === "agent" && prev.id !== actor.id) stats.handOffs++;
          } else stats.employees++;
        }
        assert(
          msg.author.kind === "user"
            ? detail.members.some((x) => x.ref === msg.author.id && x.name === msg.author.name)
            : detail.agents.some((x) => x.agentId === msg.author.id),
        );
        for (const file of msg.attachments ?? []) assert(docs.files.some((x) => x.path === file));
        prepared++;
      }
      if (key === "board" && [3, 4].includes(i) && trans.messages.length > topic.length - 4) {
        const format = i === 3 ? ".html" : ".docx";
        const artifact = trans.messages.flatMap((m) => m.attachments ?? []).find((p) => p.startsWith("artifacts/") && p.endsWith(format));
        assert(artifact, "Missing " + format);
        const generated = await call("files.list", { spaceId, prefix: "artifacts/" });
        assert(generated.files.some((f) => f.path === artifact && f.size > 1000));
        files++;
      }
      messages += trans.messages.length;
      threads++;
    }
  }
  console.log({ spaces: rooms.length, threads, messages, prepared, files });
  assert.equal(stats.discussions, dialogues.size);
  console.log({ ...stats, speakers: speakers.size });
  const council = await call("search.query", { query: "четвёртый сценарий", limit: 10 });
  assert(council.hits.some((h) => h.threadId === "thr_tv_board_7"));
  const results = await call("search.query", { query: "45006241", limit: 50 });
  assert(results.hits.some((h) => h.threadId === "thr_tv_orders_1"));
  console.log("Search for 45006241", results.totalByCategory);
});
