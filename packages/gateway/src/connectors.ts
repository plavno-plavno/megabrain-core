import { codingCommand, CodingError } from "./coding.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { GatewayOptions } from "./server.js";

// Gateway and connector control listener share the loopback network namespace.
// No raw control commands go through chat history, streams or Temporal.
export function connectorsRoute(
  opts: Pick<GatewayOptions, "verifier" | "revocations" | "spaceAccess"> & Partial<Pick<GatewayOptions, "hub" | "runtime">>,
  port = Number(process.env.MB_CONNECTORS_PORT),
  token = process.env.MB_CONNECTORS_TOKEN,
) {
  const enabled = Number.isInteger(port) && port >= 1 && port <= 65535 && token && token.length >= 32;
  if (!enabled && !opts.hub) return;
  const url = "http://127.0.0.1:" + port + "/internal/connectors";
  return async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("cache-control", "no-store");
    res.setHeader("content-type", "application/json");
    const deny = (code: number) => res.writeHead(code).end("{}");
    if (req.method !== "POST" || !req.headers.authorization?.startsWith("Bearer ")) return deny(401);
    try {
      const claims = await opts.verifier.verifySession(req.headers.authorization.slice(7)).catch(() => undefined);
      if (!claims) return deny(401);
      if (claims.device_id && (await opts.revocations.isRevoked(claims.device_id, claims.iat))) return deny(403);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        if ((size += chunk.length) > 12000) return deny(413);
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const { command, space } = body;
      if (!command || Object.keys(body).some((k) => k !== "space" && k !== "command")) return deny(400);
      if (command.op === "coding" && opts.hub && opts.runtime) {
        const data = await codingCommand(opts.hub.storage, opts.runtime, opts.spaceAccess, claims, command, space);
        return res.writeHead(200).end(JSON.stringify(data));
      }
      if (!enabled || command.op === "coding.local") return deny(404);
      if (space !== undefined) {
        if (typeof space !== "string" || !/^[-\w]{1,64}$/.test(space)) return deny(400);
        if (!["revoke", "delete", "cancel"].includes(command.op)) {
          const member = await opts.spaceAccess?.getMember(claims.tenant, space, claims.sub);
          if (
            !member ||
            !(["editor", "owner"].includes(member.role) || (command.op === "fragment" && member.role === "viewer"))
          )
            return deny(403);
        }
      }
      const result = await fetch(url, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(25000),
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify({ command, space, owner: claims.sub, tenant: claims.tenant, sid: claims.sid }),
      });
      res.writeHead(result.status).end(await result.text());
    } catch (error) {
      if (!res.headersSent) deny(error instanceof CodingError ? error.code : error instanceof SyntaxError ? 400 : 503);
      else res.end();
    }
  };
}
