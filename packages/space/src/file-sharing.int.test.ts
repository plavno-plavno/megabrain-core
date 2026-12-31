import { randomUUID, createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { buildSpaceServer } from "./server.js";
import { migrateCore, SpaceDb } from "./store.js";

it.skipIf(!process.env.MB_SPACE_ADMIN_DB || !process.env.MB_SPACE_DB)(
  "share snapshots pin bytes even without S3 versioning and cannot be resurrected by reusing a deleted path",
  async () => {
    await migrateCore(process.env.MB_SPACE_ADMIN_DB!);
    const db = new SpaceDb(process.env.MB_SPACE_DB!);
    const tenant = "share-" + randomUUID(),
      spaceId = "shared:test",
      path = "artifacts/demo/doc.txt",
      fileId = randomUUID();
    let bytes = Buffer.from("one");
    const app = buildSpaceServer({
      db,
      objects: { key: () => path, get: async () => bytes } as never,
      verifier: {} as never,
      technicalTokens: ["tech"],
    });
    const snapshot = (scope = spaceId, rev = fileId) =>
      app.inject({
        method: "POST",
        url: "/v1/internal/file-snapshots",
        headers: { authorization: "Bearer tech" },
        payload: { tenant, spaceId: scope, path, fileId: rev },
      });
    const read = () => app.inject({ method: "POST", url: "/api/v1/file-shares/content", payload: { ticket: "t".repeat(43) } });
    vi.stubEnv("MB_CORTEX_URL", "http://localhost");
    vi.stubEnv("MB_CORTEX_RUNTIME_TOKEN", "runtime");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ tenant, spaceId, fileId, mode: "internal", sensitivity: "internal", approved: false })),
    );
    const put = async (id: string) =>
      db.as(tenant, spaceId, async (q) => {
        await q.query("UPDATE files SET current=false WHERE path=$1", [path]);
        await q.query(
          "INSERT INTO files(id,tenant,space_id,path,version_id,size,sha256,media_type,author_user) VALUES($1,$2,$3,$4,'null',3,$5,'text/plain','user:1')",
          [id, tenant, spaceId, path, createHash("sha256").update(bytes).digest("hex")],
        );
      });
    try {
      await put(fileId);
      expect((await snapshot("shared:other")).statusCode).toBe(404);
      expect((await snapshot(spaceId, randomUUID())).statusCode).toBe(409);
      expect((await snapshot()).statusCode).toBe(200);
      bytes = Buffer.from("two");
      await put(randomUUID());
      expect((await read()).body).toBe("one");
      await db.as(tenant, spaceId, async (q) => {
        await q.query("UPDATE files SET deleted_at=now() WHERE current");
      });
      await put(randomUUID());
      expect((await read()).statusCode).toBe(410);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await db.as(tenant, spaceId, async (q) => {
        await q.query("DELETE FROM files WHERE path=$1", [path]);
      });
      await app.close();
      await db.close();
    }
  },
);
