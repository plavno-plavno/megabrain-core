import assert from "node:assert/strict";
import console from "node:console";
import { setTimeout as sleep } from "node:timers/promises";
import { Client, Connection } from "@temporalio/client";
import { spaceThreadWorkflowId, threadMessageSignal } from "@megabrain/workflows";
import { provision, query, quote } from "../pharma-demo/local.mjs";
import { withDemo } from "./local.mjs";
import { spaces } from "./stories.mjs";

const people = Object.fromEntries(query(`SELECT id,split_part(email,'@',1) AS key,"firstName" || ' ' || "lastName" AS name
  FROM "user" WHERE email IN ('mia@atlas.example','alex@atlas.example','sam@atlas.example')`).map(u => [u.key, u]));
const connection = await Connection.connect({ address: "127.0.0.1:7233" });
const workflows = new Client({ connection, namespace: "acme" }).workflow;
try {
  await withDemo(async ({ api, uid, call }) => {
    assert.equal(uid, people.mia.id);
    for (const [key, { title, description, files, topics }] of Object.entries(spaces)) {
      const slug = "atlas-demo-" + key;
      const prev = (await api("/spaces")).data.find(s => s.slug === slug);
      const room = prev ? await api("/spaces/" + prev.id) : await api("/spaces", "POST", { title, description, slug });
      assert.equal(room.owner.id, uid);
      const spaceId = room.id;
      const path = "/spaces/" + spaceId;
      for (const user of [people.sam, people.alex]) {
        if (!room.members.some(m => m.userId === user.id)) await api(path + "/members", "POST", { userId: user.id, role: "editor" });
      }
      if (!room.agents.some(a => a.agentId === "atlas-launch")) await api(path + "/agents/atlas-launch", "PUT", {});
      await provision(query("SELECT id,quota_bytes FROM space WHERE id=" + quote(spaceId))[0]);
      const docs = (await call("files.list", { spaceId, prefix: "docs/" })).files;
      const members = [];
      for (const [name, content] of Object.entries(files)) {
        const path = "docs/" + name;
        if (!docs.some(f => f.path === path)) {
          await call("files.write", { spaceId, path, content, mediaType: name.endsWith(".csv") ? "text/csv" : "text/markdown" });
        }
        members.push({ refType: "file", refId: path, label: name });
      }
      if (!(await call("contexts.list", { spaceId })).contexts.some(c => c.name === title))
        await call("contexts.create", { spaceId, name: title, description, members });
      console.log(title, members.length, "files");
      const threads = (await call("threads.list", { spaceId })).threads;
      for (const [index, [topic, ...lines]] of topics.entries()) {
        const thread = threads.find(t => t.title === topic) ?? (await call("threads.create", { spaceId, title: topic })).thread;
        const threadId = thread.id;
        const read = async () => (await call("threads.read", { spaceId, threadId })).messages;
        const handle = workflows.getHandle(spaceThreadWorkflowId("acme", spaceId, threadId));
        for (const [i, [person, text, names]] of lines.entries()) {
          const messages = await read();
          if (messages[i]) {
            assert.equal(messages[i].text, text, "Preserve existing thread " + topic);
            continue;
          }
          const user = people[person];
          await handle.signal(threadMessageSignal, {
            clientMessageId: "atlas-" + key + "-" + index + "-" + i, userId: "user:" + user.id, userName: user.name, text,
            ...(names ? { attachments: names.map(name => "docs/" + name) } : {}),
            ...(text.startsWith("@Atlas ") ? { mentions: ["agent:atlas-launch"] } : {}),
          });
          for (let attempt = 0; attempt < 30 && !(await read())[i]; attempt++) await sleep(200);
          assert.equal((await read())[i]?.text, text);
        }
        console.log(topic, (await read()).length, "messages");
      }
    }
  });
} finally {
  await connection.close();
}
