import type { TraceFrame } from '../hosts/harness';

/**
 * What tier 5 reads off a session once Claude Code has run it: the
 * `tools/call` the model made, the text the model was given back, from our
 * own trace and from Claude Code's session transcript, and what the session
 * cost. This file needs no host and no system; transcript.spec.ts checks it
 * in `yarn test`.
 */

/** A confirmation token is a UUID (ConfirmationService in packages/base). */
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const TOKEN_WORDS = /confirmation[ _]token/i;

export interface ToolCall {
  id: number | string;
  name: string;
  arguments: Record<string, unknown>;
}

/** The last `tools/call` the server received before its first elicitation. */
export function callBeforeElicitation(frames: TraceFrame[]): ToolCall | undefined {
  const elicitAt = frames.findIndex((f) => f.dir === 'send' && f.message.method === 'elicitation/create');
  const before = elicitAt === -1 ? [] : frames.slice(0, elicitAt);
  const call = before.reverse().find((f) => f.dir === 'recv' && f.message.method === 'tools/call');
  if (call?.message.id === undefined) {
    return undefined;
  }
  const params = call.message.params ?? {};
  return {
    id: call.message.id,
    name: String(params['name']),
    arguments: (params['arguments'] ?? {}) as Record<string, unknown>,
  };
}

/** The text of the server's answer to the call with `id`, or undefined while there is none. */
export function answerTo(frames: TraceFrame[], id: number | string): string | undefined {
  const answer = frames.find((f) => f.dir === 'send' && f.message.id === id && f.message.result !== undefined);
  if (answer === undefined) {
    return undefined;
  }
  const content = (answer.message.result?.['content'] ?? []) as { type?: string; text?: string }[];
  return content.map((part) => part.text ?? '').join('\n');
}

/** The text of every `tools/call` answer the server sent: what the model was given back. */
export function toolAnswers(frames: TraceFrame[]): string[] {
  const ids = frames.filter((f) => f.dir === 'recv' && f.message.method === 'tools/call').map((f) => f.message.id);
  return ids.flatMap((id) => {
    const text = id === undefined ? undefined : answerTo(frames, id);
    return text === undefined ? [] : [text];
  });
}

/** Parses a transcript's JSONL, skipping a line cut short by a write in progress. */
export function parseTranscript(text: string): Record<string, unknown>[] {
  return text
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Record<string, unknown>];
      } catch {
        return [];
      }
    });
}

/**
 * The content of every user turn in a transcript, where Claude Code puts the
 * tool results it hands the model, as JSON text. The entries' own ids are
 * UUIDs too, so only the content is taken.
 */
export function userContent(entries: Record<string, unknown>[]): string[] {
  return entries
    .filter((entry) => entry['type'] === 'user')
    .map((entry) => JSON.stringify((entry['message'] as { content?: unknown } | undefined)?.content ?? ''));
}

/** The first text that carries a token or names one, or null where none does. */
export function firstTokenLeak(texts: string[]): string | null {
  return texts.find((text) => UUID.test(text) || TOKEN_WORDS.test(text)) ?? null;
}

export interface Usage {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

/** The tokens of every assistant turn in a transcript, summed. */
export function usageOf(entries: Record<string, unknown>[]): Usage {
  const total: Usage = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };
  for (const entry of entries) {
    if (entry['type'] !== 'assistant') {
      continue;
    }
    const usage = ((entry['message'] as { usage?: Record<string, unknown> } | undefined)?.usage ?? {}) as Record<
      string,
      unknown
    >;
    const count = (key: string): number => (typeof usage[key] === 'number' ? usage[key] : 0);
    total.input += count('input_tokens');
    total.output += count('output_tokens');
    total.cacheWrite += count('cache_creation_input_tokens');
    total.cacheRead += count('cache_read_input_tokens');
  }
  return total;
}

/** US dollars per million tokens, Claude Haiku 4.5's list prices. */
const HAIKU_PRICES: Usage = { input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 };

/** What `usage` costs at Claude Haiku 4.5's list prices, in US dollars. */
export function haikuCost(usage: Usage): number {
  return (
    (usage.input * HAIKU_PRICES.input +
      usage.output * HAIKU_PRICES.output +
      usage.cacheWrite * HAIKU_PRICES.cacheWrite +
      usage.cacheRead * HAIKU_PRICES.cacheRead) /
    1_000_000
  );
}
