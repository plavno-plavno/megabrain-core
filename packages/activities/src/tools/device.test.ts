import { describe, expect, it } from "vitest";
import type { DeviceBridge, PresenceRegistry } from "@megabrain/stream";
import { routeTool } from "@megabrain/contracts";
import { deviceTools } from "./device.js";
import { ToolError, type ToolCallContext } from "./types.js";

// Задача 10.3: только инструменты этапа 1 и только harness владельца.
const presence = { get: async () => ({ deviceId: "dev-1", capabilities: ["fs.read"], roots: [], gatewayId: "g", connectionId: "c", updatedAt: 0 }) } as unknown as PresenceRegistry;
const bridge = { dispatch: async () => undefined } as unknown as DeviceBridge;
const ctx = (over: Partial<ToolCallContext> = {}): ToolCallContext => ({
  runId: "r",
  workflowId: "harness/acme/user:42",
  toolCallId: "c1",
  idempotencyKey: "k",
  tenant: "acme",
  userId: "user:42",
  agentId: "harness",
  deviceId: "dev-1",
  signal: new AbortController().signal,
  heartbeat: () => undefined,
  ...over,
});
const read = deviceTools({ bridge, presence }).find((t) => t.name === "fs.read");

describe("device-tools-bridge: Только инструменты этапа 1", () => {
  it("device-tools-bridge: Попытка записи на диск — fs.write не маршрутизируется и не имеет обработчика", () => {
    expect(routeTool("fs.write")).toBeUndefined();
    expect(deviceTools({ bridge, presence }).map((t) => t.name).sort()).toEqual(["fs.list", "fs.read", "fs.search", "fs.stat", "fs.upload"]);
  });
});

describe("device-tools-bridge: Локальные инструменты только для harness'а владельца", () => {
  it("device-tools-bridge: Вызов из агента фермы отклоняется — Агент фермы пытается читать диск", async () => {
    const err = await read?.execute("fs.read", { root: "r1", path: "a.txt" }, ctx({ workflowId: "run/acme/abc", agentId: "supplier-monitor" })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).code).toBe("denied");
  });

  it("device-tools-bridge: Чужой harness отклоняется", async () => {
    const err = await read?.execute("fs.read", { root: "r1", path: "a.txt" }, ctx({ workflowId: "harness/acme/user:7" })).catch((e: unknown) => e);
    expect((err as ToolError).code).toBe("denied");
  });

  it("device-tools-bridge: Реплика с устройства без файлов — ошибка device_unavailable", async () => {
    const err = await read?.execute("fs.read", { root: "r1", path: "a.txt" }, ctx({ deviceId: undefined })).catch((e: unknown) => e);
    expect((err as ToolError).code).toBe("device_unavailable");
  });
});
