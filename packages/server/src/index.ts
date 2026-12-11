/**
 * @truenas/mcp — standalone (community) TrueNAS MCP server.
 *
 * The stdio adapter over @truenas/mcp-base. The CLI (`truenas-mcp`) is
 * the product; this module exposes the pieces for tests and embedding.
 */

export { createServer } from '@/server';
export type { ServerDeps } from '@/server';
export { runServer } from '@/run';
export type { RunServerOptions } from '@/run';
export { renderPlan } from '@/gate';
export { TASKS_EXTENSION } from '@/tasks';
export {
  defaultConfigPath,
  fileCredentialProvider,
  loadConfig,
  parseConfig,
  resolveConfigPath,
} from '@/config';
export type { ServerConfig } from '@/config';
export { createAuditSink, jsonlAuditSink } from '@/audit';
export type { FlushableAuditSink } from '@/audit';
export { enableTracing, prepareTraceFile } from '@/trace';
export { runInit } from '@/init';
export type { InitOptions } from '@/init';
export { VERSION } from '@/version';
