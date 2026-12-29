import { z } from "zod";
import { deletions, fromAccount, tdHeader, type Event } from "./telegram.js";
import type { Inbox, Selection } from "./store.js";

type ReadRequest =
  | { _: "getMe" }
  | { _: "getMessage"; chat_id: number; message_id: number }
  | { _: "getChatHistory"; chat_id: number; from_message_id: number; offset: 0; limit: 100; only_local: false };

export interface AccountClient {
  read(request: ReadRequest): Promise<unknown>;
  updates: AsyncIterable<unknown>;
}

const page = z.object({ messages: z.array(z.unknown()) });
const update = z.object({ _: z.string() }).passthrough();
const identity = z.object({ id: z.number().int().positive() });
const edit = z.object({ chat_id: z.number().int(), message_id: z.number().int() });
const auth = z.object({ authorization_state: z.object({ _: z.string() }) });

export async function history(client: AccountClient, store: Inbox, selected: Selection, signal: AbortSignal) {
  let cursor = 0;
  while (!signal.aborted) {
    const { messages } = page.parse(
      await client.read({
        _: "getChatHistory",
        chat_id: Number(selected.chat),
        from_message_id: cursor,
        offset: 0,
        limit: 100,
        only_local: false,
      }),
    );
    const events: Event[] = [];
    let oldest = cursor;
    let boundary = false;
    for (const raw of messages) {
      const head = tdHeader.safeParse(raw);
      if (!head.success || String(head.data.chat_id) !== selected.chat) continue;
      if (cursor && head.data.id >= cursor) continue;
      oldest = head.data.id;
      if (head.data.date < selected.since) {
        boundary = true;
        break;
      }
      const event = fromAccount(raw);
      if (event) events.push(event);
    }
    if (signal.aborted) return;
    if (events.length) await store.commit(events);
    if (boundary || cursor === oldest) return;
    cursor = oldest;
    if (!(await store.selections()).some((s) => s.chat === selected.chat)) return;
  }
}

async function handle(client: AccountClient, store: Inbox, raw: unknown) {
  const u = update.parse(raw);
  if (u._ === "updateAuthorizationState") {
    const state = auth.parse(u).authorization_state._;
    if (state === "authorizationStateLoggingOut" || state === "authorizationStateWaitPhoneNumber") {
      await store.commit((await store.selections()).map(({ chat }) => ({ kind: "lost", chat })));
      throw new Error("login_required");
    }
    return;
  }
  if (u._ === "updateDeleteMessages") {
    const events = deletions(raw);
    if (events.length) await store.commit(events);
    return;
  }
  let event: Event | undefined;
  if (u._ === "updateNewMessage") event = fromAccount(u.message);
  if (u._ === "updateMessageEdited" || u._ === "updateMessageContent") {
    const { chat_id, message_id } = edit.parse(u);
    if (!(await store.selections()).some((s) => s.chat === String(chat_id))) return;
    event = fromAccount(await client.read({ _: "getMessage", chat_id, message_id }));
  }
  if (event && (await store.selections()).some((s) => s.chat === event.chat)) await store.commit([event]);
}

// The updates iterator is attached when creating the client, before the first
// request. History and live traffic may overlap. Store arbitrates revisions.
export async function account(client: AccountClient, store: Inbox, expected: number, signal: AbortSignal) {
  const stop = new AbortController();
  const active = AbortSignal.any([signal, stop.signal]);
  const stream = client.updates[Symbol.asyncIterator]();
  let ready = false;
  while (!active.aborted) {
    const next = await stream.next();
    if (next.done) break;
    const u = update.parse(next.value);
    if (u._ !== "updateAuthorizationState") continue;
    const state = auth.parse(u).authorization_state._;
    if (state === "authorizationStateReady") {
      ready = true;
      break;
    }
    if (state === "authorizationStateWaitTdlibParameters" || state === "authorizationStateWaitEncryptionKey") continue;
    if (state === "authorizationStateWaitPhoneNumber" || state === "authorizationStateLoggingOut") {
      await handle(client, store, u);
    }
    throw new Error("login_required");
  }
  if (!ready || active.aborted) return;
  if (identity.parse(await client.read({ _: "getMe" })).id !== expected) throw new Error("wrong_telegram_identity");
  const live = async () => {
    while (!active.aborted) {
      const next = await stream.next();
      if (next.done || active.aborted) return;
      await handle(client, store, next.value);
    }
  };
  const backfill = async () => {
    for (const selected of await store.selections()) {
      if (active.aborted) return;
      await history(client, store, selected, active);
    }
  };
  try {
    const listening = live();
    await Promise.race([listening, backfill()]);
    await listening;
  } finally {
    stop.abort();
    await stream.return?.();
  }
}
