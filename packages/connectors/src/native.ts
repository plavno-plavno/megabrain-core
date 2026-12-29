import { readFile, realpath, stat } from "node:fs/promises";
import { maxBytes } from "./media.js";
import { sep } from "node:path";
import type { Client } from "tdl";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { account } from "./account.js";
import type { Inbox } from "./store.js";

export interface NativeSession {
  apiId: number;
  apiHash: string;
  encryptionKey: string;
  directory: string;
  telegramUser: number;
}

let configured = false;

// Keep the native library optional for bot-only deployments.
export async function openClient(opts: Omit<NativeSession, "telegramUser">) {
  const tdl = await import("tdl");
  await mkdir(opts.directory, { recursive: true, mode: 0o700 });
  if (!configured) {
    tdl.configure({ verbosityLevel: 0, tdjson: process.env.MB_TDJSON });
    configured = true;
  }
  return tdl.createClient({
    apiId: opts.apiId,
    apiHash: opts.apiHash,
    databaseEncryptionKey: opts.encryptionKey,
    databaseDirectory: join(opts.directory, "db"),
    filesDirectory: join(opts.directory, "files"),
    tdlibParameters: {
      use_message_database: false,
      use_secret_chats: false,
      device_model: "Meridian Connectors",
      system_language_code: "en",
      application_version: "0.1",
      system_version: process.platform,
    },
  });
}

export async function runNative(opts: NativeSession, store: Inbox, signal: AbortSignal) {
  const selected = await store.selections();
  if (!selected.length || signal.aborted) return;
  const client = await openClient(opts);
  store.download = async (attachment) => {
    const file_id = Number(attachment.id);
    const file = await client.invoke({
      _: "downloadFile",
      file_id,
      priority: 1,
      offset: 0,
      limit: 0,
      synchronous: true,
    });
    try {
      const path = await realpath(file.local.path);
      const root = await realpath(join(opts.directory, "files"));
      if (!path.startsWith(root + sep) || !file.local.is_downloading_completed || (await stat(path)).size > maxBytes)
        throw new Error("invalid_file");
      return await readFile(path);
    } finally {
      await client.invoke({ _: "deleteFile", file_id }).catch(() => {});
    }
  };
  const updates = client.iterUpdates();
  const stop = () => {
    void updates.return?.();
  };
  client.on("error", stop);
  signal.addEventListener("abort", stop, { once: true });
  // A changed selection needs a new history pass. Closing the iterator also
  // releases an idle client after the final permission expires.
  const check = setInterval(() => {
    void store.selections().then((current) => {
      if (JSON.stringify(current) !== JSON.stringify(selected)) stop();
    }, stop);
  }, 30_000);
  try {
    await account({ updates, read: (req) => client.invoke(req) }, store, opts.telegramUser, signal);
  } finally {
    clearInterval(check);
    signal.removeEventListener("abort", stop);
    if (!client.isClosed()) await client.close();
  }
}

// The last binding was revoked. Reopen only an existing encrypted session and
// wait for TDLib to say whether there is still a logged-in device to revoke.
export async function logoutDevice(client: Pick<Client, "iterUpdates" | "on" | "invoke" | "isClosed" | "close">) {
  const updates = client.iterUpdates();
  const stop = () => {
    void updates.return?.();
  };
  client.on("error", stop);
  const deadline = setTimeout(stop, 10000);
  try {
    for await (const u of updates) {
      if (u._ !== "updateAuthorizationState") continue;
      const state = u.authorization_state._;
      if (state === "authorizationStateWaitTdlibParameters" || state === "authorizationStateWaitEncryptionKey")
        continue;
      if (state === "authorizationStateReady") {
        const timeout = AbortSignal.timeout(10000);
        await Promise.race([
          client.invoke({ _: "logOut" }),
          new Promise((_, reject) => {
            timeout.addEventListener("abort", () => reject(new Error("logout_timeout")), { once: true });
          }),
        ]);
      }
      return;
    }
    throw new Error("logout_unconfirmed");
  } finally {
    clearTimeout(deadline);
    if (!client.isClosed()) await client.close();
  }
}
