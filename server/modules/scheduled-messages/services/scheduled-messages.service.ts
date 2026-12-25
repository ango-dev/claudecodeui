import { isBuiltInCommandName } from '@/modules/commands/index.js';
import { scheduledMessagesDb, sessionsDb } from '@/modules/database/index.js';
import type { ScheduledMessageRow } from '@/modules/database/index.js';
import { WS_OPEN_STATE, connectedClients } from '@/modules/websocket/index.js';
import { AppError } from '@/shared/utils.js';

/** How far ahead a message may be scheduled. Beyond this it is almost certainly a mistake. */
const MAX_SCHEDULE_AHEAD_MS = 365 * 24 * 60 * 60 * 1000;
const MAX_CONTENT_LENGTH = 100_000;

export type ScheduledMessage = {
  id: string;
  sessionId: string;
  content: string;
  options: Record<string, unknown>;
  scheduledFor: string;
  status: ScheduledMessageRow['status'];
  failureReason: string | null;
  /**
   * The custom command `content` invokes (`/review`), which the dispatcher
   * expands from the command's file when it sends the message; null for a
   * message sent as written.
   */
  customCommand: string | null;
  createdAt: string;
};

/**
 * The custom command a message is marked with, checked against its content:
 * a `/name` without whitespace that the content opens with, followed by
 * whitespace or the end. Null when the message is not marked. The name is
 * only a marker here: whether such a command exists is decided when it is
 * sent, from the command folders as they are then.
 */
function readCustomCommand(value: string | null | undefined, content: string): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  const name = value.trim();
  const opensContent = content.startsWith(name) && (content.length === name.length || /\s/.test(content.charAt(name.length)));
  if (!/^\/\S+$/.test(name) || !opensContent) {
    throw new AppError('customCommand must name the custom command the message starts with.', {
      code: 'INVALID_CUSTOM_COMMAND',
      statusCode: 400,
    });
  }
  return name;
}

/**
 * Refuses a message that is one of the app's built-in commands (`/clear`,
 * `/help` …): those run in an open chat, and sent later as a turn the agent
 * would only get their text. The name ends at the first whitespace, as the
 * composer reads it. Provider commands (`/compact`) and custom commands are
 * not built-ins and pass.
 */
function refuseBuiltInCommand(content: string): void {
  const firstWhitespace = content.search(/\s/);
  const commandName = firstWhitespace > 0 ? content.slice(0, firstWhitespace) : content;
  if (commandName.startsWith('/') && isBuiltInCommandName(commandName)) {
    throw new AppError(`${commandName} runs in this app, so it can't be scheduled.`, {
      code: 'COMMAND_NOT_SCHEDULABLE',
      statusCode: 400,
    });
  }
}

/**
 * Checks the text of something to be sent later, and the custom command it is
 * marked with. Used here and by chat-schedules.service, so both refuse the same.
 */
export function readScheduledText(rawContent: unknown, rawCommand: unknown): { content: string; customCommand: string | null } {
  const content = typeof rawContent === 'string' ? rawContent.trim() : '';
  if (!content) {
    throw new AppError('A scheduled message needs some text.', {
      code: 'CONTENT_REQUIRED',
      statusCode: 400,
    });
  }
  if (content.length > MAX_CONTENT_LENGTH) {
    throw new AppError('That message is too long to schedule.', {
      code: 'CONTENT_TOO_LONG',
      statusCode: 400,
    });
  }
  refuseBuiltInCommand(content);
  return { content, customCommand: readCustomCommand(typeof rawCommand === 'string' ? rawCommand : null, content) };
}

function readOptions(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    // A corrupt options blob must not stop the message from being sent.
    return {};
  }
}

/**
 * Tells every open chat socket that one session's scheduled messages changed,
 * so a composer showing that session's banner reads the list again.
 *
 * Called on every change: scheduled, cancelled, sent and failed. Without it the
 * banner was only read when the session was opened, so a message the
 * dispatcher had sent stayed on screen as still scheduled until a reload, and
 * so did one scheduled or cancelled in another tab or on another device.
 *
 * The frame names the session and nothing else. Each client reads the list
 * again through the authenticated per-user GET, so no message content travels
 * over the broadcast, and a client showing another session ignores it.
 *
 * Exported for this module's dispatcher, which sends and fails messages from a
 * timer with no request to answer. Never throws: the dispatcher calls it right
 * after claiming messages it still has to send.
 */
export function announceScheduledMessagesChanged(sessionId: string): void {
  const frame = JSON.stringify({
    kind: 'scheduled_messages_changed',
    sessionId,
    timestamp: new Date().toISOString(),
  });

  connectedClients.forEach((client) => {
    if (client.readyState !== WS_OPEN_STATE) {
      return;
    }
    try {
      client.send(frame);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[ScheduledMessages] Failed to announce a change', { sessionId, error: message });
    }
  });
}

export function toScheduledMessage(row: ScheduledMessageRow): ScheduledMessage {
  return {
    id: row.id,
    sessionId: row.session_id,
    content: row.content,
    options: readOptions(row.options),
    scheduledFor: row.scheduled_for,
    status: row.status,
    failureReason: row.failure_reason,
    customCommand: row.custom_command ?? null,
    createdAt: row.created_at,
  };
}

export const scheduledMessagesService = {
  /**
   * Records a message to send to a session later.
   *
   * The time is taken as an absolute instant, so the schedule does not move if
   * the user changes time zone — or schedules from a phone and is on a laptop
   * when it fires.
   *
   * A message marked with `customCommand` is stored as typed (`/review src`)
   * and expanded when it is sent, so the command runs against its file and
   * project as they are then, as if the user had sent it at that moment.
   */
  schedule(input: {
    userId: number;
    sessionId: string;
    content: string;
    options?: unknown;
    scheduledFor: string;
    customCommand?: string | null;
  }): ScheduledMessage {
    const { content, customCommand } = readScheduledText(input.content, input.customCommand);

    const scheduledFor = new Date(input.scheduledFor);
    if (Number.isNaN(scheduledFor.getTime())) {
      throw new AppError('scheduledFor must be an ISO timestamp.', {
        code: 'INVALID_SCHEDULE_TIME',
        statusCode: 400,
      });
    }
    if (scheduledFor.getTime() - Date.now() > MAX_SCHEDULE_AHEAD_MS) {
      throw new AppError('That is too far in the future to schedule.', {
        code: 'SCHEDULE_TOO_FAR_AHEAD',
        statusCode: 400,
      });
    }

    if (!sessionsDb.getSessionById(input.sessionId)) {
      throw new AppError(`Session "${input.sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const scheduled = toScheduledMessage(scheduledMessagesDb.create({
      userId: input.userId,
      sessionId: input.sessionId,
      content,
      options: input.options ?? {},
      scheduledFor,
      customCommand,
    }));
    announceScheduledMessagesChanged(scheduled.sessionId);
    return scheduled;
  },

  listForSession(userId: number, sessionId: string): ScheduledMessage[] {
    return scheduledMessagesDb.listForSession(userId, sessionId).map(toScheduledMessage);
  },

  listPending(userId: number): ScheduledMessage[] {
    return scheduledMessagesDb.listPendingForUser(userId).map(toScheduledMessage);
  },

  /** Cancels a pending message, or dismisses a failed one. */
  cancel(userId: number, id: string): void {
    const sessionId = scheduledMessagesDb.cancel(userId, id);
    if (!sessionId) {
      throw new AppError('That message has already been sent or cancelled.', {
        code: 'SCHEDULED_MESSAGE_NOT_PENDING',
        statusCode: 409,
      });
    }
    announceScheduledMessagesChanged(sessionId);
  },
};
