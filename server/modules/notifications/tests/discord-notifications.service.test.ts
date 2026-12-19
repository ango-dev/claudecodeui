import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { format } from 'node:util';

import {
  closeConnection,
  initializeDatabase,
  notificationChannelEndpointsDb,
  projectsDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
import { createDiscordNotificationsService } from '@/modules/notifications/services/discord-notifications.service.js';
import { AppError } from '@/shared/utils.js';

/**
 * Every delivery here goes to a local fake Discord: the service's
 * `rewriteDeliveryUrl` seam swaps https://discord.com for the fake's
 * http://127.0.0.1 address and keeps the path and query, so the requests the
 * fake sees are the ones Discord would get. Nothing is ever posted to Discord.
 */

type Received = { url: string; headers: http.IncomingHttpHeaders; body: string; json: any; at: number };
type FakeDiscord = { url: string; hits: Received[]; close: () => Promise<void> };
type Respond = (request: http.IncomingMessage, response: http.ServerResponse, hitIndex: number) => void;

const WEBHOOK_ID = '123456789012345678';
const TOKEN = `${'Zx9_-'.repeat(13)}QWER`;
const DISCORD_URL = `https://discord.com/api/webhooks/${WEBHOOK_ID}/${TOKEN}`;
const OWNER_ID = '987654321098765432';
const FAST = { attemptTimeoutMs: 300, retryDelaysMs: [20, 20] };

async function startFakeDiscord(respond: Respond = (_req, res) => {
  res.setHeader('content-type', 'application/json');
  res.end('{"id":"1"}');
}): Promise<FakeDiscord> {
  const hits: Received[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      let json: unknown = null;
      try {
        json = JSON.parse(body);
      } catch {
        // Kept as text.
      }
      hits.push({ url: request.url || '', headers: request.headers, body, json, at: Date.now() });
      respond(request, response, hits.length - 1);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    hits,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

function notifierFor(fake: FakeDiscord, overrides: Parameters<typeof createDiscordNotificationsService>[0] = {}) {
  return createDiscordNotificationsService({
    ...FAST,
    rewriteDeliveryUrl: (url) => new URL(`${fake.url}${url.pathname}${url.search}`),
    ...overrides,
  });
}

async function withDatabase(runTest: (userId: number) => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'discord-notifications-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(temporaryDirectory, 'auth.db');
  await initializeDatabase();
  try {
    await runTest(Number(userDb.createUser('discord-user', 'x').id));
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

function event(fields: Record<string, unknown>) {
  return { provider: 'claude', sessionId: 'app-1', kind: 'stop', code: 'run.stopped', meta: {}, createdAt: '2026-12-14T10:00:00.000Z', ...fields };
}

function captureConsole(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const originals = { log: console.log, warn: console.warn, error: console.error };
  for (const level of ['log', 'warn', 'error'] as const) {
    console[level] = (...args: unknown[]) => {
      lines.push(format(...args));
    };
  }
  return { lines, restore: () => Object.assign(console, originals) };
}

test('URL validation: only https Discord webhook URLs, on Discord\'s own hosts', async () => {
  await withDatabase(async (userId) => {
    const notifier = createDiscordNotificationsService(FAST);
    const save = (url: string) => () => notifier.saveConfig(userId, { url });
    const refused = (url: string) => assert.throws(
      save(url),
      (error: unknown) => error instanceof AppError && error.code === 'DISCORD_URL_INVALID' && error.statusCode === 400,
      url,
    );

    for (const url of [
      `http://discord.com/api/webhooks/${WEBHOOK_ID}/${TOKEN}`,
      `https://discord.com.evil.example/api/webhooks/${WEBHOOK_ID}/${TOKEN}`,
      `https://evil-discord.com/api/webhooks/${WEBHOOK_ID}/${TOKEN}`,
      `https://discord.com.@evil.example/api/webhooks/${WEBHOOK_ID}/${TOKEN}`,
      `https://discord.com@evil.example/api/webhooks/${WEBHOOK_ID}/${TOKEN}`,
      `https://user:pass@discord.com/api/webhooks/${WEBHOOK_ID}/${TOKEN}`,
      `https://discord.com:8443/api/webhooks/${WEBHOOK_ID}/${TOKEN}`,
      `https://discord.com./api/webhooks/${WEBHOOK_ID}/${TOKEN}`,
      `https://discord.gg/api/webhooks/${WEBHOOK_ID}/${TOKEN}`,
      `https://cdn.discordapp.com/api/webhooks/${WEBHOOK_ID}/${TOKEN}`,
      `https://hooks.example.com/api/webhooks/${WEBHOOK_ID}/${TOKEN}`,
      `https://discord.com/api/webhooks/12345/${TOKEN}`,
      `https://discord.com/api/webhooks/${WEBHOOK_ID}`,
      `https://discord.com/api/webhooks/${WEBHOOK_ID}/${TOKEN}/slack`,
      `https://discord.com/api/webhooks/${WEBHOOK_ID}/${TOKEN}?thread_id=abc`,
      `https://discord.com/api/webhooks/${WEBHOOK_ID}/${TOKEN}?redirect=https://evil.example`,
      `https://discord.com/api/channels/${WEBHOOK_ID}/messages`,
      `https://discord.com/api/webhooks/${WEBHOOK_ID}/${'a'.repeat(2100)}`,
      'not a url',
    ]) {
      refused(url);
    }
    assert.equal(notifier.getConfig(userId).configured, false);

    for (const [url, host, threadId] of [
      [DISCORD_URL, 'discord.com', null],
      [`https://discordapp.com/api/webhooks/${WEBHOOK_ID}/${TOKEN}`, 'discordapp.com', null],
      [`https://ptb.discord.com/api/webhooks/${WEBHOOK_ID}/${TOKEN}`, 'ptb.discord.com', null],
      [`https://canary.discord.com/api/webhooks/${WEBHOOK_ID}/${TOKEN}/`, 'canary.discord.com', null],
      [`https://canary.discordapp.com/api/v10/webhooks/${WEBHOOK_ID}/${TOKEN}`, 'canary.discordapp.com', null],
      [`  https://Discord.com/api/webhooks/${WEBHOOK_ID}/${TOKEN}?thread_id=111122223333444455  `, 'discord.com', '111122223333444455'],
    ] as const) {
      const view = notifier.saveConfig(userId, { url });
      assert.deepEqual({ host: view.host, webhookId: view.webhookId, threadId: view.threadId }, { host, webhookId: WEBHOOK_ID, threadId }, url);
    }
  });
});

test('the webhook URL is a secret: stored server-side, shown masked, kept when only options change', async () => {
  await withDatabase(async (userId) => {
    const notifier = createDiscordNotificationsService(FAST);
    assert.throws(
      () => notifier.saveConfig(userId, { enabled: true }),
      (error: unknown) => error instanceof AppError && error.code === 'DISCORD_URL_REQUIRED',
    );

    const view = notifier.saveConfig(userId, { url: DISCORD_URL });
    assert.equal(view.configured, true);
    assert.equal(view.tokenHint, '…QWER');
    assert.ok(!JSON.stringify(view).includes(TOKEN.slice(0, 20)));
    // Defaults: decisions, finished, failed and background work on; a stopped run off; names on.
    assert.deepEqual(view.events, { completed: true, failed: true, cancelled: false, background: true, decision: true, restart: true, memory: true });
    assert.equal(view.includeNames, true);
    assert.deepEqual(view.mentionOn, { decision: true, failed: true });

    // The token sits under `secret`, which every generic endpoint view strips.
    const row = notificationChannelEndpointsDb.getEndpoint(userId, 'discord', 'default');
    const metadata = notificationChannelEndpointsDb.parseMetadata(row?.metadata_json ?? null);
    assert.equal(metadata.secret, TOKEN);
    assert.equal(metadata.url, undefined);

    const edited = notifier.saveConfig(userId, { includeNames: false, events: { cancelled: true }, mentionUserId: OWNER_ID });
    assert.equal(edited.webhookId, WEBHOOK_ID);
    assert.equal(edited.includeNames, false);
    assert.deepEqual(edited.events, { completed: true, failed: true, cancelled: true, background: true, decision: true, restart: true, memory: true });
    assert.equal(edited.mentionUserId, OWNER_ID);
    assert.ok(!JSON.stringify(notifier.getConfig(userId)).includes(TOKEN.slice(0, 20)));

    assert.throws(
      () => notifier.saveConfig(userId, { mentionUserId: '<@123>' }),
      (error: unknown) => error instanceof AppError && error.code === 'DISCORD_MENTION_INVALID',
    );
    assert.equal(notifier.saveConfig(userId, { mentionUserId: '' }).mentionUserId, null);

    assert.equal(notifier.removeConfig(userId), true);
    assert.equal(notifier.getConfig(userId).configured, false);
    assert.equal(notificationChannelEndpointsDb.getEndpoint(userId, 'discord', 'default'), null);
  });
});

test('each run event becomes one compact embed with agent, project, session, duration and timestamp', async () => {
  await withDatabase(async (userId) => {
    const fake = await startFakeDiscord();
    try {
      sessionsDb.createAppSession('app-1', 'claude', '/workspace/shop-api');
      projectsDb.updateCustomProjectName('/workspace/shop-api', 'Shop API');
      const notifier = notifierFor(fake);
      notifier.saveConfig(userId, { url: `${DISCORD_URL}?thread_id=111122223333444455`, events: { cancelled: true } });
      const send = (fields: Record<string, unknown>) => notifier.sendForEvent({
        userId,
        event: event(fields),
        agentName: 'Claude',
        sessionName: 'Fix *login* bug',
      });

      await send({ code: 'run.stopped', meta: { stopReason: 'completed', durationMs: 134_000 } });
      await send({ kind: 'error', code: 'run.failed', meta: { error: 'rm -rf / failed with API_KEY=sk-live-123' } });
      await send({ code: 'run.stopped', meta: { stopReason: 'aborted' } });
      await send({ code: 'run.background_completed' });

      assert.equal(fake.hits.length, 4);
      for (const hit of fake.hits) {
        assert.equal(hit.url, `/api/webhooks/${WEBHOOK_ID}/${TOKEN}?wait=true&thread_id=111122223333444455`);
        assert.equal(hit.headers['content-type'], 'application/json');
        assert.deepEqual(Object.keys(hit.json).sort(), ['allowed_mentions', 'embeds', 'username']);
        assert.equal(hit.json.username, 'CloudCLI');
        assert.equal('avatar_url' in hit.json, false);
        assert.deepEqual(hit.json.allowed_mentions, { parse: [] });
        assert.equal(hit.json.embeds.length, 1);
        assert.equal(hit.json.embeds[0].timestamp, '2026-12-14T10:00:00.000Z');
        assert.equal('url' in hit.json.embeds[0], false, 'no public base URL is configured, so no link');
      }
      const [completed, failed, cancelled, background] = fake.hits.map((hit) => hit.json.embeds[0]);
      assert.deepEqual(
        [completed, failed, cancelled, background].map((embed) => [embed.title, embed.color]),
        [['Run finished', 0x22c55e], ['Run failed', 0xef4444], ['Run stopped', 0x6b7280], ['Background work finished', 0x3b82f6]],
      );
      assert.deepEqual(completed.fields, [
        { name: 'Agent', value: 'Claude', inline: true },
        { name: 'Project', value: 'Shop API', inline: true },
        { name: 'Duration', value: '2m 14s', inline: true },
        // Markdown in a name is shown literally, not rendered.
        { name: 'Session', value: 'Fix \\*login\\* bug', inline: false },
      ]);
      assert.deepEqual(failed.fields.map((field: { name: string }) => field.name), ['Agent', 'Project', 'Session']);
      // The error text is never sent.
      assert.doesNotMatch(fake.hits.map((hit) => hit.body).join('\n'), /rm -rf|sk-live|API_KEY/);
      assert.equal(notifier.getConfig(userId).lastDelivery?.ok, true);
      assert.equal(notifier.getConfig(userId).lastDelivery?.type, 'run.background_completed');
    } finally {
      await fake.close();
    }
  });
});

test('every kind of pending decision is posted once, saying only what waits', async () => {
  await withDatabase(async (userId) => {
    const fake = await startFakeDiscord();
    try {
      const notifier = notifierFor(fake);
      notifier.saveConfig(userId, { url: DISCORD_URL });
      const decide = (fields: Record<string, unknown>) => notifier.sendForEvent({
        userId,
        event: event({ kind: 'action_required', requiresUserAction: true, ...fields }),
        agentName: 'Codex',
      });
      const secretText = 'SECRET-QUESTION-TEXT';

      const cases: Array<[Record<string, unknown>, string, string | null]> = [
        // Claude, Codex, Antigravity and OpenCode tool approvals.
        [{ code: 'permission.required', meta: { toolName: 'Bash' }, dedupeKey: 'claude:permission:a:1' }, 'Approval needed', 'Bash'],
        [{ code: 'permission.required', meta: { toolName: 'Network' }, dedupeKey: 'codex:prompt:a:2' }, 'Approval needed', 'Network'],
        // AskUserQuestion and ExitPlanMode reach the chat as tool prompts.
        [{ code: 'permission.required', meta: { toolName: 'AskUserQuestion' }, dedupeKey: 'claude:permission:a:3' }, 'Question waiting', null],
        [{ code: 'permission.required', meta: { toolName: 'ExitPlanMode' }, dedupeKey: 'claude:permission:a:4' }, 'Plan ready for review', null],
        // Antigravity's switch_mode prompt, marked as a plan by its runtime.
        [{ provider: 'antigravity', code: 'permission.required', meta: { toolName: 'Tool', decision: 'plan' }, dedupeKey: 'antigravity:permission:a:5' }, 'Plan ready for review', null],
        // Codex/OpenCode questions (Codex's in any mode) and Claude's MCP elicitation forms.
        [{ code: 'agent.notification', meta: { message: secretText, decision: 'question' }, dedupeKey: 'codex:prompt:a:6' }, 'Question waiting', null],
        [{ code: 'agent.notification', meta: { message: `server asks: ${secretText}`, decision: 'question' }, dedupeKey: 'claude:elicitation:a:7' }, 'Question waiting', null],
        // Antigravity's questions (CloudCLI's AskUserQuestion tool), as its runtime raises them.
        [{ provider: 'antigravity', code: 'agent.notification', meta: { message: secretText, decision: 'question' }, dedupeKey: 'antigravity:question:a:9' }, 'Question waiting', null],
        // Anything else raised as needing the owner.
        [{ code: 'agent.notification', meta: { message: secretText, notificationType: 'something_new' }, dedupeKey: 'claude:hook:a:8' }, 'Input needed', null],
      ];
      for (const [fields, title, tool] of cases) {
        const delivery = await decide(fields);
        assert.equal(delivery?.ok, true, title);
        const embed = fake.hits.at(-1)?.json.embeds[0];
        assert.equal(embed.title, title);
        assert.equal(embed.color, 0xf59e0b);
        const toolField = embed.fields.find((field: { name: string }) => field.name === 'Tool');
        assert.equal(toolField?.value ?? null, tool);
        if (tool) {
          assert.equal(embed.description, `Approval for **${tool}** is waiting.`);
        }
      }
      assert.equal(fake.hits.length, cases.length);
      assert.deepEqual(
        fake.hits.map((hit) => hit.json.embeds[0].title).length,
        cases.length,
      );
      assert.doesNotMatch(fake.hits.map((hit) => hit.body).join('\n'), /SECRET-QUESTION-TEXT|server asks/);
      assert.equal(notifier.getConfig(userId).lastDelivery?.type, 'decision.input');

      // Claude's Notification hook repeats prompts announced by their own
      // events (or is not a decision); those are not posted again.
      for (const notificationType of ['permission_prompt', 'elicitation_dialog', 'idle_prompt', 'auth_success']) {
        assert.equal(await decide({ code: 'agent.notification', meta: { message: 'x', notificationType }, dedupeKey: `hook:${notificationType}` }), null);
      }
      // The same pending decision raised again posts nothing.
      assert.equal(await decide({ code: 'permission.required', meta: { toolName: 'Bash' }, dedupeKey: 'claude:permission:a:1' }), null);
      // Informational events are never posted.
      assert.equal(await notifier.sendForEvent({ userId, event: event({ kind: 'info', code: 'agent.notification', meta: { message: 'hi' } }) }), null);
      assert.equal(fake.hits.length, cases.length);
    } finally {
      await fake.close();
    }
  });
});

test('names are left out when the option is off, and unchosen events are not sent', async () => {
  await withDatabase(async (userId) => {
    const fake = await startFakeDiscord();
    try {
      sessionsDb.createAppSession('app-1', 'claude', '/workspace/secret-project');
      const notifier = notifierFor(fake);
      notifier.saveConfig(userId, { url: DISCORD_URL, includeNames: false, events: { decision: false } });

      assert.equal(await notifier.sendForEvent({
        userId,
        event: event({ kind: 'action_required', code: 'permission.required', meta: { toolName: 'Bash' }, dedupeKey: 'k1' }),
      }), null);
      // A stopped run is off by default.
      assert.equal(await notifier.sendForEvent({ userId, event: event({ meta: { stopReason: 'aborted' } }) }), null);

      await notifier.sendForEvent({ userId, event: event({ meta: { stopReason: 'completed' } }), agentName: 'Claude', sessionName: 'Private session title' });
      assert.equal(fake.hits.length, 1);
      assert.deepEqual(fake.hits[0].json.embeds[0].fields, [{ name: 'Agent', value: 'Claude', inline: true }]);
      assert.doesNotMatch(fake.hits[0].body, /secret-project|Private session title/);

      // Disabled: nothing at all.
      notifier.saveConfig(userId, { enabled: false });
      assert.equal(await notifier.sendForEvent({ userId, event: event({ meta: { stopReason: 'completed' } }) }), null);
      assert.equal(fake.hits.length, 1);
    } finally {
      await fake.close();
    }
  });
});

test('the mention goes only on the chosen events, and allowed_mentions names only that user', async () => {
  await withDatabase(async (userId) => {
    const fake = await startFakeDiscord();
    try {
      const notifier = notifierFor(fake);
      notifier.saveConfig(userId, { url: DISCORD_URL, mentionUserId: OWNER_ID, mentionOn: { decision: true, failed: false } });
      const approval = event({ kind: 'action_required', code: 'permission.required', meta: { toolName: 'Bash' }, dedupeKey: 'm1' });

      await notifier.sendForEvent({ userId, event: approval, sessionName: '@everyone look' });
      await notifier.sendForEvent({ userId, event: event({ kind: 'error', code: 'run.failed' }) });
      await notifier.sendForEvent({ userId, event: event({ meta: { stopReason: 'completed' } }) });
      const [decision, failed, completed] = fake.hits.map((hit) => hit.json);
      assert.equal(decision.content, `<@${OWNER_ID}>`);
      assert.deepEqual(decision.allowed_mentions, { parse: [], users: [OWNER_ID] });
      assert.equal(failed.content, undefined);
      assert.deepEqual(failed.allowed_mentions, { parse: [] });
      assert.equal(completed.content, undefined);

      notifier.saveConfig(userId, { mentionOn: { decision: false, failed: true } });
      await notifier.sendForEvent({ userId, event: event({ kind: 'action_required', code: 'permission.required', meta: { toolName: 'Edit' }, dedupeKey: 'm2' }) });
      await notifier.sendForEvent({ userId, event: event({ kind: 'error', code: 'run.failed', sessionId: 'other' }) });
      assert.equal(fake.hits[3].json.content, undefined);
      assert.equal(fake.hits[4].json.content, `<@${OWNER_ID}>`);
      assert.deepEqual(fake.hits[4].json.allowed_mentions, { parse: [], users: [OWNER_ID] });

      // The test message never mentions anyone.
      await notifier.sendTestMessage(userId);
      assert.equal(fake.hits[5].json.content, undefined);
      assert.equal(fake.hits[5].json.embeds[0].title, 'CloudCLI test message');
    } finally {
      await fake.close();
    }
  });
});

test('429: retry_after from the body is honoured instead of the default backoff', async () => {
  await withDatabase(async (userId) => {
    const fake = await startFakeDiscord((_req, res, index) => {
      res.setHeader('content-type', 'application/json');
      if (index === 0) {
        res.statusCode = 429;
        res.end(JSON.stringify({ message: 'You are being rate limited.', retry_after: 0.3, global: false }));
        return;
      }
      res.end('{}');
    });
    try {
      const notifier = notifierFor(fake, { retryDelaysMs: [5000, 5000] });
      notifier.saveConfig(userId, { url: DISCORD_URL });
      const delivery = await notifier.sendForEvent({ userId, event: event({ meta: { stopReason: 'completed' } }) });
      assert.deepEqual({ ok: delivery?.ok, attempts: delivery?.attempts, status: delivery?.status }, { ok: true, attempts: 2, status: 200 });
      const waited = fake.hits[1].at - fake.hits[0].at;
      assert.ok(waited >= 280 && waited < 3000, `waited ${waited} ms`);
      assert.equal(fake.hits[0].body, fake.hits[1].body);
    } finally {
      await fake.close();
    }
  });
});

test('429: the rate-limit headers are honoured, waits past the cap are not, and attempts stay bounded', async () => {
  await withDatabase(async (userId) => {
    let mode: 'header' | 'long' | 'always' = 'header';
    const fake = await startFakeDiscord((_req, res, index) => {
      if (mode === 'header' && index === 0) {
        res.statusCode = 429;
        res.setHeader('x-ratelimit-reset-after', '0.25');
        res.end();
        return;
      }
      if (mode === 'long') {
        res.statusCode = 429;
        res.setHeader('retry-after', '60');
        res.end();
        return;
      }
      if (mode === 'always') {
        res.statusCode = 429;
        res.setHeader('content-type', 'application/json');
        res.end('{"retry_after":0.05}');
        return;
      }
      res.end('{}');
    });
    try {
      const notifier = notifierFor(fake, { retryDelaysMs: [5000, 5000], maxRateLimitWaitMs: 1000 });
      notifier.saveConfig(userId, { url: DISCORD_URL });
      const send = (sessionId: string) => notifier.sendForEvent({ userId, event: event({ sessionId, meta: { stopReason: 'completed' } }) });

      const fromHeader = await send('h1');
      assert.deepEqual({ ok: fromHeader?.ok, attempts: fromHeader?.attempts }, { ok: true, attempts: 2 });
      assert.ok(fake.hits[1].at - fake.hits[0].at >= 230);

      mode = 'long';
      const before = fake.hits.length;
      const startedAt = Date.now();
      const tooLong = await send('h2');
      assert.deepEqual({ ok: tooLong?.ok, error: tooLong?.error, status: tooLong?.status, attempts: tooLong?.attempts }, { ok: false, error: 'httpStatus', status: 429, attempts: 1 });
      assert.equal(fake.hits.length - before, 1);
      assert.ok(Date.now() - startedAt < 1000, 'a minute-long rate limit is not waited out');

      mode = 'always';
      // The bucket from the minute-long answer is capped at 1 s before the next try.
      const stillLimited = await send('h3');
      assert.deepEqual({ ok: stillLimited?.ok, status: stillLimited?.status, attempts: stillLimited?.attempts }, { ok: false, status: 429, attempts: 3 });
      assert.equal(notifier.getConfig(userId).lastDelivery?.status, 429);
    } finally {
      await fake.close();
    }
  });
});

test('a bucket reported empty pauses the next delivery to that webhook', async () => {
  await withDatabase(async (userId) => {
    const fake = await startFakeDiscord((_req, res) => {
      res.setHeader('x-ratelimit-remaining', '0');
      res.setHeader('x-ratelimit-reset-after', '0.3');
      res.end('{}');
    });
    try {
      const notifier = notifierFor(fake);
      notifier.saveConfig(userId, { url: DISCORD_URL });
      await notifier.sendForEvent({ userId, event: event({ sessionId: 'b1', meta: { stopReason: 'completed' } }) });
      await notifier.sendForEvent({ userId, event: event({ sessionId: 'b2', meta: { stopReason: 'completed' } }) });
      assert.equal(fake.hits.length, 2);
      assert.ok(fake.hits[1].at - fake.hits[0].at >= 250, `waited ${fake.hits[1].at - fake.hits[0].at} ms`);
    } finally {
      await fake.close();
    }
  });
});

test('the token never reaches logs, the stored status or the Settings view; failures log host and webhook id', async () => {
  await withDatabase(async (userId) => {
    const fake = await startFakeDiscord((_req, res) => {
      res.statusCode = 404;
      res.end('{"message":"Unknown Webhook","code":10015}');
    });
    const captured = captureConsole();
    try {
      const notifier = notifierFor(fake);
      notifier.saveConfig(userId, { url: DISCORD_URL });
      const delivery = await notifier.sendForEvent({ userId, event: event({ kind: 'error', code: 'run.failed' }) });
      const tested = await notifier.sendTestMessage(userId);
      captured.restore();

      assert.deepEqual({ ok: delivery?.ok, error: delivery?.error, status: delivery?.status, attempts: delivery?.attempts }, { ok: false, error: 'httpStatus', status: 404, attempts: 1 });
      assert.deepEqual({ ok: tested.delivery.ok, status: tested.delivery.status, type: tested.delivery.type }, { ok: false, status: 404, type: 'discord.test' });
      const output = captured.lines.join('\n');
      assert.match(output, /Discord delivery failed/);
      assert.match(output, new RegExp(WEBHOOK_ID));
      for (const text of [output, JSON.stringify(tested), JSON.stringify(notifier.getConfig(userId))]) {
        assert.ok(!text.includes(TOKEN), 'the token must not appear');
        assert.ok(!text.includes(TOKEN.slice(0, 16)), 'no part of the token beyond its hint may appear');
        assert.doesNotMatch(text, /Unknown Webhook/);
      }
    } finally {
      captured.restore();
      await fake.close();
    }
  });
});

test('a stored row that breaks the URL rules is not sent, and a replaced webhook gets no retry', async () => {
  await withDatabase(async (userId) => {
    const plan: Array<() => void> = [];
    const fake = await startFakeDiscord((_req, res) => {
      plan.shift()?.();
      res.statusCode = 500;
      res.end();
    });
    try {
      const notifier = notifierFor(fake);
      // Written behind the service's back, as a manual edit could.
      notificationChannelEndpointsDb.upsertEndpoint({
        userId,
        channel: 'discord',
        endpointId: 'default',
        metadata: { host: 'evil.example', webhookId: WEBHOOK_ID, secret: TOKEN },
        enabled: true,
      });
      const rejected = await notifier.sendForEvent({ userId, event: event({ meta: { stopReason: 'completed' } }) });
      assert.deepEqual({ error: rejected?.error, attempts: rejected?.attempts }, { error: 'invalidUrl', attempts: 1 });
      assert.equal(fake.hits.length, 0);

      notifier.saveConfig(userId, { url: DISCORD_URL });
      plan.push(() => notifier.saveConfig(userId, { url: `https://discord.com/api/webhooks/${WEBHOOK_ID}/${'b'.repeat(68)}` }));
      const replaced = await notifier.sendForEvent({ userId, event: event({ sessionId: 'r2', meta: { stopReason: 'completed' } }) });
      assert.deepEqual({ status: replaced?.status, attempts: replaced?.attempts }, { status: 500, attempts: 1 });
      assert.equal(notifier.getConfig(userId).lastDelivery, null, 'the old webhook\'s outcome is not shown for the new one');
    } finally {
      await fake.close();
    }
  });
});

test('a hanging Discord never blocks the caller: the attempts time out and nothing rejects', async () => {
  await withDatabase(async (userId) => {
    const fake = await startFakeDiscord(() => {});
    try {
      const notifier = notifierFor(fake, { attemptTimeoutMs: 120, retryDelaysMs: [10, 10] });
      notifier.saveConfig(userId, { url: DISCORD_URL });
      const startedAt = performance.now();
      const pending = notifier.sendForEvent({ userId, event: event({ meta: { stopReason: 'completed' } }) });
      assert.ok(performance.now() - startedAt < 50, 'sendForEvent must not wait for Discord');
      const delivery = await pending;
      assert.deepEqual({ ok: delivery?.ok, error: delivery?.error, attempts: delivery?.attempts }, { ok: false, error: 'timeout', attempts: 3 });
      assert.equal(notifier.getConfig(userId).lastDelivery?.error, 'timeout');
    } finally {
      await fake.close();
    }
  });
});

test('the test message needs a configured webhook and is sent while disabled', async () => {
  await withDatabase(async (userId) => {
    const fake = await startFakeDiscord();
    try {
      const notifier = notifierFor(fake);
      await assert.rejects(notifier.sendTestMessage(userId), (error: unknown) => error instanceof AppError && error.code === 'DISCORD_NOT_CONFIGURED');
      notifier.saveConfig(userId, { url: DISCORD_URL, enabled: false });
      const { delivery, discord } = await notifier.sendTestMessage(userId);
      assert.equal(delivery.ok, true);
      assert.equal(discord.lastDelivery?.type, 'discord.test');
      assert.equal(fake.hits[0].json.embeds[0].color, 0x5865f2);
    } finally {
      await fake.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Reply previews: a finished run's final reply (or a failed run's error) as
// the embed's description, like a phone notification from the Claude app.
// ---------------------------------------------------------------------------

async function withPreviewNotifier(
  runTest: (context: {
    userId: number;
    notifier: ReturnType<typeof createDiscordNotificationsService>;
    fake: FakeDiscord;
    preview: (previewText: string | null, fields?: Record<string, unknown>) => Promise<any>;
  }) => Promise<void>,
): Promise<void> {
  await withDatabase(async (userId) => {
    const fake = await startFakeDiscord();
    try {
      const notifier = notifierFor(fake);
      notifier.saveConfig(userId, { url: DISCORD_URL });
      let sequence = 0;
      // Posts one event and returns the embed Discord received.
      const preview = async (previewText: string | null, fields: Record<string, unknown> = {}) => {
        sequence += 1;
        const before = fake.hits.length;
        await notifier.sendForEvent({
          userId,
          event: event({ sessionId: `preview-${sequence}`, meta: { stopReason: 'completed' }, ...fields }),
          agentName: 'Claude',
          previewText,
        });
        return fake.hits.length > before ? fake.hits.at(-1)?.json.embeds[0] : null;
      };
      await runTest({ userId, notifier, fake, preview });
    } finally {
      await fake.close();
    }
  });
}

test('preview: a short reply is posted as plain text with its markdown flattened', async () => {
  await withPreviewNotifier(async ({ preview, notifier, userId }) => {
    assert.equal(notifier.getConfig(userId).includeReplyPreview, true, 'on by default');

    const embed = await preview([
      '## Fixed',
      '',
      '**The login bug** is fixed in [auth.ts](src/auth.ts): the `session_token` check',
      'ran *before* the cookie was read. Docs: [guide](https://example.com/docs/a_b_c) and <https://example.com/x>.',
    ].join('\n'));
    assert.equal(embed.title, 'Run finished');
    assert.equal(
      embed.description,
      'Fixed\nThe login bug is fixed in auth.ts: the session\\_token check ran before the cookie was read. '
        + 'Docs: guide (https://example.com/docs/a_b_c) and https://example.com/x.',
    );
    // The agent and other fields are unchanged.
    assert.deepEqual(embed.fields.map((field: { name: string }) => field.name), ['Agent']);
  });
});

test('preview: code blocks collapse to a marker, lists and tables to lines, whitespace collapses', async () => {
  await withPreviewNotifier(async ({ preview }) => {
    const embed = await preview([
      'Here is the fix:',
      '',
      '```ts',
      'const secretValue = computeTheThing();',
      'export default secretValue;',
      '```',
      '',
      '```',
      'npm test',
      '```',
      '',
      'Changed    files:',
      '- `src/a.ts` — new   helper',
      '  wrapped onto a second line',
      '* [ ] follow-up',
      '1. first',
      '',
      '| File | Lines |',
      '|------|------:|',
      '| a.ts | 12 |',
      '',
      '---',
      '> quoted note',
    ].join('\n'));
    assert.equal(embed.description, [
      'Here is the fix:',
      '[ts code]',
      '[code]',
      'Changed files:',
      '• src/a.ts — new helper wrapped onto a second line',
      '☐ follow-up',
      '\\1. first',
      'File · Lines',
    ].join('\n'), 'at most eight lines');
    assert.doesNotMatch(embed.description, /computeTheThing|npm test|```/);

    // A reply that opens with code is previewed from its first words.
    const opensWithCode = await preview('```diff\n- a\n+ b\n```\nRenamed the flag everywhere.');
    assert.equal(opensWithCode.description, 'Renamed the flag everywhere.');
    // A reply cut off inside a code block still says code was there.
    const unclosed = await preview('Started on it:\n```py\nprint(1)');
    assert.equal(unclosed.description, 'Started on it:\n[py code]');
  });
});

test('preview: a long reply is cut at a sentence or word boundary, with an ellipsis', async () => {
  await withPreviewNotifier(async ({ preview }) => {
    const sentence = 'The migration now runs inside one transaction so a failure leaves nothing half applied.';
    const sentences = await preview(Array.from({ length: 12 }, () => sentence).join(' '));
    assert.ok(sentences.description.length <= 450, `${sentences.description.length} characters`);
    assert.ok(sentences.description.endsWith('applied. …'), sentences.description.slice(-30));

    const words = await preview(`${'word '.repeat(200)}end`);
    assert.ok(words.description.length <= 450);
    assert.match(words.description, /(?:^| )word…$/, 'whole words only');

    const unbroken = await preview('x'.repeat(2000));
    assert.equal(unbroken.description, `${'x'.repeat(449)}…`);

    // Emoji are never split into half a character.
    const emoji = await preview('🙂'.repeat(600));
    assert.doesNotMatch(emoji.description, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });
});

test('preview: a reply that ends on a summary is previewed from its summary', async () => {
  await withPreviewNotifier(async ({ preview }) => {
    const steps = Array.from({ length: 6 }, (_, index) => `Step ${index + 1}: looked at module ${index + 1} in detail.`).join('\n\n');
    const withHeading = await preview(`${steps}\n\n## Summary\n\n- Fixed the race in the queue.\n- Added two tests.\n\n## Next steps\n\nShip it.`);
    assert.equal(withHeading.description, '• Fixed the race in the queue.\n• Added two tests.');

    const withLead = await preview(`${steps}\n\nIn short, the queue no longer drops messages.`);
    assert.equal(withLead.description, 'In short, the queue no longer drops messages.');

    // Otherwise the opening is what is previewed.
    const opening = await preview(`Done: the queue no longer drops messages.\n\n${steps}`);
    assert.ok(opening.description.startsWith('Done: the queue no longer drops messages.\nStep 1:'));
  });
});

test('preview: mentions and markdown in the reply cannot ping anyone or render', async () => {
  await withPreviewNotifier(async ({ preview, fake }) => {
    const embed = await preview('@everyone and @here: ping <@123456789012345678>, <@&223456789012345678> and <#323456789012345678>.\n# not a heading\n-# not subtext\n||spoiler|| ~~gone~~ `<@1>`');
    assert.equal(
      embed.description,
      '@\u200beveryone and @\u200bhere: ping \\<@123456789012345678\\>, \\<@&223456789012345678\\> and \\<#323456789012345678\\>.\n'
        + 'not a heading\n\\-# not subtext spoiler gone \\<@1\\>',
    );
    assert.deepEqual(fake.hits.at(-1)?.json.allowed_mentions, { parse: [] });
    assert.equal(fake.hits.at(-1)?.json.content, undefined);
  });
});

test('preview: whatever the reply, the post stays inside Discord\'s embed limits', async () => {
  await withPreviewNotifier(async ({ preview, fake }) => {
    const hostile = `${'*_<@everyone>|~`'.repeat(20_000)}\n${'line\n'.repeat(5000)}`;
    const embed = await preview(hostile, { meta: { stopReason: 'completed', durationMs: 5000 } });
    assert.ok(embed.description.length <= 4096);
    const total = embed.title.length + embed.description.length
      + embed.fields.reduce((sum: number, field: { name: string; value: string }) => sum + field.name.length + field.value.length, 0);
    assert.ok(total <= 6000, `${total} characters`);
    assert.ok(Buffer.byteLength(fake.hits.at(-1)?.body ?? '') < 16_000);
  });
});

test('preview: a failed run previews the first line of its error; other events never preview', async () => {
  await withPreviewNotifier(async ({ preview, notifier, userId }) => {
    notifier.saveConfig(userId, { events: { cancelled: true } });
    const failed = await preview('Error: **spawn** claude ENOENT\n    at ChildProcess._handle (node:internal)\n', { kind: 'error', code: 'run.failed' });
    assert.equal(failed.title, 'Run failed');
    assert.equal(failed.description, 'Error: spawn claude ENOENT');

    const longError = await preview(`Request failed: ${'quota exceeded for this model '.repeat(20)}`, { kind: 'error', code: 'run.failed' });
    assert.ok(longError.description.length <= 200);

    const background = await preview('The build finished: all 312 tests pass.', { code: 'run.background_completed' });
    assert.equal(background.description, 'The build finished: all 312 tests pass.');

    // A stopped run and every decision keep their fixed text.
    const stopped = await preview('partial words', { meta: { stopReason: 'aborted' } });
    assert.equal(stopped.description, 'The run was stopped before it finished.');
    const approval = await preview('SECRET-REPLY', {
      kind: 'action_required', requiresUserAction: true, code: 'permission.required', meta: { toolName: 'Bash' }, dedupeKey: 'pv-1',
    });
    assert.equal(approval.description, 'Approval for **Bash** is waiting.');
    const question = await preview('SECRET-REPLY', {
      kind: 'action_required', requiresUserAction: true, code: 'permission.required', meta: { toolName: 'AskUserQuestion' }, dedupeKey: 'pv-2',
    });
    assert.equal(question.description, 'The agent asked you a question.');

    // Nothing to preview (an empty reply): the fixed text.
    assert.equal((await preview('   \n\n')).description, 'The agent finished its turn.');
    assert.equal((await preview(null)).description, 'The agent finished its turn.');
  });
});

test('preview: turned off, no reply or error text is posted; a webhook saved before the option previews', async () => {
  await withPreviewNotifier(async ({ preview, notifier, userId, fake }) => {
    const off = notifier.saveConfig(userId, { includeReplyPreview: false });
    assert.equal(off.includeReplyPreview, false);
    // Independent of the names option.
    assert.equal(off.includeNames, true);
    assert.equal((await preview('SECRET-REPLY-TEXT')).description, 'The agent finished its turn.');
    assert.equal(
      (await preview('SECRET-ERROR-TEXT', { kind: 'error', code: 'run.failed' })).description,
      'The run ended with an error. Open CloudCLI for details.',
    );
    assert.doesNotMatch(fake.hits.map((hit) => hit.body).join('\n'), /SECRET-/);

    // A row written before the option existed has no `includeReplyPreview`: on.
    const row = notificationChannelEndpointsDb.getEndpoint(userId, 'discord', 'default');
    const metadata = notificationChannelEndpointsDb.parseMetadata(row?.metadata_json ?? null);
    delete metadata.includeReplyPreview;
    notificationChannelEndpointsDb.upsertEndpoint({ userId, channel: 'discord', endpointId: 'default', metadata, enabled: true });
    assert.equal(notifier.getConfig(userId).includeReplyPreview, true);
    assert.equal((await preview('Back on.')).description, 'Back on.');
  });
});
