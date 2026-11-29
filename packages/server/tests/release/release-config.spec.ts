import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The pr-title check accepts a title by the shared workflow's pattern, and
// semantic-release reads the squash commit by .releaserc.json's. A title the
// one accepts and the other cannot parse merges green and is left out of the
// release, so both must stay equal to what the shared workflow
// (iXsystems/ux-github-workflows, .github/workflows/pr-title.yml) documents.
const TYPES = 'feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert';
const SHARED_HEADER_PATTERN = `^(?:[^:]+ / )?(${TYPES})(?:\\(([^)]+)\\))?!?: (.+)$`;
const SHARED_BREAKING_HEADER_PATTERN = `^(?:[^:]+ / )?(${TYPES})(?:\\(([^)]+)\\))?!: (.+)$`;

interface ParserOpts {
  headerPattern: string;
  headerCorrespondence: string[];
  breakingHeaderPattern: string;
}

type Plugin = string | [string, { parserOpts?: ParserOpts }];

const releaserc = fileURLToPath(new URL('../../../../.releaserc.json', import.meta.url));
const { plugins } = JSON.parse(readFileSync(releaserc, 'utf8')) as { plugins: Plugin[] };

const parsing = plugins.flatMap((plugin): [string, ParserOpts][] =>
  Array.isArray(plugin) && plugin[1].parserOpts ? [[plugin[0], plugin[1].parserOpts]] : [],
);

function parse(opts: ParserOpts, header: string) {
  const match = new RegExp(opts.headerPattern).exec(header);
  if (!match) return null;
  const fields = Object.fromEntries(opts.headerCorrespondence.map((field, i) => [field, match[i + 1]]));
  return { ...fields, breaking: new RegExp(opts.breakingHeaderPattern).test(header) };
}

describe('.releaserc.json', () => {
  it('parses headers in both the commit analyzer and the release notes generator', () => {
    expect(parsing.map(([name]) => name)).toEqual([
      '@semantic-release/commit-analyzer',
      '@semantic-release/release-notes-generator',
    ]);
  });

  it.each(parsing)('%s uses the shared workflow patterns', (_name, opts) => {
    expect(opts.headerPattern).toBe(SHARED_HEADER_PATTERN);
    expect(opts.breakingHeaderPattern).toBe(SHARED_BREAKING_HEADER_PATTERN);
    expect(opts.headerCorrespondence).toEqual(['type', 'scope', 'subject']);
  });
});

describe.each(parsing)('%s reads a title', (_name, opts) => {
  it.each(TYPES.split('|'))('of type %s', (type) => {
    expect(parse(opts, `${type}: say what it does`)).toEqual({
      type,
      scope: undefined,
      subject: 'say what it does',
      breaking: false,
    });
  });

  it.each([
    ['fix(tools): refuse an empty path', { type: 'fix', scope: 'tools', breaking: false }],
    ['feat!: drop Node 20', { type: 'feat', scope: undefined, breaking: true }],
    ['feat(server)!: rename the command', { type: 'feat', scope: 'server', breaking: true }],
    ['TNC-1234 / fix(hosts): wait for the trust file', { type: 'fix', scope: 'hosts', breaking: false }],
    ['TNC-1234 / v2.2 / refactor(catalog)!: split the policy', { type: 'refactor', scope: 'catalog', breaking: true }],
  ])('%s', (header, expected) => {
    expect(parse(opts, header)).toMatchObject(expected);
  });

  it('keeps a colon in the subject out of the prefix', () => {
    expect(parse(opts, 'fix: adjust a / b: c')).toMatchObject({ type: 'fix', subject: 'adjust a / b: c' });
  });

  it.each(['Fix: a capital type', 'feature: an unknown type', 'fix:no space', 'fix(): an empty scope'])(
    'rejects %s',
    (header) => {
      expect(parse(opts, header)).toBeNull();
    },
  );
});
