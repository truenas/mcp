import { claudeMissing } from './available';

/** Says why tier 5 skips where Claude Code cannot run; tier 4's global setup
 * says the same for the system, and works out its capabilities. */
export default function setup(): void {
  const reason = claudeMissing();
  if (reason !== null) {
    console.warn(reason);
  }
}
