/**
 * Tool classes and their Temporal queues (`tool-execution` spec, "Execution in Class-Specific Queue";
 * concept 7.1, 12). Pure function: used by both workflows (queue selection) and workers.
 */

export const TOOL_QUEUES = ["llm", "mcp", "web-fetch", "docs", "space", "system", "device", "notify", "sandbox", "embed"] as const;
export type ToolQueue = (typeof TOOL_QUEUES)[number];

/** Harness system tools: interact with Temporal and platform services rather than the outside world. */
export const SYSTEM_TOOLS = ["workspace_lookup", "workspace_apply", "skill.load", "list_agents", "run_agent", "create_watch", "create_task", "list_tasks", "control_task", "list_task_sources", "list_watches", "cancel_watch", "image.analyze"] as const;
export type SystemToolName = (typeof SYSTEM_TOOLS)[number];

/** Stage 1 local device tools — mirrors protocol `LocalToolName`. */
export const LOCAL_TOOLS = ["fs.list", "fs.stat", "fs.search", "fs.read", "fs.upload"] as const;

export type ToolSource = "registry" | "mcp" | "system" | "local";

export interface ToolRoute {
  readonly source: ToolSource;
  readonly queue: ToolQueue;
  /** Name without version: `web.fetch` for `web.fetch@1`. */
  readonly name: string;
}

/** Low-level platform-only page tools assignable solely to `page-builder`. */
export const PAGE_SYSTEM_TOOL_KEYS = [
  "page.write_files@1",
  "page.load_data@1",
  "page.build@1",
  "page.behave@1",
  "page.check@1",
  "page.review@1",
  "page.snapshot@1",
] as const;

/** Platform-managed context tools (`space-context-stage-1..4`, auto-attached on client-facing runs). */
export const CONTEXT_SEARCH_TOOL_KEY = "context.search@1";
export const CONTEXT_READ_TOOL_KEY = "context.read@1";
export const CONTEXT_LIST_TOOL_KEY = "context.list@1";
export const CONTEXT_QUERY_TOOL_KEY = "context.query@1";
export const CONTEXT_SAVE_TOOL_KEY = "context.save@1";
export const CONTEXT_SHARE_TOOL_KEY = "context.share@1";
export const PLATFORM_CONTEXT_TOOL_KEYS = [
  CONTEXT_SEARCH_TOOL_KEY,
  CONTEXT_READ_TOOL_KEY,
  CONTEXT_LIST_TOOL_KEY,
  CONTEXT_QUERY_TOOL_KEY,
  CONTEXT_SAVE_TOOL_KEY,
  CONTEXT_SHARE_TOOL_KEY,
] as const;

const REGISTRY_QUEUES: Readonly<Record<string, ToolQueue>> = {
  "web.fetch": "web-fetch",
  "web.search": "web-fetch",
  "doc.parse": "docs",
  "doc.create": "docs",
  "doc.read": "docs",
  "doc.edit": "docs",
  "space.read": "space",
  "space.save_artifact": "space",
  "space.delete": "space",
  "context.search": "space",
  "context.read": "space",
  "context.list": "space",
  "context.query": "docs",
  "context.save": "space",
  "context.share": "space",
  "page.create": "system",
  "page.write_files": "sandbox",
  "page.load_data": "sandbox",
  "page.build": "sandbox",
  "page.behave": "sandbox",
  "page.check": "sandbox",
  "page.snapshot": "sandbox",
  "page.review": "llm",
};

/** Tool queue and source by its key; `undefined` for an unknown tool. */
export function routeTool(key: string): ToolRoute | undefined {
  if (key.startsWith("mcp:")) return { source: "mcp", queue: "mcp", name: key };
  if ((SYSTEM_TOOLS as readonly string[]).includes(key)) return { source: "system", queue: "system", name: key };
  if ((LOCAL_TOOLS as readonly string[]).includes(key)) return { source: "local", queue: "device", name: key };
  const m = /^([a-z0-9._-]+)@[1-9]\d*$/.exec(key);
  if (m?.[1]) {
    const queue = REGISTRY_QUEUES[m[1]];
    return queue ? { source: "registry", queue, name: m[1] } : undefined;
  }
  return undefined;
}

/** Operation key for side-effect idempotency (`tool-execution` spec; concept 7.3). */
export function idempotencyKey(workflowId: string, toolCallId: string): string {
  return `${workflowId}/${toolCallId}`;
}
