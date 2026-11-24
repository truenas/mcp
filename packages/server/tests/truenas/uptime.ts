/**
 * `uptime` as `system_info` reports it, in seconds, so the reboot journey can
 * tell a new boot from the old. The middleware sends Python's
 * `str(timedelta)`, `[N day[s], ]H:MM:SS[.ffffff]`, as read from its source
 * (unconfirmed). Null where the value reads as anything else. This file needs
 * no system, so uptime.spec.ts checks it in `yarn test`.
 */
export function uptimeSeconds(uptime: unknown): number | null {
  if (typeof uptime !== 'string') {
    return null;
  }
  const match = /^(?:(\d+) days?, )?(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(uptime.trim());
  if (match === null) {
    return null;
  }
  const [, days, hours, minutes, seconds] = match;
  return Number(days ?? 0) * 86_400 + Number(hours) * 3_600 + Number(minutes) * 60 + Number(seconds);
}
