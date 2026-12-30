import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { SandboxEndpointInfo } from "./page-session.js";

const execFileAsync = promisify(execFile);

export class SandboxTransportError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly payload: Record<string, unknown>,
  ) {
    super(message);
    this.name = "SandboxTransportError";
  }
}

export interface SandboxConnection {
  readonly endpoint: SandboxEndpointInfo;
  readonly readOutput?: (file: string) => Promise<Buffer>;
  request<T>(method: "GET" | "POST", urlPath: string, body?: unknown, opts?: { timeoutMs?: number; useReviewToken?: boolean }): Promise<T>;
}

export interface SandboxManager {
  acquire(runId: string, opts?: { readonly maxIterations?: number }): Promise<SandboxConnection>;
  connect(endpoint: SandboxEndpointInfo): SandboxConnection;
  release(runId: string): Promise<void>;
  closeAll(): Promise<void>;
}

export interface SandboxManagerConfig {
  readonly mode: "process" | "container";
  readonly maxConcurrent?: number;
  /** Path to `packages/page-sandbox` for `"process"` mode. */
  readonly sandboxDir?: string;
  /** Docker image name for `"container"` mode. */
  readonly image?: string;
  /** Container runtime (`runsc-sandbox` for gVisor, `runc` for local debug). */
  readonly runtime?: string;
  /** Optional path to `deploy/run-sandbox.sh`. */
  readonly runScript?: string;
}

/** HTTP transport over Unix domain socket or internal Docker TCP with Bearer auth. */
export function createSandboxConnection(endpoint: SandboxEndpointInfo): SandboxConnection {
  return {
    endpoint,
    request<T>(
      method: "GET" | "POST",
      urlPath: string,
      body?: unknown,
      opts: { timeoutMs?: number; useReviewToken?: boolean } = {},
    ): Promise<T> {
      const timeoutMs = opts.timeoutMs ?? 120_000;
      const token = opts.useReviewToken ? (endpoint.reviewToken ?? endpoint.token) : endpoint.token;
      const encoded = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
      const headers: Record<string, string | number> = {};
      if (encoded) {
        headers["content-type"] = "application/json";
        headers["content-length"] = encoded.byteLength;
      }
      if (token) headers.authorization = `Bearer ${token}`;

      const reqOpts: http.RequestOptions =
        endpoint.mode === "uds"
          ? { socketPath: endpoint.socketPath, path: urlPath, method, headers }
          : { host: endpoint.host, port: endpoint.port, path: urlPath, method, headers };

      return new Promise<T>((resolve, reject) => {
        const req = http.request(reqOpts, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let parsed: Record<string, unknown>;
            try {
              parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
            } catch {
              parsed = { error: text };
            }
            const status = res.statusCode ?? 500;
            if (status >= 200 && status < 300) {
              resolve(parsed as T);
            } else {
              const code = typeof parsed.code === "string" ? parsed.code : `HTTP_${status}`;
              const msg = typeof parsed.error === "string" ? parsed.error : `HTTP ${status}`;
              reject(new SandboxTransportError(status, code, msg, parsed));
            }
          });
        });
        req.setTimeout(timeoutMs, () => {
          req.destroy(new Error(`sandbox ${method} ${urlPath} timed out after ${timeoutMs}ms`));
        });
        req.on("error", reject);
        if (encoded) req.write(encoded);
        req.end();
      });
    },
  };
}

function sessionSlug(runId: string): string {
  return createHash("sha256").update(runId).digest("hex").slice(0, 20);
}

function defaultSandboxDir(): string {
  // Resolve sibling package `packages/page-sandbox` relative to `packages/activities/{src,dist}/tools/builtin/`.
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../page-sandbox");
}

interface ActiveProcessEntry {
  readonly conn: SandboxConnection;
  readonly proc: ChildProcess;
  readonly workDir: string;
}

/** Local/CI headless Electron 45.7.0 process sandbox manager with concurrency cap (`MB_SANDBOX_MAX_CONCURRENT`). */
export class LocalProcessSandboxManager implements SandboxManager {
  private readonly active = new Map<string, ActiveProcessEntry>();
  private readonly starting = new Map<string, Promise<SandboxConnection>>();
  private readonly maxConcurrent: number;
  private readonly sandboxDir: string;

  constructor(opts: { readonly maxConcurrent?: number; readonly sandboxDir?: string } = {}) {
    this.maxConcurrent = Math.max(1, opts.maxConcurrent ?? 4);
    this.sandboxDir = opts.sandboxDir ?? defaultSandboxDir();
  }

  connect(endpoint: SandboxEndpointInfo): SandboxConnection {
    return createSandboxConnection(endpoint);
  }

  async acquire(runId: string, opts?: { readonly maxIterations?: number }): Promise<SandboxConnection> {
    const existing = this.active.get(runId);
    if (existing && existing.proc.exitCode === null) return existing.conn;

    const inflight = this.starting.get(runId);
    if (inflight) return inflight;

    if (this.active.size + this.starting.size >= this.maxConcurrent) {
      throw new SandboxTransportError(
        503,
        "SANDBOX_CAPACITY_EXCEEDED",
        `sandbox concurrency limit reached (${this.maxConcurrent})`,
        { maxConcurrent: this.maxConcurrent },
      );
    }

    const promise = this.startProcess(runId, opts?.maxIterations).finally(() => this.starting.delete(runId));
    this.starting.set(runId, promise);
    return promise;
  }

  async release(runId: string): Promise<void> {
    const entry = this.active.get(runId);
    if (!entry) return;
    this.active.delete(runId);
    if (entry.proc.exitCode === null) {
      entry.proc.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          entry.proc.kill("SIGKILL");
          resolve();
        }, 3000);
        entry.proc.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    await fs.rm(entry.workDir, { recursive: true, force: true }).catch(() => {});
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.active.keys()].map((id) => this.release(id)));
  }

  private async startProcess(runId: string, maxIterations?: number): Promise<SandboxConnection> {
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), `mb-sbx-${sessionSlug(runId).slice(0, 8)}-`));
    const socketPath = path.join(workDir, "api.sock");
    const userDataDir = path.join(workDir, "user-data");
    await fs.mkdir(userDataDir, { recursive: true });

    const reviewToken = randomBytes(24).toString("base64url");
    const electronBin = path.join(this.sandboxDir, "node_modules", "electron", "dist", "electron");
    const serverJs = path.join(this.sandboxDir, "dist", "server.js");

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
        cwd: this.sandboxDir,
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
          SANDBOX_TEMPLATE_DIR: path.join(this.sandboxDir, "template"),
          SANDBOX_NODE_MODULES: path.join(this.sandboxDir, "node_modules"),
          SANDBOX_NODE_BIN: process.execPath,
          SANDBOX_REVIEW_TOKEN: reviewToken,
          ...(maxIterations !== undefined ? { SANDBOX_MAX_ITERATIONS: String(maxIterations) } : {}),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let logs = "";
    const spawnState: { error: Error | null } = { error: null };
    proc.on("error", (err) => {
      spawnState.error = err;
    });
    proc.stdout?.on("data", (d: Buffer) => {
      logs = (logs + d.toString()).slice(-4000);
    });
    proc.stderr?.on("data", (d: Buffer) => {
      logs = (logs + d.toString()).slice(-4000);
    });

    const endpoint: SandboxEndpointInfo = { mode: "uds", socketPath, reviewToken };
    const conn = createSandboxConnection(endpoint);

    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      if (spawnState.error) {
        await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
        throw new Error(`failed to spawn page-sandbox (${electronBin}): ${spawnState.error.message}`);
      }
      if (proc.exitCode !== null) {
        await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
        throw new Error(`page-sandbox process exited with code ${proc.exitCode}: ${logs}`);
      }
      try {
        await conn.request("GET", "/health", undefined, { timeoutMs: 1500 });
        this.active.set(runId, { conn, proc, workDir });
        return conn;
      } catch {
        await new Promise((r) => setTimeout(r, 150));
      }
    }

    proc.kill("SIGKILL");
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
    throw new Error(`page-sandbox process failed to become healthy within 25s: ${logs}`);
  }
}

interface ActiveContainerEntry {
  readonly conn: SandboxConnection;
  readonly containerName: string;
  readonly managedLease: boolean;
}

/** Only read regular files inside this container's output volume. Resolve the
 * opened descriptor on the Linux worker to catch symlink swaps before reading. */
export async function readContainerOutput(out: string, file: string): Promise<Buffer> {
  const prefix = "/workspace/out/";
  if (!file.startsWith(prefix) || path.posix.normalize(file) !== file || !path.isAbsolute(out)) {
    throw new Error("Invalid sandbox output path");
  }
  const root = path.resolve(out);
  const target = path.join(root, file.slice(prefix.length));
  const handle = await fs.open(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (await fs.realpath(`/proc/self/fd/${handle.fd}`) !== target || !(await handle.stat()).isFile()) {
      throw new Error("Invalid sandbox output file");
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** Production gVisor Docker container sandbox manager (`--network none`, `--read-only`, `--cap-drop ALL`, UID 10001). */
export class ContainerSandboxManager implements SandboxManager {
  private readonly active = new Map<string, ActiveContainerEntry>();
  private readonly starting = new Map<string, Promise<SandboxConnection>>();
  private readonly maxConcurrent: number;
  private readonly image: string;
  private readonly runtime: string;
  private readonly runScript: string;

  constructor(opts: { readonly maxConcurrent?: number; readonly image?: string; readonly runtime?: string; readonly runScript?: string } = {}) {
    this.maxConcurrent = Math.max(1, opts.maxConcurrent ?? 4);
    this.image = opts.image ?? "megabrain/page-sandbox:0.1.0";
    this.runtime = opts.runtime ?? "runsc-sandbox";
    this.runScript = opts.runScript ?? path.join(defaultSandboxDir(), "deploy", "run-sandbox.sh");
  }

  connect(endpoint: SandboxEndpointInfo): SandboxConnection {
    return createSandboxConnection(endpoint);
  }

  async acquire(runId: string, opts?: { readonly maxIterations?: number }): Promise<SandboxConnection> {
    const existing = this.active.get(runId);
    if (existing) return existing.conn;
    const pending = this.starting.get(runId);
    if (pending) return pending;
    if (this.active.size + this.starting.size >= this.maxConcurrent) {
      throw new SandboxTransportError(
        503,
        "SANDBOX_CAPACITY_EXCEEDED",
        `sandbox concurrency limit reached (${this.maxConcurrent})`,
        { maxConcurrent: this.maxConcurrent },
      );
    }

    const pendingStart = this.startContainer(runId, opts).finally(() => this.starting.delete(runId));
    this.starting.set(runId, pendingStart);
    return pendingStart;
  }

  private async startContainer(runId: string, opts?: { readonly maxIterations?: number }): Promise<SandboxConnection> {
    const id = sessionSlug(runId);
    const { stdout } = await execFileAsync("bash", [this.runScript, id], {
      env: {
        ...process.env,
        SANDBOX_IMAGE: this.image,
        SANDBOX_RUNTIME: this.runtime,
      },
      timeout: 30_000,
    });
    const info = JSON.parse(stdout.trim()) as { out: string; managedLease?: boolean } & (
      | { mode: "uds"; socket: string; reviewToken?: string }
      | { mode: "tcp"; host: string; port: number; token: string; reviewToken?: string });
    if (!info.out || !path.isAbsolute(info.out) || path.basename(info.out) !== id) {
      throw new Error("Invalid sandbox output directory");
    }
    const endpoint: SandboxEndpointInfo =
      info.mode === "tcp"
        ? { mode: "tcp", host: info.host, port: info.port, token: info.token, ...(info.reviewToken ? { reviewToken: info.reviewToken } : {}) }
        : { mode: "uds", socketPath: info.socket, ...(info.reviewToken ? { reviewToken: info.reviewToken } : {}) };
    const conn: SandboxConnection = {
      ...createSandboxConnection(endpoint),
      readOutput: (file) => readContainerOutput(info.out, file),
    };
    if (opts?.maxIterations !== undefined) {
      await conn.request("POST", "/files", { maxIterations: opts.maxIterations });
    }
    this.active.set(runId, { conn, containerName: `page-sbx-${id}`, managedLease: info.managedLease === true });
    return conn;
  }

  async release(runId: string): Promise<void> {
    await this.starting.get(runId)?.catch(() => {});
    const entry = this.active.get(runId);
    const name = entry?.containerName ?? `page-sbx-${sessionSlug(runId)}`;
    this.active.delete(runId);
    await execFileAsync("docker", ["rm", "-f", name], { timeout: 15_000 }).catch(() => {});
  }

  async closeAll(): Promise<void> {
    // A broker with its own expiry can reconnect the next worker to live sessions.
    await Promise.allSettled(this.starting.values());
    await Promise.all([...this.active].map(([id, entry]) => entry.managedLease ? this.active.delete(id) : this.release(id)));
  }
}

export function createSandboxManager(cfg: SandboxManagerConfig): SandboxManager {
  if (cfg.mode === "container") {
    return new ContainerSandboxManager({
      ...(cfg.maxConcurrent !== undefined ? { maxConcurrent: cfg.maxConcurrent } : {}),
      ...(cfg.image ? { image: cfg.image } : {}),
      ...(cfg.runtime ? { runtime: cfg.runtime } : {}),
      ...(cfg.runScript ? { runScript: cfg.runScript } : {}),
    });
  }
  return new LocalProcessSandboxManager({
    ...(cfg.maxConcurrent !== undefined ? { maxConcurrent: cfg.maxConcurrent } : {}),
    ...(cfg.sandboxDir ? { sandboxDir: cfg.sandboxDir } : {}),
  });
}
