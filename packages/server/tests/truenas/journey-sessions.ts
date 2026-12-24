import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema, type ElicitResult } from '@modelcontextprotocol/sdk/types.js';
import { openConnected } from './connected-session';
import type { TrueNasTarget } from './environment';
import { auditHolds, childEnv, collect, distCli, writeConfig } from './session';

/**
 * The dist/cli.js sessions a journey (journey.ts) calls its tools in. Starting
 * the process and connecting to the system takes seconds where a call takes
 * milliseconds, so a spec's journeys share one session per approval path,
 * opened at its first call and closed in afterAll before any revert
 * (`sharedSessions`). A spec that keeps startup and the first connection
 * covered starts one per call instead (`freshSessions`).
 */

/** `token`: `requireElicitation: false`, so a mutating call returns its plan
 * and token. `elicitation`: a client that advertises it, and a config that
 * leaves the setting at its default. */
export type Approval = 'token' | 'elicitation';

/** One call's view of a session. */
export interface JourneySession {
  client: Client;
  /** The audit events written since this call began, polled until they hold `needle` (session.ts). */
  audit(needle: string): Promise<string>;
  /** Everything the server wrote to stderr. */
  stderr(): string;
  /** Answers each elicitation that arrives during this call. */
  onElicit(answer: (message: string) => Promise<ElicitResult>): void;
}

export interface Sessions {
  /** Runs `call` in a session of `approval`'s kind; `name` names a fresh one's files. */
  use<T>(name: string, approval: Approval, call: (session: JourneySession) => Promise<T>): Promise<T>;
  /** Closes every session still open. */
  close(): Promise<void>;
}

interface Opened {
  client: Client;
  auditPath: string;
  stderr: { text(): string };
  elicit: { answer?: (message: string) => Promise<ElicitResult> };
}

/** A session whose login the rate limit did not refuse (connected-session.ts). */
function open(dir: string, target: TrueNasTarget, name: string, approval: Approval): Promise<Opened> {
  return openConnected(
    () => start(dir, target, name, approval),
    (opened) => opened.client.close(),
  );
}

async function start(dir: string, target: TrueNasTarget, name: string, approval: Approval): Promise<Opened> {
  const elicitation = approval === 'elicitation';
  const configPath = join(dir, `${name}.config.json`);
  const auditPath = join(dir, `${name}.audit.jsonl`);
  writeConfig(configPath, target, auditPath, elicitation ? {} : { requireElicitation: false });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [distCli, '--config', configPath],
    env: childEnv(),
    stderr: 'pipe',
  });
  const stderr = collect(transport.stderr);
  const client = new Client(
    { name: 'tier4-suite', version: '0.0.0' },
    elicitation ? { capabilities: { elicitation: {} } } : {},
  );
  const elicit: Opened['elicit'] = {};
  if (elicitation) {
    // One handler for the session's life; an elicitation no call is waiting for is declined.
    client.setRequestHandler(ElicitRequestSchema, async (request) =>
      elicit.answer === undefined ? { action: 'decline' } : elicit.answer(request.params.message),
    );
  }
  try {
    await client.connect(transport);
  } catch (error) {
    await client.close();
    throw error;
  }
  return { client, auditPath, stderr, elicit };
}

/** Runs one call in `opened`, its audit read from where the log ends now. */
async function run<T>(opened: Opened, call: (session: JourneySession) => Promise<T>): Promise<T> {
  const from = existsSync(opened.auditPath) ? statSync(opened.auditPath).size : 0;
  try {
    return await call({
      client: opened.client,
      audit: (needle) => auditHolds(opened.auditPath, needle, from),
      stderr: () => opened.stderr.text(),
      onElicit: (answer) => {
        opened.elicit.answer = answer;
      },
    });
  } finally {
    opened.elicit.answer = undefined;
  }
}

/** A new process for every call, closed after it. */
export function freshSessions(dir: string, target: TrueNasTarget): Sessions {
  return {
    async use(name, approval, call) {
      const opened = await open(dir, target, name, approval);
      try {
        return await run(opened, call);
      } finally {
        await opened.client.close();
      }
    },
    async close() {},
  };
}

/** One process per approval path, opened at its first call; one whose
 * process went away is opened again at the next. */
export function sharedSessions(dir: string, target: TrueNasTarget): Sessions {
  const opening = new Map<Approval, Promise<Opened>>();
  return {
    async use(_name, approval, call) {
      let session = opening.get(approval);
      if (session === undefined) {
        const started = open(dir, target, `shared.${approval}`, approval);
        session = started;
        opening.set(approval, started);
        started.then(
          (opened) => {
            opened.client.onclose = () => {
              if (opening.get(approval) === started) {
                opening.delete(approval);
              }
            };
          },
          () => opening.delete(approval),
        );
      }
      return run(await session, call);
    },
    async close() {
      const all = [...opening.values()];
      opening.clear();
      await Promise.allSettled(all.map(async (session) => (await session).client.close()));
    },
  };
}
