import { expect, it } from 'vitest';
import { e2eName, useJourney } from './journey';
import { needs } from './needs';

/**
 * Tier 4, a journey (journey.ts) for certificate_csr_create: planned,
 * confirmed and read back off a real TrueNAS through certificates_list, which
 * lists a signing request by name, and the suite's client. No tool deletes
 * one, so teardown does, through the suite's client.
 */

needs('pool').describe('certificate_csr_create on a real TrueNAS system', () => {
  const journey = useJourney();
  const name = e2eName('csr');
  const common = 'truenas-mcp-e2e.example.com';
  journey.created({
    what: `signing request ${name}`,
    remove: (admin) => admin.deleteCertificate(name),
    exists: async (admin) => (await admin.certificate(name)) !== null,
  });

  it('plans the request without making it, then makes the request the plan named', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'certificate_csr_create',
      args: {
        name,
        common,
        san: [common],
        key_type: 'RSA',
        key_length: 2048,
        digest_algorithm: 'SHA256',
        country: 'US',
        state: 'Tennessee',
        city: 'Maryville',
        organization: 'truenas-mcp e2e',
        email: 'e2e@example.com',
      },
      planned: async (plan) => {
        expect(plan).toContain(`Generate a private key and a certificate signing request named "${name}" on this system.`);
        expect(plan).toContain(`Subject alternative names: "${common}".`);
        expect(plan).toContain('An RSA key, 2048 bits. Digest SHA256.');
        expect(await admin.certificate(name)).toBeNull();
      },
      reads: { name },
    });

    expect(value).toMatchObject({
      name,
      ended: true,
      succeeded: true,
      certificate_name: name,
      csr: expect.stringContaining('-----BEGIN CERTIFICATE REQUEST-----'),
    });
    expect(JSON.stringify(value)).not.toContain('PRIVATE KEY');
    expect(await admin.certificate(name)).toMatchObject({ name, csr: true });
  });
});
