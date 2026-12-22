import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  closeConnection,
  inFlightRunsDb,
  initializeDatabase,
  notificationPreferencesDb,
  sessionDraftsDb,
  sessionNoticesDb,
  sessionsDb,
  userDb,
  userPreferencesDb,
} from '@/modules/database/index.js';
import { registerDesktopNotificationClient, unregisterDesktopNotificationClient } from '@/modules/notifications/index.js';
import {
  collectInterruptedRuns,
  initializeInFlightRunTracking,
  isAwaitingResume,
  markServerShuttingDown,
  recoverInterruptedRuns,
} from '@/modules/run-recovery/index.js';
import {
  CRASH_LOOP_WINDOW_MS,
  RESUME_PROMPT,
} from '@/modules/run-recovery/services/interrupted-run-recovery.service.js';
import { closeScheduledMessageDispatcher, initializeScheduledMessageDispatcher } from '@/modules/scheduled-messages/index.js';
import { chatRunRegistry, runDetachedChatTurn } from '@/modules/websocket/index.js';

/**
 * What happens at boot to the runs the previous server process left in
 * flight: a notice in each session, a resume turn where the user's setting
 * allows it (staggered, never two at once), the crash-loop guard, and one
 * notification per user. Resume turns go through the real chat gateway with a
 * stand-in provider runtime that records them; no agent is started, and the
 * notification is caught by a stand-in desktop client.
 */

const NOW = new Date('2026-12-15T03:00:00.000Z');

type RunCall = { command: string; options: Record<string, unknown> };

type Harness = {
  userId: number;
  projectPath: string;
  runs: RunCall[];
  runtime: never;
  notifications: Array<{ title: string; body: string }>;
};

function createRuntime(runs: RunCall[], { available = () => true }: { available?: (provider: string) => boolean } = {}) {
  return {
    hasRuntime: (provider: string) => available(provider),
    // Resumed turns stay open, as a real one would for a while.
    run: (_provider: string, command: string, options: Record<string, unknown>) => {
      runs.push({ command, options });
      return new Promise<void>(() => {});
    },
    abort: async () => true,
    hasBackgroundWork: () => false,
    onBackgroundWorkEnded: () => () => {},
    wouldStopBackgroundWork: async () => ({ stops: false }),
    getPendingApprovalsForSession: () => [],
  } as never;
}

/** A desktop app connection that records the notifications it is sent. */
function createDesktopClient(notifications: Array<{ title: string; body: string }>) {
  return {
    readyState: 1,
    OPEN: 1,
    send(raw: string) {
      const message = JSON.parse(raw) as { payload: { title: string; body: string } };
      notifications.push({ title: message.payload.title, body: message.payload.body });
    },
    close() {},
  };
}

async function withRecovery(runTest: (harness: Harness) => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'run-recovery-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  const runs: RunCall[] = [];
  const runtime = createRuntime(runs);
  const notifications: Array<{ title: string; body: string }> = [];
  const desktop = createDesktopClient(notifications);
  // The new process records its own turns from boot on, the resumes included.
  const stopTracking = initializeInFlightRunTracking(runtime, { settleGraceMs: 0 });
  try {
    const userId = Number(userDb.createUser('recovering', 'hash').id);
    notificationPreferencesDb.updatePreferences(userId, {
      ...notificationPreferencesDb.getPreferences(userId),
      channels: { inApp: false, webPush: false, desktop: true, sound: false },
    });
    registerDesktopNotificationClient({ userId, deviceId: 'test-desktop', ws: desktop as never });
    await runTest({ userId, projectPath: tempDirectory, runs, runtime, notifications });
  } finally {
    unregisterDesktopNotificationClient(desktop as never);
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

/** A session the previous process was running a turn in when it went down. */
function leaveInterrupted(
  harness: Harness,
  sessionId: string,
  {
    name = sessionId,
    provider = 'claude',
    startedAt = new Date(NOW.getTime() - 60_000),
    lastResumedAt = null,
  }: { name?: string; provider?: string; startedAt?: Date; lastResumedAt?: Date | null } = {},
): void {
  sessionsDb.createAppSession(sessionId, provider, harness.projectPath, name);
  inFlightRunsDb.recordStart({
    sessionId,
    runId: `old-run-${sessionId}`,
    provider,
    projectPath: harness.projectPath,
    userId: harness.userId,
    model: 'opus',
    permissionMode: 'acceptEdits',
    effort: 'high',
    options: { model: 'opus', permissionMode: 'acceptEdits', effort: 'high', toolsSettings: { allowedTools: ['Read'] } },
    startedAt,
  });
  if (lastResumedAt) {
    inFlightRunsDb.markResumed(sessionId, lastResumedAt);
  }
}

function noticesOf(sessionId: string): unknown[] {
  return sessionNoticesDb.listForSession(sessionId).map((row) => JSON.parse(row.detail));
}

const noWait = async () => {};

async function waitUntil(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition() && Date.now() < deadline) {
    await new Promise((resolve) => { setTimeout(resolve, 5); });
  }
  assert.ok(condition());
}

test('with the setting on, an interrupted session is told and resumed with its own settings', async () => {
  await withRecovery(async (harness) => {
    leaveInterrupted(harness, 'alpha', { name: 'Alpha' });

    const outcomes = await recoverInterruptedRuns(collectInterruptedRuns(), { runtime: harness.runtime, wait: noWait, now: () => NOW });

    assert.deepEqual(outcomes.map((outcome) => [outcome.sessionId, outcome.notice]), [['alpha', { outcome: 'resumed' }]]);
    assert.equal(harness.runs.length, 1);
    assert.equal(harness.runs[0].command, RESUME_PROMPT);
    assert.equal(harness.runs[0].options.model, 'opus');
    assert.equal(harness.runs[0].options.permissionMode, 'acceptEdits');
    assert.equal(harness.runs[0].options.effort, 'high');
    assert.deepEqual(harness.runs[0].options.toolsSettings, { allowedTools: ['Read'] });
    assert.equal(harness.runs[0].options.cwd, harness.projectPath);
    assert.equal(chatRunRegistry.isProcessing('alpha'), true, 'the resume runs server-side with no browser attached');

    assert.deepEqual(noticesOf('alpha'), [{ outcome: 'resumed' }]);
    assert.equal(sessionNoticesDb.listForSession('alpha')[0].created_at, NOW.toISOString());

    // The resume is a turn in flight of its own, and carries the guard.
    const row = inFlightRunsDb.get('alpha');
    assert.equal(row?.run_id, chatRunRegistry.getRun('alpha')?.runId);
    assert.equal(row?.resume_attempts, 1);
    assert.equal(row?.last_resumed_at, NOW.toISOString());
  });
});

test('with the setting off, the session is told but not resumed', async () => {
  await withRecovery(async (harness) => {
    userPreferencesDb.savePreferences(harness.userId, { uiPreferences: { resumeInterruptedSessions: false } });
    leaveInterrupted(harness, 'alpha');

    const outcomes = await recoverInterruptedRuns(collectInterruptedRuns(), { runtime: harness.runtime, wait: noWait, now: () => NOW });

    assert.deepEqual(outcomes.map((outcome) => outcome.notice), [{ outcome: 'not_resumed', reason: 'disabled' }]);
    assert.equal(harness.runs.length, 0);
    assert.equal(chatRunRegistry.isProcessing('alpha'), false);
    assert.deepEqual(noticesOf('alpha'), [{ outcome: 'not_resumed', reason: 'disabled' }]);
    assert.equal(inFlightRunsDb.get('alpha'), null, 'nothing is left for the next boot');
  });
});

test('a session the server went down again soon after resuming is not resumed a second time', async () => {
  await withRecovery(async (harness) => {
    // Resumed ten minutes ago, and the server died again: its work may be the cause.
    leaveInterrupted(harness, 'looping', { name: 'Looping', lastResumedAt: new Date(NOW.getTime() - 10 * 60_000) });
    // Resumed long enough ago that this restart is no longer pinned on it.
    leaveInterrupted(harness, 'settled', { name: 'Settled', lastResumedAt: new Date(NOW.getTime() - CRASH_LOOP_WINDOW_MS - 60_000) });

    const outcomes = await recoverInterruptedRuns(collectInterruptedRuns(), { runtime: harness.runtime, wait: noWait, now: () => NOW });

    const bySession = new Map(outcomes.map((outcome) => [outcome.sessionId, outcome.notice]));
    assert.deepEqual(bySession.get('looping'), { outcome: 'not_resumed', reason: 'crash_loop' });
    assert.deepEqual(bySession.get('settled'), { outcome: 'resumed' });
    assert.equal(harness.runs.length, 1);
    assert.equal(chatRunRegistry.isProcessing('looping'), false);
    assert.deepEqual(noticesOf('looping'), [{ outcome: 'not_resumed', reason: 'crash_loop' }]);
    assert.equal(inFlightRunsDb.get('looping'), null);
    assert.equal(inFlightRunsDb.get('settled')?.resume_attempts, 2);
  });
});

test('a resumed session that is interrupted again within the window is left stopped at the next boot', async () => {
  await withRecovery(async (harness) => {
    leaveInterrupted(harness, 'alpha');
    await recoverInterruptedRuns(collectInterruptedRuns(), { runtime: harness.runtime, wait: noWait, now: () => NOW });
    assert.equal(harness.runs.length, 1);

    // The server is killed again 20 minutes later, mid-resume: the row the
    // resumed turn wrote is what the next process finds.
    chatRunRegistry.clearAll();
    const nextBoot = new Date(NOW.getTime() + 20 * 60_000);
    const outcomes = await recoverInterruptedRuns(collectInterruptedRuns(), { runtime: harness.runtime, wait: noWait, now: () => nextBoot });

    assert.deepEqual(outcomes.map((outcome) => outcome.notice), [{ outcome: 'not_resumed', reason: 'crash_loop' }]);
    assert.equal(harness.runs.length, 1, 'not resumed a second time');
  });
});

test('resumes go one at a time, a stagger apart, oldest first', async () => {
  await withRecovery(async (harness) => {
    leaveInterrupted(harness, 'third', { startedAt: new Date(NOW.getTime() - 10_000) });
    leaveInterrupted(harness, 'first', { startedAt: new Date(NOW.getTime() - 30_000) });
    leaveInterrupted(harness, 'second', { startedAt: new Date(NOW.getTime() - 20_000) });

    const waits: Array<{ ms: number; runsSoFar: number }> = [];
    const outcomes = await recoverInterruptedRuns(collectInterruptedRuns(), {
      runtime: harness.runtime,
      staggerMs: 7_000,
      wait: async (ms) => { waits.push({ ms, runsSoFar: harness.runs.length }); },
      now: () => NOW,
    });

    assert.deepEqual(outcomes.map((outcome) => outcome.sessionId), ['first', 'second', 'third']);
    assert.deepEqual(harness.runs.map((run) => run.options.sessionId), ['first', 'second', 'third']);
    // Never two at once: each wait comes after exactly one more resume started.
    assert.deepEqual(waits, [{ ms: 7_000, runsSoFar: 1 }, { ms: 7_000, runsSoFar: 2 }]);
  });
});

test('resumes wait for the network, and a queued message in the session waits behind them', async () => {
  await withRecovery(async (harness) => {
    leaveInterrupted(harness, 'alpha');
    sessionDraftsDb.appendQueuedMessage(harness.userId, 'alpha', { id: 'q1', content: 'then this', attachments: [] }, 10);
    let networkUp = () => {};
    const networkReady = new Promise<void>((resolve) => { networkUp = resolve; });

    const recovery = recoverInterruptedRuns(collectInterruptedRuns(), { runtime: harness.runtime, wait: noWait, now: () => NOW, networkReady });
    await waitUntil(() => isAwaitingResume('alpha'));
    assert.equal(harness.runs.length, 0, 'no turn is started without a network');
    assert.equal(inFlightRunsDb.get('alpha')?.run_id, 'old-run-alpha', 'a restart meanwhile still finds it interrupted');
    // Its first pass sends what was queued when the server went down.
    initializeScheduledMessageDispatcher(harness.runtime);
    try {
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      assert.equal(harness.runs.length, 0, 'the queued message does not take its place');

      networkUp();
      assert.deepEqual((await recovery).map((outcome) => outcome.notice), [{ outcome: 'resumed' }]);
      assert.deepEqual(harness.runs.map((run) => run.command), [RESUME_PROMPT]);
      assert.equal(isAwaitingResume('alpha'), false);
    } finally {
      closeScheduledMessageDispatcher();
    }
  });
});

test('a shutdown while waiting for the network keeps the session for the next boot', async () => {
  await withRecovery(async (harness) => {
    leaveInterrupted(harness, 'alpha');
    const networkReady = Promise.resolve().then(() => markServerShuttingDown());

    await recoverInterruptedRuns(collectInterruptedRuns(), { runtime: harness.runtime, wait: noWait, now: () => NOW, networkReady });

    assert.equal(harness.runs.length, 0);
    assert.equal(inFlightRunsDb.get('alpha')?.last_resumed_at, null);
    assert.equal(isAwaitingResume('alpha'), false);
  });
});

test('a shutdown during the stagger stops the resumes and keeps the rest for the next boot', async () => {
  await withRecovery(async (harness) => {
    leaveInterrupted(harness, 'first', { startedAt: new Date(NOW.getTime() - 30_000) });
    leaveInterrupted(harness, 'second', { startedAt: new Date(NOW.getTime() - 20_000) });

    await recoverInterruptedRuns(collectInterruptedRuns(), {
      runtime: harness.runtime,
      wait: async () => { markServerShuttingDown(); },
      now: () => NOW,
    });

    assert.equal(harness.runs.length, 1);
    assert.equal(inFlightRunsDb.get('second')?.run_id, 'old-run-second');
    assert.equal(inFlightRunsDb.get('second')?.last_resumed_at, null);
  });
});

test('a session that started again before its resume is not resumed on top of it', async () => {
  await withRecovery(async (harness) => {
    leaveInterrupted(harness, 'first', { startedAt: new Date(NOW.getTime() - 30_000) });
    leaveInterrupted(harness, 'busy', { startedAt: new Date(NOW.getTime() - 20_000) });
    const interrupted = collectInterruptedRuns();

    const outcomes = await recoverInterruptedRuns(interrupted, {
      runtime: harness.runtime,
      // While the first resume staggers, the user opens the other session and sends a message.
      wait: async () => {
        void runDetachedChatTurn({ sessionId: 'busy', userId: harness.userId, content: 'carry on', options: {} }, { runtime: harness.runtime });
      },
      now: () => NOW,
    });

    assert.deepEqual(outcomes.map((outcome) => [outcome.sessionId, outcome.notice]), [
      ['first', { outcome: 'resumed' }],
      ['busy', { outcome: 'not_resumed', reason: 'continued' }],
    ]);
    assert.deepEqual(harness.runs.map((run) => run.command), [RESUME_PROMPT, 'carry on']);
  });
});

test("a session whose agent is not available is told so and not resumed", async () => {
  await withRecovery(async (harness) => {
    leaveInterrupted(harness, 'old-cursor', { provider: 'cursor' });

    const outcomes = await recoverInterruptedRuns(collectInterruptedRuns(), { runtime: harness.runtime, wait: noWait, now: () => NOW });

    assert.deepEqual(outcomes.map((outcome) => outcome.notice), [{ outcome: 'not_resumed', reason: 'unavailable' }]);
    assert.equal(harness.runs.length, 0);
    assert.equal(inFlightRunsDb.get('old-cursor'), null);
  });
});

test('each user gets one notification naming what was resumed and what was not', async () => {
  await withRecovery(async (harness) => {
    leaveInterrupted(harness, 'alpha', { name: 'Alpha work', startedAt: new Date(NOW.getTime() - 30_000) });
    leaveInterrupted(harness, 'beta', { name: 'Beta work', startedAt: new Date(NOW.getTime() - 20_000) });
    leaveInterrupted(harness, 'gamma', {
      name: 'Gamma work',
      startedAt: new Date(NOW.getTime() - 10_000),
      lastResumedAt: new Date(NOW.getTime() - 5 * 60_000),
    });

    await recoverInterruptedRuns(collectInterruptedRuns(), { runtime: harness.runtime, wait: noWait, now: () => NOW });

    assert.deepEqual(harness.notifications, [{
      title: 'CloudCLI',
      body: 'System: CloudCLI restarted — resumed 2 sessions. Not resumed: "Gamma work" (it had been resumed shortly before this restart)',
    }]);
  });
});

test('the notification follows the "Run stopped" event preference', async () => {
  await withRecovery(async (harness) => {
    const preferences = notificationPreferencesDb.getPreferences(harness.userId);
    notificationPreferencesDb.updatePreferences(harness.userId, { ...preferences, events: { ...preferences.events, stop: false } });
    leaveInterrupted(harness, 'alpha');

    await recoverInterruptedRuns(collectInterruptedRuns(), { runtime: harness.runtime, wait: noWait, now: () => NOW });

    assert.equal(harness.runs.length, 1, 'the session is still resumed');
    assert.deepEqual(harness.notifications, []);
  });
});

test('nothing interrupted means no notice and no notification', async () => {
  await withRecovery(async (harness) => {
    sessionsDb.createAppSession('idle', 'claude', harness.projectPath, 'Idle');
    const outcomes = await recoverInterruptedRuns(collectInterruptedRuns(), { runtime: harness.runtime, wait: noWait, now: () => NOW });
    assert.deepEqual(outcomes, []);
    assert.deepEqual(harness.notifications, []);
    assert.deepEqual(noticesOf('idle'), []);
  });
});

test('what the previous server left running is stopped before any notice or resume, for every interrupted session', async () => {
  await withRecovery(async (harness) => {
    userPreferencesDb.savePreferences(harness.userId, { uiPreferences: { resumeInterruptedSessions: true } });
    leaveInterrupted(harness, 'resumed', { startedAt: new Date(NOW.getTime() - 20_000) });
    leaveInterrupted(harness, 'looping', { startedAt: new Date(NOW.getTime() - 10_000), lastResumedAt: new Date(NOW.getTime() - 60_000) });

    const stops: Array<{ sessionIds: string[]; runsSoFar: number; notices: number }> = [];
    await recoverInterruptedRuns(collectInterruptedRuns(), {
      runtime: harness.runtime,
      wait: noWait,
      now: () => NOW,
      stopLeftovers: async (sessionIds) => {
        stops.push({ sessionIds, runsSoFar: harness.runs.length, notices: noticesOf('resumed').length + noticesOf('looping').length });
      },
    });

    // The crash-looping session is left stopped, so its leftovers must go too.
    assert.deepEqual(stops, [{ sessionIds: ['resumed', 'looping'], runsSoFar: 0, notices: 0 }]);
    assert.equal(harness.runs.length, 1);
  });
});

test('a failure to stop leftovers does not stop the recovery', async () => {
  await withRecovery(async (harness) => {
    leaveInterrupted(harness, 'alpha');

    const outcomes = await recoverInterruptedRuns(collectInterruptedRuns(), {
      runtime: harness.runtime,
      wait: noWait,
      now: () => NOW,
      stopLeftovers: async () => { throw new Error('proc unreadable'); },
    });

    assert.deepEqual(outcomes.map((outcome) => outcome.notice), [{ outcome: 'resumed' }]);
  });
});
