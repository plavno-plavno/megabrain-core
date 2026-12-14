import type { StreamEventDraft } from "@megabrain/contracts";
import { describe, expect, it, vi } from "vitest";
import { MemoryBlobStore } from "../../blob/store.js";
import { FakeLanguageModel } from "../../testing/fake-model.js";
import type { ToolCallContext } from "../types.js";
import { pageReviewTool, parseVlmReviewResponse } from "./page-review.js";
import type { SandboxConnection, SandboxManager } from "./page-sandbox-manager.js";
import { MemoryPageSessionStore, type ProgressStreamPublisher } from "./page-session.js";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
  "base64",
);

function verifiedBuild(hash: string, kind: "dashboard" | "report") {
  return {
    brief: "Покажи продажи по регионам",
    planPath: "artifacts/plan.json",
    kind,
    lastBuild: { hash, bytes: 123, durationMs: 100, typeErrors: [] },
    lastCheck: {
      hash, pass: true, errors: 0, warnings: 0, interactiveControls: 1,
      screenshots: [{ viewport: "desktop", blobRef: "blob://page-sessions/r1/h1/desktop.png" }],
      visibleText: ["Продажи по регионам"],
      summary: {},
    },
    lastBehave: { hash, pass: true, scenarios: 1, failed: 0, summary: { scenario: "Смена региона" } },
  };
}

function makeCtx(): ToolCallContext {
  return {
    runId: "run/acme/page-rev",
    workflowId: "run/acme/page-rev",
    toolCallId: "tc-rev",
    idempotencyKey: "run/acme/page-rev/tc-rev",
    tenant: "acme",
    userId: "user:42",
    agentId: "page-builder",
    signal: new AbortController().signal,
    heartbeat: vi.fn(),
  };
}

describe("page-generation: Визуальное VLM-ревью registry:page.review@1", () => {
  it("Прохождение визуального ревью при overall >= 4, min >= 3 и kindChecksPassed: true записывает доверенный вердикт в Redis и /gate/review", async () => {
    const blobs = new MemoryBlobStore();
    await blobs.putBytes("blob://page-sessions/r1/h1/desktop.png", TINY_PNG);

    const sessions = new MemoryPageSessionStore();
    await sessions.set({
      runId: "run/acme/page-rev",
      parentRunId: "harness/acme/user:42",
      parentStreamKey: "harness/acme/user:42",
      tenant: "acme",
      userId: "user:42",
      maxIterations: 5,
      iterations: 1,
      ...verifiedBuild("hash-abc", "dashboard"),
      endpoint: { mode: "uds", socketPath: "/tmp/s.sock", reviewToken: "secret-rev" },
      updatedAt: new Date().toISOString(),
    });

    const gateCalls: unknown[] = [];
    const conn: SandboxConnection = {
      endpoint: { mode: "uds", socketPath: "/tmp/s.sock", reviewToken: "secret-rev" },
      request: vi.fn(async (method, path, body, opts) => {
        gateCalls.push({ method, path, body, opts });
        return { ok: true } as never;
      }),
    };
    const sandbox: SandboxManager = {
      acquire: vi.fn(async () => conn),
      connect: vi.fn(() => conn),
      release: vi.fn(async () => {}),
      closeAll: vi.fn(async () => {}),
    };

    const published: StreamEventDraft[] = [];
    const stream: ProgressStreamPublisher = {
      publish: vi.fn(async (_k, draft) => {
        published.push(draft);
      }),
    };

    const vlmJson = JSON.stringify({
      scores: { hierarchy: 5, alignment: 4, spacing: 4, typography: 5, color: 4, dataViz: 4, consistency: 4, density: 4 },
      kindChecksPassed: true,
      evidence: ["Видны результаты фильтрации"], decision: "accept", briefSatisfied: true,
      issues: [],
      summary: "Чёткая иерархия и читаемый контраст.",
    });
    const fakeModel = new FakeLanguageModel([{ text: [`\`\`\`json\n${vlmJson}\n\`\`\``] }]);

    const tool = pageReviewTool({
      blobs,
      sessions,
      sandbox,
      stream,
      resolveModels: async () => [{ model: fakeModel, ref: { provider: "armada", id: "qwen3.8-vl" } }],
    });

    const out = (await tool.execute(
      "page.review@1",
      {
        buildHash: "hash-abc",
        kind: "dashboard",
        brief: "Подменённое задание",
        screenshots: [{ viewport: "other", blobRef: "blob://unrelated.png" }],
      },
      makeCtx(),
    )) as { pass: boolean; overall: number; minScore: number };

    expect(out.pass).toBe(true);
    expect(out).toMatchObject({ decision: "accept", buildsRemaining: 4 });
    const prompt = JSON.stringify(fakeModel.calls[0]?.prompt);
    expect(prompt).toContain("Покажи продажи по регионам");
    expect(prompt).toContain("Смена региона");
    expect(prompt).not.toContain("Подменённое задание");
    await expect(tool.execute("page.review@1", { buildHash: "old", kind: "dashboard" }, makeCtx()))
      .rejects.toMatchObject({ code: "GATE_NOT_MET" });
    const repeated = await tool.execute("page.review@1", { buildHash: "hash-abc", kind: "dashboard" }, makeCtx());
    expect(repeated).toEqual(out);
    expect(fakeModel.calls).toHaveLength(1);
    expect(out.overall).toBe(4.25);
    expect(out.minScore).toBe(4);
    expect((await sessions.get("run/acme/page-rev"))?.lastReview?.pass).toBe(true);
    expect(gateCalls).toEqual([
      expect.objectContaining({
        method: "POST",
        path: "/gate/review",
        opts: expect.objectContaining({ useReviewToken: true }),
      }),
    ]);
    expect(published).toEqual([
      expect.objectContaining({ type: "page.progress", phase: "visual", message: expect.any(String) }),
      expect.objectContaining({
        type: "page.progress",
        phase: "visual",
        review: { overall: 4.25, pass: true },
      }),
    ]);
  });

  it("Провал ревью по одному слабому критерию: overall=4.13, но spacing=2 -> pass: false", () => {
    const raw = JSON.stringify({
      scores: { hierarchy: 5, alignment: 5, spacing: 2, typography: 4, color: 4, dataViz: 4, consistency: 5, density: 4 },
      kindChecksPassed: true,
      evidence: ["Видны результаты фильтрации"], decision: "accept", briefSatisfied: true,
      issues: ["Слишком тесные отступы между карточками KPI"],
    });
    const parsed = parseVlmReviewResponse(raw, "h1", "armada/qwen");
    expect(parsed.overall).toBeGreaterThanOrEqual(4);
    expect(parsed.minScore).toBe(2);
    expect(parsed.pass).toBe(false);
    expect(parsed.issues).toContain("Слишком тесные отступы между карточками KPI");
  });

  it("Высокие оценки не отменяют пропущенное требование или явное решение о доработке", () => {
    const review = {
      scores: { hierarchy: 5, alignment: 5, spacing: 5, typography: 5, color: 5, dataViz: 5, consistency: 5, density: 5 },
      kindChecksPassed: true, briefSatisfied: false, decision: "accept",
      evidence: ["Вместо фильтра показана таблица"], issues: ["Добавить фильтр по городу"],
    };
    const parse = (changes: object) => parseVlmReviewResponse(JSON.stringify({ ...review, ...changes }), "h1", "vlm");
    expect(parse({})).toMatchObject({ decision: "repair", pass: false });
    expect(parse({ briefSatisfied: true, decision: "refine" })).toMatchObject({ decision: "refine", pass: false });
    expect(() => parse({ evidence: [] })).toThrow();
    expect(() => parse({ issues: [] })).toThrow();
  });

  it("Недоступность vision-модели возвращает vision_unavailable и не проставляет шлюз", async () => {
    const blobs = new MemoryBlobStore();
    await blobs.putBytes("blob://page-sessions/r1/h1/desktop.png", TINY_PNG);
    const sessions = new MemoryPageSessionStore();
    await sessions.set({
      runId: "run/acme/page-rev",
      parentRunId: "harness/acme/user:42",
      parentStreamKey: "harness/acme/user:42",
      tenant: "acme",
      userId: "user:42",
      maxIterations: 5,
      iterations: 1,
      ...verifiedBuild("h1", "report"),
      endpoint: { mode: "uds", socketPath: "/tmp/s.sock", reviewToken: "secret-rev" },
      updatedAt: new Date().toISOString(),
    });

    const connectSpy = vi.fn();
    const sandbox = { connect: connectSpy } as unknown as SandboxManager;

    const tool = pageReviewTool({
      blobs,
      sessions,
      sandbox,
      resolveModels: async () => [],
    });

    await expect(
      tool.execute(
        "page.review@1",
        {
          buildHash: "h1",
          kind: "report",
          screenshots: [{ viewport: "desktop", blobRef: "blob://page-sessions/r1/h1/desktop.png" }],
        },
        makeCtx(),
      ),
    ).rejects.toMatchObject({ code: "vision_unavailable" });

    expect(connectSpy).not.toHaveBeenCalled();
    expect((await sessions.get("run/acme/page-rev"))?.lastReview).toBeUndefined();
  });

  it("передаёт расход VLM-модели в reportUsage с детерминированным stepId", async () => {
    const blobs = new MemoryBlobStore();
    await blobs.putBytes("blob://page-sessions/r1/h1/desktop.png", TINY_PNG);
    const sessions = new MemoryPageSessionStore();
    await sessions.set({
      runId: "run/acme/page-rev",
      parentRunId: "harness/acme/user:42",
      parentStreamKey: "harness/acme/user:42",
      tenant: "acme",
      userId: "user:42",
      maxIterations: 5,
      iterations: 1,
      ...verifiedBuild("hash-usage", "dashboard"),
      endpoint: { mode: "uds", socketPath: "/tmp/s.sock", reviewToken: "secret-rev" },
      updatedAt: new Date().toISOString(),
    });
    const conn: SandboxConnection = {
      endpoint: { mode: "uds", socketPath: "/tmp/s.sock", reviewToken: "secret-rev" },
      request: vi.fn(async () => ({ ok: true }) as never),
    };
    const sandbox: SandboxManager = {
      acquire: vi.fn(async () => conn),
      connect: vi.fn(() => conn),
      release: vi.fn(async () => {}),
      closeAll: vi.fn(async () => {}),
    };
    const vlmJson = JSON.stringify({
      scores: { hierarchy: 5, alignment: 4, spacing: 4, typography: 5, color: 4, dataViz: 4, consistency: 4, density: 4 },
      kindChecksPassed: true,
      evidence: ["OK"],
      decision: "accept",
      briefSatisfied: true,
      issues: [],
    });
    const fakeModel = new FakeLanguageModel([
      { text: [vlmJson], usage: { inputTokens: 800, cachedInputTokens: 200, outputTokens: 120 } },
    ]);
    const reportUsage = vi.fn(async () => {});

    const tool = pageReviewTool({
      blobs,
      sessions,
      sandbox,
      resolveModels: async () => [{ model: fakeModel, ref: { provider: "armada", id: "qwen3.8-vl" } }],
      reportUsage,
    });

    await tool.execute("page.review@1", { buildHash: "hash-usage", kind: "dashboard" }, makeCtx());
    expect(reportUsage).toHaveBeenCalledWith("run/acme/page-rev", {
      stepId: "tool:run/acme/page-rev/tc-rev:0",
      model: { provider: "armada", id: "qwen3.8-vl" },
      inputTokens: 800,
      cachedInputTokens: 200,
      outputTokens: 120,
    });
  });
});
