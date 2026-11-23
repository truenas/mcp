import { beforeAll, expect, it } from 'vitest';
import { e2eName, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';

/**
 * Tier 4, an update journey (journey.ts): iscsi_target_update planned,
 * confirmed and read back off a real TrueNAS through iscsi_list and the
 * suite's own client, on a target the spec makes through the suite's client,
 * published through the system's portal, or one it makes where there is
 * none, with no extent. The update sets an alias and restricts
 * `auth_networks` to 192.0.2.0/24, a documentation range. iscsi_list shows
 * the alias; the networks it does not, so those are checked through the
 * suite's client alone. Teardown removes the target, then a portal the spec
 * made.
 */

const ALIAS = 'truenas-mcp tier 4';
const NETWORKS = ['192.0.2.0/24'];

needs('pool').describe('iscsi_target_update on a real TrueNAS system', () => {
  const journey = useJourney();
  const portalComment = e2eName('iupt');
  const name = e2eName('iutg');
  let id = 0;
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
    const portal = await journey.admin().iscsiPortal(portalComment);
    id = await journey.admin().createIscsiTarget(name, portal);
  }, 60_000);

  it('plans without changing, then sets the alias and networks the plan named', async () => {
    const admin = journey.admin();
    const before = await admin.iscsiTarget(name);
    expect(before).toMatchObject({ id, auth_networks: [] });
    const { value } = await journey.actThenRead({
      tool: 'iscsi_target_update',
      args: { id, alias: ALIAS, auth_networks: NETWORKS },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Change the iSCSI target named "${name}" (id ${id}): `);
        expect(plan).toContain(`alias ${JSON.stringify(ALIAS)} (now null)`);
        expect(plan).toContain(`auth_networks ${JSON.stringify(NETWORKS)} (now [])`);
        expect(plan).toContain('Only initiators connecting from "192.0.2.0/24" may connect.');
        expect(await admin.iscsiTarget(name)).toEqual(before);
      },
      reads: { id, name, alias: ALIAS, mode: 'ISCSI' },
    });

    expect(value).toMatchObject({
      id,
      lookup: 'FOUND',
      resulting: { alias: ALIAS, auth_networks: NETWORKS },
      changed: true,
      confirmed: true,
    });
    expect(await admin.iscsiTarget(name)).toMatchObject({ id, alias: ALIAS, auth_networks: NETWORKS });
  });
});
