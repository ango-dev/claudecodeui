import assert from 'node:assert/strict';
import test from 'node:test';

import { CursorSessionsProvider } from '@/modules/providers/list/cursor/cursor-sessions.provider.js';

/**
 * Cursor's store has no per-message time, so history rows get synthetic
 * stamps. The chat interleaves live rows with history by time, so a stamp in
 * the future put a prompt sent just after opening a long session — and the
 * agent's reply to it — above turns that came before.
 */

const turn = (sequence: number) => [
  {
    id: `blob-u${sequence}`,
    sequence,
    rowid: sequence,
    content: { role: 'user', content: `<user_query>question ${sequence}</user_query>` },
  },
  {
    id: `blob-a${sequence}`,
    sequence: sequence + 1,
    rowid: sequence + 1,
    content: { role: 'assistant', content: [{ type: 'text', text: `answer ${sequence}` }] },
  },
];

test('cursor history: synthetic stamps keep transcript order and never pass the read time', () => {
  const provider = new CursorSessionsProvider();
  const blobs = Array.from({ length: 150 }, (_, index) => turn(index * 2 + 1)).flat();

  const before = Date.now();
  const messages = provider.normalizeCursorBlobs(blobs, 'session-1');
  const after = Date.now();

  assert.equal(messages.length, 300);
  const times = messages.map((message) => Date.parse(message.timestamp));
  for (let index = 1; index < times.length; index++) {
    assert.ok(times[index] > times[index - 1], `row ${index} is stamped after row ${index - 1}`);
  }
  assert.ok(times[times.length - 1] <= after, 'the newest row is not stamped in the future');
  assert.ok(times[times.length - 1] >= before, 'the newest row is stamped at the read');
});
