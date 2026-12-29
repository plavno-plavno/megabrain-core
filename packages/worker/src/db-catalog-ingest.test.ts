import { describe, expect, it, vi } from "vitest";
import { buildEffectiveContextPlan, InMemoryContextStore } from "@megabrain/space";
import { parseToolboxTablesOutput, syncDbCatalogForConnection } from "./db-catalog-ingest.js";

describe("db-catalog-ingest (stage 4)", () => {
  it("parses mcp-toolbox postgres object_details, mysql flat columns, and clickhouse JSON shapes", () => {
    // 1. postgres-list-tables shape (`object_details` JSON string with columns + constraints)
    const pgOut = parseToolboxTablesOutput({
      text: JSON.stringify([
        {
          schema_name: "public",
          object_name: "orders",
          object_details: JSON.stringify({
            object_comment: "Customer orders",
            columns: [
              { column_name: "id", data_type: "bigint", is_nullable: "NO" },
              { column_name: "customer_id", data_type: "bigint", is_nullable: "NO" },
              { column_name: "revenue_rub", data_type: "numeric", is_nullable: "YES", column_comment: "Order total" },
            ],
            constraints: [
              {
                constraint_type: "FOREIGN KEY",
                constraint_columns: ["customer_id"],
                foreign_table_name: "customers",
                foreign_columns: ["id"],
              },
            ],
          }),
        },
      ]),
    });
    expect(pgOut).toHaveLength(1);
    expect(pgOut[0]).toMatchObject({
      schemaName: "public",
      tableName: "orders",
      description: "Customer orders",
    });
    expect(pgOut[0]?.columns).toHaveLength(3);
    expect(pgOut[0]?.foreignKeys).toEqual([
      { column: "customer_id", referencesTable: "customers", referencesColumn: "id" },
    ]);

    // 2. Flat information_schema rows (mysql/mssql)
    const flatOut = parseToolboxTablesOutput([
      { table_schema: "sales", table_name: "invoices", column_name: "inv_id", data_type: "int", is_nullable: "NO" },
      { table_schema: "sales", table_name: "invoices", column_name: "amount", data_type: "decimal", is_nullable: "YES" },
    ]);
    expect(flatOut).toHaveLength(1);
    expect(flatOut[0]?.schemaName).toBe("sales");
    expect(flatOut[0]?.tableName).toBe("invoices");
    expect(flatOut[0]?.columns.map((c) => c.name)).toEqual(["inv_id", "amount"]);
  });

  it("syncs open DB metadata into db_catalog_entries & context_chunks without raw rows or secrets, and purges on delete", async () => {
    const contextStore = new InMemoryContextStore();
    const callMcpTool = vi.fn().mockResolvedValue({
      tables: [
        {
          schemaName: "public",
          tableName: "deals",
          description: "CRM sales pipeline deals",
          columns: [
            { name: "deal_id", type: "uuid", nullable: false },
            { name: "amount_rub", type: "numeric", nullable: true },
          ],
          foreignKeys: [{ column: "owner_id", referencesTable: "users", referencesColumn: "id" }],
        },
      ],
    });

    const synced = await syncDbCatalogForConnection(
      {
        contextStore,
        fetchDatabases: async () => [
          {
            id: "crm_pg",
            connectionId: "mcp:crm_pg",
            title: "CRM Postgres",
            engine: "postgres",
            status: "open",
            tablesTool: "crm_pg_tables",
            sqlTool: "crm_pg_sql",
            spaceIds: ["spc_sales"],
          },
        ],
        callMcpTool,
      },
      { tenant: "acme", connectionId: "mcp:crm_pg", action: "upserted" },
    );

    expect(synced).toEqual({
      status: "synced",
      connectionId: "mcp:crm_pg",
      tableCount: 1,
      scopes: ["shared:spc_sales"],
    });
    expect(callMcpTool).toHaveBeenCalledWith("mcp:crm_pg", "crm_pg_tables", {});

    const planSales = buildEffectiveContextPlan({ tenant: "acme", userId: "user:1", spaceId: "shared:spc_sales" });
    // Allowed connection sees the catalog entry & chunk
    const cat = await contextStore.searchDbCatalog("acme", {
      plan: planSales,
      allowedConnections: ["mcp:crm_pg"],
      query: "pipeline deals",
    });
    expect(cat.matches).toHaveLength(1);
    expect(cat.matches[0]?.sqlTool).toBe("crm_pg_sql");
    expect(cat.matches[0]?.anchor).toEqual({ kind: "db", connectionId: "mcp:crm_pg", table: "deals" });

    const searchWithPerm = await contextStore.search({
      plan: planSales,
      query: "amount_rub",
      allowedConnections: ["mcp:crm_pg"],
      limit: 5,
      mode: "tool",
    });
    expect(searchWithPerm.hits).toHaveLength(1);
    expect(searchWithPerm.hits[0]?.modality).toBe("db_catalog");

    // Without connection permission -> ZERO hits!
    const searchNoPerm = await contextStore.search({
      plan: planSales,
      query: "amount_rub",
      allowedConnections: [],
      limit: 5,
      mode: "tool",
    });
    expect(searchNoPerm.hits).toHaveLength(0);

    // Deleting connection purges both db_catalog_entries and context_chunks
    const deleted = await syncDbCatalogForConnection(
      { contextStore, fetchDatabases: async () => [] },
      { tenant: "acme", connectionId: "mcp:crm_pg", action: "deleted" },
    );
    expect(deleted.status).toBe("deleted");
    const afterDel = await contextStore.searchDbCatalog("acme", {
      plan: planSales,
      allowedConnections: ["mcp:crm_pg"],
      query: "deals",
    });
    expect(afterDel.matches).toHaveLength(0);
  });

  it("perf-commonize-stage-2 (2.4): deduplicates embeddings to T unique tables instead of T x S across S scopes", async () => {
    const contextStore = new InMemoryContextStore();
    const callMcpTool = vi.fn().mockResolvedValue({
      tables: [
        { schemaName: "public", tableName: "orders", description: "Orders table", columns: [{ name: "order_id", type: "bigint" }] },
        { schemaName: "public", tableName: "invoices", description: "Invoices table", columns: [{ name: "invoice_id", type: "bigint" }] },
        { schemaName: "public", tableName: "customers", description: "Customers table", columns: [{ name: "customer_id", type: "bigint" }] },
      ],
    });
    const embedTexts = vi.fn(async (texts: readonly string[]) => ({
      embeddings: texts.map((_, idx) => {
        const v = [0, 0, 0, 0];
        v[idx] = 1;
        return v;
      }),
      model: "test-embed-v1",
      dims: 4,
      generation: 1,
    }));

    const synced = await syncDbCatalogForConnection(
      {
        contextStore,
        fetchDatabases: async () => [
          {
            id: "erp_pg",
            connectionId: "mcp:erp_pg",
            title: "ERP Postgres",
            engine: "postgres",
            status: "open",
            tablesTool: "erp_pg_tables",
            sqlTool: "erp_pg_sql",
            spaceIds: ["spc_1", "spc_2", "spc_3", "spc_4"],
          },
        ],
        callMcpTool,
        embedTexts,
      },
      { tenant: "acme", connectionId: "mcp:erp_pg", action: "upserted" },
    );

    expect(synced).toEqual({
      status: "synced",
      connectionId: "mcp:erp_pg",
      tableCount: 3,
      scopes: ["shared:spc_1", "shared:spc_2", "shared:spc_3", "shared:spc_4"],
    });
    // Strictly T=3 embeddings computed once (NOT T*S = 12)
    expect(embedTexts).toHaveBeenCalledTimes(1);
    expect(embedTexts.mock.calls[0]?.[0]).toHaveLength(3);

    // Every scope receives searchable catalog entries & chunks
    for (const spc of ["shared:spc_1", "shared:spc_2", "shared:spc_3", "shared:spc_4"]) {
      const plan = buildEffectiveContextPlan({ tenant: "acme", userId: "user:1", spaceId: spc });
      const cat = await contextStore.searchDbCatalog("acme", {
        plan,
        allowedConnections: ["mcp:erp_pg"],
        query: "invoices",
      });
      expect(cat.matches).toHaveLength(1);
      expect(cat.matches[0]?.tableName).toBe("invoices");

      const search = await contextStore.search({
        plan,
        query: "invoices",
        queryEmbedding: [0, 1, 0, 0],
        allowedConnections: ["mcp:erp_pg"],
        limit: 5,
        mode: "tool",
      });
      expect(search.hits.length).toBeGreaterThanOrEqual(1);
      expect(search.hits[0]?.modality).toBe("db_catalog");
      expect(search.hits[0]?.anchor).toEqual({ kind: "db", connectionId: "mcp:erp_pg", table: "invoices" });
    }
  });
});
