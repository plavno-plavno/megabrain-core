import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SandboxHttpClient, sandboxPackageDir } from "./index.js";

export const TEST_REVIEW_TOKEN = "test-review-secret-token";

export interface RunningSandbox {
  readonly client: SandboxHttpClient;
  readonly workDir: string;
  readonly socketPath: string;
  readonly proc: ChildProcess;
  stop(): Promise<void>;
}

/** Spawns a real headless Electron 45.7.0 `@megabrain/page-sandbox` process over a temp Unix socket. */
export async function startHeadlessSandbox(extraEnv: Record<string, string> = {}): Promise<RunningSandbox> {
  const pkgDir = sandboxPackageDir();
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "mb-page-sandbox-int-"));
  const socketPath = path.join(workDir, "api.sock");
  const userDataDir = path.join(workDir, "user-data");
  await fs.mkdir(userDataDir, { recursive: true });

  const electronBin = path.join(pkgDir, "node_modules", "electron", "dist", "electron");
  const serverJs = path.join(pkgDir, "dist", "server.js");

  const proc = spawn(
    electronBin,
    [
      "--no-sandbox",
      "--ozone-platform=headless",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--disable-component-update",
      "--disable-background-networking",
      "--no-pings",
      `--user-data-dir=${userDataDir}`,
      serverJs,
    ],
    {
      cwd: pkgDir,
      env: {
        ...process.env,
        HOME: workDir,
        XDG_CONFIG_HOME: path.join(workDir, ".config"),
        XDG_CACHE_HOME: path.join(workDir, ".cache"),
        ELECTRON_DISABLE_SECURITY_WARNINGS: "1",
        ELECTRON_NO_UPDATER: "1",
        SANDBOX_SOCKET: socketPath,
        SANDBOX_APP_DIR: path.join(workDir, "app"),
        SANDBOX_BUILD_DIR: path.join(workDir, "build"),
        SANDBOX_OUT_DIR: path.join(workDir, "out"),
        SANDBOX_TEMPLATE_DIR: path.join(pkgDir, "template"),
        SANDBOX_NODE_MODULES: path.join(pkgDir, "node_modules"),
        SANDBOX_NODE_BIN: process.execPath,
        SANDBOX_REVIEW_TOKEN: TEST_REVIEW_TOKEN,
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  let logs = "";
  proc.stdout?.on("data", (d: Buffer) => {
    logs = (logs + d.toString()).slice(-8000);
  });
  proc.stderr?.on("data", (d: Buffer) => {
    logs = (logs + d.toString()).slice(-8000);
  });

  const client = new SandboxHttpClient({ mode: "uds", socketPath, reviewToken: TEST_REVIEW_TOKEN });
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
      throw new Error(`sandbox exited prematurely with code ${proc.exitCode}\n${logs}`);
    }
    try {
      await client.health(1500);
      return {
        client,
        workDir,
        socketPath,
        proc,
        async stop() {
          if (proc.exitCode === null) {
            proc.kill("SIGTERM");
            await new Promise<void>((resolve) => {
              const t = setTimeout(() => {
                proc.kill("SIGKILL");
                resolve();
              }, 3000);
              proc.once("exit", () => {
                clearTimeout(t);
                resolve();
              });
            });
          }
          await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
        },
      };
    } catch {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  proc.kill("SIGKILL");
  await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  throw new Error(`sandbox did not become healthy in time\n${logs}`);
}
