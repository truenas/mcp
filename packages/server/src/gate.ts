import { inputRequired, inputResponse, type InputRequiredResult } from '@modelcontextprotocol/server';
import type { Plan, PlanStep } from '@truenas/mcp-base';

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

/** The key the approval form is asked and answered under. */
const APPROVAL = 'approve';

/**
 * The plan put to the user as a form with no fields: accept or decline is
 * the answer. The call comes back with the answer and `requestState`, which
 * carries what the token will bind; the SDK asks a 2025-revision client
 * with a real elicitation request and comes back in process.
 */
export function approvalRequest(plan: Plan, requestState: string): InputRequiredResult {
  return inputRequired({
    inputRequests: {
      [APPROVAL]: inputRequired.elicit({
        message:
          `TrueNAS MCP wants to run a mutating operation:\n\n${renderPlan(plan)}\n\n` +
          'Accept to execute exactly these calls, or decline to cancel.',
        requestedSchema: { type: 'object', properties: {} },
      }),
    },
    requestState,
  });
}

/**
 * Whether the user accepted the plan. Anything but an explicit accept,
 * including no answer at all, fails closed.
 */
export function approvedIn(responses: Record<string, unknown> | undefined): boolean {
  const answer = inputResponse(responses, APPROVAL);
  return answer.kind === 'elicit' && answer.action === 'accept';
}
