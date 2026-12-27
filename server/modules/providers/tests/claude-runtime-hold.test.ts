import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionNoticesDb, sessionsDb } from '@/modules/database/index.js';
import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import {
  BG_WAIT_CEILING_MS,
  claudeRuntime,
  listClaudeSDKBackgroundWork,
  queryClaudeSDK,
  onClaudeSDKBackgroundWorkEnded,
  readBgWaitCeilingMs,
  steerClaudeSDKSession,
  stopClaudeSDKTask,
  wouldClaudeSDKSendStopBackgroundWork,
} from '@/modules/providers/list/claude/claude-runtime.provider.js';
import { postBackgroundWaitNotice } from '@/modules/providers/services/background-wait-notice.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import type { NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

/**
 * The runtime keeps the CLI's stdin open after a turn's `result` while the
 * turn's background work is outstanding, and lets go when that work has
 * reported. These drive `queryClaudeSDK` with a scripted SDK stream — the
 * seam is `context.createQuery` — and watch the held prompt stream: the CLI
 * exits when it ends, so "released" is the whole outcome.
 */

const SESSION_ID = 'app-hold-session';
const NATIVE_ID = 'native-hold-session';

type Scripted = {
  emit: (message: Record<string, unknown>) => void;
  end: () => void;
  released: () => boolean;
  stopped: string[];
  /** Every prompt message the CLI read from its stdin, in order. */
  prompts: unknown[];
  /** Live switches the runtime made: `model:<id>` and `mode:<mode>`. */
  switches: string[];
  /** When set, stop_task is recorded but never answered. */
  stopHangs: boolean;
  /** Set before the run starts: its query has `applyFlagSettings`, recorded in `switches` as `settings:<json>`. */
  changesEffortLive?: boolean;
  /** The options the runtime started the query with. */
  options: () => Record<string, unknown> | null;
};

/** A stand-in for the SDK query: yields what the test emits, and reads the held prompt to notice its release. */
function createScriptedQuery(): { createQuery: NonNullable<ProviderRuntimeContext['createQuery']>; script: Scripted } {
  const queue: Array<Record<string, unknown> | null> = [];
  let wake: (() => void) | null = null;
  let released = false;
  const stopped: string[] = [];
  const prompts: unknown[] = [];
  const switches: string[] = [];
  let startedWith: Record<string, unknown> | null = null;

  const script: Scripted = {
    emit: (message) => { queue.push(message); wake?.(); },
    end: () => { queue.push(null); wake?.(); },
    released: () => released,
    stopped,
    prompts,
    switches,
    stopHangs: false,
    options: () => startedWith,
  };

  const createQuery: NonNullable<ProviderRuntimeContext['createQuery']> = ({ prompt, options }) => {
    startedWith = options as Record<string, unknown>;
    void (async () => {
      for await (const message of prompt) { prompts.push(message); }
      released = true;
    })();

    const iterator = (async function* () {
      for (;;) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => { wake = resolve; });
          wake = null;
          continue;
        }
        const next = queue.shift();
        if (next === null || next === undefined) {
          return;
        }
        yield next;
      }
    })();

    return Object.assign(iterator, {
      interrupt: async () => {},
      stopTask: async (taskId: string) => {
        stopped.push(taskId);
        if (script.stopHangs) await new Promise(() => {});
      },
      setModel: async (model?: string) => { switches.push(`model:${model}`); },
      setPermissionMode: async (mode: string) => { switches.push(`mode:${mode}`); },
      ...(script.changesEffortLive
        ? { applyFlagSettings: async (settings: Record<string, unknown>) => { switches.push(`settings:${JSON.stringify(settings)}`); } }
        : {}),
    });
  };

  return { createQuery, script };
}

async function withRun(
  runTest: (context: { script: Scripted; sent: NormalizedMessage[]; done: Promise<unknown> }) => Promise<void>,
  contextOverrides: Partial<ProviderRuntimeContext> = {},
): Promise<void> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-hold-'));
  const { createQuery, script } = createScriptedQuery();
  const sent: NormalizedMessage[] = [];
  const writer = { send: (message: NormalizedMessage) => { sent.push(message); }, userId: null };
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
    createQuery,
    ...contextOverrides,
  };

  try {
    const done = queryClaudeSDK('hello', { sessionId: SESSION_ID, cwd }, writer as never, context);
    await runTest({ script, sent, done });
    script.end();
    await done;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 25); });

// A fixed settle can be too short on a loaded machine; the supersede tests
// wait for the run to have actually processed its turn instead.
async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) {
    await settle();
  }
  assert.ok(condition(), 'condition never became true');
}

const init = () => ({ type: 'system', subtype: 'init', session_id: NATIVE_ID });
const toolUse = (id: string, name: string, input: Record<string, unknown>) => ({
  type: 'assistant', session_id: NATIVE_ID, parent_tool_use_id: null,
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
});
const ack = (id: string, text: string, toolUseResult: Record<string, unknown>) => ({
  type: 'user', session_id: NATIVE_ID, parent_tool_use_id: null,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] },
  tool_use_result: toolUseResult,
});
const taskStarted = (taskId: string, toolUseId: string, taskType: string) => ({
  type: 'system', subtype: 'task_started', session_id: NATIVE_ID, task_id: taskId, tool_use_id: toolUseId, description: `Task ${taskId}`, task_type: taskType,
});
const taskNotification = (taskId: string, toolUseId: string, status: string) => ({
  type: 'system', subtype: 'task_notification', session_id: NATIVE_ID, task_id: taskId, tool_use_id: toolUseId, status, summary: `Task ${taskId} ${status}`, output_file: '',
});
const result = () => ({ type: 'result', subtype: 'success', session_id: NATIVE_ID, result: 'launched', duration_ms: 1, num_turns: 1 });

test('stopping the last outstanding task releases the held process', async () => {
  await withRun(async ({ script, sent, done }) => {
    script.emit(init());
    script.emit(toolUse('toolu_wf', 'Workflow', { script: 'export const meta = {}' }));
    script.emit(taskStarted('wf1', 'toolu_wf', 'local_workflow'));
    script.emit(ack('toolu_wf', 'Workflow launched in background. Task ID: wf1', { status: 'async_launched', taskId: 'wf1', taskType: 'local_workflow' }));
    script.emit(result());
    await waitFor(() => sent.some((message) => message.kind === 'complete') && listClaudeSDKBackgroundWork().length === 1);

    // The turn is over for the client, the process is held for the workflow.
    assert.ok(sent.some((message) => message.kind === 'complete'));
    assert.deepEqual(listClaudeSDKBackgroundWork().map((entry) => [entry.sessionId, entry.tasks.map((task) => task.taskId)]), [[SESSION_ID, ['wf1']]]);
    assert.equal(script.released(), false, 'stdin stays open while the workflow runs');

    // The user stops it. The CLI answers with a `stopped` notification and
    // pushes no follow-up turn, so nothing else would ever end the hold.
    const stopping = stopClaudeSDKTask(SESSION_ID, 'wf1');
    // A second ✕ joins the stop under way rather than sending another.
    const again = stopClaudeSDKTask(SESSION_ID, 'wf1');
    await waitFor(() => script.stopped.length > 0);
    assert.deepEqual(script.stopped, ['wf1']);
    script.emit(taskNotification('wf1', 'toolu_wf', 'stopped'));
    assert.equal(await stopping, true, 'the stop counts once the task has settled');
    assert.equal(await again, true);
    await settle();

    assert.deepEqual(listClaudeSDKBackgroundWork(), []);
    assert.equal(script.released(), true, 'the process is let go once nothing is outstanding');
    void done;
  });
});

test('a stop the CLI acknowledges without ending the task fails', async () => {
  await withRun(async ({ script, done }) => {
    script.emit(init());
    script.emit(toolUse('toolu_mon', 'Monitor', { command: 'tail -f log', description: 'watch' }));
    script.emit(taskStarted('m1', 'toolu_mon', 'local_bash'));
    script.emit(result());
    await waitFor(() => listClaudeSDKBackgroundWork().length === 1);

    await assert.rejects(stopClaudeSDKTask(SESSION_ID, 'm1', 50), /still running/);
    assert.deepEqual(script.stopped, ['m1']);
    assert.equal(listClaudeSDKBackgroundWork().length, 1, 'the task is still tracked');

    // The failed stop is not reused: another ✕ reaches the CLI again.
    await assert.rejects(stopClaudeSDKTask(SESSION_ID, 'm1', 50), /still running/);
    assert.deepEqual(script.stopped, ['m1', 'm1']);

    script.emit(taskNotification('m1', 'toolu_mon', 'stopped'));
    await settle();
    void done;
  });
});

test('a stop the CLI never answers fails at the deadline', async () => {
  await withRun(async ({ script, done }) => {
    script.emit(init());
    script.emit(toolUse('toolu_mon', 'Monitor', { command: 'tail -f log', description: 'watch' }));
    script.emit(taskStarted('m1', 'toolu_mon', 'local_bash'));
    script.emit(result());
    await waitFor(() => listClaudeSDKBackgroundWork().length === 1);

    script.stopHangs = true;
    try {
      await assert.rejects(stopClaudeSDKTask(SESSION_ID, 'm1', 50), /did not answer/);

      // The task ending still counts, answer or not.
      const stopping = stopClaudeSDKTask(SESSION_ID, 'm1');
      await waitFor(() => script.stopped.length === 2);
      script.emit(taskNotification('m1', 'toolu_mon', 'stopped'));
      assert.equal(await stopping, true);
    } finally {
      script.stopHangs = false;
    }
    await settle();
    void done;
  });
});

test('a task that reported completed keeps the hold for the turn that relays its result', async () => {
  await withRun(async ({ script }) => {
    script.emit(init());
    script.emit(toolUse('toolu_wf', 'Workflow', { script: 'export const meta = {}' }));
    script.emit(taskStarted('wf1', 'toolu_wf', 'local_workflow'));
    script.emit(ack('toolu_wf', 'Workflow launched in background. Task ID: wf1', { status: 'async_launched', taskId: 'wf1', taskType: 'local_workflow' }));
    script.emit(result());
    await settle();

    // Completed, unlike stopped, is followed by a turn the CLI pushes to relay
    // the result; closing stdin at the notification would cut it short.
    script.emit(taskNotification('wf1', 'toolu_wf', 'completed'));
    await settle();
    assert.equal(script.released(), false);

    script.emit(result());
    await settle();
    assert.equal(script.released(), true, 'the follow-up turn\'s result ends the hold');
  });
});

test('an agent that ran in the foreground and settled before the result does not hold the process', async () => {
  await withRun(async ({ script }) => {
    // An Agent call without `run_in_background` is scored as background by
    // the static rule, but the CLI ran it in the foreground: its task started
    // and settled before the turn ended. The task events know that.
    script.emit(init());
    script.emit(toolUse('toolu_agent', 'Agent', { prompt: 'Return the word FOUR', subagent_type: 'general-purpose' }));
    script.emit(taskStarted('a1', 'toolu_agent', 'local_agent'));
    script.emit(taskNotification('a1', 'toolu_agent', 'completed'));
    script.emit(ack('toolu_agent', 'FOUR', { status: 'completed', agentId: 'a1' }));
    script.emit(result());
    await waitFor(() => script.released());

    assert.deepEqual(listClaudeSDKBackgroundWork(), []);
  });
});

test('a turn that needs a fresh process stops the held process\'s tasks before letting it go', async () => {
  // Two runs on one session, each with its own scripted CLI: the first is
  // held for a background agent, the second edits an earlier message, which
  // resumes the transcript partway and so cannot go to the held process.
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-hold-'));
  const first = createScriptedQuery();
  const second = createScriptedQuery();
  const sent: NormalizedMessage[] = [];
  const writer = { send: (message: NormalizedMessage) => { sent.push(message); }, userId: null };
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: Omit<ProviderRuntimeContext, 'createQuery'> = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
  };

  try {
    const firstRun = queryClaudeSDK('start an agent', { sessionId: SESSION_ID, cwd }, writer as never, { ...context, createQuery: first.createQuery });
    await settle();
    first.script.emit(init());
    first.script.emit(toolUse('toolu_agent', 'Agent', { prompt: 'sleep 90', subagent_type: 'general-purpose', run_in_background: true }));
    first.script.emit(taskStarted('a1', 'toolu_agent', 'local_agent'));
    first.script.emit(ack('toolu_agent', 'Async agent launched successfully.', { status: 'async_launched', agentId: 'a1' }));
    first.script.emit(result());
    await waitFor(() => sent.some((message) => message.kind === 'complete'));
    assert.equal(first.script.released(), false, 'the first process is held for its agent');

    // Closing stdin alone would leave the CLI waiting for the agent, so the
    // superseded process would live on next to the new one for as long as
    // the agent runs. The stop has to reach it before stdin ends, because the
    // SDK drops control requests written to an ended stdin.
    const secondRun = queryClaudeSDK('Continue', { sessionId: SESSION_ID, cwd, resumeAnchorId: 'u-anchor' }, writer as never, { ...context, createQuery: second.createQuery });
    await settle();
    assert.deepEqual(first.script.stopped, ['a1'], 'the held process is told to stop its agent');
    assert.equal(first.script.released(), true, 'and is then let go');
    assert.deepEqual(second.script.stopped, [], 'the new process is untouched');

    first.script.emit(taskNotification('a1', 'toolu_agent', 'stopped'));
    first.script.end();
    await firstRun;
    second.script.emit(init());
    second.script.emit(result());
    second.script.end();
    await secondRun;
    assert.deepEqual(listClaudeSDKBackgroundWork(), []);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('a held process is still let go when stopping its tasks throws', async () => {
  // Stopping is best effort; a stop that throws on the spot must not keep the
  // held process alive or take the new turn down with it.
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-hold-'));
  const first = createScriptedQuery();
  const second = createScriptedQuery();
  const sent: NormalizedMessage[] = [];
  const writer = { send: (message: NormalizedMessage) => { sent.push(message); }, userId: null };
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: Omit<ProviderRuntimeContext, 'createQuery'> = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
  };
  const throwingStop: NonNullable<ProviderRuntimeContext['createQuery']> = (options) =>
    Object.assign(first.createQuery(options), {
      stopTask: () => { throw new Error('stop failed'); },
    });

  try {
    const firstRun = queryClaudeSDK('start an agent', { sessionId: SESSION_ID, cwd }, writer as never, { ...context, createQuery: throwingStop });
    await settle();
    first.script.emit(init());
    first.script.emit(toolUse('toolu_agent', 'Agent', { prompt: 'sleep 90', subagent_type: 'general-purpose', run_in_background: true }));
    first.script.emit(taskStarted('a1', 'toolu_agent', 'local_agent'));
    first.script.emit(ack('toolu_agent', 'Async agent launched successfully.', { status: 'async_launched', agentId: 'a1' }));
    first.script.emit(result());
    await waitFor(() => sent.some((message) => message.kind === 'complete'));
    assert.equal(first.script.released(), false, 'the first process is held for its agent');

    const secondRun = queryClaudeSDK('Continue', { sessionId: SESSION_ID, cwd, resumeAnchorId: 'u-anchor' }, writer as never, { ...context, createQuery: second.createQuery });
    await settle();
    assert.equal(first.script.released(), true, 'the held process is let go anyway');

    first.script.end();
    await firstRun;
    second.script.emit(init());
    second.script.emit(result());
    second.script.end();
    await secondRun;
    assert.equal(second.script.released(), true, 'the new turn ran to completion');
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('a turn whose tool emits no task events still holds on the static rule', async () => {
  await withRun(async ({ script }) => {
    script.emit(init());
    script.emit(toolUse('toolu_monitor', 'Monitor', { command: 'tail -f x', description: 'watch', timeout_ms: 1000 }));
    script.emit(ack('toolu_monitor', 'Monitor started', {}));
    script.emit(result());
    await settle();

    assert.equal(script.released(), false, 'Monitor reports no task, so the launch rule decides');
  });
});

/**
 * Two runs on one session, as the chat gateway makes them: one per message,
 * each with its own writer. Only the first gets a scripted CLI of its own;
 * a second that is handed to the held process never spawns one.
 */
async function withTwoRuns(
  runTest: (harness: {
    cwd: string;
    first: ReturnType<typeof createScriptedQuery>;
    second: ReturnType<typeof createScriptedQuery>;
    firstSent: NormalizedMessage[];
    secondSent: NormalizedMessage[];
    startFirst: (options?: Record<string, unknown>) => Promise<unknown>;
    startSecond: (options?: Record<string, unknown>) => Promise<unknown>;
  }) => Promise<void>,
): Promise<void> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-hold-'));
  const first = createScriptedQuery();
  const second = createScriptedQuery();
  const firstSent: NormalizedMessage[] = [];
  const secondSent: NormalizedMessage[] = [];
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: Omit<ProviderRuntimeContext, 'createQuery'> = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
  };
  const writerFor = (sent: NormalizedMessage[]) => ({ send: (message: NormalizedMessage) => { sent.push(message); }, userId: null });

  try {
    await runTest({
      cwd,
      first,
      second,
      firstSent,
      secondSent,
      startFirst: (options = {}) => queryClaudeSDK('start an agent', { sessionId: SESSION_ID, cwd, ...options }, writerFor(firstSent) as never, { ...context, createQuery: first.createQuery }),
      startSecond: (options = {}) => queryClaudeSDK('How is it going?', { sessionId: SESSION_ID, cwd, ...options }, writerFor(secondSent) as never, { ...context, createQuery: second.createQuery }),
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

/** Runs the first turn through to a `result` that leaves an agent going in the background. */
async function holdForAgent(first: ReturnType<typeof createScriptedQuery>, firstSent: NormalizedMessage[]): Promise<void> {
  await settle();
  first.script.emit(init());
  first.script.emit(toolUse('toolu_agent', 'Agent', { prompt: 'sleep 90', subagent_type: 'general-purpose', run_in_background: true }));
  first.script.emit(taskStarted('a1', 'toolu_agent', 'local_agent'));
  first.script.emit(ack('toolu_agent', 'Async agent launched successfully.', { status: 'async_launched', agentId: 'a1' }));
  first.script.emit(result());
  await waitFor(() => firstSent.some((message) => message.kind === 'complete'));
  assert.equal(first.script.released(), false, 'the first process is held for its agent');
}

const promptText = (prompt: unknown) => JSON.stringify((prompt as { message?: { content?: unknown } }).message?.content);

test('the next message goes to the held process, whose background work keeps running', async () => {
  await withTwoRuns(async ({ first, second, firstSent, secondSent, startFirst, startSecond }) => {
    const firstRun = startFirst();
    await holdForAgent(first, firstSent);

    const secondRun = startSecond();
    await waitFor(() => first.script.prompts.length === 2);
    assert.match(promptText(first.script.prompts[1]), /How is it going\?/, 'the message reaches the running CLI');
    assert.deepEqual(first.script.stopped, [], 'its agent is not stopped');
    assert.equal(first.script.released(), false, 'nor is the process let go');
    assert.equal(second.script.prompts.length, 0, 'no second process is started');

    // The turn streams to the second message's writer, and ends it.
    first.script.emit({ type: 'assistant', session_id: NATIVE_ID, parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'Still running.' }] } });
    first.script.emit(result());
    await secondRun;
    assert.ok(secondSent.some((message) => message.kind === 'complete'), 'the second turn completes on its own writer');
    assert.equal(firstSent.filter((message) => message.kind === 'complete').length, 1, 'the first writer hears nothing more');
    assert.equal(first.script.released(), false, 'the agent still holds the process after the second turn');

    // The agent reports back in a turn of its own, and the process is let go.
    first.script.emit(taskNotification('a1', 'toolu_agent', 'completed'));
    first.script.emit(result());
    await waitFor(() => first.script.released());
    first.script.end();
    await firstRun;
    assert.deepEqual(listClaudeSDKBackgroundWork(), []);
  });
});

// Steering and the handoff both write into the held process's stdin. A steer
// needs a running turn; a process only held for background work has none, so
// the steer is refused and the client sends the message as a turn, which the
// held process then takes.
const STEER_ID = '0b5c3f8e-6d1a-4c2b-9e7f-1a2b3c4d5e6f';

test('a steer into a process held only for background work is refused, and the send then goes to it', async () => {
  await withTwoRuns(async ({ first, second, firstSent, startFirst, startSecond }) => {
    const firstRun = startFirst();
    await holdForAgent(first, firstSent);

    assert.equal(await steerClaudeSDKSession(SESSION_ID, 'and also this', { messageId: STEER_ID }), false);
    assert.equal(first.script.prompts.length, 1, 'nothing is written to the held process');

    const secondRun = startSecond();
    await waitFor(() => first.script.prompts.length === 2);
    assert.equal(second.script.prompts.length, 0, 'the held process takes the send');
    assert.deepEqual(first.script.stopped, [], 'its agent keeps running');

    first.script.emit(result());
    await secondRun;
    first.script.emit(taskNotification('a1', 'toolu_agent', 'stopped'));
    await waitFor(() => first.script.released());
    first.script.end();
    await firstRun;
  });
});

test('a message steered into a turn the held process took joins it, and the turn waits for it', async () => {
  await withTwoRuns(async ({ first, firstSent, secondSent, startFirst, startSecond }) => {
    const firstRun = startFirst();
    await holdForAgent(first, firstSent);

    let secondDone = false;
    const secondRun = startSecond().then(() => { secondDone = true; });
    await waitFor(() => first.script.prompts.length === 2);

    // The handed-over turn is running, so a steer goes into the same stdin.
    assert.equal(await steerClaudeSDKSession(SESSION_ID, 'and also this', { messageId: STEER_ID }), true);
    await waitFor(() => first.script.prompts.length === 3);
    const steered = first.script.prompts[2] as Record<string, unknown>;
    assert.equal(steered.priority, 'next');
    assert.equal(steered.uuid, STEER_ID);

    // The turn ends before reading it: the run (and the handoff's caller)
    // waits for the follow-up turn the CLI runs it in.
    first.script.emit(result());
    await settle();
    assert.equal(secondDone, false, 'the handed-over turn is not over yet');
    assert.equal(secondSent.some((message) => message.kind === 'complete'), false);

    first.script.emit(init());
    first.script.emit({
      type: 'user', session_id: NATIVE_ID, parent_tool_use_id: null, isReplay: true, uuid: STEER_ID,
      message: { role: 'user', content: 'and also this' },
    });
    first.script.emit(result());
    await secondRun;
    assert.ok(secondSent.some((message) => message.kind === 'text' && message.role === 'user'), 'the steered message is shown on the turn\'s writer');
    assert.equal(secondSent.filter((message) => message.kind === 'complete').length, 1);
    assert.equal(first.script.released(), false, 'the agent still holds the process');

    first.script.emit(taskNotification('a1', 'toolu_agent', 'stopped'));
    await waitFor(() => first.script.released());
    first.script.end();
    await firstRun;
  });
});

test('an unattended turn the held process takes declines MCP forms at once', async () => {
  await withTwoRuns(async ({ first, firstSent, secondSent, startFirst, startSecond }) => {
    const firstRun = startFirst();
    await holdForAgent(first, firstSent);
    type OnElicitation = (request: Record<string, unknown>, options: { signal: AbortSignal }) => Promise<unknown>;
    const onElicitation = first.script.options()?.onElicitation as OnElicitation | undefined;
    assert.equal(typeof onElicitation, 'function', 'the process was started attended');

    const secondRun = startSecond({ unattended: true });
    await waitFor(() => first.script.prompts.length === 2);
    const answer = await onElicitation!({ serverName: 'srv', message: 'Pick one', mode: 'form' }, { signal: new AbortController().signal });
    assert.deepEqual(answer, { action: 'decline' });
    assert.equal(secondSent.some((message) => message.kind === 'permission_request'), false, 'nobody is asked');

    first.script.emit(result());
    await secondRun;
    first.script.emit(taskNotification('a1', 'toolu_agent', 'stopped'));
    await waitFor(() => first.script.released());
    first.script.end();
    await firstRun;
  });
});

test('a model or permission change is switched on the held process', async () => {
  await withTwoRuns(async ({ first, firstSent, startFirst, startSecond }) => {
    const firstRun = startFirst();
    await holdForAgent(first, firstSent);

    const secondRun = startSecond({ model: 'best', permissionMode: 'acceptEdits' });
    await waitFor(() => first.script.prompts.length === 2);
    assert.deepEqual(first.script.switches, ['model:best', 'mode:acceptEdits']);

    first.script.emit(result());
    await secondRun;
    first.script.emit(taskNotification('a1', 'toolu_agent', 'stopped'));
    await waitFor(() => first.script.released());
    first.script.end();
    await firstRun;
  });
});

// Clearing a session's context lets go of its held process (sessionsService
// .clearSessionContext). The clear is refused while the tracker lists work, so
// the process it meets is one held on the static rule, which lists none.
test('a process released for a context clear does not take the next message', async () => {
  await withTwoRuns(async ({ first, second, firstSent, secondSent, startFirst, startSecond }) => {
    const firstRun = startFirst();
    await settle();
    first.script.emit(init());
    first.script.emit(toolUse('toolu_monitor', 'Monitor', { command: 'tail -f x', description: 'watch', timeout_ms: 1000 }));
    first.script.emit(ack('toolu_monitor', 'Monitor started', {}));
    first.script.emit(result());
    await waitFor(() => firstSent.some((message) => message.kind === 'complete'));
    assert.equal(first.script.released(), false, 'the process is held for its Monitor');
    assert.deepEqual(listClaudeSDKBackgroundWork(), [], 'with no work the clear\'s busy check could see');

    claudeRuntime.releaseHeldProcess(SESSION_ID);
    // The clear lets the held process go.
    await waitFor(() => first.script.released());

    const secondRun = startSecond();
    await settle();
    assert.equal(first.script.prompts.length, 1, 'the old context is sent nothing more');
    second.script.emit(init());
    second.script.emit(result());
    second.script.end();
    await secondRun;
    assert.equal(second.script.prompts.length, 1, 'a new process takes the message');
    assert.ok(secondSent.some((message) => message.kind === 'complete'));

    first.script.end();
    await firstRun;
  });
});

test('a held process that has been let go does not take the next message', async () => {
  await withTwoRuns(async ({ first, second, firstSent, secondSent, startFirst, startSecond }) => {
    const firstRun = startFirst();
    await holdForAgent(first, firstSent);
    // Its agent was stopped, so the process is on its way out.
    first.script.emit(taskNotification('a1', 'toolu_agent', 'stopped'));
    await waitFor(() => first.script.released());

    const secondRun = startSecond();
    await settle();
    assert.equal(first.script.prompts.length, 1, 'nothing more is sent to the closing process');
    second.script.emit(init());
    second.script.emit(result());
    second.script.end();
    await secondRun;
    assert.equal(second.script.prompts.length, 1, 'a new process takes the message');
    assert.ok(secondSent.some((message) => message.kind === 'complete'));

    first.script.end();
    await firstRun;
  });
});

// The preview the composer and the queued-message dispatcher ask before a
// send. It runs the same check continueTurn does, so what it predicts is what
// the send then does.
const preview = (options: Record<string, unknown>, context?: Partial<ProviderRuntimeContext>) =>
  wouldClaudeSDKSendStopBackgroundWork(SESSION_ID, options, context as ProviderRuntimeContext | undefined);

test('the send preview says which turns the held process can take', async () => {
  await withTwoRuns(async ({ cwd, first, firstSent, startFirst }) => {
    // Nothing is outstanding before the first turn has even started work.
    assert.deepEqual(await preview({ sessionId: SESSION_ID, cwd }), { stops: false });

    const firstRun = startFirst({ effort: 'high' });
    await holdForAgent(first, firstSent);

    assert.deepEqual(await preview({ sessionId: SESSION_ID, cwd, effort: 'high' }), { stops: false }, 'same effort: the held process takes it');
    assert.deepEqual(await preview({ sessionId: SESSION_ID, cwd, effort: 'high', model: 'best', permissionMode: 'acceptEdits' }), { stops: false }, 'model and mode are switched live');
    assert.deepEqual(await preview({ sessionId: SESSION_ID, cwd, effort: 'low' }), { stops: true, reason: 'effort' });
    assert.deepEqual(await preview({ sessionId: SESSION_ID, cwd, effort: 'high', resumeAnchorId: 'u-anchor' }), { stops: true, reason: 'edit' });
    assert.deepEqual(await preview({ sessionId: SESSION_ID, cwd, effort: 'high', resumeFromScratch: true }), { stops: true, reason: 'edit' });
    assert.deepEqual(await preview({ sessionId: SESSION_ID, cwd: path.join(cwd, 'elsewhere'), effort: 'high' }), { stops: true, reason: 'cwd' });
    assert.deepEqual(first.script.prompts.length, 1, 'previewing sends nothing');
    assert.deepEqual(first.script.switches, [], 'nor switches anything');

    first.script.emit(taskNotification('a1', 'toolu_agent', 'stopped'));
    await waitFor(() => first.script.released());
    assert.deepEqual(await preview({ sessionId: SESSION_ID, cwd, effort: 'low' }), { stops: false }, 'no work left, nothing to stop');
    first.script.end();
    await firstRun;
  });
});

test('the send preview resolves the turn\'s model with the lookup it is given', async () => {
  await withTwoRuns(async ({ cwd, first, firstSent, startFirst }) => {
    // The default model has no xhigh, so the process was started without an effort.
    const firstRun = startFirst({ effort: 'xhigh' });
    await holdForAgent(first, firstSent);

    assert.deepEqual(await preview({ sessionId: SESSION_ID, cwd, effort: 'xhigh' }), { stops: false });
    // A send that records `best` first resolves to it, and `best` has xhigh.
    assert.deepEqual(
      await preview({ sessionId: SESSION_ID, cwd, effort: 'xhigh', model: 'best' }, { resolveResumeModel: async () => 'best' }),
      { stops: true, reason: 'effort' },
    );

    first.script.emit(taskNotification('a1', 'toolu_agent', 'stopped'));
    await waitFor(() => first.script.released());
    first.script.end();
    await firstRun;
  });
});

test('the send preview reports a held process that cannot take a turn mid-turn', async () => {
  await withTwoRuns(async ({ cwd, first, firstSent, startFirst }) => {
    const firstRun = startFirst();
    await settle();
    first.script.emit(init());
    first.script.emit(toolUse('toolu_agent', 'Agent', { prompt: 'sleep 90', subagent_type: 'general-purpose', run_in_background: true }));
    first.script.emit(taskStarted('a1', 'toolu_agent', 'local_agent'));
    await waitFor(() => listClaudeSDKBackgroundWork().length === 1);

    // The turn that started the work has not ended, so nothing can take another.
    assert.deepEqual(await preview({ sessionId: SESSION_ID, cwd }), { stops: true, reason: 'unavailable' });

    first.script.emit(result());
    await waitFor(() => firstSent.some((message) => message.kind === 'complete'));
    assert.deepEqual(await preview({ sessionId: SESSION_ID, cwd }), { stops: false });

    first.script.emit(taskNotification('a1', 'toolu_agent', 'stopped'));
    await waitFor(() => first.script.released());
    first.script.end();
    await firstRun;
  });
});

test('another effort is switched on the held process, so the turn goes at once and the work carries on', async () => {
  await withTwoRuns(async ({ cwd, first, firstSent, startFirst, startSecond }) => {
    first.script.changesEffortLive = true;
    const firstRun = startFirst({ effort: 'high', model: 'best' });
    await holdForAgent(first, firstSent);

    const take = async (turn: number, options: Record<string, unknown>, switches: string[]) => {
      assert.deepEqual(await preview({ sessionId: SESSION_ID, cwd, model: 'best', ...options }), { stops: false });
      const run = startSecond({ model: 'best', ...options });
      await waitFor(() => first.script.prompts.length === turn);
      assert.deepEqual(first.script.switches.splice(0), switches);
      first.script.emit(result());
      await run;
    };
    await take(2, { effort: 'low' }, ['settings:{"effortLevel":"low"}']);
    await take(3, { effort: 'low' }, []);
    await take(4, { effort: 'ultracode' }, ['settings:{"effortLevel":"xhigh","ultracode":true,"enableWorkflows":true}']);
    // Ultracode runs at xhigh, so leaving it for xhigh has to be said.
    await take(5, { effort: 'xhigh' }, ['settings:{"effortLevel":"xhigh","ultracode":false,"enableWorkflows":null}']);
    // Another model has a default of its own, so the choice is said again after it.
    await take(6, { effort: 'high', model: 'default' }, ['model:default', 'settings:{"effortLevel":"high"}']);
    await take(7, { effort: 'default', model: 'default' }, ['settings:{"effortLevel":null}']);
    assert.deepEqual(first.script.stopped, [], 'the agent is left alone');

    first.script.emit(taskNotification('a1', 'toolu_agent', 'stopped'));
    await waitFor(() => first.script.released());
    first.script.end();
    await firstRun;
  });
});

test('without a live effort switch, a turn at another effort gets a new process, stopping the work, as the preview said', async () => {
  await withTwoRuns(async ({ cwd, first, second, firstSent, secondSent, startFirst, startSecond }) => {
    const firstRun = startFirst({ effort: 'high' });
    await holdForAgent(first, firstSent);
    assert.deepEqual(await preview({ sessionId: SESSION_ID, cwd, effort: 'low' }), { stops: true, reason: 'effort' });

    const secondRun = startSecond({ effort: 'low' });
    await waitFor(() => first.script.released());
    assert.deepEqual(first.script.stopped, ['a1'], 'the held process\'s agent is stopped');
    assert.equal(first.script.prompts.length, 1, 'the held process is not given the turn');

    first.script.emit(taskNotification('a1', 'toolu_agent', 'stopped'));
    first.script.end();
    await firstRun;
    second.script.emit(init());
    second.script.emit(result());
    second.script.end();
    await secondRun;
    assert.equal(second.script.prompts.length, 1, 'a new process takes the message');
    assert.ok(secondSent.some((message) => message.kind === 'complete'));
  });
});

test('the end of a held process is announced, and the end of one never held is not', async () => {
  const ended: string[] = [];
  const unsubscribe = onClaudeSDKBackgroundWorkEnded((sessionId) => { ended.push(sessionId); });
  try {
    // Nothing backgrounded: the run's own `complete` already said it is over.
    await withRun(async ({ script }) => {
      script.emit(init());
      script.emit(result());
      await waitFor(() => script.released());
    });
    assert.deepEqual(ended, []);

    // Held for an agent: nothing else reports when the process finally goes.
    await withRun(async ({ script, sent }) => {
      script.emit(init());
      script.emit(toolUse('toolu_agent', 'Agent', { prompt: 'sleep 90', subagent_type: 'general-purpose', run_in_background: true }));
      script.emit(taskStarted('a1', 'toolu_agent', 'local_agent'));
      script.emit(ack('toolu_agent', 'Async agent launched successfully.', { status: 'async_launched', agentId: 'a1' }));
      script.emit(result());
      await waitFor(() => sent.some((message) => message.kind === 'complete'));
      script.emit(taskNotification('a1', 'toolu_agent', 'completed'));
      script.emit(result());
      await waitFor(() => script.released());
      assert.deepEqual(ended, [], 'not before the process has ended');
    });
    assert.deepEqual(ended, [SESSION_ID]);
  } finally {
    unsubscribe();
  }
});

// A task that completes while the process is held makes the CLI start a turn
// of its own to relay the result (task_notification → init → assistant …
// → result). A message sent meanwhile is queued behind that turn, so the
// relay's `result` is not its answer: the sent turn stays running, and the
// process stays open, until its own `result`.
test('a message sent while the CLI relays a finished task settles on its own result', async () => {
  await withTwoRuns(async ({ first, second, firstSent, secondSent, startFirst, startSecond }) => {
    const firstRun = startFirst();
    await holdForAgent(first, firstSent);

    // The agent finishes and the CLI starts relaying its result.
    first.script.emit(taskNotification('a1', 'toolu_agent', 'completed'));
    first.script.emit(init());
    first.script.emit({ type: 'assistant', session_id: NATIVE_ID, parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'The agent finished: …' }] } });
    await settle();

    let secondDone = false;
    const secondRun = startSecond().then(() => { secondDone = true; });
    await waitFor(() => first.script.prompts.length === 2);
    assert.equal(second.script.prompts.length, 0, 'the held process takes the message');

    // The relay turn ends; the message has not been answered yet.
    first.script.emit(result());
    await settle();
    assert.equal(secondSent.some((message) => message.kind === 'complete'), false, 'the sent turn is still running');
    assert.equal(secondDone, false, 'and its caller still waits');
    assert.equal(first.script.released(), false, 'stdin stays open for the queued message');

    // The CLI answers the message in the next turn, which ends it.
    first.script.emit(init());
    first.script.emit({ type: 'assistant', session_id: NATIVE_ID, parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'Here is my answer.' }] } });
    first.script.emit(result());
    await secondRun;
    assert.equal(secondSent.filter((message) => message.kind === 'complete').length, 1, 'the sent turn completes once, at its own result');
    await waitFor(() => first.script.released());
    first.script.end();
    await firstRun;
  });
});

// The CLI reads a waiting message at the relay turn's next tool call when there
// is one, and then ends both with a single `result`.
test('a message the CLI reads inside the relay turn settles with that turn\'s result', async () => {
  await withTwoRuns(async ({ first, firstSent, secondSent, startFirst, startSecond }) => {
    const firstRun = startFirst();
    await holdForAgent(first, firstSent);
    first.script.emit(taskNotification('a1', 'toolu_agent', 'completed'));
    first.script.emit(init());
    await settle();

    const secondRun = startSecond();
    await waitFor(() => first.script.prompts.length === 2);
    const handedOver = first.script.prompts[1] as { uuid: string; message: unknown };
    first.script.emit({ type: 'user', session_id: NATIVE_ID, parent_tool_use_id: null, isReplay: true, uuid: handedOver.uuid, message: handedOver.message });
    first.script.emit(result());

    await secondRun;
    assert.equal(secondSent.filter((message) => message.kind === 'complete').length, 1);
    await waitFor(() => first.script.released());
    first.script.end();
    await firstRun;
  });
});

// Monitor, ScheduleWakeup and CronCreate report no task, so the process is held
// on the static rule with an empty tracker. That hold is still background work:
// a send the held process cannot take would drop the pending wake-up, so the
// preview says so (and the composer queues the message), and the hold is listed.
test('a hold with no tracked task (ScheduleWakeup) still counts as background work', async () => {
  await withTwoRuns(async ({ cwd, first, firstSent, startFirst }) => {
    const firstRun = startFirst({ effort: 'high' });
    await settle();
    first.script.emit(init());
    first.script.emit(toolUse('toolu_wake', 'ScheduleWakeup', { delaySeconds: 600, prompt: 'check the build' }));
    first.script.emit(ack('toolu_wake', 'Wake-up scheduled', {}));
    first.script.emit(result());
    await waitFor(() => firstSent.some((message) => message.kind === 'complete'));
    assert.equal(first.script.released(), false, 'held for the wake-up');
    assert.deepEqual(listClaudeSDKBackgroundWork(), [], 'no task is tracked');

    assert.deepEqual(await preview({ sessionId: SESSION_ID, cwd, effort: 'low' }), { stops: true, reason: 'effort' });
    assert.deepEqual(await preview({ sessionId: SESSION_ID, cwd, effort: 'high' }), { stops: false });
    const held = claudeRuntime.listHeldProcesses();
    assert.deepEqual(held.map((entry) => entry.sessionId), [SESSION_ID], 'the hold is listed');
    assert.equal(typeof held[0].heldSince, 'number');

    claudeRuntime.releaseHeldProcess(SESSION_ID);
    await waitFor(() => first.script.released());
    assert.deepEqual(claudeRuntime.listHeldProcesses(), [], 'a released process is no longer listed');
    assert.deepEqual(await preview({ sessionId: SESSION_ID, cwd, effort: 'low' }), { stops: false });
    first.script.end();
    await firstRun;
  });
});

// With setTimeout mocked, `settle`/`waitFor` would never wake; these poll on
// real setImmediate rounds instead, bounded by real elapsed time rather than a
// round count, which a loaded machine could exhaust before the run catches up.
async function waitForImmediate(condition: () => boolean, budgetMs = 10_000): Promise<void> {
  const deadline = performance.now() + budgetMs;
  while (!condition() && performance.now() < deadline) {
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
  assert.ok(condition(), 'condition never became true');
}

test('CLAUDE_BG_WAIT_CEILING_MS is read as milliseconds, 0 turns it off, junk falls back to 6 hours', () => {
  const sixHours = 6 * 60 * 60 * 1000;
  assert.equal(readBgWaitCeilingMs(undefined), sixHours);
  assert.equal(readBgWaitCeilingMs(''), sixHours);
  assert.equal(readBgWaitCeilingMs('soon'), sixHours);
  assert.equal(readBgWaitCeilingMs('-5'), sixHours);
  assert.equal(readBgWaitCeilingMs('0'), 0);
  assert.equal(readBgWaitCeilingMs('7200000'), 7200000);
  assert.equal(readBgWaitCeilingMs(String(10 ** 12)), 2 ** 31 - 1, 'clamped to what setTimeout can hold');
});

test('a subagent still running keeps its session held past the idle ceiling', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await withRun(async ({ script, sent }) => {
    script.emit(init());
    script.emit(toolUse('toolu_agent', 'Agent', { prompt: 'wait on the rented box', run_in_background: true }));
    script.emit(taskStarted('a1', 'toolu_agent', 'local_agent'));
    script.emit(result());
    await waitForImmediate(() => sent.some((message) => message.kind === 'complete') && listClaudeSDKBackgroundWork().length === 1);

    // Hours of silence: the agent is waiting on a long job, not abandoned.
    for (let period = 0; period < 3; period += 1) {
      t.mock.timers.tick(BG_WAIT_CEILING_MS);
      await waitForImmediate(() => true);
    }
    assert.equal(script.released(), false, 'still held while the agent runs');
    assert.equal(sent.some((message) => message.kind === 'error'), false, 'no give-up notice');

    script.emit(taskNotification('a1', 'toolu_agent', 'completed'));
    script.emit(result());
    await waitForImmediate(() => script.released());
  });
});

test('a hold with nothing tracked ends at the idle ceiling and says so in the chat', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await withRun(async ({ script, sent }) => {
    script.emit(init());
    script.emit(toolUse('toolu_wake', 'ScheduleWakeup', { delaySeconds: 600, prompt: 'check the build' }));
    script.emit(ack('toolu_wake', 'Wake-up scheduled', {}));
    script.emit(result());
    await waitForImmediate(() => sent.some((message) => message.kind === 'complete'));
    assert.equal(script.released(), false, 'held for the wake-up');

    t.mock.timers.tick(BG_WAIT_CEILING_MS);
    await waitForImmediate(() => script.released());
    const notice = sent.find((message) => message.kind === 'error');
    assert.match(String(notice?.content), /CLAUDE_BG_WAIT_CEILING_MS/);
  });
});

// The ceiling usually fires hours after anyone last looked, so its notice is
// stored in the session's history as well as sent live, and the live row is
// the stored one: a client that has it live recognises the history's copy.
test('the idle ceiling\'s notice is stored in the session\'s history at the time it fired, under its live row\'s id', { concurrency: false }, async (t) => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const databaseDirectory = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-hold-db-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(databaseDirectory, 'auth.db');
  await initializeDatabase();
  try {
    sessionsDb.createAppSession(SESSION_ID, 'claude', databaseDirectory);
    const heldAt = Date.UTC(2026, 11, 15, 3, 0);
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: heldAt });

    await withRun(async ({ script, sent }) => {
      script.emit(init());
      script.emit(toolUse('toolu_wake', 'ScheduleWakeup', { delaySeconds: 600, prompt: 'check the build' }));
      script.emit(ack('toolu_wake', 'Wake-up scheduled', {}));
      script.emit(result());
      await waitForImmediate(() => sent.some((message) => message.kind === 'complete'));

      t.mock.timers.tick(BG_WAIT_CEILING_MS);
      await waitForImmediate(() => script.released());

      // Written on release, dated when the ceiling fired.
      const stored = sessionNoticesDb.listForSession(SESSION_ID);
      assert.equal(stored.length, 1);
      assert.equal(stored[0].kind, 'background_wait_released');
      assert.deepEqual(JSON.parse(stored[0].detail), { silentForMs: BG_WAIT_CEILING_MS });
      assert.equal(stored[0].created_at, new Date(heldAt + BG_WAIT_CEILING_MS).toISOString());

      // Sent live once, as the stored row, and not also as the old error row.
      const live = sent.filter((message) => message.backgroundWaitNotice);
      assert.equal(live.length, 1);
      assert.equal(live[0].id, `session_notice_${stored[0].id}`);
      assert.deepEqual(live[0].backgroundWaitNotice, { silentForMs: BG_WAIT_CEILING_MS });
      assert.equal(sent.some((message) => message.kind === 'error'), false, 'no second, live-only copy');

      // Served in history after a reload: one row, the live row's id and text.
      const history = await sessionsService.fetchHistory(SESSION_ID);
      const served = history.messages.filter((message) => message.backgroundWaitNotice);
      assert.equal(served.length, 1);
      assert.equal(served[0].id, live[0].id);
      assert.equal(served[0].timestamp, stored[0].created_at);
      assert.equal(served[0].content, live[0].content);
      assert.match(served[0].content ?? '', /stopped waiting for its background work after 6 hours with no activity/);
      assert.match(served[0].content ?? '', /CLAUDE_BG_WAIT_CEILING_MS/);
    }, { postBackgroundWaitNotice });
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(databaseDirectory, { recursive: true, force: true });
  }
});

test('a ceiling notice that cannot be stored is still sent live', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const attempts: Array<{ sessionId: string; silentForMs: number }> = [];
  await withRun(async ({ script, sent }) => {
    script.emit(init());
    script.emit(toolUse('toolu_wake', 'ScheduleWakeup', { delaySeconds: 600, prompt: 'check the build' }));
    script.emit(ack('toolu_wake', 'Wake-up scheduled', {}));
    script.emit(result());
    await waitForImmediate(() => sent.some((message) => message.kind === 'complete'));

    t.mock.timers.tick(BG_WAIT_CEILING_MS);
    await waitForImmediate(() => script.released());
    assert.deepEqual(attempts, [{ sessionId: SESSION_ID, silentForMs: BG_WAIT_CEILING_MS }]);
    const notices = sent.filter((message) => message.kind === 'error');
    assert.equal(notices.length, 1);
    assert.match(String(notices[0].content), /after 6 hours with no activity/);
  }, {
    postBackgroundWaitNotice: ({ sessionId, silentForMs }) => {
      attempts.push({ sessionId, silentForMs });
      return null;
    },
  });
});
