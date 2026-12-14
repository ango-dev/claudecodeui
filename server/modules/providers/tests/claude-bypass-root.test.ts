import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import {
  mapCliOptionsToSDK,
  queryClaudeSDK,
  readClaudeBypassRootRefusal,
} from '@/modules/providers/list/claude/claude-runtime.provider.js';
import type { NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

/**
 * Claude Code exits with "--dangerously-skip-permissions cannot be used with
 * root/sudo privileges" when Bypass runs as root outside a sandbox it was told
 * about (IS_SANDBOX=1, or its own bubblewrap). CloudCLI refuses the run first,
 * with a message that says what to do, instead of "exited with code 1".
 */

function asUid(t: TestContext, uid: number): void {
  t.mock.method(process as unknown as { getuid: () => number }, 'getuid', () => uid);
}

function withoutEnv(t: TestContext, keys: string[]): void {
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

const SANDBOX_KEYS = ['IS_SANDBOX', 'CLAUDE_CODE_BUBBLEWRAP'];

test('bypass as root outside a declared sandbox is refused with the way out', { skip: process.platform === 'win32' }, (t) => {
  asUid(t, 0);
  withoutEnv(t, SANDBOX_KEYS);
  const refusal = readClaudeBypassRootRefusal(mapCliOptionsToSDK({ permissionMode: 'bypassPermissions' }));
  assert.ok(refusal);
  assert.match(refusal, /running as root/);
  assert.match(refusal, /IS_SANDBOX=1/);
  assert.match(refusal, /isolated container or sandbox/);
  assert.match(refusal, /normal user/);
  // The legacy "skip permissions" tool setting is Bypass too.
  assert.ok(readClaudeBypassRootRefusal(mapCliOptionsToSDK({ toolsSettings: { skipPermissions: true } })));
});

test('bypass as root is allowed when the operator set IS_SANDBOX=1 or Claude runs in bubblewrap, and the CLI gets it', { skip: process.platform === 'win32' }, (t) => {
  asUid(t, 0);
  withoutEnv(t, SANDBOX_KEYS);
  process.env.IS_SANDBOX = '1';
  const sdkOptions = mapCliOptionsToSDK({ permissionMode: 'bypassPermissions' });
  assert.equal(readClaudeBypassRootRefusal(sdkOptions), null);
  assert.equal(sdkOptions.env.IS_SANDBOX, '1');

  delete process.env.IS_SANDBOX;
  process.env.CLAUDE_CODE_BUBBLEWRAP = '1';
  assert.equal(readClaudeBypassRootRefusal(mapCliOptionsToSDK({ permissionMode: 'bypassPermissions' })), null);
});

test('other modes as root, and bypass as a normal user, are never refused', { skip: process.platform === 'win32' }, (t) => {
  withoutEnv(t, SANDBOX_KEYS);
  asUid(t, 0);
  for (const permissionMode of ['default', 'acceptEdits', 'plan', 'auto']) {
    assert.equal(readClaudeBypassRootRefusal(mapCliOptionsToSDK({ permissionMode })), null, permissionMode);
  }
  t.mock.restoreAll();
  asUid(t, 1000);
  assert.equal(readClaudeBypassRootRefusal(mapCliOptionsToSDK({ permissionMode: 'bypassPermissions' })), null);
});

test('a bypass turn as root ends with the explanation in the chat and never starts the CLI', { skip: process.platform === 'win32' }, async (t) => {
  asUid(t, 0);
  withoutEnv(t, SANDBOX_KEYS);
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-bypass-root-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const sent: NormalizedMessage[] = [];
  let started = false;
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: () => [],
    isProviderInstalled: async () => true,
    createQuery: () => {
      started = true;
      throw new Error('the CLI must not be started');
    },
  };

  await queryClaudeSDK('hello', { sessionId: 'app-root', cwd, permissionMode: 'bypassPermissions' }, { send: (message: NormalizedMessage) => sent.push(message), userId: null } as never, context);

  assert.equal(started, false);
  const error = sent.find((message) => message.kind === 'error');
  assert.match(String(error?.content), /running as root/);
  assert.ok(sent.some((message) => message.kind === 'complete'));
});
