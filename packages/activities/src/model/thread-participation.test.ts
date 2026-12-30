import { MockActivityEnvironment } from "@temporalio/testing";
import { describe, expect, it, vi } from "vitest";
import type { ThreadReview } from "@megabrain/contracts";
import { createThreadParticipation, participationRequest, validateDecision } from "./thread-participation.js";

const input: ThreadReview = { tenant: "acme", userId: "user:3", spaceId: "s", threadId: "t", stage: "pause", mode: "open",
  messages: [{ kind: "human", speaker: "P1", text: "Первый вариант?", seq: 5 },
    { kind: "human", speaker: "P2", text: "Нет, второй!", seq: 6 }] };
const answer = { action: "mediate", anchor: 6, text: "Сравним стоимость?" };
const silent = { action: "silent" };

describe("thread participation", () => {
  it("rejects unanchored, repeated, malformed and out-of-place interventions", () => {
    for (const bad of [null, { anchor: 4 }, { action: "reply" }, { action: "remind" }, { text: " " },
      { text: "Первый вариант?" }, { text: "@everyone" }, { text: "P2?" }, { text: "https://example.org" },
      { text: "a".repeat(321) }, { action: "run_agent" }, { author: "other" }]) {
      expect(validateDecision(input, bad && { ...answer, ...bad }, 1)).toEqual(silent);
    }
    expect(validateDecision({ ...input, mode: "reply" }, answer, 1)).toEqual(silent);
    expect(validateDecision({ ...input, mode: "reserved" }, { ...answer, action: "joke" }, 1)).toEqual(silent);
    expect(validateDecision({ ...input, stage: "idle" }, { ...answer, action: "joke" }, 1)).toEqual(silent);
    expect(validateDecision(input, { ...answer, action: "wait", text: "" }, 1)).toEqual({ action: "wait" });
  });

  it("authorizes only the harness, never exposes tools, charges silent checks and rechecks membership", async () => {
    const env = new MockActivityEnvironment();
    const claims = { tenant: "acme", sub: "user:3", space_id: "shared:s", space_role: "owner", agent: { id: "harness", version: 2 },
      limits: { maxTokens: 4000, timeout: "1m" } };
    const authorize = vi.fn(async () => ({ claims }));
    const forget = vi.fn();
    const getSpaceMember = vi.fn(async () => ({ role: "editor" }));
    const reportRunUsage = vi.fn(async () => ({ exhausted: false, unitsCharged: 5 }));
    const call = vi.fn(async () => ({ object: answer, toolCalls: [], usage: { totalTokens: 5, inputTokens: 4, outputTokens: 1 }, finishReason: "stop" }));
    const { reviewThreadParticipation: run } = createThreadParticipation({
      permissions: { authorize, forget },
      cortex: { getAgent: async () => ({ status: "active", currentVersion: 2 }), getSpaceMember },
      specs: { get: async () => ({ model: { id: "x", provider: "test" } }) },
      port: { call }, reportRunUsage,
    } as unknown as Parameters<typeof createThreadParticipation>[0]);
    expect(await env.run(run, input)).toEqual({ action: "mediate", version: 2, text: answer.text });
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ agentId: "harness", clientFacing: false, spaceId: "s", threadId: "t", userId: "user:3" }));
    expect(call).toHaveBeenCalledWith(expect.objectContaining({ tools: [], responseSchema: expect.any(Object) }), expect.any(Object));
    getSpaceMember.mockResolvedValueOnce({ role: "viewer" });
    expect(await env.run(run, input)).toEqual(silent);
    reportRunUsage.mockResolvedValueOnce({ exhausted: true, unitsCharged: 5 });
    expect(await env.run(run, input)).toEqual(silent);
    call.mockResolvedValueOnce({ object: { ...answer, action: "silent" }, toolCalls: [], usage: { totalTokens: 5, inputTokens: 4, outputTokens: 1 }, finishReason: "stop" });
    expect(await env.run(run, input)).toEqual(silent);
    expect(reportRunUsage).toHaveBeenCalledTimes(4);
    claims.space_id = "shared:other";
    expect(await env.run(run, input)).toEqual(silent);
    expect(call).toHaveBeenCalledTimes(4);
    expect(forget).toHaveBeenCalledTimes(5);
  });
});

it("accepts only a single approved Atlas reaction to the most recent human during open discussion",()=>{
 const react={action:"react",text:"👍",anchor:6};
 expect(validateDecision(input,react,7)).toEqual({action:"react",emoji:"👍",anchor:6});
 expect(validateDecision(input,{...react,anchor:5},7)).toEqual(silent);
 expect(validateDecision(input,{...react,text:"👍 OK"},7)).toEqual(silent);
 expect(validateDecision({...input,stage:"idle"},react,7)).toEqual(silent);
 expect(validateDecision({...input,mode:"reserved"},react,7)).toEqual(silent);
});

it("offers a quoted Atlas reply a single bounded choice, even without a previous initiative", () => {
  const direct: ThreadReview = { ...input, mode: "direct", messages: [
    { kind: "human", speaker: "P1", seq: 9, text: "🥳" },
    { kind: "human", speaker: "P1", seq: 10, text: "ладно извини братан", quotedAtlas: "Понял, снимаю." },
  ] };
  const request = participationRequest(direct, { provider: "test", id: "test" }, 4000);
  expect(request.tools).toEqual([]);
  expect(request.system).toContain("прямой ответ");
  expect(request.system).not.toContain("Тебя не вызывали");
  expect(request.messages).toEqual([{ role: "user", content: JSON.stringify(direct.messages) }]);
  const react = { action: "react", anchor: 10, text: "🤝" };
  expect(validateDecision(direct, react, 6)).toEqual({ action: "react", anchor: 10, emoji: "🤝" });
  const reply = { action: "reply", anchor: 10, text: "Всё хорошо!" };
  expect(validateDecision(direct, reply, 6)).toEqual({ action: "reply", version: 6, text: reply.text });
  for (const invalid of [{ ...react, anchor: 9 }, { ...reply, anchor: 9 }, { ...react, text: "🤝 👍" },
    { ...reply, text: "Понял, снимаю." }, ...["silent", "wait", "remind", "mediate", "joke"].map(action => ({ ...reply, action }))]) {
    expect(validateDecision(direct, invalid, 6)).toEqual(silent);
  }
  expect(validateDecision({ ...direct, stage: "idle" }, react, 6)).toEqual(silent);
  expect(validateDecision({ ...input, mode: "direct" }, { ...react, anchor: 6 }, 6)).toEqual(silent);
});
