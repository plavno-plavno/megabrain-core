import { fileURLToPath } from "node:url";
import { loadStubConfig, type StubConfig } from "./config.js";
import { MemoryEventPublisher } from "./events.js";
import { createSigningKey } from "./keys.js";
import { buildStubServer, type StubState } from "./server.js";

export interface RunningStub {
  readonly baseUrl: string;
  readonly technicalToken: string;
  /** Параметры `CortexClient` для этой заглушки: адрес и токен технической учётки. */
  readonly clientOptions: { readonly baseUrl: string; readonly technicalToken: string };
  readonly config: StubConfig;
  readonly state: StubState;
  readonly events: MemoryEventPublisher;
  close(): Promise<void>;
}

/** Поднимает заглушку на свободном порту с данными из `fixtures/stub.json` — для тестов. */
export async function startStub(overrides?: (config: StubConfig) => void, now?: () => number): Promise<RunningStub> {
  const config = await loadStubConfig(fileURLToPath(new URL("../fixtures/stub.json", import.meta.url)));
  overrides?.(config);
  const events = new MemoryEventPublisher();
  const { app, state } = buildStubServer({ config, key: await createSigningKey(), events, ...(now ? { now } : {}) });
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const technicalToken = config.technicalTokens[0] as string;
  return {
    baseUrl: address,
    technicalToken,
    clientOptions: { baseUrl: address, technicalToken },
    config,
    state,
    events,
    close: () => app.close(),
  };
}
