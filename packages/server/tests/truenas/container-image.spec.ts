import { describe, expect, it } from 'vitest';
import { containerImage } from './admin-apps';

const builds = (...versions: string[]) => versions.map((version) => ({ version }));

describe('containerImage', () => {
  it('takes the first image listed at its newest build', () => {
    const images = [
      { name: 'almalinux:10:amd64:default', versions: builds('20261116_23:08', '20261117_23:08', '20261130_23:08') },
      { name: 'alpine:3.22:amd64:default', versions: builds('20261201_13:00') },
    ];
    expect(containerImage(images)).toEqual({ name: 'almalinux:10:amd64:default', version: '20261130_23:08' });
  });

  it('finds nothing when the registry is empty or its first image has no build', () => {
    expect(containerImage([])).toBeNull();
    expect(containerImage([{ name: 'almalinux:10:amd64:default', versions: [] }])).toBeNull();
  });
});
