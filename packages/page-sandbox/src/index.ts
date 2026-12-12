/**
 * Node-safe exports for `@megabrain/page-sandbox` (no Electron runtime imports).
 * Provides typed HTTP client (Unix socket or TCP), static checks, gate state machine, and constants.
 */
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  BehaveResponse,
  BehaveScenario,
  BuildResponse,
  CheckResponse,
  HealthResponse,
  PageKind,
  ReviewGateVerdict,
  SnapshotResponse,
  ViewportSpec,
} from "./types.js";

export * from "./types.js";
export {
  checkBundleSize,
  checkDocShell,
  checkNetNone,
  checkNoDangerousHtml,
  checkNoLocalStorage,
  checkSecretsGrep,
  runStaticChecks,
} from "./static-checks.js";
export {
  clampMaxIterations,
  isReviewPassing,
  SandboxGateMachine,
  type BehaveGateRecord,
  type BuildGateRecord,
  type CheckGateRecord,
  type SnapshotGateEvaluation,
} from "./gates.js";

export function sandboxPackageDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

export class SandboxApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly payload: Record<string, unknown>,
  ) {
    super(message);
    this.name = "SandboxApiError";
  }
}

export type SandboxEndpoint =
  | { readonly mode: "uds"; readonly socketPath: string; readonly token?: string; readonly reviewToken?: string }
  | { readonly mode: "tcp"; readonly host: string; readonly port: number; readonly token: string; readonly reviewToken?: string };

/** Lightweight HTTP client talking to `@megabrain/page-sandbox` over Unix domain socket or TCP. */
export class SandboxHttpClient {
  constructor(private readonly endpoint: SandboxEndpoint) {}

  health(timeoutMs = 10_000): Promise<HealthResponse> {
    return this.request<HealthResponse>("GET", "/health", undefined, timeoutMs);
  }

  writeFiles(
    payload: {
      readonly files?: Record<string, string | { readonly base64: string }>;
      readonly delete?: readonly string[];
      readonly reset?: boolean;
      readonly maxIterations?: number;
    },
    timeoutMs = 30_000,
  ): Promise<{ ok: true; written: string[]; deleted: string[]; iterations: number; maxIterations: number }> {
    return this.request("POST", "/files", payload, timeoutMs);
  }

  restore(hash: string): Promise<{ ok: true; thumbnail?: string; hash: string; iterations: number; maxIterations: number }> {
    return this.request("POST", "/restore", { hash }, 30_000);
  }

  build(timeoutMs = 120_000): Promise<BuildResponse> {
    return this.request<BuildResponse>("POST", "/build", {}, timeoutMs);
  }

  check(payload: { readonly kind?: PageKind; readonly viewports?: readonly ViewportSpec[] } = {}, timeoutMs = 120_000): Promise<CheckResponse> {
    return this.request<CheckResponse>("POST", "/check", payload, timeoutMs);
  }

  behave(payload: { readonly kind?: PageKind; readonly scenarios: readonly BehaveScenario[] }, timeoutMs = 90_000): Promise<BehaveResponse> {
    return this.request<BehaveResponse>("POST", "/behave", payload, timeoutMs);
  }

  recordReviewGate(
    verdict: Omit<ReviewGateVerdict, "pass">,
    timeoutMs = 15_000,
  ): Promise<{ ok: true; verdict: ReviewGateVerdict }> {
    return this.request("POST", "/gate/review", verdict, timeoutMs, true);
  }

  snapshot(payload: { readonly force?: boolean; readonly kind?: PageKind } = {}, timeoutMs = 30_000): Promise<SnapshotResponse> {
    return this.request<SnapshotResponse>("POST", "/snapshot", payload, timeoutMs);
  }

  private request<T>(
    method: "GET" | "POST",
    urlPath: string,
    body?: unknown,
    timeoutMs = 30_000,
    useReviewToken = false,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const encoded = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
      const token = useReviewToken ? (this.endpoint.reviewToken ?? this.endpoint.token) : this.endpoint.token;
      const headers: Record<string, string | number> = {};
      if (encoded) {
        headers["content-type"] = "application/json";
        headers["content-length"] = encoded.byteLength;
      }
      if (token) headers.authorization = `Bearer ${token}`;

      const reqOpts: http.RequestOptions =
        this.endpoint.mode === "uds"
          ? { socketPath: this.endpoint.socketPath, path: urlPath, method, headers }
          : { host: this.endpoint.host, port: this.endpoint.port, path: urlPath, method, headers };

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
            const message = typeof parsed.error === "string" ? parsed.error : `HTTP ${status}`;
            reject(new SandboxApiError(status, code, message, parsed));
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
  }
}
