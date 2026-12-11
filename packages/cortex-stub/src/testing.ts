import { fileURLToPath } from "node:url";
import { loadStubConfig, type StubConfig } from "./config.js";
import { MemoryEventPublisher } from "./events.js";
import { createSigningKey } from "./keys.js";
import { buildStubServer, type StubState } from "./server.js";

export interface RunningStub {
  readonly baseUrl: string;
  readonly technicalToken: string;
  /** `CortexClient` parameters for this stub: address and service account token. */
  readonly clientOptions: { readonly baseUrl: string; readonly technicalToken: string };
  readonly config: StubConfig;
  readonly state: StubState;
  readonly events: MemoryEventPublisher;
  close(): Promise<void>;
}

/** Starts the stub on a free port with data from `fixtures/stub.json` — for tests. */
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
