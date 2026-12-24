import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  ElicitRequestSchema,
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openConnected } from './connected-session';
import { readTarget, skipReason } from './environment';
import { revertSystem } from './journey';
import { revertBefore } from './reset';
import { assertBuilt, childEnv, collect, distCli, SYSTEM, writeConfig } from './session';
import { argumentsFor, checkResult, formatSummary, sweepOrder, type SweepOutcome } from './sweep';
import { FILTER_CASES, filterArguments, filterCaseName } from './sweep-filters';
import { checkValue } from './sweep-values';

/**
 * Tier 4: every tool `tools/list` marks read-only, called once against the
 * real system over the built binary's stdio. Each tool is its own case, so a
 * failing one hides none of the rest, and the run ends by printing every tool
 * as passed, failed or skipped with the reason (sweep.ts decides which, and
 * sweep-values.ts what a tool's value must hold). Then each optional filter
 * in sweep-filters.ts is sent and checked for its effect.
 *
 * The cases are made from the server's own `tools/list`, so a first session
 * lists the tools while the file is collected and closes at once; the cases
 * call through a second, opened in beforeAll and closed in afterAll, so no
 * hook has to run for the first to be cleaned up. On an appliance the second
 * opens after a revert (`revertBefore` in reset.ts).
 */

// The executor gives a system up after two minutes; the call waits past that
// so the server's own answer, not the client's timeout, is what fails a case.
const CALL_TIMEOUT_MS = 150_000;

interface Session {
  client: Client;
  /** The tools that sent an elicitation; the client declines every one. */
  elicited: Set<string>;
  current: { tool: string };
  stderr: { text(): string };
  dir: string;
}

async function closeSession(session: Session): Promise<void> {
  try {
    await session.client.close();
  } finally {
    rmSync(session.dir, { recursive: true, force: true });
  }
}

/** A session whose login the rate limit did not refuse (connected-session.ts). */
function openSession(): Promise<Session> {
  return openConnected(startSession, closeSession);
}

async function startSession(): Promise<Session> {
  const read = readTarget();
  if (!('target' in read)) {
    throw new Error('unreachable: the session opens only with a target');
  }
  assertBuilt();
  const dir = mkdtempSync(join(tmpdir(), 'tnmcp-sweep-'));
  const configPath = join(dir, 'config.json');
  writeConfig(configPath, read.target, join(dir, 'audit.jsonl'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [distCli, '--config', configPath],
    env: childEnv(),
    stderr: 'pipe',
  });
  // Advertising elicitation means a tool that plans is asked about, and the
  // ask is recorded, rather than being refused before anything is seen.
  const client = new Client(
    { name: 'tier4-sweep', version: '0.0.0' },
    { capabilities: { elicitation: {} } },
  );
  const session: Session = {
    client,
    elicited: new Set(),
    current: { tool: '' },
    stderr: collect(transport.stderr),
    dir,
  };
  client.setRequestHandler(ElicitRequestSchema, () => {
    session.elicited.add(session.current.tool);
    return { action: 'decline' };
  });
  try {
    await client.connect(transport);
  } catch (error) {
    await closeSession(session);
    throw error;
  }
  return session;
}

async function listTools(): Promise<Tool[]> {
  const session = await openSession();
  try {
    return (await session.client.listTools()).tools;
  } finally {
    await closeSession(session);
  }
}

const swept = skipReason() === null ? sweepOrder(await listTools()) : null;

describe.skipIf(swept === null)('every read-only tool against a real TrueNAS system', () => {
  const passed = new Map<string, unknown>();
  const outcomes: SweepOutcome[] = [];
  let session: Session | undefined;

  beforeAll(async () => {
    if (revertBefore('sweep')) {
      await revertSystem();
    }
    session = await openSession();
  }, 300_000);

  afterAll(async () => {
    console.warn(formatSummary(outcomes));
    if (session !== undefined) {
      // Once, not per case: a system that never connected fails every call
      // the same way, and stderr is where the server says why.
      if (outcomes.some((outcome) => outcome.status === 'FAIL')) {
        console.warn(`server stderr:\n${session.stderr.text()}`);
      }
      await closeSession(session);
    }
  });

  it('finds read-only tools in tools/list', () => {
    expect(swept?.map((tool) => tool.name)).toContain('system_info');
  });

  for (const tool of swept ?? []) {
    it(
      tool.name,
      async (context) => {
        if (session === undefined) {
          throw new Error('unreachable: beforeAll opens the session');
        }
        const planned = argumentsFor(tool, passed);
        if ('skip' in planned) {
          outcomes.push({ tool: tool.name, status: 'SKIP', reason: planned.skip });
          return context.skip(planned.skip);
        }
        const checked = await call(session, tool.name, planned.args);
        if ('failure' in checked) {
          outcomes.push({ tool: tool.name, status: 'FAIL', reason: checked.failure });
          expect.fail(`${tool.name}: ${checked.failure}`);
        }
        const wrong = checkValue(tool.name, checked.value);
        if (wrong !== null) {
          outcomes.push({ tool: tool.name, status: 'FAIL', reason: wrong });
          expect.fail(`${tool.name}: ${wrong}`);
        }
        outcomes.push({ tool: tool.name, status: 'PASS' });
        passed.set(tool.name, checked.value);
      },
      CALL_TIMEOUT_MS + 30_000,
    );
  }

  // After every bare call, so each case can read what those calls listed.
  for (const entry of FILTER_CASES) {
    const name = filterCaseName(entry);
    it(
      name,
      async (context) => {
        if (session === undefined) {
          throw new Error('unreachable: beforeAll opens the session');
        }
        const planned = filterArguments(entry, passed, Date.now());
        if ('skip' in planned) {
          outcomes.push({ tool: name, status: 'SKIP', reason: planned.skip });
          return context.skip(planned.skip);
        }
        const checked = await call(session, entry.tool, planned.args);
        const failure =
          'failure' in checked ? checked.failure : entry.check(checked.value, planned.args, passed);
        if (failure !== null) {
          const reason = `${failure} (sent ${JSON.stringify(planned.args)})`;
          outcomes.push({ tool: name, status: 'FAIL', reason });
          expect.fail(`${name}: ${reason}`);
        }
        outcomes.push({ tool: name, status: 'PASS' });
      },
      CALL_TIMEOUT_MS + 30_000,
    );
  }
});

/** One call for the one system, judged by checkResult. */
async function call(
  session: Session,
  tool: string,
  args: Record<string, unknown>,
): Promise<ReturnType<typeof checkResult>> {
  session.current.tool = tool;
  try {
    const result = (await session.client.callTool(
      { name: tool, arguments: { ...args, systems: SYSTEM } },
      undefined,
      { timeout: CALL_TIMEOUT_MS },
    )) as CallToolResult;
    return checkResult(result, SYSTEM, session.elicited.has(tool));
  } catch (error) {
    return { failure: error instanceof Error ? error.message : String(error) };
  }
}
