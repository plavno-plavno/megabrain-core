import { MockActivityEnvironment } from "@temporalio/testing";
import { describe, expect, it, vi } from "vitest";
import { createModelActivities, type CallModelInput } from "./activity.js";
import { AiSdkModelPort } from "./ai-sdk.js";
import type { ChatMessage, ModelRequest, ModelResponse } from "./port.js";
import { FakeLanguageModel } from "../testing/fake-model.js";

const stream = { key: "harness/acme/user:1", responseId: "r" };
const request: ModelRequest = {
  system: "Tenant policy. Follow approval requirements.",
  model: { provider: "configured", id: "test" },
  tools: [],
  messages: [{ role: "user", content: "Верни прошлую версию" }],
};

describe("orchestrator voice", () => {
  it.each(["megabrain", "deepseek"] as const)("keeps private and Space instructions separate at the %s provider boundary", async (engine) => {
    const env = new MockActivityEnvironment();
    const fake = new FakeLanguageModel([{ text: ["OK"] }]);
    const { callModel } = createModelActivities({ port: new AiSdkModelPort(() => fake) });
    const personal = { request, engine, agentId: "harness", stream };
    await env.run(callModel, personal);
    await env.run(callModel, { ...personal, stream: {
      key: "thread/acme/s/t", responseId: "r2", meta: { spaceId: "s", threadId: "t" },
    } });
    await env.run(callModel, personal);
    const systems = fake.calls.map(c => c.prompt.find(m => m.role === "system")?.content);
    expect(systems).toHaveLength(3);
    for (const system of systems) {
      expect(system).toContain(request.system);
      expect(system).toContain("Reply in English by default");
      expect(system?.split("Голос оркестратора")).toHaveLength(2);
    }
    expect(systems[0]).toContain("Личный диалог");
    expect(systems[0]).toMatch(/самоирони/);
    expect(systems[1]).toContain("Общий чат");
    expect(systems[1]).not.toContain("Личный диалог");
    expect(systems[2]).toEqual(systems[0]);
  });

  const done: ModelResponse = {
    text: "OK", finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, toolCalls: [],
  };

  it("keeps specialist, planning, evaluation and silent requests intact", async () => {
    const env = new MockActivityEnvironment();
    const call = vi.fn(async (_request: ModelRequest) => done);
    const { callModel } = createModelActivities({ port: { call } });
    const structured = { ...request, responseSchema: { type: "object" } };
    const inputs: CallModelInput[] = [
      { request, agentId: "sales", stream },
      { request: structured, agentId: "harness", stream },
      { request: structured, agentId: "harness" },
      { request: structured },
      { request, agentId: "harness" },
    ];
    for (const input of inputs) await env.run(callModel, input);
    expect(call.mock.calls.map(([req]) => req)).toEqual(inputs.map(input => input.request));
  });

  it("drops banter on a tool failure and restores it only for a new turn", async () => {
    const env = new MockActivityEnvironment();
    const call = vi.fn(async (_request: ModelRequest) => done);
    const { callModel } = createModelActivities({ port: { call } });
    const history: ChatMessage[] = [
      ...request.messages,
      { role: "tool", tool: "doc.edit@1", toolCallId: "1", output: "PRIVATE_TOOL_DATA", isError: true },
      { role: "tool", tool: "doc.read@1", toolCallId: "2", output: { ok: true } },
    ];
    const turn = { stream, agentId: "harness" };
    await env.run(callModel, { ...turn, request: { ...request, messages: history } });
    const recovery = call.mock.calls[0]![0];
    expect(recovery.system).toContain("Обойдись без юмора");
    expect(recovery.system).not.toContain("сарказм");
    expect(recovery.system).not.toContain("PRIVATE_TOOL_DATA");
    expect(recovery.messages).toEqual(history);
    await env.run(callModel, { ...turn, request: { ...request, messages: [...history, ...request.messages] } });
    expect(call.mock.calls[1]![0].system).toContain("Личный диалог");
  });
});

it("handles settings locally and confines model guidance to interactive Atlas turns", async () => {
  const env = new MockActivityEnvironment({workflowExecution: {workflowId: stream.key, runId:"run"}});
  const preferences = vi.fn().mockResolvedValueOnce({reply:"Запомнил"}).mockResolvedValue({guidance:"private-style"});
  const fake = new FakeLanguageModel([{ text:["OK"] }]);
  const delta = vi.fn(async () => {}), flush = vi.fn(async () => {});
  const { callModel } = createModelActivities({port:new AiSdkModelPort(() => fake), preferences, sink:{delta,flush,reset:vi.fn()}});
  const input = {request, stream, agentId:"harness", preferenceTurn:{id:"a", at:1, text:"запомни, кратко", first:true}};
  const local = await env.run(callModel, input);
  expect(local.text).toBe("Запомнил");
  expect(delta).toHaveBeenCalledOnce();
  expect(flush).toHaveBeenCalledOnce();
  expect(fake.calls).toHaveLength(0);
  await env.run(callModel, {...input, preferenceTurn:{...input.preferenceTurn,text:"пример"}});
  await env.run(callModel, {...input, preferenceTurn:undefined});
  await env.run(callModel, {...input, agentId:"specialist"});
  expect(preferences).toHaveBeenCalledTimes(2);
  expect(preferences.mock.calls[0]?.[0]).toBe(stream.key);
  expect(fake.calls.map(c => JSON.stringify(c.prompt).includes("private-style"))).toEqual([true,false,false]);
  expect(request.system).not.toContain("private-style");
});

it("overlaps independent engine and preference reads without waiting for engine discovery on a local response",async()=>{
  const env = new MockActivityEnvironment({workflowExecution:{workflowId:stream.key,runId:"run"}});
  const gate = Promise.withResolvers<{reply:string}>();
  const engines = vi.fn(async()=> {throw new Error("unavailable");});
  const preferences = vi.fn(()=>gate.promise);
  const {callModel} = createModelActivities({engines,preferences,port:{call:vi.fn()}});
  const work = env.run(callModel,{request,stream,agentId:"harness",preferenceTurn:{at:1,text:"моя память",first:true,id:"m"}});
  await vi.waitFor(()=>expect(engines).toHaveBeenCalledOnce());
  expect(preferences).toHaveBeenCalledOnce();
  gate.resolve({reply:"локальный ответ"});
  expect((await work).text).toBe("локальный ответ");
});
