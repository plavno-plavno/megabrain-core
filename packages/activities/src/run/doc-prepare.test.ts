import { describe, expect, it, vi } from "vitest";
import { DOC_CREATE_TOOL_KEY, DOC_EDIT_TOOL_KEY, DOC_READ_TOOL_KEY, DOC_TOOL_KEYS } from "@megabrain/contracts";
import { createRunActivities } from "./activities.js";
import { BUILTIN_DESCRIPTORS } from "./catalog.js";
import { SpaceClient } from "../tools/space.js";
import { ToolError } from "../tools/types.js";

describe("docx-editor: catalog, prepareRun автоподключение doc.* и SpaceClient", () => {
  it("BUILTIN_DESCRIPTORS содержит валидные описания и JSON-схемы для doc.create, doc.read и doc.edit", () => {
    for (const name of ["doc.create", "doc.read", "doc.edit"]) {
      const d = BUILTIN_DESCRIPTORS[name];
      expect(d, name).toBeDefined();
      expect(d!.description.length).toBeGreaterThan(20);
      expect(d!.inputSchema).toMatchObject({ type: "object" });
    }
  });

  it("prepareRun экспонирует автовыданные DOC_TOOL_KEYS и добавляет системную подсказку, а при их отсутствии — не добавляет", async () => {
    const spec = {
      id: "harness",
      version: 1,
      owner: { tenant: "acme", createdBy: "user:42" },
      model: { provider: "deepseek", id: "deepseek-chat" },
      instructions: "blob://specs/harness.md",
      tools: [{ ref: "registry:web.fetch@1" }],
      limits: { maxSteps: 10, maxTokens: 10000, timeout: "5m" },
      skills: [],
      capabilities: { canRunAgents: [], canCreateWatch: false },
    };

    const makeActs = (grantedKeys: readonly string[]) => {
      const set = new Set(grantedKeys);
      const grant = {
        claims: { agent: { id: "harness", version: 1 }, limits: spec.limits },
        tool: (k: string) => (set.has(k) ? { key: k, approval: "never" as const, risk: "read" as const } : undefined),
      };
      return createRunActivities({
        permissions: { get: async () => grant, refresh: async () => grant, upgrade: async () => grant, forget: async () => undefined } as never,
        specs: { get: async () => spec } as never,
        blobs: { getText: async () => "Базовые инструкции", putText: async () => undefined } as never,
        presence: { get: async () => undefined } as never,
        cortex: {} as never,
      });
    };

    const withDoc = await makeActs(["web.fetch@1", ...DOC_TOOL_KEYS]).prepareRun({
      runId: "r-doc",
      kind: "harness",
      tenant: "acme",
      userId: "user:42",
      agentId: "harness",
      version: 1,
    });
    expect(withDoc.tools.map((t) => t.key)).toEqual(expect.arrayContaining([DOC_CREATE_TOOL_KEY, DOC_READ_TOOL_KEY, DOC_EDIT_TOOL_KEY]));
    expect(withDoc.system).toContain("doc.create@1");
    expect(withDoc.system).toContain("expectedSha256");

    const withoutDoc = await makeActs(["web.fetch@1"]).prepareRun({
      runId: "r-nodoc",
      kind: "farm",
      tenant: "acme",
      userId: "user:42",
      agentId: "harness",
      version: 1,
    });
    for (const k of DOC_TOOL_KEYS) {
      expect(withoutDoc.tools.some((t) => t.key === k)).toBe(false);
    }
    expect(withoutDoc.system).toBe("Базовые инструкции");
  });

  it("SpaceClient сохраняет currentSha256 при 409 conflict и скачивает бинарные файлы через downloadBinary", async () => {
    const sha = "d".repeat(64);
    const payload = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const s = String(url);
      if (s.endsWith("/v1/files/write")) {
        return new Response(JSON.stringify({ code: "conflict", message: "modified", currentSha256: sha }), { status: 409 });
      }
      if (s.endsWith("/v1/files/download-url")) {
        return new Response(JSON.stringify({ url: "https://s3.local/obj?sig=1", expiresAt: "2026-12-12T20:00:00Z" }), { status: 200 });
      }
      if (s === "https://s3.local/obj?sig=1") {
        return new Response(payload, { status: 200, headers: { "content-length": String(payload.byteLength) } });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const client = new SpaceClient("http://space.local", { get: async () => ({ token: "cap-tok" } as never) }, fetchMock);

    try {
      await client.call("run-1", "POST", "/v1/files/write", { path: "docs/a.docx", content: "AA==", encoding: "base64" });
      expect.unreachable("expected conflict");
    } catch (err) {
      expect(err).toBeInstanceOf(ToolError);
      expect((err as ToolError).code).toBe("conflict");
      expect((err as ToolError).message).toContain(sha);
    }

    const bytes = await client.downloadBinary("run-1", "docs/a.docx", { versionId: "v2" });
    expect(Buffer.from(bytes).equals(Buffer.from(payload))).toBe(true);

    // Reject oversized downloads
    await expect(client.downloadBinary("run-1", "docs/a.docx", { maxBytes: 3 })).rejects.toMatchObject({ code: "too_large" });
  });
});
