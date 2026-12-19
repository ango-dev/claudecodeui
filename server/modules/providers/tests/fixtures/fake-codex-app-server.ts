/**
 * A stand-in for `codex app-server`, used by the Codex runtime and models
 * tests in place of the real binary. It speaks the same newline-delimited
 * JSON-RPC on stdin/stdout, with the shapes of the protocol generated from
 * Codex 0.177.4 (`codex app-server generate-ts`): `initialize`,
 * `thread/start`, `thread/resume`, `turn/start`, `turn/steer`,
 * `turn/interrupt`, `thread/compact/start`, `config/read` and `model/list`, the
 * notifications a turn streams, and the approval requests it sends back.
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
  /** Waits until the client has sent a request with this method. */
  | { type: 'waitFor'; method: string }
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
  | { type: 'finishSubagent'; childThreadId: string; agentPath: string; status?: 'completed' | 'failed'; error?: string; finalMessage?: string };

type Scenario = {
  /** Id `thread/start` answers with; `thread/resume` echoes the id it is given. */
  threadId?: string;
  turnId?: string;
  steps?: Step[];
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
const send = (message: JsonObject) => process.stdout.write(`${JSON.stringify(message)}\n`);
const notify = (method: string, params: JsonObject) => send({ jsonrpc: '2.0', method, params });
const fill = (value: unknown): unknown => JSON.parse(
  JSON.stringify(value).replaceAll('$THREAD', threadId).replaceAll('$TURN', TURN_ID),
);
const turn = (status: string, error: JsonObject | null = null) => ({
  id: TURN_ID, clientTurnId: null, rootTurnId: TURN_ID, items: [], itemsView: 'notLoaded',
  status, error, startedAt: null, completedAt: null, durationMs: null,
});

const replyWaiters = new Map<number | string, (message: JsonObject) => void>();
const requestWaiters = new Map<string, Array<() => void>>();
const seenMethods = new Set<string>();

function completeTurn(status: string, error: JsonObject | null = null) {
  if (turnEnded) {
    return;
  }
  turnEnded = true;
  notify('turn/completed', { threadId, turn: turn(status, error) });
}

async function runSteps() {
  notify('turn/started', { threadId, turn: turn('inProgress') });
  for (const step of scenario.steps ?? [{ type: 'complete' }]) {
    if (turnEnded) {
      return;
    }
    if (step.type === 'notify') {
      notify(step.method, fill(step.params) as JsonObject);
    } else if (step.type === 'request') {
      const id = step.id ?? nextServerRequestId++;
      const answered = new Promise<JsonObject>((resolve) => replyWaiters.set(id, resolve));
      send({ jsonrpc: '2.0', id, method: step.method, params: fill(step.params) as JsonObject });
      if (!step.noWait) {
        await answered;
      }
    } else if (step.type === 'waitFor') {
      if (!seenMethods.has(step.method)) {
        await new Promise<void>((resolve) => {
          requestWaiters.set(step.method, [...(requestWaiters.get(step.method) ?? []), resolve]);
        });
      }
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
      notify('item/started', { threadId, turnId: TURN_ID, item });
      notify('item/completed', { threadId, turnId: TURN_ID, item: { ...item, completedAtMs: Date.now() } });
      notify('turn/started', { threadId: step.childThreadId, turn: { ...turn('inProgress'), id: `${step.childThreadId}-turn` } });
    } else if (step.type === 'subagentItem') {
      const params = { threadId: step.childThreadId, turnId: `${step.childThreadId}-turn` };
      if (!step.completedOnly) {
        notify('item/started', { ...params, item: { ...step.item, status: 'inProgress', aggregatedOutput: null, exitCode: null } });
      }
      notify('item/completed', { ...params, item: step.item });
    } else if (step.type === 'finishSubagent') {
      const childTurnId = `${step.childThreadId}-turn`;
      const status = step.status ?? 'completed';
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
        notify('item/started', { threadId, turnId: TURN_ID, item });
        notify('item/completed', { threadId, turnId: TURN_ID, item });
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

  seenMethods.add(method);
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
      reply({ turn: turn('inProgress') });
      void runSteps();
      return;
    case 'thread/compact/start':
      reply({});
      void runSteps();
      return;
    case 'turn/steer':
      if (turnEnded || params.expectedTurnId !== TURN_ID) {
        fail('no active turn to steer');
        return;
      }
      reply({ turnId: TURN_ID });
      return;
    case 'turn/interrupt':
      reply({});
      if (!scenario.ignoreInterrupt) {
        completeTurn('interrupted');
      }
      return;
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
