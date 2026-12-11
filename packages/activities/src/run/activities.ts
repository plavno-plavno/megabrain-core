import type { SYSTEM_TOOLS} from "@megabrain/contracts";
import { combineApproval, PAGE_CREATE_TOOL_KEY, specTools, type AgentSpec, type LocalToolName } from "@megabrain/contracts";
import { durationToMs } from "@megabrain/contracts";
import { RunRevokedError, type CortexClient, type PermissionCache } from "@megabrain/auth";
import { ApplicationFailure } from "@temporalio/activity";
import { RUN_REVOKED_ERROR_TYPE } from "../tools/execute.js";
import type { PresenceRegistry } from "@megabrain/stream";
import type { BlobStore } from "../blob/store.js";
import type { SpecRepository } from "../spec/repository.js";
import { buildAgentContext } from "../spec/context.js";
import { BUILTIN_DESCRIPTORS, LOCAL_DESCRIPTORS, SYSTEM_DESCRIPTORS, type ToolDescriptor } from "./catalog.js";

type RunKind = "harness" | "farm";

/** Run tool — same shape as `RunTool` in the workflow. */
export interface RunToolData {
  readonly key: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly approval: "never" | "once" | "always" | "auto" | "steered";
  readonly risk: "read" | "write" | "external" | "irreversible";
  readonly source: "registry" | "mcp" | "system" | "local";
}

export interface RunSetupData {
  readonly agent: { readonly id: string; readonly version: number };
  readonly model: AgentSpec["model"];
  readonly system: string;
  readonly tools: readonly RunToolData[];
  readonly limits: { readonly maxSteps: number; readonly maxTokens: number; readonly timeoutMs: number };
}

/** Tool definitions for MCP connections (from the server's `listTools`, cached). */
export type McpCatalog = (connectionId: string) => Promise<Record<string, ToolDescriptor>>;

export interface RunActivityDeps {
  readonly permissions: PermissionCache;
  readonly specs: SpecRepository;
  readonly blobs: BlobStore;
  readonly presence: PresenceRegistry;
  readonly cortex: CortexClient;
  readonly mcpCatalog?: McpCatalog;
  /** Enable the built-in image recognition system tool `image.analyze` by default. */
  readonly imageAnalyze?: boolean;
}

/**
 * Activities for the `system` service queue that the agent loop relies on (design, decisions 4, 5, 8, 9).
 * The run toolset is the intersection of the spec and the capability token; the approval policy is their combination.
 */
export function createRunActivities(deps: RunActivityDeps) {
  async function systemTools(kind: RunKind, spec: AgentSpec): Promise<RunToolData[]> {
    const out: RunToolData[] = [];
    const add = (key: (typeof SYSTEM_TOOLS)[number], approval: RunToolData["approval"] = "never", risk: RunToolData["risk"] = "read") =>
      out.push({ key, ...SYSTEM_DESCRIPTORS[key], approval, risk, source: "system" });
    if (spec.skills.length) add("skill.load");
    if (deps.imageAnalyze) add("image.analyze");
    if (kind === "harness") {
      add("list_agents");
      if (spec.capabilities.canRunAgents.length) add("run_agent", "never", "write");
      if (spec.capabilities.canCreateWatch) {
        // A watch starts only after user confirmation (spec `watches`, "Creation with confirmation").
        add("create_watch", "always", "write");
        add("list_watches");
        add("cancel_watch", "never", "write");
      }
    }
    return out;
  }

  return {
    async prepareRun(input: { runId: string; kind: RunKind; tenant: string; userId: string; agentId: string; version: number; spaceId?: string; upgrade?: boolean; refresh?: boolean }): Promise<RunSetupData> {
      let grant;
      try {
        grant = input.upgrade
          ? await deps.permissions.upgrade(input.runId, input.version)
          : input.refresh
            ? await deps.permissions.refresh(input.runId)
            : await deps.permissions.get(input.runId);
      } catch (e) {
        // Cortex rejection is final: retrying the activity would only lose the reason (token already deleted -> unknown_run).
        if (e instanceof RunRevokedError) throw ApplicationFailure.create({ type: RUN_REVOKED_ERROR_TYPE, message: e.message, nonRetryable: true });
        throw e;
      }
      const spec = await deps.specs.get(input.agentId, grant.claims.agent.version);
      const ctx = await buildAgentContext(spec, deps.blobs);
      const tools: RunToolData[] = [];
      const mcpCache = new Map<string, Record<string, ToolDescriptor>>();
      const inSpace = Boolean(input.spaceId || grant.claims.space_id);
      for (const t of specTools(spec)) {
        if (inSpace && t.key.startsWith("fs.")) continue; // strict device isolation in Space
        const granted = grant.tool(t.key);
        if (!granted) continue; // spec exceeds user permissions — tool is unavailable
        let descriptor: ToolDescriptor | undefined;
        if (t.source === "registry") {
          descriptor = BUILTIN_DESCRIPTORS[t.key.split("@")[0] as string];
        } else {
          const [conn, name] = [t.key.slice(0, t.key.indexOf("/")), t.key.slice(t.key.indexOf("/") + 1)];
          if (!mcpCache.has(conn)) mcpCache.set(conn, deps.mcpCatalog ? await deps.mcpCatalog(conn).catch(() => ({})) : {});
          descriptor = mcpCache.get(conn)?.[name] ?? { description: `Инструмент ${name} системы ${conn}`, inputSchema: { type: "object" } };
        }
        if (!descriptor) continue;
        tools.push({ key: t.key, ...descriptor, approval: combineApproval(t.approval, granted.approval), risk: granted.risk, source: t.source });
      }
      // Platform auto-attached `page.create@1` (from capability token on client-facing runs) is exposed even if omitted from AgentSpec.tools.
      const autoPageCreate = grant.tool(PAGE_CREATE_TOOL_KEY);
      if (autoPageCreate && !tools.some((t) => t.key === PAGE_CREATE_TOOL_KEY)) {
        const desc = BUILTIN_DESCRIPTORS["page.create"];
        if (desc) {
          tools.push({
            key: PAGE_CREATE_TOOL_KEY,
            ...desc,
            approval: autoPageCreate.approval,
            risk: autoPageCreate.risk,
            source: "registry",
          });
        }
      }
      tools.push(...(await systemTools(input.kind, spec)));
      return {
        agent: { id: spec.id, version: spec.version },
        model: spec.model,
        system: ctx.system,
        tools,
        limits: { maxSteps: grant.claims.limits.maxSteps, maxTokens: grant.claims.limits.maxTokens, timeoutMs: durationToMs(grant.claims.limits.timeout) },
      };
    },

    /** Local device tools of the current replica and current system tools (strictly no fs.* in Space). */
    async turnTools(input: { runId: string; kind: RunKind; tenant: string; userId: string; deviceId?: string; spaceId?: string }): Promise<RunToolData[]> {
      if (input.kind !== "harness" || input.spaceId) return [];
      const out: RunToolData[] = [];
      if (deps.imageAnalyze) {
        out.push({ key: "image.analyze", ...SYSTEM_DESCRIPTORS["image.analyze"], approval: "never", risk: "read", source: "system" });
      }
      if (input.deviceId) {
        const device = await deps.presence.get(input.tenant, input.userId, input.deviceId);
        if (device) {
          for (const key of device.capabilities as readonly LocalToolName[]) {
            out.push({
              key,
              ...LOCAL_DESCRIPTORS[key],
              description: `${LOCAL_DESCRIPTORS[key].description} Открытые папки: ${device.roots.map((r) => `${r.id} — ${r.name}`).join("; ") || "нет"}.`,
              approval: "never",
              risk: key === "fs.upload" ? "write" : "read",
              source: "local",
            });
          }
        }
      }
      return out;
    },

    async storeTranscript(input: { runId: string; messages: readonly unknown[] }): Promise<string> {
      const ref = `blob://transcripts/${encodeURIComponent(input.runId)}/${Date.now()}.json`;
      await deps.blobs.putText(ref, JSON.stringify(input.messages), "application/json");
      return ref;
    },

    async loadTranscript(input: { ref: string }): Promise<unknown[]> {
      return JSON.parse(await deps.blobs.getText(input.ref)) as unknown[];
    },

    async currentAgentVersion(input: { agentId: string }): Promise<number | null> {
      return (await deps.cortex.getAgent(input.agentId)).currentVersion;
    },

    async finishRun(input: { runId: string }): Promise<void> {
      await deps.permissions.forget(input.runId);
    },
  };
}
