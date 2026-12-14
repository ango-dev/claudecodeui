import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { handleChatConnection } from '@/modules/websocket/services/chat-websocket.service.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';

/**
 * A client remembers the highest `seq` it has seen per session and sends it
 * as `lastSeq` when it subscribes again (a reconnect, a refresh, switching
 * back to the session). That number only ever rises on the client, across
 * all the session's runs, so a later run's events have to be replayable
 * against a `lastSeq` an earlier run left behind.
 */

const SESSION_ID = 'replay-session';

type FakeSocket = EventEmitter & {
  readyState: number;
  frames: Array<Record<string, unknown>>;
  send: (data: string) => void;
};

function createFakeSocket(): FakeSocket {
  const socket = new EventEmitter() as FakeSocket;
  socket.readyState = 1;
  socket.frames = [];
  socket.send = (data: string) => socket.frames.push(JSON.parse(data) as Record<string, unknown>);
  return socket;
}

async function withSession(runTest: () => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'chat-subscribe-replay-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  try {
    sessionsDb.createAppSession(SESSION_ID, 'claude', tempDirectory);
    await runTest();
  } finally {
    connectedClients.clear();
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

const dependencies = {
  runtime: { hasBackgroundWork: () => false, getPendingApprovalsForSession: () => [] } as never,
};

const settle = () => new Promise((resolve) => { setTimeout(resolve, 30); });

function startRun() {
  const run = chatRunRegistry.startRun({
    appSessionId: SESSION_ID,
    provider: 'claude',
    providerSessionId: 'native',
    connection: null,
    userId: 1,
  });
  assert.ok(run);
  return run;
}

function sendText(run: ReturnType<typeof startRun>, content: string): void {
  run.writer.send({ kind: 'text', role: 'assistant', provider: 'claude', sessionId: 'native', content });
}

/** Subscribes a fresh tab with `lastSeq` and returns the run events it was replayed. */
async function subscribe(lastSeq: number): Promise<Array<Record<string, unknown>>> {
  const tab = createFakeSocket();
  handleChatConnection(tab as never, { user: { id: 1 } } as never, dependencies);
  tab.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: SESSION_ID, lastSeq }] }));
  await settle();
  assert.equal(tab.frames[0]?.kind, 'chat_subscribed');
  return tab.frames.slice(1);
}

test('a subscribe carrying the last seq of an earlier, longer run replays the current run from its start', async () => {
  await withSession(async () => {
    // Run one: the client saw all twelve of its events.
    const first = startRun();
    for (let index = 0; index < 11; index += 1) {
      sendText(first, `first ${index}`);
    }
    first.writer.sendComplete({ exitCode: 0 });
    const clientLastSeq = Number(first.lastSeq);
    assert.equal(clientLastSeq, 12);

    // Run two is three events in when the client reconnects.
    const second = startRun();
    sendText(second, 'prompt of run two');
    sendText(second, 'reply one');
    sendText(second, 'reply two');

    const replayed = await subscribe(clientLastSeq);
    assert.deepEqual(replayed.map((frame) => frame.content), ['prompt of run two', 'reply one', 'reply two']);
  });
});

test('a subscribe carrying the last seq of an earlier, shorter run still replays the whole current run', async () => {
  await withSession(async () => {
    const first = startRun();
    sendText(first, 'only event of run one');
    first.writer.sendComplete({ exitCode: 0 });
    const clientLastSeq = Number(first.lastSeq);

    // Run two has moved past run one's last seq by the time the client is back.
    const second = startRun();
    const contents = ['a', 'b', 'c', 'd', 'e'];
    contents.forEach((content) => sendText(second, content));

    const replayed = await subscribe(clientLastSeq);
    assert.deepEqual(replayed.map((frame) => frame.content), contents);
  });
});

test('a reconnect in the middle of a run replays only what the client missed', async () => {
  await withSession(async () => {
    const first = startRun();
    sendText(first, 'run one');
    first.writer.sendComplete({ exitCode: 0 });

    const second = startRun();
    sendText(second, 'seen');
    const clientLastSeq = Number(second.lastSeq);
    sendText(second, 'missed one');
    sendText(second, 'missed two');

    const replayed = await subscribe(clientLastSeq);
    assert.deepEqual(replayed.map((frame) => frame.content), ['missed one', 'missed two']);
    // Up to date: nothing to replay, nothing duplicated.
    assert.deepEqual(await subscribe(Number(second.lastSeq)), []);
  });
});

test('a seq the server never issued (left over from before a restart) replays the current run from its start', async () => {
  await withSession(async () => {
    const run = startRun();
    sendText(run, 'after the restart');

    const replayed = await subscribe(500);
    assert.deepEqual(replayed.map((frame) => frame.content), ['after the restart']);
  });
});
