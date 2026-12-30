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
  readonly visibleText?: readonly string[];
  readonly summary: unknown;
}

export interface PageBehaveRecord {
  readonly hash: string;
  readonly pass: boolean;
  readonly scenarios: number;
  readonly failed: number;
  readonly hoverProofs?: readonly { scenario: number; hoverStep: number; assertStep: number; blobRef: string }[];
  readonly evidence?: readonly { name: string; pass: boolean; steps?: readonly string[] }[];
  readonly summary: unknown;
}

export interface PageReviewRecord {
  readonly evidence: readonly string[];
  readonly buildHash: string;
  readonly overall: number;
  readonly minScore: number;
  readonly scores: Readonly<Record<string, number>>;
  readonly kindChecksPassed: boolean;
  readonly briefSatisfied: boolean;
  readonly needsVerification?: boolean;
  readonly decision: "accept" | "refine" | "repair";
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
  readonly resumedFrom?: string;
  readonly resumable?: boolean;
  readonly parentStreamKey: string;
  readonly conversationId?: string;
  /** Captured by page.create, never supplied by the child at review time. */
  readonly brief?: string;
  readonly revision?: string;
  readonly revisionOf?: string;
  readonly locale?: string;
  readonly requestedKind?: PageKind;
  readonly plan?: { readonly acceptanceCriteria: readonly string[]; readonly scenarios: readonly string[] };
  readonly previousReview?: PageReviewRecord;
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
  readonly lastFailure?: string;
  readonly startupFailure?: string;
  readonly checkpoint?: PageBuildRecord;
  readonly lastBuild?: PageBuildRecord;
  readonly lastCheck?: PageCheckRecord;
  readonly lastBehave?: PageBehaveRecord;
  readonly lastReview?: PageReviewRecord;
  readonly lastSnapshot?: PageSnapshotRecord;
  readonly updatedAt: string;
}

/** Only accepted editable files, never sandbox credentials or review gates. */
export interface PageDraft {
  readonly files: Record<string, string | { base64: string }>;
  readonly deleted: string[];
}

export interface PageSessionStore {
  getDraft(runId: string, slot?: "checked"): Promise<PageDraft | undefined>;
  saveDraft(runId: string, draft: PageDraft, slot?: "checked"): Promise<void>;
  deleteDraft(runId: string): Promise<void>;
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

  async getDraft(runId: string, slot?: "checked"): Promise<PageDraft | undefined> {
    const raw = await this.redis.get(this.key(runId) + (slot ? ":checked" : ":draft"));
    return raw ? JSON.parse(raw) as PageDraft : undefined;
  }

  async saveDraft(runId: string, draft: PageDraft, slot?: "checked"): Promise<void> {
    await this.redis.set(this.key(runId) + (slot ? ":checked" : ":draft"), JSON.stringify(draft), "EX", this.ttlSec);
  }

  async deleteDraft(runId: string): Promise<void> {
    await this.redis.del(this.key(runId) + ":draft", this.key(runId) + ":checked");
  }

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
    await this.redis.del(this.key(runId), this.key(runId) + ":draft", this.key(runId) + ":checked");
  }
}

/** In-memory session store for unit tests. */
export class MemoryPageSessionStore implements PageSessionStore {
  readonly sessions = new Map<string, PageSessionState>();
  private readonly drafts = new Map<string, PageDraft>();

  async getDraft(runId: string, slot?: "checked") { return this.drafts.get(slot ? runId + ":checked" : runId); }
  async saveDraft(runId: string, draft: PageDraft, slot?: "checked") { this.drafts.set(slot ? runId + ":checked" : runId, draft); }
  async deleteDraft(runId: string) { this.drafts.delete(runId); this.drafts.delete(runId + ":checked"); }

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
    this.drafts.delete(runId); this.drafts.delete(runId + ":checked");
  }
}

export interface ProgressStreamPublisher {
  publish(streamKey: string, draft: StreamEventDraft): Promise<unknown>;
}

/** Publishes a durable `page.progress` event into the parent conversation or Space thread Redis Stream. */
export async function publishPageProgress(
  stream: ProgressStreamPublisher | undefined,
  session: Pick<PageSessionState, "runId" | "parentRunId" | "parentStreamKey" | "conversationId" | "spaceId" | "threadId" | "iterations" | "maxIterations"> | undefined,
  patch: {
    readonly phase: PageProgressPhase;
    readonly iteration?: number;
    readonly message?: string;
    readonly plan?: { title: string; sections: string[] };
    readonly behavior?: { readonly passed: number; readonly total: number };
    readonly checks?: { readonly errors: number; readonly warnings: number };
    readonly review?: { readonly overall: number; readonly pass: boolean };
    readonly thumbnail?: PageThumbnail;
  },
): Promise<void> {
  if (!stream || !session?.parentStreamKey) return;
  const draft: StreamEventDraft = {
    type: "page.progress",
    ...(session.conversationId ? {originConversationId:session.conversationId} : {}),
    ...(session.spaceId ? { spaceId: session.spaceId } : {}),
    ...(session.threadId ? { threadId: session.threadId } : {}),
    runId: session.runId,
    parentRunId: session.parentRunId,
    phase: patch.phase,
    iteration: patch.iteration ?? session.iterations,
    maxIterations: session.maxIterations,
    ...(patch.message ? { message: patch.message.slice(0, 500) } : {}),
    ...(patch.plan ? { plan: patch.plan } : {}),
    ...(patch.behavior ? { behavior: patch.behavior } : {}),
    ...(patch.checks ? { checks: patch.checks } : {}),
    ...(patch.review ? { review: patch.review } : {}),
    ...(patch.thumbnail ? { thumbnail: patch.thumbnail } : {}),
  };
  await stream.publish(session.parentStreamKey, draft);
}
