import { customCommandsService } from '@/modules/commands/index.js';
import { chatSchedulesDb, sessionDraftsDb, sessionsDb } from '@/modules/database/index.js';
import type { ChatScheduleRow, ChatScheduleValues } from '@/modules/database/index.js';
import { providerModelsService, sessionsService } from '@/modules/providers/index.js';
import {
  nextOccurrence,
  readRecurrence,
  readTimeZone,
} from '@/modules/scheduled-messages/services/chat-schedule-recurrence.service.js';
import type { ChatScheduleRecurrence } from '@/modules/scheduled-messages/services/chat-schedule-recurrence.service.js';
import { readScheduledText } from '@/modules/scheduled-messages/services/scheduled-messages.service.js';
import { WS_OPEN_STATE, chatRunRegistry, connectedClients, runDetachedChatTurn } from '@/modules/websocket/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import type { LLMProvider } from '@/shared/types.js';
import { AppError, assertEnabledProvider } from '@/shared/utils.js';

const MAX_NAME_LENGTH = 100;
const MAX_SCHEDULES_PER_USER = 200;
/**
 * How late a repeating run may still go, after CloudCLI was not running when
 * it was due. Later than this it is skipped, and says so: a morning check is
 * not wanted at night, and its next one comes anyway. A one-time run always
 * goes, however late, since nothing would come after it.
 */
const MAX_REPEAT_DELAY_MS = 2 * 60 * 60 * 1000;
/** The session queue's own limit (see the user module), which a schedule's runs share. */
const MAX_QUEUED_MESSAGES = 50;

export type ChatSchedule = {
  id: string;
  name: string;
  content: string;
  customCommand: string | null;
  provider: string;
  projectPath: string;
  /** The chat its runs continue; null when each run starts a new one. */
  sessionId: string | null;
  options: Record<string, unknown>;
  recurrence: ChatScheduleRecurrence | null;
  timeZone: string;
  /** ISO instant; null for a one-time schedule that has run. */
  nextRunAt: string | null;
  paused: boolean;
  lastRunAt: string | null;
  lastSessionId: string | null;
  lastError: string | null;
};

/** What a client sends to create or save one, unchecked. */
export type ChatScheduleInput = Record<
  'name' | 'content' | 'customCommand' | 'provider' | 'projectPath' | 'sessionId' | 'options' | 'recurrence' | 'timeZone' | 'startsAt',
  unknown
>;

function readJson<T>(raw: string | null, fallback: T): T {
  try {
    return raw === null ? fallback : JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function toChatSchedule(row: ChatScheduleRow): ChatSchedule {
  return {
    id: row.id,
    name: row.name,
    content: row.content,
    customCommand: row.custom_command,
    provider: row.provider,
    projectPath: row.project_path,
    sessionId: row.session_id,
    options: readJson(row.options, {}),
    recurrence: readJson(row.recurrence, null),
    timeZone: row.time_zone,
    nextRunAt: row.next_run_at,
    paused: row.paused === 1,
    lastRunAt: row.last_run_at,
    lastSessionId: row.last_session_id,
    lastError: row.last_error,
  };
}

/** Tells open pages to read their list again. It names nothing: each reads its own user's list. */
function announceChatSchedulesChanged(): void {
  const frame = JSON.stringify({ kind: 'chat_schedules_changed', timestamp: new Date().toISOString() });
  connectedClients.forEach((client) => {
    if (client.readyState !== WS_OPEN_STATE) return;
    try {
      client.send(frame);
    } catch (error) {
      console.error('[ChatSchedules] Failed to announce a change', error instanceof Error ? error.message : error);
    }
  });
}

const refuse = (message: string, code: string, statusCode = 400): AppError => new AppError(message, { code, statusCode });

const notFound = (): AppError => refuse('That schedule does not exist any more.', 'CHAT_SCHEDULE_NOT_FOUND', 404);

/** Checks what a client sent and works out the first run. */
function readValues(input: ChatScheduleInput, now: Date): ChatScheduleValues {
  const { content, customCommand } = readScheduledText(input.content, input.customCommand);
  const recurrence = readRecurrence(input.recurrence);
  const timeZone = readTimeZone(input.timeZone);

  // A run in a chat goes to that chat's own agent and folder.
  const sessionId = typeof input.sessionId === 'string' && input.sessionId ? input.sessionId : null;
  const session = sessionId ? sessionsDb.getSessionById(sessionId) : null;
  if (sessionId && !session) {
    throw refuse('That chat does not exist any more.', 'SESSION_NOT_FOUND', 404);
  }
  const provider = assertEnabledProvider(session?.provider ?? String(input.provider ?? ''));
  const projectPath = (session?.project_path ?? (typeof input.projectPath === 'string' ? input.projectPath : '')).trim();
  if (!projectPath) {
    throw refuse('projectPath is required.', 'PROJECT_PATH_REQUIRED');
  }

  let nextRunAt: Date;
  if (recurrence && recurrence.kind !== 'hours') {
    nextRunAt = nextOccurrence(recurrence, timeZone, now);
  } else {
    // Once, or the first of the hourly runs, which the others count from.
    nextRunAt = new Date(typeof input.startsAt === 'string' ? input.startsAt : NaN);
    if (Number.isNaN(nextRunAt.getTime())) {
      throw refuse('Pick when it should run.', 'INVALID_SCHEDULE_TIME');
    }
    if (nextRunAt.getTime() - now.getTime() > 366 * 24 * 60 * 60 * 1000) {
      throw refuse('That is too far in the future to schedule.', 'SCHEDULE_TOO_FAR_AHEAD');
    }
  }

  const options = input.options && typeof input.options === 'object' && !Array.isArray(input.options)
    ? input.options as Record<string, unknown>
    : {};
  // Only what a turn is run with: files are not kept for later runs.
  const { model, effort, permissionMode } = options;
  return {
    name: (typeof input.name === 'string' ? input.name : '').trim().slice(0, MAX_NAME_LENGTH),
    content,
    custom_command: customCommand,
    provider,
    project_path: projectPath,
    session_id: sessionId,
    options: JSON.stringify({ model, effort, permissionMode }),
    recurrence: recurrence ? JSON.stringify(recurrence) : null,
    time_zone: timeZone,
    next_run_at: nextRunAt.toISOString(),
  };
}

function nextRunAfter(row: ChatScheduleRow, now: Date): string | null {
  const recurrence = readJson<ChatScheduleRecurrence | null>(row.recurrence, null);
  if (!recurrence) return null;
  const anchor = row.next_run_at ? new Date(row.next_run_at) : now;
  return nextOccurrence(recurrence, row.time_zone, now, anchor).toISOString();
}

/** Whether the run before this one is still at work, or still waiting its turn. */
function isPreviousRunGoing(row: ChatScheduleRow): boolean {
  if (row.session_id) {
    return sessionDraftsDb.listQueuedMessages(row.session_id).some(({ queuedMessages }) => (
      queuedMessages.some((message) => (message as { scheduleId?: unknown } | null)?.scheduleId === row.id)
    ));
  }
  return row.last_session_id !== null && chatRunRegistry.isProcessing(row.last_session_id);
}

/**
 * Starts one run. In an existing chat it is sent as a queued message, so it
 * waits for a reply being written instead of cutting it off; otherwise it
 * opens a new chat, which shows in the sidebar like any other.
 */
async function startRun(
  row: ChatScheduleRow,
  now: Date,
  runtime: ProviderRuntimeGateway,
  sendQueue: (sessionId: string) => void,
): Promise<void> {
  const settle = (sessionId: string | null, error: string | null) => {
    chatSchedulesDb.recordRun(row.id, { at: now, sessionId, error });
    announceChatSchedulesChanged();
  };
  let sessionId: string | null = row.session_id;
  try {
    if (isPreviousRunGoing(row)) {
      settle(null, 'Skipped: the run before it was still going.');
      return;
    }
    const content = row.custom_command
      ? await customCommandsService.expandCustomCommandMessage({
        projectPath: row.project_path, commandName: row.custom_command, message: row.content,
      })
      : row.content;
    const options = readJson<Record<string, unknown>>(row.options, {});

    if (sessionId) {
      const isQueued = sessionDraftsDb.appendQueuedMessage(row.user_id, sessionId, {
        id: `schedule-${row.id}-${now.getTime()}`, scheduleId: row.id, content, options, attachments: [], separate: true,
      }, MAX_QUEUED_MESSAGES);
      settle(sessionId, isQueued ? null : 'Skipped: too many messages are already queued in that chat.');
      if (isQueued) sendQueue(sessionId);
      return;
    }

    const provider = row.provider as LLMProvider;
    ({ sessionId } = sessionsService.createAppSession(provider, row.project_path, row.name || row.content));
    if (row.name) {
      sessionsDb.updateSessionCustomName(sessionId, row.name);
    }
    providerModelsService.recordSessionSelection(provider, sessionId, options);
    // Its chat can be opened as soon as it starts, not only once it has ended.
    settle(sessionId, null);
    const result = await runDetachedChatTurn({ sessionId, userId: row.user_id, content, options }, { runtime });
    if (!result.started || result.error) {
      settle(sessionId, result.error ?? 'The chat could not be started.');
    }
  } catch (error) {
    settle(sessionId, error instanceof Error ? error.message : String(error));
  }
}

/**
 * Starts every schedule that is due. Called by the dispatcher on each poll
 * with the runtime and a way to send a chat's queue at once. Resolves when the
 * turns it started have ended, which nothing needs to wait for.
 */
export async function dispatchDueChatSchedules(
  runtime: ProviderRuntimeGateway,
  sendQueue: (sessionId: string) => void,
  now: Date = new Date(),
): Promise<number> {
  const due = chatSchedulesDb.claimDue(now, (row) => nextRunAfter(row, now));
  if (due.length === 0) return 0;
  announceChatSchedulesChanged();
  await Promise.all(due.map((row) => {
    const isTooLate = row.recurrence !== null && now.getTime() - new Date(row.next_run_at ?? now).getTime() > MAX_REPEAT_DELAY_MS;
    if (isTooLate) {
      chatSchedulesDb.recordRun(row.id, { at: now, sessionId: null, error: 'Skipped: CloudCLI was not running when it was due.' });
      announceChatSchedulesChanged();
      return undefined;
    }
    return startRun(row, now, runtime, sendQueue);
  }));
  return due.length;
}

/** What the chat-schedules routes offer: a user's repeating chats, and chats to be started once, later. */
export const chatSchedulesService = {
  list(userId: number): ChatSchedule[] {
    return chatSchedulesDb.list(userId).map(toChatSchedule);
  },

  create(userId: number, input: ChatScheduleInput, now: Date = new Date()): ChatSchedule {
    const values = readValues(input, now);
    if (chatSchedulesDb.list(userId).length >= MAX_SCHEDULES_PER_USER) {
      throw refuse(`At most ${MAX_SCHEDULES_PER_USER} schedules can be kept. Delete some first.`, 'TOO_MANY_SCHEDULES', 409);
    }
    const schedule = toChatSchedule(chatSchedulesDb.create(userId, values));
    announceChatSchedulesChanged();
    return schedule;
  },

  update(userId: number, id: string, input: ChatScheduleInput, now: Date = new Date()): ChatSchedule {
    const row = chatSchedulesDb.update(userId, id, readValues(input, now));
    if (!row) throw notFound();
    announceChatSchedulesChanged();
    return toChatSchedule(row);
  },

  /** Resuming goes on with the next run from now; runs missed while paused stay missed. */
  setPaused(userId: number, id: string, paused: boolean, now: Date = new Date()): ChatSchedule {
    const row = chatSchedulesDb.get(userId, id);
    if (!row) throw notFound();
    const isPast = row.next_run_at !== null && new Date(row.next_run_at).getTime() <= now.getTime();
    const next = !paused && isPast && row.recurrence !== null ? nextRunAfter(row, now) : row.next_run_at;
    const updated = chatSchedulesDb.setPaused(userId, id, paused, next);
    announceChatSchedulesChanged();
    return toChatSchedule(updated!);
  },

  delete(userId: number, id: string): void {
    if (!chatSchedulesDb.delete(userId, id)) throw notFound();
    announceChatSchedulesChanged();
  },

  /** Starts a run now, beside its schedule: the next one stays when it was. */
  runNow(userId: number, id: string, runtime: ProviderRuntimeGateway | null, sendQueue: (sessionId: string) => void): void {
    const row = chatSchedulesDb.get(userId, id);
    if (!row) throw notFound();
    if (!runtime) throw refuse('CloudCLI is still starting. Try again in a moment.', 'DISPATCHER_NOT_RUNNING', 503);
    void startRun(row, new Date(), runtime, sendQueue);
  },
};
