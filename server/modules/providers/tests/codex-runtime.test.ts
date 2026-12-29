import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { ProviderRuntimeContext } from '@/shared/index.js';

/**
 * The Codex runtime runs each turn on `codex app-server`. These run it
 * against a fake app-server (tests/fixtures/fake-codex-app-server.ts, the
 * shapes of the 0.177.4 protocol) installed through
 * `codexAppServer.resolveCommand`, so no real Codex binary or model is
 * involved: what the runtime sends is read back from the fake's log, and
 * what it shows the chat from the frames it writes.
 */

// Read when the runtime module loads, so set before importing it.
process.env.CODEX_TOOL_APPROVAL_TIMEOUT_MS = '0';
const { codexAppServer } = await import('@/modules/providers/list/codex/codex-app-server.client.js');
const {
  buildCodexDeveloperInstructions,
  codexRuntime,
  mapPermissionModeToCodexPolicy,
  readStreamableCodexReply,
  transformCodexPlanUpdate,
  transformCodexThreadItem,
  unwrapCodexShellCommand,
} = await import('@/modules/providers/list/codex/codex-runtime.provider.js');
const { CodexSessionsProvider } = await import('@/modules/providers/list/codex/codex-sessions.provider.js');

type Frame = Record<string, any>;

const FIXTURE_PATH = fileURLToPath(new URL('./fixtures/fake-codex-app-server.ts', import.meta.url));
const TSX_LOADER = import.meta.resolve('tsx/esm');
const sessionsProvider = new CodexSessionsProvider();
const originalResolveCommand = codexAppServer.resolveCommand;

let tempRoot = '';
let logCounter = 0;

before(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-runtime-'));
});

after(async () => {
  codexAppServer.resolveCommand = originalResolveCommand;
  await rm(tempRoot, { recursive: true, force: true });
});

/** Points the runtime at the fake app-server for one scenario; returns its log path. */
function useFakeAppServer(scenario: Record<string, unknown>): string {
  logCounter += 1;
  const logPath = path.join(tempRoot, `app-server-${logCounter}.log`);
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

function createContext(overrides: Partial<ProviderRuntimeContext> = {}): ProviderRuntimeContext {
  return {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => 'gpt-6.2-sol',
    getProviderModels: async () => ({
      OPTIONS: [{ value: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', effort: { default: 'low', values: [{ value: 'low' }, { value: 'high' }] } }],
      DEFAULT: 'gpt-6.2-sol',
    }),
    normalizeMessage: (raw, sessionId) => sessionsProvider.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
    ...overrides,
  };
}

function createWriter() {
  const frames: Frame[] = [];
  const sessionIds: string[] = [];
  return {
    frames,
    sessionIds,
    writer: {
      isWebSocketWriter: true,
      userId: null,
      send: (frame: unknown) => frames.push(frame as Frame),
      setSessionId: (id: string) => sessionIds.push(id),
    },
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

const item = (params: Record<string, unknown>) => ({ threadId: '$THREAD', turnId: '$TURN', ...params });

test('maps each permission mode onto Codex sandbox, approval policy, reviewer and collaboration mode', () => {
  assert.deepEqual(mapPermissionModeToCodexPolicy('default'), {
    sandbox: 'workspace-write', approvalPolicy: 'untrusted', approvalsReviewer: 'user', collaborationMode: null,
  });
  assert.deepEqual(mapPermissionModeToCodexPolicy('acceptEdits'), {
    sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'user', collaborationMode: null,
  });
  assert.deepEqual(mapPermissionModeToCodexPolicy('auto'), {
    sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', collaborationMode: null,
  });
  assert.deepEqual(mapPermissionModeToCodexPolicy('plan'), {
    sandbox: 'read-only', approvalPolicy: 'on-request', approvalsReviewer: 'user', collaborationMode: 'plan',
  });
  assert.deepEqual(mapPermissionModeToCodexPolicy('bypassPermissions'), {
    sandbox: 'danger-full-access', approvalPolicy: 'never', approvalsReviewer: 'user', collaborationMode: null,
  });
  assert.deepEqual(mapPermissionModeToCodexPolicy('unknown'), mapPermissionModeToCodexPolicy('default'));
  assert.deepEqual(mapPermissionModeToCodexPolicy(undefined), mapPermissionModeToCodexPolicy('default'));
});

for (const resumed of [false, true]) {
  for (const permissionMode of [undefined, 'default', 'acceptEdits', 'auto', 'bypassPermissions', 'plan']) {
    test(`Codex ${resumed ? 'resumes' : 'starts'} a thread with the mode's policy (${permissionMode ?? 'omitted'})`, async () => {
      const logPath = useFakeAppServer({ threadId: 'thread-new' });
      const { frames, sessionIds, writer } = createWriter();

      await codexRuntime.run('hey there', {
        sessionId: resumed ? 'app-session-resume' : undefined,
        permissionMode,
        effort: 'high',
        cwd: tempRoot,
      }, writer, createContext({ resolveProviderSessionId: () => (resumed ? 'thread-old' : null) }));

      const log = await readLog(logPath);
      const policy = mapPermissionModeToCodexPolicy(permissionMode);
      const [initialize] = requestsOf(log, 'initialize');
      assert.deepEqual(initialize.params.capabilities, { experimentalApi: true });

      const [threadRequest] = requestsOf(log, resumed ? 'thread/resume' : 'thread/start');
      assert.ok(threadRequest, 'the thread was started or resumed');
      assert.equal(requestsOf(log, resumed ? 'thread/start' : 'thread/resume').length, 0);
      if (resumed) {
        assert.equal(threadRequest.params.threadId, 'thread-old');
      }
      assert.equal(threadRequest.params.sandbox, policy.sandbox);
      assert.equal(threadRequest.params.approvalPolicy, policy.approvalPolicy);
      assert.equal(threadRequest.params.approvalsReviewer, policy.approvalsReviewer);
      assert.equal(threadRequest.params.model, 'gpt-6.2-sol');
      assert.equal(threadRequest.params.cwd, tempRoot);
      // Every mode lets the model ask the user, and tells it when to.
      assert.deepEqual(threadRequest.params.config, { 'features.default_mode_request_user_input': true });
      assert.match(threadRequest.params.developerInstructions, /`request_user_input`.*genuine decision/s);

      const [turnStart] = requestsOf(log, 'turn/start');
      assert.deepEqual(turnStart.params.input, [{ type: 'text', text: 'hey there', text_elements: [] }]);
      assert.equal(turnStart.params.threadId, resumed ? 'thread-old' : 'thread-new');
      assert.equal(turnStart.params.effort, 'high');
      assert.equal(turnStart.params.approvalPolicy, policy.approvalPolicy);
      if (policy.collaborationMode) {
        assert.deepEqual(turnStart.params.collaborationMode, {
          mode: 'plan',
          settings: { model: 'gpt-6.2-sol', reasoning_effort: 'high', developer_instructions: null },
        });
      } else {
        assert.equal(turnStart.params.collaborationMode, undefined);
      }

      assert.ok(frames.some((frame) => frame.kind === 'complete' && frame.exitCode === 0));
      assert.ok(!frames.some((frame) => frame.kind === 'error'));
      if (resumed) {
        assert.deepEqual(sessionIds, []);
        assert.ok(!frames.some((frame) => frame.kind === 'session_created'));
      } else {
        assert.deepEqual(sessionIds, ['thread-new']);
        assert.ok(frames.some((frame) => frame.kind === 'session_created' && frame.newSessionId === 'thread-new'));
      }
    });
  }
}

test('"Skip permission prompts" runs a Codex turn with the bypass policy, except in plan mode', async () => {
  // Settings -> Agents -> Codex -> Permissions; sent as toolsSettings like Claude Code's switch.
  for (const [permissionMode, expected] of [['default', 'bypassPermissions'], ['acceptEdits', 'bypassPermissions'], ['plan', 'plan']] as const) {
    const logPath = useFakeAppServer({ threadId: 'thread-skip' });
    const { writer } = createWriter();
    await codexRuntime.run('go', {
      permissionMode,
      toolsSettings: { skipPermissions: true },
      cwd: tempRoot,
    }, writer, createContext());

    const [threadStart] = requestsOf(await readLog(logPath), 'thread/start');
    const policy = mapPermissionModeToCodexPolicy(expected);
    assert.equal(threadStart.params.approvalPolicy, policy.approvalPolicy, permissionMode);
    assert.equal(threadStart.params.sandbox, policy.sandbox, permissionMode);
  }
});

test('Codex threads are left to the app-server\'s own session source, which the Codex IDE extension lists', async () => {
  // `codex app-server` records every thread it starts as `source: "vscode"` and
  // has no parameter to record another, so Settings shows the IDE listing as
  // always on for Codex. The runtime must not try to pass one.
  const logPath = useFakeAppServer({ threadId: 'thread-source' });
  const { writer } = createWriter();
  await codexRuntime.run('go', { cwd: tempRoot }, writer, createContext());

  const log = await readLog(logPath);
  const [initialize] = requestsOf(log, 'initialize');
  const [threadStart] = requestsOf(log, 'thread/start');
  assert.equal(initialize.params.clientInfo.name, 'cloudcli');
  for (const key of ['threadSource', 'sessionSource', 'source']) {
    assert.equal(threadStart.params[key], undefined, key);
  }
});

test('the first turn after plan mode switches the thread back to Codex\'s default mode', async () => {
  const logPath = useFakeAppServer({ resumedCollaborationMode: 'plan' });
  await codexRuntime.run('now build it', { sessionId: 'app-after-plan', permissionMode: 'acceptEdits', cwd: tempRoot }, createWriter().writer,
    createContext({ resolveProviderSessionId: () => 'thread-planned', resolveResumeModel: async () => undefined }));

  const [turnStart] = requestsOf(await readLog(logPath), 'turn/start');
  assert.deepEqual(turnStart.params.collaborationMode, {
    mode: 'default',
    settings: { model: 'fake-default-model', reasoning_effort: null, developer_instructions: null },
  });
});

for (const command of ['', '  \n\t']) {
  test(`Codex supplies a prompt for an image-only turn (${JSON.stringify(command)})`, async () => {
    const logPath = useFakeAppServer({});
    const imagePath = path.join(process.cwd(), 'public', 'favicon.png');
    await codexRuntime.run(command, {
      cwd: process.cwd(),
      images: [{ path: imagePath, mimeType: 'image/png' }],
    }, createWriter().writer, createContext());

    const [turnStart] = requestsOf(await readLog(logPath), 'turn/start');
    assert.deepEqual(turnStart.params.input, [
      { type: 'text', text: 'Please analyze the attached image(s).', text_elements: [] },
      { type: 'localImage', path: imagePath },
    ]);
  });
}

test('Codex streams items, plan, command output and token usage into chat messages', async () => {
  const command = { type: 'commandExecution', id: 'cmd-1', command: 'npm test', cwd: '/p', processId: null, source: 'agent', status: 'inProgress', commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null, pluginId: null, scriptPath: null };
  useFakeAppServer({
    steps: [
      { type: 'notify', method: 'item/started', params: item({ item: { type: 'userMessage', id: 'u-1', clientId: null, content: [] }, startedAtMs: 0 }) },
      { type: 'notify', method: 'item/completed', params: item({ item: { type: 'reasoning', id: 'r-1', summary: ['Thinking about tests'], content: [] } }) },
      { type: 'notify', method: 'item/started', params: item({ item: command, startedAtMs: 0 }) },
      { type: 'notify', method: 'item/commandExecution/outputDelta', params: item({ itemId: 'cmd-1', delta: 'ok 1\n' }) },
      { type: 'notify', method: 'item/completed', params: item({ item: { ...command, status: 'completed', aggregatedOutput: 'ok 1\nok 2\n', exitCode: 0 } }) },
      { type: 'notify', method: 'item/completed', params: item({ item: { type: 'fileChange', id: 'fc-1', status: 'completed', changes: [{ path: '/p/a.ts', kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-old\n+new\n' }, { path: '/p/b.ts', kind: { type: 'add' }, diff: 'created\n' }] } }) },
      { type: 'notify', method: 'item/completed', params: item({ item: { type: 'mcpToolCall', id: 'mcp-1', server: 'docs', tool: 'search', status: 'completed', arguments: { q: 'x' }, result: { content: [{ type: 'text', text: 'hit' }], structuredContent: null, _meta: null }, error: null } }) },
      { type: 'notify', method: 'item/completed', params: item({ item: { type: 'webSearch', id: 'ws-1', query: 'codex app-server', action: null, results: null } }) },
      { type: 'notify', method: 'turn/plan/updated', params: item({ explanation: null, plan: [{ step: 'Read', status: 'completed' }, { step: 'Write', status: 'inProgress' }] }) },
      { type: 'notify', method: 'thread/tokenUsage/updated', params: item({ tokenUsage: { total: { totalTokens: 1500, inputTokens: 1200, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 300, reasoningOutputTokens: 0 }, last: { totalTokens: 1500, inputTokens: 1200, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 300, reasoningOutputTokens: 0 }, modelContextWindow: 258400 } }) },
      // Another thread (a sub-agent) on the same connection is not this chat's.
      { type: 'notify', method: 'item/completed', params: { threadId: 'thread-sub', turnId: 't', item: { type: 'agentMessage', id: 'sub', text: 'NOT THIS THREAD' } } },
      { type: 'notify', method: 'item/completed', params: item({ item: { type: 'agentMessage', id: 'msg-1', text: 'All tests pass.', phase: 'final_answer', memoryCitation: null, delivery: null, questions: null, moderation: null } }) },
      { type: 'complete' },
    ],
  });
  const { frames, writer } = createWriter();
  await codexRuntime.run('run the tests', { sessionId: 'app-stream', cwd: tempRoot }, writer, createContext());

  assert.ok(!frames.some((frame) => frame.content === 'NOT THIS THREAD'));
  assert.ok(!frames.some((frame) => frame.kind === 'text' && frame.role === 'user'), 'the prompt is not echoed back');
  assert.equal(frames.find((frame) => frame.kind === 'thinking')?.content, 'Thinking about tests');

  const bashRows = frames.filter((frame) => frame.kind === 'tool_use' && frame.toolName === 'Bash');
  assert.ok(bashRows.length >= 2, 'the command shows while it runs and when it ends');
  assert.ok(bashRows.every((frame) => frame.id === 'cmd-1'), 'one row, updated in place');
  assert.equal(bashRows[0].status, 'in_progress');
  const results = frames.filter((frame) => frame.kind === 'tool_result' && frame.toolId === 'cmd-1');
  assert.equal(results.at(-1)?.content, 'ok 1\nok 2\n');
  assert.equal(results.at(-1)?.isError, false);

  const edit = frames.find((frame) => frame.kind === 'tool_use' && frame.toolName === 'Edit');
  assert.deepEqual(edit?.toolInput, { file_path: '/p/a.ts', old_string: 'old', new_string: 'new' });
  const write = frames.find((frame) => frame.kind === 'tool_use' && frame.toolName === 'Write');
  assert.deepEqual(write?.toolInput, { file_path: '/p/b.ts', old_string: '', new_string: 'created\n' });

  assert.ok(frames.some((frame) => frame.kind === 'tool_use' && frame.toolName === 'mcp__docs__search'));
  assert.deepEqual(frames.find((frame) => frame.toolName === 'WebSearch')?.toolInput, { query: 'codex app-server' });
  assert.deepEqual(frames.find((frame) => frame.toolName === 'TodoWrite')?.toolInput, {
    todos: [{ content: 'Read', status: 'completed' }, { content: 'Write', status: 'in_progress' }],
  });

  const budget = frames.find((frame) => frame.kind === 'status' && frame.text === 'token_budget');
  assert.deepEqual(budget?.tokenBudget, {
    used: 1500, total: 258400, inputTokens: 1200, outputTokens: 300, cacheReadTokens: 0, cacheCreationTokens: 0, cacheTokens: 0, breakdown: { input: 1200, output: 300 },
  });

  const reply = frames.find((frame) => frame.kind === 'text' && frame.role === 'assistant');
  assert.equal(reply?.content, 'All tests pass.');
  assert.ok(frames.indexOf(reply!) < frames.findIndex((frame) => frame.kind === 'complete'));
});

const agentMessage = (id: string, text: string) => ({ type: 'agentMessage', id, text, phase: 'final_answer', memoryCitation: null, delivery: null, questions: null, moderation: null });
const agentDelta = (itemId: string, delta: string) => ({ type: 'notify', method: 'item/agentMessage/delta', params: item({ itemId, delta }) });
/** The frames a reply is made of, in order: `kind:content`, the stream's final row starred. */
const replyFrames = (frames: Frame[]) => frames
  .filter((frame) => ['stream_delta', 'stream_end', 'text', 'tool_use', 'complete'].includes(frame.kind))
  .map((frame) => (frame.kind === 'text' || frame.kind === 'stream_delta' ? `${frame.kind}${frame.streamed ? '*' : ''}:${frame.content}` : frame.kind));

test('a Codex reply streams while it is written and ends with its whole row, flagged as the stream\'s', async () => {
  useFakeAppServer({
    steps: [
      { type: 'notify', method: 'item/started', params: item({ item: agentMessage('msg-1', ''), startedAtMs: 0 }) },
      agentDelta('msg-1', 'All '),
      agentDelta('msg-1', 'tests '),
      { type: 'pause', ms: 150 },
      agentDelta('msg-1', 'pass.'),
      // A sub-agent's thread streams on the same connection.
      { type: 'notify', method: 'item/agentMessage/delta', params: { threadId: 'thread-sub', turnId: 't', itemId: 'sub', delta: 'NOT THIS THREAD' } },
      { type: 'notify', method: 'item/completed', params: item({ item: agentMessage('msg-1', 'All tests pass.') }) },
      { type: 'complete' },
    ],
  });
  const { frames, writer } = createWriter();
  await codexRuntime.run('run the tests', { sessionId: 'app-reply-stream', cwd: tempRoot }, writer, createContext());

  assert.ok(!frames.some((frame) => String(frame.content).includes('NOT THIS THREAD')));
  const deltas = frames.filter((frame) => frame.kind === 'stream_delta');
  assert.equal(deltas.length, 1, 'the tokens before the pause are gathered into one frame; the row carries the rest');
  assert.equal(deltas[0].content, 'All tests ');
  assert.ok('All tests pass.'.startsWith(deltas.map((frame) => frame.content).join('')));
  assert.deepEqual(replyFrames(frames).slice(deltas.length), ['text*:All tests pass.', 'stream_end', 'complete']);
  assert.equal(frames.find((frame) => frame.kind === 'text')?.id, 'msg-1', 'the final row keeps the item id history reads it back with');
});

test('a Codex plan and a memory citation never stream as raw tags', async () => {
  const cited = 'Use pnpm.\n\n<oai-mem-citation>\n<citation_entries>\nMEMORY.md:1-2|note=[tooling]\n</citation_entries>\n</oai-mem-citation>';
  useFakeAppServer({
    steps: [
      agentDelta('plan-msg', '<proposed'),
      agentDelta('plan-msg', '_plan>\n1. Ship it\n</proposed_plan>'),
      { type: 'notify', method: 'item/completed', params: item({ item: agentMessage('plan-msg', '<proposed_plan>\n1. Ship it\n</proposed_plan>') }) },
      agentDelta('cited-msg', 'Use pnpm.\n\n<oai-mem'),
      { type: 'pause', ms: 150 },
      agentDelta('cited-msg', cited.slice('Use pnpm.\n\n<oai-mem'.length)),
      { type: 'notify', method: 'item/completed', params: item({ item: agentMessage('cited-msg', cited) }) },
      { type: 'complete' },
    ],
  });
  const { frames, writer } = createWriter();
  await codexRuntime.run('plan it', { sessionId: 'app-reply-tags', cwd: tempRoot }, writer, createContext());

  const streamed = frames.filter((frame) => frame.kind === 'stream_delta').map((frame) => frame.content).join('');
  assert.equal(streamed.trim(), 'Use pnpm.', 'only prose streams');
  const plan = frames.find((frame) => frame.kind === 'tool_use' && frame.toolName === 'ExitPlanMode');
  assert.ok(plan && !plan.streamed, 'a plan that streamed nothing is sent as usual');
  const reply = frames.find((frame) => frame.kind === 'text' && frame.role === 'assistant');
  assert.equal(reply?.content, 'Use pnpm.');
  assert.equal(reply?.streamed, true);
  assert.deepEqual(reply?.memoryCitations, [{ source: 'MEMORY.md:1-2', note: 'tooling' }]);
});

test('how much of a Codex reply in progress may be shown', () => {
  assert.equal(readStreamableCodexReply('Plain text so far'), 'Plain text so far');
  assert.equal(readStreamableCodexReply('<'), '', 'may still become a plan');
  assert.equal(readStreamableCodexReply('  <proposed_plan>\n1.'), '');
  assert.equal(readStreamableCodexReply('<p>html</p>'), '<p>html</p>');
  assert.equal(readStreamableCodexReply('Done. <oai-'), 'Done. ');
  assert.equal(readStreamableCodexReply('Done. <oai-mem-citation><citation'), 'Done. ');
  assert.equal(readStreamableCodexReply('a < b and c'), 'a < b and c');
});

test('a failed Codex turn shows its error once and completes with exit code 1', async () => {
  useFakeAppServer({ steps: [{ type: 'complete', status: 'failed', error: 'model overloaded' }] });
  const { frames, writer } = createWriter();
  await codexRuntime.run('hello', { sessionId: 'app-failed', cwd: tempRoot }, writer, createContext()).catch(() => {});

  assert.deepEqual(frames.filter((frame) => frame.kind === 'error').map((frame) => frame.content), ['model overloaded']);
  assert.ok(frames.some((frame) => frame.kind === 'complete' && frame.exitCode === 1));
});

test('a Codex thread that cannot start is reported as an error', async () => {
  useFakeAppServer({ threadError: 'Not signed in' });
  const { frames, writer } = createWriter();
  await codexRuntime.run('hello', { sessionId: 'app-no-thread', cwd: tempRoot }, writer, createContext()).catch(() => {});

  assert.ok(frames.some((frame) => frame.kind === 'error' && /Not signed in/.test(frame.content)));
  assert.ok(frames.some((frame) => frame.kind === 'complete' && frame.exitCode === 1));
});

test('a command approval reaches the chat and its answer reaches Codex', async () => {
  const logPath = useFakeAppServer({
    steps: [
      { type: 'request', id: 'approval-1', method: 'item/commandExecution/requestApproval', params: item({ kind: 'command', itemId: 'cmd-1', startedAtMs: 0, environmentId: null, command: 'rm -rf build', cwd: '/p', reason: 'Clean the build' }) },
      { type: 'request', id: 'approval-2', method: 'item/commandExecution/requestApproval', params: item({ kind: 'command', itemId: 'cmd-2', startedAtMs: 0, environmentId: null, command: 'git push', cwd: '/p', proposedExecpolicyAmendment: ['git', 'push'] }) },
      { type: 'request', id: 'approval-3', method: 'item/commandExecution/requestApproval', params: item({ kind: 'command', itemId: 'cmd-3', startedAtMs: 0, environmentId: null, command: 'curl example.com', cwd: '/p' }) },
      { type: 'complete' },
    ],
  });
  const { frames, writer } = createWriter();
  const run = codexRuntime.run('clean up', { sessionId: 'app-approval', cwd: tempRoot }, writer, createContext());

  const nextRequest = async (index: number) => {
    await waitFor(() => frames.filter((frame) => frame.kind === 'permission_request').length > index, `approval ${index + 1}`);
    return frames.filter((frame) => frame.kind === 'permission_request')[index];
  };

  const first = await nextRequest(0);
  assert.equal(first.toolName, 'Bash');
  assert.deepEqual(first.input, { command: 'rm -rf build', cwd: '/p', description: 'Clean the build' });
  assert.deepEqual(first.context, { patterns: ['rm -rf build'], always: ['rm -rf build'] });
  assert.deepEqual(codexRuntime.permissions.listPending('app-approval').map((prompt: any) => prompt.requestId), [first.requestId]);
  codexRuntime.permissions.resolve(first.requestId, { allow: true });

  // "Always allow" uses Codex's own exec-policy rule when it offers one.
  const second = await nextRequest(1);
  assert.deepEqual(second.context, { patterns: ['git push'], always: ['git push …'] });
  codexRuntime.permissions.resolve(second.requestId, { allow: true, rememberEntry: 'always' });

  const third = await nextRequest(2);
  codexRuntime.permissions.resolve(third.requestId, { allow: false, message: 'no' });
  await run;

  const answers = Object.fromEntries((await readLog(logPath)).filter((line) => !line.method).map((line) => [line.id, line.result]));
  assert.deepEqual(answers['approval-1'], { decision: 'accept' });
  assert.deepEqual(answers['approval-2'], { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['git', 'push'] } } });
  assert.deepEqual(answers['approval-3'], { decision: 'decline' });
  assert.equal(frames.filter((frame) => frame.kind === 'permission_resolved').length, 3);
  assert.deepEqual(codexRuntime.permissions.listPending('app-approval'), []);
});

test('"Always allow" on a command or a file is remembered for the rest of the chat', async () => {
  const fileChange = { type: 'fileChange', id: 'fc-1', status: 'inProgress', changes: [{ path: '/p/a.ts', kind: { type: 'update', move_path: null }, diff: '-a\n+b\n' }] };
  const scenario = {
    steps: [
      { type: 'notify', method: 'item/started', params: item({ item: fileChange, startedAtMs: 0 }) },
      { type: 'request', id: 'file-1', method: 'item/fileChange/requestApproval', params: item({ itemId: 'fc-1', startedAtMs: 0, reason: null }) },
      { type: 'request', id: 'cmd-1', method: 'item/commandExecution/requestApproval', params: item({ kind: 'command', itemId: 'c-1', startedAtMs: 0, environmentId: null, command: 'make lint', cwd: '/p' }) },
      { type: 'complete' },
    ],
  };
  const firstLog = useFakeAppServer(scenario);
  const first = createWriter();
  const firstRun = codexRuntime.run('edit', { sessionId: 'app-remember', cwd: tempRoot }, first.writer, createContext());

  await waitFor(() => first.frames.some((frame) => frame.kind === 'permission_request'), 'file approval');
  const fileRequest = first.frames.find((frame) => frame.kind === 'permission_request');
  assert.equal(fileRequest?.toolName, 'Edit');
  assert.deepEqual(fileRequest?.context, { patterns: ['/p/a.ts'], always: ['/p/a.ts'] });
  assert.equal(fileRequest?.input.file_path, '/p/a.ts');
  codexRuntime.permissions.resolve(fileRequest!.requestId, { allow: true, rememberEntry: 'always' });

  await waitFor(() => first.frames.filter((frame) => frame.kind === 'permission_request').length === 2, 'command approval');
  const commandRequest = first.frames.filter((frame) => frame.kind === 'permission_request')[1];
  codexRuntime.permissions.resolve(commandRequest.requestId, { allow: true, rememberEntry: 'always' });
  await firstRun;
  const firstAnswers = (await readLog(firstLog)).filter((line) => !line.method).map((line) => line.result.decision);
  assert.deepEqual(firstAnswers, ['accept', 'acceptForSession']);

  // A later turn of the same chat is not asked again for either.
  const secondLog = useFakeAppServer(scenario);
  const second = createWriter();
  await codexRuntime.run('edit again', { sessionId: 'app-remember', cwd: tempRoot }, second.writer, createContext());
  assert.ok(!second.frames.some((frame) => frame.kind === 'permission_request'));
  const secondAnswers = (await readLog(secondLog)).filter((line) => !line.method).map((line) => line.result.decision);
  assert.deepEqual(secondAnswers, ['accept', 'accept']);
});

/**
 * Answers each approval the run raises as `decide` says, as the chat would,
 * and returns the prompts it was shown, in order.
 */
function answerPrompts(frames: Frame[], decide: (prompt: Frame) => { allow: boolean; rememberEntry?: string }) {
  const asked: Frame[] = [];
  const timer = setInterval(() => {
    for (const frame of frames) {
      if (frame.kind === 'permission_request' && !asked.includes(frame)) {
        asked.push(frame);
        codexRuntime.permissions.resolve(frame.requestId, decide(frame));
      }
    }
  }, 10);
  return { asked, stop: () => clearInterval(timer) };
}

test('a command allowed always is still asked about when Codex wants network access for it', async () => {
  const commandRequest = (id: string, network?: Record<string, unknown>) => ({
    type: 'request', id, method: 'item/commandExecution/requestApproval',
    params: item({
      kind: 'command', itemId: `c-${id}`, startedAtMs: 0, environmentId: null, command: 'npm install', cwd: '/p',
      ...(network ? { networkApprovalContext: network } : {}),
    }),
  });
  const logPath = useFakeAppServer({
    steps: [
      commandRequest('plain'),
      // The same command again, now reaching out to a host: a new question.
      commandRequest('net-a', { host: 'registry.example.com', protocol: 'https' }),
      // That host was allowed always: not asked again.
      commandRequest('net-a-again', { host: 'registry.example.com', protocol: 'https' }),
      // Another host is its own question.
      commandRequest('net-b', { host: 'evil.example.net', protocol: 'https' }),
      { type: 'complete' },
    ],
  });
  const { frames, writer } = createWriter();
  const answers = answerPrompts(frames, (prompt) => (
    prompt.input.host === 'evil.example.net' ? { allow: false } : { allow: true, rememberEntry: 'always' }
  ));
  try {
    await codexRuntime.run('install', { sessionId: 'app-network', cwd: tempRoot }, writer, createContext());
  } finally {
    answers.stop();
  }

  assert.deepEqual(answers.asked.map((prompt) => [prompt.toolName, prompt.input.host ?? null]), [
    ['Bash', null],
    ['Network', 'registry.example.com'],
    ['Network', 'evil.example.net'],
  ]);
  const decisions = Object.fromEntries((await readLog(logPath)).filter((line) => !line.method).map((line) => [line.id, line.result.decision]));
  assert.deepEqual(decisions, {
    plain: 'acceptForSession',
    'net-a': 'acceptForSession',
    'net-a-again': 'accept',
    'net-b': 'decline',
  });
});

test('a running command\'s streamed output is capped to its tail; the final result is whole', async () => {
  const command = { type: 'commandExecution', id: 'cmd-big', command: 'yes', cwd: '/p', processId: null, source: 'agent', status: 'inProgress', commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null, pluginId: null, scriptPath: null };
  // Past the 40 000-character cap; kept small enough for the scenario to fit in one environment variable.
  const finalOutput = `${'y\n'.repeat(21_000)}done\n`;
  useFakeAppServer({
    steps: [
      { type: 'notify', method: 'item/started', params: item({ item: command, startedAtMs: 0 }) },
      { type: 'notify', method: 'item/commandExecution/outputDelta', params: item({ itemId: 'cmd-big', delta: `${'y\n'.repeat(21_000)}TAIL` }) },
      { type: 'notify', method: 'item/completed', params: item({ item: { ...command, status: 'completed', aggregatedOutput: finalOutput, exitCode: 0 } }) },
      { type: 'complete' },
    ],
  });
  const { frames, writer } = createWriter();
  await codexRuntime.run('spam', { sessionId: 'app-big-output', cwd: tempRoot }, writer, createContext());

  const results = frames.filter((frame) => frame.kind === 'tool_result' && frame.toolId === 'cmd-big');
  assert.ok(results.length >= 2, 'a live result and the final one');
  const live = results[0];
  assert.ok(live.content.length <= 41_000, `the live output is capped (was ${live.content.length} characters)`);
  assert.ok(live.content.endsWith('TAIL'), 'the newest output is what is kept');
  assert.match(live.content, /^… \d+ earlier characters trimmed\n/);
  assert.equal(results.at(-1)?.content, finalOutput, 'the final result is not trimmed');
});

test('a Codex run that fails rejects after reporting the error and completing, once each', async () => {
  for (const scenario of [
    { threadError: 'Not signed in' },
    { steps: [{ type: 'complete', status: 'failed', error: 'model overloaded' }] },
  ]) {
    useFakeAppServer(scenario);
    const { frames, writer } = createWriter();
    await assert.rejects(
      codexRuntime.run('hello', { sessionId: 'app-rejects', cwd: tempRoot }, writer, createContext()),
      /Not signed in|model overloaded/,
    );
    assert.equal(frames.filter((frame) => frame.kind === 'error').length, 1);
    assert.equal(frames.filter((frame) => frame.kind === 'complete').length, 1);
    assert.equal(frames.find((frame) => frame.kind === 'complete')?.exitCode, 1);
  }
});

test('a Codex run whose model lookup fails shows the error before completing', async () => {
  const logPath = useFakeAppServer({});
  const { frames, writer } = createWriter();
  await assert.rejects(codexRuntime.run('hello', { sessionId: 'app-model-lookup', cwd: tempRoot }, writer, createContext({
    getProviderModels: async () => { throw new Error('model catalog unavailable'); },
  })), /model catalog unavailable/);

  assert.deepEqual(frames.map((frame) => frame.kind), ['error', 'complete']);
  assert.match(frames[0].content, /model catalog unavailable/);
  assert.equal(frames[1].exitCode, 1);
  assert.deepEqual(await readLog(logPath), [], 'no app-server was started');
});

test('a notification handler that throws is logged, not raised, and the connection keeps going', async () => {
  useFakeAppServer({ threadId: 'thread-throwing' });
  const originalError = console.error;
  const logged: unknown[][] = [];
  console.error = (...args: unknown[]) => { logged.push(args); };
  const seen: string[] = [];
  try {
    await codexAppServer.connect(async ({ call, onNotification }) => {
      onNotification(() => { throw new Error('handler bug'); });
      onNotification((method) => { seen.push(method); });
      await call('thread/start', {});
      // `thread/started` arrives after the reply; the next call's round trip
      // gives it time to be handled.
      await call('model/list', {});
    });
  } finally {
    console.error = originalError;
  }

  assert.ok(seen.includes('thread/started'), 'the other handlers still ran');
  assert.ok(logged.some((args) => args.some((arg) => arg instanceof Error && arg.message === 'handler bug')));
});

test('an unanswered approval is withdrawn from the chat when Codex resolves it', async () => {
  useFakeAppServer({
    steps: [
      // Codex asks, then withdraws the request itself (its reviewer answered,
      // or the turn moved on) before the chat has answered.
      { type: 'request', id: 'w-1', noWait: true, method: 'item/fileChange/requestApproval', params: item({ itemId: 'fc', startedAtMs: 0, reason: 'write outside the workspace', grantRoot: '/etc' }) },
      { type: 'waitFor', method: 'initialized' },
      { type: 'notify', method: 'serverRequest/resolved', params: { threadId: '$THREAD', requestId: 'w-1' } },
      { type: 'complete' },
    ],
  });
  const { frames, writer } = createWriter();
  await codexRuntime.run('hello', { sessionId: 'app-withdrawn', cwd: tempRoot }, writer, createContext());

  const request = frames.find((frame) => frame.kind === 'permission_request');
  assert.equal(request?.toolName, 'Edit');
  assert.deepEqual(request?.context, { patterns: ['/etc'], always: ['/etc'] });
  assert.ok(frames.some((frame) => frame.kind === 'permission_cancelled' && frame.requestId === request?.requestId && frame.reason === 'resolved'));
  assert.deepEqual(codexRuntime.permissions.listPending('app-withdrawn'), []);
});

test('bypassPermissions answers approvals without asking, and still asks the user its questions', async () => {
  const logPath = useFakeAppServer({
    steps: [
      { type: 'request', id: 'cmd', method: 'item/commandExecution/requestApproval', params: item({ kind: 'command', itemId: 'c', startedAtMs: 0, environmentId: null, command: 'ls' }) },
      { type: 'request', id: 'question', method: 'item/tool/requestUserInput', params: item({ itemId: 'q', isBlocking: false, autoResolutionMs: null, questions: [{ id: 'q1', header: 'Scope', question: 'Which?', isOther: true, isSecret: false, options: [{ label: 'All', description: '' }] }] }) },
      { type: 'complete' },
    ],
  });
  const { frames, writer } = createWriter();
  const run = codexRuntime.run('go', { sessionId: 'app-bypass', permissionMode: 'bypassPermissions', cwd: tempRoot }, writer, createContext());

  await waitFor(() => frames.some((frame) => frame.kind === 'permission_request'), 'question');
  const requests = frames.filter((frame) => frame.kind === 'permission_request');
  assert.deepEqual(requests.map((frame) => frame.toolName), ['AskUserQuestion'], 'only the question is shown');
  codexRuntime.permissions.resolve(requests[0].requestId, { allow: true, updatedInput: { answers: [['All']] } });
  await run;

  const answers = Object.fromEntries((await readLog(logPath)).filter((line) => !line.method).map((line) => [line.id, line.result]));
  assert.deepEqual(answers.cmd, { decision: 'accept' });
  assert.deepEqual(answers.question, { answers: { q1: { answers: ['All'] } } });
});

test('a default-mode question (request_user_input with Codex\'s feature on) round-trips, typed "Other" answers included', async () => {
  const logPath = useFakeAppServer({
    userDeveloperInstructions: 'Always answer in British English.',
    steps: [
      // The shape Codex 0.177.4 sends outside plan mode (recorded against the real binary).
      { type: 'request', id: 'question', method: 'item/tool/requestUserInput', params: item({
        itemId: 'call_1', isBlocking: false, autoResolutionMs: null,
        questions: [
          { id: 'colour', header: 'Colour', question: 'Favourite colour?', isOther: true, isSecret: false, options: [{ label: 'Blue (Recommended)', description: 'b' }, { label: 'Red', description: 'r' }] },
          { id: 'size', header: 'Size', question: 'Which size?', isOther: true, isSecret: false, options: [{ label: 'S', description: '' }, { label: 'M', description: '' }] },
        ],
      }) },
      { type: 'complete' },
    ],
  });
  const { frames, writer } = createWriter();
  const run = codexRuntime.run('pick for me', { sessionId: 'app-default-question', permissionMode: 'default', cwd: tempRoot }, writer, createContext());

  await waitFor(() => frames.some((frame) => frame.kind === 'permission_request'), 'question');
  const question = frames.find((frame) => frame.kind === 'permission_request');
  assert.equal(question?.toolName, 'AskUserQuestion');
  // Listed under the app session, where a refreshed tab looks for it.
  assert.equal(codexRuntime.permissions.listPending('app-default-question')[0]?.requestId, question?.requestId);
  assert.deepEqual(question?.input.questions.map((entry: Frame) => [entry.header, entry.multiSelect, entry.custom]), [['Colour', false, undefined], ['Size', false, undefined]]);
  // The card's "Other" box: the typed text is the answer.
  codexRuntime.permissions.resolve(question!.requestId, { allow: true, updatedInput: { answers: [['Teal'], ['M']] } });
  await run;

  const log = await readLog(logPath);
  assert.deepEqual(log.find((line) => line.id === 'question' && !line.method)?.result, {
    answers: { colour: { answers: ['Teal'] }, size: { answers: ['M'] } },
  });
  assert.ok(frames.some((frame) => frame.kind === 'permission_resolved' && frame.requestId === question!.requestId));
  // The user's own developer instructions are kept, CloudCLI's follow them.
  const [threadStart] = requestsOf(log, 'thread/start');
  assert.equal(threadStart.params.developerInstructions, buildCodexDeveloperInstructions('Always answer in British English.'));
  assert.match(threadStart.params.developerInstructions, /^Always answer in British English\.\n\nCloudCLI shows the `request_user_input` tool/);
  assert.deepEqual(requestsOf(log, 'config/read')[0].params, { cwd: tempRoot, includeLayers: false });
});

test('developer instructions are CloudCLI\'s alone when the user has none or the config cannot be read', async () => {
  assert.equal(buildCodexDeveloperInstructions(null), buildCodexDeveloperInstructions('   '));
  for (const userDeveloperInstructions of [undefined, 'fail']) {
    const logPath = useFakeAppServer({ userDeveloperInstructions });
    const { frames, writer } = createWriter();
    await codexRuntime.run('go', { cwd: tempRoot }, writer, createContext());
    const [threadStart] = requestsOf(await readLog(logPath), 'thread/start');
    assert.equal(threadStart.params.developerInstructions, buildCodexDeveloperInstructions(null), String(userDeveloperInstructions));
    assert.ok(frames.some((frame) => frame.kind === 'complete' && frame.exitCode === 0));
  }
});

test('an unattended run answers a question at once with no answers, showing nothing', async () => {
  const logPath = useFakeAppServer({
    steps: [
      { type: 'request', id: 'question', method: 'item/tool/requestUserInput', params: item({ itemId: 'q', isBlocking: false, autoResolutionMs: null, questions: [{ id: 'q1', header: 'Scope', question: 'Which?', isOther: true, isSecret: false, options: [{ label: 'All', description: '' }] }] }) },
      { type: 'complete' },
    ],
  });
  const { frames, writer } = createWriter();
  const startedAt = Date.now();
  await codexRuntime.run('go', { sessionId: 'app-unattended', permissionMode: 'default', unattended: true, cwd: tempRoot }, writer, createContext());

  assert.ok(Date.now() - startedAt < 10_000);
  assert.ok(!frames.some((frame) => frame.kind === 'permission_request'));
  const answer = (await readLog(logPath)).find((line) => line.id === 'question' && !line.method);
  assert.deepEqual(answer?.result, { answers: { q1: { answers: [] } } });
});

test('a question waits with no timeout, replays to a client that subscribes, and a stop withdraws it', async () => {
  const logPath = useFakeAppServer({
    steps: [
      { type: 'request', id: 'question', method: 'item/tool/requestUserInput', params: item({ itemId: 'q', isBlocking: false, autoResolutionMs: null, questions: [{ id: 'q1', header: 'Scope', question: 'Which?', isOther: true, isSecret: false, options: [{ label: 'All', description: '' }] }] }) },
      { type: 'hang' },
    ],
  });
  const { frames, writer } = createWriter();
  const run = codexRuntime.run('go', { sessionId: 'app-question-stop', permissionMode: 'acceptEdits', cwd: tempRoot }, writer, createContext());

  await waitFor(() => frames.some((frame) => frame.kind === 'permission_request'), 'question');
  const question = frames.find((frame) => frame.kind === 'permission_request')!;
  // Still waiting well after the approval timeout would have fired.
  await new Promise((resolve) => setTimeout(resolve, 300));
  const [pending] = codexRuntime.permissions.listPending('app-question-stop');
  assert.equal(pending?.requestId, question.requestId);
  assert.equal(pending?.toolName, 'AskUserQuestion');
  assert.deepEqual(pending?.context, { answerFormat: 'label-lists' });
  assert.deepEqual(pending?.input, question.input);

  assert.equal(await codexRuntime.abort('app-question-stop'), true);
  await run;
  assert.ok(frames.some((frame) => frame.kind === 'permission_cancelled' && frame.requestId === question.requestId && frame.reason === 'aborted'));
  assert.deepEqual(codexRuntime.permissions.listPending('app-question-stop'), []);
  const log = await readLog(logPath);
  assert.deepEqual(log.find((line) => line.id === 'question' && !line.method)?.result, { answers: { q1: { answers: [] } } });
  assert.ok(log.some((line) => line.method === 'turn/interrupt'));
});

test('a plan-mode question reaches the chat as AskUserQuestion and its answers reach Codex', async () => {
  const logPath = useFakeAppServer({
    steps: [
      { type: 'request', id: 'question', method: 'item/tool/requestUserInput', params: item({
        itemId: 'q', isBlocking: true, autoResolutionMs: null,
        questions: [
          { id: 'db', header: 'Database', question: 'Which database?', isOther: false, isSecret: false, options: [{ label: 'Postgres', description: 'SQL' }, { label: 'Mongo', description: 'Documents' }] },
          { id: 'name', header: 'Name', question: 'Project name?', isOther: true, isSecret: false, options: null },
        ],
      }) },
      { type: 'notify', method: 'item/completed', params: item({ item: { type: 'plan', id: 'plan-1', text: '1. Create schema\n2. Seed data' } }) },
      { type: 'complete' },
    ],
  });
  const { frames, writer } = createWriter();
  const run = codexRuntime.run('plan it', { sessionId: 'app-plan', permissionMode: 'plan', cwd: tempRoot }, writer, createContext());

  await waitFor(() => frames.some((frame) => frame.kind === 'permission_request'), 'question');
  const question = frames.find((frame) => frame.kind === 'permission_request');
  assert.equal(question?.toolName, 'AskUserQuestion');
  assert.deepEqual(question?.context, { answerFormat: 'label-lists' });
  assert.deepEqual(question?.input.questions[0], {
    question: 'Which database?', header: 'Database', multiSelect: false, custom: false,
    options: [{ label: 'Postgres', description: 'SQL' }, { label: 'Mongo', description: 'Documents' }],
  });
  codexRuntime.permissions.resolve(question!.requestId, { allow: true, updatedInput: { answers: [['Postgres'], ['shop']] } });
  await run;

  const answer = (await readLog(logPath)).find((line) => line.id === 'question' && !line.method);
  assert.deepEqual(answer?.result, { answers: { db: { answers: ['Postgres'] }, name: { answers: ['shop'] } } });
  assert.deepEqual(frames.find((frame) => frame.toolName === 'ExitPlanMode')?.toolInput, { plan: '1. Create schema\n2. Seed data' });
});

test('a message steered into a running Codex turn reaches it as turn/steer and is echoed', async () => {
  const logPath = useFakeAppServer({
    steps: [
      { type: 'waitFor', method: 'turn/steer' },
      { type: 'notify', method: 'item/completed', params: item({ item: { type: 'agentMessage', id: 'm', text: 'Using pnpm instead.' } }) },
      { type: 'complete' },
    ],
  });
  const { frames, writer } = createWriter();
  assert.equal(await codexRuntime.steer('app-steer', 'not running yet', {}), false);

  const run = codexRuntime.run('install deps', { sessionId: 'app-steer', cwd: tempRoot }, writer, createContext());
  await waitFor(async () => requestsOf(await readLog(logPath), 'turn/start').length > 0, 'turn start');
  const messageId = '11111111-2222-4333-8444-555555555555';
  await waitFor(() => codexRuntime.steer('app-steer', 'use pnpm', { messageId }), 'steer accepted');
  await run;

  const [steer] = requestsOf(await readLog(logPath), 'turn/steer');
  assert.deepEqual(steer.params, {
    threadId: 'thread-new',
    expectedTurnId: 'turn-1',
    clientUserMessageId: messageId,
    input: [{ type: 'text', text: 'use pnpm', text_elements: [] }],
  });
  const echo = frames.find((frame) => frame.kind === 'text' && frame.role === 'user');
  assert.equal(echo?.id, messageId);
  assert.equal(echo?.content, 'use pnpm');
  assert.equal(await codexRuntime.steer('app-steer', 'too late', {}), false, 'a finished turn takes no steer');
});

test('aborting a Codex turn interrupts it and reports no completion of its own', async () => {
  const logPath = useFakeAppServer({
    steps: [
      { type: 'request', id: 'pending', method: 'item/commandExecution/requestApproval', params: item({ kind: 'command', itemId: 'c', startedAtMs: 0, environmentId: null, command: 'sleep 100' }) },
      { type: 'hang' },
    ],
  });
  const { frames, writer } = createWriter();
  const run = codexRuntime.run('wait', { sessionId: 'app-abort', cwd: tempRoot }, writer, createContext());
  await waitFor(() => frames.some((frame) => frame.kind === 'permission_request'), 'approval');

  assert.equal(await codexRuntime.abort('app-abort'), true);
  await run;

  const log = await readLog(logPath);
  assert.deepEqual(requestsOf(log, 'turn/interrupt').map((line) => line.params), [{ threadId: 'thread-new', turnId: 'turn-1' }]);
  assert.deepEqual(log.find((line) => line.id === 'pending' && !line.method)?.result, { decision: 'cancel' });
  assert.ok(frames.some((frame) => frame.kind === 'permission_cancelled' && frame.reason === 'aborted'));
  assert.ok(!frames.some((frame) => frame.kind === 'complete'), 'the gateway sends the aborted completion');
  assert.ok(!frames.some((frame) => frame.kind === 'error'));
  assert.equal(await codexRuntime.abort('app-abort'), false, 'nothing left to stop');
});

test('/compact compacts the Codex thread instead of starting a turn', async () => {
  const logPath = useFakeAppServer({
    steps: [
      { type: 'notify', method: 'item/completed', params: item({ item: { type: 'contextCompaction', id: 'cc-1' } }) },
      { type: 'complete' },
    ],
  });
  const { frames, writer } = createWriter();
  await codexRuntime.run('/compact', { sessionId: 'app-compact', cwd: tempRoot }, writer, createContext({ resolveProviderSessionId: () => 'thread-old' }));

  const log = await readLog(logPath);
  assert.deepEqual(requestsOf(log, 'thread/compact/start').map((line) => line.params), [{ threadId: 'thread-old' }]);
  assert.equal(requestsOf(log, 'turn/start').length, 0);
  assert.ok(frames.some((frame) => frame.kind === 'task_notification' && frame.summary === 'Context compacted'));
  assert.ok(frames.some((frame) => frame.kind === 'complete' && frame.exitCode === 0));
});

/** One `TokenUsageBreakdown` as the 0.177.4 app-server sends it. */
const usageBreakdown = (totalTokens: number, inputTokens: number, cachedInputTokens: number, outputTokens: number, reasoningOutputTokens: number) => ({
  totalTokens, inputTokens, cachedInputTokens, cacheWriteInputTokens: 0, outputTokens, reasoningOutputTokens,
});
const tokenUsageUpdate = (last: ReturnType<typeof usageBreakdown>, total: ReturnType<typeof usageBreakdown>) => ({
  type: 'notify',
  method: 'thread/tokenUsage/updated',
  // gpt-6.3-astra: Codex reports 95% of its 272K window.
  params: item({ tokenUsage: { total, last, modelContextWindow: 258_400 } }),
});
const budgetsOf = (frames: Frame[]) => frames
  .filter((frame) => frame.kind === 'status' && frame.text === 'token_budget')
  .map((frame) => ({ used: frame.tokenBudget.used, total: frame.tokenBudget.total }));

// The context ring read `tokenUsage.total`, the running sum of every request
// in the thread: past the window within a few turns, so the ring sat full and
// red. Codex measures the context from `last`, the newest request's prompt.
test('the live context budget follows the newest request, even once the running total passes the window', async () => {
  useFakeAppServer({
    steps: [
      tokenUsageUpdate(usageBreakdown(88_402, 87_310, 84_992, 1_092, 448), usageBreakdown(1_323_684, 1_305_908, 1_203_584, 17_776, 6_692)),
      tokenUsageUpdate(usageBreakdown(97_364, 96_210, 94_720, 1_154, 512), usageBreakdown(1_421_048, 1_402_118, 1_298_304, 18_930, 7_204)),
      { type: 'complete' },
    ],
  });
  const { frames, writer } = createWriter();
  await codexRuntime.run('keep going', { sessionId: 'app-usage-live', cwd: tempRoot }, writer, createContext({ resolveProviderSessionId: () => 'thread-long' }));

  assert.deepEqual(budgetsOf(frames), [
    { used: 88_402, total: 258_400 },
    { used: 97_364, total: 258_400 },
  ]);
  const last = frames.filter((frame) => frame.text === 'token_budget').at(-1)?.tokenBudget;
  assert.deepEqual(
    { input: last.inputTokens, cached: last.cacheReadTokens, output: last.outputTokens },
    { input: 96_210, cached: 94_720, output: 1_154 },
  );
});

test('the live context budget drops after /compact', async () => {
  const threadTotal = usageBreakdown(1_421_048, 1_402_118, 1_298_304, 18_930, 7_204);
  useFakeAppServer({
    steps: [
      { type: 'notify', method: 'item/completed', params: item({ item: { type: 'contextCompaction', id: 'cc-1' } }) },
      // Codex re-estimates the compacted history into `last` (no breakdown);
      // the running total is untouched.
      tokenUsageUpdate(usageBreakdown(11_873, 0, 0, 0, 0), threadTotal),
      { type: 'complete' },
    ],
  });
  const { frames, writer } = createWriter();
  await codexRuntime.run('/compact', { sessionId: 'app-usage-compact', cwd: tempRoot }, writer, createContext({ resolveProviderSessionId: () => 'thread-long' }));

  assert.deepEqual(budgetsOf(frames), [{ used: 11_873, total: 258_400 }]);
});

test('shows a command without the login-shell wrapper Codex reports it in', () => {
  // As Codex 0.177.4 reported `touch created-by-codex.txt && echo made` live.
  assert.equal(unwrapCodexShellCommand("/bin/bash -lc 'touch a.txt && echo made'"), 'touch a.txt && echo made');
  assert.equal(unwrapCodexShellCommand("bash -c 'echo '\\''hi'\\'''"), "echo 'hi'");
  assert.equal(unwrapCodexShellCommand('npm test'), 'npm test');
  assert.equal(unwrapCodexShellCommand(undefined), '');
});

test('transforms app-server items into the live event shapes the chat normalizes', () => {
  assert.equal(transformCodexThreadItem({ type: 'userMessage', id: 'u' }), null);
  assert.deepEqual(transformCodexThreadItem({ type: 'sleep', id: 's', durationMs: 60000, completedAtMs: null }), {
    type: 'item', itemType: 'sleep', itemId: 's', durationMs: 60000, status: 'in_progress',
  });
  assert.equal(transformCodexThreadItem({ type: 'reasoning', id: 'r', summary: [], content: [] }), null);
  assert.deepEqual(transformCodexThreadItem({ type: 'reasoning', id: 'r', summary: [], content: ['raw'] }), {
    type: 'item', itemType: 'reasoning', itemId: 'r', message: { role: 'assistant', content: 'raw', isReasoning: true },
  });
  assert.deepEqual(transformCodexThreadItem({ type: 'commandExecution', id: 'c', command: 'rm x', status: 'declined', aggregatedOutput: null, exitCode: null }), {
    type: 'item', itemType: 'command_execution', itemId: 'c', command: 'rm x', output: 'The command was declined.', exitCode: undefined, status: 'failed',
  });
  assert.deepEqual(transformCodexThreadItem({ type: 'webSearch', id: 'w', query: '', action: { type: 'search', query: null, queries: ['a', 'b'] } }), {
    type: 'item', itemType: 'web_search', itemId: 'w', query: 'a | b',
  });
  assert.deepEqual(transformCodexPlanUpdate('t', [{ step: 'A', status: 'pending' }]), {
    type: 'item', itemType: 'todo_list', itemId: 't-plan', items: [{ text: 'A', completed: false, status: 'pending' }],
  });
});

// The chat re-reads the transcript when a turn ends and retires each live tool
// row whose saved copy carries the same tool id; a row whose ids differ is
// drawn twice. The live file rows and plan card must be numbered the way the
// history reader numbers the same calls in the rollout.
test('live file-change and plan rows carry the tool ids history reads them back with', async () => {
  const patch = [
    '*** Begin Patch',
    '*** Update File: /p/a.ts',
    '@@',
    '-old',
    '+new',
    '*** Add File: /p/b.ts',
    '+created',
    '*** End Patch',
  ].join('\n');
  useFakeAppServer({
    steps: [
      { type: 'notify', method: 'turn/plan/updated', params: item({ explanation: null, plan: [{ step: 'Edit', status: 'inProgress' }] }) },
      { type: 'notify', method: 'item/completed', params: item({ item: { type: 'fileChange', id: 'call-patch-1', status: 'completed', changes: [{ path: '/p/a.ts', kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-old\n+new\n' }, { path: '/p/b.ts', kind: { type: 'add' }, diff: 'created\n' }] } }) },
      { type: 'notify', method: 'turn/plan/updated', params: item({ explanation: null, plan: [{ step: 'Edit', status: 'completed' }] }) },
      { type: 'complete' },
    ],
  });
  const { frames, writer } = createWriter();
  await codexRuntime.run('edit the files', { sessionId: 'app-ids', cwd: tempRoot }, writer, createContext());
  const liveToolIds = [...new Set(frames.filter((frame) => frame.kind === 'tool_use').map((frame) => String(frame.toolId)))].sort();

  // The same turn as Codex writes it to the rollout.
  const rolloutPath = path.join(tempRoot, 'rollout-ids.jsonl');
  const planCall = (callId: string, status: string) => [
    { type: 'response_item', payload: { type: 'function_call', name: 'update_plan', call_id: callId, arguments: JSON.stringify({ plan: [{ step: 'Edit', status }] }) } },
    { type: 'response_item', payload: { type: 'function_call_output', call_id: callId, output: 'Plan updated' } },
  ];
  const rollout = [
    { type: 'session_meta', payload: { id: 'thread-ids', cwd: tempRoot } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
    { type: 'turn_context', payload: { turn_id: 'turn-1', cwd: tempRoot } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'edit the files' } },
    ...planCall('call-plan-1', 'in_progress'),
    { type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'call-patch-1', input: patch } },
    { type: 'event_msg', payload: { type: 'patch_apply_end', call_id: 'call-patch-1', success: true, changes: {
      '/p/a.ts': { type: 'update', unified_diff: '@@ -1 +1 @@\n-old\n+new\n' },
      '/p/b.ts': { type: 'add', content: 'created\n' },
    } } },
    { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call-patch-1', output: '{}' } },
    ...planCall('call-plan-2', 'completed'),
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } },
  ];
  await writeFile(rolloutPath, `${rollout.map((line) => JSON.stringify(line)).join('\n')}\n`, 'utf8');
  const history = await sessionsProvider.fetchHistory('app-ids', { transcriptPath: rolloutPath });
  const historyTools = history.messages.filter((message) => message.kind === 'tool_use');
  const historyToolIds = historyTools.map((message) => String(message.toolId)).sort();

  assert.deepEqual(liveToolIds, historyToolIds, 'every live tool row has a saved copy with its id, and no saved row is extra');
  const plans = historyTools.filter((message) => message.toolName === 'TodoWrite');
  assert.equal(plans.length, 1, 'one plan card per turn, as live');
  assert.equal(JSON.parse(String(plans[0].toolInput)).todos[0].status, 'completed', 'showing the latest plan');
  assert.ok(plans[0].toolResult, 'and closed by its result');
});

// The memory watchdog tells which session a process belongs to by this tag,
// which every command the app-server runs inherits.
test('the app-server of a chat turn is tagged with the turn\'s app session', async () => {
  const logPath = useFakeAppServer({ threadId: 'thread-env' });
  const envLogPath = path.join(tempRoot, `app-server-env-${logCounter}.json`);
  const fakeLaunch = codexAppServer.resolveCommand();
  // Also carries a tag inherited from an outer CloudCLI, which the turn's own replaces.
  codexAppServer.resolveCommand = () => ({
    ...fakeLaunch,
    env: { ...fakeLaunch.env, FAKE_CODEX_ENV_LOG: envLogPath, CLOUDCLI_SESSION_ID: 'outer-session' },
  });
  const { writer } = createWriter();

  await codexRuntime.run('hi', { sessionId: 'app-env-session', cwd: tempRoot }, writer, createContext());

  assert.ok((await readLog(logPath)).length > 0, 'the fake app-server ran the turn');
  assert.deepEqual(JSON.parse(await readFile(envLogPath, 'utf8')), {
    CLOUDCLI_SESSION_ID: 'app-env-session',
    CLOUDCLI_PROVIDER: 'codex',
  });
});
