import { createResponsePreferences } from "./response-preferences.js";
import { workspaceApi } from "./workspace-api.js";
import { workspaceThreads } from "./workspace-threads.js";
import { externalChatCall, externalChatEnabled } from "@megabrain/space";
import { startTaskEvents } from "./task-events.js";
import { createDeepSeek } from "@ai-sdk/deepseek";
import { Client, Connection } from "@temporalio/client";
import { NativeConnection, Worker } from "@temporalio/worker";
import { Redis } from "ioredis";
import {
  AiSdkModelPort,
  Bindings,
  recurringActivities,
  recurringTools,workspaceTools,
  contextQueryTool,
  contextTools,
  createContextRetrievalActivity,
  createEmbedActivities,
  createModelActivities,
  createProvisioningActivities,
  createRunActivities,
  createSpaceThreadActivities,
  createStreamActivities,
  createThreadSummaryActivities,
  createThreadParticipation,
  createToolActivities,
  deviceTools,
  docCreateTool,
  docEditTool,
  docParseTool,
  docReadTool,
  blobDocumentSource,
  DEFAULT_SINGLEFLIGHT_CACHE_TTL_MS,
  EmbeddingClient,
  imageAnalyzeTool,
  listAgentsTool,
  loadEmbeddingEnvFallback,
  loadRerankerEnvFallback,
  RerankerClient,
  selectSummaryModelRefs,
  selectVisionModelRefs,
  SingleflightTtlCache,
  spaceImageSource,
  specAllowedAgents,
  type AgentContext,
  type EmbeddingEnvFallback,
  type RerankerEnvFallback,
  type SummaryModelTarget,
  type ToolDescriptor,
  type VisionModelTarget,
  type VlmUsageReporter,
  mcpTool,
  runAgentTool,
  S3BlobStore,
  SpaceClient,
  SpecRepository,
  skillLoadTool,
  spaceTools,
  uploadFlow,
  streamDeltaSink,
  VaultSecretReader,
  webFetchTool,
  createWebTools,
  type WebConfig,
  createNotifyActivities,
  createWatchActivities,
  DomainRateLimiter,
  emailChannel,
  watchTools,
  whatsappChannel,
  whatsappCodeSender,
  mailboxSender,
  type CreateSpace,
  type LanguageModelResolver,
  createLlmResolver,
  createSandboxManager,
  ModelError,
  pageCreateTool,
  pageReviewTool,
  pageSandboxTools,
  RedisPageSessionStore,
  type SandboxManager,
  type ToolHandler,
} from "@megabrain/activities";
import type { WatchQuotas } from "@megabrain/contracts";
import { CortexClient, PermissionCache, TokenVerifier, type TokenStore } from "@megabrain/auth";
import {
  ContextDb,
  createPgPool,
  ObjectStore,
  PostgresContextStore,
  PostgresThreadStateStore,
  PostgresWorkspaceSearchStore,
  type ContextIndexProfile,
  type ContextStore,
} from "@megabrain/space";
import {
  DeviceBridge,
  PresenceRegistry,
  RedisStreamPort,
  type SpaceActivityBus,
  type ThreadStatePort,
  type WorkspaceSearchStore,
} from "@megabrain/stream";
import { createHistoryWriter } from "./thread-history.js";
import { threadSnapshotQuery, toolTaskQueue, workflowsPath } from "@megabrain/workflows";
import { chatIndexActivity } from "./chat-index.js";
import { kafkaSender, startAgentEventsRelay } from "./agent-events-relay.js";
import {
  createContextIngestActivities,
  createContextVisionActivities,
  createThreadSummarySpaceActivities,
} from "./context-ingest.js";
import { syncDbCatalogForConnection, type SyncDbCatalogInput } from "./db-catalog-ingest.js";
import { createWorkflowWorker } from "./create-worker.js";
import { DEPLOYMENTS } from "./deployments.js";

export interface RuntimeConfig {
  readonly temporalAddress: string;
  readonly namespace: string;
  readonly buildId: string;
  readonly redisUrl: string;
  readonly cortexUrl: string;
  readonly cortexToken: string;
  /** `prefix` — key prefix for texts (defaults to `platform/`, as written by cortex); tests set their own to avoid touching staging. */
  readonly s3: { readonly endpoint: string; readonly bucket: string; readonly accessKeyId: string; readonly secretAccessKey: string; readonly prefix?: string };
  readonly vault: { readonly address: string; readonly token: string };
  readonly deepseek?: { readonly apiKey: string; readonly baseUrl?: string };
  readonly egressProxy?: string;
  readonly web?: Pick<WebConfig, "provider" | "indexPath" | "tavilyKey">;
  /** MCP connections served by `mcp` queue workers. */
  readonly mcpConnections: readonly string[];
  readonly taskSources?: string;
  /** Dev stack consumes Cortex events separately and does not run the agent relay. */
  readonly taskEventBrokers?: readonly string[];
  /** Space service URL; without it, space tools and attachments are unavailable. */
  readonly spaceUrl?: string;
  /** PostgreSQL connection URL for Space projections (`thread_index`, `search_documents`). */
  readonly spaceDbUrl?: string;
  /** Optional dedicated Context DB URL (`MB_CONTEXT_DB`); defaults to `spaceDbUrl`. */
  readonly contextDbUrl?: string;
  readonly contextDbReadUrl?: string;
  readonly contextDbPoolMax?: number;
  readonly contextSearchTimeoutMs?: number;
  readonly contextIndexProfile?: ContextIndexProfile;
  readonly contextStore?: ContextStore;
  readonly embeddingFallback?: EmbeddingEnvFallback;
  readonly rerankerFallback?: RerankerEnvFallback;
  readonly technicalToken?: string;
  /** Workflow queues; tests use separate ones to avoid interfering with other staging workers. */
  readonly harnessTaskQueue?: string;
  readonly farmTaskQueue?: string;
  /** Tenant SMTP for email notifications. */
  readonly smtp?: { readonly host: string; readonly port: number; readonly from: string; readonly secure?: boolean; readonly user?: string; readonly pass?: string };
  /** WhatsApp Business Platform: shared installation account; token is in the secret store. */
  readonly whatsapp?: { readonly phoneNumberId: string; readonly tokenSecretPath: string; readonly template: { readonly name: string; readonly language: string }; readonly codeTemplate?: { readonly name: string; readonly language: string }; readonly baseUrl?: string };
  /** Gmail API and Microsoft Graph URLs — for staging and tests. */
  readonly mailboxApi?: { readonly gmailBaseUrl?: string; readonly graphBaseUrl?: string };
  /** Redpanda brokers: without them, mb.agent.events accumulate in the Redis outbox queue. */
  readonly kafkaBrokers?: readonly string[];
  /** Event outbox queue key; tests use a separate one. */
  readonly agentEventsOutbox?: string;
  /** Shared request rate limit per domain across all watches; defaults to 10 per minute. */
  readonly domainRateLimit?: { readonly max: number; readonly windowMs: number };
  /** Watch quotas per role; defaults to DEFAULT_WATCH_QUOTAS. */
  readonly watchQuotas?: WatchQuotas;
  /** Model for evaluating watch conditions. */
  readonly watchModel?: { readonly provider: string; readonly id: string };
  /** Image recognition model for `image.analyze` and `page.review` (defaults to an open `armada` connection). */
  readonly visionModel?: { readonly provider: string; readonly id: string };
  /** Page sandbox manager settings (`tools-sandbox` queue). */
  readonly sandbox?: {
    readonly mode?: "process" | "container";
    readonly maxConcurrent?: number;
    readonly image?: string;
    readonly runtime?: string;
    readonly sandboxDir?: string;
    readonly runScript?: string;
  };
  /** What the process executes; defaults to harness, farm, tools (design: harness, farm, tools, sandbox scale independently). */
  readonly roles?: readonly ("harness" | "farm" | "tools" | "sandbox")[];
  readonly threadState?: ThreadStatePort;
  readonly workspaceSearch?: WorkspaceSearchStore;
  readonly spaceActivity?: SpaceActivityBus;
  /** Without worker versioning (single-deployment tests). */
  readonly unversioned?: boolean;
  /**
   * How many workflows to keep in the worker cache (risk 9). Sleeping workflows beyond the cache are evicted and
   * replayed from history on wake-up; without a limit, thousands of sleeping harnesses exhaust workflow thread memory.
   */
  readonly maxCachedWorkflows?: number;
}

/** Default cache limit: ~1 MB per workflow, fits within the default Node heap. */
export const DEFAULT_MAX_CACHED_WORKFLOWS = 1000;

export interface RuntimeOverrides {
  readonly modelResolver?: LanguageModelResolver;
  readonly createSpace?: CreateSpace;
  readonly extraHandlers?: readonly ToolHandler[];
  /** Page fetching; in tests, local addresses are allowed. */
  readonly webFetch?: ToolHandler;
  /** Override sandbox manager (e.g. custom process dir or mock in tests). */
  readonly sandboxManager?: SandboxManager;
  /** Override vision model resolver (for `image.analyze` and `page.review` in tests). */
  readonly visionModelsResolver?: () => Promise<readonly VisionModelTarget[]>;
}

/** Authority tokens in Redis: shared cache across workers of all processes (design, decision 8). */
const TOKEN_RETENTION_MS = 30 * 24 * 60 * 60_000;

class RedisTokenStore implements TokenStore {
  constructor(private readonly redis: Redis) {}
  get(runId: string) {
    return this.redis.get(`mb:run-token:${runId}`).then((v) => v ?? undefined);
  }
  async set(runId: string, token: string, ttlMs: number) {
    // Token is kept while the run is active (removed by `forget`), not until expiry: an idle harness without it
    // cannot renew permissions. Expiry is only garbage collection for crashed runs.
    await this.redis.set(`mb:run-token:${runId}`, token, "PX", Math.max(ttlMs + 60 * 60_000, TOKEN_RETENTION_MS));
  }
  async delete(runId: string) {
    await this.redis.del(`mb:run-token:${runId}`);
  }
}

export interface Runtime {
  readonly client: Client;
  readonly workers: readonly Worker[];
  readonly stream: RedisStreamPort;
  readonly presence: PresenceRegistry;
  readonly bridge: DeviceBridge;
  readonly redis: Redis;
  readonly cortex: CortexClient;
  /** Run authority tokens (shared Redis cache): the gateway reads the harness token for owner files. */
  readonly permissions: PermissionCache;
  readonly threadState?: ThreadStatePort;
  readonly workspaceSearch?: WorkspaceSearchStore;
  readonly contextStore?: ContextStore;
  readonly embeddingClient: EmbeddingClient;
  readonly rerankerClient: RerankerClient;
  /** Resolves human-readable department names (`deptId -> name`) with 30s TTL caching. */
  resolveDepartmentNames(): Promise<ReadonlyMap<number, string>>;
  invalidateDepartmentsCache(): void;
  /** Invalidates 30s singleflight caches (`instructions`, `engines`, `connections`, `mcp.listTools`) on `mb.cortex.events`. */
  invalidateRuntimeCaches(ev?: RuntimeCacheInvalidationEvent): void;
  /** Syncs `mb_context.db_catalog_entries` on `connection.catalog_changed` / `connection.closed`. */
  syncDbCatalog(input: SyncDbCatalogInput): Promise<void>;
  /** Phone verification code and test notification — driven by cortex events. */
  readonly notifications: {
    sendPhoneCode(tenant: string, userId: string, verificationId: string): Promise<void>;
    sendTest(tenant: string, userId: string, eventId: string): Promise<void>;
  };
  run(): Promise<void>;
  shutdown(): Promise<void>;
}

export interface SharedRuntimeStores {
  readonly spaceObjects: ObjectStore;
  readonly blobs: S3BlobStore;
  readonly sharedSpacePool?: ReturnType<typeof createPgPool>;
  readonly threadState?: ThreadStatePort;
  readonly workspaceSearch?: WorkspaceSearchStore;
  readonly contextStore?: ContextStore;
  close(): Promise<void>;
}

/**
 * Constructs shared PG & S3 clients for a worker process (`perf-commonize-stage-2`, Task 2.4):
 * - Creates 1 shared `S3Client` (inside `ObjectStore`, reused by `S3BlobStore`).
 * - Creates 1 shared `pg.Pool` for `spaceDbUrl`, reused across `PostgresThreadStateStore`,
 *   `PostgresWorkspaceSearchStore`, and Single-DB `ContextDb` (Split-DB `ContextDb` keeps its own pool).
 */
export function createSharedRuntimeStores(
  cfg: Pick<
    RuntimeConfig,
    | "s3"
    | "spaceDbUrl"
    | "contextDbUrl"
    | "contextDbReadUrl"
    | "contextDbPoolMax"
    | "contextSearchTimeoutMs"
    | "contextIndexProfile"
    | "threadState"
    | "workspaceSearch"
    | "contextStore"
  >,
): SharedRuntimeStores {
  const spaceObjects = new ObjectStore({
    bucket: cfg.s3.bucket,
    config: { endpoint: cfg.s3.endpoint, credentials: { accessKeyId: cfg.s3.accessKeyId, secretAccessKey: cfg.s3.secretAccessKey } },
  });
  const blobs = new S3BlobStore({
    bucket: cfg.s3.bucket,
    client: spaceObjects.client,
    ...(cfg.s3.prefix ? { prefix: cfg.s3.prefix } : {}),
  });

  const isSingleDbContext = !cfg.contextDbUrl || cfg.contextDbUrl === cfg.spaceDbUrl;
  const needsSpacePool = Boolean(
    cfg.spaceDbUrl && (!cfg.threadState || !cfg.workspaceSearch || (!cfg.contextStore && isSingleDbContext)),
  );
  const sharedSpacePool = needsSpacePool && cfg.spaceDbUrl ? createPgPool(cfg.spaceDbUrl, cfg.contextDbPoolMax ?? 10) : undefined;

  const ownedThreadState = !cfg.threadState && sharedSpacePool ? new PostgresThreadStateStore(sharedSpacePool) : undefined;
  const ownedWorkspaceSearch = !cfg.workspaceSearch && sharedSpacePool ? new PostgresWorkspaceSearchStore(sharedSpacePool) : undefined;
  const threadState = cfg.threadState ?? ownedThreadState;
  const workspaceSearch = cfg.workspaceSearch ?? ownedWorkspaceSearch;

  const effectiveContextDbUrl = cfg.contextDbUrl ?? cfg.spaceDbUrl;
  const ownedContextStore =
    !cfg.contextStore && effectiveContextDbUrl
      ? new PostgresContextStore(
          new ContextDb({
            ...(isSingleDbContext && sharedSpacePool ? { writePool: sharedSpacePool } : { writeUrl: effectiveContextDbUrl }),
            ...(cfg.contextDbReadUrl && cfg.contextDbReadUrl !== effectiveContextDbUrl ? { readUrl: cfg.contextDbReadUrl } : {}),
            ...(cfg.contextDbPoolMax ? { poolMax: cfg.contextDbPoolMax } : {}),
            ...(cfg.contextSearchTimeoutMs ? { searchTimeoutMs: cfg.contextSearchTimeoutMs } : {}),
            ...(cfg.contextIndexProfile ? { indexProfile: cfg.contextIndexProfile } : {}),
            onWarning: (msg) => console.warn(`[context-db] ${msg}`),
          }),
          workspaceSearch,
        )
      : undefined;
  const contextStore = cfg.contextStore ?? ownedContextStore;

  return {
    spaceObjects,
    blobs,
    ...(sharedSpacePool ? { sharedSpacePool } : {}),
    ...(threadState ? { threadState } : {}),
    ...(workspaceSearch ? { workspaceSearch } : {}),
    ...(contextStore ? { contextStore } : {}),
    async close() {
      await ownedThreadState?.close();
      await ownedWorkspaceSearch?.close();
      await ownedContextStore?.close();
      await sharedSpacePool?.end();
      spaceObjects.client.destroy();
    },
  };
}

export interface RuntimeCacheInvalidationEvent {
  readonly type: string;
  readonly connectionId?: string;
  readonly agentId?: string;
}

export interface RuntimeCortexCaches {
  readonly instructionsCache: SingleflightTtlCache<string, AgentContext>;
  readonly mcpCatalogCache: SingleflightTtlCache<string, Record<string, ToolDescriptor>>;
  getHarnessEngines(signal: AbortSignal): Promise<Awaited<ReturnType<typeof fetchHarnessEngines>>>;
  getLlmConnections(): Promise<Awaited<ReturnType<typeof fetchLlmConnections>>>;
  getConnection(connectionId: string): Promise<Awaited<ReturnType<typeof fetchConnection>>>;
  invalidate(ev?: RuntimeCacheInvalidationEvent): void;
}

/**
 * 30-second singleflight TTL caches for Cortex & MCP runtime lookups (`perf-commonize-stage-2`, Task 3.3):
 * `instructions`, `engines`, `connections`, `llm-connections`, and `mcp.listTools`, invalidated on `mb.cortex.events`.
 */
export function createRuntimeCortexCaches(
  cfg: Pick<RuntimeConfig, "cortexUrl" | "cortexToken">,
  opts?: {
    readonly ttlMs?: number;
    readonly now?: () => number;
    readonly loadHarnessEngines?: (signal: AbortSignal) => Promise<Awaited<ReturnType<typeof fetchHarnessEngines>>>;
    readonly loadLlmConnections?: () => Promise<Awaited<ReturnType<typeof fetchLlmConnections>>>;
    readonly loadConnection?: (connectionId: string) => Promise<Awaited<ReturnType<typeof fetchConnection>>>;
  },
): RuntimeCortexCaches {
  const ttlMs = opts?.ttlMs ?? DEFAULT_SINGLEFLIGHT_CACHE_TTL_MS;
  const now = opts?.now ?? Date.now;
  const loadEngines = opts?.loadHarnessEngines ?? ((sig: AbortSignal) => fetchHarnessEngines(cfg, sig));
  const loadLlmConns = opts?.loadLlmConnections ?? (() => fetchLlmConnections(cfg));
  const loadConn = opts?.loadConnection ?? ((id: string) => fetchConnection(cfg, id));

  const enginesCache = new SingleflightTtlCache<"engines", Awaited<ReturnType<typeof fetchHarnessEngines>>>(ttlMs, now);
  const llmConnectionsCache = new SingleflightTtlCache<"llm", Awaited<ReturnType<typeof fetchLlmConnections>>>(ttlMs, now);
  const connectionsCache = new SingleflightTtlCache<string, Awaited<ReturnType<typeof fetchConnection>>>(ttlMs, now);
  const instructionsCache = new SingleflightTtlCache<string, AgentContext>(ttlMs, now);
  const mcpCatalogCache = new SingleflightTtlCache<string, Record<string, ToolDescriptor>>(ttlMs, now);

  return {
    instructionsCache,
    mcpCatalogCache,
    getHarnessEngines(signal: AbortSignal) {
      if (signal.aborted) return Promise.reject(signal.reason ?? new Error("aborted"));
      return enginesCache.getOrLoad("engines", () => loadEngines(AbortSignal.timeout(5_000)));
    },
    getLlmConnections() {
      return llmConnectionsCache.getOrLoad("llm", () => loadLlmConns());
    },
    getConnection(connectionId: string) {
      return connectionsCache.getOrLoad(connectionId, () => loadConn(connectionId));
    },
    invalidate(ev?: RuntimeCacheInvalidationEvent) {
      if (!ev) {
        enginesCache.invalidate();
        llmConnectionsCache.invalidate();
        connectionsCache.invalidate();
        instructionsCache.invalidate();
        mcpCatalogCache.invalidate();
        return;
      }
      if (ev.type.startsWith("connection.")) {
        enginesCache.invalidate();
        llmConnectionsCache.invalidate();
        if (ev.connectionId) {
          connectionsCache.invalidate(ev.connectionId);
          mcpCatalogCache.invalidate(ev.connectionId);
        } else {
          connectionsCache.invalidate();
          mcpCatalogCache.invalidate();
        }
        return;
      }
      if (ev.type.startsWith("agent.")) {
        if (ev.agentId) {
          instructionsCache.invalidateWhere((key) => key.startsWith(`${ev.agentId}@`));
        } else {
          instructionsCache.invalidate();
        }
        return;
      }
      enginesCache.invalidate();
      llmConnectionsCache.invalidate();
      connectionsCache.invalidate();
      instructionsCache.invalidate();
      mcpCatalogCache.invalidate();
    },
  };
}

/** Assembles the execution plane: harness and farm workflows, all tool queues, shared stores. */
export async function createRuntime(cfg: RuntimeConfig, o: RuntimeOverrides = {}): Promise<Runtime> {
  const native = await NativeConnection.connect({ address: cfg.temporalAddress });
  const client = new Client({ connection: await Connection.connect({ address: cfg.temporalAddress }), namespace: cfg.namespace });
  const redis = new Redis(cfg.redisUrl);
  const stream = new RedisStreamPort({ redis });
  const presence = new PresenceRegistry(redis);
  const bridge = new DeviceBridge(redis);
  const cortex = new CortexClient({ baseUrl: cfg.cortexUrl, technicalToken: cfg.cortexToken });
  const permissions = new PermissionCache({ cortex, verifier: new TokenVerifier({ cortexUrl: cfg.cortexUrl }), store: new RedisTokenStore(redis) });
  const specs = new SpecRepository(cortex);
  const sharedStores = createSharedRuntimeStores(cfg);
  const { blobs, spaceObjects, threadState, workspaceSearch, contextStore } = sharedStores;
  const runtimeCaches = createRuntimeCortexCaches(cfg);
  const secrets = new VaultSecretReader({ address: cfg.vault.address, token: cfg.vault.token });
  const mcp = cfg.mcpConnections.map((id) =>
    mcpTool({ connectionId: id, connections: (c) => runtimeCaches.getConnection(c), secrets }),
  );
  const harnessTaskQueue = cfg.harnessTaskQueue ?? DEPLOYMENTS.harness.taskQueue;
  const farmTaskQueue = cfg.farmTaskQueue ?? DEPLOYMENTS.farm.taskQueue;

  // Agent model comes from LLM connections in cortex system settings (`model.provider` = connection ID);
  // DeepSeek from worker env is a fallback for a provider missing from settings.
  const modelResolver: LanguageModelResolver =
    o.modelResolver ??
    (() => {
      const ds = cfg.deepseek
        ? createDeepSeek({ apiKey: cfg.deepseek.apiKey, baseURL: `${cfg.deepseek.baseUrl ?? "https://api.deepseek.com"}/v1` })
        : null;
      return createLlmResolver({
        connections: () => runtimeCaches.getLlmConnections(),
        secrets,
        fallback: (ref) => {
          if (!ds) throw new ModelError(`LLM connection "${ref.provider}" is not configured and no fallback model provider is set`, false);
          return ds(ref.id);
        },
      });
    })();

  const space = cfg.spaceUrl ? new SpaceClient(cfg.spaceUrl, permissions) : undefined;
  const uploads = space ? uploadFlow({ space, redis }) : undefined;
  const grant = space
    ? async (ownerRunId: string, childRunId: string, resource: string, expiresAt: string) => {
        await space.call(ownerRunId, "POST", "/v1/grants", { runId: childRunId, resource, expiresAt });
      }
    : undefined;
  const webFetch = o.webFetch ?? webFetchTool(cfg.egressProxy ? { proxyUrl: cfg.egressProxy } : {});
  const web = createWebTools({
    ...cfg.web, proxyUrl: cfg.egressProxy,
    deepseekKey: async () => {
      const c = (await runtimeCaches.getLlmConnections()).find(x => x.id === "deepseek" && x.kind === "deepseek");
      return c?.status === "open" && c.auth.mode === "api_key" ? secrets.read(c.auth.secretRef) : undefined;
    },
  }, o.webFetch);
  const watchModel = cfg.watchModel ?? { provider: "deepseek", id: "deepseek-chat" };
  const resolveVisionModels =
    o.visionModelsResolver ??
    (async (): Promise<readonly VisionModelTarget[]> => {
      const connections = await runtimeCaches.getLlmConnections().catch(() => []);
      const refs = selectVisionModelRefs(connections, cfg.visionModel);
      const resolved: VisionModelTarget[] = [];
      let firstError: unknown;
      for (const ref of refs) {
        try {
          resolved.push({ model: await modelResolver(ref), ref });
        } catch (e) {
          firstError ??= e;
        }
      }
      if (resolved.length === 0) throw firstError ?? new ModelError("no vision model is configured", false);
      return resolved;
    });
  const reportToolUsage: VlmUsageReporter = async (runId, req) => {
    await cortex.reportUsage(runId, req).catch(() => undefined);
  };
  const pageSessions = new RedisPageSessionStore(redis);
  const sandboxManager: SandboxManager =
    o.sandboxManager ??
    createSandboxManager({
      mode: cfg.sandbox?.mode ?? "process",
      ...(cfg.sandbox?.maxConcurrent !== undefined ? { maxConcurrent: cfg.sandbox.maxConcurrent } : {}),
      ...(cfg.sandbox?.image ? { image: cfg.sandbox.image } : {}),
      ...(cfg.sandbox?.runtime ? { runtime: cfg.sandbox.runtime } : {}),
      ...(cfg.sandbox?.sandboxDir ? { sandboxDir: cfg.sandbox.sandboxDir } : {}),
      ...(cfg.sandbox?.runScript ? { runScript: cfg.sandbox.runScript } : {}),
    });
  const modelPort = new AiSdkModelPort(modelResolver);
  const recurring = {
    ...(externalChatEnabled() ? {telegram: externalChatCall} : {}),
    blobs,
    client, queue: harnessTaskQueue, permissions, specs, cortex, model: modelPort,
    bindings: Bindings.parse(JSON.parse(cfg.taskSources ?? "{}")),
    execute: (input: Parameters<typeof tools.executeTool>[0]) => tools.executeTool(input),
    notify: (input: Parameters<typeof notifyActivities.notifyOwner>[0]) => notifyActivities.notifyOwner(input),
    async registry(path: string, data: unknown) {
      const res = await fetch(cfg.cortexUrl + "/internal/v1/tasks/" + path, {
        method: "POST", signal: AbortSignal.timeout(10000),
        headers: { authorization: "Bearer " + cfg.cortexToken, "content-type": "application/json" },
        body: JSON.stringify(data),
      });
      if (!res.ok) throw new Error("task registry HTTP " + res.status);
      return res.json();
    },
  };
  const handlers: ToolHandler[] = [
    ...recurringTools(recurring),
    ...workspaceTools({permissions,request:workspaceApi(cfg),threads:workspaceThreads(client,cortex,harnessTaskQueue,threadState,workspaceSearch,cfg.spaceActivity)}),
    web.page,
    web.search,
    ...watchTools({ client, webFetch, taskQueue: harnessTaskQueue, model: watchModel, channels: cfg.whatsapp ? ["email", "whatsapp"] : ["email"], ...(cfg.watchQuotas ? { quotas: cfg.watchQuotas } : {}) }),
    docParseTool(blobDocumentSource(blobs)),
    skillLoadTool({ specs, blobs, permissions }),
    listAgentsTool(cortex, specAllowedAgents({ specs, permissions })),
    runAgentTool({ client, cortex, permissions, farmTaskQueue, allowedAgents: specAllowedAgents({ specs, permissions }), ...(grant ? { grant } : {}) }),
    pageCreateTool({
      client,
      cortex,
      permissions,
      farmTaskQueue,
      sessions: pageSessions,
      sandbox: sandboxManager,
      stream,
      ...(cfg.spaceUrl ? { spaceUrl: cfg.spaceUrl } : {}),
      ...(cfg.technicalToken ? { technicalToken: cfg.technicalToken } : {}),
    }),
    pageReviewTool({
      blobs,
      sessions: pageSessions,
      sandbox: sandboxManager,
      resolveModels: resolveVisionModels,
      reportUsage: reportToolUsage,
      stream,
    }),
    ...(space
      ? [
          ...spaceTools(space),
          ...contextTools(space),
          contextQueryTool({ space }),
          docCreateTool({ space, visualQa: { resolveVisionModels, reportUsage: reportToolUsage } }),
          docReadTool({ space }),
          docEditTool({ space, visualQa: { resolveVisionModels, reportUsage: reportToolUsage } }),
          imageAnalyzeTool({ source: spaceImageSource(space), resolveModels: resolveVisionModels, reportUsage: reportToolUsage }),
          ...pageSandboxTools({ sandbox: sandboxManager, sessions: pageSessions, blobs, space, stream }),
        ]
      : []),
    ...mcp,
    ...deviceTools({
      bridge,
      presence,
      ...(uploads ? { prepareArgs: async (tool, args, ctx) => (tool === "fs.upload" ? uploads.prepareArgs(args, ctx) : args) } : {}),
    }),
    ...(o.extraHandlers ?? []),
  ];
  const tools = createToolActivities({
    handlers, permissions, blobs,
    async canApprove(spaceId, userId) {
      const member = await cortex.getSpaceMember(spaceId, userId);
      return member.spaceId === spaceId && member.userId === userId && ["editor","owner"].includes(member.role);
    },
    async claimTeamWrite(key, runId) {
      // Keep ownership for this batch across retries, worker restarts and late sibling calls.
      return (await redis.set(key, runId, "EX", 86400, "NX")) === "OK" || (await redis.get(key)) === runId;
    },
  });
  const createSpace: CreateSpace =
    o.createSpace ??
    (async (tenant, userId, quotas) => {
      if (!cfg.spaceUrl || !cfg.technicalToken) return { created: false };
      const res = await fetch(`${cfg.spaceUrl}/v1/spaces`, {
        method: "POST",
        headers: { authorization: `Bearer ${cfg.technicalToken}`, "content-type": "application/json" },
        body: JSON.stringify({ tenant, user: userId, ...(quotas ? { quotaBytes: quotas.spaceBytes } : {}) }),
      });
      if (!res.ok) throw new Error(`space: HTTP ${res.status}`);
      return (await res.json()) as { created: boolean };
    });
  const smtp = cfg.smtp ?? { host: "127.0.0.1", port: 25, from: "meridian0@localhost" };
  const notifyActivities = createNotifyActivities({
    stream,
    presence,
    cortex,
    redis,
    email: emailChannel({ host: smtp.host, port: smtp.port, from: smtp.from, ...(smtp.secure !== undefined ? { secure: smtp.secure } : {}), ...(smtp.user && smtp.pass ? { auth: { user: smtp.user, pass: smtp.pass } } : {}) }),
    ...(cfg.whatsapp
      ? {
          whatsapp: whatsappChannel({
            phoneNumberId: cfg.whatsapp.phoneNumberId,
            template: cfg.whatsapp.template,
            ...(cfg.whatsapp.baseUrl ? { baseUrl: cfg.whatsapp.baseUrl } : {}),
            token: () => secrets.read(cfg.whatsapp?.tokenSecretPath as string),
          }),
          phoneCode: whatsappCodeSender({
            phoneNumberId: cfg.whatsapp.phoneNumberId,
            template: cfg.whatsapp.codeTemplate ?? { name: "megabrain_verification_code", language: cfg.whatsapp.template.language },
            ...(cfg.whatsapp.baseUrl ? { baseUrl: cfg.whatsapp.baseUrl } : {}),
            token: () => secrets.read(cfg.whatsapp?.tokenSecretPath as string),
          }),
        }
      : {}),
    mailbox: mailboxSender({ ...cfg.mailboxApi }),
  });

  const embeddingClient = new EmbeddingClient({
    getConfig: () => cortex.getEmbeddingConfig(),
    secrets,
    ...(cfg.embeddingFallback ?? loadEmbeddingEnvFallback() ? { envFallback: cfg.embeddingFallback ?? loadEmbeddingEnvFallback() } : {}),
  });
  const rerankerFallback = cfg.rerankerFallback ?? loadRerankerEnvFallback();
  const rerankerClient = new RerankerClient({
    getConfig: () => cortex.getRerankerConfig(),
    secrets,
    ...(rerankerFallback ? { envFallback: rerankerFallback } : {}),
    onWarning: (msg) => console.warn(`[reranker] ${msg}`),
  });
  let deptCache: { at: number; map: ReadonlyMap<number, string> } | null = null;
  let deptLoading: Promise<ReadonlyMap<number, string>> | null = null;
  const resolveDepartmentNames = async (): Promise<ReadonlyMap<number, string>> => {
    if (deptCache && Date.now() - deptCache.at < 30_000) return deptCache.map;
    deptLoading ??= cortex
      .listDepartments()
      .then((res) => {
        const map = new Map<number, string>();
        for (const d of res.departments) map.set(d.id, d.name);
        deptCache = { at: Date.now(), map };
        return map;
      })
      .catch(() => deptCache?.map ?? new Map<number, string>())
      .finally(() => {
        deptLoading = null;
      });
    return deptLoading;
  };
  const invalidateDepartmentsCache = (): void => {
    deptCache = null;
  };
  const embedActivities = createEmbedActivities(embeddingClient, spaceObjects);
  const contextIngestActivities = createContextIngestActivities({
    objects: spaceObjects,
    ...(contextStore ? { contextStore } : {}),
    ...(cfg.spaceActivity ? { spaceActivity: cfg.spaceActivity } : {}),
  });
  const contextVisionActivities = createContextVisionActivities({
    objects: spaceObjects,
    resolveVisionModels,
    ...(workspaceSearch ? { workspaceSearch } : {}),
  });
  const resolveSummaryModels = async (): Promise<readonly SummaryModelTarget[]> => {
    const connections = await runtimeCaches.getLlmConnections().catch(() => []);
    const refs = selectSummaryModelRefs(connections, cfg.deepseek ? watchModel : undefined);
    const resolved: SummaryModelTarget[] = [];
    for (const ref of refs) {
      try {
        resolved.push({ model: await modelResolver(ref), ref });
      } catch {
        // Try next available open LLM connection.
      }
    }
    return resolved;
  };
  const threadSummaryLlmActivities = createThreadSummaryActivities({
    resolveSummaryModels,
  });
  const threadSummarySpaceActivities = createThreadSummarySpaceActivities({
    objects: spaceObjects,
    ...(contextStore ? { contextStore } : {}),
  });
  const contextRetrievalActivity = createContextRetrievalActivity(space, permissions);

  const history = createHistoryWriter(threadState, {
    cursor: (key) => stream.lastCursor(key),
    snapshot: (key) => client.connection.withDeadline(Date.now() + 10_000, () =>
      client.workflow.getHandle(key).query(threadSnapshotQuery, { limit: 50 })),
  });

  const systemActivities = {
    ...createRunActivities({
      permissions,
      specs,
      blobs,
      presence,
      cortex,
      imageAnalyze: Boolean(space),
      mcpCatalog: async (conn) => (await mcp.find((m) => m.name === conn)?.listTools()) ?? {},
      instructionsCache: runtimeCaches.instructionsCache,
      mcpCatalogCache: runtimeCaches.mcpCatalogCache,
    }),
    ...createStreamActivities(
      stream,
      { redis, ...(cfg.agentEventsOutbox ? { key: cfg.agentEventsOutbox } : {}) },
      {
        ...(threadState ? { threadState } : {}),
        ...(workspaceSearch ? { workspaceSearch } : {}),
        ...(cfg.spaceActivity ? { spaceActivity: cfg.spaceActivity } : {}),
        presence,
        notifyOwner: notifyActivities.notifyOwner,
        historyChanged: history.changed,
      },
    ),
    ...createProvisioningActivities({ client, cortex, permissions, harnessTaskQueue, createSpace }),
    ...createSpaceThreadActivities({
      client,
      cortex,
      permissions,
      farmTaskQueue,
      ...(cfg.spaceUrl ? { spaceUrl: cfg.spaceUrl } : {}),
      ...(cfg.technicalToken ? { technicalToken: cfg.technicalToken } : {}),
    }),
    ...tools,
    async confirmUpload(input: { runId: string; workflowId: string; toolCallId: string; result: unknown }) {
      if (!uploads) throw new Error("space service is not configured");
      return uploads.confirmUpload({ ...input, result: input.result as { size: number; sha256: string } });
    },
  };

  const participation = createThreadParticipation({ cortex, permissions, specs, port: modelPort, reportRunUsage: systemActivities.reportRunUsage });
  const watchActivities = createWatchActivities({ webFetch, blobs, model: modelPort, limiter: new DomainRateLimiter(redis, cfg.domainRateLimit?.max ?? 10, cfg.domainRateLimit?.windowMs ?? 60_000) });

  const cache = { maxCachedWorkflows: cfg.maxCachedWorkflows ?? DEFAULT_MAX_CACHED_WORKFLOWS };
  const wf = async (role: "harness" | "farm", taskQueue: string) =>
    cfg.unversioned
      ? Worker.create({ connection: native, namespace: cfg.namespace, taskQueue, workflowsPath, ...cache })
      : createWorkflowWorker({ connection: native, namespace: cfg.namespace, role, buildId: cfg.buildId, taskQueue, extra: cache });
  const act = (queue: Parameters<typeof toolTaskQueue>[0], activities: object) =>
    Worker.create({ connection: native, namespace: cfg.namespace, taskQueue: toolTaskQueue(queue), activities });

  const roles = new Set(cfg.roles ?? ["harness", "farm", "tools"]);
  const workers = await Promise.all([
    ...(roles.has("harness") ? [wf("harness", harnessTaskQueue)] : []),
    ...(roles.has("farm") ? [wf("farm", farmTaskQueue)] : []),
    ...(roles.has("tools") ? toolWorkers() : []),
    ...(!roles.has("tools") && roles.has("sandbox") ? [act("sandbox", tools)] : []),
  ]);
  function toolWorkers() {
    return [
      Worker.create({ connection: native, namespace: cfg.namespace, taskQueue: harnessTaskQueue + "-recurring", activities: recurringActivities(recurring) }),
      act("system", systemActivities),
      act("llm", { ...createModelActivities({
        port: modelPort, engines: (signal) => runtimeCaches.getHarnessEngines(signal), sink: streamDeltaSink(stream),
        ...(threadState instanceof PostgresThreadStateStore ? { preferences: createResponsePreferences(threadState.pool, permissions, cortex) } : {}),
        onFirstText: (timing) => console.info("model.first_text", JSON.stringify(timing)),
      }), ...tools, evaluateWatchCondition: watchActivities.evaluateWatchCondition, ...threadSummaryLlmActivities, ...participation }),
      act("mcp", tools),
      act("web-fetch", { ...tools, checkWatchTarget: watchActivities.checkWatchTarget }),
      act("notify", notifyActivities),
      act("docs", { ...tools, ...contextVisionActivities }),
      act("space", { ...tools, indexChat:chatIndexActivity(cfg.namespace,async text=>(await embeddingClient.embedBatch([text]))?.embeddings[0]), ...contextIngestActivities, ...threadSummarySpaceActivities, ...contextRetrievalActivity }),
      act("embed", embedActivities),
      act("device", tools),
      act("sandbox", tools),
    ];
  }

  const taskBrokers = cfg.taskEventBrokers ?? cfg.kafkaBrokers;
  const taskEvents = taskBrokers?.length && roles.has("tools") && Object.keys(recurring.bindings).length
    ? await startTaskEvents([...taskBrokers], cfg.namespace, (event) => recurring.registry("event", event)) : undefined;
  const sender = cfg.kafkaBrokers?.length ? kafkaSender([...cfg.kafkaBrokers]) : undefined;
  let relay: { close(): Promise<void> } | undefined;
  let running: Promise<unknown> | undefined;
  return {
    client,
    workers,
    stream,
    presence,
    bridge,
    redis,
    cortex,
    permissions,
    ...(threadState ? { threadState } : {}),
    ...(workspaceSearch ? { workspaceSearch } : {}),
    ...(contextStore ? { contextStore } : {}),
    embeddingClient,
    rerankerClient,
    resolveDepartmentNames,
    invalidateDepartmentsCache,
    invalidateRuntimeCaches: (ev) => runtimeCaches.invalidate(ev),
    /** Syncs `mb_context.db_catalog_entries` on `connection.catalog_changed` / `connection.closed`. */
    async syncDbCatalog(input: SyncDbCatalogInput) {
      if (!contextStore) return;
      await syncDbCatalogForConnection(
        {
          contextStore,
          fetchDatabases: () => fetchInternalDatabases(cfg),
          callMcpTool: async (connectionId, toolName, args) => {
            let handler = mcp.find((m) => m.name === connectionId);
            let ephemeral: ReturnType<typeof mcpTool> | undefined;
            if (!handler) {
              ephemeral = mcpTool({ connectionId, connections: (id) => runtimeCaches.getConnection(id), secrets });
              handler = ephemeral;
            }
            try {
              return await handler.execute(`${connectionId}/${toolName}`, args, {
                runId: "db-catalog-sync",
                workflowId: "db-catalog-sync",
                toolCallId: `cat-${Date.now()}`,
                idempotencyKey: `cat-${connectionId}-${Date.now()}`,
                tenant: input.tenant,
                userId: "system",
                agentId: "system",
                signal: AbortSignal.timeout(15_000),
                heartbeat: () => undefined,
              });
            } finally {
              await ephemeral?.close().catch(() => undefined);
            }
          },
          embedTexts: async (texts) => {
            const res = await embeddingClient.embedBatch(texts);
            if (!res || res.embeddings.length !== texts.length) return null;
            return { embeddings: res.embeddings, model: res.model, dims: res.dimensions, generation: res.generation };
          },
        },
        input,
      );
    },
    /** Cortex notification setup event handlers: phone verification code and test notification. */
    notifications: {
      sendPhoneCode: async (tenant: string, userId: string, verificationId: string) => void (await notifyActivities.sendPhoneCode(tenant, userId, verificationId)),
      sendTest: async (tenant: string, userId: string, eventId: string) => void (await notifyActivities.sendTest(tenant, userId, eventId)),
    },
    run() {
      if (sender && roles.has("tools")) relay = startAgentEventsRelay({ redis, send: sender.send, ...(cfg.agentEventsOutbox ? { key: cfg.agentEventsOutbox } : {}) });
      running = Promise.allSettled(workers.map((w) => w.run()));
      return running.then(() => undefined);
    },
    async shutdown() {
      history.stop();
      for (const w of workers) if (w.getState() === "RUNNING") w.shutdown();
      await running;
      await web.close();
      await sandboxManager.closeAll();
      await taskEvents?.close();
      await relay?.close();
      await sender?.close();
      for (const m of mcp) await m.close();
      await sharedStores.close();
      redis.disconnect();
      await client.connection.close();
      await native.close();
    },
  };
}

export async function fetchHarnessEngines(cfg: Pick<RuntimeConfig, "cortexUrl" | "cortexToken">, signal: AbortSignal) {
  const { HarnessEngines } = await import("@megabrain/contracts/cortex");
  const res = await fetch(`${cfg.cortexUrl}/internal/v1/llm-connections/engines`, {
    headers: { authorization: `Bearer ${cfg.cortexToken}` },
    signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
  });
  // Older Cortex installations have no engine selection endpoint.
  if (res.status === 404) return { defaultEngine: "megabrain" as const, overrides: {} };
  if (!res.ok) throw new ModelError(`cortex harness engines: HTTP ${res.status}`, res.status === 429 || res.status >= 500);
  const parsed = HarnessEngines.safeParse(await res.json());
  if (!parsed.success) throw new ModelError("Invalid Cortex harness engine settings", false);
  return parsed.data;
}

async function fetchLlmConnections(cfg: Pick<RuntimeConfig, "cortexUrl" | "cortexToken">) {
  const { LlmConnections } = await import("@megabrain/contracts/cortex");
  const res = await fetch(`${cfg.cortexUrl}/internal/v1/llm-connections`, {
    headers: { authorization: `Bearer ${cfg.cortexToken}` },
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) throw new Error(`cortex LLM connections: HTTP ${res.status}`);
  return LlmConnections.parse(await res.json()).connections;
}

async function fetchConnection(cfg: Pick<RuntimeConfig, "cortexUrl" | "cortexToken">, connectionId: string) {
  const { ConnectionInfo } = await import("@megabrain/contracts/cortex");
  const res = await fetch(`${cfg.cortexUrl}/internal/v1/connections/${encodeURIComponent(connectionId)}`, {
    headers: { authorization: `Bearer ${cfg.cortexToken}` },
  });
  if (!res.ok) throw new Error(`cortex connection ${connectionId}: HTTP ${res.status}`);
  return ConnectionInfo.parse(await res.json());
}

async function fetchInternalDatabases(cfg: RuntimeConfig) {
  const { InternalDatabasesResponse } = await import("@megabrain/contracts/cortex");
  const res = await fetch(`${cfg.cortexUrl}/internal/v1/connections/databases`, {
    headers: { authorization: `Bearer ${cfg.cortexToken}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`cortex internal databases: HTTP ${res.status}`);
  return InternalDatabasesResponse.parse(await res.json()).databases;
}
