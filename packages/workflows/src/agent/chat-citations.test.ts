import { expect, it } from "vitest";
import { ContextSearchHit } from "@megabrain/contracts";
import { buildCitationsFromAnswer } from "./context-citations.js";

it("keeps Telegram references and timestamps without persisting a copy of the excerpt", () => {
  const sourceId = "external_chat/037f2637-e4fc-45b7-8f1e-4b50c481567c/server:42";
  const hit = ContextSearchHit.parse({
    chunkId: 1,
    sourceId,
    citationId: "S2",
    sourceKind: "external_chat",
    scope: "shared:team",
    title: "Telegram",
    sectionPath: "2026-05-20",
    snippet: "private-text",
    modality: "text",
    versionId: "34",
    anchor: { kind: "message", messageId: sourceId },
    untrusted: true,
    score: 0.02,
  });
  const answer = buildCitationsFromAnswer("Новый срок [S2]", [hit]);
  expect(answer.citations).toMatchObject([{ sourceId, versionId: "34", snippet: "2026-05-20" }]);
  expect(JSON.stringify(answer)).not.toContain("private-text");
});
