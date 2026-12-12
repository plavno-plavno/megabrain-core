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

describe("worker: настройки процесса", () => {
  const base = {
    MB_TENANT: "acme",
    MB_BUILD_ID: "abc",
    MB_REDIS_URL: "redis://r",
    MB_CORTEX_URL: "http://c",
    MB_CORTEX_TOKEN: "t",
    MB_S3_ENDPOINT: "http://s3",
    MB_S3_ACCESS_KEY: "a",
    MB_S3_SECRET_KEY: "s",
    MB_VAULT_ADDR: "http://v",
    MB_VAULT_TOKEN: "vt",
  };

  it("по умолчанию процесс исполняет всё; каналы и шина — только если заданы", async () => {
    const { loadProcessConfig } = await import("./config.js");
    const c = loadProcessConfig(base);
    expect(c.roles).toEqual(["harness", "farm", "tools"]);
    expect(c.kafkaBrokers).toBeUndefined();
    expect(c.smtp).toBeUndefined();
    expect(c.whatsapp).toBeUndefined();
  });

  it("роли, брокеры, SMTP и WhatsApp читаются из окружения", async () => {
    const { loadProcessConfig } = await import("./config.js");
    const c = loadProcessConfig({ ...base, MB_ROLES: "tools", MB_KAFKA_BROKERS: "k1:9092, k2:9092", MB_SMTP_HOST: "smtp", MB_SMTP_FROM: "mb@x", MB_WHATSAPP_PHONE_ID: "123", MB_WHATSAPP_TOKEN_REF: "notify/whatsapp#token" });
    expect(c.roles).toEqual(["tools"]);
    expect(c.kafkaBrokers).toEqual(["k1:9092", "k2:9092"]);
    expect(c.smtp).toEqual({ host: "smtp", port: 587, from: "mb@x" });
    expect(c.whatsapp?.tokenSecretPath).toBe("notify/whatsapp#token");
  });

  it("неизвестная роль и отсутствие обязательной настройки — ошибка конфигурации", async () => {
    const { loadProcessConfig } = await import("./config.js");
    expect(() => loadProcessConfig({ ...base, MB_ROLES: "web" })).toThrow(ConfigError);
    const { MB_REDIS_URL: _r, ...noRedis } = base;
    expect(() => loadProcessConfig(noRedis)).toThrow(/MB_REDIS_URL/);
  });

  it("предел кэша workflow читается из окружения; не число — ошибка конфигурации", async () => {
    const { loadProcessConfig } = await import("./config.js");
    expect(loadProcessConfig(base).maxCachedWorkflows).toBeUndefined();
    expect(loadProcessConfig({ ...base, MB_MAX_CACHED_WORKFLOWS: "500" }).maxCachedWorkflows).toBe(500);
    expect(() => loadProcessConfig({ ...base, MB_MAX_CACHED_WORKFLOWS: "0" })).toThrow(/MB_MAX_CACHED_WORKFLOWS/);
    expect(() => loadProcessConfig({ ...base, MB_MAX_CACHED_WORKFLOWS: "много" })).toThrow(ConfigError);
  });

  it("роль sandbox и настройки MB_SANDBOX_* читаются и валидируются", async () => {
    const { loadProcessConfig } = await import("./config.js");
    const c = loadProcessConfig({
      ...base,
      MB_ROLES: "sandbox",
      MB_SANDBOX_MODE: "container",
      MB_SANDBOX_MAX_CONCURRENT: "6",
      MB_SANDBOX_IMAGE: "megabrain/page-sandbox:0.1.0",
      MB_SANDBOX_RUNTIME: "runsc-sandbox",
    });
    expect(c.roles).toEqual(["sandbox"]);
    expect(c.sandbox).toEqual({
      mode: "container",
      maxConcurrent: 6,
      image: "megabrain/page-sandbox:0.1.0",
      runtime: "runsc-sandbox",
    });
    expect(() => loadProcessConfig({ ...base, MB_SANDBOX_MODE: "docker" })).toThrow(/MB_SANDBOX_MODE/);
    expect(() => loadProcessConfig({ ...base, MB_SANDBOX_MAX_CONCURRENT: "0" })).toThrow(/MB_SANDBOX_MAX_CONCURRENT/);
  });

  it("MB_SPACE_DB читается в spaceDbUrl", async () => {
    const { loadProcessConfig } = await import("./config.js");
    expect(loadProcessConfig(base).spaceDbUrl).toBeUndefined();
    const c = loadProcessConfig({ ...base, MB_SPACE_DB: "postgres://megabrain_space:pass@127.0.0.1:15432/megabrain" });
    expect(c.spaceDbUrl).toBe("postgres://megabrain_space:pass@127.0.0.1:15432/megabrain");
  });
});
