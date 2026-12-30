import { describe, expect, it } from "vitest";
import { callTools, reply, tool } from "../testing/agent-env.js";
import { callKey, decideStep, deliveryFailure, missingReceipt, orderReceipt, singleAttempt, stalled } from "./turn-control.js";
import { workingContext, WINDOW_CHARS } from "./working-context.js";
import type { ChatMessageData, TurnState } from "./types.js";

const state: TurnState = { steps: 1, tokens: 5, responseSeq: 1, activeMs: 0, localRead: false, calls: [] };
const call = { id: "a", tool: "mcp:erp/create_order", input: { sku: "A", qty: 1 } };
describe("turn decisions", () => {
  it("does not use a separate document's receipt to clear an unsuccessful edit", () => {
    const edit = "doc.edit@1";
    const history: ChatMessageData[] = [
      { role: "assistant", content: "", toolCalls: ["a","b"].map(id => ({ id, tool: edit, input: { path: id } })) },
      { role: "tool", tool: edit, toolCallId: "a", isError: true, output: { error: { code: "conflict" } } },
      { role: "tool", tool: edit, toolCallId: "b", output: { content: { path: "b" } } },
    ];
    expect(deliveryFailure(history, 0)).toEqual({ tool: edit });
    history.push({ role: "assistant", content: "", toolCalls: [{ id: "c", tool: edit, input: { path: "a" } }] },
      { role: "tool", tool: edit, toolCallId: "c", output: { content: { path: "a" } } });
    expect(deliveryFailure(history, 0)).toBeUndefined();
  });

  it("preserves replay behavior and never exposes internal file errors", () => {
    const tool = "doc.create@1";
    const history: ChatMessageData[] = [
      { role: "assistant", content: "", toolCalls: [{ id: "a", tool, input: "{bad" }] },
      { role: "tool", tool, toolCallId: "a", isError: true, output: { error: { code: "invalid_input" } } },
      { role: "assistant", content: "", toolCalls: [{ id: "b", tool, input: { slug: "memo" } }] },
      { role: "tool", tool, toolCallId: "b", output: { path: "memo.docx" } },
    ];
    expect(deliveryFailure(history, 0, false)).toEqual({ tool });
    expect(deliveryFailure(history, 0)).toBeUndefined();
    history.push({ role: "tool", tool, toolCallId: "b", isError: true,
      output: { error: { code: "not_found", message: "private data" } } });
    expect(deliveryFailure(history, 0)).toEqual({ tool });
  });

  it("never dispatches truncated actions, filtered output or malformed batches", () => {
    const action = callTools([call]);
    for (const response of [
      { ...action, finishReason: "length" }, { ...action, finishReason: "content-filter" },
      { ...reply(""), finishReason: "other" }, callTools([call, call]), { ...action, toolCalls: [] },
    ]) expect(decideStep(response, state, false).kind).toBe("fail");
    expect(decideStep(action, { ...state, partialText: "writing" }, false).kind).toBe("fail");
    expect(decideStep(reply(""), state, true).kind).toBe("accept");
  });

  it("treats JSON input order and regenerated IDs as the same operation, but permits changing observations", () => {
    expect(callKey(call)).toBe(callKey({ ...call, id: "b", input: { qty: 1, sku: "A" } }));
    const result = { role: "tool" as const, tool: call.tool, toolCallId: call.id, output: 1 };
    expect(stalled([result, { ...result, output: 2 }])).toBe(false);
    expect(stalled([result, result])).toBe(true);
    expect(singleAttempt(tool("mcp:erp/stock.get"))).toBe(false);
    expect(singleAttempt(tool(call.tool))).toBe(true);
  });

  it("requires a matching ERP receipt, including Toolbox JSON text", () => {
    const row = { order_id: 10, sku: "A", qty: 1 };
    expect(orderReceipt({ text: JSON.stringify([row]) }, call.input)).toBe(true);
    for (const value of [{ ok: true }, { rows: [] }, { ...row, sku: "B" }, { ...row, order_id: 0 }, [row, row], { text: "done" }]) {
      expect(missingReceipt(tool(call.tool), call.input, value)).toBe(true);
    }
  });
});

describe("deterministic model context", () => {
  it("preserves the owner request and a complete recent exchange without mutating the transcript", () => {
    const history: ChatMessageData[] = [
      { role: "user", content: "old" }, { role: "assistant", content: "a".repeat(WINDOW_CHARS) },
      { role: "user", content: "Keep totals in EUR" },
      { role: "assistant", content: "", toolCalls: [call] },
      { role: "tool", toolCallId: "a", tool: call.tool, output: { order_id: 10 } },
      { role: "assistant", content: "", toolCalls: [{ ...call, id: "b" }] },
      { role: "tool", toolCallId: "b", tool: call.tool, output: "b".repeat(WINDOW_CHARS) },
      { role: "assistant", content: "", toolCalls: [{ ...call, id: "c" }] },
      { role: "tool", toolCallId: "c", tool: call.tool, output: { qty: 5 } },
    ];
    const before = JSON.stringify(history);
    const result = workingContext(history, 2)!;
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(WINDOW_CHARS);
    expect(result.slice(-3)).toEqual([history[2], history[7], history[8]]);
    expect(JSON.stringify(result)).toContain("order_id");
    expect(JSON.stringify(history)).toBe(before);
    expect(workingContext(history, 2)).toEqual(result);
  });

  it("keeps short prompts by identity and refuses a request too large to preserve safely", () => {
    const short = [{ role: "user" as const, content: "report" }];
    expect(workingContext(short, 0)).toBe(short);
    expect(workingContext([{ role: "user", content: "x".repeat(WINDOW_CHARS) }], 0)).toBeUndefined();
  });
});
