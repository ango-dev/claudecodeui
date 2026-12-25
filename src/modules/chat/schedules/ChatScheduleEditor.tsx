import { useId, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { EVERY_DAY, WEEKDAYS, formatRunTime, formatWeekday, previewFirstRun } from '@/modules/chat/schedules/chatScheduleFormat';
import { Button, Input } from '@/shared/ui';
import type { ChatScheduleDraft, ChatScheduleRecurrence } from '@/shared/types';
import { cn } from '@/shared/utils';

/** What the form offers; several of them are the same `week` rule with other days. */
type Repeat = 'once' | 'hours' | 'day' | 'weekdays' | 'week' | 'month';
const REPEATS: Repeat[] = ['once', 'hours', 'day', 'weekdays', 'week', 'month'];

const FIELD_CLASS = 'h-9 rounded-md border border-input bg-background px-2.5 text-sm text-foreground shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring';

function readRepeat(recurrence: ChatScheduleRecurrence | null): Repeat {
  if (!recurrence) return 'once';
  if (recurrence.kind !== 'week') return recurrence.kind;
  const days = recurrence.days.join();
  return days === EVERY_DAY.join() ? 'day' : days === WEEKDAYS.join() ? 'weekdays' : 'week';
}

const toLocalInput = (date: Date): string => new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

type ChatScheduleEditorProps = {
  /** The schedule being edited, or the start of a new one. */
  initial: ChatScheduleDraft;
  isNew: boolean;
  /** The open chat, which the runs can go to instead of a new one; null in a new chat. */
  currentSessionId: string | null;
  /** The model, effort and permission mode it runs with, in words. */
  settingsLabel: string;
  /** Files are attached in the composer, which a schedule leaves behind. */
  hasAttachments: boolean;
  /** Rejects with the reason when it could not be saved. */
  onSave: (draft: ChatScheduleDraft) => Promise<void>;
  onCancel: () => void;
};

/** Rendered by ChatScheduleDialog to write a new scheduled chat, or change one: its prompt, when it runs, and in which chat. */
export default function ChatScheduleEditor({
  initial,
  isNew,
  currentSessionId,
  settingsLabel,
  hasAttachments,
  onSave,
  onCancel,
}: ChatScheduleEditorProps) {
  const { t } = useTranslation('chat');
  const id = useId();
  const [content, setContent] = useState(initial.content);
  const [name, setName] = useState(initial.name);
  const [repeat, setRepeat] = useState<Repeat>(() => readRepeat(initial.recurrence));
  const [time, setTime] = useState(() => (initial.recurrence && 'time' in initial.recurrence ? initial.recurrence.time : '09:00'));
  const [days, setDays] = useState(() => (initial.recurrence?.kind === 'week' ? initial.recurrence.days : [new Date().getDay()]));
  const [dayOfMonth, setDayOfMonth] = useState(() => String(initial.recurrence?.kind === 'month' ? initial.recurrence.day : new Date().getDate()));
  const [hours, setHours] = useState(() => String(initial.recurrence?.kind === 'hours' ? initial.recurrence.every : 6));
  const [startsAt, setStartsAt] = useState(() => toLocalInput(initial.startsAt ? new Date(initial.startsAt) : new Date(Date.now() + 3_600_000)));
  const [sessionId, setSessionId] = useState(initial.sessionId);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // For the preview; close enough for a form that is open a minute or two.
  const [openedAt] = useState(() => new Date());

  const recurrence: ChatScheduleRecurrence | null = repeat === 'once'
    ? null
    : repeat === 'hours'
      ? { kind: 'hours', every: Number(hours) }
      : repeat === 'month'
        ? { kind: 'month', day: Number(dayOfMonth), time }
        : { kind: 'week', days: repeat === 'day' ? EVERY_DAY : repeat === 'weekdays' ? WEEKDAYS : days, time };
  const usesStart = repeat === 'once' || repeat === 'hours';
  const start = new Date(startsAt);
  const startsAtDate = Number.isNaN(start.getTime()) ? null : start;
  const needsDay = repeat === 'week' && days.length === 0;
  const firstRun = needsDay ? null : previewFirstRun(recurrence, startsAtDate, openedAt);
  // The chat it already goes to stays on offer when another one is open.
  const chatChoice = initial.sessionId ?? currentSessionId;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!content.trim() || needsDay || !firstRun || isSaving) return;
    setIsSaving(true);
    setError(null);
    try {
      await onSave({
        ...initial,
        name: name.trim(),
        content: content.trim(),
        // Still that command as long as the text still opens with it.
        customCommand: initial.customCommand && content.trim().split(/\s/, 1)[0] === initial.customCommand ? initial.customCommand : null,
        sessionId,
        recurrence,
        startsAt: usesStart ? firstRun.toISOString() : null,
      });
    } catch (failure) {
      setError(t('chatSchedules.form.failed', { reason: failure instanceof Error ? failure.message : String(failure) }));
    } finally {
      setIsSaving(false);
    }
  };

  const label = (text: string, field: ReactNode, htmlFor?: string) => (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={htmlFor} className="text-xs font-medium text-foreground">{text}</label>
      {field}
    </div>
  );

  return (
    <form noValidate onSubmit={(event) => void submit(event)} className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-1">
        {label(t('chatSchedules.form.prompt'), (
          <textarea
            id={`${id}-prompt`}
            value={content}
            onChange={(event) => setContent(event.target.value)}
            placeholder={t('chatSchedules.form.promptPlaceholder')}
            rows={4}
            className="min-h-[5.5rem] w-full resize-y rounded-md border border-input bg-background px-3 py-2 text-sm leading-6 text-foreground shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          />
        ), `${id}-prompt`)}

        <div className="flex flex-wrap items-end gap-x-3 gap-y-3">
          {label(t('chatSchedules.form.repeats'), (
            <select id={`${id}-repeat`} value={repeat} onChange={(event) => setRepeat(event.target.value as Repeat)} className={cn(FIELD_CLASS, 'pr-7')}>
              {REPEATS.map((option) => <option key={option} value={option}>{t(`chatSchedules.form.${option}`)}</option>)}
            </select>
          ), `${id}-repeat`)}
          {repeat === 'hours' && label(t('chatSchedules.form.everyHours'), (
            <span className="flex items-center gap-2 text-sm text-muted-foreground">
              <input id={`${id}-hours`} type="number" inputMode="numeric" min={1} max={168} value={hours} onChange={(event) => setHours(event.target.value)} className={cn(FIELD_CLASS, 'w-20')} />
              {t('chatSchedules.form.hoursUnit')}
            </span>
          ), `${id}-hours`)}
          {repeat === 'month' && label(t('chatSchedules.form.dayOfMonth'), (
            <input id={`${id}-day`} type="number" inputMode="numeric" min={1} max={31} value={dayOfMonth} onChange={(event) => setDayOfMonth(event.target.value)} className={cn(FIELD_CLASS, 'w-20')} />
          ), `${id}-day`)}
          {usesStart
            ? label(repeat === 'once' ? t('chatSchedules.form.at') : t('chatSchedules.form.startingAt'), (
              <input id={`${id}-start`} type="datetime-local" value={startsAt} onChange={(event) => setStartsAt(event.target.value)} className={FIELD_CLASS} />
            ), `${id}-start`)
            : label(t('chatSchedules.form.at'), (
              <input id={`${id}-time`} type="time" value={time} onChange={(event) => setTime(event.target.value || '09:00')} className={FIELD_CLASS} />
            ), `${id}-time`)}
        </div>

        {repeat === 'week' && (
          <div role="group" aria-label={t('chatSchedules.form.on')} className="flex flex-wrap gap-1.5">
            {EVERY_DAY.map((day) => {
              const isOn = days.includes(day);
              return (
                <button
                  key={day}
                  type="button"
                  aria-pressed={isOn}
                  onClick={() => setDays((current) => (isOn ? current.filter((other) => other !== day) : [...current, day].sort()))}
                  className={cn(
                    'h-8 min-w-11 rounded-md border px-2 text-xs font-medium transition-colors',
                    isOn ? 'border-transparent bg-primary text-primary-foreground' : 'border-input bg-background text-muted-foreground hover:text-foreground',
                  )}
                >
                  {formatWeekday(day)}
                </button>
              );
            })}
          </div>
        )}

        <p role="status" className="-mt-1 text-xs text-muted-foreground">
          {needsDay
            ? t('chatSchedules.form.pickDay')
            : firstRun && t('chatSchedules.form.nextRun', { when: formatRunTime(firstRun.toISOString()) })}
          {repeat === 'month' && Number(dayOfMonth) > 28 && ` ${t('chatSchedules.form.dayOfMonthHint')}`}
        </p>

        {chatChoice && (
          <fieldset className="flex flex-col gap-1.5">
            <legend className="mb-1.5 text-xs font-medium text-foreground">{t('chatSchedules.form.where')}</legend>
            {([[null, repeat === 'once' ? 'newChatOnce' : 'newChat'], [chatChoice, 'thisChat']] as const).map(([value, text]) => (
              <label key={text} className="flex items-center gap-2 text-sm text-foreground">
                <input type="radio" name={`${id}-where`} checked={sessionId === value} onChange={() => setSessionId(value)} className="accent-primary" />
                {t(`chatSchedules.form.${text}`)}
                {value && sessionId === value && <span className="text-xs text-muted-foreground">{t('chatSchedules.form.thisChatHint')}</span>}
              </label>
            ))}
          </fieldset>
        )}

        {!sessionId && label(t('chatSchedules.form.name'), (
          <Input id={`${id}-name`} value={name} maxLength={100} onChange={(event) => setName(event.target.value)} placeholder={t('chatSchedules.form.namePlaceholder')} autoComplete="off" className="bg-background" />
        ), `${id}-name`)}

        <p className="text-xs leading-5 text-muted-foreground">
          {settingsLabel && `${t(isNew ? 'chatSchedules.form.settings' : 'chatSchedules.form.settingsSaved', { settings: settingsLabel })} `}
          {t('chatSchedules.form.permissionHint')}
          {hasAttachments && ` ${t('chatSchedules.form.attachments')}`}
        </p>
      </div>

      {error && <p role="alert" className="px-5 pt-3 text-xs text-destructive">{error}</p>}
      <div className="flex justify-end gap-2 px-5 pb-5 pt-4">
        <Button type="button" variant="outline" size="sm" onClick={onCancel}>{t('chatSchedules.form.cancel')}</Button>
        <Button type="submit" size="sm" disabled={!content.trim() || !firstRun || isSaving}>
          {t(isNew ? 'chatSchedules.form.save' : 'chatSchedules.form.saveEdit')}
        </Button>
      </div>
    </form>
  );
}
