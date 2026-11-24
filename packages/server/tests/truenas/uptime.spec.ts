import { describe, expect, it } from 'vitest';
import { uptimeSeconds } from './uptime';

describe('uptimeSeconds', () => {
  it('reads hours, minutes and seconds, with or without a fraction', () => {
    expect(uptimeSeconds('0:05:12')).toBe(312);
    expect(uptimeSeconds('2:00:01.500000')).toBe(7201.5);
  });

  it('reads one day and several', () => {
    expect(uptimeSeconds('1 day, 0:00:10')).toBe(86_410);
    expect(uptimeSeconds('3 days, 1:02:03.25')).toBe(3 * 86_400 + 3723.25);
  });

  it('is null for anything else', () => {
    expect(uptimeSeconds(312)).toBeNull();
    expect(uptimeSeconds(null)).toBeNull();
    expect(uptimeSeconds('')).toBeNull();
    expect(uptimeSeconds('5 minutes')).toBeNull();
    expect(uptimeSeconds('1 day 0:00:10')).toBeNull();
  });
});
