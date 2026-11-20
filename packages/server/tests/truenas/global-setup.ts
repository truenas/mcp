import { readTestPool, skipReason } from './environment';

export default function setup(): void {
  // Printed here rather than in a spec so it reaches the terminal whatever
  // the reporter does with a skipped file's console output.
  const reason = skipReason();
  if (reason !== null) {
    console.warn(reason);
    return;
  }
  const pool = readTestPool();
  if ('skip' in pool) {
    console.warn(pool.skip);
  }
}
