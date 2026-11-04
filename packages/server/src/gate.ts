import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { ElicitResult } from '@modelcontextprotocol/sdk/types.js';
import type { ConfirmationGate, ConfirmationService, Plan, PlanStep } from '@truenas/mcp-base';

/**
 * One call's lines: its summary and caution first where the tool wrote them,
 * then the full description below, then the exact call. A step without a
 * summary leads with its description, as every step did before steps carried
 * one (truenas-mcp#54); its caution, if it has one, still shows.
 */
function renderCall(system: string, call: PlanStep): string[] {
  const caution = call.caution === undefined ? [] : [`    Caution: ${call.caution}`];
  if (call.summary === undefined) {
    return [`- [${system}] ${call.description}`, ...caution, `    ${call.method} ${JSON.stringify(call.params)}`];
  }
  return [
    `- [${system}] ${call.summary}`,
    ...caution,
    `    ${call.description}`,
    `    ${call.method} ${JSON.stringify(call.params)}`,
  ];
}

/**
 * Where a plan reaches more than one system, the count of systems it changes,
 * so an approver does not read one system's calls as the whole change
 * (truenas-mcp#73).
 */
function fleetLines(plan: Plan): string[] {
  if (plan.steps.length < 2) return [];
  const planned = plan.steps.filter((step) => step.status === 'SUCCESS').map((step) => step.system);
  return [
    `This changes ${planned.length} system${planned.length === 1 ? '' : 's'}: ${planned.join(', ')}. ` +
      "Each system's calls are listed under its name and can differ.",
  ];
}

/** Human-readable rendering of a plan: what would run, where, exactly. */
export function renderPlan(plan: Plan): string {
  const lines: string[] = [
    `Tool: ${plan.tool}`,
    `Arguments: ${JSON.stringify(plan.args)}`,
    `Target systems: ${plan.systems.join(', ')}`,
    ...fleetLines(plan),
    '',
    'API calls to be made:',
  ];
  for (const step of plan.steps) {
    if (plan.steps.length > 1) {
      lines.push(`On ${step.system}:`);
    }
    if (step.status === 'SUCCESS') {
      for (const call of step.value) {
        lines.push(...renderCall(step.system, call));
      }
    } else {
      lines.push(
        `- [${step.system}] planning failed: ${step.error.message} — this system will be skipped`,
      );
    }
  }
  return lines.join('\n');
}

/**
 * Confirmation gate over MCP elicitation: the host prompts the user with the
 * plan; only an explicit accept mints a token (ER-172 A2.3). This is the only
 * call site of {@link ConfirmationService.mint} on the elicitation path, per
 * the core's adapter contract.
 */
export class ElicitationGate implements ConfirmationGate {
  constructor(
    private readonly server: Server,
    private readonly confirmations: ConfirmationService,
    /**
     * Cap on waiting for the user's answer; aligned with the confirmation
     * token TTL rather than the SDK's 60s request default — a human reading a
     * multi-system plan can legitimately take minutes.
     */
    private readonly timeoutMs: number = 5 * 60 * 1000,
  ) {}

  async requestApproval(plan: Plan, key: string): Promise<string | null> {
    let result: ElicitResult;
    try {
      result = await this.server.elicitInput(
        {
          message:
            `TrueNAS MCP wants to run a mutating operation:\n\n${renderPlan(plan)}\n\n` +
            'Accept to execute exactly these calls, or decline to cancel.',
          // No form fields: accept/decline itself is the answer. Compatibility
          // note: message-only elicitation with an empty properties object is
          // handled by the reference SDK and Inspector, but not guaranteed
          // uniform across MCP clients — a client that chokes on it surfaces
          // as an error below, which fails closed (not approved).
          requestedSchema: { type: 'object', properties: {} },
        },
        { timeout: this.timeoutMs },
      );
    } catch (error) {
      // Timeout, cancellation, or a client that claims the capability but
      // errors — all fail closed as "not approved".
      console.error(
        `Elicitation failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
    if (result.action !== 'accept') {
      return null;
    }
    return this.confirmations.mint(key);
  }
}
