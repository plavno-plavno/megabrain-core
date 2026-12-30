import type { ApprovalInbox, StreamEventDraft, AgentEvent } from "@megabrain/contracts";
import type { RedisStreamPort } from "./redis-stream.js";

type Change = Extract<StreamEventDraft, { type: "approval.request" | "approval.resolved" }>;
type Entry = ApprovalInbox["items"][number];

export const inboxStream = (tenant: string, user: string) => `approvals/${encodeURIComponent(tenant)}/${encodeURIComponent(user)}`;

// One transaction updates the projection and signals every gateway. The signal contains
// no arguments. A late activity retry cannot reopen a completed request.
const project = `
if ARGV[1] == 'open' then
  if redis.call('exists', KEYS[4]) == 1 then return 0 end
  if redis.call('hsetnx',KEYS[1],ARGV[2],ARGV[3]) == 0 then return 0 end
  redis.call('expire',KEYS[1],2592000)
else
  if not redis.call('set',KEYS[4],'1','NX','EX',2592000) then return 0 end
  redis.call('hdel',KEYS[1],ARGV[2])
  redis.call('lpush',KEYS[2],ARGV[3])
  redis.call('ltrim',KEYS[2],0,99)
  redis.call('expire',KEYS[2],2592000)
end
redis.call('xadd',KEYS[3],'MAXLEN','~',100,'*','e',ARGV[4])
redis.call('expire',KEYS[3],2592000)
return 1`;

export async function recordApproval(port: RedisStreamPort, e: Change, events: readonly AgentEvent[]): Promise<boolean> {
  const audit = events.find(
    (a) =>
      a.type === (e.type === "approval.request" ? "approval.requested" : "approval.decided") &&
      "requestId" in a &&
      a.requestId === e.requestId,
  );
  if (!audit || (audit.type !== "approval.requested" && audit.type !== "approval.decided")) return false;
  const key = port.key(inboxStream(audit.tenant, audit.user));
  const item: Entry = {
    requestId: e.requestId,
    initiatedBy: audit.user,
    tool: audit.tool,
    runId: audit.runId,
    agent: audit.agent,
    ...(audit.spaceId ? { spaceId: audit.spaceId } : {}),
    ...(audit.threadId ? { threadId: audit.threadId } : {}),
    at: audit.time,
    ...(e.type === "approval.request"
      ? { args: e.args, scope: e.scope, ...(e.reason ? { reason: e.reason } : {}), ...(e.expiresAt ? { expiresAt: e.expiresAt } : {}) }
      : { outcome: e.outcome, args: {}, scope: "call" }),
  };
  await port.redis.eval(
    project,
    4,
    key + ":pending",
    key + ":history",
    key,
    key + ":closed:" + e.requestId,
    e.type === "approval.request" ? "open" : "close",
    e.requestId,
    JSON.stringify(item),
    JSON.stringify({ type: "notification", notificationId: "refresh", title: "refresh", body: "refresh" }),
  );
  return true;
}

export async function readInbox(port: RedisStreamPort, tenant: string, user: string): Promise<Entry[]> {
  const key = port.key(inboxStream(tenant, user));
  const result = await port.redis
    .multi()
    .hvals(key + ":pending")
    .lrange(key + ":history", 0, 99)
    .exec();
  if (!result || result.some(([err]) => err)) throw new Error("Cannot load approval inbox");
  return result.flatMap(([, lines]) => (lines as string[]).map((s) => JSON.parse(s) as Entry));
}
