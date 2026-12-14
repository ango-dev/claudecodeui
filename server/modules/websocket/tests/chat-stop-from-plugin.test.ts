import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { closeConnection, initializeDatabase, sessionsDb, userDb } from '@/modules/database/index.js';
import { providerRuntimeService } from '@/modules/providers/index.js';
import {
  handleChatConnection,
  stopSessionBackgroundTask,
  stopSessionTurn,
} from '@/modules/websocket/services/chat-websocket.service.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';

/**
 * The plugin API's stop (stopSessionTurn behind `POST /api/providers/sessions/:id/stop`,
 * which plugin UIs reach as `stopSession`) must end a running turn exactly as
 * the chat's Stop button (`chat.abort`) does: the chat watching the session
 * gets the same frames — one aborted `complete`, no error — and the turn is
 * interrupted in the CLI. Driven end to end through the chat gateway and the
 * real provider runtime (as the route wires it) against the fake
 * `codex app-server`. The route's HTTP translation is covered in the
 * providers module (session-stop.routes.test.ts).
 */

const SESSION_ID = 'codex-plugin-stop';
const THREAD_ID = 'codex-thread-plugin-stop';
const FIXTURE_PATH = fileURLToPath(new URL('../../providers/tests/fixtures/fake-codex-app-server.ts', import.meta.url));
const TSX_LOADER = import.meta.resolve('tsx/esm');

type Frame = Record<string, any>;

function createFakeSocket() {
  const socket = new EventEmitter() as EventEmitter & {
    readyState: number;
    frames: Frame[];
    send: (data: string) => void;
  };
  socket.readyState = 1;
  socket.frames = [];
  socket.send = (data: string) => {
    const frame = JSON.parse(data) as Frame;
    socket.frames.push(frame);
    socket.emit('frame', frame);
  };
  return socket;
}

type FakeSocket = ReturnType<typeof createFakeSocket>;

const findEnvKey = (name: string) =>
  Object.keys(process.env).find((key) => key.toLowerCase() === name.toLowerCase()) || name;

const waitForFrame = (socket: FakeSocket, matches: (frame: Frame) => boolean, timeoutMs = 15_000) =>
  new Promise<Frame>((resolve, reject) => {
    const existing = socket.frames.find(matches);
    if (existing) {
      resolve(existing);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onFrame = (frame: Frame) => {
      if (matches(frame)) {
        clearTimeout(timer);
        socket.off('frame', onFrame);
        resolve(frame);
      }
    };
    timer = setTimeout(() => {
      socket.off('frame', onFrame);
      reject(new Error(`No matching frame within ${timeoutMs} ms.`));
    }, timeoutMs);
    socket.on('frame', onFrame);
  });

const sendFrame = (socket: FakeSocket, payload: Frame) =>
  socket.emit('message', Buffer.from(JSON.stringify(payload)));

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForSettledRun() {
  const deadline = Date.now() + 15_000;
  while (chatRunRegistry.isProcessing(SESSION_ID) && Date.now() < deadline) {
    await delay(20);
  }
  await delay(300);
}

type Gateway = {
  socket: FakeSocket;
  ownerId: number;
  otherUserId: number;
  /** What the stop route does for a request by `userId`. */
  stop: (sessionId: string, userId: number, provider?: 'claude' | 'codex') => ReturnType<typeof stopSessionTurn>;
  stopTask: (sessionId: string, taskId: string, userId: number) => ReturnType<typeof stopSessionBackgroundTask>;
  readLog: () => Promise<Frame[]>;
};

/**
 * A chat gateway on a temp database, with a fake `codex` first on PATH whose
 * turn never ends until it is interrupted. The chat socket is the owner's.
 */
async function withStopGateway(runTest: (gateway: Gateway) => Promise<void>) {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'chat-stop-from-plugin-'));
  const binDir = path.join(tempRoot, 'bin');
  const projectDir = path.join(tempRoot, 'project');
  const logPath = path.join(tempRoot, 'app-server.log');
  await Promise.all([mkdir(binDir), mkdir(projectDir)]);
  if (process.platform === 'win32') {
    await writeFile(
      path.join(binDir, 'codex.cmd'),
      `@echo off\r\nif "%1"=="--version" (echo codex-cli 99.0.0& exit /b 0)\r\n"${process.execPath}" --import "${TSX_LOADER}" "${FIXTURE_PATH}" %*\r\n`,
    );
  } else {
    await writeFile(
      path.join(binDir, 'codex'),
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 99.0.0"; exit 0; fi\nexec "${process.execPath}" --import "${TSX_LOADER}" "${FIXTURE_PATH}" "$@"\n`,
    );
    await chmod(path.join(binDir, 'codex'), 0o755);
  }

  const pathKey = findEnvKey('PATH');
  const pathExtKey = findEnvKey('PATHEXT');
  const saved: Record<string, string | undefined> = {
    [pathKey]: process.env[pathKey],
    [pathExtKey]: process.env[pathExtKey],
    HOME: process.env.HOME,
    DATABASE_PATH: process.env.DATABASE_PATH,
    FAKE_CODEX_SCENARIO: process.env.FAKE_CODEX_SCENARIO,
    FAKE_CODEX_LOG: process.env.FAKE_CODEX_LOG,
  };
  process.env[pathKey] = `${binDir}${path.delimiter}${saved[pathKey] || ''}`;
  if (process.platform === 'win32' && !saved[pathExtKey]?.toUpperCase().includes('.CMD')) {
    process.env[pathExtKey] = `.COM;.EXE;.BAT;.CMD${saved[pathExtKey] ? `;${saved[pathExtKey]}` : ''}`;
  }
  process.env.HOME = tempRoot;
  process.env.FAKE_CODEX_SCENARIO = JSON.stringify({ threadId: THREAD_ID, steps: [{ type: 'hang' }] });
  process.env.FAKE_CODEX_LOG = logPath;

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempRoot, 'auth.db');
  await initializeDatabase();

  try {
    sessionsDb.createAppSession(SESSION_ID, 'codex', projectDir);
    // Real users: the runtime's notifications read the owner's preferences.
    const ownerId = Number(userDb.createUser('stop-owner', 'x').id);
    const otherUserId = Number(userDb.createUser('stop-other', 'x').id);
    const socket = createFakeSocket();
    handleChatConnection(socket as never, { user: { id: ownerId } } as never, { runtime: providerRuntimeService });

    await runTest({
      socket,
      ownerId,
      otherUserId,
      stop: (sessionId, userId, provider) =>
        stopSessionTurn({ sessionId, provider, userId }, { runtime: providerRuntimeService }),
      stopTask: (sessionId, taskId, userId) =>
        stopSessionBackgroundTask({ sessionId, taskId, userId }, { runtime: providerRuntimeService }),
      readLog: async () => {
        try {
          return (await readFile(logPath, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Frame);
        } catch {
          return [];
        }
      },
    });
  } finally {
    await providerRuntimeService.abort('codex', SESSION_ID).catch(() => false);
    connectedClients.clear();
    chatRunRegistry.clearAll();
    closeConnection();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await rm(tempRoot, { recursive: true, force: true });
  }
}

/** Starts a turn from the chat and waits until the CLI is working on it. */
async function startTurn(gateway: Gateway) {
  sendFrame(gateway.socket, { type: 'chat.send', sessionId: SESSION_ID, content: 'Work on it', options: { model: 'gpt-6.2-sol' } });
  await waitForFrame(gateway.socket, (frame) => frame.kind === 'text' && frame.role === 'user' && frame.isTurnPrompt);
  const deadline = Date.now() + 15_000;
  while (!(await gateway.readLog()).some((line) => line.method === 'turn/start') && Date.now() < deadline) {
    await delay(20);
  }
  await delay(100);
  assert.equal(chatRunRegistry.isProcessing(SESSION_ID), true, 'the turn is running');
}

/** What the chat saw of the run, without the values that differ between any two runs. */
const shape = (frames: Frame[]) => frames
  .filter((frame) => frame.kind !== 'loading_progress' && frame.kind !== 'session_upserted')
  .map((frame) => ({
    kind: frame.kind,
    role: frame.role ?? null,
    ...(frame.kind === 'complete' ? { aborted: frame.aborted ?? null, exitCode: frame.exitCode ?? null } : {}),
  }));

test('stopping from the plugin API ends the turn with the same frames as the chat\'s Stop button', async () => {
  let stopButtonFrames: Frame[] = [];
  await withStopGateway(async (gateway) => {
    await startTurn(gateway);
    sendFrame(gateway.socket, { type: 'chat.abort', sessionId: SESSION_ID });
    await waitForSettledRun();
    stopButtonFrames = gateway.socket.frames;
  });
  assert.ok(stopButtonFrames.some((frame) => frame.kind === 'complete' && frame.aborted), 'the Stop button run was stopped');

  await withStopGateway(async (gateway) => {
    await startTurn(gateway);
    const result = await gateway.stop(SESSION_ID, gateway.ownerId);
    await waitForSettledRun();

    assert.deepEqual(result, { status: 'stopped', sessionId: SESSION_ID });
    assert.equal(chatRunRegistry.isProcessing(SESSION_ID), false);

    const frames = gateway.socket.frames;
    const completes = frames.filter((frame) => frame.kind === 'complete');
    assert.equal(completes.length, 1, 'exactly one terminal complete');
    assert.equal(completes[0].aborted, true, 'a stop, not an error');
    assert.equal(frames.some((frame) => frame.kind === 'error' || frame.kind === 'protocol_error'), false);
    assert.deepEqual(shape(frames), shape(stopButtonFrames), 'the chat sees what the Stop button produces');
    assert.ok((await gateway.readLog()).some((line) => line.method === 'turn/interrupt'), 'the CLI was interrupted');
  });
});

test('the agent\'s own session id finds the session, pinned to its provider', async () => {
  await withStopGateway(async (gateway) => {
    await startTurn(gateway);
    const deadline = Date.now() + 15_000;
    while (sessionsDb.getSessionById(SESSION_ID)?.provider_session_id !== THREAD_ID && Date.now() < deadline) {
      await delay(20);
    }

    assert.deepEqual(
      await gateway.stop(THREAD_ID, gateway.ownerId, 'claude'),
      { status: 'not_found', sessionId: null },
      'a Codex thread id is not a Claude session',
    );
    assert.equal(chatRunRegistry.isProcessing(SESSION_ID), true);

    assert.deepEqual(await gateway.stop(THREAD_ID, gateway.ownerId, 'codex'), { status: 'stopped', sessionId: SESSION_ID });
    await waitForSettledRun();
    assert.equal(gateway.socket.frames.filter((frame) => frame.kind === 'complete' && frame.aborted).length, 1);
  });
});

test('a session with nothing running, and an unknown session, are reported and left alone', async () => {
  await withStopGateway(async (gateway) => {
    assert.deepEqual(await gateway.stop(SESSION_ID, gateway.ownerId), { status: 'not_running', sessionId: SESSION_ID });
    assert.deepEqual(await gateway.stop('no-such-session', gateway.ownerId), { status: 'not_found', sessionId: null });
    assert.deepEqual(gateway.socket.frames, [], 'nothing reaches the chat');
  });
});

test('another user\'s running turn is refused and keeps running', async () => {
  await withStopGateway(async (gateway) => {
    await startTurn(gateway);

    assert.deepEqual(await gateway.stop(SESSION_ID, gateway.otherUserId), { status: 'forbidden', sessionId: SESSION_ID });
    assert.deepEqual(await gateway.stopTask(SESSION_ID, 'task-1', gateway.otherUserId), { status: 'forbidden', sessionId: SESSION_ID });
    await delay(200);
    assert.equal(chatRunRegistry.isProcessing(SESSION_ID), true, 'the turn was not stopped');
    assert.equal(gateway.socket.frames.some((frame) => frame.kind === 'complete'), false);
    assert.equal((await gateway.readLog()).some((line) => line.method === 'turn/interrupt'), false);

    assert.equal((await gateway.stop(SESSION_ID, gateway.ownerId)).status, 'stopped');
    await waitForSettledRun();
  });
});

test('the per-task stop reports a task the runtime does not know as not running', async () => {
  await withStopGateway(async (gateway) => {
    // Codex keeps no background tasks of its own, so there is nothing for its runtime to stop.
    assert.deepEqual(await gateway.stopTask(SESSION_ID, 'b5xsbzu5k', gateway.ownerId), { status: 'not_running', sessionId: SESSION_ID });
  });
});

test('the per-task stop goes through the runtime exactly as the chat\'s ✕ does', async () => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'chat-stop-task-plugin-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  try {
    sessionsDb.createAppSession('claude-held', 'claude', tempDirectory);
    const calls: unknown[][] = [];
    const runtime = {
      stopBackgroundTask: async (...args: unknown[]) => {
        calls.push(args);
        if (args[2] === 'stuck') {
          throw new Error('background task "stuck" is still running.');
        }
        return args[2] === 'a1';
      },
    } as never;

    assert.deepEqual(
      await stopSessionBackgroundTask({ sessionId: 'claude-held', taskId: 'a1', userId: 1 }, { runtime }),
      { status: 'stopped', sessionId: 'claude-held' },
    );
    assert.deepEqual(
      await stopSessionBackgroundTask({ sessionId: 'claude-held', taskId: 'gone', userId: 1 }, { runtime }),
      { status: 'not_running', sessionId: 'claude-held' },
    );
    assert.deepEqual(
      await stopSessionBackgroundTask({ sessionId: 'claude-held', taskId: 'stuck', userId: 1 }, { runtime }),
      { status: 'failed', sessionId: 'claude-held', error: 'background task "stuck" is still running.' },
    );
    assert.deepEqual(
      await stopSessionBackgroundTask({ sessionId: 'claude-held', taskId: 'a1', provider: 'codex', userId: 1 }, { runtime }),
      { status: 'not_found', sessionId: null },
    );
    // The provider comes from the session row, as for `chat.stop-task`.
    assert.deepEqual(calls.map((call) => call[0]), ['claude', 'claude', 'claude']);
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
});
