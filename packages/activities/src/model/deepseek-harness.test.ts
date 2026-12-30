import { MockActivityEnvironment } from "@temporalio/testing";
import { describe, expect, it, vi } from "vitest";
import { createModelActivities } from "./activity.js";
import { AiSdkModelPort } from "./ai-sdk.js";
import { deepseekStep } from "./deepseek-harness.js";
import { ModelError, type ChatMessage, type ModelRequest, type ModelResponse } from "./port.js";
import { FakeLanguageModel } from "../testing/fake-model.js";

const request: ModelRequest = {
  system: "Only use the supplied tools.",
  model: { provider: "configured", id: "custom-model", reasoning: "high" },
  messages: [{ role: "user", content: "Check this" }],
  tools: [{ key: "page.check@1", description: "Check", inputSchema: { type: "object" } }],
};
const done: ModelResponse = {
  text: "Done", finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, toolCalls: [],
};

describe("Cortex harness engine selection", () => {
  it("pins the selected engine across tool calls, then picks up the next setting", async () => {
    const env = new MockActivityEnvironment();
    const engines = vi.fn()
      .mockResolvedValueOnce({ defaultEngine: "megabrain", overrides: { "page-builder": "deepseek" } })
      .mockResolvedValue({ defaultEngine: "megabrain", overrides: {} });
    const fake = new FakeLanguageModel([
      { toolCalls: [{ id: "a", name: "page_check_1", input: {} }] },
      { text: ["Do", "ne"] },
    ]);
    const sink = { reset: vi.fn(), delta: vi.fn() };
    const { callModel } = createModelActivities({ engines, port: new AiSdkModelPort(() => fake), sink });
    const agentId = "page-builder";
    const first = await env.run(callModel, { request, agentId });
    expect(first.engine).toBe("deepseek");
    expect(first.toolCalls).toEqual([{ id: "a", tool: "page.check@1", input: {} }]);
    const second = await env.run(callModel, {
      agentId, engine: first.engine, stream: { key: "s", responseId: "r" },
      request: { ...request, messages: [
        ...request.messages,
        { role: "assistant", content: "", toolCalls: first.toolCalls },
        { role: "tool", toolCallId: "a", tool: "page.check@1", isError: true, output: { error: "denied" } },
      ] },
    });
    expect(second).toMatchObject({ engine: "deepseek", text: "Done", usage: { totalTokens: 15 } });
    expect(sink.delta.mock.calls).toEqual([["s", "r", "Do"], ["s", "r", "ne"]]);
    expect(fake.calls).toHaveLength(2);
    expect(JSON.stringify(fake.calls[1]?.prompt)).toContain("denied");
    expect(engines).toHaveBeenCalledTimes(1);
    expect((await env.run(callModel, { request, agentId })).engine).toBe("megabrain");
    expect(engines).toHaveBeenCalledTimes(2);
  });

  it("honors chat overrides and global defaults, leaving one-shot evaluations untouched", async () => {
    const engines = vi.fn(async () => ({ defaultEngine: "deepseek" as const, overrides: { harness: "megabrain" as const } }));
    const env = new MockActivityEnvironment();
    const { callModel } = createModelActivities({ engines, port: { call: async () => done } });
    expect((await env.run(callModel, { request, agentId: "harness" })).engine).toBe("megabrain");
    expect((await env.run(callModel, { request, agentId: "accounts" })).engine).toBe("deepseek");
    expect(await env.run(callModel, { request })).toEqual(done);
    expect(engines).toHaveBeenCalledTimes(2);
  });

  it("rebuilds DSH repeat advice without replaying live effects or leaking another turn", async () => {
    const messages: ChatMessage[] = [...request.messages];
    for (let i = 0; i < 3; i++) {
      const tool = "page.check@1";
      messages.push(
        { role: "assistant", content: "", toolCalls: [{ id: String(i), tool, input: {} }] },
        { role: "tool", toolCallId: String(i), tool, output: { ok: false } },
      );
    }
    const call = vi.fn(async (_request: ModelRequest) => done);
    await deepseekStep({ call }, { ...request, messages }, {});
    expect(call).toHaveBeenCalledTimes(1);
    const actual = call.mock.calls[0]![0];
    expect(actual).toMatchObject({ model: request.model, tools: request.tools, system: request.system });
    expect(actual.messages.slice(0, -1)).toEqual(messages);
    expect(actual.messages.at(-1)).toMatchObject({ role: "user", content: expect.stringContaining("repeating") });
    messages.push({ role: "user", content: "New turn" });
    await deepseekStep({ call }, { ...request, messages }, {});
    expect(call.mock.calls[1]![0].messages).toEqual(messages);
  });

  it("keeps unknown tool names unprivileged and preserves Core denials across a mixed batch", async () => {
    const toolCalls = [
      { id: "x", tool: "page/check@1", input: {} },
      { id: "y", tool: "page.check@1", input: { page: 1 } },
    ];
    const first = await deepseekStep({ call: async () => ({ ...done, toolCalls }) }, request, {});
    expect(first.toolCalls).toEqual(toolCalls);
    const messages: ChatMessage[] = [
      ...request.messages, { role: "assistant", content: "", toolCalls },
      { role: "tool", toolCallId: "x", tool: "page/check@1", isError: true, output: "denied" },
      { role: "tool", toolCallId: "y", tool: "page.check@1", output: { ok: true } },
    ];
    const call = vi.fn(async (_request: ModelRequest) => done);
    await deepseekStep({ call }, { ...request, messages }, {});
    expect(call).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messages, tools: request.tools }), {});
  });

  it("preserves provider backoff and cancellation", async () => {
    const error = new ModelError("rate limited", true, 429, 3000);
    const call = vi.fn(async () => { throw error; });
    await expect(deepseekStep({ call }, request, {})).rejects.toBe(error);
    await expect(deepseekStep({ call }, request, { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
    expect(call).toHaveBeenCalledTimes(1);
  });
});

it.each(["deepseek","megabrain"] as const)("offers project operations through the delegated write grant in %s", async engine=>{
  const env = new MockActivityEnvironment();
  const base = {...request,tools:[...request.tools,{key:"page.write_files@1",description:"Draft",inputSchema:{type:"object"}}]};
  const calls:string[][]=[];
  const {callModel}=createModelActivities({port:{call:async req=>{
    calls.push(req.tools.map(t=>t.key));
    if(calls.length===1) return {...done,finishReason:"tool-calls",toolCalls:[{id:"i",tool:"page.search@1",input:{text:"Sales"}}]};
    return done;
  }}});
  const agentId="page-builder";
  const step=await env.run(callModel,{engine,request:base,agentId});
  expect(step.toolCalls).toEqual([{id:"i",tool:"page.write_files@1",input:{search:{text:"Sales"}}}]);
  expect(calls[0]).toEqual(expect.arrayContaining(["page.inspect@1","page.search@1","page.patch@1"]));
  const replay=await env.run(callModel,{engine,agentId,request:{...base,messages:[
    ...base.messages,{role:"assistant",content:"",toolCalls:step.toolCalls},
    {role:"tool",tool:"page.write_files@1",toolCallId:"i",output:{matches:[]}},
  ]}});
  expect(replay.text).toBe("Done");
  await env.run(callModel,{engine,agentId,request});
  expect(calls[2]).not.toContain("page.inspect@1");
});
