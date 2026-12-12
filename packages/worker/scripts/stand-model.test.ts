import assert from "node:assert/strict";
import test from "node:test";
import { selectStandModel, updateHarnessModel } from "./stand-model.ts";

test("Выбирает установленный Flash, меняет только модель действующего Оркестратора и не публикует дубликаты", async () => {
  const old = { provider: "armada", id: "old", reasoning: "high" };
  let spec = { id: "harness", model: old, instructions: "blob://instructions", tools: [{ ref: "registry:space.read@1" }] };
  const before = structuredClone(spec);
  const settings = { id: "team", status: "open", isDefault: false, defaultModel: "old", models: [{ id: "deepseek-flash" }] };
  const assistant = { model: old, source: "setting" };
  const changes: string[] = [];
  const call = async <T>(method: string, path: string, _token: string, payload?: unknown): Promise<T> => {
    if (method === "GET") {
      if (path.endsWith("/llm")) return { items: [{ ...settings, id: "deepseek", status: "closed" }, settings] } as T;
      if (path.endsWith("/harness")) return assistant as T;
      return { spec } as T;
    }
    changes.push(method + " " + path);
    if (method === "PATCH") Object.assign(settings, payload);
    if (method === "PUT") { assert.deepEqual(payload, { model: null }); assistant.source = "default"; }
    if (path.endsWith("/versions")) spec = (payload as { spec: typeof spec }).spec;
    return { version: 11 } as T;
  };
  const tokens = { runtime: "runtime", admin: "admin", ci: "ci" };
  for (const version of [10, 11]) {
    const model = await selectStandModel(call, tokens.admin, "deepseek-flash");
    assert.deepEqual(model, { provider: "team", id: "deepseek-flash" });
    assert.equal(await updateHarnessModel(call, tokens, version, model), 11);
    assert.deepEqual(spec, { ...before, model: { ...old, ...model } });
  }
  assert.deepEqual(changes, [
    "PATCH /api/v1/admin/settings/llm/team", "PUT /api/v1/admin/settings/llm/harness",
    "POST /internal/v1/agents/versions", "POST /api/v1/agents/harness/versions/11/publish",
  ]);
  await assert.rejects(selectStandModel(call, tokens.admin, "unknown"), /missing/);
  assert.equal(changes.length, 4);
});
