/**
 * The shape of a tool result body, shared by the tier-0/1 and tier-2 specs.
 *
 * `resultsText` in `src/server.ts` renders an optional prefix, the results as
 * a pretty-printed JSON block, and, on a tool's first answer in a session, its
 * result guidance after a blank line. Pulling the block back out:
 *
 * - finds it by its own shape: '[' and ']' each own a whole line, or it is the
 *   single line '[]'. Guidance may open a line with '[', and a nested empty
 *   array puts ']' before the block's close, so "the first [" is wrong.
 * - anchors both alternatives on the right, so a prefix line like
 *   "[] see below" fails JSON.parse loudly instead of parsing to an empty array.
 * - returns `end`, because `search(/^\]/m)` gives -1 for the single-line '[]'
 *   block and an ordering check against -1 compares nothing.
 */
const RESULTS_BLOCK = /^(?:\[\]$|\[[\s\S]*?^\]$)/m;

/** The results block's JSON, and the index just past its closing bracket. */
export function resultsBlock(body: string): { json: string; end: number } {
  const match = RESULTS_BLOCK.exec(body);
  if (match === null) {
    throw new Error(`No results block in tool result body:\n${body}`);
  }
  return { json: match[0], end: match.index + match[0].length };
}
