import { describe, expect, it } from 'vitest';
import type { TraceFrame } from '../hosts/harness';
import {
  answerTo,
  callBeforeElicitation,
  firstTokenLeak,
  haikuCost,
  parseTranscript,
  toolAnswers,
  usageOf,
  userContent,
} from './transcript';

const TOKEN = '0b6f1f0e-7c1a-4b8e-9d2f-3a4b5c6d7e8f';

const frames: TraceFrame[] = [
  { dir: 'recv', message: { id: 1, method: 'tools/call', params: { name: 'storage_pool_status', arguments: {} } } },
  { dir: 'send', message: { id: 1, result: { content: [{ type: 'text', text: 'pools' }] } } },
  {
    dir: 'recv',
    message: { id: 2, method: 'tools/call', params: { name: 'snapshots_create', arguments: { dataset: 'p/d' } } },
  },
  { dir: 'send', message: { id: 7, method: 'elicitation/create', params: { message: 'plan' } } },
  { dir: 'recv', message: { id: 7, result: { action: 'accept' } } },
  { dir: 'send', message: { id: 2, result: { content: [{ type: 'text', text: 'Approved' }] } } },
];

describe('tier 5 trace and transcript reading', () => {
  it('finds the call the elicitation asks about, and its answer', () => {
    expect(callBeforeElicitation(frames)).toEqual({ id: 2, name: 'snapshots_create', arguments: { dataset: 'p/d' } });
    expect(answerTo(frames, 2)).toBe('Approved');
    expect(answerTo(frames.slice(0, 5), 2)).toBeUndefined();
    expect(toolAnswers(frames)).toEqual(['pools', 'Approved']);
  });

  it('finds no call where the server never asked', () => {
    expect(callBeforeElicitation(frames.slice(0, 3))).toBeUndefined();
  });

  it('catches a token, or its name, in what the model was given back', () => {
    expect(firstTokenLeak(['Approved', 'pools'])).toBeNull();
    expect(firstTokenLeak(['ok', `Confirmation token (single-use, expires): ${TOKEN}`])).toContain(TOKEN);
    expect(firstTokenLeak([TOKEN])).toBe(TOKEN);
    expect(firstTokenLeak(['call again with confirmation_token'])).not.toBeNull();
  });

  it("reads the user turns' content and sums the assistant turns' tokens", () => {
    const entries = parseTranscript(
      [
        JSON.stringify({ type: 'user', uuid: TOKEN, message: { content: [{ type: 'tool_result', content: 'ok' }] } }),
        JSON.stringify({
          type: 'assistant',
          uuid: TOKEN,
          message: { usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 } },
        }),
        JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 2, cache_creation_input_tokens: 40 } } }),
        '{"type":"user","mess',
      ].join('\n'),
    );
    expect(entries).toHaveLength(3);
    // The entries' own ids are UUIDs; only the content is read.
    expect(firstTokenLeak(userContent(entries))).toBeNull();
    const usage = usageOf(entries);
    expect(usage).toEqual({ input: 12, output: 5, cacheWrite: 40, cacheRead: 100 });
    expect(haikuCost(usage)).toBeCloseTo((12 * 1 + 5 * 5 + 40 * 1.25 + 100 * 0.1) / 1_000_000, 12);
  });
});
