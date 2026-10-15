import { chmodSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

export default function setup(): void {
  // node-pty's darwin prebuilds ship spawn-helper without its execute bit
  // when installed via yarn, and pty.spawn then dies with "posix_spawnp
  // failed". Linux builds from source and has no spawn-helper.
  if (process.platform !== 'darwin') {
    return;
  }
  // Resolved rather than joined onto this package: the workspace hoists
  // node-pty to the repository's node_modules.
  const nodePty = dirname(createRequire(import.meta.url).resolve('node-pty/package.json'));
  for (const arch of ['darwin-arm64', 'darwin-x64']) {
    const helper = join(nodePty, 'prebuilds', arch, 'spawn-helper');
    if (existsSync(helper)) {
      chmodSync(helper, 0o755);
    }
  }
}
