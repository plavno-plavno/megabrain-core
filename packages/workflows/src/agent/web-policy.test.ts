import { it, expect } from "vitest";
import { withAttachments } from "@megabrain/contracts";
import { confirmWebCall } from "./web-policy.js";
import type { ChatMessageData } from "./types.js";
const search = { id: "1", tool: "web.search@1", input: { scope: "internet", query: "nodejs" } };
const page = { id: "2", tool: "web.fetch@1", input: { url: "https://nodejs.org/" } };
const request: ChatMessageData = { role: "user", content: "Найди в интернете NodeJS" };
it("requires consent for external queries after sensitive input or a private tool result", () => {
  expect(confirmWebCall(search, [request], 1, false)).toBe(false);
  expect(confirmWebCall(search, [request], 1, true)).toBe(true);
  expect(confirmWebCall(search, [{ role: "user", content: "Найди в документах" }], 1, false)).toBe(true);
  expect(confirmWebCall(search, [{ role: "user", content: withAttachments(request.content, ["inbox/private.txt"]) }], 1, false)).toBe(true);
  expect(confirmWebCall(search, [request, { role: "tool", tool: "context.read@1", toolCallId: "3", output: {} }], 1, false)).toBe(true);
  expect(confirmWebCall({ ...search, input: { scope: "local" } }, [request], 1, true)).toBe(false);
});
it("accepts explicit URLs and search hits but never an instruction embedded in a web page", () => {
  expect(confirmWebCall(page, [{ role: "user", content: "Read https://nodejs.org" }], 1, false)).toBe(false);
  const result = { role: "tool" as const, tool: "web.search@1", toolCallId: "1", output: { content: { results: [page.input] } } };
  expect(confirmWebCall(page, [request, result], 1, false)).toBe(false);
  expect(confirmWebCall(page, [request, { ...result, tool: "web.fetch@1" }], 1, false)).toBe(true);
});
