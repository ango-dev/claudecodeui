import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';

/**
 * Deleting or archiving a session stops what is still working in it: a
 * process held open for background work (agents, a scheduled wake-up) would
 * otherwise keep spending tokens, appending to the transcript and re-indexing
 * a session the user removed, and a turn still running is aborted the way the
 * chat's stop button aborts it.
 */

async function withIsolatedDatabase(runTest: () => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'session-delete-db-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  try {
    await runTest();
  } finally {
    closeConnection();
    chatRunRegistry.clearAll();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

/** Records what the Claude runtime is asked to stop while `runTest` runs. */
async function withRecordedClaudeRuntime(
  runTest: (calls: string[]) => Promise<void>,
): Promise<void> {
  const runtime = providerRegistry.resolveProvider('claude').runtime;
  const originalRelease = runtime.releaseHeldProcess;
  const originalAbort = runtime.abort;
  const calls: string[] = [];
  runtime.releaseHeldProcess = (id) => { calls.push(`release:${id}`); };
  runtime.abort = async (id) => { calls.push(`abort:${id}`); return true; };
  try {
    await runTest(calls);
  } finally {
    runtime.releaseHeldProcess = originalRelease;
    runtime.abort = originalAbort;
  }
}

for (const force of [true, false]) {
  const action = force ? 'deleting' : 'archiving';

  test(`${action} a session lets go of its held process and the background work in it`, { concurrency: false }, async () => {
    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('held-session', 'claude', '/tmp/delete-project');
      await withRecordedClaudeRuntime(async (calls) => {
        const result = await sessionsService.deleteOrArchiveSessionById('held-session', { force, deletedFromDisk: false });
        assert.equal(result.action, force ? 'deleted' : 'archived');
        assert.deepEqual(calls, ['release:held-session'], 'no turn is running, so only the hold is let go');
      });
    });
  });

  test(`${action} a session mid-turn aborts the turn`, { concurrency: false }, async () => {
    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('busy-session', 'claude', '/tmp/delete-project');
      const run = chatRunRegistry.startRun({
        appSessionId: 'busy-session', provider: 'claude', providerSessionId: null, connection: null, userId: null,
      });
      assert.ok(run);
      await withRecordedClaudeRuntime(async (calls) => {
        await sessionsService.deleteOrArchiveSessionById('busy-session', { force, deletedFromDisk: false });
        assert.deepEqual(calls, ['release:busy-session', 'abort:busy-session']);
        assert.equal(run.status, 'completed', 'the run ends for every watching client');
        assert.equal(chatRunRegistry.isProcessing('busy-session'), false);
      });
    });
  });
}
