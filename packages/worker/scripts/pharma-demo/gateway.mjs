import { randomUUID } from "node:crypto";
import { openClient } from "@megabrain/gateway";
import { ServerMessage } from "@megabrain/contracts";
import { withOperator } from "./local.mjs";
export const withGateway = (fn) =>
  withOperator(async (api) => {
    const rooms = (await api("/spaces")).data.filter((r) => r.slug.startsWith("tervia-"));

    const deviceId = "tervia-check-" + randomUUID();
    const { session } = await api("/me/devices", "POST", { deviceId, name: "Тервия · проверка демо", platform: "linux" });
    let ws;
    try {
      ws = await openClient("ws://127.0.0.1:18443/v1/connect", session.access_token);
      ws.send({ type: "client.hello", protocol: 1, deviceId, capabilities: [], roots: [] });
      async function call(type, body) {
        const requestId = randomUUID();
        ws.send({ type, requestId, ...body });
        const r = await ws
          .waitFor((m) => m.requestId === requestId, 10000)
          .catch(() => {
            throw Error("Timeout " + type);
          });
        if (r.type === "error") throw Error(type + " " + r.code + " " + r.message);
        return ServerMessage.parse(r);
      }
      return await fn({ api, rooms, call });
    } finally {
      await ws?.close();
      await api("/devices/" + deviceId + "/revoke", "POST", { reason: "Проверка демонстрационного стенда завершена" });
    }
  });
