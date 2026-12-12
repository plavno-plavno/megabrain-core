import type { AgentVersionResponse } from "@megabrain/contracts/cortex";

type CortexCall = <T>(method: string, path: string, token: string, body?: unknown) => Promise<T>;
type Model = { provider: string; id: string };
interface Connection {
  id: string;
  status: string;
  isDefault: boolean;
  defaultModel: string | null;
  models: { id: string; label?: string }[];
}

/** A local stand may opt into an installed model. Never add a connection or copy its credentials. */
export async function selectStandModel(call: CortexCall, admin: string, requested: string): Promise<Model> {
  const path = "/api/v1/admin/settings/llm";
  const { items } = await call<{ items: Connection[] }>("GET", path, admin);
  const open = items.filter((c) => c.status === "open").flatMap((c) => c.models.map((m) => ({ c, m })));
  const pick = open.find(({ c, m }) => c.id === "deepseek" && m.id === requested) ??
    open.find(({ m }) => m.id === requested) ??
    (requested === "deepseek-flash" && open.find(({ m }) =>
      [m.id, m.label].some((s) => /(?:^|[/:])deepseek[- ]v?4[.]1[- ]flash(?:-1017)?$/i.test(s ?? ""))));
  if (!pick) throw new Error("MB_DEV_PRIMARY_MODEL is missing from open Cortex connections: " + requested);
  const { c, m } = pick;
  if (!c.isDefault || c.defaultModel !== m.id) {
    await call("PATCH", path + "/" + encodeURIComponent(c.id), admin, { isDefault: true, defaultModel: m.id });
  }
  const assistant = await call<{ model: Model | null; source: string }>("GET", path + "/harness", admin);
  if (assistant.source === "setting" && (assistant.model?.provider !== c.id || assistant.model.id !== m.id)) {
    // Remove the old override so the Cortex assistant follows the selected primary connection.
    await call("PUT", path + "/harness", admin, { model: null });
  }
  return { provider: c.id, id: m.id };
}

/** Preserve the deployed orchestrator's instructions, grants, tools, and skills on a model-only switch. */
export async function updateHarnessModel(
  call: CortexCall,
  tokens: { runtime: string; ci: string; admin: string },
  current: number,
  model: Model,
): Promise<number> {
  const { spec } = await call<AgentVersionResponse>("GET", "/internal/v1/agents/harness/versions/" + current, tokens.runtime);
  if (spec.model.provider === model.provider && spec.model.id === model.id) return current;
  const next = await call<{ version: number }>("POST", "/internal/v1/agents/versions", tokens.ci, {
    spec: { ...spec, model: { ...spec.model, ...model } },
  });
  await call("POST", "/api/v1/agents/harness/versions/" + next.version + "/publish", tokens.admin, {});
  return next.version;
}
