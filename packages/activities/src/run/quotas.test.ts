import { ApplicationFailure } from "@temporalio/common";
import { describe, expect, it, vi } from "vitest";
import { CortexRefusedError, CortexUnavailableError, RunRevokedError } from "@megabrain/auth";
import type { QuotaExceededDetail, QuotaTokenBudget } from "@megabrain/contracts";
import type { ReportUsageResponse } from "@megabrain/contracts/cortex";
import { createRunActivities, QUOTA_EXCEEDED_ERROR_TYPE } from "./activities.js";

const sampleBudget: QuotaTokenBudget = {
  remainingUnits: 25_000,
  limitingScope: "user",
  limitingWindow: "session",
  resetsAt: "2026-12-12T20:00:00.000Z",
  weights: { input: 0.25, cachedInput: 0.05, output: 1, modelMultiplier: 1 },
};

const sampleExceeded: QuotaExceededDetail = {
  scope: "department",
  window: "weekly",
  limit: 100_000,
  used: 100_000,
  remaining: 0,
  resetsAt: "2026-12-14T00:00:00.000Z",
  departmentName: "Sales",
};

const sampleSpec = {
  id: "harness",
  version: 1,
  owner: { tenant: "acme", createdBy: "user:42" },
  model: { provider: "deepseek", id: "deepseek-chat" },
  instructions: "blob://specs/harness.md",
  tools: [],
  limits: { maxSteps: 10, maxTokens: 10000, timeout: "5m" },
  skills: [],
  capabilities: { canRunAgents: [], canCreateWatch: false },
};

describe("quota-enforcement: run activities (prepareRun & reportRunUsage)", () => {
  it("prepareRun пробрасывает quota из capability-токена в RunSetupData", async () => {
    const grant = {
      claims: { agent: { id: "harness", version: 1 }, limits: sampleSpec.limits, quota: sampleBudget },
      tool: () => undefined,
    };
    const acts = createRunActivities({
      permissions: { get: async () => grant, refresh: async () => grant, upgrade: async () => grant, forget: async () => undefined } as never,
      specs: { get: async () => sampleSpec } as never,
      blobs: { getText: async () => "sys", putText: async () => undefined } as never,
      presence: { get: async () => undefined } as never,
      cortex: {} as never,
    });

    const setup = await acts.prepareRun({
      runId: "r-q1",
      kind: "harness",
      tenant: "acme",
      userId: "user:42",
      agentId: "harness",
      version: 1,
    });
    expect(setup.quota).toEqual(sampleBudget);
  });

  it("prepareRun выбрасывает non-retryable QUOTA_EXCEEDED_ERROR_TYPE с details при RunRevokedError(quota_exceeded)", async () => {
    const acts = createRunActivities({
      permissions: {
        get: async () => {
          throw new RunRevokedError("r-q2", "quota_exceeded", sampleExceeded);
        },
        refresh: async () => {
          throw new RunRevokedError("r-q2", "quota_exceeded", sampleExceeded);
        },
        upgrade: async () => {
          throw new RunRevokedError("r-q2", "quota_exceeded", sampleExceeded);
        },
        forget: async () => undefined,
      } as never,
      specs: { get: async () => sampleSpec } as never,
      blobs: { getText: async () => "sys", putText: async () => undefined } as never,
      presence: { get: async () => undefined } as never,
      cortex: {} as never,
    });

    try {
      await acts.prepareRun({
        runId: "r-q2",
        kind: "harness",
        tenant: "acme",
        userId: "user:42",
        agentId: "harness",
        version: 1,
        refresh: true,
      });
      expect.unreachable("expected QUOTA_EXCEEDED_ERROR_TYPE");
    } catch (e) {
      expect(e).toBeInstanceOf(ApplicationFailure);
      const af = e as ApplicationFailure;
      expect(af.type).toBe(QUOTA_EXCEEDED_ERROR_TYPE);
      expect(af.nonRetryable).toBe(true);
      expect(af.details).toEqual([sampleExceeded]);
    }
  });

  it("reportRunUsage отправляет расход в Cortex и возвращает ответ", async () => {
    const response: ReportUsageResponse = {
      unitsCharged: 150,
      exhausted: false,
      quota: { ...sampleBudget, remainingUnits: 24_850 },
    };
    const reportUsage = vi.fn(async () => response);
    const acts = createRunActivities({
      permissions: {} as never,
      specs: {} as never,
      blobs: {} as never,
      presence: {} as never,
      cortex: { reportUsage } as never,
      reportUsageRetryDelayMs: 0,
    });

    const res = await acts.reportRunUsage({
      runId: "r-u1",
      stepId: "1:1",
      model: { provider: "deepseek", id: "deepseek-chat" },
      inputTokens: 400,
      cachedInputTokens: 200,
      outputTokens: 100,
    });
    expect(res).toEqual(response);
    expect(reportUsage).toHaveBeenCalledWith("r-u1", {
      stepId: "1:1",
      model: { provider: "deepseek", id: "deepseek-chat" },
      inputTokens: 400,
      cachedInputTokens: 200,
      outputTokens: 100,
    });
  });

  it("reportRunUsage повторяет CortexUnavailableError дважды и возвращает null при постоянной недоступности", async () => {
    const reportUsage = vi.fn(async () => {
      throw new CortexUnavailableError("timeout");
    });
    const acts = createRunActivities({
      permissions: {} as never,
      specs: {} as never,
      blobs: {} as never,
      presence: {} as never,
      cortex: { reportUsage } as never,
      reportUsageRetryDelayMs: 0,
    });

    const res = await acts.reportRunUsage({
      runId: "r-u2",
      stepId: "1:2",
      model: { provider: "deepseek", id: "deepseek-chat" },
      inputTokens: 100,
      cachedInputTokens: 0,
      outputTokens: 50,
    });
    expect(res).toBeNull();
    expect(reportUsage).toHaveBeenCalledTimes(3);
  });

  it("reportRunUsage преобразует 429 quota_exceeded в exhausted: true с деталями exceeded", async () => {
    const reportUsage = vi.fn(async () => {
      throw new CortexRefusedError("quota_exceeded", 429, "limit reached", sampleExceeded);
    });
    const acts = createRunActivities({
      permissions: {} as never,
      specs: {} as never,
      blobs: {} as never,
      presence: {} as never,
      cortex: { reportUsage } as never,
      reportUsageRetryDelayMs: 0,
    });

    const res = await acts.reportRunUsage({
      runId: "r-u3",
      stepId: "1:3",
      model: { provider: "deepseek", id: "deepseek-chat" },
      inputTokens: 100,
      cachedInputTokens: 0,
      outputTokens: 50,
    });
    expect(res).toEqual({ unitsCharged: 0, exhausted: true, exceeded: sampleExceeded });
  });
});
