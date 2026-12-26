import { memo, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { ChevronDown, X } from 'lucide-react';

import { PopoverSurface } from '@/shared/ui';
import { cn } from '@/shared/utils';
import type { BackgroundTaskSummary, ChatMessage } from '@/shared/types';
import {
  describeWorkflowAgent,
  findCurrentWorkflowAgent,
  listRunningBackgroundLaunches,
  ownBackgroundTasks,
  readBackgroundTaskId,
  readBackgroundTaskStatus,
} from '@/modules/chat/utils/backgroundTasks';
import { parseToolPayload } from '@/modules/chat/utils/messageTransforms';
import { parseWorkflowMeta } from '@/modules/chat/utils/workflowScriptMeta';

type BackgroundTasksStripProps = {
  /** Every loaded row of the session, not the visible window: a task launched pages ago is still running. */
  messages: ChatMessage[];
  /**
   * The session's running tasks as the activity map has them — from the
   * running-sessions poll after a reload, or the rows themselves once the
   * turn ended. A task whose launch row is on a page not loaded yet has no
   * row to draw from and is listed from here, so it can still be stopped.
   */
  tasks?: BackgroundTaskSummary[];
  /** The session the tasks belong to, which `chat.stop-task` names; null before one exists. */
  sessionId: string | null;
  /** The chat websocket's send, for stopping a task. */
  sendMessage: (message: unknown) => void;
  /**
   * Brings a row into view. Owned by the pane's session state because the
   * row may sit outside the visible window or in an unmounted lazy row, so
   * it takes more than an element lookup to reach it.
   */
  onReveal: (message: ChatMessage) => void;
  /** Loads the rest of the transcript, for a task whose launch row is not loaded yet. */
  onLoadAll: () => void;
};

/** The one-line description the launch was given, as the card reads it. */
function readLaunchDescription(message: ChatMessage): string {
  if (message.workflow?.description) {
    return message.workflow.description;
  }
  const input = parseToolPayload(message.toolInput);
  const { description, script } = input && typeof input === 'object'
    ? (input as { description?: unknown; script?: unknown })
    : { description: undefined, script: undefined };
  if (typeof description === 'string' && description) {
    return description;
  }
  // The CLI sets a workflow's description in the script's `meta` header, not
  // in the tool input, and reports it back as the run's first summary.
  return typeof script === 'string' ? parseWorkflowMeta(script).description ?? '' : '';
}

/** What one running task's chip says: its kind, its name, and how far it has got. */
function describeTask(message: ChatMessage, t: TFunction) {
  const live = message.taskStatus;
  const name = message.toolName === 'Workflow'
    ? message.workflow?.name || live?.workflowName || ''
    : message.subagent?.description || live?.description || '';
  const kind = message.toolName === 'Workflow'
    ? t('workflow.title', 'Workflow')
    : message.toolName === 'Bash'
      ? t('workflow.backgroundCommand', 'Command')
      : message.toolName === 'Monitor'
        ? t('workflow.backgroundMonitor', 'Monitor')
        : t('workflow.backgroundAgent', 'Agent');

  // A workflow reports on each agent it spawned — "2/6 agents · audit:sidebar"
  // says how many have finished and the one it is on. Short of that, its own
  // summary, unless it merely restates the launch's description (a workflow's
  // progress opens with it) or the chip's name — that says nothing new and it
  // is long. An agent reports only what it has spent. The history-loaded agent
  // counts stand in for a workflow the live stream has not described yet.
  let agentsProgress = '';
  if (live?.agents?.length) {
    const finished = live.agents.filter((agent) => agent.state === 'done' || agent.state === 'failed').length;
    const current = findCurrentWorkflowAgent(live.agents);
    agentsProgress = t('workflow.agentsProgress', { finished, count: live.agents.length, defaultValue_one: '{{finished}}/{{count}} agent', defaultValue_other: '{{finished}}/{{count}} agents' });
    if (current) {
      agentsProgress += ` · ${describeWorkflowAgent(current)}`;
    }
  }
  const description = readLaunchDescription(message);
  const summary = live?.summary && live.summary !== description && live.summary !== name ? live.summary : '';
  const progress = agentsProgress
    || summary
    || (live?.usage ? `${live.usage.toolUses} ${live.usage.toolUses === 1 ? 'tool' : 'tools'}` : '')
    || (message.workflow && message.workflow.agentCounts.total > 0
      ? `${message.workflow.agentCounts.completed + message.workflow.agentCounts.failed}/${message.workflow.agentCounts.total}`
      : '');

  return { kind, name, progress };
}

/** One running task as the strip shows it, whichever source it was read from. */
type RunningTask = {
  key: string;
  kind: string;
  name: string;
  progress: string;
  title: string;
  /** What its ✕ stops; undefined while nothing has named the task yet. */
  taskId?: string;
  /** Goes to its card; null when no page of this transcript has one. */
  onOpen: (() => void) | null;
};

/** One task with its ✕: a chip of its own when `isRow` is off, a full-width line of the list when it is on. */
function TaskEntry({ task, isRow, onStop }: { task: RunningTask; isRow: boolean; onStop: ((taskId: string) => void) | null }) {
  const { t } = useTranslation();
  const { kind, name, progress, title, taskId, onOpen } = task;
  const className = cn(
    'flex min-w-0 items-center gap-1.5 rounded text-left',
    isRow ? 'flex-1 px-2 py-1.5 touch:py-2' : 'max-w-xs px-1.5 py-0.5',
  );
  const label = (
    <>
      <span className="h-1.5 w-1.5 flex-shrink-0 animate-pulse rounded-full bg-purple-500 dark:bg-purple-400" />
      <span className="flex-shrink-0 font-medium text-foreground">{kind}</span>
      {name && <span className="min-w-0 truncate">{name}</span>}
      {progress && <span className="min-w-0 truncate text-muted-foreground/70">· {progress}</span>}
    </>
  );
  return (
    <span className="flex min-w-0 max-w-full items-center">
      {onOpen
        ? <button type="button" onClick={onOpen} title={title} className={cn(className, 'hover:bg-muted hover:text-foreground')}>{label}</button>
        : <span title={title} className={className}>{label}</span>}
      {onStop && taskId && (
        <button
          type="button"
          onClick={() => onStop(taskId)}
          aria-label={t('workflow.stopTask', 'Stop')}
          title={t('workflow.stopTask', 'Stop')}
          className={cn(
            'flex flex-shrink-0 items-center justify-center rounded text-muted-foreground/60 hover:bg-muted hover:text-destructive',
            isRow ? 'h-7 w-7 touch:h-9 touch:w-9' : 'h-5 w-5',
          )}
        >
          <X className={isRow ? 'h-3.5 w-3.5' : 'h-3 w-3'} />
        </button>
      )}
    </span>
  );
}

/**
 * Rendered by chat's ChatMessagesPane above the transcript for the background
 * tasks — workflows, agents, commands — that are still running. A single one
 * is a chip; several are one button with their number, which drops down the
 * list of them, so a dozen agents do not cover the chat. Each scrolls to its
 * card when clicked and is stoppable from its ✕. Renders nothing while nothing
 * runs, which is most of the time.
 */
export const BackgroundTasksStrip = memo(({ messages, tasks, sessionId, sendMessage, onReveal, onLoadAll }: BackgroundTasksStripProps) => {
  const { t } = useTranslation();
  const [isOpen, setIsOpen] = useState(false);
  const listId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const running = listRunningBackgroundLaunches(messages);
  // A loaded row that has a word on its task — settled or not — is the word;
  // a task whose row is not loaded, or is loaded without one (a backgrounded
  // command's launch row from history says nothing until the poll does), is
  // drawn from the map.
  const settledToolIds = new Set(
    messages.filter((message) => readBackgroundTaskStatus(message) !== undefined).map((message) => message.toolId),
  );
  const fromMap = ownBackgroundTasks(tasks ?? []).filter((task) => !settledToolIds.has(task.toolUseId));
  // A running row loaded from history after a reload has no live event to
  // name its task (a Codex agent's card); the server's list names it by the
  // same call, which is what its ✕ then stops.
  const mapTaskIdByToolUseId = new Map((tasks ?? []).map((task) => [task.toolUseId, task.taskId]));

  const items: RunningTask[] = [
    ...running.map((message, index) => {
      const { kind, name, progress } = describeTask(message, t);
      return {
        key: message.toolId ?? `row-${index}`,
        kind,
        name,
        progress,
        title: [kind, name, progress].filter(Boolean).join(' · '),
        taskId: readBackgroundTaskId(message) ?? mapTaskIdByToolUseId.get(message.toolId),
        onOpen: () => onReveal(message),
      };
    }),
    ...fromMap.map((task) => {
      const kind = task.taskType === 'local_workflow'
        ? t('workflow.title', 'Workflow')
        : task.taskType === 'local_bash'
          ? t('workflow.backgroundCommand', 'Command')
          : t('workflow.backgroundAgent', 'Agent');
      const name = task.workflowName ?? task.description ?? '';
      // Launched by one of the session's agents: its row is in that agent's
      // transcript, so no page of this one will ever hold it.
      const hint = task.nested
        ? t('workflow.taskOfAgent', 'Launched by one of this session\'s agents')
        : t('workflow.taskRowNotLoaded', 'Launched earlier in this session; click to load it');
      return {
        key: task.taskId,
        kind,
        name,
        progress: '',
        title: `${[kind, name].filter(Boolean).join(' · ')} · ${hint}`,
        taskId: task.taskId,
        onOpen: task.nested ? null : onLoadAll,
      };
    }),
  ];

  // Down to one task there is no list to be open, nor to come back open by
  // itself when another task starts.
  const isList = items.length > 1;
  if (isOpen && !isList) {
    setIsOpen(false);
  }

  useEffect(() => {
    if (!isOpen) return undefined;
    const closeOutside = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setIsOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // Spent on the list: further out, Escape stops the reply being written.
      event.stopPropagation();
      setIsOpen(false);
      triggerRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', closeOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [isOpen]);

  if (items.length === 0) {
    return null;
  }

  const onStop = sessionId ? (taskId: string) => sendMessage({ type: 'chat.stop-task', sessionId, taskId }) : null;
  const heading = t('workflow.backgroundTasks', 'Background tasks');
  // Opaque: the transcript scrolls right under it, and read through it on a phone.
  const surface = 'rounded-md border border-border bg-popover text-[11px] text-muted-foreground';

  if (!isList) {
    return (
      <div role="status" aria-label={heading} className={cn(surface, 'flex max-w-full items-center px-2 py-1 shadow-sm')}>
        <TaskEntry task={items[0]} isRow={false} onStop={onStop} />
      </div>
    );
  }

  const countLabel = t('workflow.backgroundTaskCount', {
    count: items.length,
    defaultValue_one: '{{count}} background task',
    defaultValue_other: '{{count}} background tasks',
  });
  return (
    <div ref={rootRef}>
      {/* Beside the button, not in it: a status there would take the button's name away. */}
      <span role="status" className="sr-only">{countLabel}</span>
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={isOpen}
        aria-controls={isOpen ? listId : undefined}
        onClick={() => setIsOpen((current) => !current)}
        className={cn(surface, 'flex max-w-full items-center gap-1.5 px-2.5 py-1.5 font-medium shadow-sm transition-colors hover:text-foreground touch:py-2')}
      >
        <span className="h-1.5 w-1.5 flex-shrink-0 animate-pulse rounded-full bg-purple-500 dark:bg-purple-400" />
        <span className="truncate text-foreground">{countLabel}</span>
        <ChevronDown className={cn('h-3.5 w-3.5 flex-shrink-0 transition-transform duration-150', isOpen && 'rotate-180')} />
      </button>
      {isOpen && (
        // Placed against the pane's sticky row, whose width is the pane's.
        <PopoverSurface
          id={listId}
          side="bottom"
          align="start"
          role="group"
          aria-label={heading}
          data-escape-layer=""
          className={cn(surface, 'absolute left-4 right-4 top-full mt-1 max-h-[min(24rem,50dvh)] overflow-y-auto overscroll-contain p-1 text-xs shadow-lg sm:right-auto sm:w-96 sm:max-w-[calc(100%-2rem)]')}
        >
          {items.map((task) => (
            <TaskEntry
              key={task.key}
              task={{ ...task, onOpen: task.onOpen && (() => { setIsOpen(false); task.onOpen?.(); }) }}
              isRow
              onStop={onStop}
            />
          ))}
        </PopoverSurface>
      )}
    </div>
  );
});
BackgroundTasksStrip.displayName = 'BackgroundTasksStrip';
