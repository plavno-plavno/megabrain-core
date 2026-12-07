import { describe, expect, it } from "vitest";
import { ConfigError, loadWorkerConfig } from "./config.js";
import { DEPLOYMENTS } from "./deployments.js";

describe("worker: настройки и развёртывания", () => {
  it("читает роль, клиента установки и Build ID", () => {
    expect(loadWorkerConfig({ MB_WORKER_ROLE: "farm", MB_TENANT: "acme", MB_BUILD_ID: "abc" })).toEqual({
      temporalAddress: "127.0.0.1:7233",
      namespace: "acme",
      role: "farm",
      buildId: "abc",
    });
  });

  it("не стартует без Build ID", () => {
    expect(() => loadWorkerConfig({ MB_WORKER_ROLE: "harness", MB_TENANT: "acme" })).toThrow(ConfigError);
  });

  it("отклоняет неизвестную роль", () => {
    expect(() => loadWorkerConfig({ MB_WORKER_ROLE: "tools", MB_TENANT: "acme", MB_BUILD_ID: "x" })).toThrow(ConfigError);
  });

  it("harness и ферма — разные развёртывания с закреплением за версией", () => {
    expect(DEPLOYMENTS.harness.deploymentName).not.toBe(DEPLOYMENTS.farm.deploymentName);
    expect(DEPLOYMENTS.harness.defaultVersioningBehavior).toBe("PINNED");
    expect(DEPLOYMENTS.farm.defaultVersioningBehavior).toBe("PINNED");
  });
});
