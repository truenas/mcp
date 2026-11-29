// `yarn release [--dry-run]`: semantic-release, with what .releaserc.json
// cannot say. See RELEASING.md.
import { execFileSync, spawnSync } from 'node:child_process';

const run = (command, args) => execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
const args = process.argv.slice(2);

// semantic-release's first release is 1.0.0 unless a tag precedes it. While
// no v* tag exists, a local v0.0.0 on the root commit makes the first release
// a bump from 0.0.0. The real release pushes it beside its own tag. A shallow
// clone's oldest commit is not the root, so it is refused rather than tagged.
if (run('git', ['rev-parse', '--is-shallow-repository']) === 'true') {
  console.error('yarn release needs the full history: fetch with --unshallow, or check out with fetch-depth: 0.');
  process.exit(1);
}
if (run('git', ['tag', '--list', 'v*']) === '') {
  const roots = run('git', ['rev-list', '--max-parents=0', 'HEAD']).split('\n');
  run('git', ['tag', 'v0.0.0', roots[roots.length - 1]]);
}

// The tag is pushed before anything is published, so a token npm refuses
// would leave a release tagged and unpublished. Check it first.
if (!args.includes('--dry-run')) {
  run('yarn', ['npm', 'whoami']);
}

process.exit(spawnSync('semantic-release', args, { stdio: 'inherit' }).status ?? 1);
