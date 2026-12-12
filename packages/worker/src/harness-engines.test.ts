import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchHarnessEngines } from "./runtime.js";

const config = { cortexUrl: "http://cortex.test", cortexToken: "runtime-token" };
const signal = new AbortController().signal;

describe("Cortex engine configuration", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("uses runtime authorization and reads both settings", async () => {
    const settings = { defaultEngine: "deepseek", overrides: { harness: "megabrain" } };
    const fetch = vi.fn().mockResolvedValue(Response.json(settings));
    vi.stubGlobal("fetch", fetch);
    expect(await fetchHarnessEngines(config, signal)).toEqual(settings);
    expect(fetch).toHaveBeenCalledWith("http://cortex.test/internal/v1/llm-connections/engines", {
      headers: { authorization: "Bearer runtime-token" }, signal: expect.any(AbortSignal),
    });
  });

  it("defaults only on legacy 404, never silently switches on invalid settings or access errors", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ defaultEngine: "typo", overrides: {} }))
      .mockResolvedValueOnce(new Response(null, { status: 503 })));
    expect(await fetchHarnessEngines(config, signal)).toEqual({ defaultEngine: "megabrain", overrides: {} });
    await expect(fetchHarnessEngines(config, signal)).rejects.toMatchObject({ retryable: false });
    await expect(fetchHarnessEngines(config, signal)).rejects.toMatchObject({ retryable: false });
    await expect(fetchHarnessEngines(config, signal)).rejects.toMatchObject({ retryable: true });
  });
});
