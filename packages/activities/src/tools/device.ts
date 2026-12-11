import { CompleteAsyncError, Context } from "@temporalio/activity";
import { LOCAL_TOOL_SCHEMAS, type LocalToolName } from "@megabrain/contracts";
import type { DeviceBridge, PresenceRegistry } from "@megabrain/stream";
import { ToolError, type ToolHandler } from "./types.js";

export interface DeviceToolOptions {
  readonly bridge: DeviceBridge;
  readonly presence: PresenceRegistry;
  /** How long to wait for a device response, ms; the `device` queue activity timeout must be at least this long. */
  readonly callTimeoutMs?: number;
  /** Additional argument preparation (e.g., upload URL for `fs.upload`). */
  readonly prepareArgs?: (tool: LocalToolName, args: Record<string, unknown>, ctx: { workflowId: string; toolCallId: string; tenant: string; userId: string }) => Promise<Record<string, unknown>>;
}

/** Device call ID: unique within the installation and unchanged across activity retries. */
export function deviceCallId(workflowId: string, toolCallId: string): string {
  return `${workflowId}#${toolCallId}`;
}

/**
 * Local `fs.*` tools (spec `device-tools-bridge`; design, decision 6). The call goes to the current
 * replica's device via the gateway, and the activity completes asynchronously by the "workflow ID + activity ID"
 * pair when any gateway instance receives `device.result`. The worker is not blocked while waiting.
 */
export function deviceTools(opts: DeviceToolOptions): ToolHandler[] {
  const timeout = opts.callTimeoutMs ?? 25_000;
  const make = (tool: LocalToolName): ToolHandler => ({
    name: tool,
    async execute(_key, input, ctx) {
      // Only the owner's harness in a live session; farm agents do not receive local tools.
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
