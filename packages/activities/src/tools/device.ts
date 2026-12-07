import { CompleteAsyncError, Context } from "@temporalio/activity";
import { LOCAL_TOOL_SCHEMAS, type LocalToolName } from "@megabrain/contracts";
import type { DeviceBridge, PresenceRegistry } from "@megabrain/stream";
import { ToolError, type ToolHandler } from "./types.js";

export interface DeviceToolOptions {
  readonly bridge: DeviceBridge;
  readonly presence: PresenceRegistry;
  /** Сколько ждать ответа устройства, мс; таймаут activity очереди `device` должен быть не меньше. */
  readonly callTimeoutMs?: number;
  /** Доп. подготовка аргументов (например, ссылка загрузки для `fs.upload`). */
  readonly prepareArgs?: (tool: LocalToolName, args: Record<string, unknown>, ctx: { workflowId: string; toolCallId: string; tenant: string; userId: string }) => Promise<Record<string, unknown>>;
}

/** Идентификатор вызова на устройстве: уникален в установке и не меняется при повторе activity. */
export function deviceCallId(workflowId: string, toolCallId: string): string {
  return `${workflowId}#${toolCallId}`;
}

/**
 * Локальные инструменты `fs.*` (спека `device-tools-bridge`; design, решение 6). Вызов уходит на устройство
 * текущей реплики через шлюз, activity завершается асинхронно — по паре «ID workflow + ID activity»,
 * когда любой экземпляр шлюза получит `device.result`. Воркер при ожидании не занят.
 */
export function deviceTools(opts: DeviceToolOptions): ToolHandler[] {
  const timeout = opts.callTimeoutMs ?? 25_000;
  const make = (tool: LocalToolName): ToolHandler => ({
    name: tool,
    async execute(_key, input, ctx) {
      // Только harness владельца в живой сессии; агенты фермы локальных инструментов не получают.
      if (!ctx.workflowId.startsWith(`harness/${ctx.tenant}/`) || ctx.workflowId !== `harness/${ctx.tenant}/${ctx.userId}`) {
        throw new ToolError("denied", "local tools are available only to the owner's personal agent");
      }
      if (!ctx.deviceId) throw new ToolError("device_unavailable", "the current message did not come from a device with local tools");
      const device = await opts.presence.get(ctx.tenant, ctx.userId, ctx.deviceId);
      if (!device || !device.capabilities.includes(tool)) {
        throw new ToolError("device_unavailable", "the user's device is offline or does not offer this tool");
      }
      const schema = LOCAL_TOOL_SCHEMAS[tool].args;
      const parsed = schema.safeParse(input);
      if (!parsed.success && tool !== "fs.upload") throw new ToolError("invalid_input", parsed.error.issues[0]?.message ?? "invalid arguments");
      let args = (parsed.success ? parsed.data : input) as Record<string, unknown>;
      if (opts.prepareArgs) args = await opts.prepareArgs(tool, args, ctx);
      const info = Context.current().info;
      const callId = deviceCallId(ctx.workflowId, ctx.toolCallId);
      await opts.bridge.dispatch({
        callId,
        workflowId: ctx.workflowId,
        activityId: info.activityId,
        tenant: ctx.tenant,
        userId: ctx.userId,
        deviceId: ctx.deviceId,
        call: { type: "device.call", callId, tool, args, deadline: new Date(Date.now() + timeout).toISOString() },
      });
      throw new CompleteAsyncError();
    },
  });
  return (Object.keys(LOCAL_TOOL_SCHEMAS) as LocalToolName[]).map(make);
}
