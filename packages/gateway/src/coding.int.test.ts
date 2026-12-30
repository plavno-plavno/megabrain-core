import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Redis } from "ioredis";
import { beforeAll, afterAll, it, expect } from "vitest";
import { codingCommand } from "./coding.js";

const tmp = mkdtempSync(join(tmpdir(), "coding-"));
const socket = join(tmp, "redis.sock");
const server = spawn("redis-server", [
  "--port",
  "0",
  "--dir",
  tmp,
  "--unixsocket",
  socket,
  "--save",
  "",
]);
const db = new Redis({ path: socket, lazyConnect: true });
beforeAll(async () => {
  await new Promise<void>((resolve) =>
    server.stdout.on("data", (x) => {
      if (String(x).includes("accept connections")) resolve();
    }),
  );
  await db.connect();
});
afterAll(() => {
  db.disconnect();
  server.kill();
  rmSync(tmp, { recursive: true, force: true });
});
const members = new Set(["dev", "author", "other"]);
const run = (
  sub: string,
  action: string,
  args: Record<string, unknown> = {},
  space = "room",
  device = "desktop",
  tenant = "acme",
) =>
  codingCommand(
    db,
    {
      async listSpaceThreads() {
        return [
          {
            spaceId: space,
            id: "t",
            title: "thread",
            updatedAt: "",
            messageCount: 1,
          },
        ];
      },
    },
    {
      async getMember(_, s, user) {
        return members.has(user)
          ? {
              userId: user,
              userName: user,
              spaceId: s,
              role: "editor",
              spaceToken: "private",
            }
          : undefined;
      },
      async invalidate() {},
    },
    { tenant, sub, device_id: device },
    { thread: "t", ...args, action },
    space,
  ) as Promise<{ id: string; discussion: string[]; result?: string; tasks: Record<string, unknown>[] }>;

it("queues once, scopes access, requires fresh consent and publishes only reviewed text", async () => {
  const p = await run("dev", "register", {
    provider: "codex",
    label: "mobile",
  });
  const payload = { project: p.id, brief: "add tests", request: "n" };
  expect(JSON.stringify(await run("author", "list"))).not.toContain("desktop");
  await expect(
    run("author", "create", { ...payload, thread: "bad" }),
  ).rejects.toMatchObject({ code: 404 });
  await expect(
    run("author", "create", payload, "elsewhere"),
  ).rejects.toMatchObject({ code: 403 });
  const t = await run("author", "create", payload);
  expect((await run("author", "create", payload)).id).toBe(t.id);
  expect((await run("dev", "inbox")).tasks).toHaveLength(1);
  expect(
    (await run("dev", "inbox", {}, "room", "desktop", "other")).tasks,
  ).toHaveLength(0);
  await expect(run("other", "start", t)).rejects.toMatchObject({ code: 403 });
  await expect(run("dev", "start", t, "room", "laptop")).rejects.toMatchObject({
    code: 403,
  });
  const q = await run("dev", "ask", { ...t, text: "which?" });
  const a = await run("author", "answer", { ...q, text: "unit" });
  expect(a.discussion).toEqual(["which?", "unit"]);
  await expect(run("dev", "start", t)).rejects.toMatchObject({ code: 409 });
  members.delete("author");
  await expect(run("dev", "start", a)).rejects.toMatchObject({ code: 403 });
  members.add("author");
  const race = await Promise.allSettled([
    run("dev", "start", a),
    run("dev", "start", a),
  ]);
  expect(race.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  const started = (await run("author", "list")).tasks[0];
  await expect(
    run("dev", "publish", { ...started, text: "bypass" }),
  ).rejects.toMatchObject({ code: 403 });
  const r = await run("dev", "finish", {
    ...started,
    success: true,
    text: "secret",
  });
  expect(JSON.stringify(r)).not.toContain("secret");
  expect((await run("dev", "publish", { ...r, text: "checked" })).result).toBe(
    "checked",
  );
  expect((await run("dev", "inbox")).tasks).toHaveLength(0);
  const second = await run("author", "create", {
    ...payload,
    request: "again",
  });
  await run("dev", "remove", payload);
  await expect(run("dev", "start", second)).rejects.toMatchObject({
    code: 403,
  });
  await run("author", "cancel", second);
});
