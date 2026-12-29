import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { Bao } from "./bao.js";
import { Control } from "./control.js";
import { openClient } from "./native.js";
import { Projection } from "./projection.js";
import type { Pool } from "pg";

vi.mock("./native.js", () => ({ openClient: vi.fn() }));
it("accepts only catalog entries, binds the QR to one session and stores only the session key in OpenBao", async () => {
  const actor = { tenant: "test", sid: "s1", owner: "user:7" };
  const root = await mkdtemp(join(tmpdir(), "mc-login-"));
  const calls: unknown[] = [];
  const registry = async (cmd: object) => {
    calls.push(cmd);
    return { policy: { historyDays: 30 }, sources: [] };
  };
  const projection = new Projection({} as Pool, "test", registry);
  const vault = new Bao("https://bao.test", "vault-token", "test");
  const secrets = new Map<string, string>();
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
    if (url.endsWith("/application")) return Response.json({ data: { data: { apiId: 3, apiHash: "demo" } } });
    const id = url.split("/").at(-1)!;
    if (options.method === "POST") secrets.set(id, JSON.parse(String(options.body)).data.key);
    if (options.method === "DELETE") secrets.delete(id);
    return Response.json({ data: { data: { key: secrets.get(id) } } });
  });
  let emit: (event: object) => void = () => {};
  const close = vi.fn(async () => {});
  vi.mocked(openClient).mockResolvedValue({
    on: (kind: string, fn: typeof emit) => {
      if (kind === "update") emit = fn;
    },
    close,
    isClosed: () => false,
    invoke: async (req: { _: string }) => {
      if (req._ === "getMe") return { id: 55 };
      if (req._ === "getChats") return { chat_ids: [-1, -2] };
      if (req._ === "getChat")
        return { id: (req as { chat_id?: number }).chat_id, title: "chat", type: { _: "chatTypeSupergroup" } };
    },
  } as never);
  const service = new Control(projection, vault, root);
  const send = (command: object) => service.execute({ ...actor, command });
  const state = async (_: string, link?: string) => {
    emit({ _: "updateAuthorizationState", authorization_state: { _, link } });
    await new Promise((r) => setImmediate(r));
  };
  try {
    const begin = { op: "begin", mode: "account" };
    const { id } = (await send(begin)) as { id: string };
    expect(await vault.read(id)).toHaveLength(44);
    await state("authorizationStateWaitPhoneNumber");
    await state("authorizationStateWaitOtherDeviceConfirmation", "tg://login?token=synthetic");
    expect(await send({ op: "status", id })).toMatchObject({ stage: "qr" });
    await expect(service.execute({ ...actor, sid: "s2", command: { op: "status", id } })).rejects.toThrow("not_found");
    await state("authorizationStateWaitPassword");
    await send({ op: "password", id, password: "never-forward-this" });
    await state("authorizationStateReady");
    await send({ op: "chats", id });
    await expect(send({ op: "select", id, chats: [-3], days: 90 })).rejects.toThrow("invalid_selection");
    await send({ op: "select", id, chats: [-2, -1], days: 90 });
    expect(calls.at(-1)).toMatchObject({ op: "register", connection: id, telegramUser: 55, chats: [-2, -1], days: 90 });
    expect(JSON.stringify(calls)).not.toMatch(/never-forward-this|tg:\/\/|vault-token/);
    const next = (await send(begin)) as { id: string };
    await send({ op: "cancel", id: next.id });
    expect([...secrets.keys()]).toEqual([id]);
    expect(close).toHaveBeenCalledTimes(2);
  } finally {
    await service.close();
    vi.unstubAllGlobals();
    await rm(root, { recursive: true, force: true });
  }
});

it("refuses cleartext secret transport to a remote host", () => {
  expect(() => new Bao("http://remote.test", randomUUID(), "test")).toThrow("insecure_service_url");
});
