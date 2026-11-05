/**
 * A cron schedule, and a periodic snapshot task's daily window, stated in
 * words. Shared by the task and scrub task tools so one schedule always reads
 * one way. Not a family and not exported from `src/index.ts`.
 */

import { listText } from '@/tools/common';

export interface CronFields {
  minute: string | null;
  hour: string | null;
  dom: string | null;
  month: string | null;
  dow: string | null;
}

/** The daily window a periodic snapshot task carries; a cloud sync task has none. */
export interface DailyWindow {
  begin: string | null;
  end: string | null;
}

/** A window that restricts nothing, which the description leaves unsaid. */
export const FULL_DAY_BEGIN = '00:00';
export const FULL_DAY_END = '23:59';

/** Sunday first, which is how cron numbers the days. */
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DAY_ABBREVIATIONS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * The numbers a plain comma-separated cron field lists, or null. Range-checked
 * because an out-of-range value means the field was misread, and rendering it
 * would state a time the task never runs at.
 */
function numberList(field: string, min: number, max: number): number[] | null {
  const values: number[] = [];
  for (const part of field.split(',')) {
    if (!/^\d{1,2}$/.test(part)) return null;
    const value = Number(part);
    if (value < min || value > max) return null;
    values.push(value);
  }
  return values;
}

/**
 * The N of a `*\/N` field, or null. A cron step restarts at each unit rather
 * than wrapping, so it is a true interval only where it divides the unit: an
 * hour step of 5 runs at 00..20 and then waits four hours.
 */
function everyStep(field: string, period: number): number | null {
  const match = /^\*\/(\d{1,2})$/.exec(field);
  if (match === null) return null;
  const step = Number(match[1]);
  return step >= 1 && step <= period && period % step === 0 ? step : null;
}

function everyPhrase(step: number, unit: string): string {
  return step === 1 ? `every ${unit}` : `every ${step} ${unit}s`;
}

function dayName(token: string): string | null {
  const lower = token.toLowerCase();
  // Cron numbers Sunday as both 0 and 7.
  if (/^[0-7]$/.test(lower)) return DAY_NAMES[Number(lower) % 7];
  const index = DAY_ABBREVIATIONS.indexOf(lower);
  return index === -1 ? null : DAY_NAMES[index];
}

/**
 * The time of day in words, for the shapes the TrueNAS scheduler produces.
 * Anything else is null rather than guessed: a model restates a wrong
 * rendering as fact, while a null sends it to the exact `schedule` fields.
 */
function timePhrase(minute: string, hour: string): string | null {
  const minutes = numberList(minute, 0, 59);
  if (minutes !== null && minutes.length === 1) {
    const past = pad(minutes[0]);
    if (hour === '*') return `every hour at :${past}`;
    const step = everyStep(hour, 24);
    if (step !== null) return `${everyPhrase(step, 'hour')} at :${past}`;
    const hours = numberList(hour, 0, 23);
    return hours === null ? null : `at ${listText(hours.map((value) => `${pad(value)}:${past}`))}`;
  }
  const step = everyStep(minute, 60);
  return step !== null && hour === '*' ? everyPhrase(step, 'minute') : null;
}

/**
 * The days in words, or null. A day of the month set alongside a day of the
 * week is not rendered: cron runs on their union, which every plain-English
 * phrasing reads as an intersection.
 */
function dayPhrase(dom: string, month: string, dow: string): string | null {
  if (month !== '*') return null;
  if (dow === '*') {
    if (dom === '*') return 'every day';
    const days = numberList(dom, 1, 31);
    if (days === null) return null;
    return `on ${days.length === 1 ? 'day' : 'days'} ${listText(days.map(String))} of each month`;
  }
  if (dom !== '*') return null;
  const names: string[] = [];
  for (const token of dow.split(',')) {
    const name = dayName(token);
    if (name === null) return null;
    names.push(name);
  }
  return `on ${listText(names)}`;
}

/** Empty when either end is missing: one end alone is not a restriction to report. */
function windowPhrase(begin: string | null, end: string | null): string {
  if (begin === null || end === null) return '';
  return begin === FULL_DAY_BEGIN && end === FULL_DAY_END ? '' : `, between ${begin} and ${end}`;
}

/**
 * The schedule in words, or null wherever it cannot be stated exactly. A
 * schedule without a window reads as one whose window restricts nothing.
 */
export function describeSchedule(schedule: CronFields & Partial<DailyWindow>): string | null {
  const { minute, hour, dom, month, dow } = schedule;
  if (minute === null || hour === null || dom === null || month === null || dow === null) {
    return null;
  }
  const time = timePhrase(minute, hour);
  const days = dayPhrase(dom, month, dow);
  if (time === null || days === null) return null;
  return `${time}, ${days}${windowPhrase(schedule.begin ?? null, schedule.end ?? null)}`;
}
