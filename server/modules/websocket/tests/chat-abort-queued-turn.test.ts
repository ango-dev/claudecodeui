import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { closeConnection, initializeDatabase, sessionDraftsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { providerRuntimeService } from '@/modules/providers/index.js';
import { closeScheduledMessageDispatcher, initializeScheduledMessageDispatcher } from '@/modules/scheduled-messages/index.js';
import { handleChatConnection } from '@/modules/websocket/services/chat-websocket.service.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/services/chat-websocket.service.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';
import type { LLMProvider } from '@/shared/types.js';

/**
 * "I start a chat, queue a message, and cannot Stop the turn so the queued one
 * starts." End to end through the chat socket, the real queue dispatcher and
 * the provider's real runtime (the fake `codex app-server`, the fake `agy`;
 * Claude's is in the providers module's claude-stop-with-queue.test.ts, where
 * its runtime takes a scripted SDK stream): a turn with a message queued behind it
 * stops on `chat.abort` with one aborted `complete`; the dispatcher then
 * starts the queued turn, which the chat sees open with its prompt; and that
 * dispatcher-started turn stops on `chat.abort` the same way. Stopping does
 * not drop the queue: the queued message is exactly what runs next.
 */

type Frame = Record<string, any>;

const SESSION_ID = 'stop-with-queue';
const QUEUED_ID = 'queued-1';
const QUEUED_TEXT = 'and then this';

const delay = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function waitFor(condition: () => boolean | Promise<boolean>, what: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await delay(20);
  }
}

function createFakeSocket() {
  const socket = new EventEmitter() as EventEmitter & { readyState: number; frames: Frame[]; send: (data: string) => void };
  socket.readyState = 1;
  socket.frames = [];
  socket.send = (data: string) => {
    socket.frames.push(JSON.parse(data) as Frame);
  };
  return socket;
}

type FakeSocket = ReturnType<typeof createFakeSocket>;

const sendFrame = (socket: FakeSocket, payload: Frame) =>
  socket.emit('message', Buffer.from(JSON.stringify(payload)));

const completes = (socket: FakeSocket) => socket.frames.filter((frame) => frame.kind === 'complete');
const queuedTurnPrompt = (socket: FakeSocket) => socket.frames.find((frame) => (
  frame.kind === 'text' && frame.isTurnPrompt === true && Array.isArray(frame.queuedMessageIds)
));

const findEnvKey = (name: string) =>
  Object.keys(process.env).find((key) => key.toLowerCase() === name.toLowerCase()) || name;

/** Sets environment variables for one test and puts them back after it. */
function createEnvironment() {
  const saved: Record<string, string | undefined> = {};
  return {
    set(name: string, value: string | undefined) {
      if (!(name in saved)) {
        saved[name] = process.env[name];
      }
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    },
    restore() {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    },
  };
}

type Chat = {
  socket: FakeSocket;
  userId: number;
  root: string;
};

/**
 * A chat socket open on a session of `provider` in a scratch database and
 * HOME, with the queue dispatcher running on `runtime`. The socket views the
 * session, as an open chat does, so a turn the dispatcher starts reaches it.
 */
async function withChat(
  provider: LLMProvider,
  env: ReturnType<typeof createEnvironment>,
  root: string,
  runtime: ProviderRuntimeGateway,
  runTest: (chat: Chat) => Promise<void>,
): Promise<void> {
  const projectDir = path.join(root, 'project');
  await mkdir(projectDir, { recursive: true });
  env.set('HOME', root);
  env.set('USERPROFILE', root);
  env.set('DATABASE_PATH', path.join(root, 'auth.db'));
  closeConnection();
  await initializeDatabase();
  try {
    const userId = Number(userDb.createUser('stopper', 'hash').id);
    sessionsDb.createAppSession(SESSION_ID, provider, projectDir, 'Stop with a queue');
    const socket = createFakeSocket();
    handleChatConnection(socket as never, { user: { id: userId } } as never, { runtime });
    sendFrame(socket, { type: 'chat.subscribe', sessions: [{ sessionId: SESSION_ID, lastSeq: 0 }] });
    await waitFor(() => socket.frames.some((frame) => frame.kind === 'chat_subscribed'), 'the subscribe ack');
    await runTest({ socket, userId, root });
  } finally {
    closeScheduledMessageDispatcher();
    await runtime.abort(provider, SESSION_ID).catch(() => false);
    connectedClients.clear();
    chatRunRegistry.clearAll();
    closeConnection();
  }
}

/** Queues a message behind the running turn, as the composer's Enter does, and starts the dispatcher. */
function queueBehindTurn(chat: Chat, runtime: ProviderRuntimeGateway): void {
  sessionDraftsDb.saveDraft(chat.userId, SESSION_ID, {
    text: '',
    queuedMessages: [{ id: QUEUED_ID, content: QUEUED_TEXT }],
  });
  initializeScheduledMessageDispatcher(runtime);
}

/**
 * Stops the running turn and checks what the chat sees: one more `complete`,
 * aborted, and no error. Returns once the session's run has settled.
 */
async function stopTurn(chat: Chat, completesBefore: number): Promise<void> {
  assert.equal(chatRunRegistry.isProcessing(SESSION_ID), true, 'a turn is running to stop');
  sendFrame(chat.socket, { type: 'chat.abort', sessionId: SESSION_ID });
  await waitFor(() => completes(chat.socket).length > completesBefore, 'the stopped turn\'s complete');
  const settled = completes(chat.socket).slice(completesBefore);
  assert.equal(settled.length, 1, 'exactly one complete');
  assert.equal(settled[0].aborted, true, 'a stop, not a failure');
  assert.equal(
    chat.socket.frames.some((frame) => frame.kind === 'protocol_error'),
    false,
    'the stop was accepted: the run was there to stop',
  );
}

/** Stops the first turn, then the queued turn the dispatcher starts in its place. */
async function stopTurnThenQueuedTurn(chat: Chat, waitUntilQueuedTurnWorks: () => Promise<void>): Promise<void> {
  await stopTurn(chat, 0);

  // The queue was not dropped by the stop: its message is the next turn.
  await waitFor(() => Boolean(queuedTurnPrompt(chat.socket)), 'the queued turn\'s prompt');
  const prompt = queuedTurnPrompt(chat.socket)!;
  assert.equal(prompt.content, QUEUED_TEXT);
  assert.deepEqual(prompt.queuedMessageIds, [QUEUED_ID]);
  assert.deepEqual(sessionDraftsDb.getDrafts(chat.userId)[0]?.queuedMessages ?? [], []);

  await waitUntilQueuedTurnWorks();
  await stopTurn(chat, 1);
  await waitFor(() => !chatRunRegistry.isProcessing(SESSION_ID), 'the session to go idle');
}

/* ------------------------------------------------------------------ */
/*  Codex: the real runtime against the fake `codex app-server`        */
/* ------------------------------------------------------------------ */

const TSX_LOADER = import.meta.resolve('tsx/esm');

/**
 * Puts a fake CLI first on PATH: `name` runs `fixture` under tsx, after the
 * shell lines `extraScript` (or, on Windows, the batch lines `extraBatch`).
 */
async function installFakeCli(
  env: ReturnType<typeof createEnvironment>,
  root: string,
  name: string,
  fixture: string,
  { extraScript = '', extraBatch = '' }: { extraScript?: string; extraBatch?: string } = {},
) {
  const binDir = path.join(root, 'bin');
  await mkdir(binDir, { recursive: true });
  if (process.platform === 'win32') {
    await writeFile(path.join(binDir, `${name}.cmd`), `@echo off\r\nset TSX_TSCONFIG_PATH=\r\n${extraBatch}"${process.execPath}" --import "${TSX_LOADER}" "${fixture}" %*\r\n`);
    const pathExtKey = findEnvKey('PATHEXT');
    if (!process.env[pathExtKey]?.toUpperCase().includes('.CMD')) {
      env.set(pathExtKey, `.COM;.EXE;.BAT;.CMD${process.env[pathExtKey] ? `;${process.env[pathExtKey]}` : ''}`);
    }
  } else {
    await writeFile(path.join(binDir, name), `#!/bin/sh\nunset TSX_TSCONFIG_PATH\n${extraScript}exec "${process.execPath}" --import "${TSX_LOADER}" "${fixture}" "$@"\n`);
    await chmod(path.join(binDir, name), 0o755);
  }
  const pathKey = findEnvKey('PATH');
  env.set(pathKey, `${binDir}${path.delimiter}${process.env[pathKey] || ''}`);
}

async function readJsonLines(filePath: string): Promise<Frame[]> {
  try {
    return (await readFile(filePath, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Frame);
  } catch {
    return [];
  }
}

test('Codex: Stop ends a turn with a message queued, and the queued turn the dispatcher starts can be stopped too', async () => {
  const env = createEnvironment();
  const root = await mkdtemp(path.join(os.tmpdir(), 'chat-abort-queued-codex-'));
  const logPath = path.join(root, 'app-server.log');
  try {
    await installFakeCli(
      env,
      root,
      'codex',
      fileURLToPath(new URL('../../providers/tests/fixtures/fake-codex-app-server.ts', import.meta.url)),
      {
        extraScript: 'if [ "$1" = "--version" ]; then echo "codex-cli 99.0.0"; exit 0; fi\n',
        extraBatch: 'if "%1"=="--version" (echo codex-cli 99.0.0& exit /b 0)\r\n',
      },
    );
    // Every turn works until it is interrupted.
    env.set('FAKE_CODEX_SCENARIO', JSON.stringify({ threadId: 'codex-thread-stop-with-queue', steps: [{ type: 'hang' }] }));
    env.set('FAKE_CODEX_LOG', logPath);
    const countLogged = async (method: string) => (await readJsonLines(logPath)).filter((line) => line.method === method).length;

    await withChat('codex', env, root, providerRuntimeService, async (chat) => {
      sendFrame(chat.socket, { type: 'chat.send', sessionId: SESSION_ID, content: 'look around', options: { model: 'gpt-6.2-sol' } });
      await waitFor(async () => (await countLogged('turn/start')) === 1, 'the first turn in the CLI');
      queueBehindTurn(chat, providerRuntimeService);
      await delay(100);
      assert.equal(queuedTurnPrompt(chat.socket), undefined, 'the queued message waits for the running turn');

      await stopTurnThenQueuedTurn(chat, async () => {
        await waitFor(async () => (await countLogged('turn/start')) === 2, 'the queued turn in the CLI');
      });
      assert.equal(await countLogged('turn/interrupt'), 2, 'both turns were interrupted in the CLI');
    });
  } finally {
    env.restore();
    await rm(root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/*  Antigravity: the real runtime against the fake `agy`               */
/* ------------------------------------------------------------------ */

test('Antigravity: Stop ends a turn with a message queued, and the queued turn the dispatcher starts can be stopped too', async () => {
  const env = createEnvironment();
  const root = await mkdtemp(path.join(os.tmpdir(), 'chat-abort-queued-agy-'));
  const logPath = path.join(root, 'agy.log');
  try {
    await installFakeCli(env, root, 'agy', fileURLToPath(new URL('../../providers/tests/fixtures/fake-agy.ts', import.meta.url)));
    env.set('ANTIGRAVITY_CLI_PATH', undefined);
    env.set('FAKE_AGY_STATE', path.join(root, 'agy-state.json'));
    env.set('FAKE_AGY_LOG', logPath);
    // Every prompt works until it is cancelled.
    env.set('FAKE_AGY_SCENARIO', JSON.stringify({ prompts: [[{ type: 'hang' }]] }));
    // The fake logs each message it receives under `received`.
    const countLogged = async (method: string) => (await readJsonLines(logPath)).filter((line) => line.received?.method === method).length;

    await withChat('antigravity', env, root, providerRuntimeService, async (chat) => {
      sendFrame(chat.socket, { type: 'chat.send', sessionId: SESSION_ID, content: 'look around', options: {} });
      await waitFor(async () => (await countLogged('session/prompt')) === 1, 'the first prompt in agy');
      queueBehindTurn(chat, providerRuntimeService);
      await delay(100);
      assert.equal(queuedTurnPrompt(chat.socket), undefined, 'the queued message waits for the running turn');

      await stopTurnThenQueuedTurn(chat, async () => {
        await waitFor(async () => (await countLogged('session/prompt')) === 2, 'the queued prompt in agy');
      });
      assert.equal(await countLogged('session/cancel'), 2, 'both prompts were cancelled in agy');
    });
  } finally {
    env.restore();
    await rm(root, { recursive: true, force: true });
  }
});
