import { useTranslation } from 'react-i18next';
import { CalendarClock } from 'lucide-react';

import { describeRecurrence, formatRunTime, titleOf } from '@/modules/chat/schedules/chatScheduleFormat';
import type { ChatSchedule } from '@/shared/types';

type ChatScheduleNoticeProps = {
  /** The schedules that are still to run here: in the open chat, or for a new chat, in its project. */
  schedules: ChatSchedule[];
  onManage: () => void;
};

/** Rendered by ChatInterface above the message box, so a chat scheduled from here is seen to be on its way. */
export default function ChatScheduleNotice({ schedules, onManage }: ChatScheduleNoticeProps) {
  const { t } = useTranslation('chat');
  const [next] = schedules;
  if (!next?.nextRunAt) return null;
  const when = formatRunTime(next.nextRunAt);
  return (
    <div className="chat-composer-width mx-auto mb-2">
      <div className="flex items-center gap-2 rounded-lg border border-border/60 bg-muted/40 py-1.5 pl-3 pr-1.5 text-xs text-muted-foreground">
        <CalendarClock className="h-3.5 w-3.5 shrink-0" aria-hidden />
        <p className="min-w-0 flex-1 truncate">
          {schedules.length === 1 ? (
            <>
              <span className="text-foreground">{titleOf(next)}</span>
              {' · '}
              {t('chatSchedules.summary.one', { what: describeRecurrence(next.recurrence, t), when })}
            </>
          ) : t('chatSchedules.summary.many', { count: schedules.length, when })}
        </p>
        <button type="button" onClick={onManage} className="shrink-0 rounded-md px-2 py-1 font-medium text-foreground transition-colors hover:bg-accent">
          {t('chatSchedules.summary.manage')}
        </button>
      </div>
    </div>
  );
}
