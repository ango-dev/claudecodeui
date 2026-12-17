import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { withAntigravityAcp } from '@/modules/providers/list/antigravity/antigravity-acp.client.js';
import { antigravityRuntime } from '@/modules/providers/list/antigravity/antigravity-runtime.provider.js';
import {
  AntigravitySessionsProvider,
  invalidateAntigravityHistory,
} from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';
import { antigravityUsageStore } from '@/modules/providers/list/antigravity/antigravity-usage.store.js';
import { createProviderTokenUsageService } from '@/modules/providers/services/provider-token-usage.service.js';
import type { ProviderRuntimeContext } from '@/shared/types.js';

import { installFakeAgy } from './fixtures/fake-agy-environment.js';

/**
 * The Antigravity context ring: what the runtime, the history reader and the
 * token-usage endpoint report for a session. It showed nothing until a turn
 * ran ("until I restart the session") and jumped to values that were not the
 * session's context. Each test below is one way that happened.
 */

const SERVER_BEFORE_RESTART = fileURLToPath(new URL('./fixtures/agy-server-before-restart.ts', import.meta.url));
const TSX_LOADER = import.meta.resolve('tsx/esm');
const SERVER_TSCONFIG = fileURLToPath(new URL('../../../tsconfig.json', import.meta.url));

type Frame = Record<string, any>;

let env: Awaited<ReturnType<typeof installFakeAgy>>;
let databasePath: string;
let appCounter = 0;
const previousDatabasePath = process.env.DATABASE_PATH;

before(async () => {
  env = await installFakeAgy('agy-usage');
  closeConnection();
  databasePath = path.join(env.root, 'auth.db');
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();
});

after(async () => {
  closeConnection();
  if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
  else process.env.DATABASE_PATH = previousDatabasePath;
  await env.restore();
});

/** Runs one turn in this server process; `resumeSessionId` continues an agy session. */
async function runTurn(command: string, resumeSessionId: string | null = null, appSessionId = `app-usage-${++appCounter}`) {
  const frames: Frame[] = [];
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => resumeSessionId,
    resolveResumeModel: async (_sessionId, requested) => requested ?? undefined,
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'gemini-4-neon' }),
    normalizeMessage: () => [],
    isProviderInstalled: async () => true,
  };
  await antigravityRuntime.run(command, {
    sessionId: appSessionId,
    projectPath: env.projectDir,
    cwd: env.projectDir,
  }, { userId: null, send: (frame: Frame) => frames.push(frame), setSessionId() {} }, context);
  const providerSessionId = resumeSessionId
    ?? frames.find((frame) => frame.kind === 'session_created')?.newSessionId as string | undefined;
  assert.ok(providerSessionId, 'the turn has an agy session');
  return { frames, appSessionId, providerSessionId, budgets: budgetsOf(frames) };
}

const budgetsOf = (frames: Frame[]) => frames
  .filter((frame) => frame.kind === 'status' && frame.text === 'token_budget')
  .map((frame) => frame.tokenBudget as Record<string, number>);

/** What the composer ring shows for a budget: `used`, or input + output when `used` is missing or 0. */
const ringValue = (budget: Record<string, any>) => Number(budget.used) || (Number(budget.inputTokens) || 0) + (Number(budget.outputTokens) || 0);

const historyProvider = new AntigravitySessionsProvider();

/** The budget a history page carries. */
const usageOf = (page: { tokenUsage?: unknown }) => page.tokenUsage as Record<string, number> | undefined;

test('two sessions running at once each report only their own context', async () => {
  env.useScenario({
    prompts: [[
      { type: 'usage', used: 'prompt', size: 1048576 },
      { type: 'delay', ms: 150 },
      { type: 'text', chunks: ['a', 'b', 'c'] },
      { type: 'usage', used: 'prompt', size: 1048576 },
    ]],
  });
  const [first, second] = await Promise.all([runTurn('11111'), runTurn('22222')]);

  for (const [turn, used] of [[first, 11111], [second, 22222]] as const) {
    assert.ok(turn.budgets.length > 0, 'the turn reported its context');
    // The new session's empty context first, then only its own.
    assert.deepEqual(turn.budgets.map((budget) => budget.used), [0, used, used, used]);
    const stray = turn.frames.filter((frame) => frame.kind !== 'session_created' && frame.sessionId !== turn.appSessionId);
    assert.deepEqual(stray, []);
    assert.equal(antigravityUsageStore.read(turn.providerSessionId)?.used, used);
  }
});

test('the ring follows agy\'s usage_update, never the prompt result\'s token counts', async () => {
  // A turn of three model requests: agy's context grows from 5,000 to 7,000
  // tokens, and the prompt result counts every request's input (ACP leaves
  // open whether that is the turn's, the session's or the last call's).
  env.useScenario({
    prompts: [[
      { type: 'usage', used: 5000, size: 1048576 },
      { type: 'text', chunks: ['one'] },
      { type: 'usage', used: 7000, size: 1048576 },
    ]],
    promptResultUsage: { inputTokens: 18000, outputTokens: 300, totalTokens: 18300 },
  });
  const turn = await runTurn('three requests');
  // The new session's empty context first.
  assert.deepEqual(turn.budgets.map(ringValue), [0, 5000, 7000, 7000]);
  assert.deepEqual(turn.budgets.at(-1), {
    used: 7000,
    total: 1048576,
    inputTokens: 18000,
    outputTokens: 300,
    breakdown: { input: 18000, output: 300 },
  });

  // A turn in which agy sends no usage_update at all: the prompt result
  // alone must not become the ring's value.
  env.useScenario({
    prompts: [[{ type: 'text', chunks: ['quiet'] }]],
    noTurnEndUsage: true,
    usageAfterRestore: 'none',
    promptResultUsage: { inputTokens: 42000, outputTokens: 10, totalTokens: 42010 },
  });
  const quiet = await runTurn('no usage');
  assert.deepEqual(quiet.budgets.map(ringValue).filter((value) => value !== 0), []);
  assert.equal(antigravityUsageStore.read(quiet.providerSessionId)?.inputTokens, 42000, 'kept for the token breakdown');
});

test('opening a session reads agy\'s context even when it reports it a moment after session/load', async () => {
  // A session CloudCLI has never run or opened (made in agy itself).
  env.useScenario({ prompts: [[{ type: 'text', chunks: ['hi'] }]] });
  const providerSessionId = await withAntigravityAcp({ cwd: env.projectDir }, async (connection) => {
    const created = await connection.request<{ sessionId: string }>('session/new', { cwd: env.projectDir, mcpServers: [] });
    await connection.request('session/prompt', { sessionId: created.sessionId, prompt: [{ type: 'text', text: 'hello' }] }, { timeoutMs: 0 });
    return created.sessionId;
  });
  assert.equal(antigravityUsageStore.read(providerSessionId), null);

  // Real agy works the context out after it has answered session/load; the
  // history reader closed it before that arrived.
  env.useScenario({ usageAfterRestore: { delayMs: 300 } });
  invalidateAntigravityHistory(providerSessionId);
  const opened = await historyProvider.fetchHistory('app-opened', { providerSessionId, projectPath: env.projectDir, limit: null });
  assert.equal(usageOf(opened)?.used, 10267);
  assert.equal(usageOf(opened)?.total, 1048576);
});

test('a history load that finishes after a turn does not put back its older context', async () => {
  env.useScenario({ prompts: [[{ type: 'text', chunks: ['hi'] }]] });
  const { providerSessionId, appSessionId } = await runTurn('hello');

  // The chat opens the session (a slow replay) and a message is sent before
  // the replay ends: the turn reports the newer context first.
  env.useScenario({
    loadDelayMs: 2500,
    prompts: [[{ type: 'usage', used: 20000, size: 1048576 }, { type: 'text', chunks: ['more'] }]],
  });
  invalidateAntigravityHistory(providerSessionId);
  const opening = historyProvider.fetchHistory(appSessionId, { providerSessionId, projectPath: env.projectDir, limit: null });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const turn = await runTurn('go on', providerSessionId, appSessionId);
  assert.equal(turn.budgets.at(-1)?.used, 20000);

  const opened = await opening;
  assert.equal(antigravityUsageStore.read(providerSessionId)?.used, 20000);
  assert.equal(usageOf(opened)?.used, 20000);
});

/**
 * Runs a whole turn in a separate "server" process, which then exits with
 * everything it kept in memory, the way a restart loses it.
 */
async function runTurnInServerThatRestarts(prompt: string): Promise<string> {
  const child = spawn(process.execPath, ['--import', TSX_LOADER, SERVER_BEFORE_RESTART], {
    env: {
      ...process.env,
      DATABASE_PATH: databasePath,
      TSX_TSCONFIG_PATH: SERVER_TSCONFIG,
      AGY_TURN_PROJECT: env.projectDir,
      AGY_TURN_PROMPT: prompt,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += String(chunk); });
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });
  await new Promise<void>((resolve) => { child.once('exit', () => resolve()); });
  const frames = stdout.split('\n')
    .filter((line) => line.startsWith('FRAME '))
    .map((line) => JSON.parse(line.slice('FRAME '.length)) as Frame);
  assert.ok(frames.some((frame) => frame.kind === 'complete'), `the turn completed. stderr:\n${stderr}`);
  const providerSessionId = frames.find((frame) => frame.kind === 'session_created')?.newSessionId as string | undefined;
  assert.ok(providerSessionId, 'the turn started an agy session');
  return providerSessionId;
}

test('after a server restart a session still shows its last context, opened or asked for directly', async () => {
  env.useScenario({ prompts: [[{ type: 'text', chunks: ['done'] }, { type: 'usage', used: 31337, size: 1048576 }]] });
  const providerSessionId = await runTurnInServerThatRestarts('before the restart');
  const now = new Date().toISOString();
  sessionsDb.createSession(providerSessionId, 'antigravity', env.projectDir, 'Restarted', now, now, null);

  // This process is the restarted server: it never saw the turn, and this
  // agy reports nothing when the session is reopened.
  env.useScenario({ usageAfterRestore: 'none' });
  const tokenUsage = await createProviderTokenUsageService().getSessionTokenUsage(providerSessionId);
  assert.equal(tokenUsage.used, 31337);
  assert.equal(tokenUsage.total, 1048576);

  invalidateAntigravityHistory(providerSessionId);
  const opened = await historyProvider.fetchHistory(providerSessionId, { providerSessionId, projectPath: env.projectDir, limit: null });
  assert.equal(usageOf(opened)?.used, 31337);
});
