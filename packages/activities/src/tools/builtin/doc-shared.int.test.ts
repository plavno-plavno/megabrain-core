import { randomUUID } from "node:crypto";
import { TokenVerifier } from "@megabrain/auth";
import { startStub } from "@megabrain/cortex-stub";
import { parseDocx } from "@megabrain/docx-kit";
import { buildSpaceServer, migrate, ObjectStore, SpaceDb } from "@megabrain/space";
import { expect, it } from "vitest";
import { SpaceClient } from "../space.js";
import { docCreateTool } from "./doc-tools.js";

it("doc.create recovers after shared storage registration for artifacts and explicit file paths", async () => {
  const tag = randomUUID().slice(0, 8);
  const spaceId = "spc_" + tag;
  const threadId = "thr_" + tag;
  const runId = "run-" + tag;
  const userId = "user:42";
  const agentId = "harness";
  const quotaBytes = 5_368_709_120;
  await migrate(process.env.MB_SPACE_ADMIN_DB ?? "postgres://temporal:temporal@127.0.0.1:15432/megabrain");
  const stub = await startStub((c) => {
    c.spaces[spaceId] = {
      title: "Shared", status: "active", quotaBytes, members: { [userId]: "owner" }, agents: [agentId], connections: [],
    };
  });
  const db = new SpaceDb(process.env.MB_SPACE_DB ?? "postgres://megabrain_space:megabrain_space@127.0.0.1:15432/megabrain");
  const objects = new ObjectStore({ bucket: "megabrain", config: {
    endpoint: process.env.MB_S3_ENDPOINT ?? "http://127.0.0.1:18333",
    credentials: { accessKeyId: "megabrain", secretAccessKey: "megabrain-dev-secret" },
  } });
  const app = buildSpaceServer({ db, objects, verifier: new TokenVerifier({ cortexUrl: stub.baseUrl }), technicalTokens: [stub.technicalToken] });
  try {
    const base = await app.listen({ host: "127.0.0.1", port: 0 });
    const headers = { authorization: "Bearer " + stub.technicalToken, "content-type": "application/json" };
    const run = await fetch(stub.baseUrl + "/internal/v1/runs", {
      method: "POST", headers, body: JSON.stringify({ runId, userId, agentId, version: 1, spaceId, threadId }),
    });
    expect(run.ok).toBe(true);
    const grant = await run.json();
    const space = new SpaceClient(base, { get: async () => grant });
    const tool = docCreateTool({ space });
    const title = "Оценка обсуждения";
    const create = (toolCallId: string, path?: string) => tool.execute("doc.create@1", {
      slug: "review", path, verifyVisual: false,
      blueprint: { version: 1, meta: { title }, theme: "corporate",
        blocks: [{ id: "p1", type: "paragraph", runs: [{ text: "Проверка сохранения" }] }] },
    }, {
      runId, workflowId: runId, toolCallId, idempotencyKey: runId + "/" + toolCallId,
      tenant: "acme", userId, agentId, spaceId, threadId, signal: new AbortController().signal, heartbeat() {},
    });
    await expect(create("before")).rejects.toMatchObject({ code: "not_found", message: "space does not exist" });
    const register = await fetch(base + "/v1/spaces", {
      method: "POST", headers, body: JSON.stringify({ tenant: "acme", spaceId: "shared:" + spaceId, kind: "shared", quotaBytes }),
    });
    expect(await register.json()).toEqual({ created: true });
    for (const path of [undefined, "docs/review.docx"]) {
      const saved = await create(path ? "file" : "artifact", path) as { path: string };
      expect(saved.path).toMatch(path ?? /^artifacts\/.+\/review\.docx$/);
      const bytes = await objects.get(objects.key("acme", "shared:" + spaceId, saved.path));
      const parsed = await parseDocx(bytes);
      expect(parsed.fidelity).toBe("lossless");
      expect(parsed.blueprint.meta.title).toBe(title);
    }
  } finally {
    await app.close();
    await db.close();
    await stub.close();
  }
});
