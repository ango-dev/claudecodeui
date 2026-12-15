import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { withAntigravityAcp } from '@/modules/providers/list/antigravity/antigravity-acp.client.js';
import {
  recordAntigravityLivePrompt,
  recordAntigravityLiveTool,
  recordAntigravityLiveTurnEnd,
} from '@/modules/providers/list/antigravity/antigravity-history-times.store.js';
import {
  AntigravitySessionsProvider,
  invalidateAntigravityHistory,
} from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';

import { installFakeAgy } from './fixtures/fake-agy-environment.js';

/**
 * agy's `session/load` replay carries no times. History rows used to be
 * stamped "now" on every load, so every row showed the reload time and the
 * chat could not order live rows against them. Each row now keeps the time it
 * was first given: the time the runtime saw it live when CloudCLI ran the
 * turn, else a plausible time bounded by its neighbours and agy's updatedAt.
 */

let env: Awaited<ReturnType<typeof installFakeAgy>>;
const previousDatabasePath = process.env.DATABASE_PATH;

before(async () => {
  env = await installFakeAgy('agy-history-times');
  closeConnection();
  process.env.DATABASE_PATH = path.join(env.root, 'auth.db');
  await initializeDatabase();
});

after(async () => {
  closeConnection();
  if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
  else process.env.DATABASE_PATH = previousDatabasePath;
  await env.restore();
});

const TOOL_TURN = [
  { type: 'thought', chunks: ['planning'] },
  { type: 'tool', id: 'call_ls', name: 'run_command', kind: 'execute', title: 'ls', rawInput: { CommandLine: 'ls' }, output: 'a.txt' },
  { type: 'text', chunks: ['There is ', 'a.txt'] },
];

async function promptedSession(prompts: string[]): Promise<string> {
  return withAntigravityAcp({ cwd: env.projectDir }, async (connection) => {
    const result = await connection.request<any>('session/new', { cwd: env.projectDir, mcpServers: [] });
    for (const text of prompts) {
      await connection.request('session/prompt', { sessionId: result.sessionId, prompt: [{ type: 'text', text }] }, { timeoutMs: 0 });
    }
    return result.sessionId as string;
  });
}

async function readHistory(providerSessionId: string) {
  invalidateAntigravityHistory(providerSessionId);
  const result = await new AntigravitySessionsProvider()
    .fetchHistory('app-times', { providerSessionId, projectPath: env.projectDir, limit: null });
  return result.messages;
}

const times = (messages: Array<{ timestamp?: string }>) => messages.map((message) => Date.parse(String(message.timestamp)));

function assertNonDecreasing(values: number[]): void {
  for (let index = 1; index < values.length; index += 1) {
    assert.ok(values[index] >= values[index - 1], `row ${index} is earlier than row ${index - 1}`);
  }
}

test('every reload serves the same times, in transcript order', async () => {
  env.useScenario({ prompts: [TOOL_TURN] });
  const providerSessionId = await promptedSession(['list files', 'again']);

  const first = await readHistory(providerSessionId);
  assert.ok(first.length >= 6);
  assertNonDecreasing(times(first));
  await new Promise((resolve) => setTimeout(resolve, 20));

  const second = await readHistory(providerSessionId);
  assert.deepEqual(second.map((message) => message.timestamp), first.map((message) => message.timestamp));
  assert.deepEqual(second.map((message) => message.id), first.map((message) => message.id));
});

test('a turn CloudCLI ran keeps the times the runtime saw it live', async () => {
  env.useScenario({ prompts: [TOOL_TURN] });
  const providerSessionId = await promptedSession(['list files']);
  const promptAt = Date.parse('2026-12-14T07:46:30.000Z');
  const toolAt = Date.parse('2026-12-14T07:46:35.000Z');
  const endAt = Date.parse('2026-12-14T07:46:41.000Z');
  recordAntigravityLivePrompt(providerSessionId, [{ type: 'text', text: 'list files' }], promptAt);
  recordAntigravityLiveTool(providerSessionId, 'call_ls', toolAt);
  recordAntigravityLiveTurnEnd(providerSessionId, endAt);

  const messages = await readHistory(providerSessionId);
  const byKind = (kind: string) => messages.find((message) => message.kind === kind)!;
  const user = messages.find((message) => message.kind === 'text' && message.role === 'user')!;
  const reply = messages.find((message) => message.kind === 'text' && message.role === 'assistant')!;
  assert.equal(Date.parse(String(user.timestamp)), promptAt);
  assert.equal(Date.parse(String(byKind('tool_use').timestamp)), toolAt);
  const thinkingAt = Date.parse(String(byKind('thinking').timestamp));
  assert.ok(thinkingAt > promptAt && thinkingAt < toolAt, 'the thought sits between the prompt and the tool');
  const replyAt = Date.parse(String(reply.timestamp));
  assert.ok(replyAt > toolAt && replyAt <= endAt, 'the reply sits between the tool and the end of the turn');
  assertNonDecreasing(times(messages));

  // Stored: a later reload (or a restart, which loses the live records) serves the same.
  const again = await readHistory(providerSessionId);
  assert.deepEqual(again.map((message) => message.timestamp), messages.map((message) => message.timestamp));
});

test('a conversation made outside CloudCLI ends at agy\'s updatedAt, not at the reload time', async () => {
  env.useScenario({ prompts: [[{ type: 'text', chunks: ['hi'] }]] });
  const providerSessionId = await promptedSession(['hello?']);
  const updatedAt = '2026-12-10T09:00:00.000Z';
  sessionsDb.createSession(providerSessionId, 'antigravity', env.projectDir, 'From a terminal', updatedAt, updatedAt, null);

  const messages = await readHistory(providerSessionId);
  const stamps = times(messages);
  assert.ok(stamps.every((value) => value <= Date.parse(updatedAt)), 'no row is later than agy\'s last update');
  assert.ok(stamps.every((value) => value > Date.parse(updatedAt) - 60_000), 'rows sit just before it');
  assertNonDecreasing(stamps);
});

test('the rows that close a turn stay within it, however long before the next prompt it ended', async () => {
  env.useScenario({ prompts: [TOOL_TURN] });
  const providerSessionId = await promptedSession(['list files', 'and again']);
  const firstAt = Date.parse('2026-12-14T08:00:00.000Z');
  const toolAt = Date.parse('2026-12-14T08:00:05.000Z');
  const endAt = Date.parse('2026-12-14T08:00:09.000Z');
  // An hour later: spread evenly up to it, the first turn's reply would sit half an hour after that turn ended.
  const secondAt = Date.parse('2026-12-14T09:00:00.000Z');
  recordAntigravityLivePrompt(providerSessionId, [{ type: 'text', text: 'list files' }], firstAt);
  recordAntigravityLiveTool(providerSessionId, 'call_ls', toolAt);
  recordAntigravityLiveTurnEnd(providerSessionId, endAt);
  recordAntigravityLivePrompt(providerSessionId, [{ type: 'text', text: 'and again' }], secondAt);

  const messages = await readHistory(providerSessionId);
  const second = messages.findIndex((message) => message.kind === 'text' && message.role === 'user' && message.content === 'and again');
  assert.ok(second > 0);
  assert.equal(Date.parse(String(messages[second].timestamp)), secondAt);
  const firstReply = messages.slice(0, second).reverse().find((message) => message.kind === 'text' && message.role === 'assistant')!;
  const replyAt = Date.parse(String(firstReply.timestamp));
  assert.ok(replyAt > toolAt && replyAt <= endAt, 'the first turn\'s reply is dated within that turn');
  assertNonDecreasing(times(messages));
});
