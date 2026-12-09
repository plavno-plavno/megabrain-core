import { ActivityNotFoundError, type Client, WorkflowNotFoundError, WorkflowUpdateFailedError } from "@temporalio/client";
import {
  cancelSignal,
  decideApprovalUpdate,
  harnessWorkflowId,
  readConversationUpdate,
  snapshotQuery,
  switchConversationUpdate,
  userMessageSignal,
  type ApprovalDecisionAck,
  type ApprovalDecisionInput,
  type ConversationResult,
  type RunSnapshot,
} from "@megabrain/workflows";
import { ApprovalRejectedError, ConversationError, type RuntimePort } from "./runtime-port.js";

export const pauseSignalName = "pause";

/** `RuntimePort` на клиенте Temporal. */
export class TemporalRuntime implements RuntimePort {
  constructor(
    private readonly client: Client,
    private readonly updateTimeoutMs = 10_000,
  ) {}

  async sendUserMessage(tenant: string, userId: string, msg: { clientMessageId: string; text: string; attachments?: string[]; deviceId?: string }): Promise<boolean> {
    try {
      await this.client.workflow.getHandle(harnessWorkflowId(tenant, userId)).signal(userMessageSignal, msg);
      return true;
    } catch (e) {
      if (e instanceof WorkflowNotFoundError) return false;
      throw e;
    }
  }

  async decideApproval(workflowId: string, input: ApprovalDecisionInput): Promise<ApprovalDecisionAck> {
    try {
      // Шлюз не ждёт бесконечно: при таймауте клиент получает ошибку, а не тишину (design, решение 7).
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
      // Переключение пишет диалог в хранилище: ждём дольше, чем решение по согласованию.
      return await this.client.connection.withDeadline(Date.now() + this.updateTimeoutMs * 3, () =>
        action.kind === "switch"
          ? handle.executeUpdate(switchConversationUpdate, { args: [{ userId, ...(action.conversationId ? { conversationId: action.conversationId } : {}) }] })
          : handle.executeUpdate(readConversationUpdate, { args: [{ userId, conversationId: action.conversationId }] }),
      );
    } catch (e) {
      if (e instanceof WorkflowNotFoundError) throw new ConversationError("unavailable", "personal agent is not provisioned yet");
      if (e instanceof WorkflowUpdateFailedError) {
        // Валидатор workflow начинает отказ с кода: «conflict: …», «not_found: …», «forbidden: …».
        const msg = (e.cause as Error | undefined)?.message ?? e.message;
        const m = /^(conflict|not_found|forbidden): (.*)$/s.exec(msg);
        if (m) throw new ConversationError(m[1] as "conflict" | "not_found" | "forbidden", m[2] as string);
        throw new ConversationError("unavailable", "conversation storage is unavailable, retry");
      }
      throw new ConversationError("timeout", "the personal agent did not answer in time, retry");
    }
  }

  async controlTask(tenant: string, userId: string, taskId: string, command: "cancel" | "pause"): Promise<"ok" | "forbidden" | "not_found"> {
    const handle = this.client.workflow.getHandle(taskId);
    let owner: unknown;
    let taskTenant: unknown;
    try {
      const d = await handle.describe();
      owner = d.searchAttributes.owner?.[0];
      taskTenant = d.searchAttributes.tenant?.[0];
    } catch (e) {
      if (e instanceof WorkflowNotFoundError) return "not_found";
      throw e;
    }
    // Чужую задачу не трогаем и не раскрываем лишнего (спека `client-gateway`, «Отмена чужой задачи»).
    if (owner !== userId || taskTenant !== tenant) return "forbidden";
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
