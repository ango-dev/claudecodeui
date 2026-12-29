import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import type { ProviderRuntimeContext } from '@/shared/index.js';

/**
 * What a Codex subagent card holds, live and after a reload.
 *
 * The shapes are the ones `codex app-server` 0.177.4 produced when driven
 * through a `spawn_agent` by a scripted Responses API (no real account): live,
 * the parent's `subAgentActivity` items and the child thread's own
 * notifications; on disk, the parent's `item_completed` `SubAgentActivity` /
 * `CollabAgentToolCall` records and the child's own rollout, which opens with
 * a copy of the parent's conversation up to `subagent_history_start_ordinal`.
 */

process.env.CODEX_TOOL_APPROVAL_TIMEOUT_MS = '0';
const { codexAppServer } = await import('@/modules/providers/list/codex/codex-app-server.client.js');
const { codexRuntime } = await import('@/modules/providers/list/codex/codex-runtime.provider.js');
const { isCodexThreadTurnLive } = await import('@/modules/providers/list/codex/codex-live-subagents.js');
const { CodexSessionsProvider } = await import('@/modules/providers/list/codex/codex-sessions.provider.js');
const { CodexSessionSynchronizer } = await import('@/modules/providers/list/codex/codex-session-synchronizer.provider.js');

type Frame = Record<string, any>;

const FIXTURE_PATH = fileURLToPath(new URL('./fixtures/fake-codex-app-server.ts', import.meta.url));
const TSX_LOADER = import.meta.resolve('tsx/esm');
const sessionsProvider = new CodexSessionsProvider();
const originalResolveCommand = codexAppServer.resolveCommand;

let tempRoot = '';

before(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-subagents-'));
});

after(async () => {
  codexAppServer.resolveCommand = originalResolveCommand;
  await rm(tempRoot, { recursive: true, force: true });
});

function useFakeAppServer(scenario: Record<string, unknown>): void {
  codexAppServer.resolveCommand = () => ({
    command: process.execPath,
    args: ['--import', TSX_LOADER, FIXTURE_PATH],
    env: { ...process.env, FAKE_CODEX_SCENARIO: JSON.stringify(scenario), FAKE_CODEX_LOG: '' },
  });
}

function createContext(): ProviderRuntimeContext {
  return {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => 'gpt-6.2-sol',
    getProviderModels: async () => ({ OPTIONS: [{ value: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' }], DEFAULT: 'gpt-6.2-sol' }),
    normalizeMessage: (raw, sessionId) => sessionsProvider.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
  };
}

async function runTurn(steps: unknown[], threadId = 'thread-parent'): Promise<Frame[]> {
  useFakeAppServer({ threadId, steps });
  const frames: Frame[] = [];
  const writer = { isWebSocketWriter: true, userId: null, send: (frame: unknown) => frames.push(frame as Frame), setSessionId: () => {} };
  await codexRuntime.run('spawn some agents', { sessionId: `app-${threadId}`, cwd: tempRoot }, writer, createContext());
  return frames;
}

const parentItem = (item: Record<string, unknown>) => ({
  type: 'notify', method: 'item/completed', params: { threadId: '$THREAD', turnId: '$TURN', item },
});
const command = (id: string, cmd: string, output: string, exitCode = 0) => ({
  type: 'commandExecution', id, command: `/bin/bash -lc '${cmd}'`, cwd: '/p', processId: '1', source: 'unifiedExecStartup',
  status: exitCode === 0 ? 'completed' : 'failed', commandActions: [], aggregatedOutput: output, exitCode, durationMs: 0, pluginId: null, scriptPath: null,
});
const agentMessage = (id: string, text: string) => ({
  type: 'agentMessage', id, text, phase: null, memoryCitation: null, delivery: null, questions: null, moderation: null,
});
const reasoning = (id: string, text: string) => ({ type: 'reasoning', id, summary: [text], content: [] });

/** The last frame that matches, newest first. */
const lastOf = (frames: Frame[], match: (frame: Frame) => boolean) => [...frames].reverse().find(match);

/** The card frames of one spawn, in order. */
const cardsOf = (frames: Frame[], spawnId: string) => frames.filter((frame) => frame.kind === 'tool_use' && frame.toolId === spawnId);

test('a Codex subagent\'s steps fill its card live, and never reach the chat as its own rows', async () => {
  const frames = await runTurn([
    { type: 'spawnSubagent', callId: 'spawn-a', childThreadId: 'thread-child-a', agentPath: '/root/scout' },
    { type: 'subagentItem', childThreadId: 'thread-child-a', item: reasoning('rs_1', 'Looking around'), completedOnly: true },
    // The same item id as the parent's own command below: the child's must not update the parent's row.
    { type: 'subagentItem', childThreadId: 'thread-child-a', item: command('call_1', 'ls', 'README.md\n') },
    { type: 'subagentItem', childThreadId: 'thread-child-a', item: agentMessage('msg_1', 'Found README.md'), completedOnly: true },
    { type: 'finishSubagent', childThreadId: 'thread-child-a', agentPath: '/root/scout', finalMessage: 'Found README.md' },
    // A thread nobody spawned in this turn is not this chat's.
    { type: 'notify', method: 'item/completed', params: { threadId: 'thread-stranger', turnId: 't', item: agentMessage('x', 'NOT THIS CHAT') } },
    parentItem(command('call_1', 'pwd', '/p\n')),
    parentItem(agentMessage('msg_parent', 'The scout is done.')),
    { type: 'complete' },
  ]);

  const cards = cardsOf(frames, 'spawn-a');
  assert.ok(cards.length >= 2, 'the card is sent when the agent starts and again when it ends');
  assert.ok(cards.every((card) => card.toolName === 'Task' && card.id === 'spawn-a' && !card.parentToolUseId));
  assert.equal(cards[0].subagent.status, 'running');
  assert.equal(cards[0].subagent.id, 'thread-child-a');
  assert.equal(cards[0].toolInput.description, 'Scout');
  assert.equal(cards.at(-1)?.subagent.status, 'completed');
  const result = lastOf(frames, (frame) => frame.kind === 'tool_result' && frame.toolId === 'spawn-a');
  assert.equal(result?.content, 'Found README.md');
  assert.equal(result?.isError, false);

  const childRows = frames.filter((frame) => frame.parentToolUseId === 'spawn-a');
  assert.deepEqual(
    childRows.map((frame) => `${frame.kind}:${frame.toolName ?? frame.content}`),
    ['thinking:Looking around', 'tool_use:Bash', 'tool_use:Bash', 'tool_result:README.md\n', 'text:Found README.md'],
  );
  const childBash = childRows.find((frame) => frame.kind === 'tool_use');
  assert.equal(childBash?.toolId, 'thread-child-a:call_1');
  assert.deepEqual(childBash?.toolInput, { command: 'ls' });

  // The parent's own rows are untouched by the child's.
  const parentBash = frames.filter((frame) => frame.kind === 'tool_use' && frame.toolId === 'call_1');
  assert.ok(parentBash.length > 0 && parentBash.every((frame) => !frame.parentToolUseId && frame.toolInput.command === 'pwd'));
  const topLevelText = frames.filter((frame) => frame.kind === 'text' && !frame.parentToolUseId).map((frame) => frame.content);
  assert.deepEqual(topLevelText, ['The scout is done.']);
  assert.ok(!frames.some((frame) => frame.content === 'NOT THIS CHAT'));
  // The spawn records are the card, not generic rows of their own.
  assert.ok(!frames.some((frame) => frame.toolName === 'subAgentActivity' || frame.toolName === 'collabAgentToolCall'));
  assert.equal(isCodexThreadTurnLive('thread-parent'), false, 'the turn is over, so its agents are no longer live');
});

test('several Codex subagents run in parallel onto their own cards, and a failed one says so', async () => {
  const frames = await runTurn([
    { type: 'spawnSubagent', callId: 'spawn-a', childThreadId: 'thread-a', agentPath: '/root/reader' },
    { type: 'spawnSubagent', callId: 'spawn-b', childThreadId: 'thread-b', agentPath: '/root/writer' },
    { type: 'subagentItem', childThreadId: 'thread-b', item: command('call_1', 'echo b', 'b\n') },
    { type: 'subagentItem', childThreadId: 'thread-a', item: command('call_1', 'echo a', 'a\n') },
    { type: 'subagentItem', childThreadId: 'thread-a', item: agentMessage('m_a', 'Reader finished'), completedOnly: true },
    { type: 'finishSubagent', childThreadId: 'thread-b', agentPath: '/root/writer', status: 'failed', error: 'We\u2019re currently experiencing high demand, which may cause temporary errors.' },
    { type: 'finishSubagent', childThreadId: 'thread-a', agentPath: '/root/reader', finalMessage: 'Reader finished' },
    { type: 'complete' },
  ], 'thread-parallel');

  const commandsOf = (spawnId: string) => frames
    .filter((frame) => frame.parentToolUseId === spawnId && frame.kind === 'tool_use')
    .map((frame) => frame.toolInput.command);
  assert.deepEqual([...new Set(commandsOf('spawn-a'))], ['echo a']);
  assert.deepEqual([...new Set(commandsOf('spawn-b'))], ['echo b']);

  assert.equal(cardsOf(frames, 'spawn-a').at(-1)?.subagent.status, 'completed');
  const failedCard = cardsOf(frames, 'spawn-b').at(-1);
  assert.equal(failedCard?.subagent.status, 'failed');
  assert.equal(failedCard?.toolInput.description, 'Writer');
  const failedResult = lastOf(frames, (frame) => frame.kind === 'tool_result' && frame.toolId === 'spawn-b');
  assert.equal(failedResult?.isError, true);
  assert.match(String(failedResult?.content), /high demand/);
});

test('a multi-agent v1 spawn fills its card from its thread and takes its answer from wait', async () => {
  const spawn = {
    type: 'collabAgentToolCall', id: 'spawn_1', tool: 'spawnAgent', status: 'inProgress', senderThreadId: 'thread-v1',
    receiverThreadIds: [], prompt: 'CHILD_TASK: list the files', model: '', reasoningEffort: 'medium', agentsStates: {},
  };
  const wait = {
    type: 'collabAgentToolCall', id: 'wait_1', tool: 'wait', status: 'completed', senderThreadId: 'thread-v1',
    receiverThreadIds: ['thread-v1-child'], prompt: null, model: null, reasoningEffort: null,
    agentsStates: { 'thread-v1-child': { status: 'completed', message: 'Child result: found README.md' } },
  };
  const frames = await runTurn([
    { type: 'notify', method: 'item/started', params: { threadId: '$THREAD', turnId: '$TURN', item: spawn } },
    parentItem({ ...spawn, status: 'completed', receiverThreadIds: ['thread-v1-child'], model: 'gpt-test', agentsStates: { 'thread-v1-child': { status: 'pendingInit', message: null } } }),
    { type: 'notify', method: 'turn/started', params: { threadId: 'thread-v1-child', turn: { id: 'child-turn', status: 'inProgress', items: [] } } },
    { type: 'subagentItem', childThreadId: 'thread-v1-child', item: command('child_call_1', 'echo child-work', 'child-work\n') },
    parentItem(wait),
    parentItem(agentMessage('msg_5', 'Parent reply.')),
    { type: 'complete' },
  ], 'thread-v1');

  const cards = cardsOf(frames, 'spawn_1');
  assert.equal(cards[0].toolInput.prompt, 'CHILD_TASK: list the files');
  assert.equal(cards.at(-1)?.subagent.id, 'thread-v1-child');
  assert.equal(cards.at(-1)?.subagent.status, 'completed');
  assert.equal(lastOf(frames, (frame) => frame.kind === 'tool_result' && frame.toolId === 'spawn_1')?.content, 'Child result: found README.md');
  assert.ok(frames.some((frame) => frame.parentToolUseId === 'spawn_1' && frame.kind === 'tool_use' && frame.toolInput.command === 'echo child-work'));
  assert.ok(!frames.some((frame) => frame.toolId === 'wait_1'), 'the wait call is orchestration, not a row');
});

// ─── History ────────────────────────────────────────────────────────────────

const PARENT = '01a28d28-ccdd-7922-9ee5-0e8941b776c8';
const CHILD_A = '01a28d28-cd49-78b3-a24d-99e93c078463';
const CHILD_B = '01a28d28-cd49-78b3-a24d-99e93c07b000';

async function withIsolatedDatabase(runTest: () => Promise<void>): Promise<void> {
  const previous = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-subagents-db-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  await initializeDatabase();
  try {
    await runTest();
  } finally {
    closeConnection();
    if (previous === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previous;
    }
    await rm(directory, { recursive: true, force: true });
  }
}

const at = (second: number) => `2026-12-19T07:16:${String(second).padStart(2, '0')}.000Z`;
const line = (ordinal: number, second: number, type: string, payload: Record<string, unknown>) => JSON.stringify({ timestamp: at(second), ordinal, type, payload });
const event = (ordinal: number, second: number, payload: Record<string, unknown>) => line(ordinal, second, 'event_msg', payload);
const item = (ordinal: number, second: number, threadId: string, value: Record<string, unknown>) => event(ordinal, second, {
  type: 'item_completed', thread_id: threadId, turn_id: 'turn-parent', item: value,
});
const response = (ordinal: number, second: number, payload: Record<string, unknown>) => line(ordinal, second, 'response_item', payload);

/** A parent rollout in the paginated 0.177.4 format, with a v2 spawn per agent. */
function parentRollout(cwd: string, agents: Array<{ callId: string; threadId: string; task: string; prompt: string; reportedCompleted?: boolean }>): string {
  const rows = [
    line(0, 0, 'session_meta', { id: PARENT, cwd, source: 'vscode', cli_version: '0.177.4', history_mode: 'paginated' }),
    event(1, 0, { type: 'task_started', turn_id: 'turn-parent' }),
    item(2, 1, PARENT, { type: 'UserMessage', id: 'u1', content: [{ type: 'text', text: 'Spawn the agents', text_elements: [] }] }),
  ];
  let ordinal = 3;
  for (const agent of agents) {
    rows.push(response(ordinal++, 2, {
      type: 'function_call', name: 'spawn_agent', namespace: 'collaboration', call_id: agent.callId,
      arguments: JSON.stringify({ message: agent.prompt, task_name: agent.task }),
    }));
    rows.push(item(ordinal++, 2, PARENT, {
      type: 'SubAgentActivity', model: 'gpt-test', reasoning_effort: null, id: agent.callId, kind: 'started',
      agent_thread_id: agent.threadId, agent_path: `/root/${agent.task}`,
    }));
    rows.push(response(ordinal++, 2, { type: 'function_call_output', call_id: agent.callId, output: JSON.stringify({ task_name: `/root/${agent.task}` }) }));
  }
  rows.push(response(ordinal++, 3, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Parent reply.' }] }));
  rows.push(event(ordinal++, 3, { type: 'task_complete', turn_id: 'turn-parent', last_agent_message: 'Parent reply.' }));
  for (const agent of agents.filter((entry) => entry.reportedCompleted)) {
    rows.push(item(ordinal++, 5, PARENT, {
      type: 'SubAgentActivity', model: null, reasoning_effort: null, id: `subagent-completed-${agent.threadId}`, kind: 'completed',
      agent_thread_id: agent.threadId, agent_path: `/root/${agent.task}`,
    }));
  }
  return `${rows.join('\n')}\n`;
}

/**
 * A v2 child rollout: its own meta, a copy of the parent's conversation up to
 * the spawn (ordinals 1-5), then its own turn.
 */
function childRollout(cwd: string, threadId: string, task: string, own: string[], ending: 'complete' | 'error' | 'none', answer: string): string {
  const rows = [
    line(0, 1, 'session_meta', {
      id: threadId, forked_from_id: PARENT, parent_thread_id: PARENT, cwd, cli_version: '0.177.4',
      source: { subagent: { thread_spawn: { parent_thread_id: PARENT, depth: 1, agent_path: `/root/${task}`, agent_nickname: 'Gibbs', agent_role: null } } },
      thread_source: 'subagent', agent_nickname: 'Gibbs', agent_path: `/root/${task}`, history_mode: 'paginated',
      subagent_history_start_ordinal: 6, multi_agent_version: 'v2',
    }),
    line(1, 1, 'session_meta', { id: PARENT, cwd }),
    event(2, 1, { type: 'task_started', turn_id: 'turn-parent' }),
    response(3, 1, { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Spawn the agents' }] }),
    response(4, 1, { type: 'function_call', name: 'spawn_agent', namespace: 'collaboration', call_id: 'inherited', arguments: '{}' }),
    event(5, 1, { type: 'turn_aborted', turn_id: 'turn-parent', reason: 'interrupted' }),
    event(6, 2, { type: 'task_started', turn_id: `turn-${threadId}` }),
    response(7, 2, {
      type: 'agent_message', author: '/root', recipient: `/root/${task}`,
      content: [{ type: 'input_text', text: `Message Type: NEW_TASK\nTask name: /root/${task}\nSender: /root\nPayload:\n` }],
    }),
    ...own,
  ];
  if (ending === 'complete') {
    rows.push(event(20, 4, { type: 'task_complete', turn_id: `turn-${threadId}`, last_agent_message: answer }));
  } else if (ending === 'error') {
    rows.push(event(20, 4, {
      type: 'task_complete', turn_id: `turn-${threadId}`, last_agent_message: null,
      error: { message: answer, codex_error_info: 'internal_server_error' },
    }));
  }
  return `${rows.join('\n')}\n`;
}

const childSteps = (command: string, output: string, reply?: string) => [
  response(8, 2, { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Child thinking about files' }], content: null }),
  response(9, 3, { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: command }), call_id: 'child_call_1' }),
  response(10, 3, { type: 'function_call_output', call_id: 'child_call_1', output }),
  ...(reply ? [response(11, 4, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: reply }] })] : []),
];

async function withHistory(
  files: (sessionsDir: string, cwd: string) => Promise<void>,
  check: (history: Awaited<ReturnType<InstanceType<typeof CodexSessionsProvider>['fetchHistory']>>) => void,
): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codex-subagent-history-'));
  const cwd = path.join(root, 'workspace');
  const sessionsDir = path.join(root, '.codex', 'sessions', '2026', '12', '19');
  await mkdir(cwd, { recursive: true });
  await mkdir(sessionsDir, { recursive: true });
  const originalHomedir = os.homedir;
  (os as any).homedir = () => root;
  try {
    await files(sessionsDir, cwd);
    await withIsolatedDatabase(async () => {
      await new CodexSessionSynchronizer().synchronize();
      // The agents' own rollouts are not sessions of their own.
      assert.ok(sessionsDb.getSessionByProviderSessionId(PARENT), 'the parent thread is indexed');
      assert.equal(sessionsDb.getSessionByProviderSessionId(CHILD_A), null);
      assert.equal(sessionsDb.getSessionByProviderSessionId(CHILD_B), null);
      const appSessionId = sessionsDb.getSessionByProviderSessionId(PARENT)!.session_id;
      check(await new CodexSessionsProvider().fetchHistory(appSessionId));
    });
  } finally {
    (os as any).homedir = originalHomedir;
    await rm(root, { recursive: true, force: true });
  }
}

/** The command of the first tool call on a card's timeline. */
const commandOf = (task: { subagentTools?: Array<{ kind: string; toolInput?: unknown }> }) => (
  task.subagentTools?.find((entry) => entry.kind === 'tool')?.toolInput as { command?: string } | undefined
)?.command;

const rolloutName = (threadId: string) => `rollout-2026-12-19T07-16-31-${threadId}.jsonl`;

test('an agent that works in scripts shows the commands they ran, as the main chat does', async () => {
  await withHistory(async (sessionsDir, cwd) => {
    await writeFile(path.join(sessionsDir, rolloutName(PARENT)), parentRollout(cwd, [
      { callId: 'spawn_1', threadId: CHILD_A, task: 'worker', prompt: 'CHILD_TASK: list the files', reportedCompleted: true },
    ]));
    await writeFile(path.join(sessionsDir, rolloutName(CHILD_A)), childRollout(cwd, CHILD_A, 'worker', [
      response(9, 3, { type: 'custom_tool_call', name: 'exec', input: 'await tools.exec_command({cmd: ["ls", "-a"].join(" ")});', call_id: 'child_call_1' }),
      event(10, 3, { type: 'item_completed', item: { type: 'CommandExecution', id: 'exec-1', command: ['/bin/bash', '-lc', 'ls -a'], status: 'completed', aggregated_output: 'README.md\n', exit_code: 0 } }),
      response(11, 3, { type: 'custom_tool_call_output', call_id: 'child_call_1', output: 'Script completed\nWall time 0.1 seconds\nOutput:\nREADME.md\n' }),
    ], 'complete', 'Done'));
  }, (history) => {
    const task = history.messages.find((message) => message.kind === 'tool_use' && message.toolName === 'Task');
    const tools = task?.subagentTools?.filter((entry) => entry.kind === 'tool');
    assert.deepEqual(tools?.map(({ toolId, toolName, toolInput, toolResult }) => ({ toolId, toolName, toolInput, toolResult })), [
      { toolId: 'exec-1', toolName: 'Bash', toolInput: { command: 'ls -a' }, toolResult: { content: 'README.md\n', isError: false } },
    ]);
  });
});

test('Codex history fills a spawned agent\'s card from its own rollout, without the conversation it inherited', async () => {
  await withHistory(async (sessionsDir, cwd) => {
    await writeFile(path.join(sessionsDir, rolloutName(PARENT)), parentRollout(cwd, [
      { callId: 'spawn_1', threadId: CHILD_A, task: 'worker', prompt: 'CHILD_TASK: list the files', reportedCompleted: true },
    ]));
    await writeFile(path.join(sessionsDir, rolloutName(CHILD_A)), childRollout(cwd, CHILD_A, 'worker',
      childSteps('ls', 'Chunk ID: 759413\nWall time: 0.0000 seconds\nProcess exited with code 0\nOriginal token count: 3\nOutput:\nREADME.md\n', 'Child result: found README.md'),
      'complete', 'Child result: found README.md'));
  }, (history) => {
    const task = history.messages.find((message) => message.kind === 'tool_use' && message.toolName === 'Task');
    assert.ok(task);
    assert.equal(task.toolId, 'spawn_1');
    assert.equal(JSON.parse(String(task.toolInput)).prompt, 'CHILD_TASK: list the files');
    assert.equal(task.subagent?.id, CHILD_A);
    assert.equal(task.subagent?.name, 'Gibbs');
    assert.equal(task.subagent?.status, 'completed');
    assert.equal(task.subagent?.activityUnavailable, undefined);
    assert.deepEqual(task.subagentTools?.map((entry) => `${entry.kind}:${entry.toolName ?? entry.content}`), [
      'thinking:Child thinking about files',
      'tool:Bash',
      'text:Child result: found README.md',
    ]);
    assert.match(String(task.subagentTools?.[1].toolResult?.content), /README\.md/);
    assert.equal(task.toolResult?.content, 'Child result: found README.md');

    // Nothing of the agent's reaches the transcript as a row of its own.
    const topLevel = history.messages.filter((message) => message !== task);
    assert.ok(!topLevel.some((message) => String(message.content ?? '').includes('Child result')));
    assert.ok(!topLevel.some((message) => message.kind === 'thinking'));
    assert.deepEqual(
      history.messages.filter((message) => message.kind === 'text').map((message) => message.content),
      ['Spawn the agents', 'Parent reply.'],
    );
  });
});

test('Codex history: parallel agents each get their own card; a failed one is failed, a cut-off one stopped', async () => {
  await withHistory(async (sessionsDir, cwd) => {
    await writeFile(path.join(sessionsDir, rolloutName(PARENT)), parentRollout(cwd, [
      { callId: 'spawn_a', threadId: CHILD_A, task: 'reader', prompt: 'Read' },
      { callId: 'spawn_b', threadId: CHILD_B, task: 'writer', prompt: 'Write' },
    ]));
    await writeFile(path.join(sessionsDir, rolloutName(CHILD_A)), childRollout(cwd, CHILD_A, 'reader',
      childSteps('echo a', 'Output:\na\n'), 'error', 'We\u2019re currently experiencing high demand, which may cause temporary errors.'));
    await writeFile(path.join(sessionsDir, rolloutName(CHILD_B)), childRollout(cwd, CHILD_B, 'writer',
      childSteps('echo b', 'Output:\nb\n'), 'none', ''));
  }, (history) => {
    const tasks = history.messages.filter((message) => message.kind === 'tool_use' && message.toolName === 'Task');
    assert.deepEqual(tasks.map((task) => task.toolId), ['spawn_a', 'spawn_b']);
    const [reader, writer] = tasks;

    assert.equal(reader.subagent?.status, 'failed');
    assert.equal(reader.toolResult?.isError, true);
    assert.match(String(reader.toolResult?.content), /high demand/);
    assert.equal(commandOf(reader), 'echo a');

    // Its parent's turn has ended and with it the app-server the agent ran in.
    assert.equal(writer.subagent?.status, 'stopped');
    assert.equal(writer.toolResult, undefined);
    assert.equal(commandOf(writer), 'echo b');
  });
});

test('Codex history: a v1 spawn takes its thread from the spawn record and its answer from wait; a missing rollout says so', async () => {
  await withHistory(async (sessionsDir, cwd) => {
    const rows = [
      line(0, 0, 'session_meta', { id: PARENT, cwd, source: 'vscode', cli_version: '0.177.4', history_mode: 'paginated' }),
      event(1, 0, { type: 'task_started', turn_id: 'turn-parent' }),
      item(2, 1, PARENT, { type: 'UserMessage', id: 'u1', content: [{ type: 'text', text: 'Spawn one', text_elements: [] }] }),
      response(3, 1, { type: 'function_call', name: 'spawn_agent', namespace: 'multi_agent_v1', call_id: 'spawn_1', arguments: JSON.stringify({ message: 'CHILD_TASK: list the files' }) }),
      item(4, 1, PARENT, {
        type: 'CollabAgentToolCall', id: 'spawn_1', tool: 'spawn_agent', status: 'completed', sender_thread_id: PARENT,
        receiver_thread_ids: [CHILD_A], receiver_agents: [{ thread_id: CHILD_A, agent_nickname: 'Raman' }],
        prompt: 'CHILD_TASK: list the files', model: 'gpt-test', reasoning_effort: 'medium', agents_states: { [CHILD_A]: 'pending_init' },
      }),
      response(5, 1, { type: 'function_call_output', call_id: 'spawn_1', output: JSON.stringify({ agent_id: CHILD_A, nickname: 'Raman' }) }),
      response(6, 2, { type: 'function_call', name: 'wait_agent', namespace: 'multi_agent_v1', call_id: 'wait_1', arguments: JSON.stringify({ targets: [CHILD_A] }) }),
      item(7, 3, PARENT, {
        type: 'CollabAgentToolCall', id: 'wait_1', tool: 'wait', status: 'completed', sender_thread_id: PARENT, receiver_thread_ids: [CHILD_A],
        receiver_agents: [], agents_states: { [CHILD_A]: { completed: 'Child result: found README.md' } },
      }),
      response(8, 3, { type: 'function_call_output', call_id: 'wait_1', output: '{"status":{},"timed_out":false}' }),
      // A spawn from inside an `exec` script, whose agent's rollout is gone.
      item(9, 3, PARENT, {
        type: 'SubAgentActivity', model: 'gpt-test', reasoning_effort: null, id: 'exec-spawn-1', kind: 'started',
        agent_thread_id: CHILD_B, agent_path: '/root/helper',
      }),
      item(10, 4, PARENT, {
        type: 'SubAgentActivity', model: null, reasoning_effort: null, id: 'subagent-completed-x', kind: 'completed',
        agent_thread_id: CHILD_B, agent_path: '/root/helper',
      }),
      event(11, 4, { type: 'task_complete', turn_id: 'turn-parent', last_agent_message: null }),
    ];
    await writeFile(path.join(sessionsDir, rolloutName(PARENT)), `${rows.join('\n')}\n`);
    // A v1 agent's rollout holds only its own conversation, without ordinals' start.
    await writeFile(path.join(sessionsDir, rolloutName(CHILD_A)), `${[
      line(0, 1, 'session_meta', {
        id: CHILD_A, parent_thread_id: PARENT, cwd, thread_source: 'subagent', agent_nickname: 'Raman', multi_agent_version: 'v1',
        source: { subagent: { thread_spawn: { parent_thread_id: PARENT, depth: 1, agent_path: null, agent_nickname: 'Raman', agent_role: null } } },
      }),
      ...childSteps('echo child-work', 'Output:\nchild-work\n', 'Child result: found README.md'),
    ].join('\n')}\n`);
  }, (history) => {
    const tasks = history.messages.filter((message) => message.kind === 'tool_use' && message.toolName === 'Task');
    assert.deepEqual(tasks.map((task) => task.toolId), ['spawn_1', 'exec-spawn-1']);
    const [v1, fromExec] = tasks;
    assert.equal(v1.subagent?.id, CHILD_A);
    assert.equal(v1.subagent?.name, 'Raman');
    assert.equal(v1.subagent?.status, 'completed');
    assert.equal(v1.toolResult?.content, 'Child result: found README.md');
    assert.equal(JSON.parse(String(v1.toolInput)).prompt, 'CHILD_TASK: list the files');
    assert.equal(v1.subagentTools?.length, 3);

    assert.equal(fromExec.subagent?.status, 'completed');
    assert.equal(fromExec.subagent?.activityUnavailable, true);
    assert.equal(JSON.parse(String(fromExec.toolInput)).description, 'Helper');
  });
});
