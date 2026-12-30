import type { CortexClient, PermissionCache } from "@megabrain/auth";
import type { Client } from "@temporalio/client";
import { describe, expect, it, vi } from "vitest";
import { MemoryBlobStore } from "../../blob/store.js";
import { FakeLanguageModel } from "../../testing/fake-model.js";
import type { SpaceClient } from "../space.js";
import type { ToolCallContext } from "../types.js";
import { pageCreateTool } from "./page-create.js";
import { pageReviewTool } from "./page-review.js";
import { MemoryPageSessionStore } from "./page-session.js";
import type { SandboxManager } from "./page-sandbox-manager.js";
import { pageSandboxTools } from "./page-tools.js";

const ctx: ToolCallContext = {
  runId: "chat", tenant: "acme", userId: "user:42", workflowId: "chat", idempotencyKey: "chat/1",
  toolCallId: "1", agentId: "harness", heartbeat: vi.fn(), signal: new AbortController().signal,
};
const endpoint = { mode: "uds" as const, socketPath: "/tmp/page.sock" };
const files = { "src/App.tsx": "export default function App() { return <main>Sales</main> }" };
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=", "base64");

function fixture() {
  const sessions = new MemoryPageSessionStore();
  const blobs = new MemoryBlobStore();
  const request = vi.fn(async (_method: string, path: string, body: unknown) => {
    if (path === "/files") return { written: Object.keys((body as { files: object }).files), deleted: [] };
    if (path === "/behave") return {
      hash: "same", pass: true, totalDurationMs: 10,
      scenarios: [{ name: "Tooltip", pass: true, stepsCompleted: 2, totalSteps: 2, issues: [], consoleErrors: [], runtime: [],
        hoverProof: { path: "/capture.png", hoverStep: 0, assertStep: 1 } }],
    };
    if (path === "/build") return { ok: true, iterations: 1, maxIterations: 6, hash: "new", typeErrors: [], bytes: 50, durationMs: 12 };
    return {};
  });
  const conn = { endpoint, request };
  const sandbox = { acquire: async () => conn, connect: () => conn, release: vi.fn(async () => {}) } as unknown as SandboxManager;
  const tools = new Map(pageSandboxTools({
    sessions, sandbox, blobs, readLocalFile: async () => png, space: {} as SpaceClient,
  }).map((tool) => [tool.name, tool]));
  return { sessions, blobs, request, sandbox, tools };
}

describe("page-builder recovery", () => {
  it("inspects, searches and patches a revision without rewriting other files", async () => {
    const {sessions,tools,request} = fixture();
    await sessions.set({...ctx, parentRunId:"p", parentStreamKey:"chat", endpoint, planPath:"plan", updatedAt:"", maxIterations:8, iterations:1});
    await sessions.saveDraft(ctx.runId,{files:{...files,"src/data.json":"{}"},deleted:[]});
    const invoke = (input: unknown) => tools.get("page.write_files")!.execute("",input,ctx);
    const project = await invoke({inspect:{}}) as {revision:string};
    expect(project).toMatchObject({total:2,next:"build"});
    expect(await invoke({search:{text:"Sales"}})).toMatchObject({revision:project.revision,matches:[{path:"src/App.tsx",line:1}]});
    expect(request).not.toHaveBeenCalled();
    const patch = {revision:project.revision,edits:[{path:"src/App.tsx",before:"Sales",after:"Profit"}]};
    await expect(invoke({patch})).resolves.toMatchObject({written:["src/App.tsx"]});
    await expect(invoke({patch})).rejects.toMatchObject({code:"stale_revision"});
    expect(request).toHaveBeenCalledTimes(1);
    expect((await sessions.getDraft(ctx.runId))?.files["src/data.json"]).toBe("{}");
  });
  it("applies a batch of unique edits to the same revision and keeps the build when a match is unsafe", async () => {
    const { sessions, tools, request } = fixture();
    const path = "src/App.tsx";
    const original = "header\nconst label = 'Sales';\nheader\nexport default label;";
    await sessions.set({ ...ctx, parentRunId: "parent", parentStreamKey: "chat", endpoint, planPath: "plan",
      updatedAt: "", maxIterations: 8, iterations: 1, lastBuild: { hash: "first", bytes: 1, durationMs: 1, typeErrors: [] } });
    await sessions.saveDraft(ctx.runId, { files: { [path]: original, "src/style.css": "body{}" }, deleted: [] });
    const write = (input: unknown) => tools.get("page.write_files")!.execute("", input, ctx);
    await expect(write({ read: { path: "src/missing.tsx" } })).rejects.toThrow(/src\/style.css/);
    await expect(write({ read: "wrong shape" })).rejects.toThrow(/src\/App.tsx/);
    await expect(write({ files: { [path]: "changed", "src/kit/x.ts": "protected" } })).rejects.toThrow(/No writes applied/);
    await expect(write({ read: { path, line: 2 } })).resolves.toMatchObject({ line: 2, offset: 7 });
    await expect(write({ read: { path, find: "Sales" } })).resolves.toMatchObject({ content: original });
    const edit = { path, before: "Sales", after: "Net $&" };
    for (const before of ["header", "stale", "const label = 'Sales'"]) {
      await expect(write({ edits: [edit, { path, before, after: "new" }] })).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(write({ files: { [path]: original } })).resolves.toMatchObject({ written: [] });
    expect(request).not.toHaveBeenCalled();
    expect((await sessions.get(ctx.runId))?.lastBuild?.hash).toBe("first");
    await expect(write({ edits: [edit, { path, before: "default label", after: "default label.trim()" }] }))
      .resolves.toMatchObject({ changes: [{ firstLine: 2 }, { firstLine: 4 }] });
    expect(request.mock.calls[0]?.[2]).toEqual({ files: { [path]: "header\nconst label = 'Net $&';\nheader\nexport default label.trim();" } });
    expect((await sessions.getDraft(ctx.runId))?.files["src/style.css"]).toBe("body{}");
    expect((await sessions.get(ctx.runId))?.lastBuild).toBeUndefined();
    await tools.get("page.build")!.execute("", {}, ctx);
    await expect(tools.get("page.build")!.execute("", {}, ctx)).resolves.toMatchObject({ reused: true, iterations: 2 });
    expect(request.mock.calls.map(c => c[1])).toEqual(["/files", "/build"]);
  });

  it("recovers a checked draft on a final compiler failure, preserves the limit and requires fresh gates", async () => {
    const { sessions, tools, request } = fixture();
    const checkpoint = { hash: "old", typeErrors: [], bytes: 42, durationMs: 2 };
    await sessions.set({ ...ctx, parentRunId: "parent", parentStreamKey: "chat", updatedAt: "", endpoint, planPath: "plan",
      maxIterations: 8, iterations: 7, checkpoint });
    await sessions.saveDraft(ctx.runId, { files, deleted: [] }, "checked");
    await sessions.saveDraft(ctx.runId, { files: { "src/App.tsx": "broken" }, deleted: [] });
    request.mockResolvedValueOnce({ ok: true, iterations: 8, maxIterations: 8, hash: "bad", typeErrors: ["TS2339"], bytes: 9, durationMs: 5 })
      .mockResolvedValueOnce({ hash: "old" });
    await expect(tools.get("page.build")!.execute("", {}, ctx)).resolves.toMatchObject({
      restored: true, hash: "old", failedAttempt: "TS2339", buildsRemaining: 0, iterations: 8,
    });
    expect(request.mock.calls.map(c => c[1])).toEqual(["/build", "/restore"]);
    expect((await sessions.getDraft(ctx.runId))?.files).toEqual(files);
    const session = await sessions.get(ctx.runId);
    expect(session?.lastBuild).toEqual(checkpoint);
    expect(session?.lastCheck).toBeUndefined();
    expect(session?.lastReview).toBeUndefined();
    await expect(tools.get("page.write_files")!.execute("", { files }, ctx)).rejects.toMatchObject({ code: "MAX_ITERATIONS_EXCEEDED" });
  });

  it("verifies hover on build 6/6 with a real evidence attachment and no file mutation or extra build", async () => {
    const { sessions, blobs, tools, request, sandbox } = fixture();
    await blobs.putBytes("blob://desktop", png);
    await sessions.set({
      ...ctx, parentRunId: "parent", parentStreamKey: "chat", brief: "Check chart tooltip", kind: "dashboard",
      updatedAt: "", planPath: "artifacts/plan.json", maxIterations: 6, iterations: 6, endpoint,
      lastBuild: { hash: "same", typeErrors: [], durationMs: 10, bytes: 50 },
      lastCheck: { hash: "same", pass: true, interactiveControls: 3, errors: 0, warnings: 0, summary: {},
        screenshots: [{ viewport: "desktop", blobRef: "blob://desktop" }] },
      lastBehave: { hash: "same", pass: true, failed: 0, scenarios: 1, summary: {} },
    });
    const model = new FakeLanguageModel(["verify", "accept"].map((decision) => ({ text: [JSON.stringify({
      scores: { hierarchy: 5, alignment: 4, spacing: 4, typography: 5, color: 4, dataViz: 4, consistency: 4, density: 4 },
      kindChecksPassed: true, briefSatisfied: decision === "accept", decision,
      evidence: ["Static graph"], issues: decision === "verify" ? ["Check hover"] : [],
    })] })));
    const review = pageReviewTool({ sessions, blobs, sandbox, resolveModels: async () => [{ model, ref: { provider: "fake", id: "vlm" } }] });
    const inspect = () => review.execute("page.review@1", { buildHash: "same", kind: "dashboard" }, ctx);
    await expect(inspect()).resolves.toMatchObject({ pass: false, buildsRemaining: 0, needsVerification: true });
    await expect(tools.get("page.write_files")!.execute("", { files }, ctx)).rejects.toMatchObject({ code: "MAX_ITERATIONS_EXCEEDED" });
    await expect(tools.get("page.build")!.execute("", {}, ctx)).rejects.toMatchObject({ code: "MAX_ITERATIONS_EXCEEDED" });
    await tools.get("page.behave")!.execute("", { scenarios: [{ name: "Tooltip", steps: [
      { action: "hover", selector: "#slice" }, { action: "assert", selector: "#tip", expect: { visible: true, textContains: "125" } },
    ] }] }, ctx);
    await expect(inspect()).resolves.toMatchObject({ pass: true, buildsRemaining: 0 });
    expect(JSON.stringify(model.calls[1]?.prompt)).toContain("hover: scenario 1, action 1, assert 2");
    expect(request.mock.calls.map((c) => c[1])).toEqual(["/gate/review", "/behave", "/gate/review"]);
    expect((await sessions.get(ctx.runId))?.iterations).toBe(6);
  });

  it("reuses a published source only for the same owner, artifact and personal conversation", async () => {
    const { sessions, sandbox } = fixture();
    const artifactRef = "artifacts/page-builder/published/sales.html";
    const make = (id:string) => ({...ctx,conversationId:"private",idempotencyKey:"key-"+id,toolCallId:id});
    const start = vi.fn(async (_name: string, opts: {workflowId:string}) => ({result:async()=>{
      if(start.mock.calls.length===1){
        await sessions.saveDraft(opts.workflowId,{files,deleted:[]});
        await sessions.update(opts.workflowId,cur=>({...cur,planPath:"artifacts/plan.json",lastSnapshot:{
          status:"passed",artifactPath:artifactRef,reportPath:"artifacts/report.json",title:"Sales",mediaType:"text/html",
          sha256:"a".repeat(64),buildHash:"old",electron:"45",chromium:"100",bytes:9,iterations:1,
        }}));
      }
      return {status:"completed"};
    }}));
    const create=pageCreateTool({sessions,sandbox,farmTaskQueue:"farm",grantSpaceAccess:vi.fn(),
      client:{workflow:{start}} as unknown as Client,permissions:{authorize:vi.fn()} as unknown as PermissionCache,
      cortex:{getAgent:async()=>({status:"active",currentVersion:1})} as unknown as CortexClient});
    const published=await create.execute("",{brief:"Sales"},make("first")) as {childRunId:string};
    const request={brief:"Update",sourceRunId:published.childRunId,revise:{artifactRef,instructions:"Replace Sales"}};
    const same=await create.execute("",request,make("second")) as {childRunId:string};
    expect((await sessions.getDraft(same.childRunId))?.files).toEqual(files);
    expect((await sessions.get(same.childRunId))?.lastSnapshot).toBeUndefined();
    for(const [id,over] of [["third",{conversationId:"other"}],["fourth",{userId:"user:9"}]] as const){
      const foreign=await create.execute("",request,{...make(id),...over}) as {childRunId:string};
      expect(await sessions.getDraft(foreign.childRunId)).toBeUndefined();
    }
  });

  it("closes the old sandbox, reauthorizes the draft and restores files without inheriting checks", async () => {
    const { sessions, sandbox, tools, request } = fixture();
    const authorize = vi.fn();
    const grantSpaceAccess = vi.fn();
    const start = vi.fn(async (_name: string, opts: { workflowId: string }) => {
      const runId = opts.workflowId;
      const child = { ...ctx, runId, workflowId: runId, agentId: "page-builder" };
      return { result: async () => {
        const session = await sessions.get(runId);
        if (!session?.resumedFrom) {
          await sessions.update(runId, (s) => ({ ...s, planPath: "artifacts/plan.json" }));
          await tools.get("page.write_files")!.execute("", { files }, child);
          await sessions.update(runId, (s) => ({ ...s, iterations: 6, lastFailure: "Check hover" }));
          return { status: "failed" };
        }
        expect(session).toMatchObject({ planPath: "artifacts/plan.json", iterations: 0 });
        expect(session.lastCheck).toBeUndefined();
        expect(session.endpoint).toBeUndefined();
        await expect(tools.get("page.write_files")!.execute("", { read: { path: "src/App.tsx" } }, child)).resolves.toMatchObject({ content: files["src/App.tsx"] });
        await tools.get("page.build")!.execute("", {}, child);
        return { status: "failed" };
      } };
    });
    const create = pageCreateTool({
      sessions, sandbox, farmTaskQueue: "farm", grantSpaceAccess, client: { workflow: { start } } as unknown as Client,
      permissions: { authorize } as unknown as PermissionCache,
      cortex: { getAgent: async () => ({ status: "active", currentVersion: 1 }) } as unknown as CortexClient,
    });
    const first = await create.execute("", { brief: "Dashboard", kind: "dashboard", maxIterations: 6, data: [{ path: "inbox/table.csv" }] }, ctx) as { resumeRunId: string };
    expect(first.resumeRunId).toBeTruthy();
    const next = { brief: "Continue", resumeRunId: first.resumeRunId };
    for (const other of [{ tenant: "other" }, { userId: "user:2" }, { threadId: "other" }, { spaceId: "other" }, { streamKey: "other" }]) {
      await expect(create.execute("", next, { ...ctx, ...other })).rejects.toMatchObject({ code: "draft_unavailable" });
    }
    await create.execute("", next, { ...ctx, toolCallId: "2", idempotencyKey: "chat/2" });
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(grantSpaceAccess).toHaveBeenLastCalledWith(expect.objectContaining({ paths: ["inbox/table.csv"] }));
    expect(sandbox.release).toHaveBeenCalledTimes(2);
    expect(request.mock.calls.map((c) => c[1])).toEqual(["/files", "/files", "/build"]);
    expect(request.mock.calls[1]?.[2]).toMatchObject({ files });
  });
});
