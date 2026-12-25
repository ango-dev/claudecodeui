import type { TFunction } from 'i18next';

import type { ChatSchedule, ChatScheduleRecurrence } from '@/shared/types';

/** Monday to Friday, counted from Sunday. Also what the editor's "Every weekday" saves. */
export const WEEKDAYS = [1, 2, 3, 4, 5];
export const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];

const sameDays = (left: number[], right: number[]): boolean => left.length === right.length && right.every((day) => left.includes(day));

/** `HH:MM` as the reader's locale writes a time. */
function formatTimeOfDay(time: string): string {
  const [hours, minutes] = time.split(':').map(Number);
  return new Date(2024, 0, 1, hours, minutes).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

/** A day of the week by its number from Sunday, short. Used by the schedule editor's day buttons and in the list. */
export function formatWeekday(day: number): string {
  // 2023-01-01 was a Sunday.
  return new Date(2023, 0, 1 + day).toLocaleDateString([], { weekday: 'short' });
}

/** An instant in the reader's own time zone, with its weekday, as the schedules show their runs. */
export function formatRunTime(iso: string): string {
  return new Date(iso).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** "Every weekday at 9:00 AM": how a schedule repeats, in words. Used by the schedule list and the composer's notice. */
export function describeRecurrence(recurrence: ChatScheduleRecurrence | null, t: TFunction): string {
  if (!recurrence) return t('chatSchedules.recurrence.once');
  if (recurrence.kind === 'hours') return t('chatSchedules.recurrence.hours', { count: recurrence.every });
  const time = formatTimeOfDay(recurrence.time);
  if (recurrence.kind === 'month') return t('chatSchedules.recurrence.month', { day: recurrence.day, time });
  if (sameDays(recurrence.days, EVERY_DAY)) return t('chatSchedules.recurrence.day', { time });
  if (sameDays(recurrence.days, WEEKDAYS)) return t('chatSchedules.recurrence.weekdays', { time });
  return t('chatSchedules.recurrence.days', { days: recurrence.days.map(formatWeekday).join(', '), time });
}

/**
 * The first run of a schedule being written, for the editor's preview. The
 * server works out the real one; the times here are the reader's own, which is
 * the zone the schedule is saved in.
 */
export function previewFirstRun(recurrence: ChatScheduleRecurrence | null, startsAt: Date | null, now: Date): Date | null {
  if (!recurrence || recurrence.kind === 'hours') return startsAt;
  const [hours, minutes] = recurrence.time.split(':').map(Number);
  for (let ahead = 0; ahead <= 62; ahead += 1) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + ahead, hours, minutes);
    const lastOfMonth = new Date(day.getFullYear(), day.getMonth() + 1, 0).getDate();
    const isOn = recurrence.kind === 'week'
      ? recurrence.days.includes(day.getDay())
      : day.getDate() === Math.min(recurrence.day, lastOfMonth);
    if (isOn && day > now) return day;
  }
  return null;
}

/** What a schedule is called in the list and the notice: its name, or the start of its prompt. */
export const titleOf = ({ name, content }: Pick<ChatSchedule, 'name' | 'content'>): string => name || content;
