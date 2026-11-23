import { beforeAll, expect, it } from 'vitest';
import { e2eName, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';

/**
 * Tier 4, a create journey (journey.ts): iscsi_target_create planned,
 * confirmed and read back off a real TrueNAS through iscsi_list and the
 * suite's own client. The target is published through the system's portal,
 * or one the spec makes where it has none, to any initiator without CHAP,
 * and only to initiators from 192.0.2.0/24, a documentation range; it has no
 * extent, so it serves nothing. iscsi_list shows the name and mode; the
 * groups and networks it does not, so those are checked through the suite's
 * client alone. Teardown removes the target, then a portal the spec made.
 */

const NETWORKS = ['192.0.2.0/24'];

needs('pool').describe('iscsi_target_create on a real TrueNAS system', () => {
  const journey = useJourney();
  const portalComment = e2eName('icpt');
  const name = e2eName('ictg');
  let portal = 0;
  journey.created({
    what: `iSCSI portal ${portalComment}`,
    remove: (admin) => admin.deleteIscsiPortal(portalComment),
    exists: async (admin) => (await admin.iscsiPortalId(portalComment)) !== null,
  });
  journey.created({
    what: `iSCSI target ${name}`,
    remove: (admin) => admin.deleteIscsiTarget(name),
    exists: async (admin) => (await admin.iscsiTarget(name)) !== null,
  });

  beforeAll(async () => {
    portal = await journey.admin().iscsiPortal(portalComment);
  }, 60_000);

  it('plans without creating, then creates the target the plan named', async () => {
    const admin = journey.admin();
    const groups = [{ portal, initiator: null, authmethod: 'NONE' }];
    const { value } = await journey.actThenRead({
      tool: 'iscsi_target_create',
      args: { name, groups, auth_networks: NETWORKS },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Create an iSCSI target, name ${JSON.stringify(name)}, `);
        expect(plan).toContain(`mode "ISCSI".`);
        expect(plan).toContain(`through portal id ${portal} (tag `);
        expect(plan).toContain('ANY INITIATOR MAY CONNECT (initiator null); NO CHAP (authmethod NONE)');
        expect(plan).toContain('Only initiators connecting from "192.0.2.0/24" may connect.');
        expect(await admin.iscsiTarget(name)).toBeNull();
      },
      reads: { name, mode: 'ISCSI' },
    });

    expect(value).toMatchObject({
      target: { name, mode: 'ISCSI', groups: [{ portal, initiator: null, authmethod: 'NONE' }], auth_networks: NETWORKS },
      confirmed: true,
    });
    expect(await admin.iscsiTarget(name)).toMatchObject({
      name,
      mode: 'ISCSI',
      groups: [expect.objectContaining({ portal, initiator: null, authmethod: 'NONE' })],
      auth_networks: NETWORKS,
    });
  });
});
