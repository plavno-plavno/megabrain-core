import { CORTEX_CONTRACT_CASES } from "@megabrain/contracts/cortex-contract";
import { afterAll, beforeAll, describe, it } from "vitest";
import { startStub, type RunningStub } from "./testing.js";

// Задача 4.1: контрактные тесты cortex (общие с настоящим cortex) против заглушки.
describe("cortex-stub: контракт cortex для runtime", () => {
  let stub: RunningStub;
  beforeAll(async () => {
    stub = await startStub();
  });
  afterAll(async () => {
    await stub.close();
  });

  for (const c of CORTEX_CONTRACT_CASES) {
    it(c.name, () => c.run({ baseUrl: stub.baseUrl, technicalToken: stub.technicalToken }));
  }
});
