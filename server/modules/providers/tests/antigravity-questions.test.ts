import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

import express from 'express';

import { agentQuestionsMcpRoutes } from '@/modules/agent-questions/index.js';
import type { ProviderPermissionDecision, ProviderRuntimeContext } from '@/shared/types.js';

import { installFakeAgy } from './fixtures/fake-agy-environment.js';

/**
 * Antigravity asking the user questions: ACP has no way for an agent to ask,
 * so each turn hands agy CloudCLI's AskUserQuestion MCP tool. Driven end to
 * end: the runtime starts the fake agy (fixtures/fake-agy.ts), which starts
 * the MCP server it is given (the stdio shim, or HTTP when it declares
 * `mcpCapabilities.http`) and calls the tool; the shim reaches the MCP
 * endpoint served here by the module's own router; the question card is
 * answered as the chat would answer it. The Discord notification it raises
 * is covered in notifications/tests/agent-question-notifications.test.ts.
 */

const { antigravityRuntime } = await import('@/modules/providers/list/antigravity/antigravity-runtime.provider.js');

type Frame = Record<string, any>;

let env: Awaited<ReturnType<typeof installFakeAgy>>;
let server: http.Server;
let endpoint = '';
let appCounter = 0;

before(async () => {
  env = await installFakeAgy('agy-questions');
  const app = express();
  app.use('/api/agent-questions-mcp', express.json(), agentQuestionsMcpRoutes);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/agent-questions-mcp`;
  env.setEnv('CLOUDCLI_AGENT_QUESTIONS_MCP_URL', endpoint);
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await env.restore();
});

const QUESTIONS = [
  {
    question: 'Which database should the service use?',
    header: 'Database',
    options: [{ label: 'Postgres', description: 'Relational' }, { label: 'SQLite', description: 'One file' }],
    multiSelect: false,
  },
  {
    question: 'Which checks should run in CI?',
    header: 'CI',
    options: [{ label: 'Lint', description: 'oxlint' }, { label: 'Tests', description: 'vitest' }, { label: 'Build', description: 'vite' }],
    multiSelect: true,
  },
];

const askStep = (extra: Record<string, unknown> = {}) => ({
  type: 'mcp_tool', id: 'call_q', tool: 'AskUserQuestion', args: { questions: QUESTIONS }, ...extra,
});

type TurnOptions = {
  scenario: Record<string, unknown>;
  appSessionId?: string;
  resumeSessionId?: string | null;
  permissionMode?: string;
  unattended?: boolean;
  onFrame?: (frame: Frame, frames: Frame[]) => ProviderPermissionDecision | void;
};

async function runTurn(options: TurnOptions) {
  const logPath = env.useScenario(options.scenario);
  const appSessionId = options.appSessionId ?? `agy-q-${++appCounter}`;
  const frames: Frame[] = [];
  const writer = {
    userId: null,
    send(frame: Frame) {
      frames.push(frame);
      const decision = options.onFrame?.(frame, frames);
      if (decision && frame.kind === 'permission_request') {
        setTimeout(() => antigravityRuntime.permissions.resolve(frame.requestId, decision), 10);
      }
    },
    setSessionId() {},
  };
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => options.resumeSessionId ?? null,
    resolveResumeModel: async (_sessionId, requested) => requested ?? undefined,
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'gemini-4-neon' }),
    normalizeMessage: () => [],
    isProviderInstalled: async () => true,
  };
  let error: unknown = null;
  try {
    await antigravityRuntime.run('help me choose', {
      sessionId: appSessionId,
      projectPath: env.projectDir,
      cwd: env.projectDir,
      permissionMode: options.permissionMode,
      unattended: options.unattended,
    }, writer, context);
  } catch (caught) {
    error = caught;
  }
  const log = await env.readLog(logPath);
  return {
    frames,
    error,
    appSessionId,
    log,
    received: (method: string) => log.filter((entry) => entry.received?.method === method).map((entry) => entry.received.params),
    mcpResult: log.find((entry) => entry.mcpResult)?.mcpResult as Frame | undefined,
    providerSessionId: frames.find((frame) => frame.kind === 'session_created')?.newSessionId as string | undefined,
  };
}

const resultText = (result: Frame | undefined) => String(result?.result?.content?.[0]?.text ?? '');
const questionRequests = (frames: Frame[]) => frames.filter((frame) => frame.kind === 'permission_request');

test('agy gets the question tool over stdio, its call shows Claude\'s question card, and the answers go back as the tool result', async () => {
  const turn = await runTurn({
    // Default mode, and agy asks before the MCP call: CloudCLI allows its own tool itself.
    scenario: { prompts: [[askStep({ permission: true }), { type: 'text', chunks: ['Going with SQLite.'] }]] },
    permissionMode: 'default',
    // A typed "Other" answer on the first question; two picks on the multi-select one.
    onFrame: (frame) => (frame.kind === 'permission_request' ? { allow: true, updatedInput: { answers: [['DuckDB, actually'], ['Lint', 'Build']] } } : undefined),
  });
  assert.equal(turn.error, null);

  const [entry] = turn.received('session/new')[0].mcpServers;
  assert.equal(entry.name, 'cloudcli');
  assert.equal(entry.command, process.execPath);
  assert.equal(entry.type, undefined, 'stdio: agy 1.5.19 declares no HTTP MCP support');
  const envVars = Object.fromEntries(entry.env.map(({ name, value }: { name: string; value: string }) => [name, value]));
  assert.equal(envVars.CLOUDCLI_AGENT_QUESTIONS_MCP_URL, endpoint);
  assert.match(envVars.CLOUDCLI_AGENT_QUESTIONS_MCP_TOKEN, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(!entry.args.join(' ').includes(envVars.CLOUDCLI_AGENT_QUESTIONS_MCP_TOKEN));

  const mcpInfo = turn.log.find((line) => line.mcpTools);
  assert.deepEqual(mcpInfo?.mcpTools, ['AskUserQuestion']);
  assert.match(mcpInfo?.mcpInitialize?.result?.instructions ?? '', /genuine decision/);

  // Only the question is shown; agy's approval of the call was answered by CloudCLI.
  const requests = questionRequests(turn.frames);
  assert.deepEqual(requests.map((frame) => frame.toolName), ['AskUserQuestion']);
  assert.deepEqual(requests[0].input, { questions: QUESTIONS });
  assert.deepEqual(requests[0].context, { answerFormat: 'label-lists' });
  assert.equal(requests[0].sessionId, turn.appSessionId);
  assert.deepEqual(turn.log.find((line) => line.permissionAnswer)?.permissionAnswer, { outcome: { outcome: 'selected', optionId: 'allow' } });
  assert.ok(turn.frames.some((frame) => frame.kind === 'permission_resolved' && frame.requestId === requests[0].requestId));

  assert.equal(resultText(turn.mcpResult), 'Your questions have been answered: "Which database should the service use?"="DuckDB, actually", "Which checks should run in CI?"="Lint, Build". You can now continue with the user\'s answers in mind.');
  assert.equal(turn.mcpResult?.result?.isError, false);

  // The transcript row is Claude's question card, with the result the chat folds the answers from.
  const toolUse = turn.frames.find((frame) => frame.kind === 'tool_use' && frame.toolName === 'AskUserQuestion');
  assert.deepEqual(toolUse?.toolInput, { questions: QUESTIONS });
  const toolResult = turn.frames.find((frame) => frame.kind === 'tool_result' && frame.toolId === toolUse?.toolId);
  assert.match(String(toolResult?.content ?? toolUse?.toolResult?.content), /^Your questions have been answered:/);
  assert.equal(turn.frames.at(-1)?.kind, 'complete');
  assert.equal(turn.frames.at(-1)?.exitCode, 0);

  // The turn's token stopped working with the turn.
  const late = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${envVars.CLOUDCLI_AGENT_QUESTIONS_MCP_TOKEN}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(late.status, 401);
});

test('an agy that declares HTTP MCP support reaches the endpoint directly, also in bypass mode and on a resumed session', async () => {
  const first = await runTurn({ scenario: { mcpHttp: true, prompts: [[{ type: 'text', chunks: ['hi'] }]] } });
  const turn = await runTurn({
    appSessionId: first.appSessionId,
    resumeSessionId: first.providerSessionId,
    scenario: { mcpHttp: true, prompts: [[askStep()]] },
    permissionMode: 'bypassPermissions',
    onFrame: (frame) => (frame.kind === 'permission_request' ? { allow: true, updatedInput: { answers: [['Postgres'], ['Tests']] } } : undefined),
  });
  assert.equal(turn.error, null);
  const [entry] = turn.received('session/resume')[0].mcpServers;
  assert.equal(entry.type, 'http');
  assert.equal(entry.url, endpoint);
  assert.equal(entry.headers[0].name, 'Authorization');
  assert.match(entry.headers[0].value, /^Bearer [A-Za-z0-9_-]{43}$/);
  // Each turn has its own token.
  assert.notEqual(entry.headers[0].value, first.received('session/new')[0].mcpServers[0].headers[0].value);
  assert.ok(turn.log[0].argv.includes('--dangerously-skip-permissions'));
  assert.match(resultText(turn.mcpResult), /"Which database should the service use\?"="Postgres", "Which checks should run in CI\?"="Tests"/);
});

test('a skipped card tells agy the user dismissed the questions', async () => {
  const turn = await runTurn({
    scenario: { prompts: [[askStep()]] },
    onFrame: (frame) => (frame.kind === 'permission_request' ? { allow: false } : undefined),
  });
  assert.equal(turn.error, null);
  assert.match(resultText(turn.mcpResult), /dismissed the questions without answering/);
  assert.equal(turn.mcpResult?.result?.isError, false);
});

test('an unattended run declines at once without showing anything', async () => {
  const startedAt = Date.now();
  const turn = await runTurn({ scenario: { prompts: [[askStep()]] }, unattended: true });
  assert.equal(turn.error, null);
  assert.ok(Date.now() - startedAt < 15_000);
  assert.deepEqual(questionRequests(turn.frames), []);
  assert.match(resultText(turn.mcpResult), /Nobody can answer questions in this run/);
  assert.equal(turn.mcpResult?.result?.isError, true);
});

test('a waiting question replays to a client that subscribes, waits with no timeout, and a stop withdraws it', async () => {
  let pendingSnapshot: unknown[] = [];
  let aborting: Promise<boolean> | null = null;
  const turn = await runTurn({
    scenario: { prompts: [[askStep(), { type: 'text', chunks: ['never'] }]] },
    onFrame: (frame, frames) => {
      if (frame.kind === 'permission_request') {
        const sessionId = `agy-q-${appCounter}`;
        setTimeout(() => {
          // What `chat.subscribe` hands a refreshed tab.
          pendingSnapshot = antigravityRuntime.permissions.listPending(sessionId);
          aborting = antigravityRuntime.abort(sessionId);
        }, 300);
        void frames;
      }
    },
  });
  assert.equal(await aborting, true);
  const [request] = questionRequests(turn.frames);
  assert.deepEqual(pendingSnapshot, [{
    requestId: request.requestId,
    toolName: 'AskUserQuestion',
    input: { questions: QUESTIONS },
    context: { answerFormat: 'label-lists' },
    sessionId: turn.appSessionId,
    receivedAt: (pendingSnapshot[0] as Frame).receivedAt,
  }]);
  assert.ok(turn.frames.some((frame) => frame.kind === 'permission_cancelled' && frame.requestId === request.requestId && frame.reason === 'cancelled'));
  assert.deepEqual(antigravityRuntime.permissions.listPending(turn.appSessionId), []);
  assert.ok(turn.received('session/cancel').length > 0);
  assert.equal(turn.frames.some((frame) => frame.kind === 'complete'), false, 'the gateway sends the stopped run\'s complete');
  assert.ok(!turn.frames.some((frame) => frame.kind === 'stream_delta' && frame.content === 'never'));
});
