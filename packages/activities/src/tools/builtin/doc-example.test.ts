import { MockActivityEnvironment } from "@temporalio/testing";
import { routeTool } from "@megabrain/contracts";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { MemoryBlobStore } from "../../blob/store.js";
import { createToolActivities } from "../execute.js";
import { ToolError, type ToolHandler } from "../types.js";

// Задача 6.7: инструмент из docs/tools.md подключается без правки workflow — только обработчик и регистрация.
function textStatsTool(): ToolHandler {
  const Input = z.object({ text: z.string().max(10_000) });
  return {
    name: "doc.parse", // занимаем существующую строку таблицы очередей, чтобы не менять контракты в тесте
    async execute(_key, raw, ctx) {
      const input = Input.safeParse(raw);
      if (!input.success) throw new ToolError("invalid_input", "expected { text }");
      ctx.heartbeat();
      return { chars: input.data.text.length, words: input.data.text.split(/\s+/).filter(Boolean).length };
    },
  };
}

describe("tool-execution: инструмент по документу docs/tools.md", () => {
  it("обработчик из документа исполняется activity executeTool", async () => {
    const acts = createToolActivities({
      handlers: [textStatsTool()],
      permissions: { get: async () => ({ allows: () => true }) },
      blobs: new MemoryBlobStore(),
    });
    const out = await new MockActivityEnvironment().run(acts.executeTool, {
      runId: "r", workflowId: "w", toolCallId: "c", tool: "doc.parse@1", input: { text: "a b c" },
      tenant: "acme", userId: "u", agentId: "a",
    });
    expect(out).toEqual({ ok: true, output: { chars: 5, words: 3 } });
    expect(routeTool("doc.parse@1")?.queue).toBe("docs");
  });
});
