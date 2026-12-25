import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import {
  abortClaudeSDKSession,
  claudeRuntime,
  listClaudeSDKBackgroundWork,
  queryClaudeSDK,
  steerClaudeSDKSession,
} from '@/modules/providers/list/claude/claude-runtime.provider.js';
import type { AnyRecord, NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

/**
 * Turns Claude starts itself: a watcher or finished command wakes the held
 * process, which then works for as long as any turn. Each is a run of its own,
 * so it can be stopped and written into, and stopping it (or any turn) spares
 * the other background work. Driven with a scripted SDK stream whose messages
 * and their order are what Claude Code 2.1.354 sends.
 */

const NATIVE_ID = 'native-agent-turn';

type Scripted = {
  emit: (...messages: AnyRecord[]) => void;
  end: () => void;
  released: () => boolean;
  /** What the runtime wrote to the CLI's stdin, in order. */
  stdin: AnyRecord[];
  /** `interrupt` and `cancel <id>`, in order. */
  calls: string[];
  /** What the CLI sends when it is interrupted. */
  onInterrupt: AnyRecord[];
};

function createScriptedQuery(): { createQuery: NonNullable<ProviderRuntimeContext['createQuery']>; script: Scripted } {
  const queue: Array<AnyRecord | null> = [];
  let wake: (() => void) | null = null;
  let released = false;
  const script: Scripted = {
    emit: (...messages) => { queue.push(...messages); wake?.(); },
    end: () => { queue.push(null); wake?.(); },
    released: () => released,
    stdin: [],
    calls: [],
    onInterrupt: [],
  };
  const createQuery: NonNullable<ProviderRuntimeContext['createQuery']> = ({ prompt }) => {
    void (async () => {
      for await (const message of prompt) {
        script.stdin.push(message as AnyRecord);
      }
      released = true;
    })();
    const iterator = (async function* () {
      for (;;) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => { wake = resolve; });
          continue;
        }
        const next = queue.shift();
        if (!next) {
          return;
        }
        yield next;
      }
    })();
    return Object.assign(iterator, {
      interrupt: async () => { script.calls.push('interrupt'); script.emit(...script.onInterrupt); },
      stopTask: async () => {},
      cancelAsyncMessage: async (messageId: string) => { script.calls.push(`cancel ${messageId}`); return true; },
    });
  };
  return { createQuery, script };
}

type TurnContext = {
  sessionId: string;
  script: Scripted;
  /** What the user's turn sent to the chat. */
  sent: NormalizedMessage[];
  /** What each turn Claude started itself sent, one list per turn. */
  agentTurns: NormalizedMessage[][];
};

/** Runs a turn that ends with two watchers still running, then the test. */
async function withHeldSession(runTest: (context: TurnContext) => Promise<void>): Promise<void> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-agent-turn-'));
  const sessionId = `agent-turn-${randomUUID()}`;
  const { createQuery, script } = createScriptedQuery();
  const sent: NormalizedMessage[] = [];
  const agentTurns: NormalizedMessage[][] = [];
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, id) => sessions.normalizeMessage(raw, id),
    isProviderInstalled: async () => true,
    createQuery,
    openAgentTurn: () => {
      const turn: NormalizedMessage[] = [];
      agentTurns.push(turn);
      return { send: (message: NormalizedMessage) => { turn.push(message); }, userId: null } as never;
    },
  };
  try {
    const writer = { send: (message: NormalizedMessage) => { sent.push(message); }, userId: null };
    const done = queryClaudeSDK('watch both', { sessionId, cwd }, writer as never, context);
    script.emit(init(), taskStarted('w1'), taskStarted('w2'), result());
    await waitFor(() => completes(sent) === 1);
    await runTest({ sessionId, script, sent, agentTurns });
    script.end();
    await done;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 25); });
async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) {
    await settle();
  }
  assert.ok(condition(), 'condition never became true');
}

const completes = (messages: NormalizedMessage[]) => messages.filter((message) => message.kind === 'complete').length;
const tasksOf = (sessionId: string) => listClaudeSDKBackgroundWork()
  .find((entry) => entry.sessionId === sessionId)?.tasks.map((task) => task.taskId) ?? [];

const init = () => ({ type: 'system', subtype: 'init', session_id: NATIVE_ID });
const result = (subtype = 'success') => ({ type: 'result', subtype, session_id: NATIVE_ID, result: 'ok', duration_ms: 1, num_turns: 1 });
const taskStarted = (taskId: string) => ({
  type: 'system', subtype: 'task_started', session_id: NATIVE_ID, task_id: taskId, tool_use_id: `toolu_${taskId}`, description: taskId, task_type: 'local_bash',
});
const taskEnded = (taskId: string, status: string) => ({
  type: 'system', subtype: 'task_notification', session_id: NATIVE_ID, task_id: taskId, tool_use_id: `toolu_${taskId}`, status, summary: taskId, output_file: '',
});
const echo = (uuid: string, content: string) => ({
  type: 'user', session_id: NATIVE_ID, parent_tool_use_id: null, isReplay: true, uuid, message: { role: 'user', content },
});

test('a turn Claude starts itself is a run: announced as interruptible, and ended quietly', async () => {
  await withHeldSession(async ({ sessionId, script, sent, agentTurns }) => {
    script.emit(taskEnded('w1', 'completed'), init());
    await waitFor(() => agentTurns.length === 1);
    const [status] = agentTurns[0];
    assert.equal(status.kind, 'status');
    assert.equal(status.canInterrupt, true);

    script.emit(result());
    await waitFor(() => completes(agentTurns[0]) === 1);
    assert.equal(agentTurns[0].at(-1)?.startedByAgent, true, 'the page does not ding for it');
    assert.equal(completes(sent), 1, 'the user\'s turn is not completed again');
    assert.deepEqual(tasksOf(sessionId), ['w2'], 'the other watcher is still held for');
    assert.equal(script.released(), false);
  });
});

test('a message sent during such a turn joins it and settles with its one result', async () => {
  await withHeldSession(async ({ sessionId, script, agentTurns }) => {
    script.emit(taskEnded('w1', 'completed'), init());
    await waitFor(() => agentTurns.length === 1);

    const messageId = randomUUID();
    assert.equal(await steerClaudeSDKSession(sessionId, 'switch lobbies', { messageId }), true);
    await waitFor(() => script.stdin.length === 2);
    assert.equal(script.stdin[1].priority, 'next');

    script.emit(echo(messageId, 'switch lobbies'), result());
    await waitFor(() => completes(agentTurns[0]) === 1);
    assert.ok(agentTurns[0].some((message) => message.kind === 'text' && message.role === 'user' && message.id === messageId));
    assert.equal(agentTurns[0].at(-1)?.startedByAgent, undefined, 'the user waited for this one');
  });
});

test('Claude replacing its last watcher during such a turn keeps the process open for the new one', async () => {
  await withHeldSession(async ({ sessionId, script, agentTurns }) => {
    script.emit(taskEnded('w1', 'completed'), init());
    await waitFor(() => agentTurns.length === 1);
    script.emit(taskEnded('w2', 'stopped'));
    await settle();
    assert.equal(script.released(), false, 'its turn is not over');

    script.emit(taskStarted('w3'), result());
    await waitFor(() => completes(agentTurns[0]) === 1);
    assert.deepEqual(tasksOf(sessionId), ['w3']);
    assert.equal(script.released(), false, 'and it can take the next message');
  });
});

test('Stop ends the turn, takes back what was unread, and spares the watcher', async () => {
  await withHeldSession(async ({ sessionId, script, agentTurns }) => {
    script.emit(taskEnded('w1', 'completed'), init());
    await waitFor(() => agentTurns.length === 1);
    const messageId = randomUUID();
    await steerClaudeSDKSession(sessionId, 'unread', { messageId });
    script.onInterrupt = [result('error_during_execution')];

    assert.equal(await abortClaudeSDKSession(sessionId), true);
    assert.deepEqual(script.calls, [`cancel ${messageId}`, 'interrupt']);
    assert.equal(completes(agentTurns[0]), 0, 'the caller reports the stopped run');
    assert.deepEqual(tasksOf(sessionId), ['w2']);
    assert.equal(script.released(), false);

    // The watcher still wakes Claude afterwards, in a run of its own.
    script.emit(taskEnded('w2', 'completed'), init());
    await waitFor(() => agentTurns.length === 2);
    script.emit(result());
    await waitFor(() => script.released());
  });
});

test('Stop with nothing beside the turn ends the process, as before', async () => {
  await withHeldSession(async ({ sessionId, script, agentTurns }) => {
    script.emit(taskEnded('w1', 'completed'), taskEnded('w2', 'completed'), init());
    await waitFor(() => agentTurns.length === 1);
    claudeRuntime.releaseHeldProcess(sessionId);
    assert.equal(await abortClaudeSDKSession(sessionId), true);
    assert.deepEqual(script.calls, ['interrupt']);
    await waitFor(() => script.released());
    assert.deepEqual(tasksOf(sessionId), []);
  });
});

test('a steered message can be taken back until Claude reads it', async () => {
  await withHeldSession(async ({ sessionId, script, agentTurns }) => {
    script.emit(taskEnded('w1', 'completed'), init());
    await waitFor(() => agentTurns.length === 1);
    const [unread, read] = [randomUUID(), randomUUID()];
    await steerClaudeSDKSession(sessionId, 'unread', { messageId: unread });
    await steerClaudeSDKSession(sessionId, 'read', { messageId: read });
    script.emit(echo(read, 'read'));
    await waitFor(() => agentTurns[0].some((message) => message.id === read));

    assert.equal(await claudeRuntime.cancelSteer(sessionId, unread), true);
    assert.equal(await claudeRuntime.cancelSteer(sessionId, read), false, 'Claude has it');
    assert.deepEqual(script.calls, [`cancel ${unread}`]);

    script.emit(result());
    await waitFor(() => completes(agentTurns[0]) === 1);
  });
});
