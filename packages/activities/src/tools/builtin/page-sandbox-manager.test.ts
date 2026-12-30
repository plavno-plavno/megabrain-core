import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { readContainerOutput } from "./page-sandbox-manager.js";

it.runIf(process.platform === "linux")("reads only the current sandbox volume, including through symlinks", async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "page-volume-"));
  const out = path.join(temp, "out");
  try {
    await fs.mkdir(path.join(out, "checks"), { recursive: true });
    await fs.writeFile(path.join(out, "checks/mobile.png"), "test");
    expect((await readContainerOutput(out, "/workspace/out/checks/mobile.png")).toString()).toBe("test");
    await fs.writeFile(path.join(temp, "other"), "unrelated");
    await fs.symlink(temp, path.join(out, "link"));
    await fs.symlink(path.join(temp, "other"), path.join(out, "file"));
    for (const file of ["/workspace/out/link/other", "/workspace/out/file", "/workspace/out/../other",
      "/workspace/out/checks", "/workspace/outside/file", path.join(temp, "other")]) {
      await expect(readContainerOutput(out, file)).rejects.toThrow();
    }
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});
