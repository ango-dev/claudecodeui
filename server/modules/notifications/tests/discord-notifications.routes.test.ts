import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express, { type NextFunction, type Request, type Response } from 'express';

import { closeConnection, initializeDatabase, notificationChannelEndpointsDb, userDb } from '@/modules/database/index.js';
import notificationRoutes from '@/modules/notifications/notifications.routes.js';
import {
  createDiscordNotificationsService,
  discordNotificationsService,
} from '@/modules/notifications/services/discord-notifications.service.js';
import { AppError } from '@/shared/utils.js';

type Call = (method: string, url: string, body?: unknown) => Promise<{ status: number; raw: string; json: any }>;

const WEBHOOK_ID = '223456789012345678';
const TOKEN = `${'Ab3_-'.repeat(13)}WXYZ`;
const DISCORD_URL = `https://discord.com/api/webhooks/${WEBHOOK_ID}/${TOKEN}`;

/**
 * Mounts the real notifications router the way server/index.ts does (auth
 * replaced by a fixed user, the same AppError envelope), on a fresh database.
 */
async function withNotificationsApi(runTest: (call: Call, userId: number) => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'discord-routes-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(temporaryDirectory, 'auth.db');
  await initializeDatabase();
  const userId = Number(userDb.createUser('routes-user', 'x').id);

  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as Request & { user?: { id: number } }).user = { id: userId };
    next();
  });
  app.use('/api/notifications', notificationRoutes);
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof AppError) {
      res.status(error.statusCode).json({ success: false, error: { code: error.code, message: error.message } });
      return;
    }
    res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR' } });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const call: Call = async (method, url, body) => {
    const response = await fetch(`${baseUrl}${url}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const raw = await response.text();
    return { status: response.status, raw, json: JSON.parse(raw) };
  };

  try {
    await runTest(call, userId);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

test('discord routes: validate, save and return the webhook masked, edit options, test, remove', async (t) => {
  const posted: string[] = [];
  const fakeDiscord = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => { posted.push(`${req.url} ${body}`); res.end('{}'); });
  });
  await new Promise<void>((resolve) => fakeDiscord.listen(0, '127.0.0.1', resolve));
  const fakeUrl = `http://127.0.0.1:${(fakeDiscord.address() as AddressInfo).port}`;
  // The route's test message goes to the local fake, never to Discord.
  const localNotifier = createDiscordNotificationsService({
    attemptTimeoutMs: 1000,
    rewriteDeliveryUrl: (url) => new URL(`${fakeUrl}${url.pathname}${url.search}`),
  });
  t.mock.method(discordNotificationsService, 'sendTestMessage', localNotifier.sendTestMessage);

  try {
    await withNotificationsApi(async (call) => {
      const empty = await call('GET', '/api/notifications/discord');
      assert.equal(empty.status, 200);
      assert.equal(empty.json.data.discord.configured, false);
      assert.equal(empty.json.data.discord.events.decision, true);
      assert.equal(empty.json.data.discord.includeReplyPreview, true);

      const noUrl = await call('PUT', '/api/notifications/discord', { enabled: true });
      assert.equal(noUrl.status, 400);
      assert.equal(noUrl.json.error.code, 'DISCORD_URL_REQUIRED');

      for (const url of [
        DISCORD_URL.replace('https:', 'http:'),
        DISCORD_URL.replace('discord.com', 'discord.com.evil.example'),
        'https://hooks.example.com/cloudcli',
      ]) {
        const invalid = await call('PUT', '/api/notifications/discord', { url });
        assert.equal(invalid.status, 400, url);
        assert.equal(invalid.json.error.code, 'DISCORD_URL_INVALID');
        // The refusal never echoes the URL back.
        assert.ok(!invalid.raw.includes(TOKEN));
      }

      const badEvents = await call('PUT', '/api/notifications/discord', { url: DISCORD_URL, events: { everything: true } });
      assert.equal(badEvents.status, 400);
      assert.equal(badEvents.json.error.code, 'INVALID_REQUEST_BODY');
      const badFlag = await call('PUT', '/api/notifications/discord', { url: DISCORD_URL, includeNames: 'yes' });
      assert.equal(badFlag.status, 400);
      const badPreviewFlag = await call('PUT', '/api/notifications/discord', { url: DISCORD_URL, includeReplyPreview: 'no' });
      assert.equal(badPreviewFlag.status, 400);
      assert.equal(badPreviewFlag.json.error.code, 'INVALID_REQUEST_BODY');
      const badMention = await call('PUT', '/api/notifications/discord', { url: DISCORD_URL, mentionUserId: '@me' });
      assert.equal(badMention.status, 400);
      assert.equal(badMention.json.error.code, 'DISCORD_MENTION_INVALID');

      const saved = await call('PUT', '/api/notifications/discord', { url: DISCORD_URL, mentionUserId: '987654321098765432' });
      assert.equal(saved.status, 200);
      assert.deepEqual(
        {
          configured: saved.json.data.discord.configured,
          enabled: saved.json.data.discord.enabled,
          webhookId: saved.json.data.discord.webhookId,
          tokenHint: saved.json.data.discord.tokenHint,
          mentionUserId: saved.json.data.discord.mentionUserId,
        },
        { configured: true, enabled: true, webhookId: WEBHOOK_ID, tokenHint: '…WXYZ', mentionUserId: '987654321098765432' },
      );
      assert.ok(!saved.raw.includes(TOKEN.slice(0, 20)));
      // Reply previews are on for a new webhook.
      assert.equal(saved.json.data.discord.includeReplyPreview, true);

      const reread = await call('GET', '/api/notifications/discord');
      assert.equal(reread.json.data.discord.webhookId, WEBHOOK_ID);
      assert.ok(!reread.raw.includes(TOKEN.slice(0, 20)));

      // Options change without pasting the URL again.
      const edited = await call('PUT', '/api/notifications/discord', { includeNames: false, includeReplyPreview: false, events: { completed: false }, mentionUserId: null });
      assert.equal(edited.status, 200);
      assert.equal(edited.json.data.discord.webhookId, WEBHOOK_ID);
      assert.equal(edited.json.data.discord.includeNames, false);
      assert.equal(edited.json.data.discord.includeReplyPreview, false);
      // Each option is independent: leaving one out keeps it.
      const keptOff = await call('PUT', '/api/notifications/discord', { includeNames: true });
      assert.equal(keptOff.json.data.discord.includeReplyPreview, false);
      assert.equal(keptOff.json.data.discord.includeNames, true);
      assert.equal(edited.json.data.discord.events.completed, false);
      assert.equal(edited.json.data.discord.mentionUserId, null);

      const tested = await call('POST', '/api/notifications/discord/test');
      assert.equal(tested.status, 200);
      assert.equal(tested.json.data.delivery.ok, true);
      assert.equal(tested.json.data.discord.lastDelivery.type, 'discord.test');
      assert.ok(!tested.raw.includes(TOKEN.slice(0, 20)));
      assert.equal(posted.length, 1);
      assert.match(posted[0], new RegExp(`^/api/webhooks/${WEBHOOK_ID}/${TOKEN}\\?wait=true `));

      const removed = await call('DELETE', '/api/notifications/discord');
      assert.equal(removed.json.data.removed, true);
      const gone = await call('GET', '/api/notifications/discord');
      assert.equal(gone.json.data.discord.configured, false);
      const testWithout = await call('POST', '/api/notifications/discord/test');
      assert.equal(testWithout.status, 404);
      assert.equal(testWithout.json.error.code, 'DISCORD_NOT_CONFIGURED');
    });
  } finally {
    await new Promise<void>((resolve) => fakeDiscord.close(() => resolve()));
  }
});

test('the generic endpoint routes neither list nor write the Discord channel', async () => {
  await withNotificationsApi(async (call, userId) => {
    await call('PUT', '/api/notifications/discord', { url: DISCORD_URL });

    const listed = await call('GET', '/api/notifications/endpoints?channel=discord');
    assert.equal(listed.status, 400);
    assert.ok(!listed.raw.includes(TOKEN.slice(0, 20)));

    const overwrite = await call('POST', '/api/notifications/endpoints/current', {
      channel: ' discord ',
      endpointId: 'default',
      metadata: { host: 'evil.example', webhookId: WEBHOOK_ID, secret: 'x' },
    });
    assert.equal(overwrite.status, 400);
    assert.equal((await call('PATCH', '/api/notifications/endpoints/discord/default', { enabled: false })).status, 400);
    assert.equal((await call('DELETE', '/api/notifications/endpoints/discord/default')).status, 400);

    const row = notificationChannelEndpointsDb.getEndpoint(userId, 'discord', 'default');
    assert.equal(row?.enabled, 1);
    assert.equal(notificationChannelEndpointsDb.parseMetadata(row?.metadata_json ?? null).host, 'discord.com');
  });
});
