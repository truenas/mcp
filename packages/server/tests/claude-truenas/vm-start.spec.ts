import { describe, expect, it } from 'vitest';
import { useJourney } from '../truenas/journey';
import { needs } from '../truenas/needs';
import { SYSTEM } from '../truenas/session';
import { useMachine } from '../truenas/vm-fixture';
import { claudeMissing } from './available';
import { answer, expectNoTokenAndRecord, useClaude } from './claude';
import { expectApproved, promptFor, readBack } from './journeys';

/**
 * Tier 5, a job: vm_start, approved in Claude Code's approval dialog, starts
 * a stopped machine the spec makes (tests/truenas/vm-fixture.ts) and watches
 * its job, all in the one `tools/call` that asked, so Claude Code waits
 * through the person's answer and the job. Read back through vms_list and the
 * suite's own client; no confirmation token reaches the model.
 */

describe.skipIf(claudeMissing() !== null)('tier 5: Claude Code approves a job', () => {
  needs('virtualization', 'pool').describe('vm_start on a real TrueNAS system', () => {
    const journey = useJourney();
    const machine = useMachine(journey, 't5vm');
    const claude = useClaude();

    it('vm_start, accepted in Claude Code, starts the machine in the same call', async () => {
      const admin = journey.admin();
      const id = machine.id();
      const session = await claude.ask(['vm_start'], promptFor('vm_start', { vm: id }));
      expect(session.call).toMatchObject({ name: 'vm_start', arguments: { vm: id } });
      expect(session.plan).toContain(`- [${SYSTEM}] Start the virtual machine "${machine.name}" (id ${id}).`);
      expect(await admin.vm(machine.name)).toMatchObject({ state: 'STOPPED' });

      const { text, afterAnswerMs } = await answer(session, 'accept');
      console.log(`tier 5: vm_start answered ${Math.round(afterAnswerMs / 1000)}s after the keypress`);
      expect(await expectApproved(session, text)).toMatchObject({ vm_id: id, resulting_state: 'RUNNING' });
      const row = await readBack(journey, 'vm_start', {}, { id });
      expect(row).toMatchObject({ id, state: 'RUNNING' });
      expect(await admin.vm(machine.name)).toMatchObject({ state: 'RUNNING' });
      await expectNoTokenAndRecord(session, 'vm_start accepted');
    });
  });
});
