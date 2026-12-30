import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WorkflowUpdateFailedError } from "@temporalio/client";
import { callTools, createAgentTestEnv, lastUserText, reply, runInput, tool, type AgentTestEnv } from "../testing/agent-env.js";
import { decideApprovalUpdate, readConversationUpdate, snapshotQuery, switchConversationUpdate, userMessageSignal } from "./messages.js";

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
        lastUserText(req.messages) === "закажи" && !req.messages.some(m=>m.role==="tool")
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

  it("harness: Параллельная работа во время согласования, изоляция текста и возврат", async () => {
    const handle = await t.run(() =>
      t.env.client.workflow.start("agentWorkflow", { taskQueue: t.taskQueue, workflowId: `wf-conv-busy-${Date.now()}`, args: [runInput({ kind: "harness", task: undefined })] }),
    );
    try {
      await t.run(() => handle.signal(userMessageSignal, { clientMessageId: "b1", text: "закажи" }));
      await until(() => t.published.some((e) => e.type === "approval.request" && e.requestId.startsWith(handle.workflowId)));
      const before = (await t.run(() => handle.query(snapshotQuery))).conversationId;
      const next = await t.run(() => handle.executeUpdate(switchConversationUpdate, {args:[{userId:"user:42"}]}));
      expect(next.conversationId).not.toBe(before);
      await t.run(() => handle.signal(userMessageSignal, { clientMessageId:"b2",text:"параллельно" }));
      await until(() => t.published.some(e => e.type==="assistant.message" && e.text==="видно 1: параллельно"));
      const pending = (await t.run(() => handle.query(snapshotQuery))).pendingApprovals[0]!;
      await t.run(() => handle.executeUpdate(decideApprovalUpdate, {args:[{
        requestId:pending.requestId,decisionId:"d1",decision:"reject",userId:"user:42",
      }]}));
      await until(() => t.notifications.some(n=>n.notificationId.startsWith(before+"#")));
      const snap = await t.run(()=>handle.query(snapshotQuery));
      expect(snap.conversationId).toBe(next.conversationId);
      expect(JSON.stringify(snap.messages)).not.toContain("закажи");
      const result = await t.run(()=>handle.executeUpdate(readConversationUpdate,{args:[{userId:"user:42",conversationId:before!}]}));
      expect(result.messages[0]?.text).toBe("закажи");
      expect(JSON.stringify(result.messages)).not.toContain("параллельно");
      expect(t.published.some(e=>e.type==="assistant.message" && e.originConversationId===next.conversationId)).toBe(true);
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

it("answers in B while page creation in A is blocked, then archives the result under A", async () => {
  let release!: () => void;
  const barrier = new Promise<void>(resolve => {release = resolve;});
  const env = await createAgentTestEnv({
    tools: [tool("page.create@1")],
    model: req => {
      const subject = lastUserText(req.messages);
      if (subject === "A" && !req.messages.some(m => m.role === "tool")) {
        return callTools([{id:"long",tool:"page.create@1",input:{brief:"Report"}}]);
      }
      return reply("answer " + subject);
    },
    executeTool: async () => {
      await barrier;
      return {ok:true,output:{status:"passed",artifact:{path:"artifacts/page-builder/A/report.html",title:"Report",sha256:"b".repeat(64),electron:"45.7.0"}}};
    },
  });
  try {
    const h = await env.env.client.workflow.start("agentWorkflow",{
      workflowId:"harness/acme/user:42",taskQueue:env.taskQueue,
      args:[runInput({kind:"harness",agentId:"harness",task:undefined})],
    });
    try {
      const select = (conversationId?: string) => h.executeUpdate(switchConversationUpdate,{args:[{userId:"user:42",conversationId}]});
      await h.signal(userMessageSignal,{clientMessageId:"m1",text:"A"});
      await until(()=>env.toolCalls.length===1);
      const first = (await h.query(snapshotQuery)).conversationId!;
      const other = (await select()).conversationId;
      await h.signal(userMessageSignal,{clientMessageId:"m2",text:"B"});
      await until(()=>env.published.some(e=>e.type==="assistant.message" && e.text==="answer B"));
      expect(env.notifications).toHaveLength(0);
      expect(env.modelCalls.at(-1)?.request.messages.map(m=>m.role)).toEqual(["user"]);
      expect(env.modelCalls.at(-1)?.stream?.meta?.originConversationId).toBe(other);
      release();
      await until(()=>env.notifications.length===1);
      await untilIdle();
      async function untilIdle() {
        for(let i=0;i<100;i++){
          if ((await h.query(snapshotQuery)).status==="idle") return;
          await new Promise(resolve=>setTimeout(resolve,50));
        }
        throw Error("not idle");
      }
      expect((await h.query(snapshotQuery)).conversationId).toBe(other);
      expect(env.published.find(e=>e.type==="tool.finished" && e.tool==="page.create@1")).toMatchObject({originConversationId:first});
      expect(env.usageReports[0]?.stepId).not.toBe(env.usageReports[1]?.stepId);
      const restored = await select(first);
      expect(restored.messages.at(-1)?.text).toContain("answer A");
      expect(restored.messages.at(-1)?.text).toContain("artifacts/page-builder/A/report.html");
      expect(JSON.stringify(restored.messages)).not.toContain("answer B");
    } finally { await h.terminate(); }
  } finally { release(); await env.teardown(); }
},120_000);
