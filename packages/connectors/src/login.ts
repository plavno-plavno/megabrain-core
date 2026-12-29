import { z } from "zod";

export type Identity = { tenant: string; owner: string; sid: string; space?: string };
export function sameActor(a: Identity, b: Identity) {
  return a.tenant === b.tenant && a.owner === b.owner && a.sid === b.sid && a.space === b.space;
}
type LoginRequest =
  | { _: "requestQrCodeAuthentication"; other_user_ids: number[] }
  | { _: "checkAuthenticationPassword"; password: string }
  | { _: "getMe" | "logOut" }
  | { _: "getChats"; chat_list: { _: "chatListMain" | "chatListArchive" }; limit: number }
  | { _: "getChat"; chat_id: number };
export interface LoginClient {
  invoke(request: LoginRequest): Promise<unknown>;
  close(): Promise<void>;
  isClosed(): boolean;
}
const state = z.object({
  _: z.literal("updateAuthorizationState"),
  authorization_state: z.object({ _: z.string(), link: z.string().optional() }),
});
const chat = z.object({
  id: z.number().int(),
  title: z.string(),
  type: z.object({ _: z.enum(["chatTypePrivate", "chatTypeBasicGroup", "chatTypeSupergroup"]) }),
});
type LoginStatus = { stage: "starting" | "password" | "ready" | "failed" | "closed" } | { stage: "qr"; link: string };

export class Login {
  status: LoginStatus = { stage: "starting" };
  readonly chats = new Map<number, string>();
  user?: number;
  private chain = Promise.resolve();
  private attempts = 0;
  constructor(
    readonly actor: Identity,
    readonly client: LoginClient,
    readonly expires: number,
  ) {}
  update(raw: unknown) {
    const parsed = state.safeParse(raw);
    if (!parsed.success) return this.chain;
    const next = parsed.data.authorization_state;
    this.chain = this.chain
      .then(async () => {
        if (this.status.stage === "closed" || this.status.stage === "failed") return;
        switch (next._) {
          case "authorizationStateWaitTdlibParameters":
          case "authorizationStateWaitEncryptionKey":
            return;
          case "authorizationStateWaitPhoneNumber":
            if (this.status.stage !== "starting") throw new Error("session_revoked");
            await this.client.invoke({ _: "requestQrCodeAuthentication", other_user_ids: [] });
            return;
          case "authorizationStateWaitOtherDeviceConfirmation":
            this.status = {
              stage: "qr",
              link: z
                .string()
                .regex(/^tg:\/\/login\?token=[\w=-]+$/)
                .parse(next.link),
            };
            return;
          case "authorizationStateWaitPassword":
            this.status = { stage: "password" };
            return;
          case "authorizationStateReady": {
            const me = z.object({ id: z.number().int().positive() }).parse(await this.client.invoke({ _: "getMe" }));
            if (!this.closed()) {
              this.user = me.id;
              this.status = { stage: "ready" };
            }
            return;
          }
          default:
            this.fail();
        }
      })
      .catch(() => this.fail());
    return this.chain;
  }
  fail() {
    if (!this.closed()) this.status = { stage: "failed" };
  }
  private closed() {
    return this.status.stage === "closed" || this.status.stage === "failed";
  }
  async password(value: string) {
    if (this.status.stage !== "password" || ++this.attempts > 5) throw new Error("invalid_stage");
    try {
      await this.client.invoke({ _: "checkAuthenticationPassword", password: value });
    } catch {
      if (this.attempts >= 5) this.fail();
      throw new Error("password_rejected");
    }
  }
  async catalog(archive: boolean, limit: number) {
    if (this.status.stage !== "ready") throw new Error("not_ready");
    const ids = z.object({ chat_ids: z.array(z.number().int()) }).parse(
      await this.client.invoke({
        _: "getChats",
        chat_list: { _: archive ? "chatListArchive" : "chatListMain" },
        limit,
      }),
    ).chat_ids;
    const result = [];
    for (const id of ids) {
      const row = chat.safeParse(await this.client.invoke({ _: "getChat", chat_id: id }));
      if (!row.success || row.data.id !== id) continue;
      this.chats.set(id, row.data.title);
      result.push({ id, title: row.data.title, type: row.data.type._ });
    }
    return result;
  }
  async close(keep: boolean) {
    if (this.status.stage === "closed") return;
    this.status = { stage: "closed" };
    this.chats.clear();
    try {
      if (!keep && !this.client.isClosed() && this.user) await this.client.invoke({ _: "logOut" });
    } finally {
      if (!this.client.isClosed()) await this.client.close();
    }
  }
}
