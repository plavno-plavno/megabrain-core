import console from "node:console";
import assert from "node:assert/strict";
import { feeds } from "./data.mjs";
import { query, withOperator } from "./local.mjs";
await withOperator(async (api) => {
  const perms = [];
  for (const [id, [title, tools]] of Object.entries(feeds)) {
    const url = "http://127.0.0.1:15000/mcp/" + id;
    const existing = query("SELECT id,url,title FROM connection WHERE id='" + id + "'")[0];
    if (!existing) await api("/connections", "POST", { id, title, url, transport: "streamable-http", auth: { mode: "none" } });
    else assert.deepEqual(existing, { id, url, title });
    await api("/connections/" + id + "/tools/refresh", "POST", {});
    const actual = query('select name from connection_tool where "connectionId"=\'' + id + "' and not missing order by name").map(
      (x) => x.name,
    );
    assert.deepEqual(actual, [...tools].sort());
    await api("/connections/" + id + "/risk-class", "PUT", { riskClass: "read" });
    perms.push(...actual.map((t) => "connection:use:" + id + ":" + t));
    console.log(id, actual.join(", "));
  }
  for (const name of ["superuser", "tervia-team"]) {
    let role = query("SELECT id FROM role WHERE name='" + name + "'")[0];
    if (!role && name === "tervia-team")
      role = await api("/roles", "POST", { name, description: "Тервия Фарма · рабочая группа демонстрационного стенда" });
    const path = "/roles/" + role.id + "/grants";
    const { permissions } = await api(path);
    const next = [...new Set([...permissions, ...perms])];
    if (next.length !== permissions.length) await api(path, "PUT", { permissions: next });
    console.log(name, "added read permissions", next.length - permissions.length);
  }
});
