import { ToolError } from "@megabrain/activities";
const messages: Record<string, string> = {
  forbidden: "Недостаточно прав для этой операции.",
  user_unavailable: "Сотрудник недоступен. Уточни участника.",
  workspace_changed: "Права или состав изменились. Обнови список и подготовь новое согласование.",
  last_owner: "Сначала назначьте другого владельца пространства.",
  already_member: "Участник уже добавлен. Для смены прав используй role.",
  not_member: "Сотрудник не входит в состав пространства.",
  duplicate_member: "Укажи одно изменение на сотрудника.",
  duplicate_thread: "Имена новых тредов должны различаться.",
  empty_change: "Уточни новое название или описание.",
};
export function workspaceApi(cfg: { cortexUrl: string; cortexToken: string }) {
  return async (body: unknown): Promise<unknown> => {
    const r = await fetch(cfg.cortexUrl + "/internal/v1/workspace/actions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + cfg.cortexToken },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(12000),
      redirect: "error",
    });
    if (!r.ok) {
      const error = (await r.json().catch(() => null)) as { code?: string } | null;
      const code = error?.code;
      if (code && Object.hasOwn(messages, code)) throw new ToolError(code, messages[code]!);
      throw new ToolError("workspace_unavailable", "Операция не подтверждена. Проверь доступ и состояние пространства.");
    }
    return r.json();
  };
}
