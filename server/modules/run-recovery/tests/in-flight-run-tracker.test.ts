import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  closeConnection,
  inFlightRunsDb,
  initializeDatabase,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
import { sessionsService } from '@/modules/providers/index.js';
import { initializeInFlightRunTracking, markServerShuttingDown } from '@/modules/run-recovery/index.js';
import { chatRunRegistry, runDetachedChatTurn, stopSessionTurn } from '@/modules/websocket/index.js';

/**
 * The in-flight row lifecycle: written as a chat turn starts, deleted as it
 * settles however it ended, kept while background work is held open, and
 * never deleted once the server is shutting down. Turns go through the real
 * chat gateway (runDetachedChatTurn, stopSessionTurn) with a stand-in
 * provider runtime; no agent is started.
 */

const SESSION_ID = 'tracked-session';

type Harness = {
  userId: number;
  projectPath: string;
  runtime: ReturnType<typeof createRuntime>;
};

/**
 * A provider runtime whose turns stay open until the test ends them: `finish`
 * resolves one, `fail` rejects one, and an abort (the user's stop) resolves it
 * the way a runtime does after an interrupt. Background work is whatever the
 * test says it is, and its end is announced through `endBackgroundWork`.
 */
function createRuntime() {
  const open = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
  // A turn reaches the runtime a microtask after it is registered; an end
  // that comes first is applied when it does.
  const endedEarly = new Map<string, 'finish' | 'fail'>();
  const end = (sessionId: string, how: 'finish' | 'fail') => {
    const turn = open.get(sessionId);
    if (!turn) {
      endedEarly.set(sessionId, how);
      return;
    }
    open.delete(sessionId);
    if (how === 'finish') {
      turn.resolve();
    } else {
      turn.reject(new Error('provider exploded'));
    }
  };
  const backgroundWork = new Set<string>();
  const backgroundWorkEndedListeners = new Set<(sessionId: string) => void>();
  const commands: string[] = [];

  const gateway = {
    hasRuntime: () => true,
    run: (_provider: string, command: string, options: Record<string, unknown>) => {
      commands.push(command);
      const sessionId = String(options.sessionId);
      const early = endedEarly.get(sessionId);
      endedEarly.delete(sessionId);
      if (early === 'finish') return Promise.resolve();
      if (early === 'fail') return Promise.reject(new Error('provider exploded'));
      return new Promise<void>((resolve, reject) => { open.set(sessionId, { resolve, reject }); });
    },
    abort: async (_provider: string, sessionId: string) => {
      end(sessionId, 'finish');
      return true;
    },
    hasBackgroundWork: (sessionId: string) => backgroundWork.has(sessionId),
    onBackgroundWorkEnded: (listener: (sessionId: string) => void) => {
      backgroundWorkEndedListeners.add(listener);
      return () => { backgroundWorkEndedListeners.delete(listener); };
    },
    wouldStopBackgroundWork: async () => ({ stops: false }),
    getPendingApprovalsForSession: () => [],
  };

  return {
    gateway: gateway as never,
    commands,
    finish(sessionId: string) {
      end(sessionId, 'finish');
    },
    fail(sessionId: string) {
      end(sessionId, 'fail');
    },
    holdBackgroundWork(sessionId: string) {
      backgroundWork.add(sessionId);
    },
    endBackgroundWork(sessionId: string) {
      backgroundWork.delete(sessionId);
      for (const listener of backgroundWorkEndedListeners) listener(sessionId);
    },
  };
}

async function withTracking(
  runTest: (harness: Harness) => Promise<void>,
  { settleGraceMs = 0 }: { settleGraceMs?: number } = {},
): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'in-flight-runs-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  const runtime = createRuntime();
  const stopTracking = initializeInFlightRunTracking(runtime.gateway, { settleGraceMs });
  try {
    const user = userDb.createUser('tracker', 'hash');
    sessionsDb.createAppSession(SESSION_ID, 'claude', tempDirectory, 'Tracked session');
    await runTest({ userId: Number(user.id), projectPath: tempDirectory, runtime });
  } finally {
    stopTracking();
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

/** Starts a server-side turn and returns its settling promise once the run is registered. */
function startTurn(harness: Harness, options: Record<string, unknown> = {}) {
  const turn = runDetachedChatTurn(
    { sessionId: SESSION_ID, userId: harness.userId, content: 'build the thing', options },
    { runtime: harness.runtime.gateway },
  );
  assert.equal(chatRunRegistry.isProcessing(SESSION_ID), true, 'the run is registered as the call returns');
  return turn;
}

const tick = () => new Promise((resolve) => { setImmediate(resolve); });

test('a turn records what is needed to start it again, and completing it forgets it', async () => {
  await withTracking(async (harness) => {
    const startedBefore = Date.now();
    const turn = startTurn(harness, {
      model: 'opus',
      permissionMode: 'acceptEdits',
      effort: 'high',
      toolsSettings: { allowedTools: ['Bash(git status)'] },
      // Attachments are the interrupted turn's own and are never re-sent.
      attachments: [{ path: 'shot.png', name: 'shot.png' }],
    });

    const row = inFlightRunsDb.get(SESSION_ID);
    assert.ok(row, 'a row is written as the turn starts');
    assert.equal(row.run_id, chatRunRegistry.getRun(SESSION_ID)?.runId);
    assert.equal(row.provider, 'claude');
    assert.equal(row.project_path, harness.projectPath);
    assert.equal(row.user_id, harness.userId);
    assert.equal(row.model, 'opus');
    assert.equal(row.permission_mode, 'acceptEdits');
    assert.equal(row.effort, 'high');
    assert.ok(Date.parse(row.started_at) >= startedBefore - 1000);
    assert.equal(row.resume_attempts, 0);
    assert.equal(row.last_resumed_at, null);
    const options = JSON.parse(row.options);
    assert.deepEqual(options.toolsSettings, { allowedTools: ['Bash(git status)'] });
    assert.equal('attachments' in options, false);

    harness.runtime.finish(SESSION_ID);
    await turn;
    await tick();
    assert.equal(inFlightRunsDb.get(SESSION_ID), null, 'a completed turn is no longer in flight');
  });
});

test("a user's stop forgets the turn", async () => {
  await withTracking(async (harness) => {
    const turn = startTurn(harness);
    assert.ok(inFlightRunsDb.get(SESSION_ID));

    const stopped = await stopSessionTurn({ sessionId: SESSION_ID, userId: harness.userId }, { runtime: harness.runtime.gateway });
    assert.equal(stopped.status, 'stopped');
    await turn;
    await tick();

    assert.equal(inFlightRunsDb.get(SESSION_ID), null);
  });
});

test('a turn that fails is forgotten', async () => {
  await withTracking(async (harness) => {
    const turn = startTurn(harness);
    harness.runtime.fail(SESSION_ID);
    const result = await turn;
    assert.equal(result.error, 'provider exploded');
    await tick();

    assert.equal(inFlightRunsDb.get(SESSION_ID), null);
  });
});

test('a turn the shutdown ends keeps its row for the next boot', async () => {
  await withTracking(async (harness) => {
    const turn = startTurn(harness);
    const row = inFlightRunsDb.get(SESSION_ID);

    // SIGTERM: the server marks its shutdown, then its agents die with it —
    // seen here as the same abort a user's stop sends.
    markServerShuttingDown();
    const stopped = await stopSessionTurn({ sessionId: SESSION_ID, userId: harness.userId }, { runtime: harness.runtime.gateway });
    assert.equal(stopped.status, 'stopped');
    await turn;
    await tick();

    assert.deepEqual(inFlightRunsDb.get(SESSION_ID), row, 'the row is exactly as the turn wrote it');
  });
});

test('an agent that dies just before the shutdown is marked still keeps its row', async () => {
  // The service manager signals the agents and the server together, so a
  // run can settle a moment before the server's SIGTERM handler runs.
  await withTracking(async (harness) => {
    const turn = startTurn(harness);
    harness.runtime.fail(SESSION_ID);
    await turn;
    await tick();
    assert.ok(inFlightRunsDb.get(SESSION_ID), 'not deleted during the grace');

    markServerShuttingDown();
    await new Promise((resolve) => { setTimeout(resolve, 80); });
    assert.ok(inFlightRunsDb.get(SESSION_ID), 'the shutdown within the grace keeps it');
  }, { settleGraceMs: 40 });
});

test('a settled turn is forgotten once the grace has passed', async () => {
  await withTracking(async (harness) => {
    const turn = startTurn(harness);
    harness.runtime.finish(SESSION_ID);
    await turn;
    assert.ok(inFlightRunsDb.get(SESSION_ID));
    await new Promise((resolve) => { setTimeout(resolve, 80); });
    assert.equal(inFlightRunsDb.get(SESSION_ID), null);
  }, { settleGraceMs: 40 });
});

test('a process held open for background work keeps the row until that work ends', async () => {
  await withTracking(async (harness) => {
    const turn = startTurn(harness);
    // The turn ends with a background agent still running in its process.
    harness.runtime.holdBackgroundWork(SESSION_ID);
    harness.runtime.finish(SESSION_ID);
    await turn;
    await tick();
    assert.ok(inFlightRunsDb.get(SESSION_ID), 'the held work is still in flight');

    harness.runtime.endBackgroundWork(SESSION_ID);
    await tick();
    assert.equal(inFlightRunsDb.get(SESSION_ID), null);
  });
});

test("an older turn settling never drops a newer turn's row", async () => {
  await withTracking(async (harness) => {
    const first = startTurn(harness);
    const firstRunId = inFlightRunsDb.get(SESSION_ID)?.run_id;
    // The first turn's run completes, but its runtime promise is still open
    // (a held process); the next turn starts meanwhile.
    chatRunRegistry.completeRun(SESSION_ID, { exitCode: 0 });
    const secondTurn = runDetachedChatTurn(
      { sessionId: SESSION_ID, userId: harness.userId, content: 'next', options: {} },
      { runtime: { ...(harness.runtime.gateway as object), run: () => new Promise<void>(() => {}) } as never },
    );
    void secondTurn;
    const secondRunId = inFlightRunsDb.get(SESSION_ID)?.run_id;
    assert.notEqual(secondRunId, firstRunId);

    harness.runtime.finish(SESSION_ID);
    await first;
    await tick();
    assert.equal(inFlightRunsDb.get(SESSION_ID)?.run_id, secondRunId);
  });
});

test('deleting or archiving a session forgets its in-flight row', async () => {
  await withTracking(async (harness) => {
    const turn = startTurn(harness);
    assert.ok(inFlightRunsDb.get(SESSION_ID));

    // Archiving stops the session's work on purpose; even with background
    // work still held, a restart must not bring it back.
    harness.runtime.holdBackgroundWork(SESSION_ID);
    await sessionsService.deleteOrArchiveSessionById(SESSION_ID);
    assert.equal(inFlightRunsDb.get(SESSION_ID), null);

    // The stand-in runtime is not the one the sessions service stops; end its turn here.
    harness.runtime.finish(SESSION_ID);
    await turn;
  });
});
