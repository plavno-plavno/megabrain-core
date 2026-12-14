import { APICallError } from "@ai-sdk/provider";
import type { LlmConnectionInfo } from "@megabrain/contracts/cortex";
import { describe, expect, it, vi } from "vitest";
import { FakeLanguageModel } from "../../testing/fake-model.js";
import type { SpaceClient } from "../space.js";
import { ToolError, type ToolCallContext } from "../types.js";
import { detectImageMediaType, imageAnalyzeTool, selectVisionModelRef, selectVisionModelRefs, spaceImageSource } from "./image-analyze.js";

const ctx = (overrides: Partial<ToolCallContext> = {}): ToolCallContext => ({
  runId: "run-1",
  workflowId: "wf-1",
  toolCallId: "tc-1",
  idempotencyKey: "wf-1/tc-1",
  tenant: "acme",
  userId: "user:1",
  agentId: "harness",
  signal: new AbortController().signal,
  heartbeat: () => undefined,
  ...overrides,
});

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const GIF_BYTES = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
const WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
const BMP_BYTES = new Uint8Array([0x42, 0x4d, 0x10, 0x00]);

const conn = (overrides: Partial<LlmConnectionInfo> & { id: string }): LlmConnectionInfo => ({
  kind: "openai-compatible",
  baseUrl: "https://example.test/v1",
  models: [],
  defaultModel: null,
  status: "open",
  auth: { mode: "none" },
  ...overrides,
});

describe("detectImageMediaType", () => {
  it("распознаёт PNG, JPEG, GIF, WebP и BMP по сигнатуре байтов", () => {
    expect(detectImageMediaType(PNG_BYTES)).toBe("image/png");
    expect(detectImageMediaType(JPEG_BYTES)).toBe("image/jpeg");
    expect(detectImageMediaType(GIF_BYTES)).toBe("image/gif");
    expect(detectImageMediaType(WEBP_BYTES)).toBe("image/webp");
    expect(detectImageMediaType(BMP_BYTES)).toBe("image/bmp");
  });

  it("возвращает undefined для текста, PDF и пустого буфера", () => {
    expect(detectImageMediaType(new Uint8Array())).toBeUndefined();
    expect(detectImageMediaType(new TextEncoder().encode("hello"))).toBeUndefined();
    expect(detectImageMediaType(new Uint8Array([0x25, 0x50, 0x44, 0x46]))).toBeUndefined();
  });
});

describe("selectVisionModelRef", () => {
  it("использует явную настройку, открытое подключение armada или запасную vision-модель", () => {
    expect(selectVisionModelRef([], { provider: "custom", id: "vision-1" })).toEqual({ provider: "custom", id: "vision-1" });

    const list = [
      conn({ id: "deepseek", kind: "deepseek", models: [{ id: "deepseek-flash", label: "Flash" }], defaultModel: "deepseek-flash" }),
      conn({ id: "armada", models: [{ id: "qwen3.8-27b-nfp4", label: "Qwen 3.8" }], defaultModel: "qwen3.8-27b-nfp4" }),
    ];
    expect(selectVisionModelRef(list)).toEqual({ provider: "armada", id: "qwen3.8-27b-nfp4" });

    const withoutArmada = [
      conn({ id: "armada", status: "closed", models: [{ id: "qwen3.8-27b-nfp4", label: "Qwen" }], defaultModel: "qwen3.8-27b-nfp4" }),
      conn({ id: "deepseek", kind: "deepseek", models: [{ id: "deepseek-flash", label: "DeepSeek Flash" }, { id: "deepseek-v4-pro", label: "DeepSeek V4" }], defaultModel: "deepseek-flash" }),
    ];
    expect(selectVisionModelRef(withoutArmada)).toEqual({ provider: "deepseek", id: "deepseek-flash" });
    expect(selectVisionModelRefs(list)).toEqual([
      { provider: "armada", id: "qwen3.8-27b-nfp4" },
      { provider: "deepseek", id: "deepseek-flash" },
    ]);

    expect(selectVisionModelRef([])).toEqual({ provider: "armada", id: "qwen3.8-27b-nfp4" });
  });
});

describe("imageAnalyzeTool", () => {
  it("отправляет изображение как file part в модель и возвращает распознанный текст", async () => {
    const model = new FakeLanguageModel([{ text: ["На скриншоте ", "график выручки."] }]);
    const handler = imageAnalyzeTool({
      source: async (path) => ({ bytes: PNG_BYTES, name: path }),
      resolveModel: async () => ({ model, ref: { provider: "armada", id: "qwen3.8-27b-nfp4" } }),
    });

    const out = await handler.execute("image.analyze", { path: "inbox/chart.png", prompt: "Что на графике?" }, ctx());
    expect(out).toEqual({
      path: "inbox/chart.png",
      mediaType: "image/png",
      model: "armada/qwen3.8-27b-nfp4",
      analysis: "На скриншоте график выручки.",
      truncated: false,
    });
    expect(model.calls).toHaveLength(1);
    const userMsg = model.calls[0]?.prompt.find((m) => m.role === "user");
    expect(Array.isArray(userMsg?.content)).toBe(true);
    const parts = userMsg?.content as Array<{ type: string; mediaType?: string }>;
    expect(parts.some((p) => p.type === "file" && p.mediaType === "image/png")).toBe(true);
  });

  it("отклоняет не-изображение ошибкой unsupported_format и неверный ввод invalid_input", async () => {
    const handler = imageAnalyzeTool({
      source: async () => ({ bytes: new TextEncoder().encode("not an image"), name: "fake.png" }),
      resolveModel: async () => ({ model: new FakeLanguageModel([{ text: ["ok"] }]), ref: { provider: "armada", id: "qwen3.8-27b-nfp4" } }),
    });

    await expect(handler.execute("image.analyze", {}, ctx())).rejects.toMatchObject({ name: "ToolError", code: "invalid_input" });
    await expect(handler.execute("image.analyze", { path: "inbox/fake.png" }, ctx())).rejects.toMatchObject({
      name: "ToolError",
      code: "unsupported_format",
    });
  });

  it("преобразует неповторяемую ошибку провайдера в ToolError(vision_unavailable)", async () => {
    const handler = imageAnalyzeTool({
      source: async () => ({ bytes: PNG_BYTES, name: "pic.png" }),
      resolveModel: async () => ({
        model: new FakeLanguageModel([
          {
            error: new APICallError({
              message: "bad image",
              url: "https://armada-llm.plavno.ai/v1/chat/completions",
              requestBodyValues: {},
              statusCode: 400,
              isRetryable: false,
            }),
          },
        ]),
        ref: { provider: "armada", id: "qwen3.8-27b-nfp4" },
      }),
    });

    await expect(handler.execute("image.analyze", { path: "inbox/pic.png" }, ctx())).rejects.toBeInstanceOf(ToolError);
    await expect(handler.execute("image.analyze", { path: "inbox/pic.png" }, ctx())).rejects.toMatchObject({
      code: "vision_unavailable",
    });
  });

  it("переключается на запасную vision-модель (например, DeepSeek Flash), если первая модель недоступна", async () => {
    const brokenArmada = new FakeLanguageModel([{ error: new Error("armada gateway timeout") }]);
    const deepseekFlash = new FakeLanguageModel([{ text: ["Распознано через DeepSeek Flash."] }]);
    const handler = imageAnalyzeTool({
      source: async (path) => ({ bytes: PNG_BYTES, name: path }),
      resolveModels: async () => [
        { model: brokenArmada, ref: { provider: "armada", id: "qwen3.8-27b-nfp4" } },
        { model: deepseekFlash, ref: { provider: "deepseek", id: "deepseek-flash" } },
      ],
    });

    const out = await handler.execute("image.analyze", { path: "inbox/fallback.png" }, ctx());
    expect(out).toEqual({
      path: "inbox/fallback.png",
      mediaType: "image/png",
      model: "deepseek/deepseek-flash",
      analysis: "Распознано через DeepSeek Flash.",
      truncated: false,
    });
    expect(brokenArmada.calls).toHaveLength(1);
    expect(deepseekFlash.calls).toHaveLength(1);
  });

  it("передаёт расход VLM-модели в reportUsage с детерминированным stepId", async () => {
    const model = new FakeLanguageModel([
      { text: ["График"], usage: { inputTokens: 500, cachedInputTokens: 100, outputTokens: 80 } },
    ]);
    const reportUsage = vi.fn(async () => {});
    const handler = imageAnalyzeTool({
      source: async (path) => ({ bytes: PNG_BYTES, name: path }),
      resolveModel: async () => ({ model, ref: { provider: "armada", id: "qwen3.8-27b-nfp4" } }),
      reportUsage,
    });

    await handler.execute("image.analyze", { path: "inbox/chart.png" }, ctx());
    expect(reportUsage).toHaveBeenCalledWith("run-1", {
      stepId: "tool:wf-1/tc-1:0",
      model: { provider: "armada", id: "qwen3.8-27b-nfp4" },
      inputTokens: 500,
      cachedInputTokens: 100,
      outputTokens: 80,
    });
  });
});

describe("spaceImageSource", () => {
  it("запрашивает download-url у Space, скачивает байты и отклоняет слишком большие файлы", async () => {
    const call = vi.fn(async () => ({ url: "https://s3.local/inbox/shot.png", expiresAt: "2099-01-01T00:00:00Z" }));
    const mockFetch = vi.fn(async () => new Response(PNG_BYTES, { status: 200 }));
    const src = spaceImageSource({ call } as unknown as SpaceClient, { maxBytes: 100, fetch: mockFetch });

    const img = await src("inbox/shot.png", ctx());
    expect(call).toHaveBeenCalledWith("run-1", "POST", "/v1/files/download-url", { path: "inbox/shot.png" });
    expect(img.bytes).toEqual(PNG_BYTES);

    const tooBig = spaceImageSource({ call } as unknown as SpaceClient, {
      maxBytes: 4,
      fetch: vi.fn(async () => new Response(PNG_BYTES, { status: 200 })),
    });
    await expect(tooBig("inbox/shot.png", ctx())).rejects.toMatchObject({ name: "ToolError", code: "too_large" });
  });
});
