#!/usr/bin/env node
/**
 * Standalone TrueNAS MCP server — stdio entrypoint.
 * Launched by an MCP host (Claude Desktop, MCP Inspector, ...); stdout is the
 * MCP channel, so every human-facing message goes to stderr.
 */

import { parseArgs } from 'node:util';
import { README_URL, defaultConfigPath, expandTilde, loadConfig, resolveConfigPath } from '@/config';
import { runInit } from '@/init';
import { installSocksProxy, socksNote } from '@/proxy';
import { runServer } from '@/run';
import { VERSION } from '@/version';

const USAGE = `truenas-mcp — TrueNAS MCP server over stdio

Usage:
  truenas-mcp [options]         Run the MCP server (launched by an MCP host)
  truenas-mcp init [options]    Create the config file interactively

Options:
  -c, --config <path>  Config file (default: $TRUENAS_MCP_CONFIG, then ${defaultConfigPath()})
      --add            init: add systems to an existing config file without asking
      --replace        init: start over, replacing an existing config file, without asking
                       (--force is the same)
      --trace <path>   Append every MCP JSON-RPC frame (both directions) to a
                       JSONL file (also via $TRUENAS_MCP_TRACE)
  -h, --help           Show this help
  -v, --version        Show the version

The config file format and MCP host wiring are documented in the README:
${README_URL}

Early access: do not connect to production systems, only test or lab systems whose data you can afford to lose.`;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string', short: 'c' },
      add: { type: 'boolean' },
      replace: { type: 'boolean' },
      force: { type: 'boolean' },
      trace: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  if (values.version) {
    console.log(VERSION);
    return;
  }
  const command = positionals[0] ?? 'serve';
  if (positionals.length > 1 || (command !== 'serve' && command !== 'init')) {
    throw new Error(`Unknown command "${positionals.join(' ')}"\n\n${USAGE}`);
  }

  const configPath = resolveConfigPath(values.config);
  if (command === 'init') {
    const replace = values.replace === true || values.force === true;
    if (values.add === true && replace) {
      throw new Error('init takes --add or --replace, not both');
    }
    // init's connections go through the SOCKS proxy the server would take.
    const socks = await installSocksProxy();
    if (socks !== undefined) {
      console.error(socksNote(socks.proxy));
    }
    const ok = await runInit({ path: configPath, force: replace, add: values.add === true });
    // Exit explicitly: an abandoned connect's retrying sockets would keep the
    // event loop alive. Flush stdout first, since process.exit can drop pipe writes.
    await new Promise((resolve) => process.stdout.write('', () => resolve(undefined)));
    process.exit(ok ? 0 : 1);
  }

  const config = loadConfig(configPath);
  const traceOption = values.trace ?? process.env['TRUENAS_MCP_TRACE'];
  const tracePath = traceOption === undefined ? undefined : expandTilde(traceOption);
  await runServer(config, {
    configPath,
    ...(tracePath !== undefined ? { tracePath } : {}),
  });
}

main().catch((error: unknown) => {
  // Printed verbatim, assuming no error embeds a credential (keys live only in
  // the config file). A native error type or an empty message is treated as a
  // bug and gets its stack, except parseArgs' ERR_PARSE_ARGS TypeErrors, which
  // are misuse. TRUENAS_MCP_DEBUG forces the stack for everything.
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    const parseArgsError = typeof code === 'string' && code.startsWith('ERR_PARSE_ARGS');
    const bugLike =
      !parseArgsError &&
      (error.message.length === 0 ||
        error instanceof TypeError ||
        error instanceof RangeError ||
        error instanceof ReferenceError ||
        error instanceof SyntaxError);
    const showStack = bugLike || process.env['TRUENAS_MCP_DEBUG'] !== undefined;
    console.error(showStack ? (error.stack ?? error.message) : error.message);
  } else {
    console.error(String(error));
  }
  process.exit(1);
});
