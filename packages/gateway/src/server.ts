import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import type { TokenVerifier } from "@megabrain/auth";
import { TokenError } from "@megabrain/auth";
import type { SessionTokenClaims } from "@megabrain/contracts/cortex";
import type { DeviceRevocations, SpaceRevocationMessage } from "@megabrain/stream";
import { connectorsRoute } from "./connectors.js";
import { ClientConnection, CLOSE_REVOKED, type ConnectionDeps } from "./connection.js";

export interface GatewayOptions extends ConnectionDeps {
  readonly verifier: TokenVerifier;
  readonly revocations: DeviceRevocations;
  readonly port?: number;
  readonly host?: string;
  readonly path?: string;
  /** Max concurrent read-only WS requests per connection on the parallel read lane (default 4). */
  readonly readLaneConcurrency?: number;
}

/**
 * Idempotent read-only client WebSocket message types that execute on a bounded-parallel read lane
 * so slow table/search/preview reads never head-of-line block chat messages, approvals, cancellations, or mutations.
 */
export const PARALLEL_READ_MESSAGE_TYPES: ReadonlySet<string> = new Set([
  "context.table",
  "search.query",
  "search.context",
  "context.blocks",
  "context.list",
  "contexts.list",
  "contexts.active",
  "contexts.get",
  "files.list",
  "spaces.list",
  "spaces.unread.sync",
  "threads.list",
  "threads.read",
  "thread.readers",
  "conversations.list",
  "conversations.read",
]);

export function classifyWsMessageLane(raw: string): "read" | "ordered" {
  try {
    const parsed = JSON.parse(raw) as { readonly type?: unknown };
    if (parsed && typeof parsed === "object" && typeof parsed.type === "string" && PARALLEL_READ_MESSAGE_TYPES.has(parsed.type)) {
      return "read";
    }
  } catch {
    // Malformed frames remain on the ordered lane so standard error reporting preserves ordering.
  }
  return "ordered";
}

/**
 * Dual-lane WebSocket message dispatcher per connection:
 * - Ordered FIFO lane: chat messages, approvals, cancellations, subscriptions, and all mutations.
 * - Bounded-parallel read lane: read-only table/search/blocks/listing requests with configurable concurrency limit.
 */
export class WsMessageDispatcher {
  private orderedChain: Promise<void> = Promise.resolve();
  private activeReads = 0;
  private readonly readQueue: Array<() => void> = [];
  readonly maxReadConcurrency: number;

  constructor(
    private readonly onMessage: (raw: string, received: number) => Promise<void>,
    maxReadConcurrency = 4,
  ) {
    this.maxReadConcurrency = Math.max(1, Math.trunc(maxReadConcurrency));
  }

  dispatch(raw: string): Promise<void> {
    const received = performance.now();
    if (classifyWsMessageLane(raw) === "read") {
      return this.enqueueRead(raw, received);
    }
    const run = this.orderedChain.then(() => this.safeRun(raw, received));
    this.orderedChain = run;
    return run;
  }

  private async safeRun(raw: string, received: number): Promise<void> {
    try {
      await this.onMessage(raw, received);
    } catch {
      // `ClientConnection.onMessage` translates handler errors into protocol error frames; never stall the lane.
    }
  }

  private enqueueRead(raw: string, received: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const start = () => {
        this.activeReads += 1;
        void this.safeRun(raw, received).finally(() => {
          this.activeReads -= 1;
          const next = this.readQueue.shift();
          if (next) next();
          resolve();
        });
      };
      if (this.activeReads < this.maxReadConcurrency) {
        start();
      } else {
        this.readQueue.push(start);
      }
    });
  }
}

export interface Gateway {
  readonly url: string;
  readonly server: Server;
  /** Open connections on this instance. */
  readonly connections: ReadonlySet<ClientConnection>;
  /** Close connections for a revoked device (`device.revoked` event). */
  revokeDevice(deviceId: string, revokedAtMs: number): Promise<number>;
  /** Invalidate the role cache and close Space subscriptions when a member is removed / role changes / Space is archived. */
  revokeSpace(msg: SpaceRevocationMessage): Promise<number>;
  close(): Promise<void>;
}

/** Token from `Authorization: Bearer` or the `bearer.<token>` subprotocol (browser WebSocket cannot set headers). */
function tokenOf(req: IncomingMessage): string | undefined {
  const auth = req.headers.authorization;
  if (auth?.startsWith("Bearer ")) return auth.slice(7);
  const protocols = (req.headers["sec-websocket-protocol"] ?? "").split(",").map((p) => p.trim());
  return protocols.find((p) => p.startsWith("bearer."))?.slice(7);
}

/**
 * WebSocket gateway (spec `client-gateway`). Accepts connections only with a valid session token
 * verified locally against cortex keys; a revoked device token is rejected before opening the connection.
 */
export async function startGateway(opts: GatewayOptions): Promise<Gateway> {
  const connections = new Set<ClientConnection>();
  const connectors = connectorsRoute(opts);
  const server = createServer((req, res) => {
    if (connectors && req.url === "/v1/connectors") return void connectors(req,res);
    if (req.url === "/healthz") return void res.writeHead(200, { "content-type": "text/plain" }).end("ok");
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 20 * 1024 * 1024,
    handleProtocols: (protocols) => (protocols.has("megabrain.v1") ? "megabrain.v1" : false),
  });

  server.on("upgrade", async (req, socket, head) => {
    if ((req.url ?? "").split("?")[0] !== (opts.path ?? "/ws")) return socket.destroy();
    const reject = (status: number, text: string) => {
      socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    const token = tokenOf(req);
    if (!token) return reject(401, "Unauthorized");
    let claims: SessionTokenClaims;
    try {
      claims = await opts.verifier.verifySession(token);
    } catch (e) {
      return reject(401, e instanceof TokenError && e.code === "expired" ? "Token Expired" : "Unauthorized");
    }
    if (claims.device_id && (await opts.revocations.isRevoked(claims.device_id, claims.iat))) return reject(403, "Device Revoked");
    wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
      const conn = new ClientConnection(
        {
          send: (m) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(m)),
          close: (code, reason) => ws.close(code, reason),
        },
        claims,
        opts,
      );
      connections.add(conn);
      // Split frames into a strict FIFO ordered lane and a bounded-parallel read-only lane.
      const dispatcher = new WsMessageDispatcher((raw, received) => conn.onMessage(raw, received), opts.readLaneConcurrency ?? 4);
      ws.on("message", (data) => {
        void dispatcher.dispatch(data.toString());
      });
      ws.on("close", () => {
        connections.delete(conn);
        void conn.dispose();
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, opts.host ?? "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `ws://${opts.host ?? "127.0.0.1"}:${port}${opts.path ?? "/ws"}`,
    server,
    connections,
    async revokeDevice(deviceId, revokedAtMs) {
      await opts.revocations.revoke(deviceId, revokedAtMs);
      let n = 0;
      for (const c of connections) {
        if (c.claims.device_id === deviceId && c.claims.iat * 1000 <= revokedAtMs) {
          c.terminate(CLOSE_REVOKED, "forbidden", "device was revoked");
          n += 1;
        }
      }
      return n;
    },
    async revokeSpace(msg) {
      await opts.spaceAccess?.invalidate(msg.tenant, msg.spaceId, msg.userId);
      if (msg.kind === "archived") {
        await opts.spaceAccess?.invalidateUserSpaces?.(msg.tenant);
      } else if (msg.kind === "member_removed" || msg.kind === "member_role_changed" || msg.kind === "user_disabled") {
        await opts.spaceAccess?.invalidateUserSpaces?.(msg.tenant, msg.userId);
      }
      if (msg.kind === "user_disabled") {
        let n = 0;
        for (const c of connections) {
          if (c.tenant !== msg.tenant) continue;
          if (msg.userId && c.userId !== msg.userId) continue;
          c.terminate(CLOSE_REVOKED, "forbidden", "user was disabled");
          n += 1;
        }
        return n;
      }
      if (msg.kind === "roster_changed") return 0;
      if ((msg.kind === "member_role_changed" || msg.kind === "member_removed") && !msg.userId) return 0;
      let n = 0;
      const reason = msg.kind === "archived" ? "space was archived" : "space access revoked";
      for (const c of connections) {
        if (c.tenant !== msg.tenant) continue;
        if (msg.userId && c.userId !== msg.userId) continue;
        if (msg.kind === "member_role_changed") {
          if (msg.role === "viewer") n += await c.revokeSpace(msg.spaceId, reason);
          if (msg.role === "owner" || msg.role === "editor" || msg.role === "viewer") c.membershipChanged(msg.spaceId, msg.role);
        } else if (msg.kind === "archived" || msg.kind === "member_removed") {
          c.membershipLost(msg.spaceId, msg.kind === "archived");
          n += await c.revokeSpace(msg.spaceId, reason);
        }
      }
      return n;
    },
    async close() {
      for (const c of connections) await c.dispose();
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
