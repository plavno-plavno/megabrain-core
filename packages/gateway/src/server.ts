import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import type { TokenVerifier } from "@megabrain/auth";
import { TokenError } from "@megabrain/auth";
import type { SessionTokenClaims } from "@megabrain/contracts/cortex";
import type { DeviceRevocations, SpaceRevocationMessage } from "@megabrain/stream";
import { ClientConnection, CLOSE_REVOKED, type ConnectionDeps } from "./connection.js";

export interface GatewayOptions extends ConnectionDeps {
  readonly verifier: TokenVerifier;
  readonly revocations: DeviceRevocations;
  readonly port?: number;
  readonly host?: string;
  readonly path?: string;
}

export interface Gateway {
  readonly url: string;
  readonly server: Server;
  /** Открытые соединения этого экземпляра. */
  readonly connections: ReadonlySet<ClientConnection>;
  /** Закрыть соединения отозванного устройства (событие `device.revoked`). */
  revokeDevice(deviceId: string, revokedAtMs: number): Promise<number>;
  /** Сбросить кэш ролей и закрыть подписки на Space при исключении участника / смене роли / архивации. */
  revokeSpace(msg: SpaceRevocationMessage): Promise<number>;
  close(): Promise<void>;
}

/** Токен из `Authorization: Bearer` или подпротокола `bearer.<токен>` (браузерный WebSocket заголовков не задаёт). */
function tokenOf(req: IncomingMessage): string | undefined {
  const auth = req.headers.authorization;
  if (auth?.startsWith("Bearer ")) return auth.slice(7);
  const protocols = (req.headers["sec-websocket-protocol"] ?? "").split(",").map((p) => p.trim());
  return protocols.find((p) => p.startsWith("bearer."))?.slice(7);
}

/**
 * WebSocket-шлюз (спека `client-gateway`). Соединение принимается только с действительным сессионным токеном,
 * проверенным локально по ключам cortex; токен отозванного устройства отклоняется до открытия соединения.
 */
export async function startGateway(opts: GatewayOptions): Promise<Gateway> {
  const connections = new Set<ClientConnection>();
  const server = createServer((req, res) => {
    if (req.url === "/healthz") return void res.writeHead(200, { "content-type": "text/plain" }).end("ok");
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({
    noServer: true,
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
      // Сообщения одного соединения обрабатываются по порядку.
      let chain: Promise<void> = Promise.resolve();
      ws.on("message", (data) => {
        chain = chain.then(() => conn.onMessage(data.toString()));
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
      if (msg.kind === "roster_changed" || (msg.kind === "member_role_changed" && msg.role !== "viewer")) return 0;
      let n = 0;
      const reason = msg.kind === "archived" ? "space was archived" : "space access revoked";
      for (const c of connections) {
        if (c.tenant !== msg.tenant) continue;
        if (msg.userId && c.userId !== msg.userId) continue;
        n += await c.revokeSpace(msg.spaceId, reason);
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
