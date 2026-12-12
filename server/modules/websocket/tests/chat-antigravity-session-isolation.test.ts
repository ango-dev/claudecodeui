import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { providerRuntimeService } from '@/modules/providers/index.js';
import { handleChatConnection } from '@/modules/websocket/services/chat-websocket.service.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';

/**
 * An Antigravity turn in one project, while the chat looks at a session of
 * another project, end to end through the chat gateway and the real runtime
 * against the fake `agy`: the other session's viewer gets nothing of the run,
 * and the socket that started it — now open on the other session — gets only
 * events stamped with the running session.
 */

type Frame = Record<string, unknown>;

const FIXTURE_PATH = fileURLToPath(new URL('../../providers/tests/fixtures/fake-agy.ts', import.meta.url));
const TSX_LOADER = import.meta.resolve('tsx/esm');

const findEnvKey = (name: string) =>
  Object.keys(process.env).find((key) => key.toLowerCase() === name.toLowerCase()) || name;

/** The providers module's fake `agy` first on PATH, with a scratch HOME and database. */
async function installFakeAgy() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'chat-agy-isolation-'));
  const binDir = path.join(root, 'bin');
  await mkdir(binDir);
  if (process.platform === 'win32') {
    await writeFile(path.join(binDir, 'agy.cmd'), `@echo off\r\nset TSX_TSCONFIG_PATH=\r\n"${process.execPath}" --import "${TSX_LOADER}" "${FIXTURE_PATH}" %*\r\n`);
  } else {
    await writeFile(path.join(binDir, 'agy'), `#!/bin/sh\nunset TSX_TSCONFIG_PATH\nexec "${process.execPath}" --import "${TSX_LOADER}" "${FIXTURE_PATH}" "$@"\n`);
    await chmod(path.join(binDir, 'agy'), 0o755);
  }
  const pathKey = findEnvKey('PATH');
  const saved: Record<string, string | undefined> = {};
  const setEnv = (name: string, value: string | undefined) => {
    if (!(name in saved)) {
      saved[name] = process.env[name];
    }
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  };
  setEnv(pathKey, `${binDir}${path.delimiter}${process.env[pathKey] || ''}`);
  setEnv('HOME', root);
  setEnv('USERPROFILE', root);
  setEnv('FAKE_AGY_STATE', path.join(root, 'agy-state.json'));
  setEnv('DATABASE_PATH', path.join(root, 'auth.db'));
  setEnv('ANTIGRAVITY_CLI_PATH', undefined);
  return {
    root,
    useScenario: (scenario: Record<string, unknown>) => setEnv('FAKE_AGY_SCENARIO', JSON.stringify(scenario)),
    async restore() {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
      await rm(root, { recursive: true, force: true });
    },
  };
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

const sendFrame = (socket: ReturnType<typeof createFakeSocket>, payload: Frame) =>
  socket.emit('message', Buffer.from(JSON.stringify(payload)));
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForComplete(socket: ReturnType<typeof createFakeSocket>, sessionId: string) {
  const deadline = Date.now() + 20_000;
  while (!socket.frames.some((frame) => frame.kind === 'complete' && frame.sessionId === sessionId)) {
    assert.ok(Date.now() < deadline, `no complete for ${sessionId}`);
    await delay(20);
  }
}

/** Run events, as opposed to the sidebar broadcast every socket gets. */
const runEvents = (frames: Frame[]) => frames.filter((frame) => typeof frame.seq === 'number');

test('an Antigravity turn reaches only its own session, whatever the chat has open', async () => {
  closeConnection();
  const env = await installFakeAgy();
  const projectX = path.join(env.root, 'project-x');
  const projectY = path.join(env.root, 'project-y');
  await Promise.all([mkdir(projectX), mkdir(projectY)]);
  await initializeDatabase();
  try {
    sessionsDb.createAppSession('session-a', 'antigravity', projectX);
    sessionsDb.createAppSession('session-b', 'antigravity', projectY);
    const starter = createFakeSocket();
    const viewerOfB = createFakeSocket();
    for (const socket of [starter, viewerOfB]) {
      handleChatConnection(socket as never, { user: { id: 1 } } as never, { runtime: providerRuntimeService });
    }

    // Session B has a conversation of its own.
    env.useScenario({ prompts: [[{ type: 'text', chunks: ['from ', 'B'] }]] });
    sendFrame(viewerOfB, { type: 'chat.subscribe', sessions: [{ sessionId: 'session-b' }] });
    sendFrame(viewerOfB, { type: 'chat.send', sessionId: 'session-b', content: 'hi B', options: {} });
    await waitForComplete(viewerOfB, 'session-b');
    const viewerSeen = viewerOfB.frames.length;

    // A turn in session A — new, then resumed — while the starter moves on to B.
    for (const content of ['first', 'second']) {
      env.useScenario({ prompts: [[
        { type: 'delay', ms: 200 },
        { type: 'thought', chunks: ['thinking'] },
        { type: 'text', chunks: ['from ', 'A'] },
        { type: 'tool', id: `call_${content}`, name: 'run_command', kind: 'execute', title: 'ls', rawInput: { CommandLine: 'ls' }, output: 'x', permission: true },
        { type: 'usage', used: 100, size: 1000 },
      ]] });
      const starterSeen = starter.frames.length;
      sendFrame(starter, { type: 'chat.subscribe', sessions: [{ sessionId: 'session-a' }] });
      sendFrame(starter, { type: 'chat.send', sessionId: 'session-a', content, options: {} });
      await delay(50);
      sendFrame(starter, { type: 'chat.subscribe', sessions: [{ sessionId: 'session-b' }] });
      const deadline = Date.now() + 20_000;
      let answered = false;
      while (!starter.frames.slice(starterSeen).some((frame) => frame.kind === 'complete')) {
        const request = starter.frames.slice(starterSeen).find((frame) => frame.kind === 'permission_request');
        if (request && !answered) {
          answered = true;
          sendFrame(starter, { type: 'chat.permission-response', requestId: request.requestId, allow: true });
        }
        assert.ok(Date.now() < deadline, 'the turn in session A ends');
        await delay(20);
      }

      const events = runEvents(starter.frames.slice(starterSeen));
      for (const kind of ['text', 'thinking', 'stream_delta', 'stream_end', 'tool_use', 'tool_result', 'permission_request', 'status', 'complete']) {
        assert.ok(events.some((event) => event.kind === kind), `the ${content} turn sent ${kind}`);
      }
      assert.deepEqual([...new Set(events.map((event) => event.sessionId))], ['session-a']);
    }

    assert.notEqual(sessionsDb.getSessionById('session-a')?.provider_session_id, sessionsDb.getSessionById('session-b')?.provider_session_id);
    assert.deepEqual(runEvents(viewerOfB.frames.slice(viewerSeen)), [], 'the viewer of B gets nothing of A\'s runs');
  } finally {
    connectedClients.clear();
    chatRunRegistry.clearAll();
    closeConnection();
    await env.restore();
  }
});
