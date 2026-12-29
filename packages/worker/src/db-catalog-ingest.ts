/**
 * Automated DB Semantic Catalog introspection for `mcp-toolbox` database connections
 * (`space-context-stage-4`, concept §9.2).
 *
 * Security invariants:
 * - Introspects ONLY table/column/FK schema metadata via `{id}_tables` (NEVER reads raw DB rows).
 * - Never stores credentials, passwords, DSNs, or tokens in `mb_context.db_catalog_entries` or `context_chunks`.
 * - Removes all catalog entries and `source_kind = 'connection'` chunks immediately on connection deletion/closure.
 */
import type { DbCatalogColumn, DbCatalogForeignKey } from "@megabrain/contracts";
import type { InternalDatabaseSummary } from "@megabrain/contracts/cortex";
import {
  normalizeConnectionId,
  type ContextChunkWrite,
  type ContextStore,
  type UpsertDbCatalogEntryInput,
} from "@megabrain/space";

export interface ParsedCatalogTable {
  readonly schemaName: string;
  readonly tableName: string;
  readonly columns: DbCatalogColumn[];
  readonly foreignKeys: DbCatalogForeignKey[];
  readonly description: string;
}

export interface DbCatalogSyncDeps {
  readonly contextStore: ContextStore;
  readonly fetchDatabases: (tenant: string) => Promise<readonly InternalDatabaseSummary[]>;
  readonly callMcpTool?: (connectionId: string, toolName: string, input: Record<string, unknown>) => Promise<unknown>;
  readonly embedTexts?: (
    texts: readonly string[],
  ) => Promise<{ readonly embeddings: number[][]; readonly model: string; readonly dims: number; readonly generation: number } | null>;
}

export interface SyncDbCatalogInput {
  readonly tenant: string;
  readonly connectionId: string;
  readonly action: "upserted" | "deleted";
}

export interface SyncDbCatalogResult {
  readonly status: "synced" | "deleted";
  readonly connectionId: string;
  readonly tableCount: number;
  readonly scopes: string[];
}

function asStr(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function asBool(v: unknown): boolean | undefined {
  if (typeof v === "boolean") return v;
  if (typeof v === "string") {
    const low = v.trim().toLowerCase();
    if (low === "yes" || low === "true" || low === "1") return true;
    if (low === "no" || low === "false" || low === "0") return false;
  }
  return undefined;
}

function tryJsonParse(v: unknown): unknown {
  if (typeof v !== "string") return v;
  const trimmed = v.trim();
  if (!trimmed || (trimmed[0] !== "[" && trimmed[0] !== "{")) return v;
  try {
    return JSON.parse(trimmed);
  } catch {
    return v;
  }
}

function parseColumnsList(raw: unknown): DbCatalogColumn[] {
  if (!Array.isArray(raw)) return [];
  const out: DbCatalogColumn[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const name = asStr(r.name ?? r.column_name ?? r.columnName);
    if (!name) continue;
    const type = asStr(r.type ?? r.data_type ?? r.dataType ?? r.column_type) || "text";
    const nullable = asBool(r.nullable ?? r.is_nullable ?? r.isNullable);
    const description = asStr(r.description ?? r.comment ?? r.column_comment);
    out.push({
      name: name.slice(0, 300),
      type: type.slice(0, 200),
      ...(nullable !== undefined ? { nullable } : {}),
      ...(description ? { description: description.slice(0, 500) } : {}),
    });
    if (out.length >= 500) break;
  }
  return out;
}

function parseForeignKeysList(raw: unknown): DbCatalogForeignKey[] {
  if (!Array.isArray(raw)) return [];
  const out: DbCatalogForeignKey[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    // Support both direct FK shape and mcp-toolbox `constraints` shape (`constraint_type === "FOREIGN KEY"`)
    if (r.constraint_type && String(r.constraint_type).toUpperCase() !== "FOREIGN KEY") continue;
    const column = asStr(
      r.column ??
        r.column_name ??
        r.columnName ??
        (Array.isArray(r.constraint_columns) ? r.constraint_columns[0] : ""),
    );
    const referencesTable = asStr(
      r.referencesTable ?? r.references_table ?? r.foreign_table_name ?? r.referenced_table_name,
    );
    const referencesColumn = asStr(
      r.referencesColumn ??
        r.references_column ??
        r.foreign_column_name ??
        r.referenced_column_name ??
        (Array.isArray(r.foreign_columns) ? r.foreign_columns[0] : ""),
    );
    if (!column || !referencesTable) continue;
    out.push({
      column: column.slice(0, 300),
      referencesTable: referencesTable.slice(0, 300),
      referencesColumn: (referencesColumn || "id").slice(0, 300),
    });
    if (out.length >= 200) break;
  }
  return out;
}

/**
 * Parses `mcp-toolbox` `{id}_tables` outputs across postgres, mysql, mssql, clickhouse,
 * as well as structured JSON arrays and grouped `information_schema.columns` rows.
 */
export function parseToolboxTablesOutput(raw: unknown, defaultSchema = "public"): ParsedCatalogTable[] {
  let root: unknown = raw;
  if (root && typeof root === "object" && !Array.isArray(root)) {
    const obj = root as Record<string, unknown>;
    if (typeof obj.text === "string") {
      root = tryJsonParse(obj.text);
    } else if (Array.isArray(obj.tables)) {
      root = obj.tables;
    } else if (Array.isArray(obj.rows)) {
      root = obj.rows;
    } else if (Array.isArray(obj.result)) {
      root = obj.result;
    }
  } else if (typeof root === "string") {
    root = tryJsonParse(root);
  }

  // Fallback for plain text list of `schema.table` lines (e.g. one table name per line)
  if (typeof root === "string") {
    const lines = root
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#") && !l.startsWith("-"));
    const parsed: ParsedCatalogTable[] = [];
    for (const line of lines.slice(0, 200)) {
      const m = /^([a-zA-Z0-9_]+)(?:\.([a-zA-Z0-9_]+))?/.exec(line);
      if (!m) continue;
      const schemaName = m[2] ? m[1]! : defaultSchema;
      const tableName = m[2] ?? m[1]!;
      parsed.push({ schemaName, tableName, columns: [], foreignKeys: [], description: "" });
    }
    return parsed;
  }

  const list = Array.isArray(root) ? root : root && typeof root === "object" ? [root] : [];
  if (!list.length) return [];

  // Detect flat `information_schema.columns` rows (`column_name` without nested `columns` array)
  const firstObj = list[0] as Record<string, unknown> | undefined;
  const looksLikeFlatColumnRows = Boolean(
    firstObj &&
      typeof firstObj === "object" &&
      ("column_name" in firstObj || "columnName" in firstObj) &&
      !("columns" in firstObj) &&
      !("object_details" in firstObj),
  );

  if (looksLikeFlatColumnRows) {
    const grouped = new Map<string, ParsedCatalogTable>();
    for (const row of list) {
      if (!row || typeof row !== "object") continue;
      const r = row as Record<string, unknown>;
      const schemaName = asStr(r.table_schema ?? r.schema_name ?? r.schemaName ?? r.schema) || defaultSchema;
      const tableName = asStr(r.table_name ?? r.tableName ?? r.object_name ?? r.name);
      const colName = asStr(r.column_name ?? r.columnName);
      if (!tableName || !colName) continue;
      const key = `${schemaName}\0${tableName}`;
      let entry = grouped.get(key);
      if (!entry) {
        entry = {
          schemaName,
          tableName,
          columns: [],
          foreignKeys: [],
          description: asStr(r.table_comment ?? r.table_description),
        };
        grouped.set(key, entry);
      }
      const nullable = asBool(r.is_nullable ?? r.nullable);
      const colDesc = asStr(r.column_comment ?? r.description);
      entry.columns.push({
        name: colName.slice(0, 300),
        type: (asStr(r.data_type ?? r.column_type ?? r.type) || "text").slice(0, 200),
        ...(nullable !== undefined ? { nullable } : {}),
        ...(colDesc ? { description: colDesc.slice(0, 500) } : {}),
      });
    }
    return Array.from(grouped.values()).slice(0, 500);
  }

  const tables: ParsedCatalogTable[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const detailsRaw = tryJsonParse(r.object_details ?? r.details);
    const details = detailsRaw && typeof detailsRaw === "object" && !Array.isArray(detailsRaw)
      ? (detailsRaw as Record<string, unknown>)
      : {};

    const rawName = asStr(
      r.table_name ?? r.tableName ?? r.object_name ?? r.name ?? details.object_name ?? details.table_name,
    );
    if (!rawName) continue;
    let schemaName = asStr(
      r.schema_name ?? r.schemaName ?? r.table_schema ?? r.schema ?? details.schema_name ?? details.table_schema,
    );
    let tableName = rawName;
    if (!schemaName && rawName.includes(".")) {
      const dot = rawName.indexOf(".");
      schemaName = rawName.slice(0, dot);
      tableName = rawName.slice(dot + 1);
    }
    if (!schemaName) schemaName = defaultSchema;

    const columns = parseColumnsList(r.columns ?? details.columns);
    const foreignKeys = [
      ...parseForeignKeysList(r.foreignKeys ?? r.foreign_keys ?? details.foreign_keys ?? details.foreignKeys),
      ...parseForeignKeysList(r.constraints ?? details.constraints),
    ];
    const description = asStr(
      r.description ?? r.comment ?? r.table_comment ?? details.object_comment ?? details.description ?? details.comment,
    );

    tables.push({
      schemaName: schemaName.slice(0, 200),
      tableName: tableName.slice(0, 300),
      columns,
      foreignKeys,
      description: description.slice(0, 2000),
    });
    if (tables.length >= 500) break;
  }

  return tables;
}

function buildSampleQueries(engine: string, schemaName: string, tableName: string, columns: readonly DbCatalogColumn[]): string[] {
  if (tableName === "*") return [];
  const qualified = schemaName && schemaName !== "public" && engine !== "sqlite" ? `${schemaName}.${tableName}` : tableName;
  const cols = columns.length > 0 ? columns.slice(0, 6).map((c) => c.name).join(", ") : "*";
  if (engine === "mssql") {
    return [`SELECT TOP 20 ${cols} FROM ${qualified}`];
  }
  return [`SELECT ${cols} FROM ${qualified} LIMIT 20`];
}

function buildCatalogChunk(entry: UpsertDbCatalogEntryInput): ContextChunkWrite {
  const qualified =
    entry.schemaName && entry.schemaName !== "public" ? `${entry.schemaName}.${entry.tableName}` : entry.tableName;
  const colLines = entry.columns
    .slice(0, 80)
    .map((c) => `${c.name} (${c.type}${c.nullable === false ? " NOT NULL" : ""}${c.description ? ` — ${c.description}` : ""})`);
  const fkLines = (entry.foreignKeys ?? []).map(
    (fk) => `${fk.column} -> ${fk.referencesTable}.${fk.referencesColumn}`,
  );
  const body = [
    `Database: ${entry.title || entry.connectionId} (${entry.engine})`,
    `Connection: ${entry.connectionId}`,
    `Table: ${qualified}`,
    ...(entry.description ? [`Description: ${entry.description}`] : []),
    ...(colLines.length ? [`Columns: ${colLines.join(", ")}`] : []),
    ...(fkLines.length ? [`Foreign keys: ${fkLines.join("; ")}`] : []),
    ...(entry.allowedTools?.length ? [`MCP tools: ${entry.allowedTools.join(", ")}`] : []),
    ...(entry.sampleQueries?.length ? [`Sample SQL: ${entry.sampleQueries[0]}`] : []),
  ].join("\n");

  return {
    chunkIndex: 0,
    parentId: `db:${entry.connectionId}:${entry.schemaName}.${entry.tableName}`,
    modality: "db_catalog",
    title: `${entry.title || entry.connectionId} — ${qualified}`,
    sectionPath: qualified,
    body,
    anchor: {
      kind: "db",
      connectionId: entry.connectionId,
      table: qualified,
    },
  };
}

/**
 * Synchronizes `mb_context.db_catalog_entries` and `context_chunks` (`source_kind = 'connection'`)
 * for a single database connection in reaction to `connection.catalog_changed` (or `connection.closed`).
 */
export async function syncDbCatalogForConnection(
  deps: DbCatalogSyncDeps,
  input: SyncDbCatalogInput,
): Promise<SyncDbCatalogResult> {
  const normConn = normalizeConnectionId(input.connectionId);
  if (input.action === "deleted") {
    await deps.contextStore.deleteDbCatalogForConnection(input.tenant, normConn);
    return { status: "deleted", connectionId: normConn, tableCount: 0, scopes: [] };
  }

  const databases = await deps.fetchDatabases(input.tenant);
  const db = databases.find(
    (d) => normalizeConnectionId(d.connectionId) === normConn || normalizeConnectionId(d.id) === normConn,
  );
  if (!db || db.status !== "open") {
    await deps.contextStore.deleteDbCatalogForConnection(input.tenant, normConn);
    return { status: "deleted", connectionId: normConn, tableCount: 0, scopes: [] };
  }

  const scopes =
    db.spaceIds && db.spaceIds.length > 0
      ? Array.from(new Set(db.spaceIds.map((id) => (id.startsWith("shared:") ? id : `shared:${id}`))))
      : [`company:${input.tenant}`];

  const allowedTools = [db.tablesTool, db.sqlTool].filter((t): t is string => Boolean(t));
  let parsedTables: ParsedCatalogTable[] = [];
  if (db.tablesTool && deps.callMcpTool) {
    try {
      const raw = await deps.callMcpTool(normConn, db.tablesTool, {});
      parsedTables = parseToolboxTablesOutput(raw, db.engine === "mssql" ? "dbo" : "public");
    } catch {
      // Fall back to database-level overview entry below so the connection remains discoverable
      parsedTables = [];
    }
  }

  if (parsedTables.length === 0) {
    parsedTables = [
      {
        schemaName: db.engine,
        tableName: "*",
        columns: [],
        foreignKeys: [],
        description: `Database ${db.title} (${db.engine}). Use ${db.sqlTool ?? "SQL tool"} to inspect tables.`,
      },
    ];
  }

  // Build `T` unique table chunks once (independent of scope) and deduplicate embeddings across `S` scopes!
  const uniqueTableEntries: UpsertDbCatalogEntryInput[] = parsedTables.map((tbl) => ({
    connectionId: normConn,
    scope: scopes[0]!,
    engine: db.engine,
    title: db.title,
    schemaName: tbl.schemaName,
    tableName: tbl.tableName,
    columns: tbl.columns,
    foreignKeys: tbl.foreignKeys,
    description: tbl.description,
    sampleQueries: buildSampleQueries(db.engine, tbl.schemaName, tbl.tableName, tbl.columns),
    allowedTools,
  }));

  const entries: UpsertDbCatalogEntryInput[] = [];
  for (const scope of scopes) {
    for (const template of uniqueTableEntries) {
      entries.push({ ...template, scope });
    }
  }

  // Wipe previous entries & stale `source_kind = 'connection'` chunks for this connection, then write fresh catalog
  await deps.contextStore.deleteDbCatalogForConnection(input.tenant, normConn);
  await deps.contextStore.replaceDbCatalogForConnection(input.tenant, normConn, entries);

  const uniqueChunks = uniqueTableEntries.map((e) => buildCatalogChunk(e));
  let embedRes: { readonly embeddings: number[][]; readonly model: string; readonly dims: number; readonly generation: number } | null = null;
  if (deps.embedTexts && uniqueChunks.length > 0) {
    try {
      embedRes = await deps.embedTexts(uniqueChunks.map((c) => c.body));
    } catch {
      embedRes = null;
    }
  }

  const state = await deps.contextStore.getIndexState(input.tenant);
  const versionId = `cat-${Date.now()}`;
  for (const scope of scopes) {
    for (let t = 0; t < uniqueTableEntries.length; t += 1) {
      const entry = uniqueTableEntries[t]!;
      const chunk = uniqueChunks[t]!;
      const embedding = embedRes?.embeddings[t] ?? null;
      await deps.contextStore.replaceSourceChunks({
        tenant: input.tenant,
        scope,
        sourceKind: "connection",
        sourceId: `${normConn}/${entry.schemaName}.${entry.tableName}`,
        versionId,
        title: chunk.title,
        mediaType: "application/vnd.megabrain.db-catalog+json",
        embedModel: embedRes?.model ?? state.activeModel ?? "lexical-only",
        embedDims: embedding ? (embedRes?.dims ?? embedding.length) : 0,
        embedGeneration: embedding ? (embedRes?.generation ?? state.activeGeneration) : state.activeGeneration,
        chunks: [{ ...chunk, embedding }],
      });
    }
  }

  return {
    status: "synced",
    connectionId: normConn,
    tableCount: parsedTables.length,
    scopes,
  };
}
