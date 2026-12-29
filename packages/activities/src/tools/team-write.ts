import { createHash } from "node:crypto";
import type { ExecuteToolInput } from "./types.js";

// A single team request may have many readers. Only one sibling can own a known
// write target. Retries by that run retain the normal operation idempotency key.
export function writeClaimKey(input: ExecuteToolInput): string {
  const args = (input.input ?? {}) as Record<string, unknown>;
  const tool = input.tool.split("@")[0] ?? input.tool;
  let target: unknown = [input.tool, args];
  if (["doc.create", "doc.edit", "space.delete"].includes(tool) && typeof args.path === "string") {
    target = ["file", args.path];
  } else if (tool === "space.save_artifact" && typeof args.name === "string") {
    target = ["artifact", args.name];
  } else if (input.tool.startsWith("mcp:")) {
    const field = ["issueKey", "issueId", "recordId", "orderId", "ticketId", "documentId", "id"]
      .find(k => (typeof args[k] === "string" && args[k] !== "") || typeof args[k] === "number");
    if (field) target = [input.tool.split("/")[0], field, String(args[field])];
  }
  const key = JSON.stringify([input.tenant, input.spaceId, input.threadId, input.teamBatch, target], (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]))
      : v);
  return "mb:team-write:" + createHash("sha256").update(key).digest("hex");
}
