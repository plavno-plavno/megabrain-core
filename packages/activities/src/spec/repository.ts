import type { AgentSpec } from "@megabrain/contracts";
import { CortexRefusedError, CortexUnavailableError, type CortexClient } from "@megabrain/auth";

/** Spec not retrieved: agent or version missing, agent stopped, or cortex unavailable. */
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
 * Agent specs from cortex by ID and version (spec `agent-spec`, "Source of truth is cortex").
 * A version is immutable and therefore cached indefinitely: runs on a cached version work during
 * brief cortex unavailability ("Immutable version cache").
 */
export class SpecRepository {
  private readonly cache = new Map<string, AgentSpec>();

  constructor(private readonly cortex: CortexClient) {}

  /** Spec for resuming an active run: cache first, then cortex. */
  async get(agentId: string, version: number): Promise<AgentSpec> {
    const cached = this.cache.get(`${agentId}@${version}`);
    if (cached) return cached;
    return this.fetch(agentId, version);
  }

  /**
   * Spec for starting a new run: the agent must be active. Without a response from cortex, a new run
   * does not start (spec `run-authorization`, "Cortex unavailable at start").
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
