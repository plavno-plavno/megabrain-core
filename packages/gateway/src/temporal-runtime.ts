import { type ThreadWindow } from "@megabrain/workflows";
import { randomUUID } from "node:crypto";
import { ActivityNotFoundError, type Client, WorkflowNotFoundError, WorkflowUpdateFailedError } from "@temporalio/client";
import type { ActionResult, Interaction, ThreadSummary } from "@megabrain/contracts";
import type { CortexSpaceRole } from "@megabrain/contracts/cortex";
import {
  cancelSignal,
  decideApprovalUpdate,
  harnessWorkflowId,
  readConversationUpdate,
  snapshotQuery,
  spaceThreadSearchAttributes,
  spaceThreadWorkflowId,
  switchConversationUpdate,
  threadMessageSignal,
  threadSnapshotQuery,
  userMessageSignal,
  type ApprovalDecisionAck,
  type ApprovalDecisionInput,
  type ConversationResult,
  type RunSnapshot,
  type SpaceThreadSnapshot,
  type ThreadMessageInput,
} from "@megabrain/workflows";
import { ApprovalRejectedError, ConversationError, type RuntimePort } from "./runtime-port.js";

export const pauseSignalName = "pause";

const quote = (v: string) => `'${v.replace(/'/g, "\\'")}'`;

/** `RuntimePort` backed by the Temporal client. */
export class TemporalRuntime implements RuntimePort {
  private readonly updateTimeoutMs: number;
  private readonly spaceTaskQueue: string;

  constructor(
    private readonly client: Client,
    opts: number | { updateTimeoutMs?: number; spaceTaskQueue?: string } = 10_000,
  ) {
    if (typeof opts === "number") {
      this.updateTimeoutMs = opts;
      this.spaceTaskQueue = "harness";
    } else {
      this.updateTimeoutMs = opts.updateTimeoutMs ?? 10_000;
      this.spaceTaskQueue = opts.spaceTaskQueue ?? "harness";
    }
  }

  async interact(tenant: string, req: Interaction): Promise<ActionResult> {
    const id =
      "spaceId" in req.target ? spaceThreadWorkflowId(tenant, req.target.spaceId, req.target.threadId) : harnessWorkflowId(tenant, req.userId);
    return this.client.workflow
      .getHandle(id)
      .executeUpdate("messageAction", { args: [req], updateId: "message:" + req.userId + ":" + req.requestId });
  }

  async sendUserMessage(
    tenant: string,
    userId: string,
    msg: { clientMessageId: string; text: string; attachments?: string[]; deviceId?: string },
  ): Promise<boolean> {
    try {
      await this.client.workflow.getHandle(harnessWorkflowId(tenant, userId)).signal(userMessageSignal, { ...msg, interactiveAt: Date.now() });
      return true;
    } catch (e) {
      if (e instanceof WorkflowNotFoundError) return false;
      throw e;
    }
  }

  async sendSpaceMessage(tenant: string, spaceId: string, threadId: string, msg: ThreadMessageInput): Promise<boolean> {
    try {
      await this.client.workflow.getHandle(spaceThreadWorkflowId(tenant, spaceId, threadId)).signal(threadMessageSignal, { ...msg, interactiveAt: Date.now() });
      return true;
    } catch (e) {
      if (e instanceof WorkflowNotFoundError) return false;
      throw e;
    }
  }

  async decideApproval(workflowId: string, input: ApprovalDecisionInput): Promise<ApprovalDecisionAck> {
    try {
      // Gateway does not wait indefinitely: on timeout, the client gets an error instead of silence (design, decision 7).
      return await this.client.connection.withDeadline(Date.now() + this.updateTimeoutMs, () =>
        this.client.workflow.getHandle(workflowId).executeUpdate(decideApprovalUpdate, { args: [input], updateId: input.decisionId }),
      );
    } catch (e) {
      if (e instanceof WorkflowUpdateFailedError || e instanceof WorkflowNotFoundError) throw new ApprovalRejectedError((e as Error).message);
      throw e;
    }
  }

  async conversation(
    tenant: string,
    userId: string,
    action: { kind: "switch"; conversationId?: string } | { kind: "read"; conversationId: string },
  ): Promise<ConversationResult> {
    const handle = this.client.workflow.getHandle(harnessWorkflowId(tenant, userId));
    try {
      // Handover writes the conversation to storage: wait longer than for an approval decision.
      return await this.client.connection.withDeadline(Date.now() + this.updateTimeoutMs * 3, () =>
        action.kind === "switch"
          ? handle.executeUpdate(switchConversationUpdate, {
              args: [{ userId, ...(action.conversationId ? { conversationId: action.conversationId } : {}) }],
            })
          : handle.executeUpdate(readConversationUpdate, { args: [{ userId, conversationId: action.conversationId }] }),
      );
    } catch (e) {
      if (e instanceof WorkflowNotFoundError) throw new ConversationError("unavailable", "personal agent is not provisioned yet");
      if (e instanceof WorkflowUpdateFailedError) {
        // Workflow validator prefixes rejections with a code: "conflict: …", "not_found: …", "forbidden: …".
        const msg = (e.cause as Error | undefined)?.message ?? e.message;
        const m = /^(conflict|not_found|forbidden): (.*)$/s.exec(msg);
        if (m) throw new ConversationError(m[1] as "conflict" | "not_found" | "forbidden", m[2] as string);
        throw new ConversationError("unavailable", "conversation storage is unavailable, retry");
      }
      throw new ConversationError("timeout", "the personal agent did not answer in time, retry");
    }
  }

  async controlTask(
    tenant: string,
    userId: string,
    taskId: string,
    command: "cancel" | "pause",
    spaceRoleOf?: (spaceId: string) => Promise<CortexSpaceRole | undefined>,
  ): Promise<"ok" | "forbidden" | "not_found"> {
    const handle = this.client.workflow.getHandle(taskId);
    let owner: unknown;
    let taskTenant: unknown;
    let taskSpace: unknown;
    try {
      const d = await handle.describe();
      owner = d.searchAttributes.owner?.[0];
      taskTenant = d.searchAttributes.tenant?.[0];
      taskSpace = d.searchAttributes.space?.[0];
    } catch (e) {
      if (e instanceof WorkflowNotFoundError) return "not_found";
      throw e;
    }
    if (taskTenant !== tenant) return "forbidden";
    if (owner !== userId) {
      if (typeof taskSpace !== "string" || !spaceRoleOf) return "forbidden";
      const role = await spaceRoleOf(taskSpace);
      if (role !== "owner" && role !== "editor") return "forbidden";
    }
    if (command === "cancel") await handle.signal(cancelSignal, { reason: "cancelled by user" });
    else await handle.signal(pauseSignalName);
    return "ok";
  }

  async snapshot(workflowId: string): Promise<RunSnapshot | undefined> {
    try {
      return await this.client.workflow.getHandle(workflowId).query(snapshotQuery);
    } catch (e) {
      if (e instanceof WorkflowNotFoundError) return undefined;
      throw e;
    }
  }

  async spaceThreadSnapshot(tenant: string, spaceId: string, threadId: string, window?: ThreadWindow): Promise<SpaceThreadSnapshot | undefined> {
    try {
      return await this.client.workflow.getHandle(spaceThreadWorkflowId(tenant, spaceId, threadId)).query(threadSnapshotQuery, window);
    } catch (e) {
      if (e instanceof WorkflowNotFoundError) return undefined;
      throw e;
    }
  }

  async listSpaceThreads(tenant: string, spaceId: string): Promise<ThreadSummary[]> {
    const items: ThreadSummary[] = [];
    const query = `tenant = ${quote(tenant)} AND space = ${quote(spaceId)} AND kind = 'space_thread' AND ExecutionStatus = 'Running'`;
    for await (const wf of this.client.workflow.list({ query })) {
      try {
        const snap = await this.client.workflow.getHandle(wf.workflowId).query(threadSnapshotQuery, { limit: 0 });
        if (!snap.archived) {
          items.push({
            id: snap.threadId,
            spaceId: snap.spaceId,
            title: snap.title,
            updatedAt: snap.updatedAt,
            messageCount: snap.messageCount,
          });
        }
      } catch {
        // workflow might have completed between listing and querying
      }
      if (items.length >= 500) break;
    }
    return items.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }

  async createSpaceThread(tenant: string, spaceId: string, userId: string, title: string, stableId?: string): Promise<ThreadSummary> {
    const threadId = stableId ?? `thr_${randomUUID().slice(0, 12)}`;
    const workflowId = spaceThreadWorkflowId(tenant, spaceId, threadId);
    await this.client.workflow.start("spaceThreadWorkflow", {
      workflowId,
      ...(stableId ? { workflowIdReusePolicy: "REJECT_DUPLICATE" as const } : {}),
      taskQueue: this.spaceTaskQueue,
      args: [{ tenant, spaceId, threadId, title, createdBy: userId }],
      typedSearchAttributes: spaceThreadSearchAttributes(tenant, spaceId, userId),
    });
    return {
      id: threadId,
      spaceId,
      title,
      updatedAt: new Date().toISOString(),
      messageCount: 0,
    };
  }

  async deleteSpaceThread(tenant: string, spaceId: string, threadId: string, userId: string): Promise<boolean> {
    const handle = this.client.workflow.getHandle(spaceThreadWorkflowId(tenant, spaceId, threadId));
    try {
      await handle.signal(cancelSignal, { reason: `deleted by ${userId}` });
    } catch (e) {
      if (e instanceof WorkflowNotFoundError) return false;
      throw e;
    }
    await Promise.race([handle.result().catch(() => undefined), new Promise<void>((r) => setTimeout(r, 3_000))]);
    return true;
  }

  async completeDeviceCall(workflowId: string, activityId: string, result: unknown): Promise<"ok" | "gone"> {
    try {
      await this.client.activity.complete({ workflowId, activityId }, result);
      return "ok";
    } catch (e) {
      if (e instanceof ActivityNotFoundError) return "gone";
      throw e;
    }
  }
}
