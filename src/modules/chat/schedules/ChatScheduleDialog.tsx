import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CalendarClock, MessageSquare, Pause, Pencil, Play, Plus, StepForward, Trash2 } from 'lucide-react';

import ChatScheduleEditor from '@/modules/chat/schedules/ChatScheduleEditor';
import { describeRecurrence, formatRunTime, titleOf } from '@/modules/chat/schedules/chatScheduleFormat';
import type { useChatSchedules } from '@/modules/chat/schedules/useChatSchedules';
import { Button, Dialog, DialogContent, DialogTitle, LLMProviderLogo, confirmDialog } from '@/shared/ui';
import type { ChatSchedule, ChatScheduleDraft } from '@/shared/types';
import { cn } from '@/shared/utils';

/** What the dialog shows: the list, or the editor for a new schedule (`id` null) or an existing one. */
export type ChatScheduleView =
  | { kind: 'list' }
  | { kind: 'edit'; id: string | null; draft: ChatScheduleDraft; onSaved?: () => void };

type ChatScheduleDialogProps = {
  /** Null while closed. */
  view: ChatScheduleView | null;
  onChangeView: (view: ChatScheduleView | null) => void;
  /** An empty schedule for the open project, with the composer's settings. Null with no project open. */
  createDraft: () => ChatScheduleDraft | null;
  actions: ReturnType<typeof useChatSchedules>;
  currentSessionId: string | null;
  hasAttachments: boolean;
  /** Model, effort and permission mode in words. */
  describeSettings: (draft: Pick<ChatScheduleDraft, 'provider' | 'options'>) => string;
  onOpenChat: (sessionId: string) => void;
};

function toDraft({ name, content, customCommand, provider, projectPath, sessionId, options, recurrence, nextRunAt }: ChatSchedule): ChatScheduleDraft {
  return { name, content, customCommand, provider, projectPath, sessionId, options, recurrence, startsAt: nextRunAt };
}

/** Rendered by ChatInterface for every scheduled chat of the user: the list with its actions, and the editor. */
export default function ChatScheduleDialog({
  view,
  onChangeView,
  createDraft,
  actions,
  currentSessionId,
  hasAttachments,
  describeSettings,
  onOpenChat,
}: ChatScheduleDialogProps) {
  const { t } = useTranslation('chat');
  const [error, setError] = useState<string | null>(null);
  const isOpen = view !== null;
  const { schedules } = actions;

  // Ahead of the chat's own Escape, which would stop a running reply.
  useEffect(() => {
    if (!isOpen) return undefined;
    const closeOnEscape = (event: KeyboardEvent) => {
      // The delete question over it answers its own Escape.
      if (event.key !== 'Escape' || document.querySelectorAll('[data-escape-layer]').length > 1) return;
      event.preventDefault();
      event.stopPropagation();
      onChangeView(null);
    };
    window.addEventListener('keydown', closeOnEscape, { capture: true });
    return () => window.removeEventListener('keydown', closeOnEscape, { capture: true });
  }, [isOpen, onChangeView]);

  const act = async (action: () => Promise<void>) => {
    setError(null);
    try {
      await action();
    } catch (failure) {
      setError(t('chatSchedules.list.actionFailed', { reason: failure instanceof Error ? failure.message : String(failure) }));
    }
  };

  const describePlace = (schedule: ChatSchedule): string => (schedule.sessionId
    ? t('chatSchedules.list.inChat')
    : t('chatSchedules.list.inNewChat', { project: schedule.projectPath.split(/[\\/]/).filter(Boolean).pop() ?? schedule.projectPath }));

  const describeNext = (schedule: ChatSchedule): string => {
    if (schedule.paused) return t('chatSchedules.list.paused');
    return schedule.nextRunAt ? t('chatSchedules.list.next', { when: formatRunTime(schedule.nextRunAt) }) : t('chatSchedules.list.done');
  };

  const row = (schedule: ChatSchedule) => {
    const { id, paused, nextRunAt, lastRunAt, lastSessionId, lastError } = schedule;
    const button = (label: string, icon: React.ReactNode, onClick: () => void, isDestructive = false) => (
      <button
        type="button"
        onClick={onClick}
        aria-label={`${label}: ${titleOf(schedule)}`}
        title={label}
        className={cn(
          'flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent',
          isDestructive ? 'hover:text-destructive' : 'hover:text-foreground',
        )}
      >
        {icon}
      </button>
    );
    return (
      <li key={id} className={cn('rounded-lg border border-border bg-card px-3 py-2.5', (paused || !nextRunAt) && 'opacity-75')}>
        <div className="flex items-start gap-2.5">
          <LLMProviderLogo provider={schedule.provider} className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium text-foreground" title={schedule.content}>{titleOf(schedule)}</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {describeRecurrence(schedule.recurrence, t)} · {describePlace(schedule)}
            </p>
            <p className="mt-0.5 text-xs text-foreground/80">{describeNext(schedule)}</p>
            {lastRunAt && (
              <p className={cn('mt-0.5 text-xs', lastError ? 'text-destructive' : 'text-muted-foreground')}>
                {lastError
                  ? t('chatSchedules.list.lastFailed', { when: formatRunTime(lastRunAt), reason: lastError })
                  : t('chatSchedules.list.lastRun', { when: formatRunTime(lastRunAt) })}
              </p>
            )}
          </div>
        </div>
        <div className="mt-1.5 flex items-center justify-end">
          {lastSessionId && (
            <Button type="button" variant="ghost" size="sm" className="mr-auto h-8 px-2 text-xs" onClick={() => onOpenChat(lastSessionId)}>
              <MessageSquare className="h-3.5 w-3.5" />
              {t('chatSchedules.list.open')}
            </Button>
          )}
          {button(t('chatSchedules.list.run'), <StepForward className="h-4 w-4" />, () => void act(() => actions.runNow(id)))}
          {nextRunAt && (paused
            ? button(t('chatSchedules.list.resume'), <Play className="h-4 w-4" />, () => void act(() => actions.setPaused(id, false)))
            : button(t('chatSchedules.list.pause'), <Pause className="h-4 w-4" />, () => void act(() => actions.setPaused(id, true))))}
          {button(t('chatSchedules.list.edit'), <Pencil className="h-4 w-4" />, () => onChangeView({ kind: 'edit', id, draft: toDraft(schedule) }))}
          {button(t('chatSchedules.list.delete'), <Trash2 className="h-4 w-4" />, () => void (async () => {
            const isSure = await confirmDialog(t('chatSchedules.list.deleteConfirm'), { confirmLabel: t('chatSchedules.list.delete'), destructive: true });
            if (isSure) await act(() => actions.remove(id));
          })(), true)}
        </div>
      </li>
    );
  };

  const newDraft = view?.kind === 'list' ? createDraft() : null;
  const title = view?.kind === 'edit'
    ? t(view.id ? 'chatSchedules.form.editTitle' : 'chatSchedules.form.newTitle')
    : t('chatSchedules.list.title');

  return (
    <Dialog open={isOpen} onOpenChange={(next) => { if (!next) onChangeView(null); }}>
      <DialogContent aria-describedby={undefined} data-escape-layer="" className="flex max-h-[85dvh] w-[calc(100%-2rem)] max-w-lg flex-col p-0">
        <div className="flex items-center justify-between gap-3 px-5 pb-3 pt-5">
          <DialogTitle className="not-sr-only text-sm font-semibold text-foreground">{title}</DialogTitle>
          {newDraft && (
            <Button type="button" size="sm" onClick={() => onChangeView({ kind: 'edit', id: null, draft: newDraft })}>
              <Plus className="h-3.5 w-3.5" />
              {t('chatSchedules.list.add')}
            </Button>
          )}
        </div>
        {view?.kind === 'edit' && (
          <ChatScheduleEditor
            key={view.id ?? 'new'}
            initial={view.draft}
            isNew={view.id === null}
            currentSessionId={currentSessionId}
            settingsLabel={describeSettings(view.draft)}
            hasAttachments={view.id === null && hasAttachments}
            onSave={async (draft) => {
              await actions.save(draft, view.id);
              view.onSaved?.();
              // Back to the list, where what was just saved is.
              onChangeView({ kind: 'list' });
            }}
            onCancel={() => onChangeView(view.id ? { kind: 'list' } : null)}
          />
        )}
        {view?.kind === 'list' && (
          <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-5">
            {error && <p role="alert" className="mb-2 text-xs text-destructive">{error}</p>}
            {schedules.length === 0 ? (
              <div className="flex flex-col items-center gap-2 py-10 text-center text-sm text-muted-foreground">
                <CalendarClock className="h-6 w-6" aria-hidden />
                {t('chatSchedules.list.empty')}
              </div>
            ) : <ul className="flex flex-col gap-2">{schedules.map(row)}</ul>}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
