/** Client↔platform WebSocket gateway (spec `client-gateway`). */
export const PACKAGE_NAME = "@megabrain/gateway";
export { ClientConnection, CLOSE_AUTH_EXPIRED, CLOSE_REVOKED, type ClientSocket, type ConnectionDeps } from "./connection.js";
export {
  classifyWsMessageLane,
  PARALLEL_READ_MESSAGE_TYPES,
  startGateway,
  WsMessageDispatcher,
  type Gateway,
  type GatewayOptions,
} from "./server.js";
export { ApprovalRejectedError, ConversationError, type RuntimePort } from "./runtime-port.js";
export { TemporalRuntime } from "./temporal-runtime.js";
export { followDeviceRevocations, followSpaceRevocations, type RevocationSubscriber } from "./revocation-feed.js";
export { FakeRuntime, openClient, startTestGateway, type TestClient, type TestGateway } from "./testing.js";
export { FilesError, SpaceFiles, safeFileName, type FilesPort, type PinArtifactResult } from "./space-files.js";
export { CortexSpaceAccess, type SpaceAccessPort } from "./space-access.js";
