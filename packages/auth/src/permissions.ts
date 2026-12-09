import { toolsHash, type CapabilityTokenClaims, type GrantedTool, type AuthorizeRunRequest } from "@megabrain/contracts/cortex";
import { CortexRefusedError, CortexUnavailableError, type CortexClient } from "./cortex-client.js";
import type { TokenVerifier } from "./verifier.js";

/** Права запуска в развёрнутом виде: проверка вызова одинакова для перечня и хэша. */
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
 * Запрос прав заново для harness'а по его прежнему токену. Только для `harness/{tenant}/{user}`: у harness'а нет
 * родителя, поэтому новый запрос не шире прежнего. Подпись не проверяется — значения перепроверяет cortex.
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

/** Права запуска отозваны cortex: запуск должен прекратить вызовы инструментов и завершиться с причиной. */
export class RunRevokedError extends Error {
  constructor(
    readonly runId: string,
    readonly code: string,
  ) {
    super(`run ${runId} is no longer authorized: ${code}`);
    this.name = "RunRevokedError";
  }
}

/** Набор прав по хэшу не совпал с токеном: вызовы отклоняются, расхождение фиксируется. */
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

/** Где хранится актуальный токен запуска. Общий для воркеров (Redis) или в памяти (тесты, один процесс). */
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
  /** За сколько до истечения продлевать токен, мс. */
  readonly renewMarginMs?: number;
  readonly now?: () => number;
  /** Вызывается при расхождении хэша — для журнала и событий. */
  readonly onMismatch?: (err: PermissionsMismatchError) => void;
}

/**
 * Кэш полномочий воркера (design, решение 8): токены не попадают в историю workflow; activity берёт актуальный
 * токен отсюда, кэш продлевает его у cortex до истечения и применяет суженные права.
 */
export class PermissionCache {
  private readonly store: TokenStore;
  private readonly renewMarginMs: number;
  private readonly now: () => number;
  /** Наборы прав по хэшу (спека `run-authorization`, «Набор прав перечнем или хэшем»). */
  private readonly byHash = new Map<string, GrantedTool[]>();
  private readonly inflight = new Map<string, Promise<RunGrant>>();

  constructor(private readonly opts: PermissionCacheOptions) {
    this.store = opts.store ?? new MemoryTokenStore();
    this.renewMarginMs = opts.renewMarginMs ?? 60_000;
    this.now = opts.now ?? Date.now;
  }

  /**
   * Получает токен при старте запуска (спека «Токен полномочий на запуск»). Отказ cortex — `CortexRefusedError`,
   * недоступность — `CortexUnavailableError`; в обоих случаях запуск не стартует.
   */
  async authorize(req: AuthorizeRunRequest): Promise<RunGrant> {
    const { token } = await this.opts.cortex.authorizeRun(req);
    const grant = await this.toGrant(token);
    await this.remember(grant);
    return grant;
  }

  /** Актуальные права запуска; продлевает токен, если он близок к истечению. */
  async get(runId: string): Promise<RunGrant> {
    const pending = this.inflight.get(runId);
    if (pending) return pending;
    const p = this.load(runId).finally(() => this.inflight.delete(runId));
    this.inflight.set(runId, p);
    return p;
  }

  /** Полномочия для новой версии агента в точке Continue-As-New (спека `agent-spec`). */
  async upgrade(runId: string, version: number): Promise<RunGrant> {
    const current = await this.get(runId);
    const { token } = await this.opts.cortex.upgradeRun(runId, current.token, version);
    const grant = await this.toGrant(token);
    await this.remember(grant);
    return grant;
  }

  /** Принудительный пересчёт прав — по событию отзыва (`user.roles_changed`, `connection.closed`). */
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
      claims = undefined; // истёк — нужно продление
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
      // Личный агент долго простаивал: токен истёк дольше, чем cortex продлевает. Права запрашиваются заново
      // тем же путём, что при старте: cortex снова проверяет пользователя, агента и версию.
      const again = e instanceof CortexRefusedError && e.status === 401 ? harnessRequest(runId, token) : undefined;
      if (again) {
        try {
          return await this.authorize(again);
        } catch (re) {
          if (re instanceof CortexRefusedError) {
            await this.store.delete(runId);
            throw new RunRevokedError(runId, re.code);
          }
          throw re;
        }
      }
      if (e instanceof CortexRefusedError) {
        await this.store.delete(runId);
        throw new RunRevokedError(runId, e.code);
      }
      // Cortex кратко недоступен: пока текущий токен действует, работаем по нему (спека «Продление токена»).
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
