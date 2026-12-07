import type { AgentSpec } from "@megabrain/contracts";
import { CortexRefusedError, CortexUnavailableError, type CortexClient } from "@megabrain/auth";

/** Спека не получена: агента или версии нет, агент остановлен, cortex недоступен. */
export class SpecUnavailableError extends Error {
  constructor(
    readonly agentId: string,
    readonly version: number,
    readonly reason: "not_found" | "agent_stopped" | "cortex_unavailable",
  ) {
    super(`agent spec ${agentId}@${version} is unavailable: ${reason}`);
    this.name = "SpecUnavailableError";
  }
}

/**
 * Спеки агентов из cortex по идентификатору и версии (спека `agent-spec`, «Источник правды — cortex»).
 * Версия неизменяема, поэтому кэшируется без срока: запуск на закэшированной версии работает при
 * кратковременной недоступности cortex («Кэш неизменяемых версий»).
 */
export class SpecRepository {
  private readonly cache = new Map<string, AgentSpec>();

  constructor(private readonly cortex: CortexClient) {}

  /** Спека для продолжения идущего запуска: кэш, затем cortex. */
  async get(agentId: string, version: number): Promise<AgentSpec> {
    const cached = this.cache.get(`${agentId}@${version}`);
    if (cached) return cached;
    return this.fetch(agentId, version);
  }

  /**
   * Спека для старта нового запуска: агент должен быть активен. Без ответа cortex новый запуск
   * не стартует (спека `run-authorization`, «Cortex недоступен при старте»).
   */
  async getForStart(agentId: string, version: number): Promise<AgentSpec> {
    try {
      const agent = await this.cortex.getAgent(agentId);
      if (agent.status !== "active") throw new SpecUnavailableError(agentId, version, "agent_stopped");
    } catch (e) {
      throw this.translate(e, agentId, version);
    }
    return this.get(agentId, version);
  }

  private async fetch(agentId: string, version: number): Promise<AgentSpec> {
    try {
      const res = await this.cortex.getAgentVersion(agentId, version);
      this.cache.set(`${agentId}@${version}`, res.spec);
      return res.spec;
    } catch (e) {
      throw this.translate(e, agentId, version);
    }
  }

  private translate(e: unknown, agentId: string, version: number): unknown {
    if (e instanceof SpecUnavailableError) return e;
    if (e instanceof CortexRefusedError) {
      return new SpecUnavailableError(agentId, version, e.code === "agent_stopped" ? "agent_stopped" : "not_found");
    }
    if (e instanceof CortexUnavailableError) return new SpecUnavailableError(agentId, version, "cortex_unavailable");
    return e;
  }
}
