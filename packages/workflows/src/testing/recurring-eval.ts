import { proxyActivities } from "@temporalio/workflow";
import type { ModelActivities } from "../agent/agent-workflow.js";

// Loaded by the evaluation worker only. No tool dispatch, streams or production workflows.
const model = proxyActivities<ModelActivities>({
  taskQueue: "tools-llm",
  startToCloseTimeout: "90s",
  scheduleToCloseTimeout: "100s",
  retry: { maximumAttempts: 1 },
});

export function evaluateTaskRequest(request: Parameters<ModelActivities["callModel"]>[0]["request"]) {
  // Use the bare model. The driver supplies a fixed clock and resolves drafts locally.
  return model.callModel({ request });
}
