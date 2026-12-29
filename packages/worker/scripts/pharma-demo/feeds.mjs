import { writeFileSync, renameSync } from "node:fs";
import { stand, sql, quote } from "./local.mjs";
import { tables, feeds } from "./data.mjs";
const config = [];
const statements = ["BEGIN", "CREATE SCHEMA IF NOT EXISTS tervia", "GRANT USAGE ON SCHEMA tervia TO erp_reader"];
for (const [name, [description, rows]] of Object.entries(tables)) {
  const columns = Object.keys(rows[0]);
  const fields = columns.map((k) => '"' + k + '" ' + (typeof rows[0][k] === "number" ? "integer" : "text")).join(",");
  statements.push(
    "CREATE TABLE IF NOT EXISTS tervia." + name + " (pos integer primary key," + fields + ")",
    "INSERT INTO tervia." +
      name +
      " VALUES " +
      rows.map((r, i) => "(" + (i + 1) + "," + columns.map((k) => quote(r[k])).join(",") + ")").join(",") +
      " ON CONFLICT (pos) DO NOTHING",
    "GRANT SELECT ON tervia." + name + " TO erp_reader",
  );
  config.push({
    kind: "tool",
    name,
    type: "postgres-sql",
    source: "erp-read",
    description,
    parameters: [],
    statement: "SELECT " + columns.map((k) => '"' + k + '"').join(",") + " FROM tervia." + name + " ORDER BY pos;",
  });
}
for (const [name, [, tools]] of Object.entries(feeds)) config.push({ kind: "toolset", name, tools });
sql(statements.concat("COMMIT").join(";\n"), "erp");
const dest = stand + "toolbox/conf.d/20-tervia.yaml";
writeFileSync(
  dest + ".tmp",
  "# Тервия Фарма · генерируется scripts/pharma-demo/feeds.mjs, только чтение\n" +
    config.map((x) => JSON.stringify(x, null, 2)).join("\n---\n") +
    "\n",
);
renameSync(dest + ".tmp", dest);
