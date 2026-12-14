import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import { handleChatConnection } from '@/modules/websocket/services/chat-websocket.service.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';

/**
 * A phone that slept or switched networks can keep a socket that reads as
 * open but delivers nothing. The page sends `chat.ping` when it comes back (and
 * while visible and quiet) and opens a new socket if nothing answers; the
 * server answers `pong` on the same socket and changes nothing else.
 */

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

const dependencies = { runtime: {} as never };

test('chat.ping is answered with a pong on the asking socket only', async () => {
  const asking = createFakeSocket();
  const other = createFakeSocket();
  try {
    handleChatConnection(asking as never, {} as never, dependencies);
    handleChatConnection(other as never, {} as never, dependencies);

    asking.emit('message', Buffer.from(JSON.stringify({ type: 'chat.ping' })));
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(asking.frames.length, 1);
    assert.equal(asking.frames[0].kind, 'pong');
    assert.equal(typeof asking.frames[0].timestamp, 'string');
    assert.equal(other.frames.length, 0);
  } finally {
    asking.emit('close');
    other.emit('close');
    connectedClients.clear();
    chatRunRegistry.clearAll();
  }
});

test('a socket that is no longer open gets no pong', async () => {
  const socket = createFakeSocket();
  try {
    handleChatConnection(socket as never, {} as never, dependencies);
    socket.readyState = 3;
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'chat.ping' })));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(socket.frames.length, 0);
  } finally {
    socket.emit('close');
    connectedClients.clear();
    chatRunRegistry.clearAll();
  }
});
