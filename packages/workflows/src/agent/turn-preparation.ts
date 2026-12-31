import { routeTool, splitAttachments, type ContextSearchHit } from "@megabrain/contracts";
import { modelHistory } from "../interactions.js";
import { formatAmbientSnippetsBlock, withTransientContext } from "./context-citations.js";
import { artifactTool, singleAttempt } from "./turn-control.js";
import type { ChatMessageData, RunTool, TurnState } from "./types.js";
import { WINDOW_CHARS, workingContext } from "./working-context.js";

export function contextQuery(text: string): string {
  return splitAttachments(text).text.trim();
}

export function latestQuery(messages: readonly ChatMessageData[]): string {
  const last = messages.findLast((message) => message.role === "user");
  return last ? contextQuery(last.content) : "";
}

export function applyAmbientContext(
  turn: Pick<TurnState, "contextHits" | "ambientSnippets" | "untrustedContextRead">,
  context: { hits: ContextSearchHit[]; containsSharedContext: boolean } | null,
): void {
  if (!context?.hits.length) {
    // An empty string records a completed attempt across Continue-As-New.
    turn.ambientSnippets = "";
    return;
  }
  turn.contextHits = context.hits;
  turn.ambientSnippets = formatAmbientSnippetsBlock(context.hits);
  if (context.containsSharedContext || context.hits.some((hit) => hit.sensitivity === "confidential")) {
    turn.untrustedContextRead = true;
  }
}

export function turnCatalogue(base: readonly RunTool[], extra: readonly RunTool[], verificationOnly = false) {
  const tools = new Map<string, RunTool>();
  for (const tool of base) tools.set(tool.key, tool);
  for (const tool of extra) tools.set(tool.key, tool);
  // Apply restrictions after overrides so the model and dispatcher see exactly the same tools.
  if (verificationOnly) {
    for (const [key, tool] of tools) {
      if (tool.risk !== "read" || singleAttempt(tool) || artifactTool(routeTool(key)?.name) ||
          key === "run_agent" || key === "create_watch" || key === "cancel_watch") tools.delete(key);
    }
  }
  const modelTools = Array.from(tools.values(), ({ key, description, inputSchema }) => ({ key, description, inputSchema }));
  return { tools, modelTools };
}

/** Only the transient projection is passed to the model. Never persist snippets or recovery prompts. */
export function projectMessages(
  messages: ChatMessageData[],
  turn: Pick<TurnState, "ambientSnippets" | "recoveryHint" | "partialText" | "responseSeq">,
  isHarness: boolean,
  guarded: boolean,
) {
  const visible = isHarness ? modelHistory(messages) : messages;
  const contextual = turn.ambientSnippets ? withTransientContext(visible, turn.ambientSnippets) : visible;
  const continuation: ChatMessageData[] = [];
  if (turn.recoveryHint) {
    if (turn.partialText) continuation.push({ role: "assistant", content: turn.partialText });
    continuation.push({ role: "user", content: turn.recoveryHint });
  }
  const projection = guarded
    ? workingContext(contextual, turn.responseSeq - 1, WINDOW_CHARS - JSON.stringify(continuation).length)
    : contextual;
  return projection && continuation.length ? [...projection, ...continuation] : projection;
}
