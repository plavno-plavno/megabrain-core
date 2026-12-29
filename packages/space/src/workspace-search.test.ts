import type pg from "pg";
import { describe, expect, it } from "vitest";
import { PostgresWorkspaceSearchStore } from "./workspace-search.js";

describe("PostgresWorkspaceSearchStore single-pass CTE (Stage 2 Task 2.3)", () => {
  it("выполняет ровно 1 SQL-запрос к search_documents с matched AS MATERIALIZED и без to_tsvector(..., d.title)", async () => {
    const queries: string[] = [];
    const fakeClient = {
      async query(sql: string) {
        queries.push(sql);
        if (sql.includes("FROM search_documents")) {
          return {
            rows: [
              {
                counts_json: { file: 2, thread_message: 1 },
                rows_json: [
                  {
                    tenant: "acme",
                    scope: "shared:spc_1",
                    entity_type: "file",
                    entity_id: "docs/contract.pdf",
                    space_id: "spc_1",
                    conversation_id: null,
                    thread_id: null,
                    message_id: null,
                    message_seq: null,
                    file_path: "docs/contract.pdf",
                    media_type: "application/pdf",
                    report_path: null,
                    title: "Договор поставки",
                    body: "Условия договора поставки Ромашка",
                    author_kind: "user",
                    author_id: "user:1",
                    author_name: null,
                    updated_at: "2026-12-17T10:00:00.000Z",
                    score: 4.2,
                  },
                ],
              },
            ],
          };
        }
        return { rows: [] };
      },
      release() {},
    };
    const fakePool = {
      async connect() {
        return fakeClient;
      },
      async end() {},
    } as unknown as pg.Pool;

    const store = new PostgresWorkspaceSearchStore(fakePool);
    const res = await store.search({
      tenant: "acme",
      allowedScopes: ["shared:spc_1"],
      query: "договор поставки",
      types: ["file"],
      limit: 1,
      offset: 0,
    });

    const searchQueries = queries.filter((q) => q.includes("FROM search_documents"));
    expect(searchQueries).toHaveLength(1);
    expect(searchQueries[0]).toContain("matched AS MATERIALIZED");
    expect(searchQueries[0]).toContain("ts_filter(m.tsv_ru, '{a}')");
    expect(searchQueries[0]).not.toMatch(/to_tsvector\s*\(/i);

    expect(res.totalByCategory).toEqual({ spaces: 0, chats: 0, threads: 1, files: 2 });
    expect(res.filteredTotal).toBe(2);
    expect(res.hasMore).toBe(true);
    expect(res.hits).toHaveLength(1);
    expect(res.hits[0]).toMatchObject({ kind: "file", filePath: "docs/contract.pdf" });
  });
});
