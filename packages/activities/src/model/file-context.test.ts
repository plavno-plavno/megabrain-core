import { it, expect } from "vitest";
import { fileContext } from "./file-context.js";
import type { ChatMessage, ModelRequest } from "./port.js";
import { BUILTIN_DESCRIPTORS } from "../run/catalog.js";

it("bounds 19 reads, keeps the newest evidence and preserves every call, error and original result", () => {
  const messages: ChatMessage[] = [{ role: "user", content: "Read the report" }];
  for (let i = 0; i < 19; i++) {
    messages.push({ role: "assistant", content: "", toolCalls: [{ tool: "context.read@1", input: { sourceId: "docs/r.html" }, id: String(i) }] });
    messages.push({
      role: "tool",
      tool: "context.read@1",
      toolCallId: String(i),
      output: {
        untrusted: true,
        content: { sourceId: "docs/r.html", blocks: [{ text: "duplicate".repeat(200) }], text: "value-" + i + " " + "z".repeat(3900) },
      },
    });
  }
  messages.push({ role: "tool", tool: "context.read@1", toolCallId: "err", isError: true, output: { error: "not_found" } });
  const req: ModelRequest = {
    model: { provider: "deepseek", id: "deepseek-flash" },
    messages,
    tools: [{ key: "context.read@1", inputSchema: {}, description: "old" }],
  };
  const before = JSON.stringify(messages);
  const projected = fileContext(req);
  expect(JSON.stringify(messages)).toBe(before);
  expect(projected.messages.length).toBe(messages.length);
  expect(projected.messages.at(-1)).toBe(messages.at(-1));
  const json = JSON.stringify(projected.messages);
  expect(json.length).toBeLessThan(24000);
  expect(json).not.toContain("duplicate");
  expect(json).toContain("value-18");
  expect(json).not.toContain("value-0 ");
  expect(projected.tools.map((t) => t.key)).toEqual(["context.read@1"]);
  expect(JSON.stringify(projected.tools)).toContain("needle");
});
it("keeps all reference targets in the compact Word editing schema", () => {
  const schema = BUILTIN_DESCRIPTORS["doc.edit"]!.inputSchema;
  const json = JSON.stringify(schema);
  expect(json.length).toBeLessThan(18000);
  const refs = Array.from(json.matchAll(/"\$ref":"#\/\$defs\/([^"]+)"/g));
  expect(refs.length).toBeGreaterThan(0);
  for (const m of refs) expect(schema.$defs).toHaveProperty(m[1]!);
});
