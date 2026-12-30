const REDACTED = '[redacted]';

/**
 * The arguments of a call refused before they were validated, for the audit
 * trail: every name, no value. What such a value holds is not known, and it may
 * be a secret sent by mistake.
 */
export function redactedArgs(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.keys(args).map((key) => [key, REDACTED]));
}

/**
 * A validation error's message without the argument values it quotes, plain or
 * as JSON. Matches anywhere, inside a word too: a garbled message is the safe
 * direction. Part of a value, or one the message altered, is not recognised.
 */
export function redactedReason(message: string, args: Record<string, unknown>): string {
  const values = new Set(
    leaves(args)
      .flatMap((value) => [value, JSON.stringify(value).slice(1, -1)])
      .filter((value) => value !== ''),
  );
  if (values.size === 0) return message;
  // Longest first, so a value containing another is replaced whole.
  const patterns = [...values].sort((a, b) => b.length - a.length).map(escapeRegExp);
  return message.replace(new RegExp(patterns.join('|'), 'g'), REDACTED);
}

/** Every string and number in a value, as text. Booleans hold no secret. */
function leaves(value: unknown): string[] {
  if (typeof value === 'string' || typeof value === 'number') return [String(value)];
  if (typeof value === 'object' && value !== null) return Object.values(value).flatMap(leaves);
  return [];
}

function escapeRegExp(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
}
