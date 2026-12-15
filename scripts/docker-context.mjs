// `node scripts/docker-context.mjs <dir> [<version>]`: the build context of
// packages/server/Dockerfile, both packages as npm tarballs in <dir>. Without
// a version they are packed from this checkout, at the version its
// package.json files hold, which the release sets first; with one they are
// the ones npm serves for it, to rebuild a published release's image by hand.
// See RELEASING.md.
import { execFileSync } from 'node:child_process';
import { mkdirSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [dir, version] = process.argv.slice(2);
if (dir === undefined) {
  console.error('Usage: node scripts/docker-context.mjs <dir> [<version>]');
  process.exit(64);
}
const context = resolve(dir);
mkdirSync(context, { recursive: true });

// The file names the Dockerfile installs.
const packages = { 'mcp-base.tgz': '@truenas/mcp-base', 'mcp.tgz': '@truenas/mcp' };
for (const [file, name] of Object.entries(packages)) {
  const out = join(context, file);
  if (version === undefined) {
    // prepack builds the package; workspace:* becomes the base's version.
    execFileSync('yarn', ['workspace', name, 'pack', '--out', out], { stdio: ['ignore', 'inherit', 'inherit'] });
  } else {
    const packed = execFileSync('npm', ['pack', `${name}@${version}`, '--pack-destination', context, '--json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    renameSync(join(context, JSON.parse(packed)[0].filename), out);
  }
}
