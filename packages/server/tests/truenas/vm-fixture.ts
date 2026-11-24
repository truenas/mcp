import { beforeAll } from 'vitest';
import { e2eName, e2eVmName, type Journey } from './journey';

/** A machine a VM journey makes through the suite's client, and what it needs. */
export interface Machine {
  /** The dataset its zvols are under, in the test pool. */
  dataset: string;
  name: string;
  /** The zvol behind its one disk. */
  zvol: string;
  /** Its id, once the beforeAll has made it. */
  id(): number;
}

/**
 * Registers, in the calling describe, a dataset in the test pool and a
 * stopped VM with one disk on a zvol under it (`createVm` in admin-vm.ts),
 * made in a beforeAll. Teardown deletes the VM, stopping it and destroying its
 * zvols, then the dataset with whatever else a spec put under it. Call it
 * before registering anything that depends on the machine, as a clone does,
 * so that goes first.
 */
export function useMachine(journey: Journey, tag: string): Machine {
  const dataset = `${journey.pool}/${e2eName(tag)}`;
  const name = e2eVmName(tag);
  const zvol = `${dataset}/disk`;
  let id: number | undefined;
  journey.created({
    what: `dataset ${dataset}`,
    remove: (admin) => admin.destroyDataset(dataset),
    exists: (admin) => admin.datasetExists(dataset),
  });
  journey.created({
    what: `VM ${name}`,
    remove: (admin) => admin.deleteVm(name),
    exists: async (admin) => (await admin.vm(name)) !== null,
  });

  beforeAll(async () => {
    await journey.admin().createDataset(dataset);
    id = await journey.admin().createVm(name, zvol);
  }, 60_000);

  return {
    dataset,
    name,
    zvol,
    id() {
      if (id === undefined) {
        throw new Error('unreachable: beforeAll made the machine or threw');
      }
      return id;
    },
  };
}
