import { ChatIndex } from "./chat-index.js";
import { mediaKinds } from "./media.js";
import { randomUUID } from "node:crypto";
import { rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Bao } from "./bao.js";
import { Login, sameActor, type Identity } from "./login.js";
import { TelegramBot } from "./bot.js";
import { openClient, logoutDevice } from "./native.js";
import { Pairing } from "./pairing.js";
import type { Projection } from "./projection.js";
import { supervise, type Session } from "./service.js";

const base = z.object({ id: z.uuid() });
const command = z.discriminatedUnion("op", [
  z.object({ op: z.literal("begin"), mode: z.enum(["account", "bot"]) }).strict(),
  z
    .object({ op: z.literal("fragment"), sourceId: z.string().max(180), versionId: z.string().max(50).optional() })
    .strict(),
  z.object({ op: z.literal("list") }).strict(),
  base.extend({ op: z.enum(["status", "cancel", "pause", "resume", "revoke", "delete"]) }).strict(),
  base.extend({ op: z.literal("password"), password: z.string().min(1).max(512) }).strict(),
  base
    .extend({
      op: z.literal("chats"),
      archive: z.boolean().default(false),
      limit: z.number().int().min(1).max(1000).default(100),
    })
    .strict(),
  base
    .extend({
      op: z.literal("select"),
      media: mediaKinds,
      chats: z.array(z.number().int()).min(1).max(50),
      days: z.number().int().min(0).max(3650),
    })
    .strict(),
  base.extend({ op: z.literal("confirm"), media: mediaKinds, chat: z.number().int().negative() }).strict(),
]);
export const envelope = z
  .object({
    tenant: z.string(),
    owner: z.string().regex(/^user:[1-9]\d*$/),
    sid: z.string().min(1),
    space: z
      .string()
      .regex(/^[\w-]{1,64}$/)
      .optional(),
    command,
  })
  .strict();

export class Control {
  readonly pairing = new Pairing();
  private readonly logins = new Map<string, Login>();
  private readonly running = new Map<string, { stop: AbortController; done: Promise<void> }>();
  private readonly bot?: TelegramBot;
  private readonly unavailable = new Set<string>();
  private readonly finished = new Set<string>();
  private readonly shutdown = new AbortController();
  constructor(
    private readonly projection: Projection,
    private readonly vault: Bao,
    private readonly root: string,
    private readonly botToken?: string,
  ) {
    if (botToken) this.bot = new TelegramBot(botToken);
  }
  private path(id: string) {
    return join(this.root, this.projection.tenant, z.uuid().parse(id));
  }
  private async discard(id: string) {
    const login = this.logins.get(id);
    this.logins.delete(id);
    try {
      if (login) await login.close(false);
      else if (
        await stat(join(this.path(id), "db")).then(
          () => true,
          () => false,
        )
      ) {
        const credentials = await this.vault.application();
        const encryptionKey = await this.vault.read(id);
        const client = await openClient({ ...credentials, directory: this.path(id), encryptionKey });
        await logoutDevice(client);
      }
    } catch {
      // Losing connectivity must not leave a usable key on a revoked device.
      console.error("meridian-connectors: remote logout unconfirmed");
    } finally {
      await this.vault.remove(id);
      await rm(this.path(id), { recursive: true, force: true });
    }
  }
  private async begin(actor: Identity, mode: "bot" | "account") {
    const { owner, space } = actor;
    const response = z
      .object({ policy: z.object({ historyDays: z.number().int() }) })
      .parse(await this.projection.call({ op: "begin", owner, space, mode }));
    if (mode === "bot") {
      if (!this.bot) throw new Error("bot_unavailable");
      const me = await this.bot.profile(this.shutdown.signal);
      if (!me.username || me.id !== this.projection.bot?.telegramUser) throw new Error("bot_unavailable");
      return this.pairing.issue(actor, me.username);
    }
    if (this.logins.size >= 50 || [...this.logins.values()].some((l) => sameActor(l.actor, actor)))
      throw new Error("login_pending");
    const id = randomUUID();
    const credentials = await this.vault.application();
    const encryptionKey = await this.vault.create(id);
    try {
      const client = await openClient({ ...credentials, directory: this.path(id), encryptionKey });
      const expires = Date.now() + 300_000;
      const login = new Login(actor, client, expires);
      this.logins.set(id, login);
      client.on("error", () => login.fail());
      client.on("update", (update: unknown) => {
        void login.update(update);
      });
      return { id, expires, historyDays: response.policy.historyDays };
    } catch (e) {
      await this.discard(id);
      throw e;
    }
  }

  get unavailableCount() {
    return this.unavailable.size;
  }

  async execute(raw: unknown) {
    const { command: c, ...actor } = envelope.parse(raw);
    if (actor.tenant !== this.projection.tenant) throw new Error("not_found");
    const { owner, space } = actor;
    if (c.op === "fragment") {
      await this.projection.call({ op: "view", owner, space });
      return new ChatIndex(this.projection).fragment(
        space ? "shared:" + space : "personal:" + owner,
        c.sourceId,
        c.versionId,
      );
    }
    if (c.op === "begin") return this.begin(actor, c.mode);
    if (c.op === "list") {
      const allowed = z
        .object({ sources: z.array(base) })
        .parse(await this.projection.call({ op: "list", owner, space }));
      const ids = new Set(allowed.sources.map((s) => s.id));
      const { sources, policy } = await this.projection.refresh();
      return {
        policy: {
          ...policy,
          account: policy.account && (!space || policy.allowAccountSharing === true),
          bot: policy.bot && !!this.bot,
        },
        sources: sources
          .filter((s) => ids.has(s.id) && s.owner === owner && s.state !== "deleted")
          .map((s) => ({
            id: s.id,
            chat: s.chat,
            mode: s.mode,
            state: s.state,
            unavailable: s.state === "active" && this.unavailable.has(s.connection),
            days: s.days,
            media: s.media,
            since: s.since,
            until: s.until,
            lastSync: s.lastSync,
          })),
      };
    }
    if (c.op === "pause" || c.op === "resume" || c.op === "revoke" || c.op === "delete") {
      const result = await this.projection.call({ op: c.op, id: c.id, owner, space });
      await this.projection.refresh();
      return result;
    }
    const login = this.logins.get(c.id);
    if (!login) {
      if (c.op === "status") return this.pairing.status(actor, c.id);
      if (c.op === "cancel") {
        this.pairing.cancel(actor, c.id);
        return { stage: "closed" };
      }
      if (c.op !== "confirm" || !this.bot || !this.projection.bot) throw new Error("not_found");
      await this.pairing.confirm(actor, c.id, c.chat, this.bot, this.shutdown.signal);
      const { id, telegramUser } = this.projection.bot;
      return this.projection.call({
        op: "register",
        mode: "bot",
        connection: id,
        telegramUser,
        chats: [c.chat],
        owner,
        space,
        days: 0,
        media: c.media,
      });
    }
    if (!sameActor(login.actor, actor) || login.expires <= Date.now()) throw new Error("not_found");
    if (c.op === "cancel") {
      await this.discard(c.id);
      return { stage: "closed" };
    }
    await this.projection.call({ op: "begin", owner, space, mode: "account" });
    if (c.op === "status") return login.status;
    if (c.op === "password") {
      await login.password(c.password);
      return { stage: "submitted" };
    }
    if (c.op === "chats") return { chats: await login.catalog(c.archive, c.limit) };
    if (
      c.op !== "select" ||
      !login.user ||
      login.status.stage !== "ready" ||
      c.chats.some((chat) => !login.chats.has(chat))
    )
      throw new Error("invalid_selection");
    if (!this.logins.delete(c.id)) throw new Error("not_found");
    await login.close(true);
    try {
      return await this.projection.call({
        op: "register",
        mode: "account",
        connection: c.id,
        telegramUser: login.user,
        chats: c.chats,
        owner,
        space,
        days: c.days,
        media: c.media,
      });
    } catch (error) {
      // Do not erase a key on a lost response if Cortex committed the batch.
      const registered = await this.projection.refresh();
      if (!registered.sources.some((s) => s.connection === c.id)) await this.discard(c.id);
      throw error;
    }
  }

  private start(session: Session) {
    const stop = new AbortController();
    const done = supervise(this.projection.pool, session, this.root, stop.signal, {
      pairing: this.pairing,
      setUnavailable: (value) => {
        if (value) this.unavailable.add(session.id);
        else this.unavailable.delete(session.id);
      },
      refresh: () => this.projection.refresh(),
    });
    this.running.set(session.id, { stop, done });
  }
  private async halt(id: string) {
    const current = this.running.get(id);
    if (current) {
      current.stop.abort();
      await current.done;
      this.running.delete(id);
      this.unavailable.delete(id);
    }
  }
  async tick() {
    this.pairing.expire();
    for (const [id, l] of this.logins) if (l.expires <= Date.now()) await this.discard(id);
    const { sources, policy } = await this.projection.refresh();
    const { tenant, bot } = this.projection;
    const active = new Set(sources.filter((s) => s.state === "active").map((s) => s.connection));
    if (policy.bot && bot && this.botToken) {
      active.add(bot.id);
      if (!this.running.has(bot.id)) this.start({ ...bot, tenant, mode: "bot", token: this.botToken });
    }
    for (const id of this.running.keys()) if (!active.has(id)) await this.halt(id);
    for (const s of sources) {
      const id = s.connection;
      if (s.mode !== "account" || this.running.has(id) || this.finished.has(id)) continue;
      try {
        if (s.state === "active") {
          this.start({
            tenant,
            id,
            mode: "account",
            telegramUser: Number(s.telegramUser),
            ...(await this.vault.application()),
            encryptionKey: await this.vault.read(id),
          });
        } else if (sources.every((row) => row.connection !== id || ["deleted", "revoked"].includes(row.state))) {
          await this.discard(id);
          this.finished.add(id);
        }
      } catch {
        this.unavailable.add(id);
        console.error("meridian-connectors: account setup or cleanup failed");
      }
    }
  }
  async close() {
    this.shutdown.abort();
    await Promise.all([...this.running.keys()].map((id) => this.halt(id)));
    await Promise.all([...this.logins.keys()].map((id) => this.discard(id)));
  }
}
