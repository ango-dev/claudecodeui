import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import {
  buildClaudeSdkEnv,
  mapCliOptionsToSDK,
  queryClaudeSDK,
} from '@/modules/providers/list/claude/claude-runtime.provider.js';
import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import type { ProviderRuntimeContext } from '@/shared/types.js';

// Claude Code turns the Artifact tools off for SDK-driven sessions unless
// CLAUDE_CODE_ARTIFACT is set, so a UI session would lose them mid-conversation.
test('SDK sessions opt into the Artifact tools by default', () => {
  assert.equal(buildClaudeSdkEnv({}).CLAUDE_CODE_ARTIFACT, '1');
});

test('a host CLAUDE_CODE_ARTIFACT value wins over the default', () => {
  assert.equal(buildClaudeSdkEnv({ CLAUDE_CODE_ARTIFACT: '0' }).CLAUDE_CODE_ARTIFACT, '0');
});

// The VS Code panel hides only the SDK entrypoints, so the label follows
// "Show these sessions in VS Code" (off by default).
test('SDK sessions are labeled claudecodeui when listed in VS Code, sdk-ts otherwise, and a host value wins', () => {
  assert.equal(buildClaudeSdkEnv({}, { listedInVsCode: true }).CLAUDE_CODE_ENTRYPOINT, 'claudecodeui');
  assert.equal(buildClaudeSdkEnv({}).CLAUDE_CODE_ENTRYPOINT, 'sdk-ts');
  assert.equal(buildClaudeSdkEnv({ CLAUDE_CODE_ENTRYPOINT: 'x' }, { listedInVsCode: true }).CLAUDE_CODE_ENTRYPOINT, 'x');
});

test('host env vars are still forwarded', () => {
  assert.equal(buildClaudeSdkEnv({ ANTHROPIC_BASE_URL: 'http://proxy' }).ANTHROPIC_BASE_URL, 'http://proxy');
});

// The memory watchdog tells which session a process belongs to by this tag,
// which every tool the CLI starts inherits.
test('the CLI is tagged with its app session, replacing a tag inherited from an outer CloudCLI', () => {
  const env = buildClaudeSdkEnv({ CLOUDCLI_SESSION_ID: 'outer-session', PATH: '/bin' }, { appSessionId: 'app-1' });
  assert.equal(env.CLOUDCLI_SESSION_ID, 'app-1');
  assert.equal(env.CLOUDCLI_PROVIDER, 'claude');
  assert.equal(env.PATH, '/bin');
});

test('without an app session the CLI keeps the host environment as it is', () => {
  assert.equal(buildClaudeSdkEnv({}).CLOUDCLI_SESSION_ID, undefined);
  assert.equal(buildClaudeSdkEnv({ CLOUDCLI_SESSION_ID: 'outer-session' }).CLOUDCLI_SESSION_ID, 'outer-session');
});

test('a run hands the SDK an environment tagged with the run\'s app session id', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-sdk-env-'));
  let startedWith: Record<string, unknown> | null = null;
  const createQuery: NonNullable<ProviderRuntimeContext['createQuery']> = ({ prompt, options }) => {
    startedWith = options as Record<string, unknown>;
    void (async () => {
      for await (const _message of prompt) { /* drained like the CLI's stdin */ }
    })();
    const iterator = (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'native-env' };
      yield { type: 'result', subtype: 'success', session_id: 'native-env', result: 'ok', duration_ms: 1, num_turns: 1 };
    })();
    return Object.assign(iterator, {
      interrupt: async () => {},
      stopTask: async () => {},
      setModel: async () => {},
      setPermissionMode: async () => {},
    });
  };
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
    createQuery,
  };
  try {
    await queryClaudeSDK('hello', { sessionId: 'app-env-session', cwd }, { send: () => {}, userId: null } as never, context);
    const env = (startedWith as { env?: NodeJS.ProcessEnv } | null)?.env;
    assert.equal(env?.CLOUDCLI_SESSION_ID, 'app-env-session');
    assert.equal(env?.CLOUDCLI_PROVIDER, 'claude');
    assert.equal(mapCliOptionsToSDK({ sessionId: 'app-mapped' }).env.CLOUDCLI_SESSION_ID, 'app-mapped');
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
