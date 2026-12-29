import console from "node:console";
import assert from "node:assert/strict";
import { withOperator, query, quote } from "./local.mjs";
import { people, agents } from "./team.mjs";
import { spaces, access } from "./spaces.mjs";
const users = Object.fromEntries(
  query(`SELECT id,split_part(email,'@',1) as k FROM "user" WHERE email like '%@tervia.example'`).map((x) => [x.k, x.id]),
);
assert.deepEqual(Object.keys(users).sort(), Object.keys(people).sort());
await withOperator(async (api, uid) => {
  for (const [key, [title, description, team, bots]] of Object.entries(spaces)) {
    const slug = "tervia-" + key;
    const prev = query("SELECT id,title FROM space WHERE tenant='acme' AND slug=" + quote(slug))[0];
    const room = prev ? await api("/spaces/" + prev.id) : await api("/spaces", "POST", { title, description, slug });
    assert.equal(room.title, title);
    assert.equal(room.owner.id, uid);
    const path = "/spaces/" + room.id;
    for (const [i, user] of team.split(" ").entries()) {
      const userId = users[user];
      assert(userId);
      if (!room.members.some((m) => m.userId === userId))
        await api(path + "/members", "POST", { userId, role: i === 0 ? "owner" : "editor" });
    }
    for (const [id, allowedTools] of Object.entries(access(key))) {
      if (!room.connections.some((c) => c.connectionId === id)) await api(path + "/connections/" + id, "PUT", { allowedTools });
    }
    for (const k of bots.split(" ")) {
      if (!room.agents.some((a) => a.agentId === agents[k].id)) await api(path + "/agents/" + agents[k].id, "PUT", {});
    }
    console.log(title, room.id);
  }
});
