import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import type { ProviderRuntimeContext } from '@/shared/types.js';

import { installFakeAgy } from './fixtures/fake-agy-environment.js';

/**
 * What an Antigravity subagent card holds, live and after a reload, driven
 * through the fake `agy acp`. The fake reports an agent's own work in the
 * shapes ACP defines for subagents (`subagent_update`, a `session` content
 * item on the call, the child's `session/update`s under its own session id,
 * `state_update`); whether real agy 1.5.19 sends them is not recorded, so an
 * agent reported only by its call is covered too.
 */

process.env.ANTIGRAVITY_TOOL_APPROVAL_TIMEOUT_MS = '2000';
const { antigravityRuntime } = await import('@/modules/providers/list/antigravity/antigravity-runtime.provider.js');
const {
  AntigravitySessionsProvider,
  AntigravityUpdateNormalizer,
  invalidateAntigravityHistory,
} = await import('@/modules/providers/list/antigravity/antigravity-sessions.provider.js');
const { AntigravitySessionSynchronizer } = await import('@/modules/providers/list/antigravity/antigravity-session-synchronizer.provider.js');

type Frame = Record<string, any>;

let env: Awaited<ReturnType<typeof installFakeAgy>>;
const previousDatabasePath = process.env.DATABASE_PATH;

before(async () => {
  env = await installFakeAgy('agy-subagents');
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

const runCommand = (id: string, command: string, output: string, failed = false) => ({
  type: 'tool', id, name: 'run_command', kind: 'execute', title: command, rawInput: { CommandLine: command }, output, failed,
});

/** Three agents: one announced with `subagent_update`, one named only by its call's `session` content (and failing), one agy reports nothing of. */
const SCENARIO = {
  prompts: [[
    { type: 'text', chunks: ['Delegating.'] },
    runCommand('call_1', 'pwd', '/project'),
    {
      type: 'subagents',
      agents: [
        {
          id: 'sub-a', title: 'Survey the repo', prompt: 'List what is in the repo', childSessionId: 'child-a',
          steps: [{ type: 'thought', chunks: ['Where ', 'to start'] }, runCommand('call_1', 'ls', 'README.md'), { type: 'text', chunks: ['Found ', 'README.md'] }],
          result: 'The repo holds README.md',
        },
        {
          id: 'sub-b', title: 'Read a missing file', prompt: 'cat x', childSessionId: 'child-b', announce: 'content',
          steps: [runCommand('call_1', 'cat x', 'cat: x: No such file', true)],
          result: 'Could not read x', failed: true,
        },
      ],
    },
    {
      type: 'subagents',
      agents: [{ id: 'sub-c', name: 'browser_subagent', title: 'Open the docs', prompt: 'Open example.com', result: 'The page says hello' }],
    },
    { type: 'text', chunks: ['All done.'] },
  ]],
};

async function runTurn(appSessionId: string) {
  env.useScenario(SCENARIO);
  const frames: Frame[] = [];
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async (_sessionId, requested) => requested ?? undefined,
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'gemini-4-neon' }),
    normalizeMessage: () => [],
    isProviderInstalled: async () => true,
  };
  await antigravityRuntime.run('delegate', {
    sessionId: appSessionId, projectPath: env.projectDir, cwd: env.projectDir, permissionMode: 'bypassPermissions',
  }, { userId: null, send: (frame: Frame) => frames.push(frame), setSessionId() {} }, context);
  return { frames, providerSessionId: frames.find((frame) => frame.kind === 'session_created')?.newSessionId as string };
}

const cardsOf = (frames: Frame[], toolId: string) => frames.filter((frame) => frame.kind === 'tool_use' && frame.toolId === toolId);

let liveTurn: Awaited<ReturnType<typeof runTurn>>;

test('live: each Antigravity agent\'s steps fill its own card, and none reaches the chat as its own row', async () => {
  liveTurn = await runTurn('app-agy-subagents');
  const { frames } = liveTurn;

  const a = cardsOf(frames, 'sub-a');
  assert.equal(a[0].toolName, 'Task');
  assert.equal(a[0].subagent.status, 'running');
  assert.equal(a[0].toolInput.prompt, 'List what is in the repo');
  assert.equal(a.at(-1)?.subagent.status, 'completed');
  assert.equal(a.at(-1)?.subagent.id, 'child-a');
  assert.equal(a.at(-1)?.subagent.activityUnavailable, undefined);

  // Child call ids repeat the parent's (`call_1`), so they are kept apart by session.
  const stepsOf = (parent: string) => frames
    .filter((frame) => frame.parentToolUseId === parent)
    .map((frame) => `${frame.kind}:${frame.toolId ?? frame.content}`);
  assert.deepEqual(stepsOf('sub-a'), ['thinking:Where to start', 'tool_use:child-a:call_1', 'tool_result:child-a:call_1', 'text:Found README.md']);
  assert.deepEqual(stepsOf('sub-b'), ['tool_use:child-b:call_1', 'tool_result:child-b:call_1']);
  assert.equal(frames.find((frame) => frame.toolId === 'child-a:call_1')?.toolInput.command, 'ls');

  const b = cardsOf(frames, 'sub-b').at(-1);
  assert.equal(b?.subagent.status, 'failed');
  assert.equal(b?.subagent.id, 'child-b');
  const bResult = frames.find((frame) => frame.kind === 'tool_result' && frame.toolId === 'sub-b');
  assert.equal(bResult?.isError, true);
  assert.equal(bResult?.content, 'Could not read x');

  // An agent agy reported nothing of but its call: its task and result, and a word that that is all.
  const c = cardsOf(frames, 'sub-c').at(-1);
  assert.equal(c?.subagent.status, 'completed');
  assert.equal(c?.subagent.activityUnavailable, true);
  assert.equal(frames.find((frame) => frame.kind === 'tool_result' && frame.toolId === 'sub-c')?.content, 'The page says hello');

  // The chat's own rows: the parent's command and reply, nothing of the agents'.
  const topLevel = frames.filter((frame) => !frame.parentToolUseId);
  assert.deepEqual(topLevel.filter((frame) => frame.kind === 'stream_delta').map((frame) => frame.content).join(''), 'Delegating.All done.');
  assert.ok(!topLevel.some((frame) => ['thinking', 'text'].includes(frame.kind)));
  assert.equal(frames.find((frame) => frame.kind === 'tool_use' && frame.toolId === 'call_1')?.toolInput.command, 'pwd');
  assert.ok(frames.filter((frame) => frame.toolId === 'call_1').every((frame) => !frame.parentToolUseId));
});

test('history: the cards come back with each agent\'s timeline, status and result; the agents are not sessions', async () => {
  const { providerSessionId } = liveTurn;
  assert.ok(providerSessionId);

  await new AntigravitySessionSynchronizer().synchronize();
  assert.ok(sessionsDb.getSessionByProviderSessionId(providerSessionId));
  for (const child of ['child-a', 'child-b']) {
    assert.equal(sessionsDb.getSessionByProviderSessionId(child), null, `${child} is not a session of its own`);
  }

  invalidateAntigravityHistory();
  const history = await new AntigravitySessionsProvider().fetchHistory('app-agy-subagents', {
    providerSessionId,
    projectPath: env.projectDir,
  });
  const tasks = history.messages.filter((message) => message.toolName === 'Task');
  assert.deepEqual(tasks.map((task) => task.toolId), ['sub-a', 'sub-b', 'sub-c']);
  const [a, b, c] = tasks;

  assert.equal(a.subagent?.status, 'completed');
  assert.deepEqual(a.subagentTools?.map((entry) => `${entry.kind}:${entry.toolName ?? entry.content}`), [
    'thinking:Where to start', 'tool:Bash', 'text:Found README.md',
  ]);
  assert.equal(a.subagentTools?.[1].toolResult?.content, 'README.md');
  // agy's replay has no times; a step stamped with the load's own clock would
  // show the time of the reload in the card, so it carries none.
  assert.deepEqual(a.subagentTools?.map((entry) => entry.timestamp), [undefined, undefined, undefined]);
  assert.equal(a.toolResult?.content, 'The repo holds README.md');

  assert.equal(b.subagent?.status, 'failed');
  assert.equal(b.subagentTools?.[0].toolResult?.isError, true);
  assert.equal(b.toolResult?.isError, true);

  assert.equal(c.subagent?.status, 'completed');
  assert.equal(c.subagent?.activityUnavailable, true);
  assert.equal(c.subagentTools, undefined);
  assert.equal(c.toolResult?.content, 'The page says hello');

  // Nothing of the agents' at top level: only the parent's prompt, command and replies.
  const rows = history.messages.map((message) => `${message.kind}:${message.toolName ?? message.content}`);
  assert.deepEqual(rows, [
    'text:delegate', 'text:Delegating.', 'tool_use:Bash', 'tool_use:Task', 'tool_use:Task', 'tool_use:Task', 'text:All done.',
  ]);
  assert.equal(history.total, rows.length);
});

test('a replayed agent still marked running is not running once its turn is gone, and strangers are dropped', () => {
  const normalizer = new AntigravityUpdateNormalizer({ mode: 'history', sessionId: 's', idPrefix: 'h' });
  const [task] = normalizer.push({ sessionUpdate: 'tool_call', toolCallId: 'sub-1', name: 'invoke_subagent', kind: 'other', title: 'Work', rawInput: { Prompt: 'go' }, status: 'in_progress' });
  normalizer.push({ sessionUpdate: 'subagent_update', sessionId: 'child-1', state: { state: 'running' } });
  assert.deepEqual(normalizer.pushSubagentUpdate('child-1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } }), []);
  assert.deepEqual(normalizer.flush(), [], 'the agent\'s text stays on its card');
  assert.equal(task.subagent?.status, 'stopped');
  assert.deepEqual(task.subagentTools?.map((entry) => entry.content), ['partial']);

  // With its one call already given an agent, another session is not this conversation's.
  assert.equal(normalizer.pushSubagentUpdate('someone-else', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x' } }), null);

  const live = new AntigravityUpdateNormalizer({ mode: 'live', sessionId: 's', idPrefix: 'l' });
  assert.equal(live.pushSubagentUpdate('child-x', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x' } }), null, 'no subagent call, no agent');
});
