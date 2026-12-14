import assert from 'node:assert/strict';
import test from 'node:test';

import { pruneRetiredBrowserSessions, retireBrowserSession } from '@/modules/browser-use/browser-use.service.js';

/**
 * Browser sessions live in memory. A stopped, expired or unavailable one is
 * kept only long enough for the panel to show how it ended: it drops its
 * screenshot (a base64 JPEG) when it ends, and is evicted after a while or
 * once more of them pile up, so repeated attempts while the runtime is not
 * ready (or create-and-stop cycles) do not grow the list without bound.
 * `listSessions` and `createAgentSession` run this pruning on every call.
 */

type BrowserSessionRecord = Parameters<typeof retireBrowserSession>[0];

const endedSession = (id: string, updatedAt: string): BrowserSessionRecord => ({
  id,
  ownerId: 'agent',
  createdBy: 'agent' as const,
  runtime: 'node' as never,
  status: 'stopped',
  url: 'https://example.com/',
  title: 'Example',
  screenshotDataUrl: null,
  createdAt: updatedAt,
  updatedAt,
  lastAction: 'stop',
  message: 'Browser session stopped.',
  profileName: null,
  viewport: { width: 1440, height: 900 },
  cursor: null,
});

test('an ended session drops its screenshot but keeps what the panel shows', () => {
  const session: BrowserSessionRecord = {
    ...endedSession('s1', '2026-12-01T10:00:00.000Z'),
    status: 'ready',
    screenshotDataUrl: 'data:image/jpeg;base64,AAAA',
    cursor: { x: 1, y: 2, actor: 'agent' },
  };
  retireBrowserSession(session, { lastAction: 'expire', message: 'Browser session expired after inactivity.', now: Date.parse('2026-12-01T10:40:00.000Z') });
  assert.equal(session.status, 'stopped');
  assert.equal(session.screenshotDataUrl, null);
  assert.equal(session.cursor, null);
  assert.equal(session.lastAction, 'expire');
  assert.equal(session.message, 'Browser session expired after inactivity.');
  assert.equal(session.updatedAt, '2026-12-01T10:40:00.000Z');
  assert.equal(session.url, 'https://example.com/', 'the page it was on still shows');
});

test('ended sessions are evicted after a while, and beyond a cap, oldest first; ready ones never', () => {
  const now = Date.parse('2026-12-01T12:00:00.000Z');
  const minutesAgo = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
  const entries = new Map<string, BrowserSessionRecord>([
    ['ready-old', { ...endedSession('ready-old', minutesAgo(600)), status: 'ready' }],
    ['stale', endedSession('stale', minutesAgo(30))],
    ...[1, 2, 3, 4, 5, 6].map((minutes) => [`recent-${minutes}`, endedSession(`recent-${minutes}`, minutesAgo(minutes))] as const),
  ]);

  pruneRetiredBrowserSessions(entries, now);
  assert.deepEqual([...entries.keys()].sort(), ['ready-old', 'recent-1', 'recent-2', 'recent-3', 'recent-4', 'recent-5']);
});
