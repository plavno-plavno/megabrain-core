import { describe, expect, it } from "vitest";
import { FakeLanguageModel } from "../testing/fake-model.js";
import {
  createThreadSummaryActivities,
  parseThreadDistillationResponse,
  THREAD_SUMMARY_SYSTEM_PROMPT,
  type ThreadSummaryMessageInput,
} from "./thread-summary.js";

const SAMPLE_MESSAGES: ThreadSummaryMessageInput[] = [
  { id: "m-1", seq: 1, role: "user", authorName: "Елена", text: "Обсуждаем скидку для ООО Ромашка", ts: "2026-12-14T10:00:00Z" },
  { id: "m-2", seq: 2, role: "user", authorName: "CFO", text: "Согласую скидку 7% только при 100% предоплате до пятницы.", ts: "2026-12-14T10:05:00Z" },
  { id: "m-3", seq: 3, role: "assistant", authorName: "Аналитик", text: "Маржа при 7% составит 18.4%.", ts: "2026-12-14T10:06:00Z" },
];

describe("thread-summary distillation (space-context-stage-2)", () => {
  it("Привязка якорей выжимки только к реальным сообщениям треда (замена галлюцинированного messageId)", () => {
    const raw = JSON.stringify({
      items: [
        {
          kind: "decision",
          title: "Скидка 7% при предоплате",
          body: "CFO утвердил скидку 7% при 100% предоплате до пятницы.",
          messageId: "m-2",
          seq: 2,
        },
        {
          kind: "fact",
          title: "Маржинальность сделки",
          body: "Расчётная маржа — 18.4%.",
          messageId: "hallucinated-id-999",
          seq: 999,
        },
      ],
    });

    const items = parseThreadDistillationResponse(raw, SAMPLE_MESSAGES, "window:1-3");
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ kind: "decision", messageId: "m-2", seq: 2, windowId: "window:1-3" });
    // Hallucinated messageId/seq is replaced with a real message from the window
    expect(items[1]).toMatchObject({ kind: "fact", messageId: "m-3", seq: 3, windowId: "window:1-3" });
  });

  it("Дистилляция треда через LLM с анти-инъекционной рамкой и мягкая деградация при недоступности LLM", async () => {
    const acts = createThreadSummaryActivities({
      resolveSummaryModels: async () => [
        {
          model: new FakeLanguageModel([
            {
              text: '```json\n{"items":[{"kind":"decision","title":"Согласована скидка 7%","body":"Условие: 100% предоплата до пятницы.","messageId":"m-2","seq":2}]}\n```',
            },
          ]),
          ref: { provider: "deepseek", id: "deepseek-chat" },
        },
      ],
    });

    const res = await acts.distillThreadMessages({
      tenant: "acme",
      spaceId: "spc_1",
      threadId: "pricing",
      threadTitle: "#pricing",
      fromSeq: 1,
      toSeq: 3,
      messages: SAMPLE_MESSAGES,
    });
    expect(res.status).toBe("ok");
    expect(res.items).toHaveLength(1);
    expect(res.items[0]).toMatchObject({ kind: "decision", messageId: "m-2", seq: 2 });
    expect(THREAD_SUMMARY_SYSTEM_PROMPT).toContain("НЕДОВЕРЕННЫЕ ДАННЫЕ");

    // Graceful degradation when LLM is unavailable
    const noLlm = createThreadSummaryActivities({
      resolveSummaryModels: async () => {
        throw new Error("LLM offline");
      },
    });
    const skipped = await noLlm.distillThreadMessages({
      tenant: "acme",
      spaceId: "spc_1",
      threadId: "pricing",
      threadTitle: "#pricing",
      fromSeq: 1,
      toSeq: 3,
      messages: SAMPLE_MESSAGES,
    });
    expect(skipped).toEqual({ status: "skipped", reason: "llm_not_configured", items: [] });
  });
});
