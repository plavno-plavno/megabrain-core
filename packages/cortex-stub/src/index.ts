/** Stub for megabrain-cortex for development and testing (design, decision 14). */
export const PACKAGE_NAME = "@megabrain/cortex-stub";
export { StubConfig, loadStubConfig, type StubConfigInput } from "./config.js";
export { grantedTools, narrowToParent } from "./permissions.js";
export { createSigningKey, signToken, type SigningKey } from "./keys.js";
export { KafkaEventPublisher, MemoryEventPublisher, type EventPublisher } from "./events.js";
export { buildStubServer, type StubDeps, type StubState } from "./server.js";
export { startStub, type RunningStub } from "./testing.js";
