import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { closeConnection, initializeDatabase, sessionsDb, userDb } from '@/modules/database/index.js';
import { providerRuntimeService } from '@/modules/providers/index.js';
import { handleChatConnection } from '@/modules/websocket/services/chat-websocket.service.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';

/**
 * A Codex chat turn end to end through the chat gateway and the real provider
 * runtime, against a fake `codex` first on PATH: `--version` reports a CLI
 * newer than the bundled one, so CloudCLI runs it instead of the bundled
 * Codex, and `codex app-server` runs the providers module's fake app-server
 * (tests/fixtures/fake-codex-app-server.ts). Covers what the move from
 * `codex exec` to the app-server added: an approval request answered from
 * the chat, a message steered into the running turn, and a stop.
 */

const SESSION_ID = 'codex-chat';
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

const findEnvKey = (name: string) =>
  Object.keys(process.env).find((key) => key.toLowerCase() === name.toLowerCase()) || name;

/** Waits for a matching frame; rejects instead of hanging the file when none comes. */
const waitForFrame = (
  socket: ReturnType<typeof createFakeSocket>,
  matches: (frame: Frame) => boolean,
  timeoutMs = 15_000,
) =>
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

const sendFrame = (socket: ReturnType<typeof createFakeSocket>, payload: Frame) =>
  socket.emit('message', Buffer.from(JSON.stringify(payload)));

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A chat gateway on a temp database, with a fake `codex` first on PATH playing `scenario`. */
async function withCodexGateway(
  scenario: Record<string, unknown>,
  runTest: (socket: ReturnType<typeof createFakeSocket>, readLog: () => Promise<Frame[]>) => Promise<void>,
) {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'chat-codex-app-server-'));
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
  process.env.FAKE_CODEX_SCENARIO = JSON.stringify(scenario);
  process.env.FAKE_CODEX_LOG = logPath;

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempRoot, 'auth.db');
  await initializeDatabase();

  const readLog = async () => {
    try {
      return (await readFile(logPath, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Frame);
    } catch {
      return [];
    }
  };

  try {
    sessionsDb.createAppSession(SESSION_ID, 'codex', projectDir);
    // A real user: the runtime's notifications read that user's preferences.
    const userId = Number(userDb.createUser('codex-chat-user', 'x').id);
    const socket = createFakeSocket();
    handleChatConnection(socket as never, { user: { id: userId } } as never, { runtime: providerRuntimeService });
    await runTest(socket, readLog);
  } finally {
    // A test that failed half-way leaves its turn and fake app-server running.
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

/** Waits until the session has no running run, then a little longer for any late frame. */
async function waitForSettledRun() {
  const deadline = Date.now() + 15_000;
  while (chatRunRegistry.isProcessing(SESSION_ID) && Date.now() < deadline) {
    await delay(20);
  }
  await delay(300);
}

const item = (params: Frame) => ({ threadId: '$THREAD', turnId: '$TURN', ...params });

test('a Codex approval reaches the chat, its answer reaches Codex, and a steered message joins the turn', async () => {
  await withCodexGateway({
    threadId: 'codex-thread-1',
    steps: [
      { type: 'request', id: 'approval', method: 'item/commandExecution/requestApproval', params: item({ kind: 'command', itemId: 'c1', startedAtMs: 0, environmentId: null, command: 'npm install', cwd: '/p' }) },
      { type: 'waitFor', method: 'turn/steer' },
      { type: 'notify', method: 'item/completed', params: item({ item: { type: 'agentMessage', id: 'm1', text: 'Installed with pnpm.' } }) },
      { type: 'complete' },
    ],
  }, async (socket, readLog) => {
    sendFrame(socket, { type: 'chat.send', sessionId: SESSION_ID, content: 'Install deps', options: { model: 'gpt-6.2-sol', permissionMode: 'default' } });

    const request = await waitForFrame(socket, (frame) => frame.kind === 'permission_request');
    assert.equal(request.toolName, 'Bash');
    assert.equal(request.sessionId, SESSION_ID);
    assert.deepEqual(providerRuntimeService.getPendingApprovalsForSession(SESSION_ID).length, 1);
    sendFrame(socket, { type: 'chat.permission-response', requestId: request.requestId, allow: true });
    await waitForFrame(socket, (frame) => frame.kind === 'permission_resolved' && frame.requestId === request.requestId);

    const messageId = '0b1f5a52-4b5f-4c5e-9a43-7d2b3c4d5e6f';
    sendFrame(socket, { type: 'chat.steer', sessionId: SESSION_ID, messageId, content: 'Use pnpm' });
    await waitForFrame(socket, (frame) => frame.kind === 'chat_steer_accepted' && frame.messageId === messageId);
    await waitForFrame(socket, (frame) => frame.kind === 'text' && frame.role === 'user' && frame.id === messageId);

    await waitForFrame(socket, (frame) => frame.kind === 'complete');
    await waitForSettledRun();

    const log = await readLog();
    assert.deepEqual(log.find((line) => line.id === 'approval' && !line.method)?.result, { decision: 'accept' });
    assert.equal(log.find((line) => line.method === 'turn/steer')?.params.input[0].text, 'Use pnpm');
    assert.equal(log.find((line) => line.method === 'thread/start')?.params.approvalPolicy, 'untrusted');
    assert.equal(sessionsDb.getSessionById(SESSION_ID)?.provider_session_id, 'codex-thread-1');

    const completes = socket.frames.filter((frame) => frame.kind === 'complete');
    assert.equal(completes.length, 1);
    assert.equal(completes[0].exitCode, 0);
    assert.ok(socket.frames.some((frame) => frame.kind === 'text' && frame.role === 'assistant' && frame.content === 'Installed with pnpm.'));
    assert.equal(socket.frames.some((frame) => frame.kind === 'error' || frame.kind === 'protocol_error'), false);
  });
});

test('stopping a Codex turn interrupts it, withdraws its prompt and sends one aborted complete', async () => {
  await withCodexGateway({
    steps: [
      { type: 'request', id: 'approval', method: 'item/fileChange/requestApproval', params: item({ itemId: 'f1', startedAtMs: 0, reason: null, grantRoot: '/etc' }) },
      { type: 'hang' },
    ],
  }, async (socket, readLog) => {
    sendFrame(socket, { type: 'chat.send', sessionId: SESSION_ID, content: 'Edit it', options: { model: 'gpt-6.2-sol' } });
    const request = await waitForFrame(socket, (frame) => frame.kind === 'permission_request');

    sendFrame(socket, { type: 'chat.abort', sessionId: SESSION_ID });
    await waitForSettledRun();

    const completes = socket.frames.filter((frame) => frame.kind === 'complete');
    assert.equal(completes.length, 1, 'exactly one terminal complete');
    assert.equal(completes[0].aborted, true);
    assert.equal(socket.frames.find((frame) => frame.kind === 'permission_cancelled')?.requestId, request.requestId);
    assert.deepEqual(providerRuntimeService.getPendingApprovalsForSession(SESSION_ID), []);
    const log = await readLog();
    assert.ok(log.some((line) => line.method === 'turn/interrupt'));
    assert.deepEqual(log.find((line) => line.id === 'approval' && !line.method)?.result, { decision: 'cancel' });
  });
});

test('a Codex question in default mode reaches the chat as the question card, replays to a tab that reconnects, and that tab\'s answer reaches Codex', async () => {
  await withCodexGateway({
    threadId: 'codex-thread-q',
    steps: [
      { type: 'request', id: 'question', method: 'item/tool/requestUserInput', params: item({
        itemId: 'call_1', isBlocking: false, autoResolutionMs: null,
        questions: [{ id: 'db', header: 'Database', question: 'Which database?', isOther: true, isSecret: false, options: [{ label: 'Postgres', description: 'SQL' }, { label: 'SQLite', description: 'File' }] }],
      }) },
      { type: 'notify', method: 'item/completed', params: item({ item: { type: 'agentMessage', id: 'm1', text: 'Using SQLite.' } }) },
      { type: 'complete' },
    ],
  }, async (socket, readLog) => {
    sendFrame(socket, { type: 'chat.send', sessionId: SESSION_ID, content: 'Set up storage', options: { model: 'gpt-6.2-sol', permissionMode: 'default' } });
    const request = await waitForFrame(socket, (frame) => frame.kind === 'permission_request');
    assert.equal(request.toolName, 'AskUserQuestion');
    assert.equal(request.sessionId, SESSION_ID);

    // The page is refreshed: a new socket subscribes and is handed the card again.
    const userId = Number(userDb.getFirstUser()?.id);
    const refreshed = createFakeSocket();
    handleChatConnection(refreshed as never, { user: { id: userId } } as never, { runtime: providerRuntimeService });
    sendFrame(refreshed, { type: 'chat.subscribe', sessions: [{ sessionId: SESSION_ID, lastSeq: 0 }] });
    const subscribed = await waitForFrame(refreshed, (frame) => frame.kind === 'chat_subscribed');
    assert.equal(subscribed.pendingPermissions.length, 1);
    assert.equal(subscribed.pendingPermissions[0].requestId, request.requestId);
    assert.equal(subscribed.pendingPermissions[0].toolName, 'AskUserQuestion');
    assert.deepEqual(subscribed.pendingPermissions[0].input.questions[0].options.map((option: Frame) => option.label), ['Postgres', 'SQLite']);

    sendFrame(refreshed, { type: 'chat.permission-response', requestId: request.requestId, allow: true, updatedInput: { answers: [['SQLite']] } });
    await waitForFrame(socket, (frame) => frame.kind === 'permission_resolved' && frame.requestId === request.requestId);
    await waitForFrame(socket, (frame) => frame.kind === 'complete');
    await waitForSettledRun();

    const log = await readLog();
    assert.deepEqual(log.find((line) => line.id === 'question' && !line.method)?.result, { answers: { db: { answers: ['SQLite'] } } });
    assert.deepEqual(log.find((line) => line.method === 'thread/start')?.params.config, { 'features.default_mode_request_user_input': true });
    assert.deepEqual(providerRuntimeService.getPendingApprovalsForSession(SESSION_ID), []);
  });
});
