import { readFileSync } from 'node:fs';
import { createDefaultCatalog, Role } from '@truenas/mcp-base';
import type { TestCase, TestModule, TestSuite } from 'vitest/node';
import { CAPABILITIES_KEY, missingFrom } from './capabilities';
import { declaredNeeds } from './capability-reporter';
import { UNTESTED } from './pairings';
import { type SkippedTest, type ToolOutcome, formatToolCoverage, testSource, toolCoverage, withoutComments } from './tool-coverage';

/**
 * The lines that end a tier-4 run with what it did to each mutating tool in
 * the catalog (tool-coverage.ts), from what each test and suite recorded and
 * the source of each skipped test.
 */

/** True when a suite around the test, or its module, reported an error: a hook failed. */
export function suiteFailed(test: TestCase): boolean {
  let node: TestSuite | TestModule = test.parent;
  while (node.type !== 'module') {
    if (node.errors().length > 0) {
      return true;
    }
    node = node.parent;
  }
  return node.errors().length > 0;
}

/** True for `it.skip`, `skipIf`, `needs(...)` and `describe.skip`; a test a failed beforeAll kept from starting is still `run`. */
export function skippedOnPurpose(test: TestCase): boolean {
  return test.options.mode === 'skip' || test.options.mode === 'todo';
}

function skipReason(test: TestCase, module: TestModule): string {
  const result = test.result();
  const note = result.state === 'skipped' ? result.note : undefined;
  if (note !== undefined && note !== '') {
    return note;
  }
  const capabilities = module.project.getProvidedContext()[CAPABILITIES_KEY];
  return (capabilities === undefined ? null : missingFrom(capabilities, declaredNeeds(test))) ?? 'skipped without a reason';
}

/** The skipped tests of `module`, leaving out those a failed beforeAll kept from starting, as list-reporter.ts does. */
function skippedIn(module: TestModule): SkippedTest[] {
  const skipped = [...module.children.allTests('skipped')].filter((test) => skippedOnPurpose(test) || !suiteFailed(test));
  if (skipped.length === 0) {
    return [];
  }
  let lines: string[];
  try {
    lines = withoutComments(readFileSync(module.moduleId, 'utf8')).split('\n');
  } catch {
    return [];
  }
  const starts = [...module.children.allTests(), ...module.children.allSuites()].flatMap((node) =>
    node.location === undefined ? [] : [node.location.line],
  );
  return skipped.flatMap((test) =>
    test.location === undefined
      ? []
      : [{ source: testSource(lines, test.location.line, starts), reason: skipReason(test, module) }],
  );
}

export function toolCoverageLines(modules: readonly TestModule[]): string[] {
  const mutating = createDefaultCatalog()
    .list(Role.Full)
    .filter((tool) => tool.mutating)
    .map((tool) => tool.name);
  const recorded = modules.flatMap((module) =>
    [...module.children.allTests(), ...module.children.allSuites()].flatMap(
      (node): Array<Record<string, ToolOutcome>> => {
        const tools = node.meta().tools;
        return tools === undefined ? [] : [tools];
      },
    ),
  );
  return formatToolCoverage(toolCoverage(mutating, recorded, modules.flatMap(skippedIn), UNTESTED)).split('\n');
}
