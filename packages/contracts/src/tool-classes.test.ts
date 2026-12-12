import { describe, expect, it } from "vitest";
import { PAGE_SYSTEM_TOOL_KEYS, TOOL_QUEUES, routeTool } from "./tool-classes.js";

describe("tool-classes: маршрутизация очереди sandbox и инструментов page.*", () => {
  it("TOOL_QUEUES содержит sandbox", () => {
    expect(TOOL_QUEUES).toContain("sandbox");
  });

  it("routeTool направляет page.create@1 в system, 6 инструментов песочницы в sandbox, page.review@1 в llm", () => {
    expect(routeTool("page.create@1")).toEqual({ source: "registry", queue: "system", name: "page.create" });
    for (const k of [
      "page.write_files@1",
      "page.load_data@1",
      "page.build@1",
      "page.behave@1",
      "page.check@1",
      "page.snapshot@1",
    ]) {
      expect(routeTool(k)).toEqual({ source: "registry", queue: "sandbox", name: k.slice(0, -2) });
    }
    expect(routeTool("page.review@1")).toEqual({ source: "registry", queue: "llm", name: "page.review" });
    expect(PAGE_SYSTEM_TOOL_KEYS).toHaveLength(7);
  });

  it("routeTool направляет doc.create@1, doc.read@1, doc.edit@1 в очередь docs", () => {
    expect(routeTool("doc.create@1")).toEqual({ source: "registry", queue: "docs", name: "doc.create" });
    expect(routeTool("doc.read@1")).toEqual({ source: "registry", queue: "docs", name: "doc.read" });
    expect(routeTool("doc.edit@1")).toEqual({ source: "registry", queue: "docs", name: "doc.edit" });
  });
});
