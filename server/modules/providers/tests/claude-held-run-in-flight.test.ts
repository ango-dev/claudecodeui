import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, inFlightRunsDb, initializeDatabase, sessionsDb, userDb } from '@/modules/database/index.js';
import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import { claudeRuntime, queryClaudeSDK } from '@/modules/providers/list/claude/claude-runtime.provider.js';
import { initializeInFlightRunTracking } from '@/modules/run-recovery/index.js';
import { chatRunRegistry, runDetachedChatTurn } from '@/modules/websocket/index.js';
import type { ProviderRuntimeContext, ProviderRuntimeWriter } from '@/shared/types.js';

/**
 * A Claude turn that leaves a background agent running completes for the
 * client at its `result`, while the CLI process is held open for the agent.
 * A restart in that window is the case users lose most often, so the
 * session's in-flight row must outlive the turn's `complete` and go only when
 * the held process does. Driven through the real chat gateway and Claude
 * runtime with a scripted SDK stream (`context.createQuery`); no CLI runs.
 */

const SESSION_ID = 'app-held-in-flight';
const NATIVE_ID = 'native-held-in-flight';

/** A stand-in for the SDK query: yields what the test emits, and notices when the held prompt is released. */
function createScriptedQuery() {
  const queue: Array<Record<string, unknown> | null> = [];
  let wake: (() => void) | null = null;
  let released = false;

  const createQuery: NonNullable<ProviderRuntimeContext['createQuery']> = ({ prompt }) => {
    void (async () => {
      for await (const message of prompt) { void message; }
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
      stopTask: async () => {},
      setModel: async () => {},
      setPermissionMode: async () => {},
    });
  };

  return {
    createQuery,
    emit: (message: Record<string, unknown>) => { queue.push(message); wake?.(); },
    end: () => { queue.push(null); wake?.(); },
    released: () => released,
  };
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 25); });

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) {
    await settle();
  }
  assert.ok(condition(), 'condition never became true');
}

const init = () => ({ type: 'system', subtype: 'init', session_id: NATIVE_ID });
const result = () => ({ type: 'result', subtype: 'success', session_id: NATIVE_ID, result: 'done', duration_ms: 1, num_turns: 1 });

test('a Claude process held for a background agent keeps its in-flight row until the process ends', async () => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'claude-held-in-flight-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  const script = createScriptedQuery();
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
    createQuery: script.createQuery,
  };
  // The provider runtime service's surface, over the real Claude runtime.
  const gateway = {
    hasRuntime: () => true,
    run: (_provider: string, command: string, options: Record<string, unknown>, writer: ProviderRuntimeWriter) =>
      queryClaudeSDK(command, options, writer as never, context),
    abort: async (_provider: string, sessionId: string) => Boolean(await claudeRuntime.abort(sessionId)),
    hasBackgroundWork: (sessionId: string) =>
      claudeRuntime.listBackgroundWork().some((entry) => entry.sessionId === sessionId)
      || claudeRuntime.listHeldProcesses().some((entry) => entry.sessionId === sessionId),
    onBackgroundWorkEnded: claudeRuntime.onBackgroundWorkEnded,
    wouldStopBackgroundWork: async () => ({ stops: false }),
    getPendingApprovalsForSession: () => [],
  };
  const runtime = gateway as never;
  const stopTracking = initializeInFlightRunTracking(runtime, { settleGraceMs: 0 });

  try {
    const userId = Number(userDb.createUser('held', 'hash').id);
    sessionsDb.createAppSession(SESSION_ID, 'claude', tempDirectory, 'Held session');

    const turn = runDetachedChatTurn({ sessionId: SESSION_ID, userId, content: 'research this', options: {} }, { runtime });
    const runId = chatRunRegistry.getRun(SESSION_ID)?.runId;
    assert.equal(inFlightRunsDb.get(SESSION_ID)?.run_id, runId);

    // The turn launches a background agent and ends.
    script.emit(init());
    script.emit({
      type: 'assistant', session_id: NATIVE_ID, parent_tool_use_id: null,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_agent', name: 'Agent', input: { prompt: 'dig', subagent_type: 'general-purpose', run_in_background: true } }] },
    });
    script.emit({ type: 'system', subtype: 'task_started', session_id: NATIVE_ID, task_id: 'a1', tool_use_id: 'toolu_agent', description: 'Task a1', task_type: 'local_agent' });
    script.emit({
      type: 'user', session_id: NATIVE_ID, parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_agent', content: 'Async agent launched successfully.' }] },
      tool_use_result: { status: 'async_launched', agentId: 'a1' },
    });
    script.emit(result());
    await waitFor(() => chatRunRegistry.getRun(SESSION_ID)?.status === 'completed');
    await settle();

    // The client has its `complete`; the process is held for the agent, and
    // that agent is exactly what a restart now would kill.
    assert.equal(gateway.hasBackgroundWork(SESSION_ID), true);
    assert.equal(script.released(), false);
    assert.equal(inFlightRunsDb.get(SESSION_ID)?.run_id, runId, 'the held work keeps the row');

    // The agent reports back in a turn of its own, and the process is let go.
    script.emit({ type: 'system', subtype: 'task_notification', session_id: NATIVE_ID, task_id: 'a1', tool_use_id: 'toolu_agent', status: 'completed', summary: 'done', output_file: '' });
    script.emit(result());
    await waitFor(() => script.released());
    script.end();
    await turn;
    await settle();

    assert.equal(inFlightRunsDb.get(SESSION_ID), null, 'nothing of the session is in flight any more');
  } finally {
    script.end();
    stopTracking();
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
});
