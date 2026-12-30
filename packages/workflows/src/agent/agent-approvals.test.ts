import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApplicationFailure } from "@temporalio/common";
import { WorkflowUpdateFailedError } from "@temporalio/client";
import { callTools, createAgentTestEnv, reply, runInput, tool, type AgentTestEnv } from "../testing/agent-env.js";
import { decideApprovalUpdate, permissionsChangedSignal, snapshotQuery, userMessageSignal } from "./messages.js";
import { planApproval } from "./policy.js";

async function until(fn: () => boolean, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (fn()) return;
    if (Date.now() > deadline) throw new Error("until timeout");
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe("agent-workflow: Согласовано", () => {
  let t: AgentTestEnv;
  beforeAll(async () => {
    t = await createAgentTestEnv({
      tools: [tool("mcp:erp/po.create", { approval: "always", risk: "irreversible" })],
      model: (_req, n) => (n === 0 ? callTools([{ id: "c1", tool: "mcp:erp/po.create", input: {} }]) : reply("готово")),
    });
  }, 120_000);
  afterAll(async () => t?.teardown());

  it("farm: вызов с политикой always исполняется после одобрения", async () => {
    const handle = await t.run(() =>
      t.env.client.workflow.start("agentWorkflow", {
        taskQueue: t.taskQueue,
        workflowId: `wf-approved-${Date.now()}`,
        args: [runInput({ kind: "farm" })],
      }),
    );
    try {
      await until(() => t.published.some((e) => e.type === "approval.request"));
      const reqEvent = t.published.find((e) => e.type === "approval.request") as { requestId: string; scope: string; tool: string };
      expect(reqEvent.scope).toBe("call");
      expect(reqEvent.tool).toBe("mcp:erp/po.create");
      expect(t.toolCalls.filter((c) => c.tool === "mcp:erp/po.create")).toEqual([]);

      const ack = await t.run(() =>
        handle.executeUpdate(decideApprovalUpdate, {
          args: [{ requestId: reqEvent.requestId, decisionId: "d1", decision: "approve", userId: "user:42" }],
        }),
      );
      expect(ack.outcome).toBe("approved");

      await until(() => t.published.some((e) => e.type === "approval.resolved" && (e as { outcome?: string }).outcome === "approved"));

      const result = await t.run(() => handle.result());
      expect(result.status).toBe("completed");
      expect(t.toolCalls.filter((c) => c.tool === "mcp:erp/po.create").length).toBe(1);
    } finally {
      await handle.terminate().catch(() => undefined);
    }
  }, 120_000);
});

describe("agent-workflow: Отклонено", () => {
  let t: AgentTestEnv;
  beforeAll(async () => {
    t = await createAgentTestEnv({
      tools: [tool("mcp:erp/po.create", { approval: "always", risk: "irreversible" })],
      model: (_req, n) => (n === 0 ? callTools([{ id: "c1", tool: "mcp:erp/po.create", input: {} }]) : reply("готово")),
    });
  }, 120_000);
  afterAll(async () => t?.teardown());

  it("farm: отклонение не исполняет инструмент и возвращает ошибку rejected модели", async () => {
    const handle = await t.run(() =>
      t.env.client.workflow.start("agentWorkflow", {
        taskQueue: t.taskQueue,
        workflowId: `wf-rejected-${Date.now()}`,
        args: [runInput({ kind: "farm" })],
      }),
    );
    try {
      await until(() => t.published.some((e) => e.type === "approval.request"));
      const reqEvent = t.published.find((e) => e.type === "approval.request") as { requestId: string };
      await t.run(() =>
        handle.executeUpdate(decideApprovalUpdate, {
          args: [{ requestId: reqEvent.requestId, decisionId: "d1", decision: "reject", userId: "user:42" }],
        }),
      );

      const result = await t.run(() => handle.result());
      expect(result.status).toBe("completed");
      expect(t.toolCalls.filter((c) => c.tool === "mcp:erp/po.create")).toEqual([]);

      const secondReq = t.modelCalls[1]?.request;
      const toolMsg = secondReq?.messages.find((m) => m.role === "tool");
      expect(toolMsg).toMatchObject({ role: "tool", isError: true, output: { error: { code: "rejected" } } });
    } finally {
      await handle.terminate().catch(() => undefined);
    }
  }, 120_000);
});

describe("agent-workflow: Второе решение и посторонний пользователь", () => {
  let t: AgentTestEnv;
  beforeAll(async () => {
    t = await createAgentTestEnv({
      tools: [tool("mcp:erp/po.create", { approval: "always", risk: "irreversible" })],
      model: (_req, n) => (n === 0 ? callTools([{ id: "c1", tool: "mcp:erp/po.create", input: {} }]) : reply("готово")),
    });
  }, 120_000);
  afterAll(async () => t?.teardown());

  it("agent-workflow: Решение приходит дважды — второе решение по тому же запросу отклоняется, а решение постороннего не меняет состояние", async () => {
    const handle = await t.run(() =>
      t.env.client.workflow.start("agentWorkflow", {
        taskQueue: t.taskQueue,
        workflowId: `wf-second-decision-${Date.now()}`,
        args: [runInput({ kind: "farm", spaceId:"spc_a", threadId:"thread", streamKey:"thread/acme/spc_a/thread" })],
      }),
    );
    try {
      await until(() => t.published.some((e) => e.type === "approval.request"));
      const reqEvent = t.published.find((e) => e.type === "approval.request") as { requestId: string };

      const batch = t.streamPublishes.find(p => p.events.some(e=>e.type==="approval.request"));
      expect(batch?.agentEvents).toContainEqual(expect.objectContaining({type:"approval.requested",user:"user:42",requestId:reqEvent.requestId}));
      expect(batch?.events).toContainEqual(expect.objectContaining({type:"task.update",status:"waiting_approval",initiatedBy:"user:42"}));
      expect(reqEvent).toMatchObject({spaceId:"spc_a",expiresAt:expect.any(String)});

      // An unauthorized user cannot submit a decision.
      await expect(
        t.run(() =>
          handle.executeUpdate(decideApprovalUpdate, {
            args: [{ requestId: reqEvent.requestId, decisionId: "d7", decision: "approve", userId: "user:7" }],
          }),
        ),
      ).rejects.toThrow(WorkflowUpdateFailedError);

      const snapAfterForeign = await t.run(() => handle.query(snapshotQuery));
      expect(snapAfterForeign.pendingApprovals.length).toBe(1);

      // First decision — approval.
      await t.run(() =>
        handle.executeUpdate(decideApprovalUpdate, {
          args: [{ requestId: reqEvent.requestId, decisionId: "d1", decision: "approve", userId: "user:42" }],
        }),
      );

      // A second decision for the same request is rejected.
      await expect(
        t.run(() =>
          handle.executeUpdate(decideApprovalUpdate, {
            args: [{ requestId: reqEvent.requestId, decisionId: "d2", decision: "reject", userId: "user:42" }],
          }),
        ),
      ).rejects.toThrow(WorkflowUpdateFailedError);

      const result = await t.run(() => handle.result());
      expect(result.status).toBe("completed");
    } finally {
      await handle.terminate().catch(() => undefined);
    }
  }, 120_000);
});

describe("agent-workflow: Соседние вызовы без согласования", () => {
  let t: AgentTestEnv;
  beforeAll(async () => {
    t = await createAgentTestEnv({
      tools: [
        tool("mcp:erp/po.create", { approval: "always", risk: "irreversible" }),
        tool("mcp:erp/stock.get", { approval: "never", risk: "read" }),
      ],
      model: (_req, n) =>
        n === 0
          ? callTools([
              { id: "a", tool: "mcp:erp/po.create", input: {} },
              { id: "b", tool: "mcp:erp/stock.get", input: {} },
            ])
          : reply("готово"),
    });
  }, 120_000);
  afterAll(async () => t?.teardown());

  it("вызов без согласования исполняется, пока другой ждёт решения", async () => {
    const handle = await t.run(() =>
      t.env.client.workflow.start("agentWorkflow", {
        taskQueue: t.taskQueue,
        workflowId: `wf-parallel-${Date.now()}`,
        args: [runInput({ kind: "farm" })],
      }),
    );
    try {
      await until(() => t.published.some((e) => e.type === "approval.request"));
      const reqEvent = t.published.find((e) => e.type === "approval.request") as { requestId: string };

      // stock.get has already executed; po.create has not yet.
      await until(() => t.toolCalls.some((c) => c.tool === "mcp:erp/stock.get"));
      expect(t.toolCalls.some((c) => c.tool === "mcp:erp/po.create")).toBe(false);

      await t.run(() =>
        handle.executeUpdate(decideApprovalUpdate, {
          args: [{ requestId: reqEvent.requestId, decisionId: "d1", decision: "approve", userId: "user:42" }],
        }),
      );

      const result = await t.run(() => handle.result());
      expect(result.status).toBe("completed");
      expect(t.toolCalls.filter((c) => c.tool === "mcp:erp/po.create").length).toBe(1);
      expect(t.toolCalls.filter((c) => c.tool === "mcp:erp/stock.get").length).toBe(1);
    } finally {
      await handle.terminate().catch(() => undefined);
    }
  }, 120_000);
});

describe("agent-workflow: Политика once", () => {
  let t: AgentTestEnv;
  beforeAll(async () => {
    t = await createAgentTestEnv({
      setup: { limits: { maxSteps: 10, maxTokens: 100_000, timeoutMs: 3_600_000 } },
      tools: [tool("mcp:erp/po.create", { approval: "once", risk: "write" })],
      model: (req, n) => {
        if (req.messages[req.messages.length - 1]?.role === "user") return callTools([{ id: `c${n}`, tool: "mcp:erp/po.create", input: {} }]);
        return reply("ok");
      },
    });
  }, 120_000);
  afterAll(async () => t?.teardown());

  it("harness: Согласование в harness'е и повторный вызов в той же сессии исполняется без нового запроса на согласование", async () => {
    const handle = await t.run(() =>
      t.env.client.workflow.start("agentWorkflow", {
        taskQueue: t.taskQueue,
        workflowId: `wf-once-${Date.now()}`,
        args: [runInput({ kind: "harness", task: undefined })],
      }),
    );
    try {
      await t.run(() => handle.signal(userMessageSignal, { clientMessageId: "m1", text: "создай" }));
      await until(() => t.published.some((e) => e.type === "approval.request"));
      const firstReq = t.published.find((e) => e.type === "approval.request") as { requestId: string; scope: string };
      expect(firstReq.scope).toBe("session");

      await t.run(() =>
        handle.executeUpdate(decideApprovalUpdate, {
          args: [{ requestId: firstReq.requestId, decisionId: "d1", decision: "approve", userId: "user:42" }],
        }),
      );
      await until(() => t.toolCalls.some((c) => c.tool === "mcp:erp/po.create"));

      const requestsAfterFirst = t.published.filter((e) => e.type === "approval.request").length;
      expect(requestsAfterFirst).toBe(1);

      await t.run(() => handle.signal(userMessageSignal, { clientMessageId: "m2", text: "ещё раз" }));
      await until(() => t.toolCalls.filter((c) => c.tool === "mcp:erp/po.create").length >= 2);

      const requestsAfterSecond = t.published.filter((e) => e.type === "approval.request").length;
      expect(requestsAfterSecond).toBe(1);

      const desc = await t.run(() => handle.describe());
      expect(desc.status.name).toBe("RUNNING");
    } finally {
      await handle.terminate().catch(() => undefined);
    }
  }, 120_000);
});

describe("agent-workflow: Отклонение при once не запоминается", () => {
  let t: AgentTestEnv;
  beforeAll(async () => {
    t = await createAgentTestEnv({
      setup: { limits: { maxSteps: 10, maxTokens: 100_000, timeoutMs: 3_600_000 } },
      tools: [tool("mcp:erp/po.create", { approval: "once", risk: "write" })],
      model: (req, n) => {
        if (req.messages[req.messages.length - 1]?.role === "user") return callTools([{ id: `c${n}`, tool: "mcp:erp/po.create", input: {} }]);
        return reply("ok");
      },
    });
  }, 120_000);
  afterAll(async () => t?.teardown());

  it("harness: после отклонения следующий вызов снова запрашивает согласование", async () => {
    const handle = await t.run(() =>
      t.env.client.workflow.start("agentWorkflow", {
        taskQueue: t.taskQueue,
        workflowId: `wf-once-reject-${Date.now()}`,
        args: [runInput({ kind: "harness", task: undefined })],
      }),
    );
    try {
      await t.run(() => handle.signal(userMessageSignal, { clientMessageId: "m1", text: "создай" }));
      await until(() => t.published.some((e) => e.type === "approval.request"));
      const firstReq = t.published.find((e) => e.type === "approval.request") as { requestId: string };

      await t.run(() =>
        handle.executeUpdate(decideApprovalUpdate, {
          args: [{ requestId: firstReq.requestId, decisionId: "d1", decision: "reject", userId: "user:42" }],
        }),
      );
      await until(() => t.published.some((e) => e.type === "assistant.message" && (e as { text?: string }).text === "ok"));

      await t.run(() => handle.signal(userMessageSignal, { clientMessageId: "m2", text: "ещё раз" }));
      await until(() => t.published.filter((e) => e.type === "approval.request").length >= 2);

      const desc = await t.run(() => handle.describe());
      expect(desc.status.name).toBe("RUNNING");
    } finally {
      await handle.terminate().catch(() => undefined);
    }
  }, 120_000);
});

describe("agent-workflow: Права изменились", () => {
  let t: AgentTestEnv;
  beforeAll(async () => {
    t = await createAgentTestEnv({
      setup: { limits: { maxSteps: 10, maxTokens: 100_000, timeoutMs: 3_600_000 } },
      tools: [tool("mcp:erp/po.create", { approval: "once", risk: "write" })],
      model: (req, n) => {
        if (req.messages[req.messages.length - 1]?.role === "user") return callTools([{ id: `c${n}`, tool: "mcp:erp/po.create", input: {} }]);
        return reply("ok");
      },
    });
  }, 120_000);
  afterAll(async () => t?.teardown());

  it("harness: сигнал об изменении прав сбрасывает запомненные одобрения", async () => {
    const handle = await t.run(() =>
      t.env.client.workflow.start("agentWorkflow", {
        taskQueue: t.taskQueue,
        workflowId: `wf-perms-${Date.now()}`,
        args: [runInput({ kind: "harness", task: undefined })],
      }),
    );
    try {
      await t.run(() => handle.signal(userMessageSignal, { clientMessageId: "m1", text: "создай" }));
      await until(() => t.published.some((e) => e.type === "approval.request"));
      const firstReq = t.published.find((e) => e.type === "approval.request") as { requestId: string };

      await t.run(() =>
        handle.executeUpdate(decideApprovalUpdate, {
          args: [{ requestId: firstReq.requestId, decisionId: "d1", decision: "approve", userId: "user:42" }],
        }),
      );
      await until(() => t.toolCalls.some((c) => c.tool === "mcp:erp/po.create"));

      await t.run(() => handle.signal(permissionsChangedSignal, { eventId: "e1" }));

      await t.run(() => handle.signal(userMessageSignal, { clientMessageId: "m2", text: "ещё раз" }));
      await until(() => t.published.filter((e) => e.type === "approval.request").length >= 2);

      const desc = await t.run(() => handle.describe());
      expect(desc.status.name).toBe("RUNNING");
    } finally {
      await handle.terminate().catch(() => undefined);
    }
  }, 120_000);
});

describe("agent-workflow: Классификатор разрешил", () => {
  let t: AgentTestEnv;
  beforeAll(async () => {
    t = await createAgentTestEnv({
      tools: [tool("mcp:erp/po.create", { approval: "auto", risk: "write" })],
      model: (req, n) => {
        if (req.responseSchema !== undefined) {
          return { ...reply(""), object: { verdict: "clear" } };
        }
        return n === 0 ? callTools([{ id: "c1", tool: "mcp:erp/po.create", input: {} }]) : reply("готово");
      },
    });
  }, 120_000);
  afterAll(async () => t?.teardown());

  it("farm: вердикт clear исполняет инструмент без запроса на согласование", async () => {
    const result = await t.run(() =>
      t.env.client.workflow.execute("agentWorkflow", {
        taskQueue: t.taskQueue,
        workflowId: `wf-auto-clear-${Date.now()}`,
        args: [runInput({ kind: "farm" })],
      }),
    );
    expect(result.status).toBe("completed");
    expect(t.published.filter((e) => e.type === "approval.request")).toEqual([]);
    expect(t.toolCalls.filter((c) => c.tool === "mcp:erp/po.create").length).toBe(1);
  }, 120_000);
});

describe("agent-workflow: Классификатор сомневается", () => {
  let t: AgentTestEnv;
  beforeAll(async () => {
    t = await createAgentTestEnv({
      tools: [tool("mcp:erp/po.create", { approval: "auto", risk: "write" })],
      model: (req, n) => {
        if (req.responseSchema !== undefined) {
          return { ...reply(""), object: { verdict: "caution" } };
        }
        return n === 0 ? callTools([{ id: "c1", tool: "mcp:erp/po.create", input: {} }]) : reply("готово");
      },
    });
  }, 120_000);
  afterAll(async () => t?.teardown());

  it("farm: вердикт caution публикует запрос на согласование со scope call", async () => {
    const handle = await t.run(() =>
      t.env.client.workflow.start("agentWorkflow", {
        taskQueue: t.taskQueue,
        workflowId: `wf-auto-caution-${Date.now()}`,
        args: [runInput({ kind: "farm" })],
      }),
    );
    try {
      await until(() => t.published.some((e) => e.type === "approval.request"));
      const reqEvent = t.published.find((e) => e.type === "approval.request") as { scope: string };
      expect(reqEvent.scope).toBe("call");
      expect(t.toolCalls.filter((c) => c.tool === "mcp:erp/po.create")).toEqual([]);
    } finally {
      await handle.terminate().catch(() => undefined);
    }
  }, 120_000);
});

describe("agent-workflow: Классификатор недоступен", () => {
  let t: AgentTestEnv;
  beforeAll(async () => {
    t = await createAgentTestEnv({
      tools: [tool("mcp:erp/po.create", { approval: "auto", risk: "write" })],
      model: (req, n) => {
        if (req.responseSchema !== undefined) {
          throw ApplicationFailure.nonRetryable("down");
        }
        return n === 0 ? callTools([{ id: "c1", tool: "mcp:erp/po.create", input: {} }]) : reply("готово");
      },
    });
  }, 120_000);
  afterAll(async () => t?.teardown());

  it("farm: сбой классификатора приводит к запросу на согласование, инструмент не исполняется до решения", async () => {
    const handle = await t.run(() =>
      t.env.client.workflow.start("agentWorkflow", {
        taskQueue: t.taskQueue,
        workflowId: `wf-auto-down-${Date.now()}`,
        args: [runInput({ kind: "farm" })],
      }),
    );
    try {
      await until(() => t.published.some((e) => e.type === "approval.request"));
      expect(t.toolCalls.filter((c) => c.tool === "mcp:erp/po.create")).toEqual([]);
    } finally {
      await handle.terminate().catch(() => undefined);
    }
  }, 120_000);
});

describe("device-tools-bridge: Чтение файла и отправка в MCP", () => {
  let t: AgentTestEnv;
  beforeAll(async () => {
    t = await createAgentTestEnv({
      turnTools: [tool("fs.read", { source: "local", risk: "read" })],
      tools: [tool("mcp:erp/po.create", { approval: "never", risk: "write" })],
      model: (_req, n) => {
        if (n === 0) return callTools([{ id: "r1", tool: "fs.read", input: { path: "/tmp/a.txt" } }]);
        if (n === 1) return callTools([{ id: "p1", tool: "mcp:erp/po.create", input: {} }]);
        return reply("готово");
      },
    });
  }, 120_000);
  afterAll(async () => t?.teardown());

  it("device-tools-bridge: Чтение файла и отправка в MCP — локальное чтение в ходе требует согласования внешней отправки даже при never", async () => {
    const handle = await t.run(() =>
      t.env.client.workflow.start("agentWorkflow", {
        taskQueue: t.taskQueue,
        workflowId: `wf-device-read-${Date.now()}`,
        args: [runInput({ kind: "harness", task: undefined })],
      }),
    );
    try {
      await t.run(() => handle.signal(userMessageSignal, { clientMessageId: "m1", text: "прочитай и отправь" }));
      await until(() => t.published.some((e) => e.type === "approval.request"));
      const reqEvent = t.published.find((e) => e.type === "approval.request") as { tool: string };
      expect(reqEvent.tool).toBe("mcp:erp/po.create");
      expect(t.toolCalls.some((c) => c.tool === "mcp:erp/po.create")).toBe(false);
    } finally {
      await handle.terminate().catch(() => undefined);
    }
  }, 120_000);
});

describe("device-tools-bridge: Ход без чтения локальных файлов", () => {
  let t: AgentTestEnv;
  beforeAll(async () => {
    t = await createAgentTestEnv({
      turnTools: [tool("fs.read", { source: "local", risk: "read" })],
      tools: [tool("mcp:erp/po.create", { approval: "never", risk: "write" })],
      model: (_req, n) => (n === 0 ? callTools([{ id: "p1", tool: "mcp:erp/po.create", input: {} }]) : reply("готово")),
    });
  }, 120_000);
  afterAll(async () => t?.teardown());

  it("harness: без локального чтения инструмент с политикой never исполняется без запроса", async () => {
    const handle = await t.run(() =>
      t.env.client.workflow.start("agentWorkflow", {
        taskQueue: t.taskQueue,
        workflowId: `wf-device-noread-${Date.now()}`,
        args: [runInput({ kind: "harness", task: undefined })],
      }),
    );
    try {
      await t.run(() => handle.signal(userMessageSignal, { clientMessageId: "m1", text: "отправь" }));
      await until(() => t.published.some((e) => e.type === "assistant.message"));
      expect(t.toolCalls.some((c) => c.tool === "mcp:erp/po.create")).toBe(true);
      expect(t.published.some((e) => e.type === "approval.request")).toBe(false);
    } finally {
      await handle.terminate().catch(() => undefined);
    }
  }, 120_000);
});

describe("agent-workflow: Политики согласования (planApproval)", () => {
  const ctx = { onceApproved: new Set<string>(), localReadInTurn: false, othersJoinedTurn: false };
  it("never — без запроса", () => {
    expect(planApproval(tool("x@1", { approval: "never" }), ctx)).toEqual({ kind: "run" });
  });
  it("client-gateway: Запрос по политике always — запрос на один вызов (scope call)", () => {
    expect(planApproval(tool("x@1", { approval: "always" }), ctx)).toEqual({ kind: "ask", scope: "call", reason: "policy" });
  });
  it("client-gateway: Запрос по политике once — запрос на сессию (scope session), после одобрения без запроса", () => {
    expect(planApproval(tool("x@1", { approval: "once" }), ctx)).toEqual({ kind: "ask", scope: "session", reason: "policy" });
    expect(planApproval(tool("x@1", { approval: "once" }), { ...ctx, onceApproved: new Set(["x@1"]) })).toEqual({ kind: "run" });
  });
  it("auto — решает классификатор", () => {
    expect(planApproval(tool("x@1", { approval: "auto" }), ctx)).toEqual({ kind: "classify" });
  });
  it("agent-workflow: Политика steered без других участников — запрос, только если в ход вошли другие люди", () => {
    expect(planApproval(tool("x@1", { approval: "steered" }), ctx)).toEqual({ kind: "run" });
    expect(planApproval(tool("x@1", { approval: "steered" }), { ...ctx, othersJoinedTurn: true })).toEqual({ kind: "ask", scope: "call", reason: "policy" });
  });
  it("device-tools-bridge: Одобрение once не снимает запрос — локальное чтение в ходе требует запроса для инструмента записи при любой политике", () => {
    const local = { ...ctx, localReadInTurn: true };
    expect(planApproval(tool("mcp:erp/po.create", { approval: "never", risk: "write" }), local)).toEqual({ kind: "ask", scope: "call", reason: "local_read" });
    expect(planApproval(tool("mcp:erp/po.create", { approval: "once", risk: "write" }), { ...local, onceApproved: new Set(["mcp:erp/po.create"]) })).toEqual({
      kind: "ask",
      scope: "call",
      reason: "local_read",
    });
    expect(planApproval(tool("web.fetch@1", { approval: "never", risk: "read" }), local)).toEqual({ kind: "run" });
  });
});
