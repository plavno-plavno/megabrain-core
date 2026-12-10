/** Space-сервис: пространство пользователя, каталог, загрузки, артефакты, гранты (спека `user-space`). */
export const PACKAGE_NAME = "@megabrain/space";
export { buildSpaceServer, purgeExpiredInbox, type Caller, type SpaceServerOptions } from "./server.js";
export { migrate, ObjectStore, SpaceDb, toSpaceId, type ObjectStoreOptions } from "./store.js";
