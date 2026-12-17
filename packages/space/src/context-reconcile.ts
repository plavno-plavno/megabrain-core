/**
 * Safety-net reconciler between primary Space DB (`files`) and `mb_context.indexed_sources`
 * (concept §5.2 — recovers from any missed events or Split-DB outages).
 */
import type pg from "pg";
import { sourceKindForSpaceFile } from "@megabrain/contracts";
import type { ContextStore } from "./context-store.js";

export interface ReconcileFileRow {
  readonly tenant: string;
  readonly scope: string;
  readonly path: string;
  readonly versionId: string;
  readonly sha256: string;
  readonly mediaType: string;
  readonly originThreadId?: string | null;
}

export interface ReconcileDeps {
  readonly listActiveFiles: (tenant: string) => Promise<readonly ReconcileFileRow[]>;
  readonly contextStore: ContextStore;
  readonly enqueueIngest: (file: ReconcileFileRow) => Promise<void>;
}

export interface ReconcileStats {
  readonly checked: number;
  readonly enqueued: number;
  readonly deletedOrphans: number;
}

export async function reconcileSpaceContext(tenant: string, deps: ReconcileDeps): Promise<ReconcileStats> {
  const active = await deps.listActiveFiles(tenant);
  const activeKeys = new Set<string>();
  const scopes = new Set<string>();
  let enqueued = 0;

  for (const f of active) {
    if (f.path.startsWith(".derived/")) continue;
    scopes.add(f.scope);
    const kind = sourceKindForSpaceFile(f.path, f.mediaType);
    activeKeys.add(`${f.scope}\0${kind}\0${f.path}`);
    const existing = await deps.contextStore.getSourceStatus(tenant, f.scope, kind, f.path);
    if (!existing || existing.status === "deleted" || existing.sha256 !== f.sha256) {
      await deps.enqueueIngest(f);
      enqueued += 1;
    }
  }

  let deletedOrphans = 0;
  const indexed = await deps.contextStore.listReadySourcesForReindex(tenant, 1000, 0);
  for (const src of indexed) {
    if (src.sourceKind !== "file" && src.sourceKind !== "image") continue;
    if (!activeKeys.has(`${src.scope}\0${src.sourceKind}\0${src.sourceId}`)) {
      await deps.contextStore.deleteSource(tenant, src.scope, src.sourceKind, src.sourceId);
      deletedOrphans += 1;
    }
  }

  return { checked: active.length, enqueued, deletedOrphans };
}

/** Reads all active non-derived Space files for a tenant using an admin/service PG pool. */
export function createPgReconcileFileLister(pool: pg.Pool): (tenant: string) => Promise<ReconcileFileRow[]> {
  return async (tenant) => {
    const res = await pool.query<{
      tenant: string;
      space_id: string;
      path: string;
      version_id: string;
      sha256: string;
      media_type: string;
      origin_thread_id: string | null;
    }>(
      `SELECT tenant, space_id, path, version_id, sha256, media_type, origin_thread_id
       FROM files
       WHERE tenant = $1 AND current = true AND deleted_at IS NULL AND path NOT LIKE '.derived/%'`,
      [tenant],
    );
    return res.rows.map((r) => ({
      tenant: r.tenant,
      scope: r.space_id,
      path: r.path,
      versionId: r.version_id,
      sha256: r.sha256,
      mediaType: r.media_type,
      originThreadId: r.origin_thread_id,
    }));
  };
}
