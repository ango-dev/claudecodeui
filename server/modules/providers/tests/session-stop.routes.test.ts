import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express, { type NextFunction, type Request, type Response } from 'express';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import providerRouter from '@/modules/providers/provider.routes.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import { AppError } from '@/shared/utils.js';

/**
 * The session and task stop routes plugin UIs reach as `stopSession` and
 * `stopBackgroundTask`: their parsing, and how each outcome of the shared stop
 * (the websocket module's, tested end to end there) becomes a response. The
 * signed-in user comes from a test header, as `authenticateToken` would set it.
 */

const SESSION_ID = 'stop-route-session';

type Post = (url: string, userId: number, body?: unknown) => Promise<{ status: number; body: any }>;

async function withStopRoutes(runTest: (post: Post, projectPath: string) => Promise<void>) {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'session-stop-routes-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  const app = express()
    .use(express.json())
    .use((req: Request, _res: Response, next: NextFunction) => {
      (req as Request & { user?: { id: number } }).user = { id: Number(req.header('x-test-user')) };
      next();
    })
    .use('/api/providers', providerRouter);
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof AppError) {
      res.status(error.statusCode).json({ success: false, error: { code: error.code, message: error.message, details: error.details } });
      return;
    }
    res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: String(error) } });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    await runTest(async (url, userId, body = {}) => {
      const response = await fetch(`${baseUrl}${url}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-user': String(userId) },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    }, tempDirectory);
  } finally {
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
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

/** A run of the session in progress, started by `userId`; nothing behind it in the runtime. */
const startRun = (userId: number) =>
  chatRunRegistry.startRun({ appSessionId: SESSION_ID, provider: 'codex', providerSessionId: null, connection: null, userId });

test('a running turn is stopped and answered with the app session id; the run ends aborted', async () => {
  await withStopRoutes(async (post, projectPath) => {
    sessionsDb.createAppSession(SESSION_ID, 'codex', projectPath);
    sessionsDb.assignProviderSessionId(SESSION_ID, 'codex-native-thread');
    startRun(1);

    const { status, body } = await post('/api/providers/sessions/codex-native-thread/stop', 1, { provider: 'codex' });
    assert.equal(status, 200);
    assert.deepEqual(body, { success: true, data: { status: 'stopped', sessionId: SESSION_ID } });
    assert.equal(chatRunRegistry.isProcessing(SESSION_ID), false);
  });
});

test('nothing running, unknown sessions and another user\'s run each get their own code', async () => {
  await withStopRoutes(async (post, projectPath) => {
    sessionsDb.createAppSession(SESSION_ID, 'codex', projectPath);

    const idle = await post(`/api/providers/sessions/${SESSION_ID}/stop`, 1);
    assert.equal(idle.status, 409);
    assert.equal(idle.body.error.code, 'NO_ACTIVE_RUN');
    assert.deepEqual(idle.body.error.details, { status: 'not_running', sessionId: SESSION_ID });

    const unknown = await post('/api/providers/sessions/no-such-session/stop', 1);
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.error.code, 'SESSION_NOT_FOUND');
    assert.deepEqual(unknown.body.error.details, { status: 'not_found', sessionId: null });

    const wrongAgent = await post(`/api/providers/sessions/${SESSION_ID}/stop`, 1, { provider: 'claude' });
    assert.equal(wrongAgent.status, 404);

    startRun(1);
    const foreign = await post(`/api/providers/sessions/${SESSION_ID}/stop`, 2);
    assert.equal(foreign.status, 403);
    assert.equal(foreign.body.error.code, 'SESSION_FORBIDDEN');
    assert.equal(foreign.body.error.details.status, 'forbidden');
    const foreignTask = await post(`/api/providers/sessions/${SESSION_ID}/tasks/a1/stop`, 2);
    assert.equal(foreignTask.status, 403);
    assert.equal(chatRunRegistry.isProcessing(SESSION_ID), true, 'the other user\'s run keeps going');
  });
});

test('the task stop names a task the runtime does not have, and bad input is refused', async () => {
  await withStopRoutes(async (post, projectPath) => {
    sessionsDb.createAppSession(SESSION_ID, 'codex', projectPath);

    const missing = await post(`/api/providers/sessions/${SESSION_ID}/tasks/b5xsbzu5k/stop`, 1);
    assert.equal(missing.status, 409);
    assert.equal(missing.body.error.code, 'NO_SUCH_TASK');
    assert.deepEqual(missing.body.error.details, { status: 'not_running', sessionId: SESSION_ID });

    assert.equal((await post(`/api/providers/sessions/${SESSION_ID}/tasks/${encodeURIComponent('a b')}/stop`, 1)).status, 400);
    assert.equal((await post(`/api/providers/sessions/${encodeURIComponent('bad id!')}/stop`, 1)).status, 400);
    assert.equal((await post(`/api/providers/sessions/${SESSION_ID}/stop`, 1, { provider: 'nope' })).status, 400);
  });
});
