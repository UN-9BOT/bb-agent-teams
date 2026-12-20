export { createCommandService, type CommandServiceDependencies } from './service.js';
export { registerInterfaces, parseCliCommand } from './registration.js';
export { panelRpcContract, panelRpcResponseSchema, PANEL_REALTIME_CHANNEL, PANEL_RPC_COMMAND_MAX_BYTES } from './rpc.js';
export { createPanelClient, createCliGrantClient, PluginError } from './client.js';
export type { PanelRpcResponse, PanelRpcTransport, PanelClientDependencies, PanelConnectionSource, CliGrantResult, CliGrantRpcTransport } from './client.js';
export type { PluginErrorShape } from '../contracts/ports.js';
export { parseCommand, safeJson, InterfaceError, COMMAND_NAMES, MAX_COMMAND_BYTES, jsonValueSchema } from './validation.js';
export { issueCliCapability, resolveCliCapability, revokeCliCapability, DEFAULT_CLI_GRANT_TTL_MS, MAX_CLI_GRANT_TTL_MS, MAX_CLI_GRANT_SCOPE_BYTES } from './capability.js';
export type { CapabilityScope, CliCapability, CapabilityKv, IssuedCapability } from './capability.js';
