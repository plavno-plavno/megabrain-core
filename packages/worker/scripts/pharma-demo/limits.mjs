import assert from "node:assert/strict";
import console from "node:console";
import { agents } from "./team.mjs";
import { withOperator, query, quote } from "./local.mjs";

// Only the demo team and the stand's personal assistant. Never submit an existing user draft.
await withOperator(async (api) => {
  for (const [id, from] of [...Object.values(agents).map((a) => [a.id, 64000]), ["harness", 600000]]) {
    const to = 10 * from;
    const row = query(`select a."currentVersion" as version, v.spec::jsonb->'limits' as limits,d.state,d.spec::jsonb->'limits' as pending
   from agent a join agent_version v on v."agentId"=a.id and v.version=a."currentVersion"
   left join agent_draft d on d."agentId"=a.id where a.id=${quote(id)}`)[0];
    if (row.limits.maxTokens === to) {
      console.log(id, "active", to);
      continue;
    }
    if (row.state) {
      console.log(id, "existing", row.state, row.pending.maxTokens);
      continue;
    }
    assert.equal(row.limits.maxTokens, from);
    const path = "/admin/agents/" + id + "/draft";
    const d = await api(path, "POST", {});
    assert.equal(d.baseVersion, row.version);
    assert.equal(d.revision, 1);
    assert.deepEqual(d.spec.limits, row.limits);
    const saved = await api(path, "PUT", {
      revision: d.revision,
      spec: { ...d.spec, limits: { ...d.spec.limits, maxTokens: to } },
      texts: d.texts,
      meta: d.meta,
    });
    const result = await api(path + "/publish", "POST", {
      revision: saved.revision,
      note: "Демостенд meridian0 · лимит токенов ×10 для многошаговой работы с документами и контекстами. Без изменения разрешений, времени и числа шагов.",
    });
    console.log(id, result.state, from, to);
  }
});
