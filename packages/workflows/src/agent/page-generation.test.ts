import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callTools, createAgentTestEnv, reply, runInput, tool, type AgentTestEnv } from "../testing/agent-env.js";
import { QUEUE_ACTIVITY_OPTIONS, TOOL_ACTIVITY_OVERRIDES } from "./dispatch.js";

describe("page-generation: проверка результата page-builder (delegated.silent) и извлечение tool.finished.artifact.page", () => {
  it("dispatch: очередь sandbox и 15-минутное переопределение таймаута для page.create", () => {
    expect(QUEUE_ACTIVITY_OPTIONS.sandbox).toMatchObject({
      startToCloseTimeout: "3 minutes",
      heartbeatTimeout: "30 seconds",
    });
    expect(TOOL_ACTIVITY_OVERRIDES["page.create"]).toMatchObject({
      startToCloseTimeout: "15 minutes",
      heartbeatTimeout: "30 seconds",
    });
  });

  describe("page-generation: тихий дочерний цикл page-builder в AgentWorkflow", () => {
    let t: AgentTestEnv;
    const calledSequence: string[] = [];

    beforeAll(async () => {
      t = await createAgentTestEnv({
        setup: { agent: { id: "page-builder", version: 1 } },
        tools: [
          tool("skill.load", { source: "system" }),
          tool("page.load_data@1"),
          tool("page.write_files@1"),
          tool("page.build@1"),
          tool("page.behave@1"),
          tool("page.check@1"),
          tool("page.review@1"),
          tool("page.snapshot@1"),
        ],
        model: (_req, n) => {
          switch (n) {
            case 0:
              return callTools([{ id: "c1", tool: "skill.load", input: { name: "page-analytics" } }]);
            case 1:
              return callTools([{ id: "c2", tool: "page.load_data@1", input: { sources: [{ path: "inbox/sales.csv" }] } }]);
            case 2:
              return callTools([
                {
                  id: "c3",
                  tool: "page.write_files@1",
                  input: { plan: { kind: "dashboard", title: "Продажи", tldr: "Рост 18%", sections: [{ id: "kpi", title: "KPI" }] } },
                },
              ]);
            case 3:
              return callTools([
                { id: "c4", tool: "page.write_files@1", input: { files: { "src/App.tsx": "export default () => <main>ok</main>;" } } },
              ]);
            case 4:
              return callTools([{ id: "c5", tool: "page.build@1", input: {} }]);
            case 5:
              return callTools([
                { id: "c6", tool: "page.behave@1", input: { kind: "dashboard", scenarios: [{ name: "s1", steps: [{ action: "click", selector: "#region" }, { action: "assert", selector: "#total", expect: { textContains: "25" } }] }] } },
              ]);
            case 6:
              return callTools([{ id: "c7", tool: "page.check@1", input: { kind: "dashboard" } }]);
            case 7:
              return reply("Всё готово!");
            case 8:
              return callTools([
                {
                  id: "c8",
                  tool: "page.review@1",
                  input: { buildHash: "h1", kind: "dashboard", screenshots: [{ viewport: "desktop", blobRef: "blob://s/d.png" }] },
                },
              ]);
            case 9:
              return callTools([
                { id: "c9", tool: "page.snapshot@1", input: { slug: "sales", title: "Продажи", kind: "dashboard" } },
              ]);
            default:
              return reply("Дашборд продаж создан и прошёл все 6 фаз проверки.");
          }
        },
        executeTool: ({ tool: toolKey }) => {
          calledSequence.push(toolKey);
          if (toolKey === "page.build@1") return { ok: true, output: { ok: true, hash: "h1", iterations: 1 } };
          if (toolKey === "page.check@1") return { ok: true, output: { hash: "h1", pass: true, errors: 0, warnings: 0 } };
          if (toolKey === "page.behave@1") return { ok: true, output: { hash: "h1", pass: true } };
          if (toolKey === "page.review@1") return { ok: true, output: { buildHash: "h1", overall: 4.6, minScore: 4, pass: true } };
          if (toolKey === "page.snapshot@1") {
            return { ok: true, output: { status: "passed", artifact: { path: "artifacts/page-builder/r1/sales.html" } } };
          }
          return { ok: true, output: { ok: true } };
        },
      });
    }, 120_000);

    afterAll(async () => t?.teardown());

    it("возвращается к проверке после преждевременного ответа через очереди system/sandbox/llm, фиксирует parentRunId в mb.agent.events и не дублирует сырые события в родительский поток", async () => {
      const result = await t.run(() =>
        t.env.client.workflow.execute("agentWorkflow", {
          taskQueue: t.taskQueue,
          workflowId: `wf-page-builder-${Date.now()}`,
          args: [
            runInput({
              kind: "farm",
              agentId: "page-builder",
              agentVersion: 1,
              streamKey: "harness/acme/user:42",
              delegated: { parentRunId: "harness/acme/user:42", silent: true },
              task: "Собери аналитический дашборд продаж",
            }),
          ],
        }),
      );

      expect(result.status).toBe("completed");
      expect(t.modelCalls).toHaveLength(10);
      expect(JSON.stringify(t.modelCalls[8])).toContain("Страница ещё не сохранена");
      expect(calledSequence).toEqual([
        "skill.load",
        "page.load_data@1",
        "page.write_files@1",
        "page.write_files@1",
        "page.build@1",
        "page.behave@1",
        "page.check@1",
        "page.review@1",
        "page.snapshot@1",
      ]);

      // Silent delegated run emits ZERO assistant.delta / tool.started / tool.finished / task.update into parent stream!
      expect(t.published).toEqual([]);
      // Every callModel request had stream disabled so no assistant.delta was sent.
      expect(t.modelCalls.every((m) => m.stream === undefined)).toBe(true);
      // Audit trail `mb.agent.events` still records run.started with parentRunId + run.completed!
      const started = t.agentEvents.find((e) => e.type === "run.started");
      expect(started).toMatchObject({ type: "run.started", parentRunId: "harness/acme/user:42" });
      expect(t.agentEvents.some((e) => e.type === "run.completed" && e.status === "completed")).toBe(true);
    }, 120_000);
  });

  it("stops guessing missing paths even when each read uses a new name", async () => {
    const t = await createAgentTestEnv({
      tools: [tool("page.write_files@1")],
      model: (_, n) => callTools([{ id: "path-" + n, tool: "page.write_files@1", input: {read:{path:"src/missing" + n + ".tsx"}} }]),
      executeTool: () => ({ ok: false, error:{code:"invalid_input",message:"missing"} }),
    });
    try {
      const result = await t.run(() => t.env.client.workflow.execute("agentWorkflow", {
        taskQueue:t.taskQueue,workflowId:"missing-"+Date.now(),
        args:[runInput({kind:"farm",agentId:"page-builder",task:"Build",delegated:{parentRunId:"parent",silent:true}})],
      }));
      expect(result.status).toBe("limit_exceeded");
      expect(t.toolCalls).toHaveLength(5);
    } finally { await t.teardown(); }
  }, 120_000);

  it("не запускает черновик повторно без явного запроса", async () => {
    const t = await createAgentTestEnv({
      tools: [tool("page.create@1")],
      model: (_req, n) => n < 3
        ? callTools([{ id: `pc-${n}`, tool: "page.create@1", input: { brief: "Отчёт" } }])
        : reply("Черновик сохранён"),
      executeTool: ({ toolCallId }) => ({
        ok: true,
        output: { status: "failed", summary: "Проверь подсказки", resumeRunId: `draft-${toolCallId}` },
      }),
    });
    try {
      await t.run(() => t.env.client.workflow.execute("agentWorkflow", {
        taskQueue: t.taskQueue,
        workflowId: `wf-resume-page-${Date.now()}`,
        args: [runInput({ kind: "farm", task: "Подготовь отчёт" })],
      }));
      expect(t.toolCalls.map((c) => c.input)).toEqual([
        { brief: "Отчёт" },
      ]);
      expect(JSON.stringify(t.modelCalls.at(-1)?.request.messages)).toContain("draft-pc-0");
    } finally {
      await t.teardown();
    }
  }, 120_000);

  describe("page-generation: карточка artifact.page в tool.finished и проброс spaceId/threadId/streamKey в page.create@1", () => {
    let t: AgentTestEnv;
    const sha256 = createHash("sha256").update("<html>ok</html>").digest("hex");

    beforeAll(async () => {
      t = await createAgentTestEnv({
        tools: [tool("page.create@1"), tool("space.save_artifact@1")],
        model: (_req, n) => {
          if (n === 0) return callTools([{ id: "bypass", tool: "space.save_artifact@1", input: { name: "draft.html", title: "Черновик", content: "<html>" } }]);
          if (n === 1) return callTools([{ id: "pc-1", tool: "page.create@1", input: { brief: "Отчёт", kind: "report", title: "Итоги Q2" } }]);
          return reply("Отчёт готов.");
        },
        executeTool: () => ({
          ok: true,
          output: {
            status: "passed",
            artifact: {
              path: "artifacts/page-builder/run-1/q2-report.html",
              title: "Итоги Q2",
              mediaType: "text/html",
              sha256,
              electron: "45.7.0",
              revisionOf: "artifacts/page-builder/previous/q2.html",
            },
            report: { path: "artifacts/page-builder/run-1/q2-report.report.json" },
            iterations: 2,
            summary: "Создан отчёт Итоги Q2.",
            childRunId: "run/acme/page-1234",
            kind: "report",
          },
        }),
      });
    }, 120_000);

    afterAll(async () => t?.teardown());

    it("передаёт spaceId/threadId/streamKey в executeTool и заполняет tool.finished.artifact.page и tool.called.artifactPath", async () => {
      const result = await t.run(() =>
        t.env.client.workflow.execute("agentWorkflow", {
          taskQueue: t.taskQueue,
          workflowId: `wf-parent-page-${Date.now()}`,
          args: [
            runInput({
              kind: "farm",
              spaceId: "spc_team",
              threadId: "thr_99",
              streamKey: "space/acme/spc_team/thr_99",
              task: "Подготовь отчёт",
            }),
          ],
        }),
      );

      expect(result.status).toBe("completed");
      expect(t.toolCalls[0]).toMatchObject({
        tool: "page.create@1",
        spaceId: "spc_team",
        threadId: "thr_99",
        streamKey: "space/acme/spc_team/thr_99",
      });

      const finished = t.published.find((e) => e.type === "tool.finished" && e.tool === "page.create@1");
      expect(finished).toMatchObject({
        type: "tool.finished",
        outcome: "ok",
        artifact: {
          path: "artifacts/page-builder/run-1/q2-report.html",
          title: "Итоги Q2",
          mediaType: "text/html",
          page: {
            sha256,
            status: "passed",
            electron: "45.7.0",
            revisionOf: "artifacts/page-builder/previous/q2.html",
            reportPath: "artifacts/page-builder/run-1/q2-report.report.json",
            kind: "report",
          },
        },
      });

      const called = t.agentEvents.find((e) => e.type === "tool.called" && e.tool === "page.create@1");
      expect(called).toMatchObject({
        type: "tool.called",
        artifactPath: "artifacts/page-builder/run-1/q2-report.html",
      });
    }, 120_000);
  });
});
