// Pilot 2.2: ModelPort against real DeepSeek — streaming, mid-response cancellation, key error classification.
// Run: node --env-file=../../.env.local --experimental-strip-types scripts/pilot-model-port.ts
import { createDeepSeek } from "@ai-sdk/deepseek";
import { AiSdkModelPort } from "../dist/model/ai-sdk.js";
import { ModelError } from "../dist/model/port.js";

const baseURL = `${process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com"}/v1`;
const good = createDeepSeek({ apiKey: process.env.DEEPSEEK_API_KEY as string, baseURL });
const bad = createDeepSeek({ apiKey: "sk-invalid", baseURL });
const req = { model: { provider: "deepseek", id: "deepseek-flash", reasoning: "low" as const }, messages: [{ role: "user" as const, content: "Перечисли по одному в строке 40 городов Европы с их странами." }], tools: [] };

// 1. Full stream.
{
  const t0 = performance.now();
  let first = 0;
  let deltas = 0;
  const r = await new AiSdkModelPort((m) => good(m.id)).call(req, {
    onDelta: () => {
      deltas += 1;
      if (!first) first = performance.now() - t0;
    },
  });
  console.log(`stream: ${deltas} deltas, first ${Math.round(first)} ms, total ${Math.round(performance.now() - t0)} ms, finish ${r.finishReason}, usage ${JSON.stringify(r.usage)}`);
}
// 2. Mid-response cancellation.
{
  const ac = new AbortController();
  let deltas = 0;
  const t0 = performance.now();
  setTimeout(() => ac.abort(new Error("cancelled by test")), 1500);
  try {
    await new AiSdkModelPort((m) => good(m.id)).call(req, { signal: ac.signal, onDelta: () => void (deltas += 1) });
    console.log("cancel: NOT cancelled");
  } catch (e) {
    const after = deltas;
    await new Promise((r) => setTimeout(r, 1500));
    console.log(`cancel: rejected after ${Math.round(performance.now() - t0 - 1500)} ms with "${(e as Error).message}", deltas ${after}, deltas after abort ${deltas - after}`);
  }
}
// 3. Invalid key.
try {
  await new AiSdkModelPort((m) => bad(m.id)).call(req);
} catch (e) {
  console.log(`bad key: ${e instanceof ModelError ? `ModelError status=${e.status} retryable=${e.retryable}` : String(e)}`);
}
