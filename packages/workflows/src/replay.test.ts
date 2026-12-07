import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { HistoryAndWorkflowId } from "@temporalio/client";
import { historyFromJSON } from "@temporalio/common/proto-utils";
import { Worker } from "@temporalio/worker";
import { describe, expect, it } from "vitest";

// Проверка воспроизведения сохранённых историй (design, решение 13; правила — docs/workflow-versioning.md).
// Каждая история из test-histories/<тип workflow>/ должна воспроизводиться текущим кодом без расхождений.
const historiesDir = fileURLToPath(new URL("../test-histories/", import.meta.url));
const workflowsPath = fileURLToPath(new URL("./workflows/index.ts", import.meta.url));

async function loadHistories(): Promise<HistoryAndWorkflowId[]> {
  const result: HistoryAndWorkflowId[] = [];
  for (const type of await readdir(historiesDir, { withFileTypes: true })) {
    if (!type.isDirectory()) continue;
    for (const file of await readdir(`${historiesDir}${type.name}`)) {
      if (!file.endsWith(".json")) continue;
      const history = historyFromJSON(JSON.parse(await readFile(`${historiesDir}${type.name}/${file}`, "utf8")));
      result.push({ workflowId: `${type.name}/${file}`, history });
    }
  }
  return result;
}

describe("workflows: воспроизведение сохранённых историй", () => {
  it("каждая сохранённая история воспроизводится текущим кодом", async () => {
    const histories = await loadHistories();
    expect(histories.length).toBeGreaterThan(0);
    const failures: string[] = [];
    for await (const result of Worker.runReplayHistories({ workflowsPath }, histories)) {
      if (result.error) failures.push(`${result.workflowId}: ${result.error.message}`);
    }
    expect(failures).toEqual([]);
  }, 120_000);
});
