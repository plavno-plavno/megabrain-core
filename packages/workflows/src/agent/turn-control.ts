import type { ChatMessageData, ModelResponseData, RunTool, ToolCallData, TurnState } from "./types.js";

export type StepDecision =
  | { kind: "accept" }
  | { kind: "retry"; reason: "length" | "empty" }
  | { kind: "fail"; message: string };

export function decideStep(response: ModelResponseData, state: TurnState, structured: boolean): StepDecision {
  const { finishReason, toolCalls, text } = response;
  if (finishReason === "content-filter") return { kind: "fail", message: "The model filtered the response. The task was not completed." };
  if (finishReason === "length") {
    if (toolCalls.length || structured) return { kind: "fail", message: "Generation stopped before a complete action or plan was received. No action from this step was executed." };
    if ((state.continuations ?? 0) >= 2) return { kind: "fail", message: "The response is still incomplete after two continuations." };
    return { kind: "retry", reason: "length" };
  }
  if (finishReason !== "stop" && finishReason !== "tool-calls") return { kind: "fail", message: "The model did not finish the step normally." };
  if (toolCalls.length) {
    if (state.partialText || structured || toolCalls.some(c => !c.id || c.input == null) || new Set(toolCalls.map(c => c.id)).size !== toolCalls.length) {
      return { kind: "fail", message: "The model returned an inconsistent action batch. No action from this step was executed." };
    }
  } else if (finishReason === "tool-calls") {
    return { kind: "fail", message: "The model did not provide the requested tool calls." };
  } else if (!structured && !text.trim()) {
    return state.retriedEmpty
      ? { kind: "fail", message: "The model returned an empty response twice." }
      : { kind: "retry", reason: "empty" };
  }
  return { kind: "accept" };
}

// Tool inputs are JSON. Compare the entire canonical value, independent of key order and provider call IDs.
export function callKey(call: ToolCallData): string {
  return JSON.stringify([call.tool, call.input], (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]))
      : v);
}

export function singleAttempt(tool: RunTool): boolean {
  return (tool.source === "mcp" && tool.risk !== "read") || tool.risk === "external" ||
    tool.risk === "irreversible" || tool.key === "mcp:erp/create_order" ||
    ["space.save_artifact@1", "doc.create@1", "doc.edit@1"].includes(tool.key);
}

export function artifactTool(name: string | undefined): name is "space.save_artifact" | "doc.create" | "doc.edit" | "page.create" {
  return name === "space.save_artifact" || name === "doc.create" || name === "doc.edit" || name === "page.create";
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

// Toolbox may return the SQL row as structured content or as a JSON text block.
export function orderReceipt(output: unknown, input: unknown): boolean {
  let row = output;
  for (let depth = 0; depth < 5; depth++) {
    if (typeof row === "string") {
      try { row = JSON.parse(row); } catch { return false; }
    } else if (Array.isArray(row)) {
      if (row.length !== 1) return false;
      row = row[0];
    } else {
      const obj = record(row);
      if (!obj) return false;
      if ("order_id" in obj) {
        const request = record(input);
        const id = obj.order_id;
        return ((typeof id === "number" && Number.isSafeInteger(id) && id > 0) ||
          (typeof id === "string" && /^[1-9]\d*$/.test(id))) &&
          (!request || ["sku", "qty"].every(k => request[k] == null || String(request[k]) === String(obj[k]))) &&
          (request?.customer_inn == null || String(request.customer_inn) === String(obj.inn));
      }
      row = obj.rows ?? obj.result ?? obj.results ?? obj.text;
    }
  }
  return false;
}

export function missingReceipt(tool: RunTool, input: unknown, output: unknown): boolean {
  if (!singleAttempt(tool)) return false;
  const obj = record(output);
  if (tool.key === "mcp:erp/create_order" && !orderReceipt(output, input)) return true;
  return output == null || output === false || (typeof output === "string" && !output.trim()) ||
    (Array.isArray(output) && !output.length) || !!(obj && (!Object.keys(obj).length || obj.ok === false ||
      obj.success === false || obj.error || obj.status === "failed" || (typeof obj.text === "string" && !obj.text.trim())));
}

interface DeliveryFailure {
  tool: string;
  reason?: string;
}

// Only surface known messages. Raw tool errors can contain private data.
function fileFailureReason(code: unknown, message: unknown): string | undefined {
  if (code === "not_found" && message === "space does not exist") {
    return "Файл не сохранён. Файловое хранилище этого пространства ещё не подключено. Повторите запрос позже.";
  }
  if (code === "quota_exceeded" && message === "space quota would be exceeded") {
    return "Файл не сохранён. Недостаточно места в хранилище пространства.";
  }
  if (code === "forbidden") return "Файл не сохранён. Недостаточно прав для этой операции.";
  if (code === "invalid_input") return "Файл не создан. Инструмент получил некорректные параметры.";
  return undefined;
}

/** Keep the original failure keys and messages when replaying pre-patch histories. */
export function deliveryFailure(messages: readonly ChatMessageData[], start: number, recoverFiles = true): DeliveryFailure | undefined {
  const failed = new Map<string, DeliveryFailure>();
  let malformedCreate: DeliveryFailure | undefined;
  const targets = new Map<string, string>();
  for (let i = start; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role === "assistant") {
      targets.clear();
      for (const call of m.toolCalls ?? []) {
        const args = record(call.input);
        const target = args?.path ?? args?.slug ?? args?.name ?? args?.sku;
        if (typeof target === "string") targets.set(call.id, target);
      }
    }
    if (m.role !== "tool") continue;
    const name = m.tool.split("@")[0];
    if (!artifactTool(name) && name !== "mcp:erp/create_order") continue;
    const error = record(record(m.output)?.error);
    if (error?.code === "repeat_blocked") continue;
    // Redirected HTML saves are fulfilled by the separate page builder.
    const key = error?.code === "page_verification_required" || name === "page.create"
      ? "page.create" : JSON.stringify([name, targets.get(m.toolCallId)]);
    // A rejected payload with no destination never reached storage. A subsequent
    // valid create can recover it, but cannot clear failures for other named files.
    const reason = recoverFiles && artifactTool(name) ? fileFailureReason(error?.code, error?.message) : undefined;
    if (reason && name === "doc.create" && !targets.has(m.toolCallId) && m.isError && error?.code === "invalid_input") {
      malformedCreate = { tool: m.tool, reason };
      continue;
    }
    if (!m.isError) {
      failed.delete(key);
      if (name === "doc.create" && targets.has(m.toolCallId)) malformedCreate = undefined;
    } else {
      failed.set(key, { tool: m.tool, ...(reason ? { reason } : {}) });
    }
  }
  return failed.values().next().value ?? malformedCreate;
}

type Result = Extract<ChatMessageData, {role: "tool"}>;

// Only inspect the current turn. The full transcript, rather than a compacted model view, is authoritative.
export function priorCalls(history: readonly ChatMessageData[], start: number) {
  const previous = new Map<string, Result[]>();
  const ids = new Set<string>();
  const batch = new Map<string, string>();
  for (let i = start; i < history.length; i++) {
    const message = history[i]!;
    if (message.role === "assistant") {
      batch.clear();
      for (const c of message.toolCalls ?? []) {
        ids.add(c.id);
        batch.set(c.id, callKey(c));
      }
    } else if (message.role === "tool") {
      const key = batch.get(message.toolCallId);
      if (!key) continue;
      // A refusal by this guard is not a new observation from the target.
      if (message.isError && record(record(message.output)?.error)?.code === "repeat_blocked") continue;
      const results = previous.get(key) ?? [];
      results.push(message);
      previous.set(key, results);
    }
  }
  return { previous, ids };
}

export function stalled(results: readonly Result[]): boolean {
  // Changing data (e.g. polling a job) is progress. Compare the last two observations.
  return results.length >= 2 && JSON.stringify(results.at(-1)?.output) === JSON.stringify(results.at(-2)?.output);
}
