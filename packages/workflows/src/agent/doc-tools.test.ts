import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DOCX_MEDIA_TYPE } from "@megabrain/contracts";
import { callTools, createAgentTestEnv, reply, runInput, tool, type AgentTestEnv } from "../testing/agent-env.js";
import { summarizeToolCall } from "./agent-workflow.js";

describe("docx-editor: tool.finished.artifact.doc и summarizeToolCall в agentWorkflow", () => {
  it("summarizeToolCall формирует человекочитаемые статусы для doc.create, doc.read и doc.edit", () => {
    expect(summarizeToolCall("doc.create@1", { slug: "q4", blueprint: { meta: { title: "Отчёт Q4" } } })).toBe(
      "Создаёт документ «Отчёт Q4»",
    );
    expect(summarizeToolCall("doc.create@1", { slug: "q4-memo" })).toBe("Создаёт документ «q4-memo»");
    expect(summarizeToolCall("doc.read@1", { path: "docs/contract.docx" })).toBe("Читает структуру документа contract.docx");
    expect(summarizeToolCall("doc.edit@1", { path: "docs/contract.docx", ops: [] })).toBe("Редактирует документ contract.docx");
  });

  describe("публикация artifact.doc для doc.create@1 и doc.edit@1", () => {
    let t: AgentTestEnv;

    beforeAll(async () => {
      t = await createAgentTestEnv({
        tools: [tool("doc.create@1"), tool("doc.read@1"), tool("doc.edit@1")],
        model: (_req, n) => {
          if (n === 0) {
            return callTools([
              {
                id: "dc-1",
                tool: "doc.create@1",
                input: { slug: "memo", blueprint: { version: 1, meta: { title: "Записка Q4" }, blocks: [] } },
              },
            ]);
          }
          if (n === 1) {
            return callTools([{ id: "dr-1", tool: "doc.read@1", input: { path: "artifacts/agent/r1/memo.docx" } }]);
          }
          if (n === 2) {
            return callTools([{ id: "de-1", tool: "doc.edit@1", input: { path: "artifacts/agent/r1/memo.docx", ops: [] } }]);
          }
          return reply("Документ создан и обновлён.");
        },
        executeTool: ({ tool: toolKey }) => {
          if (toolKey === "doc.create@1") {
            return {
              ok: true,
              output: {
                path: "artifacts/agent/r1/memo.docx",
                title: "Записка Q4",
                sha256: "a".repeat(64),
                pageCount: 2,
                wordCount: 310,
                sectionsCount: 3,
                fidelity: "lossless",
                visualStatus: "passed",
                artifact: {
                  path: "artifacts/agent/r1/memo.docx",
                  title: "Записка Q4",
                  mediaType: DOCX_MEDIA_TYPE,
                  doc: {
                    pageCount: 2,
                    wordCount: 310,
                    sectionsCount: 3,
                    fidelity: "lossless",
                    visualStatus: "passed",
                  },
                },
              },
            };
          }
          if (toolKey === "doc.read@1") {
            return { ok: true, output: { path: "artifacts/agent/r1/memo.docx", sha256: "a".repeat(64), untrusted: true } };
          }
          return {
            ok: true,
            output: {
              path: "artifacts/agent/r1/memo.docx",
              title: "Записка Q4 (ред. 2)",
              sha256: "b".repeat(64),
              versionId: "v2",
              appliedOps: 1,
              pageCount: 3,
              wordCount: 420,
              sectionsCount: 4,
              fidelity: "lossless",
              visualStatus: "warnings",
              visualIssues: ["Страница 3: широкий заголовок таблицы"],
              artifact: {
                path: "artifacts/agent/r1/memo.docx",
                title: "Записка Q4 (ред. 2)",
                mediaType: DOCX_MEDIA_TYPE,
                doc: {
                  pageCount: 3,
                  wordCount: 420,
                  sectionsCount: 4,
                  fidelity: "lossless",
                  visualStatus: "warnings",
                  visualIssues: ["Страница 3: широкий заголовок таблицы"],
                },
              },
            },
          };
        },
      });
    }, 120_000);

    afterAll(async () => t?.teardown());

    it("публикует tool.finished.artifact.doc и tool.called.artifactPath для doc.create@1 и doc.edit@1", async () => {
      const result = await t.run(() =>
        t.env.client.workflow.execute("agentWorkflow", {
          taskQueue: t.taskQueue,
          workflowId: `wf-doc-tools-${Date.now()}`,
          args: [runInput({ kind: "farm", task: "Подготовь записку Q4" })],
        }),
      );
      expect(result.status).toBe("completed");

      const startedCreate = t.published.find((e) => e.type === "tool.started" && e.tool === "doc.create@1");
      expect(startedCreate).toMatchObject({ summary: "Создаёт документ «Записка Q4»" });

      const finishedCreate = t.published.find((e) => e.type === "tool.finished" && e.tool === "doc.create@1");
      expect(finishedCreate).toMatchObject({
        type: "tool.finished",
        outcome: "ok",
        artifact: {
          path: "artifacts/agent/r1/memo.docx",
          title: "Записка Q4",
          mediaType: DOCX_MEDIA_TYPE,
          doc: {
            pageCount: 2,
            wordCount: 310,
            sectionsCount: 3,
            fidelity: "lossless",
            visualStatus: "passed",
          },
        },
      });

      const finishedRead = t.published.find((e) => e.type === "tool.finished" && e.tool === "doc.read@1");
      expect(finishedRead && "artifact" in finishedRead ? finishedRead.artifact : undefined).toBeUndefined();

      const finishedEdit = t.published.find((e) => e.type === "tool.finished" && e.tool === "doc.edit@1");
      expect(finishedEdit).toMatchObject({
        type: "tool.finished",
        outcome: "ok",
        artifact: {
          path: "artifacts/agent/r1/memo.docx",
          title: "Записка Q4 (ред. 2)",
          mediaType: DOCX_MEDIA_TYPE,
          doc: {
            pageCount: 3,
            wordCount: 420,
            sectionsCount: 4,
            fidelity: "lossless",
            visualStatus: "warnings",
            visualIssues: ["Страница 3: широкий заголовок таблицы"],
          },
        },
      });

      const calledPaths = t.agentEvents
        .filter((e) => e.type === "tool.called" && (e.tool === "doc.create@1" || e.tool === "doc.edit@1"))
        .map((e) => (e as { artifactPath?: string }).artifactPath);
      expect(calledPaths).toEqual(["artifacts/agent/r1/memo.docx", "artifacts/agent/r1/memo.docx"]);
    }, 120_000);
  });
});
