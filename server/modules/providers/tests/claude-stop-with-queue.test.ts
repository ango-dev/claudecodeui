import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionDraftsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import { claudeRuntime, queryClaudeSDK } from '@/modules/providers/list/claude/claude-runtime.provider.js';
import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { closeScheduledMessageDispatcher, initializeScheduledMessageDispatcher } from '@/modules/scheduled-messages/index.js';
import { chatRunRegistry, connectedClients, runDetachedChatTurn, stopSessionTurn } from '@/modules/websocket/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import type { ProviderRuntimeContext, ProviderRuntimeWriter } from '@/shared/types.js';

/**
 * "I start a chat, queue a message, and cannot Stop the turn so the queued one
 * starts", for Claude: the real chat gateway, queue dispatcher and Claude
 * runtime over a scripted SDK stream (`context.createQuery`); no CLI runs.
 * The stop goes through stopSessionTurn, which ends a run exactly as the
 * chat's `chat.abort` does (both are abortRunningRun; the chat-socket path is
 * covered for Codex and Antigravity in the websocket module's
 * chat-abort-queued-turn.test.ts).
 */

type Frame = Record<string, any>;

const SESSION_ID = 'claude-stop-with-queue';
const NATIVE_ID = 'native-stop-with-queue';
const QUEUED_ID = 'queued-1';
const QUEUED_TEXT = 'and then this';

const delay = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function waitFor(condition: () => boolean | Promise<boolean>, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await delay(10);
  }
}

/** The chat open on the session: a socket the server adds to every run of it. */
class ViewingConnection {
  readyState = 1;
  frames: Frame[] = [];

  send(data: string): void {
    this.frames.push(JSON.parse(data) as Frame);
  }

  completes(): Frame[] {
    return this.frames.filter((frame) => frame.kind === 'complete');
  }

  queuedTurnPrompt(): Frame | undefined {
    return this.frames.find((frame) => frame.kind === 'text' && frame.isTurnPrompt === true && Array.isArray(frame.queuedMessageIds));
  }
}

type ScriptedQuery = {
  prompt: Promise<string>;
  emit: (message: Record<string, unknown> | null) => void;
  interrupted: () => boolean;
};

/** Stands in for the SDK's `query`: each call is one CLI process, fed what the test emits. */
function createScriptedClaude() {
  const queries: ScriptedQuery[] = [];
  const createQuery: NonNullable<ProviderRuntimeContext['createQuery']> = ({ prompt }) => {
    const queue: Array<Record<string, unknown> | null> = [];
    let wake: (() => void) | null = null;
    let interrupted = false;
    const push = (message: Record<string, unknown> | null) => {
      queue.push(message);
      wake?.();
    };
    let resolvePrompt: (content: string) => void = () => {};
    const firstPrompt = new Promise<string>((resolve) => { resolvePrompt = resolve; });
    // Like the CLI, the stream ends once stdin is closed and the process exits.
    void (async () => {
      for await (const message of prompt) {
        const content = (message as { message?: { content?: unknown } }).message?.content;
        resolvePrompt(typeof content === 'string' ? content : JSON.stringify(content));
      }
      resolvePrompt('');
      setTimeout(() => push(null), 10);
    })();
    const iterator = (async function* () {
      for (;;) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => { wake = resolve; });
          wake = null;
          continue;
        }
        const next = queue.shift();
        if (!next) {
          return;
        }
        yield next;
      }
    })();
    queries.push({ prompt: firstPrompt, emit: push, interrupted: () => interrupted });
    return Object.assign(iterator, {
      // The CLI ends the turn; the process stays up until stdin closes.
      interrupt: async () => { interrupted = true; },
      stopTask: async () => {},
      setModel: async () => {},
      setPermissionMode: async () => {},
    });
  };
  return { createQuery, queries };
}

const init = () => ({ type: 'system', subtype: 'init', session_id: NATIVE_ID });

/**
 * The provider runtime service's surface over the real Claude runtime. Each
 * turn's setup (resolving the model) waits on `gateFor(turn)`, so a test can
 * hold a turn before its query exists.
 */
function createClaudeGateway(script: ReturnType<typeof createScriptedClaude>, gateFor: (turn: number) => Promise<void> = async () => {}) {
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  let turns = 0;
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => {
      turns += 1;
      await gateFor(turns);
      return undefined;
    },
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
    createQuery: script.createQuery,
  };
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
  return { runtime: gateway as unknown as ProviderRuntimeGateway, turnsStarted: () => turns };
}

type Chat = { chat: ViewingConnection; userId: number };

async function withChat(runtime: ProviderRuntimeGateway, runTest: (context: Chat) => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const root = await mkdtemp(path.join(os.tmpdir(), 'claude-stop-with-queue-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  await initializeDatabase();
  try {
    const userId = Number(userDb.createUser('stopper', 'hash').id);
    sessionsDb.createAppSession(SESSION_ID, 'claude', root, 'Stop with a queue');
    const chat = new ViewingConnection();
    chatRunRegistry.setViewedSessions(chat as never, [SESSION_ID]);
    await runTest({ chat, userId });
  } finally {
    closeScheduledMessageDispatcher();
    await runtime.abort('claude', SESSION_ID).catch(() => false);
    await delay(50);
    connectedClients.clear();
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(root, { recursive: true, force: true });
  }
}

/** Queues a message behind the running turn, as the composer's Enter does, and starts the dispatcher. */
function queueBehindTurn({ userId }: Chat, runtime: ProviderRuntimeGateway): void {
  sessionDraftsDb.saveDraft(userId, SESSION_ID, { text: '', queuedMessages: [{ id: QUEUED_ID, content: QUEUED_TEXT }] });
  initializeScheduledMessageDispatcher(runtime);
}

/** Stops the running turn: the chat gets one more `complete`, aborted. */
async function stopTurn({ chat, userId }: Chat, runtime: ProviderRuntimeGateway): Promise<void> {
  const before = chat.completes().length;
  assert.equal(chatRunRegistry.isProcessing(SESSION_ID), true, 'a turn is running to stop');
  assert.deepEqual(
    await stopSessionTurn({ sessionId: SESSION_ID, provider: 'claude', userId }, { runtime }),
    { status: 'stopped', sessionId: SESSION_ID },
  );
  await waitFor(() => chat.completes().length > before, 'the stopped turn\'s complete');
  const settled = chat.completes().slice(before);
  assert.equal(settled.length, 1, 'exactly one complete');
  assert.equal(settled[0].aborted, true, 'a stop, not a failure');
}

test('Stop ends a Claude turn with a message queued, and the queued turn the dispatcher starts can be stopped too', async () => {
  const script = createScriptedClaude();
  const { runtime } = createClaudeGateway(script);
  await withChat(runtime, async (context) => {
    void runDetachedChatTurn({ sessionId: SESSION_ID, userId: context.userId, content: 'look around', options: {} }, { runtime });
    await waitFor(() => script.queries.length === 1, 'the first turn\'s process');
    script.queries[0].emit(init());
    queueBehindTurn(context, runtime);
    await delay(100);
    assert.equal(context.chat.queuedTurnPrompt(), undefined, 'the queued message waits for the running turn');

    await stopTurn(context, runtime);
    assert.equal(script.queries[0].interrupted(), true, 'the turn was interrupted in the CLI');

    // The stop did not drop the queue: its message is the next turn.
    await waitFor(() => Boolean(context.chat.queuedTurnPrompt()), 'the queued turn\'s prompt');
    assert.equal(context.chat.queuedTurnPrompt()?.content, QUEUED_TEXT);
    assert.deepEqual(context.chat.queuedTurnPrompt()?.queuedMessageIds, [QUEUED_ID]);
    assert.deepEqual(sessionDraftsDb.getDrafts(context.userId)[0]?.queuedMessages ?? [], []);
    await waitFor(() => script.queries.length === 2, 'the queued turn\'s process');
    assert.equal(await script.queries[1].prompt, QUEUED_TEXT);
    script.queries[1].emit(init());

    // The dispatcher started that turn, not a chat; Stop ends it all the same.
    await stopTurn(context, runtime);
    assert.equal(script.queries[1].interrupted(), true, 'the queued turn was interrupted in the CLI');
    await waitFor(() => !chatRunRegistry.isProcessing(SESSION_ID), 'the session to go idle');
  });
});

test('Stop while a Claude turn is still starting cancels it before the CLI starts, and the queued turn runs undisturbed', async () => {
  // A brand-new chat's first turn reads the model, the MCP config and its
  // attachments before any query exists. A Stop in that window found nothing
  // to interrupt: the turn was reported stopped and then started anyway, and
  // when it registered after the queued turn the stop let through, it
  // superseded that turn, which then ended without a word.
  const script = createScriptedClaude();
  let releaseFirstTurn: () => void = () => {};
  const firstTurnHeld = new Promise<void>((resolve) => { releaseFirstTurn = resolve; });
  const { runtime, turnsStarted } = createClaudeGateway(script, (turn) => (turn === 1 ? firstTurnHeld : Promise.resolve()));
  try {
    await withChat(runtime, async (context) => {
      void runDetachedChatTurn({ sessionId: SESSION_ID, userId: context.userId, content: 'look around', options: {} }, { runtime });
      await waitFor(() => turnsStarted() === 1, 'the first turn to start its setup');
      queueBehindTurn(context, runtime);

      await stopTurn(context, runtime);
      assert.equal(context.chat.completes()[0].exitCode, 0, 'the runtime took the stop');
      await waitFor(() => Boolean(context.chat.queuedTurnPrompt()), 'the queued turn\'s prompt');
      await waitFor(() => script.queries.length === 1, 'the queued turn\'s process');
      assert.equal(await script.queries[0].prompt, QUEUED_TEXT, 'the only process started is the queued turn\'s');

      // The stopped turn's setup finishes now; it must not start a process.
      releaseFirstTurn();
      await delay(200);
      assert.equal(script.queries.length, 1, 'the stopped turn never started the CLI');
      assert.equal(script.queries[0].interrupted(), false, 'nor did it take the session from the queued turn');

      // The queued turn runs to its end and reports it.
      script.queries[0].emit(init());
      script.queries[0].emit({
        type: 'assistant', session_id: NATIVE_ID, parent_tool_use_id: null,
        message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
      });
      script.queries[0].emit({ type: 'result', subtype: 'success', session_id: NATIVE_ID, result: 'Done.', duration_ms: 1, num_turns: 1 });
      await waitFor(() => context.chat.completes().length === 2, 'the queued turn\'s complete');
      const queuedComplete = context.chat.completes()[1];
      assert.equal(queuedComplete.aborted ?? false, false);
      assert.equal(queuedComplete.exitCode, 0);
      assert.equal(context.chat.frames.some((frame) => frame.kind === 'error'), false);
    });
  } finally {
    releaseFirstTurn();
  }
});
