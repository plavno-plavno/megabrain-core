import { describe, expect, it } from "vitest";
import { planApproval } from "./policy.js";
import type { RunTool } from "./types.js";

function makeTool(overrides: Partial<RunTool>): RunTool {
  return {
    key: "test.tool@1",
    description: "test",
    inputSchema: { type: "object" },
    approval: "never",
    risk: "read",
    source: "registry",
    ...overrides,
  };
}

describe("policy: planApproval & untrustedContextReadInTurn (Task 4.4)", () => {
  it("escalates external and irreversible tools with reason untrusted_context even when approval is never or once-approved", () => {
    const ext = makeTool({ key: "mcp:mail/send", approval: "never", risk: "external", source: "mcp" });
    const irrev = makeTool({ key: "space.delete@1", approval: "once", risk: "irreversible", source: "registry" });

    expect(
      planApproval(ext, {
        onceApproved: new Set([ext.key]),
        localReadInTurn: false,
        othersJoinedTurn: false,
        untrustedContextReadInTurn: true,
      }),
    ).toEqual({ kind: "ask", scope: "call", reason: "untrusted_context" });

    expect(
      planApproval(irrev, {
        onceApproved: new Set([irrev.key]),
        localReadInTurn: false,
        othersJoinedTurn: false,
        untrustedContextReadInTurn: true,
      }),
    ).toEqual({ kind: "ask", scope: "call", reason: "untrusted_context" });
  });

  it("does not block read tools (context.read@1, space.read@1) when untrustedContextReadInTurn is true", () => {
    const ctxRead = makeTool({ key: "context.read@1", approval: "never", risk: "read", source: "registry" });
    const spaceRead = makeTool({ key: "space.read@1", approval: "never", risk: "read", source: "registry" });

    for (const t of [ctxRead, spaceRead]) {
      expect(
        planApproval(t, {
          onceApproved: new Set(),
          localReadInTurn: false,
          othersJoinedTurn: false,
          untrustedContextReadInTurn: true,
        }),
      ).toEqual({ kind: "run" });
    }
  });

  it("allows external tool with approval=never when no untrusted context or local files were read", () => {
    const ext = makeTool({ key: "mcp:mail/send", approval: "never", risk: "external", source: "mcp" });
    expect(
      planApproval(ext, {
        onceApproved: new Set(),
        localReadInTurn: false,
        othersJoinedTurn: false,
        untrustedContextReadInTurn: false,
      }),
    ).toEqual({ kind: "run" });
  });

  it("forces per-call approval for context.share@1 even if approval=never or onceApproved", () => {
    for (const key of ["context.share@1", "registry:context.share@1"]) {
      const shareTool = makeTool({ key, approval: "never", risk: "write", source: "registry" });
      expect(
        planApproval(shareTool, {
          onceApproved: new Set([key]),
          localReadInTurn: false,
          othersJoinedTurn: false,
          untrustedContextReadInTurn: false,
        }),
      ).toEqual({ kind: "ask", scope: "call", reason: "policy" });
    }
  });
});
