/**
 * Connect-and-serve: the wiring behind the `serve` command, exported whole so
 * the stdio test fixture drives the exact production path. The client factory
 * is the only injectable, and has no environment-variable override.
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  ConfirmationService,
  SystemRegistry,
  ToolExecutor,
  connectAvailableSystems,
  createDefaultCatalog,
  defaultClientFactory,
  type ClientFactory,
} from '@truenas/mcp-base';
import { createAuditSink } from '@/audit';
import { configRoleMapper, fileCredentialProvider, listingRole, type ServerConfig } from '@/config';
import { shellConsoleFactory } from '@/console';
import { downloadReaderFactory } from '@/content';
import { migrateKeyIds } from '@/key-identity';
import { newNasTool } from '@/new-nas';
import { installPins, type CertificateChangedError } from '@/pinning';
import { installSocksProxy, proxyNotes } from '@/proxy';
import { createServer } from '@/server';
import { fileTransfererFactory } from '@/transfers';
import { createShutdown } from '@/shutdown';
import { enableTracing, prepareTraceFile } from '@/trace';
import { VERSION } from '@/version';

export interface RunServerOptions {
  /** Where the config was loaded from; reported in the startup banner. */
  configPath: string;
  /** JSONL file receiving every MCP frame; must be usable or startup fails. */
  tracePath?: string;
  /** Injectable for tests; defaults to the core's API-key factory. */
  clientFactory?: ClientFactory;
}

/**
 * Connects the configured systems and starts serving. Resolves once startup is
 * done and the banner printed; rejects on a startup failure after closing any
 * connected clients. A system that cannot connect is not a startup failure.
 */
export async function runServer(config: ServerConfig, options: RunServerOptions): Promise<void> {
  if (options.tracePath !== undefined) {
    // An unusable path must fail here, before anything is serving.
    prepareTraceFile(options.tracePath);
  }
  // Before anything connects, so setup's next run finds each key by its id.
  migrateKeyIds(config, options.configPath);

  // Also never restored. A refusal at startup is the system's reason for
  // being unavailable; one after it, when a socket reconnects, is reported
  // here, once for each certificate, since the client keeps retrying.
  let started = false;
  const reported = new Set<string>();
  const onRefused = (refusal: CertificateChangedError): void => {
    if (started && !reported.has(refusal.message)) {
      reported.add(refusal.message);
      console.error(`Warning: ${refusal.message}`);
    }
  };
  // Never restored either; the pins go through the proxy it installs.
  const socks = await installSocksProxy();
  const pins = await installPins(config.systems, onRefused);
  for (const note of proxyNotes(config.systems, socks?.proxy)) {
    console.error(note);
  }
  const registry = new SystemRegistry();
  const unavailable = await connectAvailableSystems(
    registry,
    fileCredentialProvider(config),
    pins.wrap(options.clientFactory ?? defaultClientFactory),
    downloadReaderFactory(),
    shellConsoleFactory(),
    fileTransfererFactory(),
  );
  started = true;
  for (const system of unavailable) {
    console.error(`Warning: "${system.name}" is not connected: ${system.reason}`);
  }
  try {
    await serve(registry, config, options, onRefused);
  } catch (error) {
    try {
      registry.closeAll();
    } catch {
      // The startup error is the one worth reporting.
    }
    throw error;
  }
}

async function serve(
  registry: SystemRegistry,
  config: ServerConfig,
  options: RunServerOptions,
  onRefused: (refusal: CertificateChangedError) => void,
): Promise<void> {
  const catalog = createDefaultCatalog();
  const confirmations = new ConfirmationService();
  const audit = createAuditSink(config);
  const executor = new ToolExecutor({
    catalog,
    registry,
    confirmations,
    audit,
    roleMapper: configRoleMapper(config),
    // Explicitly stderr: stdout is the MCP channel.
    onAuditError: (error, event) => {
      console.error(`Audit sink failed for ${event.tool}/${event.phase}:`, error);
    },
  });
  const server = createServer({
    catalog,
    executor,
    confirmations,
    ...(config.requireElicitation !== undefined
      ? { requireElicitation: config.requireElicitation }
      : {}),
    listRole: listingRole(config),
    ...(config.tools !== undefined ? { toolAllowlist: config.tools } : {}),
    newNas: newNasTool({
      registry,
      config,
      configPath: options.configPath,
      ...(options.clientFactory !== undefined ? { clientFactory: options.clientFactory } : {}),
      contentReaderFactory: downloadReaderFactory(),
      consoleFactory: shellConsoleFactory(),
      fileTransfererFactory: fileTransfererFactory(),
      onRefused,
      audit,
    }),
    hasSystems: () => registry.names().length > 0,
  });

  const shutdown = createShutdown({
    flush: () => audit.flush(),
    close: () => registry.closeAll(),
    exit: (code) => process.exit(code),
  });
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // The host closing stdio (e.g. Claude Desktop quitting) closes the transport.
  server.onclose = shutdown;
  // The SDK's transport ignores the end of stdin, and the open connections to
  // the systems would keep the process alive past it; a container then
  // outlives a host that ends stdin and kills its `docker` client.
  process.stdin.once('end', shutdown);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  if (options.tracePath !== undefined) {
    // After connect, which assigns transport.onmessage, and with NO await
    // between, or a frame could bypass the trace.
    enableTracing(transport, options.tracePath);
    console.error(`Tracing MCP frames to ${options.tracePath}`);
  }
  const down = new Set(registry.unavailable().map((system) => system.name));
  const serving = registry.names().filter((name) => !down.has(name));
  console.error(
    `truenas-mcp ${VERSION}: serving ${serving.join(', ') || 'no systems'} ` +
      (down.size > 0 ? `(not connected: ${[...down].join(', ')}) ` : '') +
      `over stdio (config: ${options.configPath})`,
  );
}
