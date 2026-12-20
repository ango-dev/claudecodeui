/**
 * A stand-in for `codex app-server`, used by the Codex runtime and models
 * tests in place of the real binary. It speaks the same newline-delimited
 * JSON-RPC on stdin/stdout, with the shapes of the protocol generated from
 * Codex 0.177.4 (`codex app-server generate-ts`): `initialize`,
 * `thread/start`, `thread/resume`, `turn/start`, `turn/steer`,
 * `turn/interrupt`, `thread/compact/start`, `thread/read`, `config/read` and
 * `model/list`, the notifications a turn streams, and the approval requests it
 * sends back.
 *
 * Spawned agents can outlive the parent's turn, as they do in 0.177.4: the
 * `afterTurn` script runs once the first turn has completed, in the same
 * process, while the client may already send its next `turn/start` (scripted
 * by `nextTurns`). An agent's turn is interrupted by `turn/interrupt` on its
 * thread, and `thread/read` reports it `active` until its turn ends.
 *
 * An agent that finishes (or fails) after its parent's turn has its result
 * kept in this process's memory for the parent's next turn, as 0.177.4 does
 * (`trigger_turn: false`): the next `turn/start` on the same process logs
 * what it delivered (`fake/parentInput`), and a new process starts with none.
 *
 * What a turn does is scripted through FAKE_CODEX_SCENARIO (JSON, see
 * `Scenario`). Every line the client sends is appended to FAKE_CODEX_LOG as
 * one JSON object, so a test can check what reached the CLI and how each
 * server request was answered. A self-destruct keeps a broken test from
 * leaving it running.
 */
import fs from 'node:fs';
import readline from 'node:readline';

type JsonObject = Record<string, unknown>;

/**
 * One step of the scripted turn, run in order once `turn/start` (or
 * `thread/compact/start`) has answered. In `params`, the strings `$THREAD`
 * and `$TURN` stand for the thread and turn ids.
 */
type Step =
  /** Sends one notification. */
  | { type: 'notify'; method: string; params: JsonObject }
  /** Sends one server request and, unless `noWait`, waits for the client's answer (logged either way). */
  | { type: 'request'; method: string; params: JsonObject; id?: number | string; noWait?: boolean }
  /** Waits until the client has sent a request with this method (`count` times in all, default once). */
  | { type: 'waitFor'; method: string; count?: number }
  /** Ends the turn with `turn/completed`. */
  | { type: 'complete'; status?: 'completed' | 'failed'; error?: string }
  /** Never ends the turn; only `turn/interrupt` (or a kill) does. */
  | { type: 'pause'; ms?: number }
  | { type: 'hang' }
  /**
   * A multi-agent v2 `spawn_agent` call, as 0.177.4 reports it: the parent's
   * `subAgentActivity` item (`kind: "started"`, `id` = the call id) started
   * and completed, then the agent's own `turn/started` on its thread.
   */
  | { type: 'spawnSubagent'; callId: string; childThreadId: string; agentPath: string; model?: string }
  /** One item of a spawned agent's thread: `item/started` (unless `completedOnly`) and `item/completed`. */
  | { type: 'subagentItem'; childThreadId: string; item: JsonObject; completedOnly?: boolean }
  /**
   * The end of a spawned agent's run: its `turn/completed` (a failure carries
   * `turn.error.message`) and, for a run that succeeded, the parent's
   * `subAgentActivity` `kind: "completed"`, as 0.177.4 sends them.
   */
  | { type: 'finishSubagent'; childThreadId: string; agentPath: string; status?: 'completed' | 'failed'; error?: string; finalMessage?: string }
  /**
   * A turn of the parent Codex starts on its own (none in 0.177.4, which
   * queues an agent's result for the next turn instead): `turn/started`, one
   * agent message, `turn/completed`.
   */
  | { type: 'codexTurn'; text: string };

type Scenario = {
  /** Id `thread/start` answers with; `thread/resume` echoes the id it is given. */
  threadId?: string;
  turnId?: string;
  steps?: Step[];
  /** Run once the first turn has completed, in the same process: what agents do after their parent's turn. */
  afterTurn?: Step[];
  /** The scripts of the second, third, … `turn/start` on the same process (default: complete at once). */
  nextTurns?: Step[][];
  /** Agent threads `thread/read` reports idle although their turn never ended: agents whose end never reached the client. */
  inactiveChildren?: string[];
  /** What `model/list` answers, one array per page. */
  modelPages?: unknown[][];
  /** Makes `thread/start` and `thread/resume` fail with this message. */
  threadError?: string;
  /** Answers `turn/interrupt` but never ends the turn, like a CLI that hangs; only a kill stops it. */
  ignoreInterrupt?: boolean;
  /** The collaboration mode `thread/resume` reports the thread in (`v2/ThreadResumeResponse.collaborationMode`). */
  resumedCollaborationMode?: 'plan' | 'default';
  /** `developer_instructions` of the user's own config, as `config/read` reports it; `fail` makes `config/read` fail. */
  userDeveloperInstructions?: string | 'fail';
};

const scenario = JSON.parse(process.env.FAKE_CODEX_SCENARIO || '{}') as Scenario;
const LOG = process.env.FAKE_CODEX_LOG || '';
const TURN_ID = scenario.turnId ?? 'turn-1';
let threadId = scenario.threadId ?? 'thread-new';
let turnEnded = false;
let nextServerRequestId = 1000;
// The parent turn now running (or last run): TURN_ID for the first, `turn-N` after.
let currentTurnId = TURN_ID;
let turnStarts = 0;
// Agent threads whose turn is running, to the turn id `turn/interrupt` names.
const runningChildren = new Map<string, string>();
// Agent threads stopped by `turn/interrupt`: later scripted steps for them are skipped.
const interruptedChildren = new Set<string>();
let codexTurns = 0;
// Results of agents that ended after their parent's turn, kept in memory for
// the parent's next turn on this process (`agentPath:status`), as Codex's mailbox is.
let queuedAgentResults: string[] = [];

setTimeout(() => process.exit(0), 20_000).unref();

// The session tag CloudCLI puts on agent processes, written where a test asked
// (FAKE_CODEX_ENV_LOG) so it can check the app-server was spawned with it.
if (process.env.FAKE_CODEX_ENV_LOG) {
  fs.writeFileSync(process.env.FAKE_CODEX_ENV_LOG, JSON.stringify({
    CLOUDCLI_SESSION_ID: process.env.CLOUDCLI_SESSION_ID ?? null,
    CLOUDCLI_PROVIDER: process.env.CLOUDCLI_PROVIDER ?? null,
  }));
}

const log = (entry: unknown) => {
  if (LOG) {
    fs.appendFileSync(LOG, `${JSON.stringify(entry)}\n`);
  }
};
// Each process says when it starts and when SIGTERM ends it, so a test can
// tell one app-server from the next and that one was gone before another began.
// Logged under a `method` of their own: a line without one is a client reply.
log({ method: 'fake/lifecycle', event: 'start', pid: process.pid });
process.on('SIGTERM', () => {
  log({ method: 'fake/lifecycle', event: 'exit', pid: process.pid });
  process.exit(0);
});
const send = (message: JsonObject) => process.stdout.write(`${JSON.stringify(message)}\n`);
const notify = (method: string, params: JsonObject) => send({ jsonrpc: '2.0', method, params });
const fill = (value: unknown, turnId: string): unknown => JSON.parse(
  JSON.stringify(value).replaceAll('$THREAD', threadId).replaceAll('$TURN', turnId),
);
const turn = (status: string, error: JsonObject | null = null, id = currentTurnId) => ({
  id, clientTurnId: null, rootTurnId: id, items: [], itemsView: 'notLoaded',
  status, error, startedAt: null, completedAt: null, durationMs: null,
});

const replyWaiters = new Map<number | string, (message: JsonObject) => void>();
const requestWaiters = new Map<string, Array<() => void>>();
const seenMethods = new Map<string, number>();

function completeTurn(status: string, error: JsonObject | null = null) {
  if (turnEnded) {
    return;
  }
  turnEnded = true;
  notify('turn/completed', { threadId, turn: turn(status, error) });
  if (turnStarts === 1 && scenario.afterTurn) {
    // What the agents do once their parent's turn is over.
    void runSteps(scenario.afterTurn, TURN_ID, true);
  }
}

/** Ends an agent's running turn as interrupted, as `turn/interrupt` on its thread does in 0.177.4. */
function interruptChild(childThreadId: string) {
  const childTurnId = runningChildren.get(childThreadId);
  if (!childTurnId) {
    return;
  }
  runningChildren.delete(childThreadId);
  interruptedChildren.add(childThreadId);
  notify('thread/status/changed', { threadId: childThreadId, status: { type: 'idle' } });
  notify('turn/completed', { threadId: childThreadId, turn: { ...turn('interrupted', null, childTurnId) } });
}

/**
 * Runs one script. A turn's script stops once its turn has ended; the
 * `afterTurn` script (`background`) runs on regardless, as agents do.
 */
async function runSteps(steps: Step[], turnId: string, background = false) {
  for (const step of steps) {
    if (turnEnded && !background) {
      return;
    }
    if (step.type === 'notify') {
      notify(step.method, fill(step.params, turnId) as JsonObject);
    } else if (step.type === 'request') {
      const id = step.id ?? nextServerRequestId++;
      const answered = new Promise<JsonObject>((resolve) => replyWaiters.set(id, resolve));
      send({ jsonrpc: '2.0', id, method: step.method, params: fill(step.params, turnId) as JsonObject });
      if (!step.noWait) {
        await answered;
      }
    } else if (step.type === 'waitFor') {
      while ((seenMethods.get(step.method) ?? 0) < (step.count ?? 1)) {
        await new Promise<void>((resolve) => {
          requestWaiters.set(step.method, [...(requestWaiters.get(step.method) ?? []), resolve]);
        });
      }
    } else if (step.type === 'codexTurn') {
      codexTurns += 1;
      const codexTurnId = `codex-turn-${codexTurns}`;
      notify('turn/started', { threadId, turn: turn('inProgress', null, codexTurnId) });
      const message = { type: 'agentMessage', id: `${codexTurnId}-msg`, text: step.text, phase: null, memoryCitation: null, delivery: null, questions: null, moderation: null };
      notify('item/started', { threadId, turnId: codexTurnId, item: message });
      notify('item/completed', { threadId, turnId: codexTurnId, item: message });
      notify('turn/completed', { threadId, turn: turn('completed', null, codexTurnId) });
    } else if (step.type === 'pause') {
      // Lets time pass mid-turn, as a model writing a reply does.
      await new Promise((resolve) => setTimeout(resolve, step.ms ?? 100));
    } else if (step.type === 'complete') {
      completeTurn(step.status ?? 'completed', step.error
        ? { message: step.error, codexErrorInfo: null, additionalDetails: null, misalignment: null }
        : null);
    } else if (step.type === 'hang') {
      return;
    } else if (step.type === 'spawnSubagent') {
      const item = {
        type: 'subAgentActivity', model: step.model ?? 'fake-agent-model', reasoningEffort: null, id: step.callId,
        kind: 'started', agentThreadId: step.childThreadId, agentPath: step.agentPath, startedAtMs: Date.now(), completedAtMs: null,
      };
      notify('item/started', { threadId, turnId, item });
      notify('item/completed', { threadId, turnId, item: { ...item, completedAtMs: Date.now() } });
      runningChildren.set(step.childThreadId, `${step.childThreadId}-turn`);
      notify('turn/started', { threadId: step.childThreadId, turn: { ...turn('inProgress'), id: `${step.childThreadId}-turn` } });
    } else if (step.type === 'subagentItem') {
      if (interruptedChildren.has(step.childThreadId)) {
        continue;
      }
      const params = { threadId: step.childThreadId, turnId: `${step.childThreadId}-turn` };
      if (!step.completedOnly) {
        notify('item/started', { ...params, item: { ...step.item, status: 'inProgress', aggregatedOutput: null, exitCode: null } });
      }
      notify('item/completed', { ...params, item: step.item });
    } else if (step.type === 'finishSubagent') {
      if (interruptedChildren.has(step.childThreadId)) {
        continue;
      }
      runningChildren.delete(step.childThreadId);
      const childTurnId = `${step.childThreadId}-turn`;
      const status = step.status ?? 'completed';
      if (turnEnded) {
        // No parent turn to take it: kept for the next one on this process.
        queuedAgentResults.push(`${step.agentPath}:${status}`);
      }
      notify('turn/completed', {
        threadId: step.childThreadId,
        turn: {
          ...turn(status, step.error ? { message: step.error, codexErrorInfo: 'internalServerError', additionalDetails: null, misalignment: null } : null),
          id: childTurnId,
          itemsView: 'summary',
          items: step.finalMessage ? [{ type: 'agentMessage', id: `${childTurnId}-final`, text: step.finalMessage, phase: null, memoryCitation: null, delivery: null, questions: null, moderation: null }] : [],
        },
      });
      if (status === 'completed') {
        const item = {
          type: 'subAgentActivity', model: null, reasoningEffort: null, id: `subagent-completed-${childTurnId}`,
          kind: 'completed', agentThreadId: step.childThreadId, agentPath: step.agentPath,
        };
        // In 0.177.4 the parent's item brackets the agent's `turn/completed`;
        // here it follows it, the order a client must also cope with.
        notify('item/started', { threadId, turnId, item });
        notify('item/completed', { threadId, turnId, item });
      }
    }
  }
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) {
    return;
  }
  const message = JSON.parse(line) as JsonObject;
  log(message);

  const method = typeof message.method === 'string' ? message.method : null;
  if (!method) {
    // The client's answer to one of our server requests.
    const waiter = replyWaiters.get(message.id as number | string);
    replyWaiters.delete(message.id as number | string);
    waiter?.(message);
    return;
  }
  const params = (message.params ?? {}) as JsonObject;
  const reply = (result: unknown) => send({ jsonrpc: '2.0', id: message.id, result });
  const fail = (text: string) => send({ jsonrpc: '2.0', id: message.id, error: { code: -32600, message: text } });

  seenMethods.set(method, (seenMethods.get(method) ?? 0) + 1);
  for (const resolve of requestWaiters.get(method) ?? []) {
    resolve();
  }
  requestWaiters.delete(method);

  switch (method) {
    case 'initialize':
      reply({ userAgent: 'fake/0.177.4', codexHome: '/tmp/fake', platformFamily: 'unix', platformOs: 'linux' });
      return;
    case 'initialized':
      return;
    case 'thread/start':
    case 'thread/resume': {
      if (scenario.threadError) {
        fail(scenario.threadError);
        return;
      }
      if (method === 'thread/resume') {
        threadId = String(params.threadId);
      }
      reply({
        thread: { id: threadId, path: null, turns: [] },
        model: params.model ?? 'fake-default-model',
        cwd: params.cwd,
        ...(method === 'thread/resume' && scenario.resumedCollaborationMode
          ? { collaborationMode: { mode: scenario.resumedCollaborationMode, settings: { model: 'fake-default-model', reasoning_effort: null, developer_instructions: null } } }
          : {}),
      });
      notify('thread/started', { thread: { id: threadId } });
      return;
    }
    case 'turn/start':
    case 'thread/compact/start': {
      turnStarts += 1;
      currentTurnId = turnStarts === 1 ? TURN_ID : `turn-${turnStarts}`;
      turnEnded = false;
      // What the parent's turn takes from the agents (none on a new process).
      log({ method: 'fake/parentInput', turn: turnStarts, agentResults: queuedAgentResults });
      queuedAgentResults = [];
      reply(method === 'turn/start' ? { turn: turn('inProgress') } : {});
      const steps = turnStarts === 1
        ? scenario.steps ?? [{ type: 'complete' }]
        : scenario.nextTurns?.[turnStarts - 2] ?? [{ type: 'complete' }];
      notify('turn/started', { threadId, turn: turn('inProgress') });
      void runSteps(steps, currentTurnId);
      return;
    }
    case 'turn/steer':
      if (turnEnded || params.expectedTurnId !== currentTurnId) {
        fail('no active turn to steer');
        return;
      }
      reply({ turnId: currentTurnId });
      return;
    case 'turn/interrupt':
      reply({});
      if (params.threadId !== threadId) {
        interruptChild(String(params.threadId));
        return;
      }
      if (!scenario.ignoreInterrupt) {
        completeTurn('interrupted');
      }
      return;
    case 'thread/read': {
      const readId = String(params.threadId);
      const active = readId === threadId
        ? !turnEnded
        : runningChildren.has(readId) && !scenario.inactiveChildren?.includes(readId);
      reply({ thread: { id: readId, status: active ? { type: 'active', activeFlags: [] } : { type: 'idle' } } });
      return;
    }
    case 'config/read':
      if (scenario.userDeveloperInstructions === 'fail') {
        fail('config/read is unavailable');
        return;
      }
      reply({ config: { developer_instructions: scenario.userDeveloperInstructions ?? null }, origins: {}, layers: null });
      return;
    case 'model/list': {
      const pages = scenario.modelPages ?? [[]];
      const page = typeof params.cursor === 'string' ? Number(params.cursor) : 0;
      reply({ data: pages[page] ?? [], nextCursor: page + 1 < pages.length ? String(page + 1) : null });
      return;
    }
    default:
      fail(`fake app-server does not implement ${method}`);
  }
});
