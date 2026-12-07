import { describe, expect, it } from 'vitest';
import { TrueNasApiClient } from '@truenas/api-client';
import { ToolCatalog } from '@/catalog/catalog';
import { ConfirmationService } from '@/execution/confirmation';
import { ToolExecutor } from '@/execution/executor';
import { SystemRegistry } from '@/registry/system-registry';
import { systemsConnectionStatus } from '@/tools/connection';

describe('systems_connection_status', () => {
  it('reports connected systems, and why each unavailable one is not', async () => {
    const registry = new SystemRegistry();
    registry.add({ name: 'good', client: {} as TrueNasApiClient });
    registry.addUnavailable({ name: 'bad', reason: 'Authentication failed (EXPIRED)' });
    const catalog = new ToolCatalog();
    catalog.register(systemsConnectionStatus);
    const executor = new ToolExecutor({ catalog, registry, confirmations: new ConfirmationService() });

    const outcome = await executor.execute('systems_connection_status', { systems: 'all' });

    expect(outcome).toEqual({
      type: 'RESULTS',
      tool: 'systems_connection_status',
      results: [
        { system: 'good', status: 'SUCCESS', value: { connected: true } },
        {
          system: 'bad',
          status: 'ERROR',
          error: {
            message: expect.stringMatching(
              /^System "bad" is not connected: Authentication failed \(EXPIRED\)\. Nothing was sent to it\. /,
            ) as unknown,
            errname: null,
            errno: null,
          },
        },
      ],
    });
  });
});
