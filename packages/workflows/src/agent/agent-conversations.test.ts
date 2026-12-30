import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WorkflowUpdateFailedError } from "@temporalio/client";
import { callTools, createAgentTestEnv, lastUserText, reply, runInput, tool, type AgentTestEnv } from "../testing/agent-env.js";
import { readConversationUpdate, snapshotQuery, switchConversationUpdate, userMessageSignal } from "./messages.js";

async function until(fn: () => boolean, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (fn()) return;
    if (Date.now() > deadline) throw new Error("until timeout");
    await new Promise((r) => setTimeout(r, 100));
  }
}

const answers = (t: AgentTestEnv) => t.published.filter((e) => e.type === "assistant.message").length;

/** Rejection message from the Update validator. */
async function rejection(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof WorkflowUpdateFailedError) return (e.cause as Error | undefined)?.message ?? e.message;
    throw e;
  }
  throw new Error("update was accepted");
}

describe("harness: Несколько диалогов пользователя", () => {
  let t: AgentTestEnv;
  beforeAll(async () => {
    t = await createAgentTestEnv({
      tools: [tool("mcp:erp/po.create", { approval: "always", risk: "irreversible" })],
      // The model reports how many user messages it sees and the last one.
      model: (req) =>
        lastUserText(req.messages) === "закажи"
          ? callTools([{ id: "c1", tool: "mcp:erp/po.create", input: { qty: 1 } }])
          : reply(`видно ${req.messages.filter((m) => m.role === "user").length}: ${lastUserText(req.messages)}`),
    });
  }, 120_000);
  afterAll(async () => t?.teardown());

  it("harness: Новый диалог и Возврат к прежнему диалогу — контекст модели и архив", async () => {
    const handle = await t.run(() =>
      t.env.client.workflow.start("agentWorkflow", { taskQueue: t.taskQueue, workflowId: `wf-conv-${Date.now()}`, args: [runInput({ kind: "harness", task: undefined })] }),
    );
    try {
      await t.run(() => handle.signal(userMessageSignal, { clientMessageId: "m1", text: "Остаток болтов М8?" }));
      await until(() => answers(t) >= 1);
      const first = (await t.run(() => handle.query(snapshotQuery))).conversationId as string;

      // New conversation: the model sees only the new message; the previous one is archived, titled after its first message.
      const fresh = await t.run(() => handle.executeUpdate(switchConversationUpdate, { args: [{ userId: "user:42" }] }));
      expect(fresh.conversationId).not.toBe(first);
      expect(fresh.messages).toEqual([]);
      expect(t.published.some((e) => e.type === "conversation.switched" && e.conversationId === fresh.conversationId)).toBe(true);
      await t.run(() => handle.signal(userMessageSignal, { clientMessageId: "m2", text: "Курс евро" }));
      await until(() => answers(t) >= 2);
      expect(t.published.filter((e) => e.type === "assistant.message").at(-1)).toMatchObject({ text: "видно 1: Курс евро" });
      const snap = await t.run(() => handle.query(snapshotQuery));
      expect(snap.conversations?.map((c) => [c.id, c.title, c.messageCount])).toEqual([
        [fresh.conversationId, "Курс евро", 2],
        [first, "Остаток болтов М8?", 2],
      ]);

      // The previous conversation can be read without switching.
      const read = await t.run(() => handle.executeUpdate(readConversationUpdate, { args: [{ userId: "user:42", conversationId: first }] }));
      expect(read.messages.map((m) => m.text)).toEqual(["Остаток болтов М8?", "видно 1: Остаток болтов М8?"]);

      // Switch back: the previous conversation is current, the model sees its messages, and the vacated one is archived.
      const back = await t.run(() => handle.executeUpdate(switchConversationUpdate, { args: [{ userId: "user:42", conversationId: first }] }));
      expect(back.conversationId).toBe(first);
      expect(back.messages).toHaveLength(2);
      await t.run(() => handle.signal(userMessageSignal, { clientMessageId: "m3", text: "А М10?" }));
      await until(() => answers(t) >= 3);
      expect(t.published.filter((e) => e.type === "assistant.message").at(-1)).toMatchObject({ text: "видно 2: А М10?" });
      const after = await t.run(() => handle.query(snapshotQuery));
      expect(after.conversationId).toBe(first);
      expect(after.conversations?.map((c) => c.id)).toEqual([first, fresh.conversationId]);

      // Foreign user and unknown conversation.
      expect(await rejection(t.run(() => handle.executeUpdate(readConversationUpdate, { args: [{ userId: "user:7", conversationId: first }] })))).toMatch(/^forbidden:/);
      expect(await rejection(t.run(() => handle.executeUpdate(switchConversationUpdate, { args: [{ userId: "user:42", conversationId: "c-none" }] })))).toMatch(/^not_found:/);
    } finally {
      await t.run(() => handle.terminate());
    }
  }, 120_000);

  it("harness: Переключение во время хода — отказ conflict, диалог не меняется", async () => {
    const handle = await t.run(() =>
      t.env.client.workflow.start("agentWorkflow", { taskQueue: t.taskQueue, workflowId: `wf-conv-busy-${Date.now()}`, args: [runInput({ kind: "harness", task: undefined })] }),
    );
    try {
      await t.run(() => handle.signal(userMessageSignal, { clientMessageId: "b1", text: "закажи" }));
      await until(() => t.published.some((e) => e.type === "approval.request" && e.requestId.startsWith(handle.workflowId)));
      const before = (await t.run(() => handle.query(snapshotQuery))).conversationId;
      expect(await rejection(t.run(() => handle.executeUpdate(switchConversationUpdate, { args: [{ userId: "user:42" }] })))).toMatch(/^conflict:/);
      expect((await t.run(() => handle.query(snapshotQuery))).conversationId).toBe(before);
    } finally {
      await t.run(() => handle.terminate());
    }
  }, 120_000);
});

it("edits are versioned, forks isolate context, old replies keep their quoted version", async () => {
  const env = await createAgentTestEnv({ model: (req) => reply("response to " + lastUserText(req.messages)) });
  try {
    const h = await env.env.client.workflow.start("agentWorkflow", {
      workflowId: "variants",
      taskQueue: env.taskQueue,
      args: [runInput({ kind: "harness", task: undefined })],
    });
    const userId = "user:42";
    const idle = async () => {
      for (let i = 0; i < 100; i++) {
        if ((await h.query(snapshotQuery)).status === "idle") return;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw Error("still busy");
    };
    const send = async (text: string, n: number) => {
      await h.signal(userMessageSignal, { clientMessageId: "msg" + n, text });
      await until(() => answers(env) >= n);
      await idle();
    };
    await send("common", 1);
    await send("first", 2);
    await send("later", 3);
    const conversationId = (await h.query(snapshotQuery)).conversationId!;
    const read = async () => (await h.executeUpdate(readConversationUpdate, { args: [{ conversationId, userId }] })).messages;
    const action = (a: object, actor = userId) =>
      h.executeUpdate("messageAction", { args: [{ target: { conversationId }, action: a, userId: actor }] });
    const initial = await read();
    const ref = { messageId: initial[2]!.id, revision: 1 };
    expect(await action({ ...ref, op: "edit", text: "no" }, "user:9")).toEqual({ error: "forbidden" });
    expect(await action({ ...ref, op: "reply", text: "what?" })).toEqual({});
    await until(() => answers(env) === 4);
    await idle();
    expect(lastUserText(env.modelCalls.at(-1)!.request.messages)).toContain("first");
    expect(await action({ ...ref, op: "edit", text: "fixed" })).toEqual({});
    expect(await action({ ...ref, op: "edit", text: "stale" })).toEqual({ error: "conflict" });
    expect((await read())[6]?.replyTo?.text).toBe("first");
    expect(await action({ ...ref, op: "history" })).toMatchObject({ history: [{ text: "first" }, { text: "fixed" }] });
    expect(await action({ ...ref, revision: 2, op: "fork", text: "second" })).toEqual({});
    await until(() => answers(env) === 5);
    await idle();
    const fork = await read();
    expect(fork.map((x) => x.text)).toEqual(["common", "response to common", "second", "response to second"]);
    expect(
      env.modelCalls
        .at(-1)!
        .request.messages.map((m) => (m.role === "user" ? m.content : ""))
        .filter(Boolean),
    ).toEqual(["common", "second"]);
    expect(fork[2]?.variant).toEqual({ index: 1, count: 2 });
    expect(await action({ messageId: fork[2]!.id, revision: 1, op: "select", index: 0 })).toEqual({});
    expect((await read())[4]?.text).toBe("later");
    expect(await action({ ...ref, revision: 2, op: "select", index: 1 })).toEqual({});
    expect(await read()).toEqual(fork);
    expect(env.modelCalls).toHaveLength(5);
    await h.terminate();
  } finally {
    await env.teardown();
  }
}, 60000);

it("Atlas and user reactions persist independently without new turns",async()=>{
 const env=await createAgentTestEnv({model:()=>reply("👍 Отличная новость!")});
 try{
  const h=await env.env.client.workflow.start("agentWorkflow",{workflowId:"atlas",taskQueue:env.taskQueue,args:[runInput({kind:"harness",agentId:"harness",task:undefined})]});
  const userId="user:42";
  await h.signal(userMessageSignal,{clientMessageId:"msg",text:"Мы это сделали!"});
  await until(()=>answers(env)===1);
  const conversationId=(await h.query(snapshotQuery)).conversationId!;
  const read=async()=> (await h.executeUpdate(readConversationUpdate,{args:[{conversationId,userId}]})).messages;
  const msgs=await read();
  expect(msgs[0]?.reactions?.items).toEqual([{actor:"agent:harness",name:"Атлас",emoji:"👍"}]);
  const react=(emoji:string|null)=>h.executeUpdate("messageAction",{args:[{target:{conversationId},action:{op:"react",messageId:msgs[0]!.id,revision:1,emoji},userId,userName:"Alex"}]});
  for(const r of ["🔥","🔥","❤️",null])expect(await react(r)).toEqual({});
  const result=await read();
  expect(result).toHaveLength(2);
  expect(result[0]?.reactions).toEqual({version:4,items:msgs[0]?.reactions?.items});
  expect(env.modelCalls).toHaveLength(1);
  expect(env.published.filter(m=>m.type==="message.reactions")).toHaveLength(4);
  await h.terminate();
 }finally{await env.teardown()}
},60000);
