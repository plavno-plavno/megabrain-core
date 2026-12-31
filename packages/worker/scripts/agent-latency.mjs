// Read-only sample of explicitly addressed space runs. Never print payloads, keys or IDs.
import { Connection } from "@temporalio/client";
import { RedisStreamPort } from "@megabrain/stream";
import { spaceAgentRunId } from "@megabrain/activities";
const tenant = process.env.MB_TENANT, namespace = process.env.MB_TEMPORAL_NAMESPACE;
const redis = process.env.MB_REDIS_URL;
const since = process.env.MB_SINCE ? Date.parse(process.env.MB_SINCE) : 0;
if (!namespace || !redis || !tenant || !/^[\w.-]+$/.test(tenant) || !Number.isFinite(since))
  throw Error("Set MB_TENANT, MB_TEMPORAL_NAMESPACE, MB_REDIS_URL and optionally MB_SINCE (ISO)");
const conn = await Connection.connect({ address: process.env.MB_TEMPORAL_ADDRESS ?? "127.0.0.1:7233" });
const port = new RedisStreamPort({ redis });
const groups = new Map();
function add(key, duration) {
  if (!Number.isFinite(duration) || duration < 0) return;
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(duration);
}
async function collect() {
  const keys = new Set(), runs = new Map();
  let cursor = "0";
  do {
    const [next, batch] = await port.redis.scan(cursor, "MATCH", port.key("thread/" + tenant + "/*"), "COUNT", 100);
    cursor = next;
    for (const k of batch) keys.add(k);
  } while (cursor !== "0" && keys.size < 100);
  for (const key of [...keys].slice(0, 100)) {
    const threadWorkflowId = key.slice(port.key("").length);
    const events = await port.redis.xrevrange(key, "+", since ? String(since) : "-", "COUNT", 1000);
    for (const [id, fields] of events.reverse()) {
      const idx = fields.indexOf("e");
      if (idx < 0) continue;
      const e = JSON.parse(fields[idx + 1]);
      const ms = Number(id.split("-")[0]);
      if (e.type === "thread.message" && !e.editedAt) {
        for (const agentId of e.addressedAgentIds ?? []) {
          const run = spaceAgentRunId({ tenant, threadWorkflowId, agentId, clientMessageId: e.messageId });
          if (!runs.has(run)) runs.set(run, { start: ms });
        }
      }
      const sample = runs.get(e.taskId ?? e.runId);
      if (!sample || sample.first) continue;
      if (e.type === "task.update" && e.status === "running") sample.running ??= ms;
      if (e.type === "assistant.delta" && e.text.trim()) sample.first = ms;
    }
  }
  return [...runs.entries()].sort((a, b) => b[1].start - a[1].start).slice(0, 100);
}
async function classify(workflowId, sample) {
  let nextPageToken, model, calls = 0, tools = false;
  const scheduled = new Set();
  // Limit work per run even if a long tool loop ran before the first text.
  for (let i = 0; i < 4; i++) {
    const page = await conn.withDeadline(Date.now() + 5000, () => conn.workflowService.getWorkflowExecutionHistory({
      namespace, execution: { workflowId }, maximumPageSize: 128, nextPageToken,
    }));
    for (const e of page.history?.events ?? []) {
      const ms = Number(e.eventTime.seconds) * 1000 + Math.floor(e.eventTime.nanos / 1e6);
      if (ms > sample.first) return { model, calls, tools };
      const name = e.activityTaskScheduledEventAttributes?.activityType?.name;
      if (name === "executeTool") tools = true;
      if (name === "callModel") scheduled.add(String(e.eventId));
      if (scheduled.has(String(e.activityTaskStartedEventAttributes?.scheduledEventId))) {
        model ??= ms;
        calls++;
      }
    }
    nextPageToken = page.nextPageToken;
    if (!nextPageToken?.length) return { model, calls, tools };
  }
}
try {
  const runs = await collect();
  let missingText = 0, unavailable = 0;
  for (const [id, sample] of runs) {
    if (sample.running) add("publishedToRunning", sample.running - sample.start);
    if (!sample.first) { missingText++; continue; }
    add("publishedToFirst", sample.first - sample.start);
    const info = await classify(id, sample).catch(() => undefined);
    if (!info?.model) { unavailable++; continue; }
    const kind = info.tools ? "tools" : info.calls === 1 ? "direct" : "multi";
    add("publishedToModel", info.model - sample.start);
    add(kind + ".publishedToFirst", sample.first - sample.start);
    add(kind + ".modelToFirst", sample.first - info.model);
  }
  console.log({ sampled: runs.length, missingText, unavailable });
  for (const [phase, values] of groups) {
    values.sort((a, b) => a - b);
    const at = q => values[Math.ceil(values.length * q) - 1];
    console.log({ phase, n: values.length, p50Ms: at(.5), p95Ms: at(.95) });
  }
} finally {
  await port.close();
  await conn.close();
}
