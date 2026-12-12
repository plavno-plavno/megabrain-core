import { randomUUID } from "node:crypto";
import { Context } from "@deepseek-ai/cordis";
import Agents from "@deepseek-ai/dsh-agent";
import AgentLoop from "@deepseek-ai/dsh-agent-loop";
import Llm, { createUserMessage, LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from "@deepseek-ai/dsh-llm";
import * as repeatReminder from "@deepseek-ai/dsh-repeat-tool-reminder";
import Sessions, { SessionId } from "@deepseek-ai/dsh-session";
import Projection from "@deepseek-ai/dsh-session-projection";
import SystemPrompt from "@deepseek-ai/dsh-system-prompt";
import Tools from "@deepseek-ai/dsh-tools";
import { ModelError, type ChatMessage, type ModelCallHooks, type ModelPort, type ModelRequest, type ModelResponse, type ToolCallRequest } from "./port.js";
import { ToolNameMap } from "./tool-names.js";

type Assistant = Extract<ChatMessage, { role: "assistant" }>;
type Result = Extract<ChatMessage, { role: "tool" }>;

/**
 * Temporal owns the durable transcript and all effects. Rebuild DSH's current turn from
 * completed exchanges on each activity, including after migration to a different worker.
 * A replay step consumes recorded data only. The first live step yields to Temporal for
 * approval, execution and checkpointing before another provider call is allowed.
 */
export async function deepseekStep(port: ModelPort, request: ModelRequest, hooks: ModelCallHooks): Promise<ModelResponse> {
  hooks.signal?.throwIfAborted();
  const ctx = new Context();
  const allowed = new Set(request.tools.map((t) => t.key));
  const names = new ToolNameMap([...allowed]);
  const start = request.messages.findLastIndex((m) => m.role === "user");
  const prompt = request.messages[start];
  const tail = request.messages.slice(start + 1);
  const history = tail.filter((m): m is Assistant => m.role === "assistant" && !!m.toolCalls?.length);
  const results = tail.filter((m): m is Result => m.role === "tool" && allowed.has(m.tool));
  const pending: ToolCallRequest[] = [];
  let live: ModelResponse | undefined;
  let failure: unknown;
  let cursor = 0;
  let resultIndex = 0;

  class CortexAdapter extends LlmAdapter {
    override async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
      try {
        hooks.signal?.throwIfAborted();
        const recorded = history[cursor++];
        if (!recorded) {
          if (live) throw new Error("Unexpected second live DSH step");
          // Preserve the exact structured outputs, denial flags and prior turns from Core.
          // DSH inserts model-facing advice (e.g. after identical tool calls) into this turn.
          const messages = [...request.messages];
          let index = Math.max(0, start);
          for (const m of options.messages) {
            if (m.source.kind === "plugin") {
              const content = m.content.map((b) => b.type === "text" ? b.text : "").join("");
              if (content) messages.splice(index, 0, { role: "user", content });
            }
            index++;
          }
          live = await port.call({
            ...request,
            messages,
            system: options.system,
            tools: (options.tools ?? []).map((t) => ({
              key: names.key(t.name)!,
              description: t.description,
              inputSchema: t.parameters,
            })),
          }, hooks);
        }
        const text = recorded?.content ?? live!.text;
        const calls = recorded?.toolCalls ?? live!.toolCalls;
        let index = 0;
        if (text) {
          yield { type: "block-start", index, blockType: "text" };
          yield { type: "text-delta", index, text };
          yield { type: "block-end", index: index++, block: { type: "text", text } };
        }
        // Unknown names get a distinct, unregistered DSH name, even when their
        // normalized spelling matches a permitted tool. Core records the denial.
        const callNames = calls.every((c) => allowed.has(c.tool))
          ? names
          : new ToolNameMap([...new Set([...allowed, ...calls.map((c) => c.tool)])]);
        for (const c of calls) {
          yield { type: "block-start", index, blockType: "tool-call" };
          yield { type: "block-end", index: index++, block: {
            type: "tool-call", id: ToolCallId(c.id), name: callNames.providerName(c.tool), arguments: JSON.stringify(c.input),
          } };
        }
        if (live) yield { type: "usage", usage: live.usage };
        yield { type: "finish", reason: { kind: calls.length ? "tool-calls" : live?.finishReason === "length" ? "max-tokens" : "stop" } };
      } catch (error) {
        // DSH normalizes adapter errors. Preserve provider retry and cancellation semantics.
        failure = error;
        throw error;
      }
    }
  }

  try {
    await ctx.plugin(Projection);
    await ctx.plugin(Llm);
    await ctx.plugin(Sessions);
    await ctx.plugin(SystemPrompt, { persona: request.system ?? "", includeHarnessIdentity: false, includeRuntimeContext: false });
    await ctx.plugin(Tools);
    await ctx.plugin(Agents);
    await ctx.plugin(AgentLoop, { agents: [], maxParallelToolCalls: 1 });
    await ctx.plugin(repeatReminder, {});
    ctx.llm.registerAdapter(["cortex"], new CortexAdapter());
    ctx.on("agent/error", ({ error }) => { failure ??= error; });
    ctx.on("agent/pre-step", async (_, next) => live ? { kind: "reject" } : next());
    const handle = await ctx.agents.create({
      sessionId: SessionId(randomUUID()),
      agentOptions: { provider: "cortex", model: request.model.id },
      setup(scope) {
        for (const tool of request.tools) {
          scope.tools.register({
            name: names.providerName(tool.key),
            description: tool.description,
            parameters: tool.inputSchema,
            output: { schema: { type: "string" }, render: (_, value) => [{ type: "text", text: String(value) }] },
            async execute(input, exec) {
              if (!live) {
                const result = results[resultIndex++];
                if (!result || result.toolCallId !== exec.callId || result.tool !== tool.key) {
                  failure = new ModelError("Inconsistent DSH tool history", false);
                  throw failure;
                }
                return JSON.stringify(result.output);
              }
              pending.push({ id: exec.callId, tool: tool.key, input });
              return "pending";
            },
          });
        }
      },
    });
    try {
      handle.agent.followup(createUserMessage({
        source: { kind: "user" },
        content: [{ type: "text", text: prompt?.role === "user" ? prompt.content : "" }],
      }));
      await handle.agent.whenIdle();
      hooks.signal?.throwIfAborted();
      if (failure) throw failure;
      if (!live || resultIndex !== results.length || pending.length !== live.toolCalls.filter((call) => allowed.has(call.tool)).length) {
        throw new ModelError("DeepSeek Harness did not complete tool dispatch", false);
      }
      let dispatched = 0;
      const toolCalls = live.toolCalls.map((call) => {
        if (!allowed.has(call.tool)) return call;
        const queued = pending[dispatched++];
        if (queued?.id !== call.id || queued.tool !== call.tool) throw new ModelError("DSH tool dispatch mismatch", false);
        return queued;
      });
      return { ...live, toolCalls };
    } finally {
      await handle.dispose();
    }
  } finally {
    await ctx.fiber.dispose();
  }
}
