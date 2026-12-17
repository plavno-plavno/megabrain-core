import {
  AgentInfo,
  AgentVersionResponse,
  AvailableAgents,
  CORTEX_INTERNAL_PREFIX,
  CortexError,
  DEFAULT_TENANT_CONTEXT_POLICY,
  PermissionsResponse,
  ReportUsageResponse,
  TokenResponse,
  UserContacts,
  MailboxToken,
  PhoneVerification,
  InternalDepartmentsResponse,
  InternalEmbeddingConfig,
  InternalRerankerConfig,
  InternalSpaceInfo,
  InternalSpaceMember,
  InternalUserSpaces,
  TenantContextPolicy,
  type AuthorizeRunRequest,
  type CortexErrorCode,
  type QuotaExceededDetail,
  type ReportUsageRequest,
} from "@megabrain/contracts/cortex";
import type { z } from "zod";

/** Cortex returned a denial: authorization decision, retrying is pointless. */
export class CortexRefusedError extends Error {
  constructor(
    readonly code: CortexErrorCode,
    readonly status: number,
    message: string,
    readonly quota?: QuotaExceededDetail,
  ) {
    super(message);
    this.name = "CortexRefusedError";
  }
}

/** Cortex is unavailable (network, timeout, 5xx): transient condition. */
export class CortexUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CortexUnavailableError";
  }
}

export interface CortexClientOptions {
  readonly baseUrl: string;
  readonly technicalToken: string;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}

/** Internal cortex API client for runtime (`docs/contracts/cortex.md`). */
export class CortexClient {
  private readonly f: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly opts: CortexClientOptions) {
    this.f = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 5_000;
  }

  getAgent(agentId: string): Promise<AgentInfo> {
    return this.call("GET", `/agents/${encodeURIComponent(agentId)}`, AgentInfo);
  }

  getAgentVersion(agentId: string, version: number): Promise<AgentVersionResponse> {
    return this.call("GET", `/agents/${encodeURIComponent(agentId)}/versions/${version}`, AgentVersionResponse);
  }

  listAvailableAgents(userId: string): Promise<AvailableAgents> {
    return this.call("GET", `/users/${encodeURIComponent(userId)}/agents`, AvailableAgents);
  }

  getContacts(userId: string): Promise<UserContacts> {
    return this.call("GET", `/users/${encodeURIComponent(userId)}/contacts`, UserContacts);
  }

  /** Access token for the user's connected mailbox (Gmail or Outlook). */
  getMailboxToken(userId: string): Promise<MailboxToken> {
    return this.call("GET", `/users/${encodeURIComponent(userId)}/mailbox-token`, MailboxToken);
  }

  /** Phone number and verification code for WhatsApp delivery. */
  getPhoneVerification(userId: string, verificationId: string): Promise<PhoneVerification> {
    return this.call("GET", `/users/${encodeURIComponent(userId)}/phone-verifications/${encodeURIComponent(verificationId)}`, PhoneVerification);
  }

  authorizeRun(req: AuthorizeRunRequest): Promise<TokenResponse> {
    return this.call("POST", "/runs", TokenResponse, req);
  }

  renewRun(runId: string, token: string): Promise<TokenResponse> {
    return this.call("POST", `/runs/${encodeURIComponent(runId)}/renew`, TokenResponse, { token });
  }

  upgradeRun(runId: string, token: string, version: number): Promise<TokenResponse> {
    return this.call("POST", `/runs/${encodeURIComponent(runId)}/upgrade`, TokenResponse, { token, version });
  }

  getPermissions(runId: string, hash: string): Promise<PermissionsResponse> {
    return this.call("GET", `/runs/${encodeURIComponent(runId)}/permissions?hash=${encodeURIComponent(hash)}`, PermissionsResponse);
  }

  reportUsage(runId: string, req: ReportUsageRequest): Promise<ReportUsageResponse> {
    return this.call("POST", `/runs/${encodeURIComponent(runId)}/usage`, ReportUsageResponse, req);
  }

  getSpace(spaceId: string): Promise<InternalSpaceInfo> {
    return this.call("GET", `/spaces/${encodeURIComponent(spaceId)}`, InternalSpaceInfo);
  }

  getSpaceMember(spaceId: string, userId: string): Promise<InternalSpaceMember> {
    return this.call("GET", `/spaces/${encodeURIComponent(spaceId)}/members/${encodeURIComponent(userId)}`, InternalSpaceMember);
  }

  listUserSpaces(userId: string): Promise<InternalUserSpaces> {
    return this.call("GET", `/users/${encodeURIComponent(userId)}/spaces`, InternalUserSpaces);
  }

  /**
   * Fetches global embedding model configuration (`GET /internal/v1/llm-connections/embedding`).
   * Older Cortex installations without the endpoint return 404 → treated as `{ enabled: false }`.
   */
  async getEmbeddingConfig(): Promise<InternalEmbeddingConfig> {
    try {
      return await this.call("GET", "/llm-connections/embedding", InternalEmbeddingConfig);
    } catch (e) {
      if (e instanceof CortexRefusedError && e.status === 404) {
        return {
          enabled: false,
          generation: 0,
          batchSize: 32,
        };
      }
      throw e;
    }
  }

  /**
   * Fetches optional reranker model configuration (`GET /internal/v1/llm-connections/reranker`).
   * Older Cortex installations without the endpoint return 404 → treated as `{ enabled: false }`.
   */
  async getRerankerConfig(): Promise<InternalRerankerConfig> {
    try {
      return await this.call("GET", "/llm-connections/reranker", InternalRerankerConfig);
    } catch (e) {
      if (e instanceof CortexRefusedError && e.status === 404) {
        return { enabled: false, topN: 25 };
      }
      throw e;
    }
  }

  /**
   * Fetches active department metadata (`GET /internal/v1/departments`) for human-readable context chip labels.
   * Older Cortex installations without the endpoint return 404 → treated as empty list.
   */
  async listDepartments(): Promise<InternalDepartmentsResponse> {
    try {
      return await this.call("GET", "/departments", InternalDepartmentsResponse);
    } catch (e) {
      if (e instanceof CortexRefusedError && e.status === 404) {
        return { departments: [] };
      }
      throw e;
    }
  }

  /**
   * Fetches tenant context governance policy (`GET /internal/v1/policy/context`).
   * Older Cortex installations without the endpoint return 404 → safe defaults.
   */
  async getContextPolicy(): Promise<TenantContextPolicy> {
    try {
      return await this.call("GET", "/policy/context", TenantContextPolicy);
    } catch (e) {
      if (e instanceof CortexRefusedError && e.status === 404) {
        return { ...DEFAULT_TENANT_CONTEXT_POLICY };
      }
      throw e;
    }
  }

  private async call<S extends z.ZodType>(method: "GET" | "POST", path: string, schema: S, body?: unknown): Promise<z.infer<S>> {
    let res: Response;
    try {
      res = await this.f(`${this.opts.baseUrl}${CORTEX_INTERNAL_PREFIX}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.opts.technicalToken}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new CortexUnavailableError(`cortex ${method} ${path}: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (res.status >= 500) throw new CortexUnavailableError(`cortex ${method} ${path}: HTTP ${res.status}`);
    const text = await res.text();
    const json: unknown = text ? JSON.parse(text) : null;
    if (!res.ok) {
      const err = CortexError.safeParse(json);
      if (!err.success) throw new CortexUnavailableError(`cortex ${method} ${path}: HTTP ${res.status} without error body`);
      throw new CortexRefusedError(err.data.code, res.status, err.data.message, err.data.quota);
    }
    return schema.parse(json) as z.infer<S>;
  }
}
