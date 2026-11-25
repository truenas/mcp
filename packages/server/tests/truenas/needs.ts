import { describe, inject, it, type RunnerTask, type RunnerTestSuite, type TestFunction } from 'vitest';
import { getCurrentSuite } from 'vitest/suite';
import { CAPABILITIES_KEY, type Capability, missingFrom } from './capabilities';

/**
 * How a tier-4 spec or test declares the capabilities it needs
 * (capabilities.ts): `needs('virtualization').describe(...)` or
 * `needs('egress').it(...)`. Where one is missing it skips, and before any of
 * its hooks run, so nothing is set up for a test that cannot run. The
 * declaration is kept on the task, so the run's last lines can count the
 * tests each missing capability skipped.
 */

/** Why something needing `names` skips here, or null when it runs. */
export function missing(...names: Capability[]): string | null {
  const capabilities = inject(CAPABILITIES_KEY);
  if (capabilities === undefined) {
    return 'the capabilities were not worked out: tests/truenas/global-setup.ts did not run';
  }
  return missingFrom(capabilities, names);
}

/**
 * Everything `suite`, the suites around it and every suite and test inside it
 * declare they need, skipped or not: what a hook of `suite` runs around.
 */
export function declaredNeeds(suite: Readonly<RunnerTestSuite>): Capability[] {
  const inside = (task: Readonly<RunnerTask>): Capability[] => [
    ...(task.meta.needs ?? []),
    ...(task.type === 'suite' ? task.tasks.flatMap(inside) : []),
  ];
  const around: Capability[] = [];
  for (let parent = suite.suite; parent !== undefined; parent = parent.suite) {
    around.push(...(parent.meta.needs ?? []));
  }
  return [...new Set([...around, ...inside(suite)])];
}

export function needs(...names: Capability[]): {
  describe(title: string, factory: () => void): void;
  it(title: string, fn: TestFunction, timeout?: number): void;
} {
  const skip = missing(...names) !== null;
  return {
    describe(title, factory) {
      describe.skipIf(skip)(title, () => {
        const suite = getCurrentSuite().suite;
        if (suite !== undefined) {
          suite.meta.needs = names;
        }
        factory();
      });
    },
    it(title, fn, timeout) {
      it.skipIf(skip)(title, fn, timeout);
      const test = getCurrentSuite().tasks.at(-1);
      if (test?.type === 'test') {
        test.meta.needs = names;
      }
    },
  };
}
