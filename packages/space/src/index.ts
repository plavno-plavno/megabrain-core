/** Space service: user space, catalog, uploads, artifacts, grants (`user-space` spec). */
export const PACKAGE_NAME = "@megabrain/space";
export { buildSpaceServer, purgeExpiredInbox, type Caller, type SpaceServerOptions } from "./server.js";
export { migrate, ObjectStore, SpaceDb, toSpaceId, type ObjectStoreOptions } from "./store.js";
export { PostgresThreadStateStore } from "./thread-state.js";
