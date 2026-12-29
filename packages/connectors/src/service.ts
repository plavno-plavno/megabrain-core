import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Pool } from "pg";
import { z } from "zod";
import { TelegramBot } from "./bot.js";
import { runNative } from "./native.js";
import type { Pairing } from "./pairing.js";
import { Store } from "./store.js";

const segment = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const base = z.object({ tenant: segment, id: segment, telegramUser: z.number().int().positive() });
export const config = z
  .array(
    z.discriminatedUnion("mode", [
      base.extend({ mode: z.literal("bot"), token: z.string().min(1) }).strict(),
      base
        .extend({
          mode: z.literal("account"),
          apiId: z.number().int().positive(),
          apiHash: z.string().min(1),
          encryptionKey: z.base64().refine((value) => Buffer.from(value, "base64").length >= 32),
        })
        .strict(),
    ]),
  )
  .min(1);
export type Session = z.infer<typeof config>[number];

export interface Managed {
  pairing: Pairing;
  refresh(): Promise<unknown>;
  setUnavailable?(value: boolean): void;
}
export async function runSession(pool: Pool, session: Session, root: string, signal: AbortSignal, managed?: Managed) {
  const { id, tenant, mode, telegramUser } = session;
  const store = new Store(pool, { id, tenant, mode, telegramUser }, managed);
  const lock = await pool.connect();
  const lost = new AbortController();
  const abort = () => lost.abort();
  const active = AbortSignal.any([signal, lost.signal]);
  lock.on("error", abort);
  try {
    const result = await lock.query("SELECT pg_try_advisory_lock($1::bigint) AS acquired", [telegramUser]);
    if (!result.rows[0].acquired) throw new Error("already_running");
    await store.offset();
    if (active.aborted || (!(managed && mode === "bot") && !(await store.selections()).length)) return;
    if (session.mode === "account") {
      await runNative({ ...session, directory: join(root, tenant, id) }, store, active);
    } else {
      const bot = new TelegramBot(session.token, fetch, managed?.pairing);
      await bot.verify(telegramUser, active);
      managed?.setUnavailable?.(false);
      while (!active.aborted && (managed || (await store.selections()).length)) {
        await bot.poll(store, active);
      }
    }
  } finally {
    lock.removeListener("error", abort);
    lock.release(true);
  }
}

export async function supervise(pool: Pool, session: Session, root: string, signal: AbortSignal, managed?: Managed) {
  let delay = 1000;
  while (!signal.aborted) {
    const start = Date.now();
    try {
      await runSession(pool, session, root, signal, managed);
    } catch {
      // HTTP and TDLib errors can include tokens, payloads and local paths.
      if (!signal.aborted) managed?.setUnavailable?.(true);
      if (!signal.aborted) console.error("meridian-connectors: %s session unavailable", session.mode);
    }
    if (signal.aborted) break;
    if (Date.now() - start > 60_000) delay = 1000;
    await sleep(delay, undefined, { signal }).catch(() => undefined);
    delay = Math.min(delay * 2, 60_000);
  }
}
