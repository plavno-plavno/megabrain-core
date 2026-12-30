import { describe, expect, it } from "vitest";
import type { ServerMessage } from "@megabrain/contracts";
import type { SessionTokenClaims } from "@megabrain/contracts/cortex";
import type { RunSnapshot } from "@megabrain/workflows";
import { ClientConnection, type ConnectionDeps } from "./connection.js";
import { ConversationError } from "./runtime-port.js";
import { FakeRuntime } from "./testing.js";

const claims = { tenant: "acme", sub: "user:2", exp: Math.floor(Date.now() / 1000) + 3600 } as unknown as SessionTokenClaims;

function connect(runtime: FakeRuntime) {
  const sent: ServerMessage[] = [];
  const conn = new ClientConnection({ send: (m) => sent.push(m), close: () => undefined }, claims, { runtime, gatewayId: "gw" } as unknown as ConnectionDeps);
  return { conn, sent };
}

const snapshot = (over: Partial<RunSnapshot> = {}): RunSnapshot => ({
  ready: true,
  status: "idle",
  agent: { id: "harness", version: 1 },
  messages: [],
  pendingApprovals: [],
  usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  ...over,
});

describe("client-gateway: Список и переключение диалогов", () => {
  it("client-gateway: Список диалогов — текущий и архив из harness'а пользователя", async () => {
    const runtime = new FakeRuntime();
    const conversations = [
      { id: "c-2", title: "Курс евро", updatedAt: "2026-12-09T10:00:00.000Z", messageCount: 2 },
      { id: "c-1", title: "Остаток болтов", updatedAt: "2026-12-08T10:00:00.000Z", messageCount: 4 },
    ];
    runtime.snapshotValue = snapshot({ conversationId: "c-2", conversations });
    const { conn, sent } = connect(runtime);
    await conn.onMessage(JSON.stringify({ type: "conversations.list", requestId: "r1" }));
    expect(sent).toEqual([{ type: "conversations.listing", requestId: "r1", currentId: "c-2", conversations }]);
    await conn.dispose();
  });

  it("client-gateway: Переключение видят все устройства — ответ с текстом диалога, адресат из токена", async () => {
    const runtime = new FakeRuntime();
    runtime.conversationResult = { conversationId: "c-1", messages: [{ role: "user", id: "0", text: "Остаток болтов" }] };
    const { conn, sent } = connect(runtime);
    await conn.onMessage(JSON.stringify({ type: "conversations.switch", requestId: "r2", conversationId: "c-1" }));
    expect(runtime.conversationCalls).toEqual([{ userId: "user:2", action: { kind: "switch", conversationId: "c-1" } }]);
    expect(sent).toEqual([
      {
        type: "conversations.switched",
        requestId: "r2",
        conversationId: "c-1",
        messages: [{ role: "user", id: "0", originConversationId: "c-1", text: "Остаток болтов" }],
      },
    ]);
    await conn.onMessage(JSON.stringify({ type: "conversations.read", requestId: "r3", conversationId: "c-1" }));
    expect(sent[1]).toMatchObject({ type: "conversations.transcript", requestId: "r3", conversationId: "c-1" });
    await conn.dispose();
  });

  it("client-gateway: Неизвестный диалог — error not_found с ref = requestId; занятый harness — conflict", async () => {
    const runtime = new FakeRuntime();
    const { conn, sent } = connect(runtime);
    await conn.onMessage(JSON.stringify({ type: "conversations.switch", requestId: "r4", conversationId: "c-none" }));
    expect(sent[0]).toEqual({ type: "error", code: "not_found", message: "unknown conversation", ref: "r4" });
    runtime.conversationResult = new ConversationError("conflict", "the assistant is busy, wait for the answer");
    await conn.onMessage(JSON.stringify({ type: "conversations.switch", requestId: "r5" }));
    expect(sent[1]).toMatchObject({ type: "error", code: "conflict", ref: "r5" });
    await conn.dispose();
  });
});

it("message actions take identity from the session and reject viewer writes before dispatch", async () => {
  const calls: unknown[] = [];
  const runtime = Object.assign(new FakeRuntime(), {
    async interact(_tenant: string, input: unknown) {
      calls.push(input);
      return {};
    },
  });
  const sent: ServerMessage[] = [];
  const conn = new ClientConnection({ send: (m) => sent.push(m), close: () => undefined }, claims, {
    runtime, gatewayId: "gw", spaceAccess: { getMember: async () => ({ role: "viewer" }) },
  } as unknown as ConnectionDeps);
  const request = {
    type: "conversations.action", requestId: "id", target: { conversationId: "c-1" },
    action: { op: "edit", messageId: "0", text: "fix", revision: 1 },
  };
  await conn.onMessage(JSON.stringify({ ...request, userId: "user:9" }));
  expect(calls).toHaveLength(0);
  await conn.onMessage(JSON.stringify({ ...request, target: { spaceId: "s", threadId: "t" } }));
  expect(sent.at(-1)).toMatchObject({ type: "error", code: "forbidden" });
  expect(calls).toHaveLength(0);
  await conn.onMessage(JSON.stringify(request));
  expect(calls).toMatchObject([{ ...request, userId: "user:2" }]);
  expect(sent.at(-1)).toEqual({ type: "conversations.result", requestId: "id" });
  await conn.dispose();
});

it("filters delayed events from a previous chat after resume and after selection changes",async()=>{
  const runtime = new FakeRuntime();
  runtime.snapshotValue = snapshot({conversationId:"current"});
  const sent:ServerMessage[]=[];
  let deliver!:(e:unknown)=>void;
  const hub={
    subscribe:async(key:string,_cursor:unknown,send:(e:unknown)=>void)=>{
      if(key.startsWith("harness/")) deliver=send;
      return {stale:false,unsubscribe:()=>undefined};
    },
    lastCursor:async()=>undefined,approvals:async()=>[],
  };
  const conn = new ClientConnection({send:m=>sent.push(m),close:()=>undefined},claims,{runtime,hub,gatewayId:"gw"} as unknown as ConnectionDeps);
  try {
    await conn.onMessage(JSON.stringify({type:"stream.resume",cursor:"1-0"}));
    const events=["assistant.delta","assistant.message","tool.finished","page.progress"];
    for(const type of events) deliver({type,originConversationId:"other",cursor:"2-0"});
    expect(sent.filter(e=>events.includes(e.type))).toHaveLength(0);
    deliver({type:"conversation.switched",conversationId:"other",cursor:"3-0"});
    deliver({type:"assistant.message",responseId:"r",text:"x",originConversationId:"other",cursor:"4-0"});
    deliver({type:"assistant.delta",originConversationId:"current",cursor:"5-0"});
    expect(sent.filter(e=>events.includes(e.type)).map(e=>e.type)).toEqual(["assistant.message"]);
  }finally{await conn.dispose();}
});
