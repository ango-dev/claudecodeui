import assert from 'node:assert/strict';

import { afterEach, beforeEach, test, vi } from 'vitest';

import { api, prefetchSessionMessages } from '@/shared/api';

/**
 * A page of messages started early (when a session is picked) is handed to
 * the chat's own request for that exact page, once and while fresh; anything
 * else goes to the server as before.
 */

let requested: string[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  requested = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    requested.push(url);
    return new Response(JSON.stringify({ url }), { status: 200 });
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const pageUrl = '/api/providers/sessions/s1/messages?limit=50&offset=0';

test('the chat takes the prefetched page instead of asking again, and only once', async () => {
  prefetchSessionMessages('s1', { limit: 50, offset: 0 });
  prefetchSessionMessages('s1', { limit: 50, offset: 0 });
  assert.deepEqual(requested, [pageUrl]);

  const response = await api.providers.sessionMessages('s1', { limit: 50, offset: 0 });
  assert.deepEqual(await response.json(), { url: pageUrl });
  assert.deepEqual(requested, [pageUrl]);

  await api.providers.sessionMessages('s1', { limit: 50, offset: 0 });
  assert.deepEqual(requested, [pageUrl, pageUrl]);
});

test('another page, or one asked for after the prefetch went stale, goes to the server', async () => {
  prefetchSessionMessages('s1', { limit: 50, offset: 0 });
  await api.providers.sessionMessages('s1', { limit: 50, offset: 50 });
  assert.equal(requested.length, 2);

  await vi.advanceTimersByTimeAsync(5_000);
  await api.providers.sessionMessages('s1', { limit: 50, offset: 0 });
  assert.equal(requested.length, 3);
});
