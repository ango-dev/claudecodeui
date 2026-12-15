import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { closeConnection, initializeDatabase, sessionNoticesDb, sessionsDb } from '@/modules/database/index.js';
import { antigravityRuntime } from '@/modules/providers/list/antigravity/antigravity-runtime.provider.js';
import { invalidateAntigravityHistory } from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import type { NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

import { installFakeAgy } from './fixtures/fake-agy-environment.js';

/**
 * agy's history replay carries no times, so each row's time comes from what
 * the runtime saw live. That record lived only in memory: a restart in the
 * middle of a turn lost it, the interrupted turn's rows were stamped after
 * the restart, and the restart notice (dated at boot) showed above the turn
 * it was about. The turn the restart cut off keeps its real times now, and
 * the notice sits between it and the resume turn.
 */

const SERVER_BEFORE_RESTART = fileURLToPath(new URL('./fixtures/agy-server-before-restart.ts', import.meta.url));
const TSX_LOADER = import.meta.resolve('tsx/esm');
const SERVER_TSCONFIG = fileURLToPath(new URL('../../../tsconfig.json', import.meta.url));

let env: Awaited<ReturnType<typeof installFakeAgy>>;
let databasePath: string;
const previousDatabasePath = process.env.DATABASE_PATH;

before(async () => {
  env = await installFakeAgy('agy-restart-history');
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

type Frame = Record<string, any>;

/**
 * Runs a turn in a separate "server" process and kills it (SIGKILL: nothing
 * gets to clean up) once `isCutPoint` matches a frame. Resolves with the
 * frames it sent and agy's session id.
 */
async function runTurnUntilServerDies(prompt: string, isCutPoint: (frame: Frame) => boolean) {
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
  const frames: Frame[] = [];
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });
  const exited = new Promise<void>((resolve) => { child.once('exit', () => resolve()); });

  await new Promise<void>((resolve, reject) => {
    let buffered = '';
    const timer = setTimeout(() => reject(new Error(`The turn never reached its cut point. stderr:\n${stderr}`)), 30_000);
    child.stdout.on('data', (chunk) => {
      buffered += String(chunk);
      const lines = buffered.split('\n');
      buffered = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.startsWith('FRAME ')) {
          continue;
        }
        const frame = JSON.parse(line.slice('FRAME '.length)) as Frame;
        frames.push(frame);
        if (isCutPoint(frame)) {
          clearTimeout(timer);
          child.kill('SIGKILL');
          resolve();
        }
      }
    });
    void exited.then(() => {
      clearTimeout(timer);
      reject(new Error(`The server process ended before the cut point. stderr:\n${stderr}`));
    });
  }).catch((error: unknown) => {
    child.kill('SIGKILL');
    throw error;
  });
  await exited;

  const providerSessionId = frames.find((frame) => frame.kind === 'session_created')?.newSessionId as string | undefined;
  assert.ok(providerSessionId, 'the turn started an agy session');
  return { frames, providerSessionId };
}

/** Waits until the fake agy the dead server left has seen its stdin close and exited. */
async function waitForOrphanedAgy(logPath: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if ((await env.readLog(logPath)).some((entry) => entry.stdinClosed)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('The fake agy of the killed server did not exit.');
}

/** Runs a turn in this (restarted) server process, resuming `providerSessionId`. */
async function runResumeTurn(providerSessionId: string, prompt: string): Promise<void> {
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => providerSessionId,
    resolveResumeModel: async (_sessionId, requested) => requested ?? undefined,
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'gemini-4-neon' }),
    normalizeMessage: () => [],
    isProviderInstalled: async () => true,
  };
  await antigravityRuntime.run(prompt, {
    sessionId: providerSessionId,
    projectPath: env.projectDir,
    cwd: env.projectDir,
  }, { userId: null, send() {}, setSessionId() {} }, context);
}

const label = (message: NormalizedMessage) => {
  if (message.restartNotice) {
    return 'NOTICE';
  }
  if (message.kind === 'tool_use') {
    return `tool_use:${message.toolId}`;
  }
  return `${message.kind}:${message.role ?? ''}:${message.content ?? ''}`;
};

const RESUME_TEXT = 'CloudCLI restarted while you were working. Continue the task.';

test('a turn a restart cut off keeps its times, so the restart notice sits after it', async () => {
  const logPath = env.useScenario({
    prompts: [[
      { type: 'thought', chunks: ['planning'] },
      { type: 'tool', id: 'call_ls', name: 'run_command', kind: 'execute', title: 'ls', rawInput: { CommandLine: 'ls' }, output: 'a.txt' },
      { type: 'text', chunks: ['Half of ', 'the answer'] },
      { type: 'hang' },
    ]],
  });
  const startedAt = Date.now();
  const { providerSessionId } = await runTurnUntilServerDies(
    'Look around and report',
    (frame) => frame.kind === 'stream_delta' && String(frame.content ?? '').includes('the answer'),
  );
  await waitForOrphanedAgy(logPath);

  // The restart: this process never saw the turn live. Recovery posts the
  // notice at boot and then resumes the session.
  const bootAt = new Date();
  sessionsDb.createSession(providerSessionId, 'antigravity', env.projectDir, 'Interrupted turn', new Date(startedAt).toISOString(), bootAt.toISOString(), null);
  sessionNoticesDb.add({ sessionId: providerSessionId, kind: 'restart', detail: { outcome: 'resumed' }, createdAt: bootAt });
  // agy takes its time to open the session again: the resume prompt goes out
  // well after the notice, and the cut-off turn's last rows must not be
  // spread towards it.
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  env.useScenario({ prompts: [[{ type: 'text', chunks: ['Picking up'] }]] });
  await runResumeTurn(providerSessionId, RESUME_TEXT);
  // agy's own last update, as the session synchronizer records it.
  sessionsDb.createSession(providerSessionId, 'antigravity', env.projectDir, 'Interrupted turn', undefined, new Date().toISOString(), null);

  invalidateAntigravityHistory(providerSessionId);
  const history = await sessionsService.fetchHistory(providerSessionId);
  assert.deepEqual(history.messages.map(label), [
    'text:user:Look around and report',
    'thinking::planning',
    'tool_use:call_ls',
    'text:assistant:Half of the answer',
    'NOTICE',
    `text:user:${RESUME_TEXT}`,
    'text:assistant:Picking up',
  ]);

  // The interrupted turn's rows keep the times they happened at, before the restart.
  const times = history.messages.map((message) => Date.parse(String(message.timestamp)));
  for (const [index, at] of times.slice(0, 4).entries()) {
    assert.ok(at >= startedAt && at < bootAt.getTime(), `row ${index} (${label(history.messages[index])}) is dated before the restart`);
  }
  for (let index = 1; index < times.length; index += 1) {
    assert.ok(times[index] >= times[index - 1], `row ${index} is not earlier than row ${index - 1}`);
  }

  // A later reload serves the same order.
  invalidateAntigravityHistory(providerSessionId);
  const again = await sessionsService.fetchHistory(providerSessionId);
  assert.deepEqual(again.messages.map(label), history.messages.map(label));
});
