import assert from 'node:assert/strict';
import test from 'node:test';

import { createNormalizedMessage, createStreamDeltaRelay } from '@/shared/utils.js';
import type { NormalizedMessage } from '@/shared/types.js';

/**
 * The relay turns a provider's per-token deltas into a few `stream_delta`
 * frames and ends the stream the way clients expect. Frames are sequenced,
 * buffered for replay and parsed by every watching client, so their number
 * and their order are the contract here.
 */

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function createRelay(isStopped: () => boolean = () => false) {
  const sent: NormalizedMessage[] = [];
  const relay = createStreamDeltaRelay({
    send: (message) => { sent.push(message); },
    provider: 'claude',
    getSessionId: () => 'session-1',
    isStopped,
  });
  return { sent, relay };
}

const finalRow = (content: string) => createNormalizedMessage({
  id: 'row-1', kind: 'text', role: 'assistant', content, sessionId: 'session-1', provider: 'claude',
});

test('deltas pushed in one burst leave as a single frame', async () => {
  const { sent, relay } = createRelay();
  for (const token of ['Hel', 'lo ', 'wor', 'ld']) relay.push(token);
  assert.equal(sent.length, 0, 'nothing is sent per token');

  await wait(80);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, 'stream_delta');
  assert.equal(sent[0].content, 'Hello world');
  assert.equal(sent[0].sessionId, 'session-1');
});

test('the final row replaces text not yet sent and is followed by stream_end', async () => {
  const { sent, relay } = createRelay();
  relay.push('Hello ');
  await wait(80);
  relay.push('world');

  assert.equal(relay.finish(finalRow('Hello world')), true);
  assert.deepEqual(sent.map((message) => message.kind), ['stream_delta', 'text', 'stream_end']);
  assert.equal(sent[1].streamed, true);
  assert.equal(sent[1].id, 'row-1');

  await wait(80);
  assert.equal(sent.length, 3, 'the gathered tail is not sent after the row that carries it');
});

test('finishing without a final row sends what was gathered, then closes the stream', () => {
  const { sent, relay } = createRelay();
  relay.push('partial');

  assert.equal(relay.finish(), true);
  assert.deepEqual(sent.map((message) => [message.kind, message.content]), [['stream_delta', 'partial'], ['stream_end', undefined]]);
});

test('with no stream open the caller keeps its row', () => {
  const { sent, relay } = createRelay();

  assert.equal(relay.finish(finalRow('whole')), false);
  assert.equal(relay.finish(), false);
  assert.deepEqual(sent, []);
});

test('nothing streams once the run is stopped, and its late final row is not sent twice', async () => {
  let stopped = false;
  const { sent, relay } = createRelay(() => stopped);
  relay.push('Hello ');
  await wait(80);
  relay.push('wor');
  stopped = true;
  relay.push('ld');

  await wait(80);
  assert.deepEqual(sent.map((message) => message.content), ['Hello '], 'text gathered before the stop is dropped with it');
  assert.equal(relay.finish(finalRow('Hello world')), true, 'the row for text the client already keeps is swallowed');
  assert.equal(sent.length, 1);
});
