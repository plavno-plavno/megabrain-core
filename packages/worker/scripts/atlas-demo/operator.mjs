// Add the existing local operator to the fictional Atlas team. No new privileged identities.
import assert from "node:assert/strict";
import console from "node:console";
import { withOperator } from "../pharma-demo/local.mjs";
import { withDemo, withDevice } from "./local.mjs";
import { spaces } from "./stories.mjs";

await withOperator(async (api, uid) => {
  const access = await api("/me/access");
  assert(access.roles.includes("superuser"));
  assert.equal(access.user.language, "en");
  await withDemo(async ({ api: demo, uid: mia }) => {
    const rooms = (await demo("/spaces")).data;
    for (const [key, story] of Object.entries(spaces)) {
      const room = rooms.find(s => s.slug === "atlas-demo-" + key);
      assert.equal(room.title, story.title);
      const path = "/spaces/" + room.id;
      const detail = await demo(path);
      assert.equal(detail.owner.id, mia);
      if (!detail.members.some(m => m.userId === uid))
        await demo(path + "/members", "POST", { userId: uid, role: "owner" });
    }
  });
  const role = (await api("/admin/roles?limit=200")).data.find(r => r.name === "superuser");
  const grants = "/roles/" + role.id + "/grants";
  const { permissions } = await api(grants);
  if (!permissions.includes("agent:run:atlas-launch"))
    await api(grants, "PUT", { permissions: [...permissions, "agent:run:atlas-launch"] });
  await withDevice(api, uid, async ({ call }) => {
    const { currentId, conversations } = await call("conversations.list");
    const current = conversations.find(c => c.id === currentId);
    const previous = conversations.find(c => c.title.startsWith("Atlas launch"));
    if (previous && previous.id !== currentId) await call("conversations.switch", { conversationId: previous.id });
    else if (!previous && current.messageCount) await call("conversations.switch");
    console.log("Operator ready", (await api("/spaces")).data.filter(r => r.slug.startsWith("atlas-demo-")).map(r => [r.title, r.role]));
  });
});
