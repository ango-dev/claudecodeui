import { AppError } from '@/shared/utils.js';

/**
 * How a schedule repeats. Times of day are wall-clock times (`HH:MM`) in the
 * schedule's own time zone; days of the week count from Sunday (0).
 */
export type ChatScheduleRecurrence =
  | { kind: 'hours'; every: number }
  | { kind: 'week'; days: number[]; time: string }
  /** A month without this day runs on its last one. */
  | { kind: 'month'; day: number; time: string };

const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DAY_MS = 24 * 60 * 60 * 1000;

function invalid(message: string): AppError {
  return new AppError(message, { code: 'INVALID_RECURRENCE', statusCode: 400 });
}

/** Checks a recurrence from a request; null (or nothing) means the schedule runs once. Used by chat-schedules.service. */
export function readRecurrence(value: unknown): ChatScheduleRecurrence | null {
  if (value === undefined || value === null) {
    return null;
  }
  const { kind, every, days, day, time } = (typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const isWhole = (number: unknown, min: number, max: number): number is number => (
    Number.isInteger(number) && (number as number) >= min && (number as number) <= max
  );
  if (kind === 'hours') {
    if (!isWhole(every, 1, 24 * 7)) throw invalid('A schedule can repeat every 1 to 168 hours.');
    return { kind, every };
  }
  if (typeof time !== 'string' || !TIME_PATTERN.test(time)) {
    throw invalid('A repeating schedule needs a time of day (HH:MM).');
  }
  if (kind === 'week') {
    if (!Array.isArray(days) || days.length === 0 || !days.every((entry) => isWhole(entry, 0, 6))) {
      throw invalid('Pick at least one day of the week.');
    }
    return { kind, days: [...new Set(days as number[])].sort(), time };
  }
  if (kind === 'month') {
    if (!isWhole(day, 1, 31)) throw invalid('Pick a day of the month from 1 to 31.');
    return { kind, day, time };
  }
  throw invalid('That kind of repeat is not known.');
}

/** Checks an IANA time zone name. Used by chat-schedules.service. */
export function readTimeZone(value: unknown): string {
  try {
    if (typeof value === 'string' && value) {
      return new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone;
    }
  } catch {
    // Not a zone this system knows; refused below.
  }
  throw new AppError('timeZone must be an IANA time zone.', { code: 'INVALID_TIME_ZONE', statusCode: 400 });
}

/** The wall clock of `timeZone` at an instant, as if it were UTC. */
function wallClock(instant: Date, timeZone: string): Date {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
  }).formatToParts(instant).map(({ type, value }) => [type, Number(value)]));
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second));
}

/**
 * The instant a wall-clock time happens in `timeZone`. A time a clock change
 * skips (02:30 in spring) comes out an hour later; one it repeats, the first
 * time round.
 */
function atWallClock(wall: Date, timeZone: string): Date {
  const offsetAt = (instant: Date) => wallClock(instant, timeZone).getTime() - instant.getTime();
  // The offset a day before and a day after are the only two it can be.
  const [before, after] = [offsetAt(new Date(wall.getTime() - DAY_MS)), offsetAt(new Date(wall.getTime() + DAY_MS))];
  const first = new Date(wall.getTime() - before);
  if (wallClock(first, timeZone).getTime() === wall.getTime()) {
    return first;
  }
  const second = new Date(wall.getTime() - after);
  return wallClock(second, timeZone).getTime() === wall.getTime() ? second : first;
}

/**
 * The first run after `after`. `anchor` is a run the hourly rhythm counts
 * from. Used by chat-schedules.service, and by its tests directly.
 */
export function nextOccurrence(
  recurrence: ChatScheduleRecurrence,
  timeZone: string,
  after: Date,
  anchor: Date = after,
): Date {
  if (recurrence.kind === 'hours') {
    const step = recurrence.every * 60 * 60 * 1000;
    const passed = Math.floor((after.getTime() - anchor.getTime()) / step) + 1;
    return new Date(anchor.getTime() + Math.max(passed, 1) * step);
  }

  const [hours, minutes] = recurrence.time.split(':').map(Number);
  const today = wallClock(after, timeZone);
  // The longest gap is from one month's day to the next month's.
  for (let ahead = 0; ahead <= 62; ahead += 1) {
    const day = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + ahead, hours, minutes));
    const lastOfMonth = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 0)).getUTCDate();
    const isOn = recurrence.kind === 'week'
      ? recurrence.days.includes(day.getUTCDay())
      : day.getUTCDate() === Math.min(recurrence.day, lastOfMonth);
    if (isOn) {
      const instant = atWallClock(day, timeZone);
      if (instant.getTime() > after.getTime()) {
        return instant;
      }
    }
  }
  throw new Error('No next run was found.');
}
