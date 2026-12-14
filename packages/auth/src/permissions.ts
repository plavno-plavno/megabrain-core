import {
  toolsHash,
  type AuthorizeRunRequest,
  type CapabilityTokenClaims,
  type GrantedTool,
  type QuotaExceededDetail,
} from "@megabrain/contracts/cortex";
import { CortexRefusedError, CortexUnavailableError, type CortexClient } from "./cortex-client.js";
import type { TokenVerifier } from "./verifier.js";

/** Expanded run permissions: call verification is identical for explicit lists and hashes. */
export class RunGrant {
  readonly tools: ReadonlyMap<string, GrantedTool>;
  constructor(
    readonly token: string,
    readonly claims: CapabilityTokenClaims,
    tools: readonly GrantedTool[],
  ) {
    this.tools = new Map(tools.map((t) => [t.key, t]));
  }
  get runId(): string {
    return this.claims.run_id;
  }
  get expiresAtMs(): number {
    return this.claims.exp * 1000;
  }
  allows(toolKey: string): boolean {
    return this.tools.has(toolKey);
  }
  tool(toolKey: string): GrantedTool | undefined {
    return this.tools.get(toolKey);
  }
}

/**
 * Re-requesting permissions for a harness using its previous token. Only for `harness/{tenant}/{user}`: a harness
 * has no parent, so the new request is no broader than the previous one. Signature is not verified — cortex re-validates values.
 */
function harnessRequest(runId: string, token: string): AuthorizeRunRequest | undefined {
  let c: { sub?: unknown; tenant?: unknown; run_id?: unknown; agent?: { id?: unknown; version?: unknown } };
  try {
    c = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as typeof c;
  } catch {
    return undefined;
  }
  if (typeof c.sub !== "string" || typeof c.tenant !== "string" || c.run_id !== runId || runId !== `harness/${c.tenant}/${c.sub}`) return undefined;
  if (typeof c.agent?.id !== "string" || typeof c.agent.version !== "number") return undefined;
  return { runId, userId: c.sub, agentId: c.agent.id, version: c.agent.version };
}

/** Run permissions revoked by cortex: the run must stop calling tools and terminate with the reason. */
export class RunRevokedError extends Error {
  constructor(
    readonly runId: string,
    readonly code: string,
    readonly quota?: QuotaExceededDetail,
  ) {
    super(`run ${runId} is no longer authorized: ${code}`);
    this.name = "RunRevokedError";
  }
}

/** Permission set by hash did not match the token: calls are rejected and the mismatch is recorded. */
export class PermissionsMismatchError extends Error {
  constructor(
    readonly runId: string,
    readonly expected: string,
    readonly actual: string,
  ) {
    super(`permissions of run ${runId} do not match token hash: expected ${expected}, got ${actual}`);
    this.name = "PermissionsMismatchError";
  }
}

/** Where the current run token is stored. Shared across workers (Redis) or in-memory (tests, single process). */
export interface TokenStore {
  get(runId: string): Promise<string | undefined>;
  set(runId: string, token: string, ttlMs: number): Promise<void>;
  delete(runId: string): Promise<void>;
}

export class MemoryTokenStore implements TokenStore {
  private readonly map = new Map<string, string>();
  async get(runId: string): Promise<string | undefined> {
    return this.map.get(runId);
  }
  async set(runId: string, token: string): Promise<void> {
    this.map.set(runId, token);
  }
  async delete(runId: string): Promise<void> {
    this.map.delete(runId);
  }
}

export interface PermissionCacheOptions {
  readonly cortex: CortexClient;
  readonly verifier: TokenVerifier;
  readonly store?: TokenStore;
  /** How far before expiration to renew the token, ms. */
  readonly renewMarginMs?: number;
  readonly now?: () => number;
  /** Called on hash mismatch — for logging and events. */
  readonly onMismatch?: (err: PermissionsMismatchError) => void;
}

/**
 * Worker permission cache (design, decision 8): tokens are excluded from workflow history; activities read
 * the current token from here, while the cache renews it with cortex before expiration and applies narrowed permissions.
 */
export class PermissionCache {
  private readonly store: TokenStore;
  private readonly renewMarginMs: number;
  private readonly now: () => number;
  /** Permission sets by hash (`run-authorization` spec, "Permission set as list or hash"). */
  private readonly byHash = new Map<string, GrantedTool[]>();
  private readonly inflight = new Map<string, Promise<RunGrant>>();

  constructor(private readonly opts: PermissionCacheOptions) {
    this.store = opts.store ?? new MemoryTokenStore();
    this.renewMarginMs = opts.renewMarginMs ?? 60_000;
    this.now = opts.now ?? Date.now;
  }

  /**
   * Acquires the token at run start ("Run authorization token" spec). Cortex refusal throws `CortexRefusedError`,
   * unavailability throws `CortexUnavailableError`; in both cases the run does not start.
   */
  async authorize(req: AuthorizeRunRequest): Promise<RunGrant> {
    const { token } = await this.opts.cortex.authorizeRun(req);
    const grant = await this.toGrant(token);
    await this.remember(grant);
    return grant;
  }

  /** Current run permissions; renews the token if it is close to expiration. */
  async get(runId: string): Promise<RunGrant> {
    const pending = this.inflight.get(runId);
    if (pending) return pending;
    const p = this.load(runId).finally(() => this.inflight.delete(runId));
    this.inflight.set(runId, p);
    return p;
  }

  /** Permissions for the new agent version at Continue-As-New (`agent-spec` spec). */
  async upgrade(runId: string, version: number): Promise<RunGrant> {
    const current = await this.get(runId);
    const { token } = await this.opts.cortex.upgradeRun(runId, current.token, version);
    const grant = await this.toGrant(token);
    await this.remember(grant);
    return grant;
  }

  /** Forced permission recalculation — triggered on revocation events (`user.roles_changed`, `connection.closed`). */
  async refresh(runId: string): Promise<RunGrant> {
    const token = await this.store.get(runId);
    if (!token) throw new RunRevokedError(runId, "unknown_run");
    return this.renew(runId, token, await this.opts.verifier.verifyCapability(token).catch(() => undefined));
  }

  async forget(runId: string): Promise<void> {
    await this.store.delete(runId);
  }

  private async load(runId: string): Promise<RunGrant> {
    const token = await this.store.get(runId);
    if (!token) throw new RunRevokedError(runId, "unknown_run");
    let claims: CapabilityTokenClaims | undefined;
    try {
      claims = await this.opts.verifier.verifyCapability(token);
    } catch {
      claims = undefined; // expired — renewal needed
    }
    if (claims && claims.exp * 1000 - this.now() > this.renewMarginMs) {
      return new RunGrant(token, claims, await this.resolveTools(claims));
    }
    return this.renew(runId, token, claims);
  }

  private async renew(runId: string, token: string, current: CapabilityTokenClaims | undefined): Promise<RunGrant> {
    try {
      const renewed = await this.opts.cortex.renewRun(runId, token);
      const grant = await this.toGrant(renewed.token);
      await this.remember(grant);
      return grant;
    } catch (e) {
      // Personal agent was idle too long: the token expired past cortex's renewal window. Permissions are re-requested
      // via the same startup path: cortex re-validates the user, agent, and version.
      const again = e instanceof CortexRefusedError && e.status === 401 ? harnessRequest(runId, token) : undefined;
      if (again) {
        try {
          return await this.authorize(again);
        } catch (re) {
          if (re instanceof CortexRefusedError) {
            if (re.code !== "quota_exceeded") await this.store.delete(runId);
            throw new RunRevokedError(runId, re.code, re.quota);
          }
          throw re;
        }
      }
      if (e instanceof CortexRefusedError) {
        if (e.code !== "quota_exceeded") await this.store.delete(runId);
        throw new RunRevokedError(runId, e.code, e.quota);
      }
      // Cortex is briefly unavailable: while the current token is valid, keep using it ("Token renewal" spec).
      if (e instanceof CortexUnavailableError && current && current.exp * 1000 > this.now()) {
        return new RunGrant(token, current, await this.resolveTools(current));
      }
      throw e;
    }
  }

  private async toGrant(token: string): Promise<RunGrant> {
    const claims = await this.opts.verifier.verifyCapability(token);
    return new RunGrant(token, claims, await this.resolveTools(claims));
  }

  private async resolveTools(claims: CapabilityTokenClaims): Promise<GrantedTool[]> {
    if (claims.tools) return claims.tools;
    const hash = claims.tools_hash as string;
    const cached = this.byHash.get(hash);
    if (cached) return cached;
    const res = await this.opts.cortex.getPermissions(claims.run_id, hash);
    const actual = toolsHash(res.tools);
    if (actual !== hash) {
      const err = new PermissionsMismatchError(claims.run_id, hash, actual);
      this.opts.onMismatch?.(err);
      throw err;
    }
    this.byHash.set(hash, res.tools);
    return res.tools;
  }

  private async remember(grant: RunGrant): Promise<void> {
    await this.store.set(grant.runId, grant.token, Math.max(1, grant.expiresAtMs - this.now()));
  }
}
