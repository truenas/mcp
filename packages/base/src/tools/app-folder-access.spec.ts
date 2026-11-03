import { describe, expect, it } from 'vitest';
import { type AttachedFolder, grantRefusal } from '@/tools/app-folder-access';

const folder = (path: string, grantAccess: boolean): AttachedFolder => ({ path, readOnly: false, grantAccess });
const refusedAt = (index: number): string =>
  `[EINVAL] values.storage.additional_storage.${index}: Path contains existing data and \`force\` was not specified`;
const TAIL = 'Plan again for a plan that says what can be done for it.';

describe('grantRefusal', () => {
  const both = [folder('/mnt/tank/a', true), folder('/mnt/tank/b', true)];

  it('names only the folder the error points at, and does not claim the other was left unchanged', () => {
    expect(grantRefusal(refusedAt(1), both)).toBe(
      'The system refused the whole install: "/mnt/tank/b" held files by the time of the call, and access is only ' +
        'ever given to an empty folder, so nothing was installed and its permissions were not changed; whether the ' +
        `entry for "/mnt/tank/a" was already added was not read. ${TAIL}`,
    );
  });

  it('says one or more where the error names no granted folder', () => {
    const error = 'Path contains existing data and `force` was not specified';
    expect(grantRefusal(error, both)).toBe(
      'The system refused the whole install: one or more of "/mnt/tank/a", "/mnt/tank/b" held files by the time of ' +
        'the call, and access is only ever given to an empty folder, so nothing was installed and whether any of ' +
        `their entries was already added was not read. ${TAIL}`,
    );
    expect(grantRefusal(refusedAt(0), [folder('/mnt/tank/a', false), ...both])).toContain('one or more of');
  });

  it('says no permissions were changed where only one folder was given an entry', () => {
    const one = [folder('/mnt/tank/a', false), folder('/mnt/tank/b', true)];
    expect(grantRefusal(refusedAt(1), one)).toContain('"/mnt/tank/b" held files');
    expect(grantRefusal(refusedAt(1), one)).toContain('nothing was installed and no permissions were changed.');
  });

  it('is null for any other outcome', () => {
    expect(grantRefusal(null, both)).toBeNull();
    expect(grantRefusal('Port in use', both)).toBeNull();
    expect(grantRefusal(refusedAt(0), [folder('/mnt/tank/a', false)])).toBeNull();
  });
});
