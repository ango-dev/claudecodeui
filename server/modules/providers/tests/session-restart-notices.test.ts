import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  closeConnection,
  inFlightRunsDb,
  initializeDatabase,
  sessionNoticesDb,
  sessionsDb,
} from '@/modules/database/index.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';

/**
 * The notices the run-recovery module posts into a session (CloudCLI
 * restarted while it was working) read back into its history at their time,
 * and clearing a session's context forgets whatever it had in flight.
 */

const PROJECT_PATH = '/tmp/restart-notice-project';
const SESSION_ID = 'restart-notice-session';

async function withIsolatedSessions(runTest: (directory: string) => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'restart-notices-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  try {
    await runTest(tempDirectory);
  } finally {
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

/** A Claude transcript of alternating user/assistant rows, one minute apart from 00:00. */
async function indexClaudeTranscript(directory: string, texts: string[]): Promise<void> {
  const rows = texts.map((text, ordinal) => {
    const role = ordinal % 2 === 0 ? 'user' : 'assistant';
    return {
      type: role,
      uuid: `row-${ordinal}`,
      parentUuid: ordinal === 0 ? null : `row-${ordinal - 1}`,
      timestamp: new Date(Date.UTC(2026, 0, 1, 0, ordinal)).toISOString(),
      sessionId: SESSION_ID,
      cwd: PROJECT_PATH,
      message: { role, content: [{ type: 'text', text }] },
    };
  });
  const transcriptPath = path.join(directory, `${SESSION_ID}.jsonl`);
  await writeFile(transcriptPath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
  sessionsDb.createSession(
    SESSION_ID,
    'claude',
    PROJECT_PATH,
    'Restart notice conversation',
    '2026-01-01T00:00:00.000Z',
    '2026-01-01T00:10:00.000Z',
    transcriptPath,
  );
}

test('a restart notice sits in the history at its time, ahead of a resume turn in the same millisecond', { concurrency: false }, async () => {
  await withIsolatedSessions(async (directory) => {
    // The restart cut the reply at 00:01 short; the resume turn went at 00:02.
    await indexClaudeTranscript(directory, ['build it', 'working on it', 'CloudCLI restarted while you were working…', 'picking up']);
    sessionNoticesDb.add({
      sessionId: SESSION_ID,
      kind: 'restart',
      detail: { outcome: 'resumed' },
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 2)),
    });

    const history = await sessionsService.fetchHistory(SESSION_ID);
    assert.deepEqual(history.messages.map((message) => (message.restartNotice ? 'NOTICE' : message.content)), [
      'build it',
      'working on it',
      'NOTICE',
      'CloudCLI restarted while you were working…',
      'picking up',
    ]);
    const notice = history.messages[2];
    assert.deepEqual(notice.restartNotice, { outcome: 'resumed' });
    assert.equal(notice.role, 'assistant');
    assert.equal(notice.sessionId, SESSION_ID);
    assert.match(notice.content ?? '', /resumed automatically/);
    assert.equal(history.total, 5);

    // Pages are cut from the conversation with the notice in it.
    const tail = await sessionsService.fetchHistory(SESSION_ID, { limit: 3, offset: 0 });
    assert.deepEqual(tail.messages.map((message) => Boolean(message.restartNotice)), [true, false, false]);
    assert.equal(tail.hasMore, true);

    // Read again, the notice keeps its id, so a client can tell it already has it.
    const again = await sessionsService.fetchHistory(SESSION_ID);
    assert.equal(again.messages[2].id, notice.id);
  });
});

test('a notice newer than the whole transcript closes it, and an unreadable one is left out', { concurrency: false }, async () => {
  await withIsolatedSessions(async (directory) => {
    await indexClaudeTranscript(directory, ['build it', 'working on it']);
    sessionNoticesDb.add({
      sessionId: SESSION_ID,
      kind: 'restart',
      detail: { outcome: 'not_resumed', reason: 'crash_loop' },
      createdAt: new Date(Date.UTC(2026, 0, 1, 1, 0)),
    });
    sessionNoticesDb.add({ sessionId: SESSION_ID, kind: 'restart', detail: { outcome: 'exploded' }, createdAt: new Date(Date.UTC(2026, 0, 1, 1, 1)) });

    const history = await sessionsService.fetchHistory(SESSION_ID);
    assert.equal(history.messages.length, 3);
    assert.deepEqual(history.messages[2].restartNotice, { outcome: 'not_resumed', reason: 'crash_loop' });
  });
});

test('clearing the context forgets the in-flight row of the context it leaves', { concurrency: false }, async () => {
  await withIsolatedSessions(async (directory) => {
    await indexClaudeTranscript(directory, ['build it', 'done']);
    // Left by a run the busy check cannot see (a process held for a Monitor).
    inFlightRunsDb.recordStart({
      sessionId: SESSION_ID,
      runId: 'held-run',
      provider: 'claude',
      projectPath: PROJECT_PATH,
      userId: null,
      model: null,
      permissionMode: null,
      effort: null,
      options: {},
      startedAt: new Date(),
    });

    assert.deepEqual(await sessionsService.clearSessionContext(SESSION_ID), { sessionId: SESSION_ID, cleared: true });
    assert.equal(inFlightRunsDb.get(SESSION_ID), null, 'a restart must not resume it into the new context');
  });
});
