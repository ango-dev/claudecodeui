import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { NormalizedMessage, ProviderRuntimeContext } from '@/shared/index.js';

/**
 * A Codex turn can end with agents it spawned still running: Codex 0.177.4
 * keeps them going in the same `codex app-server` and does not wait for them.
 * The runtime holds that process open until the last agent settles, as the
 * Claude runtime holds its CLI for background work. These drive the real
 * runtime against the fake app-server (tests/fixtures/fake-codex-app-server.ts),
 * whose `afterTurn` script plays what the agents do once the parent's turn is
 * over, in the shapes 0.177.4 sends: the agent's own notifications on its
 * thread, its `turn/completed`, and the parent's `subAgentActivity`
 * `completed` for one that succeeded.
 */

// Read when the runtime module loads, so set before importing it. A ceiling
// this short lets the backstop (and the idle limit, the same setting) fire
// within a test, and leaves a test time to send its next message to an idle
// process first.
process.env.CODEX_TOOL_APPROVAL_TIMEOUT_MS = '0';
process.env.CODEX_BG_WAIT_CEILING_MS = '1000';
const CEILING_MS = 1000;
// Every module that reaches the runtime is imported after that, the gateway's too.
const { closeConnection, inFlightRunsDb, initializeDatabase, sessionDraftsDb, sessionsDb, userDb } = await import('@/modules/database/index.js');
const { closeScheduledMessageDispatcher, initializeScheduledMessageDispatcher } = await import('@/modules/scheduled-messages/index.js');
const { initializeInFlightRunTracking } = await import('@/modules/run-recovery/index.js');
const {
  chatRunRegistry,
  checkSendStopsBackgroundWork,
  runDetachedChatTurn,
  stopSessionBackgroundTask,
} = await import('@/modules/websocket/index.js');
const { codexAppServer } = await import('@/modules/providers/list/codex/codex-app-server.client.js');
const { codexRuntime, stopCodexAppServersOnExit } = await import('@/modules/providers/list/codex/codex-runtime.provider.js');
const { CodexSessionsProvider } = await import('@/modules/providers/list/codex/codex-sessions.provider.js');
const { providerRegistry } = await import('@/modules/providers/provider.registry.js');
const { createProviderRuntimeService } = await import('@/modules/providers/services/provider-runtime.service.js');
const { sessionsService } = await import('@/modules/providers/services/sessions.service.js');

type Frame = Record<string, any>;

const FIXTURE_PATH = fileURLToPath(new URL('./fixtures/fake-codex-app-server.ts', import.meta.url));
const TSX_LOADER = import.meta.resolve('tsx/esm');
const sessionsProvider = new CodexSessionsProvider();
const originalResolveCommand = codexAppServer.resolveCommand;

let tempRoot = '';
let logCounter = 0;

before(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-hold-'));
});

after(async () => {
  // Processes a test left idle for unread results go now, not at the limit.
  stopCodexAppServersOnExit();
  codexAppServer.resolveCommand = originalResolveCommand;
  await rm(tempRoot, { recursive: true, force: true });
});

/**
 * Points the runtime at the fake app-server for one scenario; returns its log
 * path. App-servers spawned from here on play this scenario, and log to
 * `logPath` when given (to follow one session across processes).
 */
function useFakeAppServer(scenario: Record<string, unknown>, logPath = path.join(tempRoot, `app-server-${++logCounter}.log`)): string {
  codexAppServer.resolveCommand = () => ({
    command: process.execPath,
    args: ['--import', TSX_LOADER, FIXTURE_PATH],
    env: { ...process.env, FAKE_CODEX_SCENARIO: JSON.stringify(scenario), FAKE_CODEX_LOG: logPath },
  });
  return logPath;
}

async function readLog(logPath: string): Promise<Frame[]> {
  try {
    return (await readFile(logPath, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

const requestsOf = (log: Frame[], method: string) => log.filter((line) => line.method === method);
/** Each fake app-server's `start` and `exit`, in the order they happened. */
const lifecycleOf = (log: Frame[]) => requestsOf(log, 'fake/lifecycle').map((line) => line.event as string);

const CATALOG = {
  OPTIONS: [
    { value: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', effort: { default: 'low', values: [{ value: 'low' }, { value: 'high' }] } },
    { value: 'gpt-6.2-mini', label: 'GPT-6.2 Mini' },
  ],
  DEFAULT: 'gpt-6.2-sol',
};

function createContext(overrides: Partial<ProviderRuntimeContext> = {}): ProviderRuntimeContext {
  return {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async (_sessionId, requested) => (typeof requested === 'string' && requested ? requested : 'gpt-6.2-sol'),
    getProviderModels: async () => CATALOG,
    normalizeMessage: (raw, sessionId) => sessionsProvider.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
    ...overrides,
  };
}

function createWriter() {
  const frames: Frame[] = [];
  return {
    frames,
    writer: { isWebSocketWriter: true, userId: null, send: (frame: unknown) => frames.push(frame as Frame), setSessionId: () => {} },
  };
}

async function waitFor(condition: () => boolean | Promise<boolean>, label: string, timeoutMs = 15_000): Promise<void> {
  const startedAt = Date.now();
  while (!(await condition())) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const parentItem = (item: Record<string, unknown>) => ({
  type: 'notify', method: 'item/completed', params: { threadId: '$THREAD', turnId: '$TURN', item },
});
const command = (id: string, cmd: string, output: string) => ({
  type: 'commandExecution', id, command: `/bin/bash -lc '${cmd}'`, cwd: '/p', processId: '1', source: 'unifiedExecStartup',
  status: 'completed', commandActions: [], aggregatedOutput: output, exitCode: 0, durationMs: 0, pluginId: null, scriptPath: null,
});
const agentMessage = (id: string, text: string) => ({
  type: 'agentMessage', id, text, phase: null, memoryCitation: null, delivery: null, questions: null, moderation: null,
});
const spawn = (callId: string, childThreadId: string, agentPath: string) => ({ type: 'spawnSubagent', callId, childThreadId, agentPath });
const childItem = (childThreadId: string, item: Record<string, unknown>, completedOnly = false) => ({ type: 'subagentItem', childThreadId, item, completedOnly });
const finish = (childThreadId: string, agentPath: string, extra: Record<string, unknown> = {}) => ({ type: 'finishSubagent', childThreadId, agentPath, ...extra });
const pause = (ms: number) => ({ type: 'pause', ms });

/** The last frame that matches. */
const lastOf = (frames: Frame[], match: (frame: Frame) => boolean) => [...frames].reverse().find(match);
const cardsOf = (frames: Frame[], spawnId: string) => frames.filter((frame) => frame.kind === 'tool_use' && frame.toolId === spawnId && frame.toolName === 'Task');
const lastCard = (frames: Frame[], spawnId: string) => cardsOf(frames, spawnId).at(-1);
const tasksOf = (frames: Frame[], spawnId: string) => frames.filter((frame) => frame.kind === 'task_status' && frame.taskId === spawnId);
const isHeld = (sessionId: string) => codexRuntime.listHeldProcesses().some((entry) => entry.sessionId === sessionId);
const isIdle = (sessionId: string) => codexRuntime.listIdleProcesses().some((entry) => entry.sessionId === sessionId);
/** What each parent turn took from the agents (the fake's mailbox), turn by turn. */
const parentInputsOf = (log: Frame[]) => requestsOf(log, 'fake/parentInput').map((line) => line.agentResults as string[]);
const backgroundTasks = (sessionId: string) => codexRuntime.listBackgroundWork().find((entry) => entry.sessionId === sessionId)?.tasks ?? [];

/** Starts a run and reports whether it has settled, without awaiting it. */
function startRun(command: string, options: Record<string, unknown>, writer: ReturnType<typeof createWriter>['writer'], context = createContext()) {
  const state = { settled: false, error: null as unknown };
  const promise = codexRuntime.run(command, { cwd: tempRoot, ...options }, writer, context)
    .then(() => { state.settled = true; }, (error: unknown) => { state.settled = true; state.error = error; });
  return { state, promise };
}

test('a turn that ends with its agent still running holds the app-server: the card keeps filling, and the agent\'s end keeps it idle for the result', async () => {
  const log = useFakeAppServer({
    threadId: 'thread-hold',
    steps: [spawn('spawn-a', 'thread-a', '/root/scout'), parentItem(agentMessage('m1', 'A scout is on it.')), { type: 'complete' }],
    afterTurn: [
      pause(150),
      childItem('thread-a', command('call_1', 'ls', 'README.md\n')),
      pause(150),
      childItem('thread-a', agentMessage('a1', 'Found README.md'), true),
      finish('thread-a', '/root/scout'),
    ],
  });
  const ended: string[] = [];
  const unsubscribe = codexRuntime.onBackgroundWorkEnded((sessionId) => ended.push(sessionId));
  const { frames, writer } = createWriter();
  const run = startRun('spawn a scout', { sessionId: 'app-hold' }, writer);

  try {
    await waitFor(() => frames.some((frame) => frame.kind === 'complete'), 'the turn to complete');
    const completeAt = frames.findIndex((frame) => frame.kind === 'complete');
    assert.equal(frames[completeAt].exitCode, 0);

    // The client has its `complete`; the app-server stays up for the agent.
    assert.equal(isHeld('app-hold'), true);
    assert.deepEqual(backgroundTasks('app-hold').map(({ taskId, toolUseId, taskType, description }) => ({ taskId, toolUseId, taskType, description })), [
      { taskId: 'spawn-a', toolUseId: 'spawn-a', taskType: 'local_agent', description: 'Scout' },
    ]);
    assert.equal(codexRuntime.listProcesses().some((entry) => entry.sessionId === 'app-hold'), true, 'the held app-server is still listed as the session\'s process');
    assert.equal(run.state.settled, false, 'the run lasts as long as its process, as Claude\'s does');

    await run.promise;
    assert.equal(run.state.error, null);

    // The agent's steps after the turn reached its card.
    const afterComplete = frames.slice(completeAt + 1);
    assert.ok(afterComplete.some((frame) => frame.parentToolUseId === 'spawn-a' && frame.kind === 'tool_use' && frame.toolInput?.command === 'ls'));
    assert.ok(afterComplete.some((frame) => frame.parentToolUseId === 'spawn-a' && frame.kind === 'text' && frame.content === 'Found README.md'));
    assert.equal(lastCard(frames, 'spawn-a')?.subagent.status, 'completed');
    assert.equal(lastOf(frames, (frame) => frame.kind === 'tool_result' && frame.toolId === 'spawn-a')?.content, 'Found README.md');
    // As a background task: started with the card, settled with it.
    assert.deepEqual(tasksOf(frames, 'spawn-a').map((frame) => `${frame.event}:${frame.status ?? ''}`), ['started:', 'notification:completed']);
    assert.equal(frames.filter((frame) => frame.kind === 'complete').length, 1, 'the hold adds no second complete');

    // The agent finished after its parent's turn: Codex keeps its result for
    // the parent's next turn, so the app-server stays, idle, no longer work.
    assert.equal(isHeld('app-hold'), false);
    assert.equal(isIdle('app-hold'), true);
    assert.deepEqual(backgroundTasks('app-hold'), []);
    assert.deepEqual(ended, ['app-hold'], 'the work is over: a queued message may go');
    const entries = await readLog(log);
    assert.equal(lifecycleOf(entries).filter((event) => event === 'start').length, 1);
    assert.equal(requestsOf(entries, 'initialize').length, 1);
    assert.equal(lifecycleOf(entries).includes('exit'), false, 'kept for the parent\'s next turn');
    await codexRuntime.abort('app-hold');
  } finally {
    unsubscribe();
    await run.promise;
  }
});

test('two agents that finish at different times hold the app-server until the second one ends', async () => {
  useFakeAppServer({
    threadId: 'thread-two',
    steps: [spawn('spawn-a', 'thread-a', '/root/reader'), spawn('spawn-b', 'thread-b', '/root/writer'), { type: 'complete' }],
    afterTurn: [
      pause(100),
      childItem('thread-a', agentMessage('a1', 'Reader done'), true),
      finish('thread-a', '/root/reader'),
      pause(700),
      childItem('thread-b', agentMessage('b1', 'Writer done'), true),
      finish('thread-b', '/root/writer'),
    ],
  });
  const { frames, writer } = createWriter();
  const run = startRun('spawn two', { sessionId: 'app-two' }, writer);

  await waitFor(() => lastCard(frames, 'spawn-a')?.subagent.status === 'completed', 'the first agent to finish');
  // The first agent's end does not let go: the second one still runs.
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(isHeld('app-two'), true);
  assert.deepEqual(backgroundTasks('app-two').map((task) => task.taskId), ['spawn-b']);
  assert.equal(lastCard(frames, 'spawn-b')?.subagent.status, 'running');

  await run.promise;
  assert.equal(lastCard(frames, 'spawn-b')?.subagent.status, 'completed');
  assert.equal(isHeld('app-two'), false);
  assert.ok(!frames.some((frame) => frame.backgroundWaitNotice || (frame.kind === 'error')), 'a ceiling check that found the agent active changes nothing');
});

test('an agent that fails after its parent\'s turn settles its card as failed, and the app-server is kept idle for the failure report', async () => {
  useFakeAppServer({
    threadId: 'thread-fail',
    steps: [spawn('spawn-a', 'thread-a', '/root/worker'), { type: 'complete' }],
    afterTurn: [
      pause(100),
      childItem('thread-a', command('call_1', 'echo a', 'a\n')),
      finish('thread-a', '/root/worker', { status: 'failed', error: 'We\u2019re currently experiencing high demand, which may cause temporary errors.' }),
    ],
  });
  const { frames, writer } = createWriter();
  const run = startRun('spawn one', { sessionId: 'app-fail' }, writer);
  await run.promise;

  assert.equal(run.state.error, null, 'the parent\'s turn succeeded; the agent\'s failure is the agent\'s');
  const card = lastCard(frames, 'spawn-a');
  assert.equal(card?.subagent.status, 'failed');
  const result = lastOf(frames, (frame) => frame.kind === 'tool_result' && frame.toolId === 'spawn-a');
  assert.equal(result?.isError, true);
  assert.match(String(result?.content), /high demand/);
  assert.deepEqual(tasksOf(frames, 'spawn-a').map((frame) => `${frame.event}:${frame.status ?? ''}`), ['started:', 'notification:failed']);
  assert.equal(isHeld('app-fail'), false);
  // Codex reports a failed agent to its parent too.
  assert.equal(isIdle('app-fail'), true);
  codexRuntime.releaseHeldProcess('app-fail');
  await waitFor(() => !isIdle('app-fail'), 'the idle process to be let go');
});

test('the next message while held runs as a turn of the same app-server, never a second one, with its own settings', async () => {
  const log = useFakeAppServer({
    threadId: 'thread-next',
    steps: [spawn('spawn-a', 'thread-a', '/root/scout'), { type: 'complete' }],
    afterTurn: [
      { type: 'waitFor', method: 'turn/start', count: 2 },
      pause(400),
      childItem('thread-a', command('call_1', 'ls', 'README.md\n')),
      childItem('thread-a', agentMessage('a1', 'Scout done'), true),
      finish('thread-a', '/root/scout'),
    ],
    nextTurns: [[parentItem(agentMessage('m2', 'Second answer.')), { type: 'complete' }]],
  });
  const first = createWriter();
  const firstRun = startRun('spawn a scout', { sessionId: 'app-next' }, first.writer);
  await waitFor(() => first.frames.some((frame) => frame.kind === 'complete'), 'the first turn to complete');
  assert.equal(isHeld('app-next'), true);

  // The session row now names the thread, as the chat's lookup would.
  const resumedContext = createContext({ resolveProviderSessionId: () => 'thread-next' });
  const preview = await codexRuntime.wouldStopBackgroundWork('app-next', { sessionId: 'app-next', cwd: tempRoot, model: 'gpt-6.2-mini', effort: 'high', permissionMode: 'acceptEdits' }, resumedContext);
  assert.deepEqual(preview, { stops: false }, 'model, effort and approval policy switch per turn');

  const second = createWriter();
  const secondRun = startRun('and now this', { sessionId: 'app-next', effort: 'high', permissionMode: 'acceptEdits' }, second.writer, resumedContext);
  await secondRun.promise;
  assert.equal(secondRun.state.error, null);
  // The second turn is over; the first run (its process) is still up for the agent.
  assert.ok(second.frames.some((frame) => frame.kind === 'text' && frame.content === 'Second answer.'));
  assert.equal(second.frames.filter((frame) => frame.kind === 'complete').length, 1);
  assert.equal(isHeld('app-next'), true, 'held again after the second turn: the agent still runs');
  assert.equal(firstRun.state.settled, false);

  await firstRun.promise;
  // The agent's later steps went to the writer of the turn that took the process.
  assert.ok(second.frames.some((frame) => frame.parentToolUseId === 'spawn-a' && frame.kind === 'tool_use'));
  assert.equal(lastCard(second.frames, 'spawn-a')?.subagent.status, 'completed');

  const entries = await readLog(log);
  assert.equal(lifecycleOf(entries).filter((event) => event === 'start').length, 1, 'one app-server for both turns');
  assert.equal(requestsOf(entries, 'thread/start').length, 1);
  assert.equal(requestsOf(entries, 'thread/resume').length, 0);
  const turnStarts = requestsOf(entries, 'turn/start');
  assert.equal(turnStarts.length, 2);
  assert.ok(turnStarts.every((entry) => entry.params.threadId === 'thread-next'));
  assert.equal(turnStarts[1].params.effort, 'high');
  assert.equal(turnStarts[1].params.approvalPolicy, 'on-request', 'acceptEdits\' approval policy, switched on the held process');
  assert.equal(turnStarts[1].params.input[0].text, 'and now this');
});

test('a setting the held app-server cannot take says it stops the agents, and sending it anyway stops them before a new app-server starts', async () => {
  const log = useFakeAppServer({
    threadId: 'thread-switch',
    steps: [spawn('spawn-a', 'thread-a', '/root/scout'), { type: 'complete' }],
    // The agent would run until stopped.
    afterTurn: [{ type: 'waitFor', method: 'never-sent' }],
  });
  const first = createWriter();
  const firstRun = startRun('spawn a scout', { sessionId: 'app-switch' }, first.writer);
  await waitFor(() => isHeld('app-switch'), 'the hold');

  const resumedContext = createContext({ resolveProviderSessionId: () => 'thread-switch' });
  const preview = (options: Record<string, unknown>, context = resumedContext) => (
    codexRuntime.wouldStopBackgroundWork('app-switch', { sessionId: 'app-switch', cwd: tempRoot, ...options }, context)
  );
  assert.deepEqual(await preview({ permissionMode: 'plan' }), { stops: true, reason: 'permissionMode' }, 'plan mode is read-only');
  assert.deepEqual(await preview({ permissionMode: 'bypassPermissions' }), { stops: true, reason: 'permissionMode' }, 'Bypass has no sandbox');
  assert.deepEqual(await preview({ cwd: path.join(tempRoot, 'elsewhere') }), { stops: true, reason: 'cwd' });
  assert.deepEqual(await preview({}, createContext({ resolveProviderSessionId: () => 'thread-rewound' })), { stops: true, reason: 'edit' }, 'an edit points the session at a rewound copy');
  assert.deepEqual(await preview({ permissionMode: 'auto' }), { stops: false });
  assert.deepEqual(await codexRuntime.wouldStopBackgroundWork('app-unknown', {}, resumedContext), { stops: false });

  // Sent anyway: the held process is let go (its agent interrupted) and only
  // then does a new one resume the thread, read-only, for the plan turn.
  useFakeAppServer({ threadId: 'thread-switch' }, log);
  const second = createWriter();
  const secondRun = startRun('plan the next step', { sessionId: 'app-switch', permissionMode: 'plan' }, second.writer, resumedContext);
  await secondRun.promise;
  await firstRun.promise;

  assert.equal(lastCard(first.frames, 'spawn-a')?.subagent.status, 'stopped');
  const entries = await readLog(log);
  const interrupts = requestsOf(entries, 'turn/interrupt');
  assert.deepEqual(interrupts.map((entry) => entry.params), [{ threadId: 'thread-a', turnId: 'thread-a-turn' }]);
  assert.deepEqual(lifecycleOf(entries).slice(0, 3), ['start', 'exit', 'start'], 'the first app-server was gone before the second started');
  const resume = requestsOf(entries, 'thread/resume')[0];
  assert.equal(resume?.params.threadId, 'thread-switch');
  assert.equal(resume?.params.sandbox, 'read-only');
  assert.equal(isHeld('app-switch'), false);
});

test('✕ on one agent stops only that agent; the hold lasts until the other ends', async () => {
  useFakeAppServer({
    threadId: 'thread-stop',
    steps: [spawn('spawn-a', 'thread-a', '/root/reader'), spawn('spawn-b', 'thread-b', '/root/writer'), { type: 'complete' }],
    afterTurn: [
      { type: 'waitFor', method: 'turn/interrupt' },
      pause(200),
      childItem('thread-b', agentMessage('b1', 'Writer done'), true),
      finish('thread-b', '/root/writer'),
    ],
  });
  const { frames, writer } = createWriter();
  const run = startRun('spawn two', { sessionId: 'app-stop' }, writer);
  await waitFor(() => isHeld('app-stop'), 'the hold');

  assert.equal(await codexRuntime.stopBackgroundTask('app-stop', 'spawn-unknown'), false);
  assert.equal(await codexRuntime.stopBackgroundTask('app-stop', 'spawn-a'), true);
  assert.equal(lastCard(frames, 'spawn-a')?.subagent.status, 'stopped');
  assert.equal(tasksOf(frames, 'spawn-a').at(-1)?.status, 'stopped');
  assert.equal(isHeld('app-stop'), true, 'the writer still runs');
  assert.deepEqual(backgroundTasks('app-stop').map((task) => task.taskId), ['spawn-b']);

  await run.promise;
  assert.equal(lastCard(frames, 'spawn-b')?.subagent.status, 'completed');
  assert.equal(isHeld('app-stop'), false);
  assert.equal(await codexRuntime.stopBackgroundTask('app-stop', 'spawn-b'), false, 'nothing is left to stop');
});

test('Stop while held, and Stop of a turn the held app-server took, stop the agents too', async () => {
  const log = useFakeAppServer({
    threadId: 'thread-abort',
    steps: [spawn('spawn-a', 'thread-a', '/root/scout'), { type: 'complete' }],
    afterTurn: [{ type: 'waitFor', method: 'never-sent' }],
    nextTurns: [[{ type: 'hang' }]],
  });
  const first = createWriter();
  const firstRun = startRun('spawn a scout', { sessionId: 'app-abort' }, first.writer);
  await waitFor(() => isHeld('app-abort'), 'the hold');

  // A message the held app-server takes, then Stop on that turn.
  const resumedContext = createContext({ resolveProviderSessionId: () => 'thread-abort' });
  const second = createWriter();
  const secondRun = startRun('keep going', { sessionId: 'app-abort' }, second.writer, resumedContext);
  await waitFor(async () => requestsOf(await readLog(log), 'turn/start').length === 2, 'the second turn to start');
  assert.equal(await codexRuntime.abort('app-abort'), true);
  await secondRun.promise;
  await firstRun.promise;

  assert.equal(second.frames.some((frame) => frame.kind === 'complete'), false, 'the gateway reports a stopped turn');
  assert.equal(lastCard(second.frames, 'spawn-a')?.subagent.status, 'stopped');
  const entries = await readLog(log);
  const interrupted = requestsOf(entries, 'turn/interrupt').map((entry) => entry.params.threadId).sort();
  assert.deepEqual(interrupted, ['thread-a', 'thread-abort']);
  assert.equal(isHeld('app-abort'), false);

  // Stop while only held: the hold is let go, its agent interrupted.
  const log2 = useFakeAppServer({
    threadId: 'thread-abort-held',
    steps: [spawn('spawn-a', 'thread-a', '/root/scout'), { type: 'complete' }],
    afterTurn: [{ type: 'waitFor', method: 'never-sent' }],
  });
  const third = createWriter();
  const thirdRun = startRun('spawn a scout', { sessionId: 'app-abort-held' }, third.writer);
  await waitFor(() => isHeld('app-abort-held'), 'the second hold');
  assert.equal(await codexRuntime.abort('app-abort-held'), true);
  await thirdRun.promise;
  assert.equal(lastCard(third.frames, 'spawn-a')?.subagent.status, 'stopped');
  assert.deepEqual(requestsOf(await readLog(log2), 'turn/interrupt').map((entry) => entry.params.threadId), ['thread-a']);
});

test('the ceiling re-arms while Codex reports the agent active, however quiet it is', async () => {
  const log = useFakeAppServer({
    threadId: 'thread-quiet',
    steps: [spawn('spawn-a', 'thread-a', '/root/scout'), { type: 'complete' }],
    // Silent for well over two ceilings.
    afterTurn: [pause(CEILING_MS * 2.6), childItem('thread-a', agentMessage('a1', 'Done at last'), true), finish('thread-a', '/root/scout')],
  });
  const notices: unknown[] = [];
  const { frames, writer } = createWriter();
  const run = startRun('spawn a scout', { sessionId: 'app-quiet' }, writer, createContext({
    postBackgroundWaitNotice: (input) => { notices.push(input); return null; },
  }));
  await run.promise;

  const reads = requestsOf(await readLog(log), 'thread/read');
  assert.ok(reads.length >= 2, `the ceiling checked the agent more than once (${reads.length})`);
  assert.ok(reads.every((entry) => entry.params.threadId === 'thread-a'));
  assert.deepEqual(notices, [], 'an agent Codex reports active is waited for');
  assert.equal(lastCard(frames, 'spawn-a')?.subagent.status, 'completed');
  assert.equal(lastOf(frames, (frame) => frame.kind === 'tool_result' && frame.toolId === 'spawn-a')?.content, 'Done at last');
});

test('an agent whose end never arrives is let go at the ceiling, with a notice stored in the session', async () => {
  useFakeAppServer({
    threadId: 'thread-ghost',
    steps: [spawn('spawn-a', 'thread-ghost-agent', '/root/ghost'), { type: 'complete' }],
    // Codex says the agent's thread is idle, but its `turn/completed` never came.
    inactiveChildren: ['thread-ghost-agent'],
    afterTurn: [{ type: 'waitFor', method: 'never-sent' }],
  });
  const notices: Array<Record<string, unknown>> = [];
  const { frames, writer } = createWriter();
  const run = startRun('spawn a ghost', { sessionId: 'app-ghost' }, writer, createContext({
    postBackgroundWaitNotice: (input) => {
      notices.push(input);
      return { id: 'session_notice_1', kind: 'text', role: 'assistant', sessionId: input.sessionId, provider: input.provider, timestamp: input.at.toISOString(), content: 'stored', backgroundWaitNotice: { silentForMs: input.silentForMs, waitedFor: input.waitedFor } } as NormalizedMessage;
    },
  }));
  await run.promise;

  assert.equal(notices.length, 1);
  assert.equal(notices[0].provider, 'codex');
  assert.equal(notices[0].silentForMs, CEILING_MS);
  assert.equal(notices[0].waitedFor, 'subagents');
  assert.ok(frames.some((frame) => frame.id === 'session_notice_1'), 'the stored row is the one sent live');
  assert.equal(lastCard(frames, 'spawn-a')?.subagent.status, 'stopped');
  assert.equal(isHeld('app-ghost'), false);

  // Without a store the notice goes live only, naming Codex's own setting.
  useFakeAppServer({
    threadId: 'thread-ghost-2',
    steps: [spawn('spawn-a', 'thread-ghost-agent', '/root/ghost'), { type: 'complete' }],
    inactiveChildren: ['thread-ghost-agent'],
    afterTurn: [{ type: 'waitFor', method: 'never-sent' }],
  });
  const live = createWriter();
  await startRun('spawn a ghost', { sessionId: 'app-ghost-2' }, live.writer).promise;
  const notice = live.frames.find((frame) => frame.kind === 'error');
  assert.match(String(notice?.content), /stopped waiting for its subagents/);
  assert.match(String(notice?.content), /CODEX_BG_WAIT_CEILING_MS/);
});

test('a turn Codex starts on its own while held is relayed to the chat, and waited for', async () => {
  useFakeAppServer({
    threadId: 'thread-relay',
    steps: [spawn('spawn-a', 'thread-a', '/root/scout'), { type: 'complete' }],
    afterTurn: [
      pause(50),
      childItem('thread-a', agentMessage('a1', 'Scout done'), true),
      finish('thread-a', '/root/scout'),
      { type: 'codexTurn', text: 'The scout found README.md.' },
    ],
  });
  const { frames, writer } = createWriter();
  await startRun('spawn a scout', { sessionId: 'app-relay' }, writer).promise;
  const relayed = frames.find((frame) => frame.kind === 'text' && frame.content === 'The scout found README.md.');
  assert.ok(relayed, 'the follow-up turn\'s reply reached the chat');
  assert.ok(!relayed.parentToolUseId);
  assert.equal(frames.filter((frame) => frame.kind === 'complete').length, 1, 'only the user\'s turn reports a complete');
});

// ─── Kept idle for the agents' unread results ───────────────────────────────
//
// Codex 0.177.4 keeps the result of an agent that ended after its parent's
// turn in the app-server's memory, for the parent's next turn on that same
// process (the fake logs what each parent turn took: `fake/parentInput`).

test('an agent that finishes after its parent\'s turn keeps the app-server idle, as no work, and the next message runs on it and gets the result', async () => {
  const log = useFakeAppServer({
    threadId: 'thread-idle',
    steps: [spawn('spawn-a', 'thread-a', '/root/scout'), { type: 'complete' }],
    afterTurn: [pause(100), childItem('thread-a', agentMessage('a1', 'Found README.md'), true), finish('thread-a', '/root/scout', { finalMessage: 'Found README.md' })],
    nextTurns: [[parentItem(agentMessage('m2', 'The scout found README.md.')), { type: 'complete' }]],
  });
  const ended: string[] = [];
  const unsubscribe = codexRuntime.onBackgroundWorkEnded((sessionId) => ended.push(sessionId));
  try {
    const first = createWriter();
    const firstRun = startRun('spawn a scout', { sessionId: 'app-idle' }, first.writer);
    await waitFor(() => isHeld('app-idle'), 'the hold');
    // The run lasts while work runs, and settles once the process is only idle.
    await firstRun.promise;
    assert.equal(firstRun.state.error, null);

    assert.equal(isIdle('app-idle'), true);
    assert.equal(isHeld('app-idle'), false, 'not background work');
    assert.deepEqual(backgroundTasks('app-idle'), [], 'no chip: every agent is done');
    assert.equal(lastCard(first.frames, 'spawn-a')?.subagent.status, 'completed');
    assert.equal(first.frames.filter((frame) => frame.kind === 'complete').length, 1, 'the chat looks finished, as normal');
    assert.ok(codexRuntime.listProcesses().some((entry) => entry.sessionId === 'app-idle'), 'still the session\'s process (the memory watchdog attributes it)');
    assert.deepEqual(ended, ['app-idle'], 'the work is over');

    const resumedContext = createContext({ resolveProviderSessionId: () => 'thread-idle' });
    assert.deepEqual(
      await codexRuntime.wouldStopBackgroundWork('app-idle', { sessionId: 'app-idle', cwd: tempRoot, effort: 'high', permissionMode: 'acceptEdits' }, resumedContext),
      { stops: false },
      'a turn the idle process can take loses nothing',
    );

    const second = createWriter();
    const secondRun = startRun('what did it find?', { sessionId: 'app-idle', effort: 'high' }, second.writer, resumedContext);
    await secondRun.promise;
    assert.equal(secondRun.state.error, null);
    assert.ok(second.frames.some((frame) => frame.kind === 'text' && frame.content === 'The scout found README.md.'));
    assert.equal(second.frames.filter((frame) => frame.kind === 'complete').length, 1);

    // That turn delivered the results; nothing is kept for any later one.
    await waitFor(async () => lifecycleOf(await readLog(log)).includes('exit'), 'the app-server to be let go after the turn');
    assert.equal(isIdle('app-idle'), false);
    const entries = await readLog(log);
    assert.deepEqual(lifecycleOf(entries), ['start', 'exit'], 'one app-server for both turns');
    assert.equal(requestsOf(entries, 'initialize').length, 1);
    assert.equal(requestsOf(entries, 'thread/resume').length, 0);
    assert.deepEqual(requestsOf(entries, 'turn/start').map((entry) => entry.params.input[0].text), ['spawn a scout', 'what did it find?']);
    assert.deepEqual(parentInputsOf(entries), [[], ['/root/scout:completed']], 'the parent\'s next turn got the agent\'s result');
  } finally {
    unsubscribe();
  }
});

test('agents that all finish before their parent\'s turn ends leave nothing unread: the app-server is let go with the turn', async () => {
  const log = useFakeAppServer({
    threadId: 'thread-done-early',
    steps: [
      spawn('spawn-a', 'thread-a', '/root/scout'),
      childItem('thread-a', agentMessage('a1', 'Scout done'), true),
      finish('thread-a', '/root/scout'),
      pause(50),
      { type: 'complete' },
    ],
  });
  const { frames, writer } = createWriter();
  const run = startRun('spawn a quick scout', { sessionId: 'app-done-early' }, writer);
  await run.promise;
  assert.equal(lastCard(frames, 'spawn-a')?.subagent.status, 'completed');
  assert.equal(isIdle('app-done-early'), false);
  assert.equal(isHeld('app-done-early'), false);
  await waitFor(async () => lifecycleOf(await readLog(log)).includes('exit'), 'the app-server to exit');
});

test('a held process whose agents all ended unasked (✕) is let go: nothing is unread', async () => {
  const log = useFakeAppServer({
    threadId: 'thread-stopped-only',
    steps: [spawn('spawn-a', 'thread-a', '/root/scout'), { type: 'complete' }],
    afterTurn: [{ type: 'waitFor', method: 'never-sent' }],
  });
  const { writer } = createWriter();
  const run = startRun('spawn a scout', { sessionId: 'app-stopped-only' }, writer);
  await waitFor(() => isHeld('app-stopped-only'), 'the hold');
  assert.equal(await codexRuntime.stopBackgroundTask('app-stopped-only', 'spawn-a'), true);
  await run.promise;
  assert.equal(isIdle('app-stopped-only'), false);
  await waitFor(async () => lifecycleOf(await readLog(log)).includes('exit'), 'the app-server to exit');
});

test('the idle limit lets an idle app-server go quietly: no notice, as nothing was cut off', async () => {
  const log = useFakeAppServer({
    threadId: 'thread-idle-limit',
    steps: [spawn('spawn-a', 'thread-a', '/root/scout'), { type: 'complete' }],
    afterTurn: [pause(50), finish('thread-a', '/root/scout')],
  });
  const notices: unknown[] = [];
  const ended: string[] = [];
  const unsubscribe = codexRuntime.onBackgroundWorkEnded((sessionId) => ended.push(sessionId));
  try {
    const { frames, writer } = createWriter();
    const run = startRun('spawn a scout', { sessionId: 'app-idle-limit' }, writer, createContext({
      postBackgroundWaitNotice: (input) => { notices.push(input); return null; },
    }));
    await run.promise;
    assert.equal(isIdle('app-idle-limit'), true);
    const idleAt = Date.now();
    const framesWhenIdle = frames.length;

    await waitFor(() => !isIdle('app-idle-limit'), 'the idle limit', CEILING_MS * 10);
    assert.ok(Date.now() - idleAt >= CEILING_MS * 0.8, 'held idle for about the limit');
    await waitFor(async () => lifecycleOf(await readLog(log)).includes('exit'), 'the app-server to exit');
    // The end is announced as the hold settles, which can land a moment after
    // the process's exit is logged on a loaded machine.
    await waitFor(() => ended.length >= 2, 'the end of the idle hold to be announced');
    assert.deepEqual(notices, []);
    assert.deepEqual(frames.slice(framesWhenIdle), [], 'nothing more reaches the chat');
    assert.deepEqual(ended, ['app-idle-limit', 'app-idle-limit'], 'gone idle, then gone');
  } finally {
    unsubscribe();
  }
});

test('a send the idle app-server cannot take says it loses the unread results, and sent anyway, the idle process goes first', async () => {
  const log = useFakeAppServer({
    threadId: 'thread-idle-switch',
    steps: [spawn('spawn-a', 'thread-a', '/root/scout'), { type: 'complete' }],
    afterTurn: [pause(50), finish('thread-a', '/root/scout')],
  });
  const { writer } = createWriter();
  await startRun('spawn a scout', { sessionId: 'app-idle-switch' }, writer).promise;
  assert.equal(isIdle('app-idle-switch'), true);

  const resumedContext = createContext({ resolveProviderSessionId: () => 'thread-idle-switch' });
  const preview = (options: Record<string, unknown>, context = resumedContext) => (
    codexRuntime.wouldStopBackgroundWork('app-idle-switch', { sessionId: 'app-idle-switch', cwd: tempRoot, ...options }, context)
  );
  assert.deepEqual(await preview({ permissionMode: 'bypassPermissions' }), { stops: true, reason: 'permissionMode', losesUnreadResults: true });
  assert.deepEqual(await preview({ cwd: path.join(tempRoot, 'elsewhere') }), { stops: true, reason: 'cwd', losesUnreadResults: true });
  assert.deepEqual(await preview({}, createContext({ resolveProviderSessionId: () => 'thread-rewound' })), { stops: true, reason: 'edit', losesUnreadResults: true });
  assert.deepEqual(await preview({ permissionMode: 'auto' }), { stops: false });

  // Sent anyway: the idle process is let go before a new one resumes the
  // thread, which starts with nothing of the agent's.
  useFakeAppServer({ threadId: 'thread-idle-switch' }, log);
  const second = createWriter();
  const secondRun = startRun('plan the next step', { sessionId: 'app-idle-switch', permissionMode: 'plan' }, second.writer, resumedContext);
  await secondRun.promise;
  assert.equal(secondRun.state.error, null);
  const entries = await readLog(log);
  assert.deepEqual(lifecycleOf(entries).slice(0, 3), ['start', 'exit', 'start']);
  assert.equal(requestsOf(entries, 'thread/resume')[0]?.params.sandbox, 'read-only');
  assert.deepEqual(parentInputsOf(entries), [[], []], 'the new process had no result to give');
  assert.equal(isIdle('app-idle-switch'), false);
});

test('Stop, a session delete or context clear, and server exit let an idle app-server go', async () => {
  const idleSession = async (sessionId: string) => {
    const log = useFakeAppServer({
      threadId: `thread-${sessionId}`,
      steps: [spawn('spawn-a', 'thread-a', '/root/scout'), { type: 'complete' }],
      afterTurn: [pause(50), finish('thread-a', '/root/scout')],
    });
    const { frames, writer } = createWriter();
    await startRun('spawn a scout', { sessionId }, writer).promise;
    assert.equal(isIdle(sessionId), true);
    return { log, frames };
  };
  const gone = async (log: string) => waitFor(async () => lifecycleOf(await readLog(log)).includes('exit'), 'the app-server to exit');

  // Stop (the plugin API's stop, or a scheduled message interrupting).
  const stopped = await idleSession('app-idle-stop');
  assert.equal(await codexRuntime.abort('app-idle-stop'), true);
  assert.equal(isIdle('app-idle-stop'), false);
  await gone(stopped.log);
  assert.equal(await codexRuntime.abort('app-idle-stop'), false, 'nothing left to stop');

  // What a session delete and a context clear call.
  const released = await idleSession('app-idle-release');
  codexRuntime.releaseHeldProcess('app-idle-release');
  await gone(released.log);
  assert.equal(isIdle('app-idle-release'), false);

  // Server exit.
  const exiting = await idleSession('app-idle-exit');
  stopCodexAppServersOnExit();
  await gone(exiting.log);
  await waitFor(() => !isIdle('app-idle-exit'), 'the session to let go of it');
  assert.ok(!exiting.frames.some((frame) => frame.kind === 'error'), 'none of these reach the chat as an error');
});

// ─── Through the chat gateway, with a database ──────────────────────────────

async function withDatabase(runTest: (context: { userId: number; directory: string }) => Promise<void>): Promise<void> {
  const previous = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-hold-db-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  await initializeDatabase();
  try {
    const userId = Number(userDb.createUser(`codex-${logCounter}`, 'hash').id);
    await runTest({ userId, directory });
  } finally {
    chatRunRegistry.clearAll();
    closeConnection();
    if (previous === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previous;
    }
    await rm(directory, { recursive: true, force: true });
  }
}

/** The provider runtime service the server runs, over the real Codex provider. */
function createGateway() {
  const codex = providerRegistry.resolveProvider('codex');
  return createProviderRuntimeService({
    listProviders: () => [codex],
    resolveProvider: () => codex,
    resolveProviderSessionId: (sessionId) => (sessionId ? sessionsDb.getSessionById(sessionId)?.provider_session_id ?? null : null),
    resolveResumeModel: async (_provider, _sessionId, requested) => (typeof requested === 'string' && requested ? requested : 'gpt-6.2-sol'),
    getProviderModels: async () => CATALOG as never,
    postBackgroundWaitNotice: () => null,
  });
}

test('a Codex app-server held for its agents keeps the session\'s in-flight row, and the run, until it ends', async () => {
  await withDatabase(async ({ userId, directory }) => {
    useFakeAppServer({
      threadId: 'thread-db-held',
      steps: [spawn('spawn-a', 'thread-a', '/root/scout'), { type: 'complete' }],
      afterTurn: [pause(900), childItem('thread-a', agentMessage('a1', 'Scout done'), true), finish('thread-a', '/root/scout')],
    });
    const gateway = createGateway();
    const stopTracking = initializeInFlightRunTracking(gateway, { settleGraceMs: 0 });
    try {
      sessionsDb.createAppSession('app-db-held', 'codex', directory, 'Held Codex session');
      const turn = runDetachedChatTurn({ sessionId: 'app-db-held', userId, content: 'spawn a scout', options: {} }, { runtime: gateway });
      const runId = chatRunRegistry.getRun('app-db-held')?.runId;
      assert.equal(inFlightRunsDb.get('app-db-held')?.run_id, runId);

      await waitFor(() => chatRunRegistry.getRun('app-db-held')?.status === 'completed', 'the turn to complete');
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(gateway.hasBackgroundWork('app-db-held'), true);
      assert.equal(inFlightRunsDb.get('app-db-held')?.run_id, runId, 'the held agents keep the row a restart resumes from');
      assert.ok(chatRunRegistry.getRun('app-db-held'), 'the completed run stays registered while the work lasts');

      await turn;
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(gateway.hasBackgroundWork('app-db-held'), false);
      assert.equal(inFlightRunsDb.get('app-db-held'), null, 'nothing of the session is in flight any more');
    } finally {
      stopTracking();
    }
  });
});

test('the running-sessions list (plugin listRunningSessions) shows a held Codex session as background work, and its stop route stops one agent', async () => {
  await withDatabase(async ({ userId, directory }) => {
    useFakeAppServer({
      threadId: 'thread-db-list',
      steps: [spawn('spawn-a', 'thread-a', '/root/reader'), spawn('spawn-b', 'thread-b', '/root/writer'), { type: 'complete' }],
      afterTurn: [{ type: 'waitFor', method: 'turn/interrupt' }, pause(100), finish('thread-b', '/root/writer')],
    });
    const gateway = createGateway();
    sessionsDb.createAppSession('app-db-list', 'codex', directory, 'Listed Codex session');
    const turn = runDetachedChatTurn({ sessionId: 'app-db-list', userId, content: 'spawn two', options: {} }, { runtime: gateway });
    await waitFor(() => isHeld('app-db-list'), 'the hold');

    const entry = (await sessionsService.listRunningSessions()).find((candidate) => candidate.sessionId === 'app-db-list');
    assert.ok(entry, 'the held session is listed');
    assert.equal(entry.provider, 'codex');
    assert.equal(entry.background, true);
    assert.equal(entry.canInterrupt, false, 'no turn runs: Stop has nothing to interrupt; each agent has its ✕');
    assert.deepEqual(entry.tasks?.map((task) => task.taskId), ['spawn-a', 'spawn-b']);
    assert.equal(entry.processIds?.length, 1, 'the held app-server is tied to the session');

    // A send in another sandbox would stop the agents; the send-check route says so.
    assert.deepEqual(
      await checkSendStopsBackgroundWork({ sessionId: 'app-db-list', options: { permissionMode: 'plan' } }, { runtime: gateway }),
      { stops: true, reason: 'permissionMode' },
    );
    assert.deepEqual(
      await checkSendStopsBackgroundWork({ sessionId: 'app-db-list', options: { permissionMode: 'acceptEdits', effort: 'high' } }, { runtime: gateway }),
      { stops: false },
    );

    // The plugin host API's stopBackgroundTask.
    const stopped = await stopSessionBackgroundTask({ sessionId: 'app-db-list', taskId: 'spawn-a', userId }, { runtime: gateway });
    assert.deepEqual(stopped, { status: 'stopped', sessionId: 'app-db-list' });
    const after = (await sessionsService.listRunningSessions()).find((candidate) => candidate.sessionId === 'app-db-list');
    assert.deepEqual(after?.tasks?.map((task) => task.taskId), ['spawn-b']);

    await turn;
    assert.equal((await sessionsService.listRunningSessions()).some((candidate) => candidate.sessionId === 'app-db-list'), false);
  });
});

test('an idle Codex process is no running work: the run and in-flight row end, the running-sessions list (plugin listRunningSessions) leaves it out, and the next message reuses it', async () => {
  await withDatabase(async ({ userId, directory }) => {
    const log = useFakeAppServer({
      threadId: 'thread-db-idle',
      steps: [spawn('spawn-a', 'thread-a', '/root/scout'), { type: 'complete' }],
      afterTurn: [pause(300), childItem('thread-a', agentMessage('a1', 'Scout done'), true), finish('thread-a', '/root/scout')],
      nextTurns: [[parentItem(agentMessage('m2', 'Read it.')), { type: 'complete' }]],
    });
    const gateway = createGateway();
    const stopTracking = initializeInFlightRunTracking(gateway, { settleGraceMs: 0 });
    try {
      sessionsDb.createAppSession('app-db-idle', 'codex', directory, 'Idle Codex session');
      const turn = runDetachedChatTurn({ sessionId: 'app-db-idle', userId, content: 'spawn a scout', options: {} }, { runtime: gateway });
      await waitFor(() => isHeld('app-db-idle'), 'the hold');
      assert.ok(inFlightRunsDb.get('app-db-idle'), 'held work keeps the row');

      await turn;
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(isIdle('app-db-idle'), true);
      assert.equal(gateway.hasBackgroundWork('app-db-idle'), false);
      assert.equal(inFlightRunsDb.get('app-db-idle'), null, 'a restart has nothing to resume');
      assert.equal(chatRunRegistry.isProcessing('app-db-idle'), false);
      assert.notEqual(chatRunRegistry.getRun('app-db-idle')?.status, 'running');

      // Not running work, for the chat's poll and the plugin API alike…
      assert.equal((await sessionsService.listRunningSessions()).some((entry) => entry.sessionId === 'app-db-idle'), false);
      // …but listed apart, so the chat can warn before a send that loses the results.
      const idleEntry = sessionsService.listIdleSessions().find((entry) => entry.sessionId === 'app-db-idle');
      assert.equal(idleEntry?.provider, 'codex');
      assert.equal(idleEntry?.holds, 'unreadSubagentResults');
      assert.equal(idleEntry?.processIds?.length, 1);

      assert.deepEqual(
        await checkSendStopsBackgroundWork({ sessionId: 'app-db-idle', options: { permissionMode: 'plan' } }, { runtime: gateway }),
        { stops: true, reason: 'permissionMode', losesUnreadResults: true },
      );
      assert.deepEqual(
        await checkSendStopsBackgroundWork({ sessionId: 'app-db-idle', options: { permissionMode: 'acceptEdits' } }, { runtime: gateway }),
        { stops: false },
      );

      // The next message, through the gateway: the same app-server.
      await runDetachedChatTurn({ sessionId: 'app-db-idle', userId, content: 'what did it find?', options: { permissionMode: 'acceptEdits' } }, { runtime: gateway });
      await waitFor(async () => lifecycleOf(await readLog(log)).includes('exit'), 'the app-server to be let go after that turn');
      const entries = await readLog(log);
      assert.equal(lifecycleOf(entries).filter((event) => event === 'start').length, 1);
      assert.deepEqual(parentInputsOf(entries), [[], ['/root/scout:completed']]);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(inFlightRunsDb.get('app-db-idle'), null);
      assert.equal(sessionsService.listIdleSessions().some((entry) => entry.sessionId === 'app-db-idle'), false);
    } finally {
      stopTracking();
    }
  });
});

test('clearing an idle session\'s context lets its app-server go', async () => {
  await withDatabase(async ({ userId, directory }) => {
    const log = useFakeAppServer({
      threadId: 'thread-db-clear',
      steps: [spawn('spawn-a', 'thread-a', '/root/scout'), { type: 'complete' }],
      afterTurn: [pause(50), finish('thread-a', '/root/scout')],
    });
    const gateway = createGateway();
    sessionsDb.createAppSession('app-db-clear', 'codex', directory, 'Cleared Codex session');
    await runDetachedChatTurn({ sessionId: 'app-db-clear', userId, content: 'spawn a scout', options: {} }, { runtime: gateway });
    await waitFor(() => isIdle('app-db-clear'), 'the idle hold');

    // Not busy: an idle process does not block the clear.
    const result = await sessionsService.clearSessionContext('app-db-clear');
    assert.equal(result.cleared, true);
    await waitFor(async () => lifecycleOf(await readLog(log)).includes('exit'), 'the app-server to exit');
    assert.equal(isIdle('app-db-clear'), false);
  });
});

test('a queued turn the idle app-server cannot take is not held back: the idle process goes and the turn runs at once', async () => {
  await withDatabase(async ({ userId, directory }) => {
    const log = useFakeAppServer({
      threadId: 'thread-db-queued',
      steps: [spawn('spawn-a', 'thread-a', '/root/scout'), { type: 'complete' }],
      afterTurn: [pause(300), finish('thread-a', '/root/scout')],
    });
    const gateway = createGateway();
    initializeScheduledMessageDispatcher(gateway);
    try {
      sessionsDb.createAppSession('app-db-queued', 'codex', directory, 'Queued over idle Codex');
      const turn = runDetachedChatTurn({ sessionId: 'app-db-queued', userId, content: 'spawn a scout', options: {} }, { runtime: gateway });
      await waitFor(() => isHeld('app-db-queued'), 'the hold');
      // Queued while the agent runs, in a sandbox the process cannot take: it
      // waits for the agent (that would stop it), but not for the idle process.
      useFakeAppServer({ threadId: 'thread-db-queued' }, log);
      assert.equal(sessionDraftsDb.appendQueuedMessage(userId, 'app-db-queued', { content: 'now plan it', options: { permissionMode: 'plan' } }, 50), true);
      await turn;

      await waitFor(async () => requestsOf(await readLog(log), 'thread/resume').length === 1, 'the queued turn to start on a new process');
      await waitFor(() => !chatRunRegistry.isProcessing('app-db-queued'), 'the queued turn to end');
      const entries = await readLog(log);
      assert.deepEqual(lifecycleOf(entries).slice(0, 3), ['start', 'exit', 'start'], 'the idle process went first');
      assert.equal(requestsOf(entries, 'thread/resume')[0]?.params.sandbox, 'read-only');
      assert.deepEqual(requestsOf(entries, 'turn/start').map((entry) => entry.params.input[0].text), ['spawn a scout', 'now plan it']);
      assert.deepEqual(parentInputsOf(entries), [[], []], 'the results went with the idle process, as the preview warned');
      assert.equal(sessionDraftsDb.listQueuedMessages('app-db-queued').length, 0, 'the queue is empty');
      assert.equal(isIdle('app-db-queued'), false);
    } finally {
      closeScheduledMessageDispatcher();
    }
  });
});
