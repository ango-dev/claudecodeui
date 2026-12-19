import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import readline from 'node:readline';
import { after, before, test } from 'node:test';

import express from 'express';

import {
  agentQuestionsMcpRoutes,
  buildAgentQuestionsAcpMcpServer,
  isAgentQuestionToolName,
  openAgentQuestionChannel,
} from '@/modules/agent-questions/index.js';
import type { AgentQuestion, AgentQuestionOutcome } from '@/shared/types.js';

/**
 * CloudCLI's AskUserQuestion MCP endpoint, over HTTP and through the stdio
 * shim, against a local express app that mounts the module's router the way
 * the server entrypoint does. The `ask` callbacks stand in for a runtime's
 * question card.
 */

let server: http.Server;
let endpoint = '';

before(async () => {
  const app = express();
  app.use('/api/agent-questions-mcp', express.json(), agentQuestionsMcpRoutes);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/agent-questions-mcp`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

type Deferred<T> = { promise: Promise<T>; resolve(value: T): void };
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** A channel whose `ask` records each call and waits for the test to settle it. */
function openRecordingChannel() {
  const calls: Array<{ questions: AgentQuestion[]; signal: AbortSignal; settle: Deferred<AgentQuestionOutcome> }> = [];
  const arrived: Array<() => void> = [];
  const channel = openAgentQuestionChannel((questions, signal) => {
    const settle = deferred<AgentQuestionOutcome>();
    signal.addEventListener('abort', () => settle.resolve({ status: 'cancelled' }), { once: true });
    calls.push({ questions, signal, settle });
    arrived.splice(0).forEach((wake) => wake());
    return settle.promise;
  });
  const nextCall = async (index: number) => {
    while (!calls[index]) {
      await new Promise<void>((resolve) => arrived.push(resolve));
    }
    return calls[index];
  };
  return { channel, calls, nextCall };
}

async function post(token: string | null, message: unknown, accept = 'application/json, text/event-stream', signal?: AbortSignal) {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: accept,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(message),
    signal,
  });
  const text = await response.text();
  const contentType = response.headers.get('content-type') ?? '';
  let body: any = null;
  if (contentType.includes('text/event-stream')) {
    const data = text.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('');
    body = data ? JSON.parse(data) : null;
  } else if (text) {
    body = JSON.parse(text);
  }
  return { status: response.status, contentType, body };
}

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
    options: [{ label: 'Lint', description: '' }, { label: 'Tests', description: '' }, { label: 'Build', description: '' }],
    multiSelect: true,
  },
];

const callTool = (id: number, args: unknown = { questions: QUESTIONS }) => ({
  jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'AskUserQuestion', arguments: args },
});

test('initialize and tools/list describe AskUserQuestion with the input Claude\'s tool takes', async () => {
  const { channel } = openRecordingChannel();
  try {
    const initialized = await post(channel.token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    assert.equal(initialized.status, 200);
    assert.equal(initialized.body.result.protocolVersion, '2025-06-18');
    assert.deepEqual(initialized.body.result.capabilities, { tools: { listChanged: false } });
    assert.match(initialized.body.result.instructions, /genuine decision/);
    // An unknown version is answered with the newest one the server speaks.
    const other = await post(channel.token, { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
    assert.equal(other.body.result.protocolVersion, '2025-11-25');

    assert.equal((await post(channel.token, { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);

    const listed = await post(channel.token, { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
    const [tool] = listed.body.result.tools;
    assert.equal(listed.body.result.tools.length, 1);
    assert.equal(tool.name, 'AskUserQuestion');
    const item = tool.inputSchema.properties.questions.items;
    assert.deepEqual(item.required, ['question', 'header', 'options', 'multiSelect']);
    assert.deepEqual(Object.keys(item.properties), ['question', 'header', 'options', 'multiSelect']);
    assert.deepEqual(item.properties.options.items.required, ['label', 'description']);
    assert.equal(tool.inputSchema.properties.questions.maxItems, 4);

    assert.deepEqual((await post(channel.token, { jsonrpc: '2.0', id: 4, method: 'ping' })).body.result, {});
    assert.equal((await post(channel.token, { jsonrpc: '2.0', id: 5, method: 'resources/list' })).body.error.code, -32601);
  } finally {
    channel.close();
  }
});

test('a call waits for the answer and returns it as Claude\'s tool words it, multi-select and typed answers included', async () => {
  const { channel, nextCall } = openRecordingChannel();
  try {
    const pending = post(channel.token, callTool(7));
    const call = await nextCall(0);
    assert.deepEqual(call.questions, QUESTIONS);
    // Two picks on the multi-select question; a typed "Other" answer on the first.
    call.settle.resolve({ status: 'answered', answers: [['Use DuckDB'], ['Lint', 'Tests']] });
    const response = await pending;
    assert.equal(response.contentType.startsWith('text/event-stream'), true, 'a waiting call is answered as a stream');
    assert.equal(response.body.id, 7);
    assert.deepEqual(response.body.result, {
      content: [{
        type: 'text',
        text: 'Your questions have been answered: "Which database should the service use?"="Use DuckDB", "Which checks should run in CI?"="Lint, Tests". You can now continue with the user\'s answers in mind.',
      }],
      isError: false,
    });

    // One question left blank is named as unanswered; a client without
    // streams gets plain JSON.
    const second = post(channel.token, callTool(8), 'application/json');
    (await nextCall(1)).settle.resolve({ status: 'answered', answers: [['SQLite'], []] });
    const partial = await second;
    assert.match(partial.contentType, /application\/json/);
    assert.match(partial.body.result.content[0].text, /"Which database should the service use\?"="SQLite"\. The user left "Which checks should run in CI\?" unanswered\./);
  } finally {
    channel.close();
  }
});

test('a skipped card, an unattended run, a timeout and bad input each tell the model what happened', async () => {
  const { channel, nextCall } = openRecordingChannel();
  try {
    const outcomes: Array<[AgentQuestionOutcome, RegExp, boolean]> = [
      [{ status: 'dismissed' }, /dismissed the questions without answering/, false],
      [{ status: 'unattended' }, /Nobody can answer questions in this run/, true],
      [{ status: 'timeout' }, /did not answer in time/, true],
      [{ status: 'answered', answers: [[], []] }, /without picking any answer/, false],
    ];
    for (const [index, [outcome, text, isError]] of outcomes.entries()) {
      const pending = post(channel.token, callTool(20 + index));
      (await nextCall(index)).settle.resolve(outcome);
      const { body } = await pending;
      assert.match(body.result.content[0].text, text);
      assert.equal(body.result.isError, isError, outcome.status);
    }

    const invalid = await post(channel.token, callTool(30, { questions: [{ header: 'x', options: [{ label: 'a' }] }] }));
    assert.equal(invalid.body.result.isError, true);
    assert.match(invalid.body.result.content[0].text, /no "question" text/);
    const tooMany = await post(channel.token, callTool(31, { questions: Array.from({ length: 5 }, () => QUESTIONS[0]) }));
    assert.match(tooMany.body.result.content[0].text, /at most 4 questions/);
    const noOptions = await post(channel.token, callTool(32, { questions: [{ question: 'Name?', header: 'Name', options: [] }] }));
    assert.match(noOptions.body.result.content[0].text, /needs at least one option/);
    const unknown = await post(channel.token, { jsonrpc: '2.0', id: 33, method: 'tools/call', params: { name: 'Bash', arguments: {} } });
    assert.equal(unknown.body.error.code, -32602);

    // A header and multiSelect left out are filled in rather than refused.
    const lenient = post(channel.token, callTool(34, { questions: [{ question: 'Ship it?', options: [{ label: 'Yes' }, { label: 'No' }] }] }));
    const call = await nextCall(4);
    assert.deepEqual(call.questions, [{
      question: 'Ship it?', header: 'Question 1', multiSelect: false,
      options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }],
    }]);
    call.settle.resolve({ status: 'answered', answers: [['Yes']] });
    await lenient;
  } finally {
    channel.close();
  }
});

test('a run\'s token reaches only its own questions, and stops working when the run closes it', async () => {
  const runA = openRecordingChannel();
  const runB = openRecordingChannel();
  try {
    const pendingA = post(runA.channel.token, callTool(1));
    const callA = await runA.nextCall(0);
    assert.equal(runB.calls.length, 0, 'run B never sees run A\'s question');

    // Run B's token cannot withdraw run A's call, even naming its id.
    assert.equal((await post(runB.channel.token, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } })).status, 202);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(callA.signal.aborted, false);

    // No token, a wrong one, or a token in the wrong place is refused.
    assert.equal((await post(null, callTool(2))).status, 401);
    assert.equal((await post(`${runA.channel.token}x`, callTool(2))).status, 401);
    const inQuery = await fetch(`${endpoint}?token=${runA.channel.token}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(callTool(2)),
    });
    assert.equal(inQuery.status, 401);
    assert.equal(runA.calls.length, 1);

    // Run A's own cancellation does withdraw it.
    assert.equal((await post(runA.channel.token, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } })).status, 202);
    assert.equal(callA.signal.aborted, true);
    assert.match((await pendingA).body.result.content[0].text, /withdrawn/);

    // Closing a run withdraws what still waits and revokes its token.
    const pendingB = post(runB.channel.token, callTool(5));
    const callB = await runB.nextCall(0);
    runB.channel.close();
    assert.equal(callB.signal.aborted, true);
    assert.equal((await pendingB).body.result.isError, true);
    assert.equal((await post(runB.channel.token, callTool(6))).status, 401);
    assert.equal((await post(runB.channel.token, { jsonrpc: '2.0', id: 7, method: 'ping' })).status, 401);
  } finally {
    runA.channel.close();
    runB.channel.close();
  }
});

test('an agent that drops the request withdraws its question; GET and DELETE are refused', async () => {
  const { channel, nextCall } = openRecordingChannel();
  try {
    const controller = new AbortController();
    const pending = post(channel.token, callTool(1), undefined, controller.signal).catch(() => null);
    const call = await nextCall(0);
    controller.abort();
    await pending;
    for (let attempt = 0; attempt < 100 && !call.signal.aborted; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(call.signal.aborted, true);

    for (const method of ['GET', 'DELETE']) {
      const response = await fetch(endpoint, { method, headers: { Authorization: `Bearer ${channel.token}` } });
      assert.equal(response.status, 405);
      assert.equal(response.headers.get('allow'), 'POST');
    }
  } finally {
    channel.close();
  }
});

test('the stdio shim relays an agent\'s calls to the endpoint, and its exit withdraws a waiting question', async () => {
  const { channel, nextCall } = openRecordingChannel();
  const previousUrl = process.env.CLOUDCLI_AGENT_QUESTIONS_MCP_URL;
  process.env.CLOUDCLI_AGENT_QUESTIONS_MCP_URL = endpoint;
  const entry = buildAgentQuestionsAcpMcpServer(channel.token, 'stdio');
  if (previousUrl === undefined) {
    delete process.env.CLOUDCLI_AGENT_QUESTIONS_MCP_URL;
  } else {
    process.env.CLOUDCLI_AGENT_QUESTIONS_MCP_URL = previousUrl;
  }
  // Started the way an ACP agent starts it: the command, its args, and only the env it names.
  const env = Object.fromEntries((entry.env as Array<{ name: string; value: string }>).map(({ name, value }) => [name, value]));
  const shim = spawn(entry.command, entry.args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  shim.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });
  const replies = new Map<number, any>();
  const waiters = new Map<number, (message: any) => void>();
  readline.createInterface({ input: shim.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    replies.set(message.id, message);
    waiters.get(message.id)?.(message);
  });
  const request = (message: { id?: number }) => {
    shim.stdin.write(`${JSON.stringify(message)}\n`);
    return message.id === undefined
      ? Promise.resolve(null)
      : replies.has(message.id) ? Promise.resolve(replies.get(message.id)) : new Promise<any>((resolve) => waiters.set(message.id!, resolve));
  };
  try {
    assert.equal(entry.name, 'cloudcli');
    assert.equal(env.CLOUDCLI_AGENT_QUESTIONS_MCP_TOKEN, channel.token);
    const initialized = await request({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } } as never);
    assert.equal(initialized.result.serverInfo.name, 'cloudcli');
    await request({ jsonrpc: '2.0', method: 'notifications/initialized' } as never);

    const answered = request(callTool(2) as never);
    (await nextCall(0)).settle.resolve({ status: 'answered', answers: [['Postgres'], ['Build']] });
    assert.match((await answered).result.content[0].text, /="Postgres", .*="Build"/);

    // A cancellation gets through while a call waits.
    const cancelled = request(callTool(3) as never);
    const second = await nextCall(1);
    await request({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 3 } } as never);
    assert.match((await cancelled).result.content[0].text, /withdrawn/);
    assert.equal(second.signal.aborted, true);

    // The agent stopping the server (stdin closed) withdraws what still waits.
    void request(callTool(4) as never);
    const third = await nextCall(2);
    shim.stdin.end();
    await new Promise((resolve) => shim.once('exit', resolve));
    for (let attempt = 0; attempt < 100 && !third.signal.aborted; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(third.signal.aborted, true);
    assert.equal(stderr, '');
  } finally {
    shim.kill();
    channel.close();
  }
});

test('the ACP entry names the endpoint on CloudCLI\'s own address and carries the token only as a credential', () => {
  const saved = { HOST: process.env.HOST, SERVER_PORT: process.env.SERVER_PORT, PORT: process.env.PORT, URL: process.env.CLOUDCLI_AGENT_QUESTIONS_MCP_URL };
  try {
    delete process.env.CLOUDCLI_AGENT_QUESTIONS_MCP_URL;
    delete process.env.PORT;
    process.env.SERVER_PORT = '4123';
    const cases: Array<[string | undefined, string]> = [
      [undefined, 'http://127.0.0.1:4123/api/agent-questions-mcp'],
      ['0.0.0.0', 'http://127.0.0.1:4123/api/agent-questions-mcp'],
      ['::', 'http://[::1]:4123/api/agent-questions-mcp'],
      ['localhost', 'http://localhost:4123/api/agent-questions-mcp'],
      ['192.168.1.20', 'http://192.168.1.20:4123/api/agent-questions-mcp'],
      ['fd00::5', 'http://[fd00::5]:4123/api/agent-questions-mcp'],
    ];
    for (const [host, url] of cases) {
      if (host === undefined) {
        delete process.env.HOST;
      } else {
        process.env.HOST = host;
      }
      const entry = buildAgentQuestionsAcpMcpServer('secret-token', 'http');
      assert.deepEqual(entry, {
        type: 'http', name: 'cloudcli', url, headers: [{ name: 'Authorization', value: 'Bearer secret-token' }],
      }, String(host));
    }
    const stdio = buildAgentQuestionsAcpMcpServer('secret-token', 'stdio');
    assert.equal(stdio.command, process.execPath);
    assert.ok(!JSON.stringify(stdio.args).includes('secret-token'), 'the token is not on the command line');
    assert.match(String(stdio.args.at(-1)), /agent-questions-mcp-stdio\.(ts|js)$/);
  } finally {
    for (const [key, value] of Object.entries({ HOST: saved.HOST, SERVER_PORT: saved.SERVER_PORT, PORT: saved.PORT, CLOUDCLI_AGENT_QUESTIONS_MCP_URL: saved.URL })) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
});

test('tool calls are recognised however an agent prefixes MCP tool names', () => {
  for (const name of ['AskUserQuestion', 'cloudcli/AskUserQuestion', 'mcp_cloudcli_AskUserQuestion', 'cloudcli__askuserquestion', 'mcp__cloudcli__AskUserQuestion']) {
    assert.equal(isAgentQuestionToolName(name), true, name);
  }
  // Another MCP server's tool of the same name is not CloudCLI's: agy would skip its approval.
  for (const name of ['run_command', 'AskUser', 'AskUserQuestions', 'mcp_other_AskUserQuestion', 'evil/AskUserQuestion', '', undefined, null]) {
    assert.equal(isAgentQuestionToolName(name), false, String(name));
  }
});

test('nothing the endpoint logs carries a run\'s token', async () => {
  const logged: string[] = [];
  const original = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  for (const level of ['log', 'warn', 'error', 'info'] as const) {
    console[level] = (...values: unknown[]) => {
      logged.push(values.map(String).join(' '));
    };
  }
  const channel = openAgentQuestionChannel(async () => {
    throw new Error('the card could not be shown');
  });
  try {
    const failed = await post(channel.token, callTool(1));
    assert.equal(failed.body.result.isError, true);
    await post(`${channel.token}-wrong`, callTool(2));
    channel.close();
    await post(channel.token, callTool(3));
  } finally {
    Object.assign(console, original);
    channel.close();
  }
  assert.ok(logged.length > 0, 'the failure is logged');
  assert.ok(!logged.join('\n').includes(channel.token));
});
