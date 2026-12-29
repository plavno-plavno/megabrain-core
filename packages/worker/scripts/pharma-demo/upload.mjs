import { sheetPath, workbook } from "./workbook.mjs";
import console from "node:console";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { rooms, profiles, cortex, http, host, spaceBase, provision } from "./local.mjs";
import { documentFor, fileKeys } from "./files.mjs";
import { spaces } from "./spaces.mjs";
import { chats } from "./chats.mjs";

const account = (op) =>
  execFileSync("npm", ["run", "-s", "account", "--", op, "tervia-file-import", "internal:runtime"], { cwd: cortex, encoding: "utf8" })
    .trim()
    .split("\n")
    .at(-1);
const all = rooms(),
  users = profiles();
const token = account("create");
try {
  for (const [key, [, , team]] of Object.entries(spaces)) {
    const room = all[key];
    await provision(room);
    const uid = users[team.split(" ")[0]];
    const { spaceToken } = await http(host, "/internal/v1/spaces/" + room.id + "/members/" + uid, "GET", undefined, token);
    assert(spaceToken);
    const api = (path, method, body) => http(spaceBase, path, method, body, spaceToken);
    const { entries } = await api("/files");
    for (const file of fileKeys(key)) {
      const doc = documentFor(key, file);
      const before = entries.find((e) => e.path === doc.path);
      if (before) {
        assert.equal(before.sha256, createHash("sha256").update(doc.content).digest("hex"), "Preserved existing file " + doc.path);
        continue;
      }
      const i = chats[key].findIndex((c) => c[3] === file);
      await api("/files/write", "POST", { ...doc, ...(i >= 0 ? { originThreadId: "thr_tv_" + key + "_" + (i + 1) } : {}) });
    }
    if (key === "board" && !entries.some((e) => e.path === sheetPath))
      await api("/files/write", "POST", {
        path: sheetPath,
        mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        content: (await workbook()).toString("base64"),
        encoding: "base64",
        originThreadId: "thr_tv_board_4",
      });
    console.log(key, (await api("/files")).entries.length, "files");
  }
} finally {
  account("disable");
}
