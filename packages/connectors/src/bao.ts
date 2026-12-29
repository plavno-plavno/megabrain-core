import { randomBytes } from "node:crypto";
import { z } from "zod";

export function trustedBase(raw: string) {
  const url = new URL(raw);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)))
  ) {
    throw new Error("insecure_service_url");
  }
  return url.href.replace(/\/$/, "");
}

// KV v2. Paths are derived from deployment settings and server-generated UUIDs.
export class Bao {
  private readonly base: string;
  constructor(
    address: string,
    private readonly token: string,
    private readonly tenant: string,
  ) {
    this.base = trustedBase(address) + "/v1/secret";
    if (!token || !/^[\w-]+$/.test(tenant)) throw new Error("invalid_vault_config");
  }
  private async request(method: "GET" | "POST" | "DELETE", name: string, body?: object) {
    const kind = method === "DELETE" ? "metadata" : "data";
    const res = await fetch(this.base + "/" + kind + "/meridian-connectors/" + this.tenant + "/" + name, {
      method,
      headers: { "x-vault-token": this.token, "content-type": "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      body: body ? JSON.stringify(body) : undefined,
    });
    if (method === "DELETE" && res.status === 404) return;
    if (!res.ok) throw new Error("secret_unavailable");
    if (method === "GET") return z.object({ data: z.object({ data: z.unknown() }) }).parse(await res.json()).data.data;
  }
  async application() {
    return z
      .object({ apiId: z.number().int().positive(), apiHash: z.string().min(1) })
      .parse(await this.request("GET", "application"));
  }
  async bot() {
    return z
      .object({ token: z.string().min(1), telegramUser: z.number().int().positive(), id: z.uuid() })
      .parse(await this.request("GET", "bot"));
  }
  async create(id: string) {
    const key = randomBytes(32).toString("base64");
    await this.request("POST", "sessions/" + z.uuid().parse(id), { options: { cas: 0 }, data: { key } });
    return key;
  }
  async read(id: string) {
    return z.object({ key: z.base64().min(44) }).parse(await this.request("GET", "sessions/" + z.uuid().parse(id))).key;
  }
  async remove(id: string) {
    await this.request("DELETE", "sessions/" + z.uuid().parse(id));
  }
}
