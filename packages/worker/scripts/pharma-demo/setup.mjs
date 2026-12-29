import console from "node:console";
import { query, sql, quote, withOperator } from "./local.mjs";
import { agents, people, org, depts } from "./team.mjs";
import assert from "node:assert/strict";
await withOperator(async (api) => {
  const department = async (name, parentId = null) => {
    const row = query(
      'SELECT id FROM departments WHERE "archivedAt" IS NULL AND "parentId" IS NOT DISTINCT FROM ' + parentId + " AND name=" + quote(name),
    )[0];
    const id = row?.id ?? (await api("/admin/departments", "POST", { name, parentId })).id;
    assert(Number.isInteger(id));
    return id;
  };
  const root = await department(org);
  const ids = {};
  for (const [key, name] of Object.entries(depts)) ids[key] = await department(name, root);
  // Local fixtures without passwords or invitation emails. Keep all pre-existing profiles intact.
  const existing = new Set(query(`SELECT email FROM "user" WHERE email like '%@tervia.example'`).map((x) => x.email));
  const adds = Object.entries(people)
    .filter(([key]) => !existing.has(key + "@tervia.example"))
    .map(([key, [full, dep]]) => {
      const [first, last] = full.split(" ");
      return (
        'WITH added AS (INSERT INTO "user" (email,"firstName","lastName","organizationId","departmentId","statusId",language) SELECT ' +
        [quote(key + "@tervia.example"), quote(first), quote(last), '"organizationId"', ids[dep], 1, "'ru'"].join(",") +
        " FROM departments WHERE id=" +
        root +
        " ON CONFLICT DO NOTHING RETURNING id) INSERT INTO user_role (\"userId\",\"roleId\") SELECT a.id,r.id FROM added a CROSS JOIN role r WHERE r.name IN ('employee','tervia-team');"
      );
    });
  sql(["BEGIN;", ...adds, "COMMIT;"].join("\n"));
  console.log("Tervia profiles", sql("SELECT count(*) FROM \"user\" WHERE email like '%@tervia.example'"));
  for (const a of Object.values(agents)) {
    const path = "/admin/agents/" + a.id + "/draft";
    const current = query('SELECT title,"currentVersion" FROM agent WHERE id=' + quote(a.id))[0];
    if (current) {
      assert.equal(current.title, a.title);
      if (current.currentVersion) continue;
    }
    const d = current ? await api(path) : (await api("/admin/agents", "POST", { title: a.title, id: a.id })).draft;
    assert.equal(d.state, "draft");
    const saved = await api(path, "PUT", {
      revision: d.revision,
      spec: {
        ...d.spec,
        model: { provider: "deepseek", id: "deepseek-flash" },
        tools: a.tools,
        limits: { maxSteps: 12, maxTokens: 640000, timeout: "4m" },
      },
      texts: { instructions: a.instructions, skills: {} },
      meta: { title: a.title, description: a.description, starters: a.starters, run: ["tervia-team", "superuser"] },
    });
    const res = await api(path + "/publish", "POST", {
      revision: saved.revision,
      note: "Тервия Фарма · демонстрационные данные, только чтение",
    });
    console.log(a.id, res.state, res.version);
    assert.equal(res.state, "published");
  }
});
