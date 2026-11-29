import { claudeCode } from '../hosts/adapters';
import { hostOnPath } from '../hosts/harness';

/** Why tier 5 cannot run here, or null where it can. Global setup imports
 * this, so it imports nothing from vitest. */
export function claudeMissing(env: NodeJS.ProcessEnv = process.env): string | null {
  if (!hostOnPath(claudeCode.command)) {
    return 'tier 5: claude is not on PATH';
  }
  if (!env['ANTHROPIC_API_KEY'] && !env['CLAUDE_CODE_OAUTH_TOKEN']) {
    return 'tier 5: neither ANTHROPIC_API_KEY nor CLAUDE_CODE_OAUTH_TOKEN is set';
  }
  return null;
}
