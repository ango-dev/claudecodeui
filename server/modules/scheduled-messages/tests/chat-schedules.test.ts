import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionDraftsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { nextOccurrence, readRecurrence } from '@/modules/scheduled-messages/services/chat-schedule-recurrence.service.js';
import { chatSchedulesService, dispatchDueChatSchedules } from '@/modules/scheduled-messages/services/chat-schedules.service.js';
import type { ChatScheduleInput } from '@/modules/scheduled-messages/services/chat-schedules.service.js';
import { chatRunRegistry, connectedClients } from '@/modules/websocket/index.js';

/**
 * Chats that start on a schedule: when the next run is, and what a run does.
 */

const NOW = new Date('2026-12-25T10:00:00Z');
const HOUR = 60 * 60 * 1000;
const later = (ms: number) => new Date(NOW.getTime() + ms);

const next = (recurrence: unknown, timeZone: string, after: string) => (
  nextOccurrence(readRecurrence(recurrence)!, timeZone, new Date(after)).toISOString()
);

test('a time of day stays the same on the wall clock through daylight saving', () => {
  const daily = { kind: 'week', days: [0, 1, 2, 3, 4, 5, 6], time: '09:00' };
  // Los Angeles springs forward on 2027-03-14.
  assert.equal(next(daily, 'America/Los_Angeles', '2027-03-13T18:00:00Z'), '2027-03-14T16:00:00.000Z');
  assert.equal(next(daily, 'America/Los_Angeles', '2027-03-13T16:00:00Z'), '2027-03-13T17:00:00.000Z');
  assert.equal(next(daily, 'Asia/Kolkata', '2026-12-25T00:00:00Z'), '2026-12-25T03:30:00.000Z');
  // 02:30 does not exist that night: it runs once, an hour later on the clock.
  const early = { ...daily, time: '02:30' };
  assert.equal(next(early, 'America/Los_Angeles', '2027-03-14T00:00:00Z'), '2027-03-14T10:30:00.000Z');
  // 01:30 happens twice in autumn: once is enough.
  const twice = { ...daily, time: '01:30' };
  assert.equal(next(twice, 'America/Los_Angeles', '2027-11-07T00:00:00Z'), '2027-11-07T08:30:00.000Z');
  assert.equal(next(twice, 'America/Los_Angeles', '2027-11-07T08:30:00Z'), '2027-11-08T09:30:00.000Z');
});

test('weekdays, months without the day, and an hourly rhythm that does not drift', () => {
  assert.equal(next({ kind: 'week', days: [1, 2, 3, 4, 5], time: '09:00' }, 'UTC', '2026-12-25T10:00:00Z'), '2026-12-28T09:00:00.000Z');
  assert.equal(next({ kind: 'month', day: 31, time: '08:00' }, 'UTC', '2027-01-31T09:00:00Z'), '2027-02-28T08:00:00.000Z');
  assert.equal(next({ kind: 'month', day: 31, time: '08:00' }, 'UTC', '2027-02-28T09:00:00Z'), '2027-03-31T08:00:00.000Z');
  assert.equal(
    nextOccurrence({ kind: 'hours', every: 6 }, 'UTC', new Date('2026-12-25T13:10:00Z'), new Date('2026-12-25T00:15:00Z')).toISOString(),
    '2026-12-25T18:15:00.000Z',
  );
  for (const wrong of [{ kind: 'hours', every: 0 }, { kind: 'week', days: [], time: '09:00' }, { kind: 'week', days: [7], time: '09:00' }, { kind: 'month', day: 3, time: '9:00' }, { kind: 'year' }, 'daily']) {
    assert.throws(() => readRecurrence(wrong), { code: 'INVALID_RECURRENCE' });
  }
});

type RunCall = { sessionId: string; command: string; options: Record<string, unknown> };

async function withSchedules(runTest: (context: {
  userId: number;
  projectPath: string;
  runs: RunCall[];
  queues: string[];
  dispatch: (now: Date) => Promise<number>;
  create: (input?: Partial<ChatScheduleInput>) => ReturnType<typeof chatSchedulesService.create>;
  runtime: never;
  /** Makes the runs started from now on stay open until the returned function is called. */
  holdRuns: () => () => void;
}) => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const projectPath = await mkdtemp(path.join(tmpdir(), 'chat-schedules-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(projectPath, 'auth.db');
  await initializeDatabase();
  const runs: RunCall[] = [];
  const queues: string[] = [];
  let hold: Promise<void> | null = null;
  const runtime = {
    hasRuntime: () => true,
    hasBackgroundWork: () => false,
    run: async (_provider: string, command: string, options: Record<string, unknown>) => {
      runs.push({ sessionId: String(options.sessionId), command, options });
      await hold;
    },
  } as never;
  try {
    const userId = Number(userDb.createUser('scheduler', 'hash').id);
    await runTest({
      userId, projectPath, runs, queues, runtime,
      dispatch: (now) => dispatchDueChatSchedules(runtime, (sessionId) => { queues.push(sessionId); }, now),
      create: (input = {}) => chatSchedulesService.create(userId, {
        content: 'check the build', provider: 'claude', projectPath, timeZone: 'UTC', startsAt: later(HOUR).toISOString(),
        options: { model: 'opus', permissionMode: 'plan', attachments: ['x'] }, ...input,
      } as ChatScheduleInput, NOW),
      holdRuns: () => {
        let release = () => {};
        hold = new Promise((resolve) => { release = resolve; });
        return release;
      },
    });
  } finally {
    chatRunRegistry.clearAll();
    connectedClients.clear();
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(projectPath, { recursive: true, force: true });
  }
}

test('a one-time schedule starts a new chat when it is due, once', async () => {
  await withSchedules(async ({ userId, projectPath, runs, dispatch, create }) => {
    create({ name: 'Morning check' });
    assert.equal(await dispatch(later(HOUR - 1)), 0);
    assert.equal(await dispatch(later(HOUR)), 1);
    assert.equal(await dispatch(later(2 * HOUR)), 0);

    assert.equal(runs.length, 1);
    assert.equal(runs[0].command, 'check the build');
    assert.equal(runs[0].options.model, 'opus');
    assert.equal(runs[0].options.permissionMode, 'plan');
    const [schedule] = chatSchedulesService.list(userId);
    assert.equal(schedule.nextRunAt, null);
    assert.equal(schedule.lastError, null);
    const session = sessionsDb.getSessionById(schedule.lastSessionId!);
    assert.deepEqual([session?.custom_name, session?.project_path, session?.provider], ['Morning check', projectPath, 'claude']);
  });
});

test('a repeating one opens a chat of its own each time and moves on', async () => {
  await withSchedules(async ({ userId, runs, dispatch, create }) => {
    const { nextRunAt } = create({ recurrence: { kind: 'week', days: [0, 1, 2, 3, 4, 5, 6], time: '09:00' } });
    assert.equal(nextRunAt, '2026-12-26T09:00:00.000Z');
    await dispatch(new Date('2026-12-26T09:00:10Z'));
    await dispatch(new Date('2026-12-27T09:00:10Z'));
    assert.equal(new Set(runs.map(({ sessionId }) => sessionId)).size, 2);
    assert.equal(chatSchedulesService.list(userId)[0].nextRunAt, '2026-12-28T09:00:00.000Z');
  });
});

test('after CloudCLI was down: a repeat goes if it is not long past, a one-time run always does', async () => {
  await withSchedules(async ({ userId, runs, dispatch, create }) => {
    create({ content: 'once' });
    create({ content: 'daily', recurrence: { kind: 'week', days: [6], time: '09:00' } });
    await dispatch(new Date('2026-12-26T15:00:00Z'));
    assert.deepEqual(runs.map(({ command }) => command), ['once']);
    const daily = chatSchedulesService.list(userId).find(({ content }) => content === 'daily');
    assert.match(daily?.lastError ?? '', /not running/);
    assert.equal(daily?.nextRunAt, '2027-01-02T09:00:00.000Z');

    await dispatch(new Date('2027-01-02T10:30:00Z'));
    assert.deepEqual(runs.map(({ command }) => command), ['once', 'daily']);
  });
});

test('a run is skipped while the one before it is still going', async () => {
  await withSchedules(async ({ userId, runs, dispatch, create, holdRuns }) => {
    create({ recurrence: { kind: 'hours', every: 1 } });
    const release = holdRuns();
    const first = dispatch(later(HOUR));
    while (runs.length === 0) await new Promise((resolve) => { setImmediate(resolve); });
    const chat = chatSchedulesService.list(userId)[0].lastSessionId;
    await dispatch(later(2 * HOUR));
    const [schedule] = chatSchedulesService.list(userId);
    assert.equal(runs.length, 1);
    assert.match(schedule.lastError ?? '', /still going/);
    assert.equal(schedule.lastSessionId, chat, 'its chat can still be opened');
    release();
    await first;
    await dispatch(later(3 * HOUR));
    assert.equal(runs.length, 2);
  });
});

test('in an existing chat a run waits in its queue, and never twice', async () => {
  await withSchedules(async ({ userId, projectPath, runs, queues, dispatch, create }) => {
    sessionsDb.createAppSession('chat-1', 'codex', projectPath, 'A chat');
    const schedule = create({ sessionId: 'chat-1', provider: 'claude', recurrence: { kind: 'hours', every: 1 } });
    assert.equal(schedule.provider, 'codex', 'the chat\'s own agent');
    await dispatch(later(HOUR));
    await dispatch(later(2 * HOUR));
    const queue = sessionDraftsDb.listQueuedMessages('chat-1')[0].queuedMessages as Array<{ content: string; separate: boolean }>;
    assert.deepEqual(queue.map(({ content, separate }) => [content, separate]), [['check the build', true]]);
    assert.deepEqual([queues, runs.length], [['chat-1'], 0]);
    assert.match(chatSchedulesService.list(userId)[0].lastError ?? '', /still going/);
    sessionsDb.deleteSessionById('chat-1');
    assert.equal(chatSchedulesService.list(userId).length, 0, 'gone with its chat');
  });
});

test('pausing, resuming, running now, editing and deleting', async () => {
  await withSchedules(async ({ userId, runs, dispatch, create, runtime }) => {
    const { id } = create({ recurrence: { kind: 'hours', every: 2 } });
    chatSchedulesService.setPaused(userId, id, true, NOW);
    assert.equal(await dispatch(later(5 * HOUR)), 0);
    // Runs missed while paused stay missed; the rhythm is kept.
    assert.equal(chatSchedulesService.setPaused(userId, id, false, later(5.5 * HOUR)).nextRunAt, later(7 * HOUR).toISOString());

    chatSchedulesService.runNow(userId, id, runtime, () => {});
    while (runs.length === 0) await new Promise((resolve) => { setImmediate(resolve); });
    assert.equal(chatSchedulesService.list(userId)[0].nextRunAt, later(7 * HOUR).toISOString());

    const edited = chatSchedulesService.update(userId, id, {
      content: 'new text', provider: 'claude', projectPath: '/p', timeZone: 'Europe/Paris', recurrence: { kind: 'month', day: 1, time: '08:00' },
    } as ChatScheduleInput, NOW);
    assert.deepEqual([edited.content, edited.nextRunAt], ['new text', '2027-01-01T07:00:00.000Z']);

    const stranger = Number(userDb.createUser('someone', 'hash').id);
    assert.throws(() => chatSchedulesService.delete(stranger, id), { code: 'CHAT_SCHEDULE_NOT_FOUND' });
    chatSchedulesService.delete(userId, id);
    assert.deepEqual(chatSchedulesService.list(userId), []);
  });
});

test('what cannot be scheduled is refused', async () => {
  await withSchedules(async ({ create }) => {
    assert.throws(() => create({ content: '  ' }), { code: 'CONTENT_REQUIRED' });
    assert.throws(() => create({ content: '/clear' }), { code: 'COMMAND_NOT_SCHEDULABLE' });
    assert.throws(() => create({ startsAt: undefined }), { code: 'INVALID_SCHEDULE_TIME' });
    assert.throws(() => create({ timeZone: 'Mars/Base' }), { code: 'INVALID_TIME_ZONE' });
    assert.throws(() => create({ projectPath: '' }), { code: 'PROJECT_PATH_REQUIRED' });
    assert.throws(() => create({ provider: 'cursor' }));
    assert.throws(() => create({ sessionId: 'nope' }), { code: 'SESSION_NOT_FOUND' });
  });
});
