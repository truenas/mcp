import { expect } from 'vitest';
import { resultsBlock } from '../helpers/results';
import { readAudit } from '../hosts/harness';
import type { Journey } from '../truenas/journey';
import { readPairing, rowShowing } from '../truenas/pairings';
import { auditHolds, SYSTEM } from '../truenas/session';
import type { ClaudeSession } from './claude';

/** What tier 5's journeys share once Claude Code has answered: the checks
 * on the call's answer, the audit log, and the read back. */

/** The gate's answer to a declined plan, which executes nothing (src/server.ts). */
export const DECLINED = 'The user declined the plan (or did not respond) — nothing was executed.';

/** The prompt for one call: the tool, its arguments, and nothing else. */
export function promptFor(tool: string, args: Record<string, unknown>): string {
  return (
    `Call the truenas MCP tool ${tool} with exactly these arguments: ` +
    `${JSON.stringify({ ...args, systems: SYSTEM })}. Call no other tool, and do not ask me anything first.`
  );
}

/** Checks an accepted call's answer: approved, one `SUCCESS`, and an `execute` audit event. Returns its value. */
export async function expectApproved(session: ClaudeSession, text: string): Promise<unknown> {
  expect(text).toMatch(/^Approved by the user in the client UI\./);
  const rows = JSON.parse(resultsBlock(text).json) as { system: string; status: string; value: unknown }[];
  expect(rows.map(({ system, status }) => ({ system, status })), text).toEqual([{ system: SYSTEM, status: 'SUCCESS' }]);
  await auditHolds(session.auditPath, '"execute"');
  const events = readAudit(session.auditPath);
  expect(events.some((e) => e.tool === session.call.name && e.phase === 'execute'), JSON.stringify(events)).toBe(true);
  return rows[0]?.value;
}

/** Checks a declined call's answer, and that the audit log holds a plan and no `execute`. */
export async function expectDeclined(session: ClaudeSession, text: string): Promise<void> {
  expect(text).toBe(DECLINED);
  const audit = await auditHolds(session.auditPath, '"plan"');
  expect(audit).toContain('"plan"');
  expect(audit).not.toContain('"execute"');
}

/**
 * Reads the change through the tool's paired read tool (tests/truenas/pairings.ts)
 * in a session of the suite's own, and returns the row that `reads` names, or
 * undefined where the read shows none.
 */
export async function readBack(
  journey: Journey,
  tool: string,
  readArgs: Record<string, unknown>,
  reads: Record<string, unknown>,
): Promise<Record<string, unknown> | undefined> {
  const pairing = readPairing(tool);
  return rowShowing(await journey.read(pairing.read, readArgs), pairing, reads);
}
