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
    await blobs.putBytes("blob://page-sessions/r1/h1/desktop.png", TINY_PNG, "image/png");

    const sessions = new MemoryPageSessionStore();
    await sessions.set({
      runId: "run/acme/page-rev",
      parentRunId: "harness/acme/user:42",
      parentStreamKey: "harness/acme/user:42",
      tenant: "acme",
      userId: "user:42",
      maxIterations: 5,
      iterations: 1,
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
        screenshots: [{ viewport: "desktop", blobRef: "blob://page-sessions/r1/h1/desktop.png" }],
      },
      makeCtx(),
    )) as { pass: boolean; overall: number; minScore: number };

    expect(out.pass).toBe(true);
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
      issues: ["Слишком тесные отступы между карточками KPI"],
    });
    const parsed = parseVlmReviewResponse(raw, "h1", "armada/qwen");
    expect(parsed.overall).toBeGreaterThanOrEqual(4);
    expect(parsed.minScore).toBe(2);
    expect(parsed.pass).toBe(false);
    expect(parsed.issues).toContain("Слишком тесные отступы между карточками KPI");
  });

  it("Недоступность vision-модели возвращает vision_unavailable и не проставляет шлюз", async () => {
    const blobs = new MemoryBlobStore();
    await blobs.putBytes("blob://page-sessions/r1/h1/desktop.png", TINY_PNG, "image/png");
    const sessions = new MemoryPageSessionStore();
    await sessions.set({
      runId: "run/acme/page-rev",
      parentRunId: "harness/acme/user:42",
      parentStreamKey: "harness/acme/user:42",
      tenant: "acme",
      userId: "user:42",
      maxIterations: 5,
      iterations: 1,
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
});
