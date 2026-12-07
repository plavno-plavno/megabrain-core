import { workflowInfo } from "@temporalio/workflow";

/** Результат проверочного workflow: на какой версии развёртывания он исполнялся. */
export interface PingResult {
  readonly message: string;
  readonly buildId: string | undefined;
}

/**
 * Проверочный workflow стенда и CI: подтверждает, что воркер обслуживает очередь,
 * и сообщает версию развёртывания (задачи 1.3 и 1.4).
 */
export async function pingWorkflow(message: string): Promise<PingResult> {
  return { message, buildId: workflowInfo().currentDeploymentVersion?.buildId };
}
