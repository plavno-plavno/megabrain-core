import type { PageProgressPhase, PageThumbnail, StreamEventDraft } from "@megabrain/contracts";
import type { PageKind } from "@megabrain/page-skills";
import type { Redis } from "ioredis";

export type SandboxEndpointInfo =
  | { readonly mode: "uds"; readonly socketPath: string; readonly token?: string; readonly reviewToken?: string }
  | { readonly mode: "tcp"; readonly host: string; readonly port: number; readonly token: string; readonly reviewToken?: string };

export interface PageScreenshotRef {
  readonly viewport: string;
  readonly blobRef: string;
  readonly annotatedBlobRef?: string;
}

export interface PageBuildRecord {
  readonly hash: string;
  readonly bytes: number;
  readonly durationMs: number;
  readonly typeErrors: readonly string[];
  readonly warnings?: string;
}

export interface PageCheckRecord {
  readonly hash: string;
  readonly pass: boolean;
  readonly errors: number;
  readonly warnings: number;
  readonly interactiveControls: number;
  readonly screenshots: readonly PageScreenshotRef[];
  readonly summary: unknown;
}

export interface PageBehaveRecord {
  readonly hash: string;
  readonly pass: boolean;
  readonly scenarios: number;
  readonly failed: number;
  readonly summary: unknown;
}

export interface PageReviewRecord {
  readonly buildHash: string;
  readonly overall: number;
  readonly minScore: number;
  readonly scores: Readonly<Record<string, number>>;
  readonly kindChecksPassed: boolean;
  readonly pass: boolean;
  readonly model?: string;
  readonly issues: readonly string[];
  readonly summary?: string;
}

export interface PageSnapshotRecord {
  readonly status: "passed" | "passed_with_warnings" | "best_effort";
  readonly artifactPath: string;
  readonly reportPath: string;
  readonly title: string;
  readonly mediaType: "text/html";
  readonly sha256: string;
  readonly buildHash: string;
  readonly electron: string;
  readonly chromium: string;
  readonly bytes: number;
  readonly iterations: number;
  readonly kind?: PageKind;
  readonly planPath?: string;
  readonly skillsUsed?: readonly string[];
}

export interface PageSessionState {
  readonly runId: string;
  readonly parentRunId: string;
  readonly parentStreamKey: string;
  readonly tenant: string;
  readonly userId: string;
  readonly spaceId?: string;
  readonly threadId?: string;
  readonly kind?: PageKind;
  readonly title?: string;
  readonly maxIterations: number;
  readonly iterations: number;
  readonly endpoint?: SandboxEndpointInfo;
  readonly planPath?: string;
  readonly skillsUsed?: readonly string[];
  readonly dataSources?: readonly string[];
  readonly lastBuild?: PageBuildRecord;
  readonly lastCheck?: PageCheckRecord;
  readonly lastBehave?: PageBehaveRecord;
  readonly lastReview?: PageReviewRecord;
  readonly lastSnapshot?: PageSnapshotRecord;
  readonly updatedAt: string;
}

export interface PageSessionStore {
  get(runId: string): Promise<PageSessionState | undefined>;
  set(state: PageSessionState): Promise<void>;
  update(runId: string, updater: (cur: PageSessionState) => PageSessionState): Promise<PageSessionState | undefined>;
  delete(runId: string): Promise<void>;
}

export const PAGE_SESSION_TTL_SEC = 3600;
const KEY_PREFIX = "mb:page-session:";

/** Redis-backed session store shared across `tools-system`, `tools-sandbox`, and `tools-llm` workers. */
export class RedisPageSessionStore implements PageSessionStore {
  constructor(
    private readonly redis: Redis,
    private readonly ttlSec = PAGE_SESSION_TTL_SEC,
  ) {}

  private key(runId: string): string {
    return `${KEY_PREFIX}${runId}`;
  }

  async get(runId: string): Promise<PageSessionState | undefined> {
    const raw = await this.redis.get(this.key(runId));
    if (!raw) return undefined;
    return JSON.parse(raw) as PageSessionState;
  }

  async set(state: PageSessionState): Promise<void> {
    await this.redis.set(this.key(state.runId), JSON.stringify({ ...state, updatedAt: new Date().toISOString() }), "EX", this.ttlSec);
  }

  async update(runId: string, updater: (cur: PageSessionState) => PageSessionState): Promise<PageSessionState | undefined> {
    const cur = await this.get(runId);
    if (!cur) return undefined;
    const next = { ...updater(cur), updatedAt: new Date().toISOString() };
    await this.set(next);
    return next;
  }

  async delete(runId: string): Promise<void> {
    await this.redis.del(this.key(runId));
  }
}

/** In-memory session store for unit tests. */
export class MemoryPageSessionStore implements PageSessionStore {
  readonly sessions = new Map<string, PageSessionState>();

  async get(runId: string): Promise<PageSessionState | undefined> {
    return this.sessions.get(runId);
  }

  async set(state: PageSessionState): Promise<void> {
    this.sessions.set(state.runId, { ...state, updatedAt: new Date().toISOString() });
  }

  async update(runId: string, updater: (cur: PageSessionState) => PageSessionState): Promise<PageSessionState | undefined> {
    const cur = this.sessions.get(runId);
    if (!cur) return undefined;
    const next = { ...updater(cur), updatedAt: new Date().toISOString() };
    this.sessions.set(runId, next);
    return next;
  }

  async delete(runId: string): Promise<void> {
    this.sessions.delete(runId);
  }
}

export interface ProgressStreamPublisher {
  publish(streamKey: string, draft: StreamEventDraft): Promise<unknown>;
}

/** Publishes a durable `page.progress` event into the parent conversation or Space thread Redis Stream. */
export async function publishPageProgress(
  stream: ProgressStreamPublisher | undefined,
  session: Pick<PageSessionState, "runId" | "parentRunId" | "parentStreamKey" | "spaceId" | "threadId" | "iterations" | "maxIterations"> | undefined,
  patch: {
    readonly phase: PageProgressPhase;
    readonly iteration?: number;
    readonly message?: string;
    readonly checks?: { readonly errors: number; readonly warnings: number };
    readonly review?: { readonly overall: number; readonly pass: boolean };
    readonly thumbnail?: PageThumbnail;
  },
): Promise<void> {
  if (!stream || !session?.parentStreamKey) return;
  const draft: StreamEventDraft = {
    type: "page.progress",
    ...(session.spaceId ? { spaceId: session.spaceId } : {}),
    ...(session.threadId ? { threadId: session.threadId } : {}),
    runId: session.runId,
    parentRunId: session.parentRunId,
    phase: patch.phase,
    iteration: patch.iteration ?? session.iterations,
    maxIterations: session.maxIterations,
    ...(patch.message ? { message: patch.message.slice(0, 500) } : {}),
    ...(patch.checks ? { checks: patch.checks } : {}),
    ...(patch.review ? { review: patch.review } : {}),
    ...(patch.thumbnail ? { thumbnail: patch.thumbnail } : {}),
  };
  await stream.publish(session.parentStreamKey, draft);
}
