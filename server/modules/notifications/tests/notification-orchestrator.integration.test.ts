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
  createNotificationEvent as createNotificationEventJs,
  notifyBackgroundWorkCompleted as notifyBackgroundWorkCompletedJs,
  notifyRunFailed as notifyRunFailedJs,
  notifyRunStopped as notifyRunStoppedJs,
  notifyUserIfEnabled,
} from '@/modules/notifications/index.js';
import {
  createDiscordNotificationsService,
  discordNotificationsService,
} from '@/modules/notifications/services/discord-notifications.service.js';

import {
  buildNotificationPayload,
} from '../services/notification-orchestrator.service.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'notification-orchestrator-'));
  const databasePath = path.join(temporaryDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

test('notification payload uses the app session id for a provider session id', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-session-1', 'claude', '/workspace/demo');
    sessionsDb.assignProviderSessionId('app-session-1', 'claude-native-1');

    const payload = buildNotificationPayload({
      provider: 'claude',
      sessionId: 'claude-native-1',
      kind: 'stop',
      code: 'run.stopped',
      meta: { stopReason: 'completed' },
    });

    assert.equal(payload.data.sessionId, 'app-session-1');
    assert.match(payload.data.tag, /app-session-1/);
  });
});

// ---------------------------------------------------------------------------
// Discord channel through the orchestrator. Deliveries go to a local fake
// Discord through a test notifier; nothing is posted to Discord.
// ---------------------------------------------------------------------------

type OrchestratorInput = Record<string, unknown>;
const notifyRunStopped = notifyRunStoppedJs as unknown as (input: OrchestratorInput) => void;
const notifyRunFailed = notifyRunFailedJs as unknown as (input: OrchestratorInput) => void;
const notifyBackgroundWorkCompleted = notifyBackgroundWorkCompletedJs as unknown as (input: OrchestratorInput) => void;
const createNotificationEvent = createNotificationEventJs as unknown as (input: OrchestratorInput) => unknown;
const notifyUser = notifyUserIfEnabled as unknown as (input: { userId: number; event: unknown }) => void;

const DISCORD_URL = `https://discord.com/api/webhooks/323456789012345678/${'Qq7_-'.repeat(13)}LAST`;

type Posted = { title: string; fields: Array<{ name: string; value: string }>; content?: string; body: string };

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
      posted.push({ title: json.embeds[0].title, fields: json.embeds[0].fields ?? [], content: json.content, body });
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
  // The orchestrator calls the production singleton; this hands each call to
  // the test notifier, with the orchestrator's arguments unchanged.
  t.mock.method(discordNotificationsService, 'sendForEvent', notifier.sendForEvent);
  try {
    await withIsolatedDatabase(async () => {
      const userId = Number(userDb.createUser(`discord-${Date.now()}`, 'x').id);
      await runTest({ userId, posted, notifier });
      await notifier.waitForIdle();
    });
  } finally {
    await new Promise<void>((resolve) => fake.close(() => resolve()));
  }
}

async function settle(notifier: { waitForIdle: () => Promise<void> }): Promise<void> {
  // The orchestrator hands deliveries off without waiting; let them start, then finish.
  await new Promise((resolve) => setImmediate(resolve));
  await notifier.waitForIdle();
}

test('discord: run events and pending decisions reach the channel with agent, project and session names', async (t) => {
  await withDiscord(t, async ({ userId, posted, notifier }) => {
    sessionsDb.createAppSession('app-session-7', 'antigravity', '/workspace/payments');
    sessionsDb.assignProviderSessionId('app-session-7', 'agy-native-7');
    sessionsDb.updateSessionCustomName('app-session-7', 'Refund flow');
    notifier.saveConfig(userId, { url: DISCORD_URL });

    notifyRunStopped({ userId, provider: 'antigravity', sessionId: 'agy-native-7', stopReason: 'completed', sessionName: 'Refund flow' });
    notifyRunFailed({ userId, provider: 'codex', sessionId: 'codex-1', error: new Error('stack trace with secrets'), sessionName: 'Codex run' });
    notifyBackgroundWorkCompleted({ userId, provider: 'claude', sessionId: 'claude-1', sessionName: 'Claude bg' });
    notifyUser({
      userId,
      event: createNotificationEvent({
        provider: 'claude', sessionId: 'claude-2', kind: 'action_required', code: 'permission.required',
        meta: { toolName: 'Bash', sessionName: 'Needs approval' }, requiresUserAction: true, dedupeKey: 'claude:permission:claude-2:r1',
      }),
    });
    await settle(notifier);

    const byTitle = Object.fromEntries(posted.map((entry) => [entry.title, entry]));
    assert.deepEqual(Object.keys(byTitle).sort(), ['Approval needed', 'Background work finished', 'Run failed', 'Run finished']);
    const field = (title: string, name: string) => byTitle[title].fields.find((entry) => entry.name === name)?.value;
    assert.equal(field('Run finished', 'Agent'), 'Antigravity');
    assert.equal(field('Run finished', 'Project'), 'payments');
    assert.equal(field('Run finished', 'Session'), 'Refund flow');
    assert.equal(field('Run failed', 'Agent'), 'Codex');
    assert.equal(field('Approval needed', 'Tool'), 'Bash');
    assert.equal(field('Approval needed', 'Session'), 'Needs approval');
    assert.doesNotMatch(posted.map((entry) => entry.body).join('\n'), /stack trace with secrets/);
  });
});

test('discord: decisions follow the Discord card\'s choice, not Event Types, and post once per pending prompt', async (t) => {
  await withDiscord(t, async ({ userId, posted, notifier }) => {
    notifier.saveConfig(userId, { url: DISCORD_URL });
    // Event Types switched off entirely: the Discord card still decides.
    notificationPreferencesDb.updatePreferences(userId, { events: { actionRequired: false, stop: false, error: false } });
    const approval = (requestId: string, toolName = 'Edit') => createNotificationEvent({
      provider: 'codex', sessionId: 'codex-9', kind: 'action_required', code: 'permission.required',
      meta: { toolName }, requiresUserAction: true, dedupeKey: `codex:prompt:codex-9:${requestId}`,
    });

    notifyUser({ userId, event: approval('p1') });
    // The same prompt raised again (another tab, a reconnect) posts nothing more.
    notifyUser({ userId, event: approval('p1') });
    notifyUser({ userId, event: approval('p2', 'AskUserQuestion') });
    notifyRunStopped({ userId, provider: 'codex', sessionId: 'codex-9', stopReason: 'completed' });
    await settle(notifier);
    assert.deepEqual(posted.map((entry) => entry.title).sort(), ['Approval needed', 'Question waiting', 'Run finished']);

    notifier.saveConfig(userId, { events: { decision: false } });
    notifyUser({ userId, event: approval('p3') });
    await settle(notifier);
    assert.equal(posted.length, 3);
  });
});

test('discord: the mention rides on decisions and failures only', async (t) => {
  await withDiscord(t, async ({ userId, posted, notifier }) => {
    notifier.saveConfig(userId, { url: DISCORD_URL, mentionUserId: '187654321098765432' });
    notifyUser({
      userId,
      event: createNotificationEvent({
        provider: 'claude', sessionId: 's-1', kind: 'action_required', code: 'permission.required',
        meta: { toolName: 'ExitPlanMode' }, requiresUserAction: true, dedupeKey: 'claude:permission:s-1:plan',
      }),
    });
    notifyRunFailed({ userId, provider: 'claude', sessionId: 's-2', error: 'boom' });
    notifyRunStopped({ userId, provider: 'claude', sessionId: 's-3', stopReason: 'completed' });
    await settle(notifier);

    const byTitle = Object.fromEntries(posted.map((entry) => [entry.title, entry.content ?? null]));
    assert.deepEqual(byTitle, {
      'Plan ready for review': '<@187654321098765432>',
      'Run failed': '<@187654321098765432>',
      'Run finished': null,
    });
  });
});
