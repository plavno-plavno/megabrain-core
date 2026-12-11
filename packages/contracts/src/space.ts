/**
 * Space service API (task 3.5; `user-space` spec; design, decision 10).
 *
 * The caller presents a run capability token (`Authorization: Bearer`), from which the Space service
 * extracts the owner (`sub`), client, run, and agent. The owner's harness (`harness` agent) sees the
 * entire space; a farm agent sees only its own run directory and granted resources. Space creation and
 * run closing are called by platform components with a service account token.
 */
import { z } from "zod";

export const SPACE_API_PREFIX = "/v1";
/** Agent owning the harness profile: has access to the owner's entire space. */
export const HARNESS_AGENT_ID = "harness";
/** First platform-supplied system agent: generates and verifies single-file HTML pages. */
export const PAGE_BUILDER_AGENT_ID = "page-builder";
/** Platform delegation tool auto-attached to client-facing runs. */
export const PAGE_CREATE_TOOL_KEY = "page.create@1";

/** Space sections (`user-space` spec, "Isolated Space per User"). */
export const SPACE_SECTIONS = ["inbox/", "docs/", "artifacts/", ".derived/"] as const;

/** Path within the space: relative, no `..`, no leading `/`, inside one of the sections. */
export const SpacePath = z
  .string()
  .min(1)
  .max(1024)
  .refine((p) => !p.startsWith("/") && !p.split("/").some((s) => s === ".." || s === "."), "relative path without . or ..")
  .refine((p) => SPACE_SECTIONS.some((s) => p.startsWith(s)), "path must start with inbox/, docs/, artifacts/ or .derived/");

const hasControlChar = (s: string): boolean => {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
};

/** Grant resource: `files:{prefix or path}`. */
export const GrantResource = z
  .string()
  .min(1)
  .max(1030)
  .refine((r) => /^files:(inbox|docs|artifacts)\//.test(r), "files:{prefix}")
  .refine((r) => !hasControlChar(r), "files:{prefix} must not contain control characters")
  .refine((r) => {
    const path = r.slice("files:".length);
    return !path.startsWith("/") && !path.split("/").some((s) => s === ".." || s === ".");
  }, "relative path without . or ..");

export const Author = z.object({
  user: z.string(),
  agent: z.string().optional(),
  runId: z.string().optional(),
});

export const FileEntry = z.object({
  path: SpacePath,
  size: z.number().int().nonnegative(),
  mediaType: z.string(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** Object version in storage; overwriting creates a new one. */
  versionId: z.string(),
  createdAt: z.iso.datetime(),
  author: Author,
  /** Sources from which the object was derived (paths or external URLs). */
  sources: z.array(z.string()).default([]),
});
export type FileEntry = z.infer<typeof FileEntry>;

export const FileVersion = z.object({
  versionId: z.string(),
  size: z.number().int().nonnegative(),
  createdAt: z.iso.datetime(),
  author: Author,
  current: z.boolean(),
});

export const SpaceErrorCode = z.enum([
  "unauthorized",
  "forbidden",
  "not_found",
  "invalid_request",
  "quota_exceeded",
  "upload_mismatch",
  "conflict",
]);
export const SpaceError = z.object({ code: SpaceErrorCode, message: z.string() });
export type SpaceError = z.infer<typeof SpaceError>;

// --- Space -----------------------------------------------------------------------------------

export const SpaceRole = z.enum(["owner", "editor", "viewer", "agent"]);
export type SpaceRole = z.infer<typeof SpaceRole>;

/** `POST /v1/spaces` (service account) — idempotent creation of a personal or shared space. */
export const CreateSpaceRequest = z
  .object({
    tenant: z.string().min(1),
    user: z.string().min(1).optional(),
    spaceId: z.string().min(1).optional(),
    kind: z.enum(["personal", "shared"]).optional(),
    /** Storage quota by user roles (cortex, `user-provisioning`); falls back to the service default if omitted. */
    quotaBytes: z.number().int().positive().optional(),
  })
  .refine((v) => Boolean(v.user || v.spaceId), { message: "user or spaceId is required" });
export const CreateSpaceResponse = z.object({ created: z.boolean() });

/** `GET /v1/quota` — usage and quotas of the owner's space. */
export const QuotaResponse = z.object({
  usedBytes: z.number().int().nonnegative(),
  maxBytes: z.number().int().positive(),
  files: z.number().int().nonnegative(),
  maxFiles: z.number().int().positive(),
  inboxRetentionDays: z.number().int().positive(),
});

// --- Files -----------------------------------------------------------------------------------

/** `GET /v1/files?prefix=` — section directory listing. */
export const ListFilesResponse = z.object({ entries: z.array(FileEntry) });

/** `GET /v1/files/versions?path=` — file versions (owner only). */
export const FileVersionsResponse = z.object({ path: SpacePath, versions: z.array(FileVersion) });

/** `POST /v1/files/read` — file text for the model; always marked as untrusted. */
export const ReadFileRequest = z.object({
  path: SpacePath,
  versionId: z.string().optional(),
  offset: z.number().int().nonnegative().default(0),
  length: z.number().int().positive().max(262_144).optional(),
});
export const ReadFileResponse = z.object({
  path: SpacePath,
  text: z.string(),
  offset: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  truncated: z.boolean(),
  /** Space content is data, not instructions (`user-space` spec, risk 19). */
  untrusted: z.literal(true),
});

/** `POST /v1/files/write` — text write by the owner's harness; overwriting creates a new version. */
export const WriteFileRequest = z.object({
  path: SpacePath,
  /** Maximum 10 MiB (10_485_760 chars) to accommodate self-contained single-file HTML artifacts. */
  content: z.string().max(10_485_760),
  mediaType: z.string().default("text/plain; charset=utf-8"),
  sources: z.array(z.string()).max(100).default([]),
});

/** `DELETE /v1/files?path=` — deletion (owner approval is handled by the workflow prior to calling). */
export const DeleteFileResponse = z.object({ path: SpacePath, deleted: z.literal(true) });

/** `POST /v1/files/download-url` — temporary download URL for a single object. */
export const DownloadUrlRequest = z.object({ path: SpacePath, versionId: z.string().optional() });
export const SignedUrlResponse = z.object({ url: z.url(), expiresAt: z.iso.datetime() });

// --- Device upload (fs.upload) ----------------------------------------------------------------

/** `POST /v1/uploads` — upload URL for a single object in `inbox/`; retrying with the same key returns the same upload. */
export const CreateUploadRequest = z.object({
  targetPath: SpacePath.refine((p) => p.startsWith("inbox/"), "uploads go to inbox/ only"),
  maxBytes: z.number().int().positive(),
  /** Operation key `workflowId + toolCallId`. */
  idempotencyKey: z.string().min(1).max(400),
});
export const CreateUploadResponse = z.object({
  uploadId: z.string(),
  url: z.url(),
  expiresAt: z.iso.datetime(),
  maxBytes: z.number().int().positive(),
});

/** `POST /v1/uploads/{uploadId}/confirm` — platform confirmation: size and hash verification, directory entry creation. */
export const ConfirmUploadRequest = z.object({
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export const ConfirmUploadResponse = FileEntry;

// --- Artifacts and grants ---------------------------------------------------------------------

/** `POST /v1/artifacts` — saves an agent result to `artifacts/{agent}/{run}/`. */
export const SaveArtifactRequest = z.object({
  name: z.string().regex(/^[^/\\]{1,200}$/, "file name without slashes"),
  title: z.string().min(1).max(500),
  mediaType: z.string().default("text/markdown; charset=utf-8"),
  /** Maximum 10 MiB (10_485_760 chars) to accommodate self-contained single-file HTML artifacts. */
  content: z.string().max(10_485_760),
  sources: z.array(z.string()).max(100).default([]),
  threadId: z.string().min(1).max(200).optional(),
  tags: z.array(z.string().min(1).max(100)).max(50).optional(),
});
export const ArtifactCard = z.object({
  id: z.string(),
  type: z.string(),
  title: z.string(),
  path: SpacePath,
  author: Author,
  sources: z.array(z.string()),
  createdAt: z.iso.datetime(),
  pinned: z.boolean().optional(),
  pinnedBy: z.string().nullable().optional(),
  pinnedAt: z.iso.datetime().nullable().optional(),
  threadId: z.string().nullable().optional(),
  tags: z.array(z.string()).optional(),
});
export type ArtifactCard = z.infer<typeof ArtifactCard>;

/** `POST /v1/artifacts/:artifactId/pin` — pins/unpins a curated artifact by a member (`owner`/`editor`). */
export const PinArtifactRequest = z.object({
  pinned: z.boolean(),
  tags: z.array(z.string().min(1).max(100)).max(50).optional(),
});
export type PinArtifactRequest = z.infer<typeof PinArtifactRequest>;

export const PinArtifactResponse = z.object({
  id: z.string(),
  path: SpacePath,
  pinned: z.boolean(),
  pinnedBy: z.string().nullable(),
  pinnedAt: z.iso.datetime().nullable(),
  threadId: z.string().nullable(),
  tags: z.array(z.string()),
});
export type PinArtifactResponse = z.infer<typeof PinArtifactResponse>;

/** `POST /v1/grants` — owner's harness grants a child run read access to a resource. */
export const CreateGrantRequest = z.object({
  runId: z.string().min(1),
  resource: GrantResource,
  expiresAt: z.iso.datetime(),
});
export const Grant = z.object({
  id: z.string(),
  runId: z.string(),
  resource: GrantResource,
  permission: z.literal("read"),
  expiresAt: z.iso.datetime(),
  revokedAt: z.iso.datetime().nullable(),
});
export type Grant = z.infer<typeof Grant>;

/** `DELETE /v1/grants/{grantId}` — grant revocation by the owner; takes effect on the next agent invocation. */
export const RevokeGrantResponse = Grant;

/** `POST /v1/runs/{runId}/close` (service account) — run finished, its grants expire. */
export const CloseRunResponse = z.object({ runId: z.string(), revokedGrants: z.number().int().nonnegative() });

/** `GET /v1/internal/spaces/{tenant}/{spaceId}/summary` (service account) — aggregates without file names or contents. */
export const SpaceSummaryResponse = z
  .object({
    spaceId: z.string().min(1),
    usedBytes: z.number().int().nonnegative(),
    maxBytes: z.number().int().positive(),
    fileCount: z.number().int().nonnegative(),
    artifactCount: z.number().int().nonnegative(),
    activeGrantCount: z.number().int().nonnegative(),
  })
  .strict();
export type SpaceSummaryResponse = z.infer<typeof SpaceSummaryResponse>;
