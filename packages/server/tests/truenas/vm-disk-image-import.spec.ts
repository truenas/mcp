import { beforeAll, expect, it } from 'vitest';
import { SMALL_VOLSIZE } from './admin-vm';
import { e2eName, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';

/**
 * Tier 4, a create journey (journey.ts): vm_disk_image_import planned,
 * confirmed and read back off a real TrueNAS through storage_list_datasets and
 * the suite's own client. The suite's client cannot upload a file, so the
 * spec makes the image on the system: a 16 MiB zvol under a dataset it makes
 * in the test pool, exported with `vm.device.convert` to a raw image in that
 * dataset. The tool imports the image into a new zvol of the same size, and
 * the conversion of an image that small ends inside the tool's watch. It
 * needs no `virtualization`: converting runs `qemu-img`, not a guest.
 * Teardown destroys the dataset, with the image and both zvols.
 */

needs('pool').describe('vm_disk_image_import on a real TrueNAS system', () => {
  const journey = useJourney();
  const dataset = `${journey.pool}/${e2eName('vmim')}`;
  const source = `${dataset}/source`;
  const image = `/mnt/${dataset}/image.raw`;
  const zvol = `${dataset}/imported`;
  journey.created({
    what: `dataset ${dataset}`,
    remove: (admin) => admin.destroyDataset(dataset),
    exists: (admin) => admin.datasetExists(dataset),
  });

  beforeAll(async () => {
    const admin = journey.admin();
    await admin.createDataset(dataset);
    await admin.createVolume(source, SMALL_VOLSIZE);
    await admin.convertDisk(`/dev/zvol/${source}`, image);
  }, 60_000);

  it('plans without creating, then makes the zvol and converts the image into it', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'vm_disk_image_import',
      args: { image_path: image, zvol, zvol_volsize: SMALL_VOLSIZE },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Create a NEW zvol "${zvol}". Its parent "${dataset}" exists`);
        expect(plan).toContain(`- [${SYSTEM}] Convert "${image}" into the zvol above`);
        expect(plan).toContain("A raw image's virtual size is its file size.");
        expect(await admin.datasetExists(zvol)).toBe(false);
      },
      readArgs: { pool: journey.pool },
      reads: { id: zvol, pool: journey.pool, type: 'VOLUME' },
    });

    expect(value).toMatchObject({
      zvol,
      zvol_created: true,
      convert_error: null,
      ended: true,
      succeeded: true,
      complete: true,
    });
    expect(await admin.datasetType(zvol)).toBe('VOLUME');
  });
});
