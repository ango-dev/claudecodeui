import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  closeConnection,
  initializeDatabase,
  notificationPreferencesDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
import {
  buildNotificationPayload,
  createNotificationEvent,
  notifyMemoryWatchdogEvent,
  registerDesktopNotificationClient,
  unregisterDesktopNotificationClient,
} from '@/modules/notifications/index.js';
import {
  createDiscordNotificationsService,
  discordNotificationsService,
} from '@/modules/notifications/services/discord-notifications.service.js';

/**
 * The memory watchdog's events through the notifications orchestrator: what
 * Web Push and desktop show, what Discord posts (fixed text and figures, never
 * the command line), and the preferences that gate them. Discord deliveries go
 * to a local fake server, never to Discord.
 */

const notifyMemory = notifyMemoryWatchdogEvent as unknown as (input: Record<string, unknown>) => void;
const createEvent = createNotificationEvent as unknown as (input: Record<string, unknown>) => Record<string, unknown>;
const buildPayload = buildNotificationPayload as unknown as (event: unknown) => { title: string; body: string; data: Record<string, unknown> };

const DISCORD_URL = `https://discord.com/api/webhooks/323456789012345678/${'Qq7_-'.repeat(13)}LAST`;
const GiB = 1024 ** 3;

type Posted = { title: string; description: string; fields: Array<{ name: string; value: string }>; body: string };

async function withDiscord(
  t: TestContext,
  runTest: (context: { userId: number; posted: Posted[]; notifier: ReturnType<typeof createDiscordNotificationsService> }) => Promise<void>,
): Promise<void> {
  const posted: Posted[] = [];
  const fake = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const json = JSON.parse(body);
      posted.push({ title: json.embeds[0].title, description: json.embeds[0].description, fields: json.embeds[0].fields ?? [], body });
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
  const fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
  const notifier = createDiscordNotificationsService({
    attemptTimeoutMs: 1000,
    retryDelaysMs: [20],
    rewriteDeliveryUrl: (url) => new URL(`${fakeUrl}${url.pathname}${url.search}`),
  });
  t.mock.method(discordNotificationsService, 'sendForEvent', notifier.sendForEvent);

  const previousDatabasePath = process.env.DATABASE_PATH;
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'memory-watchdog-notifications-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(temporaryDirectory, 'auth.db');
  await initializeDatabase();
  try {
    const userId = Number(userDb.createUser(`memory-${Date.now()}`, 'x').id);
    await runTest({ userId, posted, notifier });
    await notifier.waitForIdle();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(temporaryDirectory, { recursive: true, force: true });
    await new Promise<void>((resolve) => fake.close(() => resolve()));
  }
}

async function settle(notifier: { waitForIdle: () => Promise<void> }): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await notifier.waitForIdle();
}

test('Web Push and desktop show the watchdog\'s own line under the session\'s name', () => {
  const payload = buildPayload(createEvent({
    provider: 'claude',
    sessionId: null,
    kind: 'error',
    code: 'memory.stopped',
    meta: { message: 'Memory critically low (3% left): stopped `python3 g3.py` (PID 4812, 11.2 GB). The session was told.' },
  }));
  assert.equal(payload.body, 'Claude: Memory critically low (3% left): stopped `python3 g3.py` (PID 4812, 11.2 GB). The session was told.');
  assert.equal(payload.data.code, 'memory.stopped');
  assert.equal(buildPayload(createEvent({ provider: 'system', kind: 'error', code: 'memory.warning', meta: {} })).body, 'System: Memory is running low');
});

test('Discord posts each watchdog event with fixed text and the figures, never the command', async (t) => {
  await withDiscord(t, async ({ userId, posted, notifier }) => {
    sessionsDb.createAppSession('app-mem-1', 'claude', '/workspace/data');
    notifier.saveConfig(userId, { url: DISCORD_URL });

    notifyMemory({
      userId, kind: 'warning', provider: 'claude', sessionId: 'app-mem-1',
      message: '`python3 secret-script.py` uses the most', availablePercent: 9.6, processBytes: 11.2 * GiB, pid: 4812,
    });
    notifyMemory({
      userId, kind: 'stopped', provider: 'claude', sessionId: 'app-mem-1',
      message: 'stopped `python3 secret-script.py`', availablePercent: 2.2, processBytes: 600 * 1024 ** 2, pid: 4812,
    });
    notifyMemory({
      userId, kind: 'untagged', provider: 'system', sessionId: null,
      message: '`java -jar private.jar` was not started by CloudCLI', availablePercent: 1, processBytes: null, pid: 900,
    });
    await settle(notifier);

    const byTitle = Object.fromEntries(posted.map((entry) => [entry.title, entry]));
    assert.deepEqual(Object.keys(byTitle).sort(), ['Memory critically low', 'Memory running low', 'Process stopped to free memory']);
    const field = (title: string, name: string) => byTitle[title].fields.find((entry) => entry.name === name)?.value;
    assert.equal(field('Memory running low', 'Memory left'), '9%');
    assert.equal(field('Memory running low', 'Process memory'), '11.2 GB');
    assert.equal(field('Memory running low', 'Agent'), 'Claude');
    assert.equal(field('Memory running low', 'Project'), 'data');
    assert.equal(field('Process stopped to free memory', 'Process memory'), '600 MB');
    assert.equal(field('Memory critically low', 'Memory left'), '1%');
    assert.equal(field('Memory critically low', 'Process memory'), undefined);
    assert.doesNotMatch(posted.map((entry) => entry.body).join('\n'), /secret-script|private\.jar|python3|java/);
  });
});

test('Discord follows its own "memory" choice; desktop and Web Push ride the Errors event type', async (t) => {
  await withDiscord(t, async ({ userId, posted, notifier }) => {
    // A connected desktop app, as a fake socket that records what it is sent.
    const desktopMessages: string[] = [];
    const socket = { readyState: 1, OPEN: 1, send: (message: string) => { desktopMessages.push(message); }, close: () => {} };
    registerDesktopNotificationClient({ userId, deviceId: 'desk-1', ws: socket as never });
    try {
      notifier.saveConfig(userId, { url: DISCORD_URL, events: { memory: false } });
      notificationPreferencesDb.updatePreferences(userId, {
        channels: { webPush: false, desktop: true },
        events: { actionRequired: true, stop: true, error: true },
      });
      notifyMemory({ userId, kind: 'warning', sessionId: null, message: 'Memory low (10% left)', availablePercent: 10, processBytes: GiB, pid: 1 });
      await settle(notifier);
      assert.equal(posted.length, 0, 'the Discord card\'s memory choice is off');
      assert.equal(desktopMessages.length, 1);
      assert.equal(JSON.parse(desktopMessages[0]).payload.body, 'System: Memory low (10% left)');

      // Errors off silences desktop but not Discord, which has its own choices.
      notifier.saveConfig(userId, { events: { memory: true } });
      notificationPreferencesDb.updatePreferences(userId, {
        channels: { webPush: false, desktop: true },
        events: { actionRequired: true, stop: true, error: false },
      });
      notifyMemory({ userId, kind: 'stopped', sessionId: null, message: 'stopped', availablePercent: 3, processBytes: GiB, pid: 2 });
      await settle(notifier);
      assert.deepEqual(posted.map((entry) => entry.title), ['Process stopped to free memory']);
      assert.equal(desktopMessages.length, 1);
    } finally {
      unregisterDesktopNotificationClient(socket as never);
    }
  });
});
