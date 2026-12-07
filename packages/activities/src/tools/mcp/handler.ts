import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ConnectionInfo } from "@megabrain/contracts/cortex";
import type { SecretReader } from "../../secrets/vault.js";
import { redactSecrets } from "../redact.js";
import { ToolError, type ToolHandler } from "../types.js";

/** Запись подключения по идентификатору — из cortex (`GET /connections/{id}`). */
export type ConnectionResolver = (connectionId: string) => Promise<ConnectionInfo>;

interface Pooled {
  readonly client: Client;
  readonly secret: string | undefined;
  lastUsed: number;
  refs: number;
}

export interface McpToolOptions {
  /** Идентификатор подключения: `mcp:erp`. */
  readonly connectionId: string;
  readonly connections: ConnectionResolver;
  readonly secrets: SecretReader;
  /** Закрывать соединение после простоя, мс (design, решение 13: пул с вытеснением по простою). */
  readonly idleMs?: number;
}

/**
 * Инструменты одного MCP-подключения (спека `tool-execution`, «Вызов MCP-подключения», «Изоляция секретов»).
 * Секрет берётся из хранилища в момент вызова, передаётся только в заголовке соединения и вырезается из
 * результата и ошибок; в аргументы activity, историю workflow и контекст модели он не попадает.
 */
export function mcpTool(opts: McpToolOptions): ToolHandler & { close(): Promise<void>; listTools(): Promise<Record<string, { description: string; inputSchema: Record<string, unknown> }>> } {
  let pooled: Pooled | undefined;
  const idleMs = opts.idleMs ?? 5 * 60_000;
  const timer = setInterval(() => {
    if (pooled && pooled.refs === 0 && Date.now() - pooled.lastUsed > idleMs) {
      void pooled.client.close();
      pooled = undefined;
    }
  }, Math.min(idleMs, 30_000));
  timer.unref();

  const connect = async (info: ConnectionInfo, secret: string | undefined): Promise<Pooled> => {
    if (pooled && pooled.secret === secret) return pooled;
    if (pooled) await pooled.client.close().catch(() => undefined);
    const transport = new StreamableHTTPClientTransport(new URL(info.url), {
      requestInit: { headers: secret ? { authorization: `Bearer ${secret}` } : {} },
    });
    const client = new Client({ name: "megabrain-core", version: "0.1.0" });
    await client.connect(transport);
    pooled = { client, secret, lastUsed: Date.now(), refs: 0 };
    return pooled;
  };

  return {
    name: opts.connectionId,
    async execute(key, input, ctx) {
      const toolName = key.slice(opts.connectionId.length + 1);
      const info = await opts.connections(opts.connectionId);
      if (info.status !== "open") throw new ToolError("connection_closed", `${opts.connectionId} is closed`);
      const secret = info.auth.mode === "service_account" ? await opts.secrets.read(info.auth.secretRef) : undefined;
      const hide = (text: string): string => (secret ? redactSecrets(text, [secret]) : text);
      let conn: Pooled;
      try {
        conn = await connect(info, secret);
      } catch (e) {
        // Исходную ошибку не прикладываем (cause): в ней может быть секрет.
        // eslint-disable-next-line preserve-caught-error
        throw new Error(hide(`cannot connect to ${opts.connectionId}: ${e instanceof Error ? e.message : String(e)}`));
      }
      conn.refs += 1;
      try {
        const res = await conn.client.callTool({ name: toolName, arguments: (input ?? {}) as Record<string, unknown> }, undefined, {
          signal: ctx.signal,
        });
        const text = (Array.isArray(res.content) ? res.content : [])
          .flatMap((c) => (c && typeof c === "object" && (c as { type?: string }).type === "text" ? [(c as { text: string }).text] : []))
          .join("\n");
        if (res.isError) throw new ToolError("tool_error", hide(text || "tool returned an error"));
        const output = res.structuredContent ?? { text };
        return JSON.parse(hide(JSON.stringify(output))) as unknown;
      } catch (e) {
        if (e instanceof ToolError) throw e;
        if (pooled === conn) {
          await conn.client.close().catch(() => undefined);
          pooled = undefined;
        }
        // Исходную ошибку не прикладываем (cause): в ней может быть секрет.
        // eslint-disable-next-line preserve-caught-error
        throw new Error(hide(`${opts.connectionId}/${toolName}: ${e instanceof Error ? e.message : String(e)}`));
      } finally {
        conn.refs -= 1;
        conn.lastUsed = Date.now();
      }
    },
    /** Описания инструментов подключения для модели (`tools/list` сервера). */
    async listTools() {
      const info = await opts.connections(opts.connectionId);
      const secret = info.auth.mode === "service_account" ? await opts.secrets.read(info.auth.secretRef) : undefined;
      const conn = await connect(info, secret);
      const res = await conn.client.listTools();
      return Object.fromEntries(
        res.tools.map((t) => [t.name, { description: t.description ?? t.name, inputSchema: (t.inputSchema ?? { type: "object" }) as Record<string, unknown> }]),
      );
    },
    async close() {
      clearInterval(timer);
      await pooled?.client.close().catch(() => undefined);
      pooled = undefined;
    },
  };
}
