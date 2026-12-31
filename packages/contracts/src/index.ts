/** megabrain-core contracts: client↔gateway protocol, local tools, AgentSpec, events, Space API. */
export const PACKAGE_NAME = "@megabrain/contracts";

export * from "./protocol.js";
export * from "./device-tools.js";
export * from "./approval.js";
export * from "./agent-spec.js";
export type { PrepareRunInput, RunKind, RunSetup, RunTool, TurnToolsInput } from "./agent-run.js";
export * from "./agent-events.js";
export * from "./space.js";
export * from "./tool-classes.js";
export * from "./watch.js";
export * from "./quotas.js";
export * from "./context.js";
export * from "./thread-participation.js";
export * from "./recurring.js";
export * from "./workspace-actions.js";
export * from "./interactions.js";
