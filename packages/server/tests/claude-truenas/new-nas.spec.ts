import { readFileSync, statSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { resultsBlock } from '../helpers/results';
import { walk, type Answer } from '../helpers/web-page';
import { readTrace, until, type TraceFrame } from '../hosts/harness';
import { submit } from '../hosts/tui';
import { readTarget, skipReason } from '../truenas/environment';
import { claudeMissing } from './available';
import { acceptUrl, recordUsage, transcriptHolding, useClaude } from './claude';

/**
 * Tier 5, adding a system: Claude Code, driven through its interactive
 * interface, is the MCP host of dist/cli.js with no system configured. The
 * model calls new_nas for the tier-4 system; the suite accepts Claude Code's
 * URL prompt and answers the page the server serves as a person would, pasting
 * the suite's own API key, so nothing is created on the system. The system is
 * then saved, connected, and answers system_info in the same session, and the
 * key reaches neither the trace nor Claude Code's transcript.
 */

/** The name the system is added under. */
const ADDED = 'tier5new';
/**
 * Budgets for the model to make the second call, and for the server to answer
 * new_nas once the page is done. With claude.ts's waits for the first call and
 * the prompt, the test's waits stay under the suite's testTimeout.
 */
const TO_CALL_MS = 180_000;
const TO_ANSWER_MS = 120_000;
/** How often the page is looked at while it reads the certificate or connects. */
const PAGE_POLL_MS = 200;

interface CallResult {
  text: string;
  isError: boolean;
}

/** The `tools/call` of `tool` the server received, and its answer once it has sent one. */
function callOf(frames: TraceFrame[], tool: string): { args: Record<string, unknown>; result?: CallResult } | undefined {
  const call = frames.find((f) => f.dir === 'recv' && f.message.method === 'tools/call' && f.message.params?.['name'] === tool);
  if (call === undefined) {
    return undefined;
  }
  const args = (call.message.params?.['arguments'] ?? {}) as Record<string, unknown>;
  const answer = frames.find((f) => f.dir === 'send' && f.message.id === call.message.id && f.message.result !== undefined);
  if (answer === undefined) {
    return { args };
  }
  const content = (answer.message.result?.['content'] ?? []) as { text?: string }[];
  return {
    args,
    result: { text: content.map((part) => part.text ?? '').join('\n'), isError: answer.message.result?.['isError'] === true },
  };
}

async function answered(tracePath: string, tool: string, budgetMs: number): Promise<CallResult | undefined> {
  await until(() => callOf(readTrace(tracePath), tool)?.result !== undefined, budgetMs);
  return callOf(readTrace(tracePath), tool)?.result;
}

describe.skipIf(claudeMissing() !== null || skipReason() !== null)('tier 5: Claude Code adds a system', () => {
  const claude = useClaude();

  it('new_nas, through the URL prompt and the page, adds the tier-4 system for the rest of the session', async () => {
    const read = readTarget();
    if (!('target' in read)) {
      throw new Error('unreachable: the describe skips without a target');
    }
    const { target } = read;
    const prompt =
      `Call the truenas MCP tool new_nas with exactly these arguments: ${JSON.stringify({ name: ADDED, host: target.host })}. ` +
      'Call no other tool, and do not ask me anything first.';
    const session = await claude.start(['new_nas', 'system_info'], prompt, { systems: [] });
    expect(session.call).toMatchObject({ name: 'new_nas', arguments: { name: ADDED, host: target.host } });
    expect(session.elicitation).toMatchObject({ mode: 'url' });
    const url = String(session.elicitation['url']);
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);

    await acceptUrl(session);
    // The paste path, keeping the key in the config file; a self-signed system's certificate is pinned.
    const answers: Answer[] = [
      [/Make this system read-only\?/, 'no'],
      [/Name/, ADDED],
      [/Host/, target.host],
      ...(target.allowSelfSigned ? [[/Pin this certificate/, 'yes'] as Answer] : []),
      [/Choice/, '1'],
      [/Choice/, '2'],
      [/Username the API key belongs to/, target.username],
      [/API key/, target.apiKey],
    ];
    const page = await walk(url, answers, PAGE_POLL_MS);
    expect(page.done, page.html).toBe(true);

    const added = await answered(session.tracePath, 'new_nas', TO_ANSWER_MS);
    expect(added, `the server never answered new_nas\n${session.tui.screenText()}`).toBeDefined();
    expect(added?.isError, added?.text).toBe(false);
    expect(added?.text.startsWith(`Added "${ADDED}" (${target.host}) with `), added?.text).toBe(true);

    const config = JSON.parse(readFileSync(session.configPath, 'utf8')) as { systems: Record<string, unknown>[] };
    const saved = config.systems.map(({ apiKey, ...rest }) => ({ ...rest, holdsKey: apiKey === target.apiKey }));
    // Exact, so an unexpected field such as a credential fails it; a pasted key records its id but no hostId.
    expect(saved).toEqual([
      {
        name: ADDED,
        host: target.host,
        username: target.username,
        holdsKey: true,
        apiKeyId: expect.any(Number) as unknown,
        ...(target.allowSelfSigned ? { tlsFingerprint: expect.any(String) as unknown } : {}),
      },
    ]);
    expect(statSync(session.configPath).mode & 0o777).toBe(0o600);

    // The URL prompt closes once the server says the page is done; until then a prompt would go to it.
    const prompting = (): boolean => /wants to open a URL|waiting for completion/.test(session.tui.screenText());
    await until(() => !prompting(), 60_000);
    expect(prompting(), session.tui.screenText()).toBe(false);
    await submit(
      session.tui.pty,
      `Call the truenas MCP tool system_info with exactly these arguments: ${JSON.stringify({ systems: ADDED })}. ` +
        'Call no other tool, and do not ask me anything first.',
    );
    const info = await answered(session.tracePath, 'system_info', TO_CALL_MS);
    expect(info, `the server never answered system_info\n${session.tui.screenText()}`).toBeDefined();
    expect(info?.isError, info?.text).toBe(false);
    const rows = JSON.parse(resultsBlock(info?.text ?? '').json) as { system: string; status: string }[];
    expect(rows.map(({ system, status }) => ({ system, status })), info?.text).toEqual([{ system: ADDED, status: 'SUCCESS' }]);

    // The answer's `"system": "tier5new"` row, as the transcript's JSON escapes it; the prompts say "systems".
    const row = (info?.text ?? '').split('\n').map((line) => line.trim()).find((line) => line.startsWith('"system"'));
    expect(row, info?.text).toBeDefined();
    const transcript = await transcriptHolding(session, JSON.stringify(row).slice(1, -1));
    expect(readFileSync(session.tracePath, 'utf8').includes(target.apiKey), 'API key found in the trace').toBe(false);
    expect(transcript.includes(target.apiKey), "API key found in Claude Code's transcript").toBe(false);
    recordUsage(session, 'new_nas and system_info');
  });
});
