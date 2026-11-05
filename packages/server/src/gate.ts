import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { ElicitResult } from '@modelcontextprotocol/sdk/types.js';
import type { ConfirmationGate, ConfirmationService, Plan, PlanStep } from '@truenas/mcp-base';

/**
 * One call's lines: its summary (or, without one, its description), its
 * caution where there is one, the full description, then the exact call.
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
 * so an approver does not read one system's calls as the whole change.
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
 * plan, and only an explicit accept mints a token. The only call site of
 * {@link ConfirmationService.mint} on the elicitation path.
 */
export class ElicitationGate implements ConfirmationGate {
  constructor(
    private readonly server: Server,
    private readonly confirmations: ConfirmationService,
    /** Cap on waiting for the user's answer: the token TTL, not the SDK's 60s default. */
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
          // No form fields: accept/decline is the answer. A client that cannot
          // handle an empty schema errors below, which fails closed.
          requestedSchema: { type: 'object', properties: {} },
        },
        { timeout: this.timeoutMs },
      );
    } catch (error) {
      // Timeout, cancellation or a failing client: all fail closed.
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
