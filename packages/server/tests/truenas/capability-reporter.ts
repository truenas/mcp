import type { Reporter, TestCase, TestModule, TestSuite } from 'vitest/node';
import { CAPABILITIES_KEY, type Capability, formatCapabilities } from './capabilities';

/**
 * Ends a tier-4 run by printing each capability as present or missing, and
 * how many tests each missing one skipped, so a skip that never goes away is
 * seen (capabilities.ts). A skipped test counts under what it, or a suite
 * around it, declared through needs.ts.
 */

export function declaredNeeds(test: TestCase): Capability[] {
  let node: TestCase | TestSuite | TestModule = test;
  const found: Capability[] = [];
  while (node.type !== 'module') {
    found.push(...(node.meta().needs ?? []));
    node = node.parent;
  }
  return [...new Set(found)];
}

export default class CapabilityReporter implements Reporter {
  onTestRunEnd(modules: readonly TestModule[]): void {
    const capabilities = modules[0]?.project.getProvidedContext()[CAPABILITIES_KEY];
    if (capabilities === undefined) {
      return;
    }
    const skipped = modules.flatMap((module) => [...module.children.allTests('skipped')].map(declaredNeeds));
    console.warn(formatCapabilities(capabilities, skipped));
  }
}
