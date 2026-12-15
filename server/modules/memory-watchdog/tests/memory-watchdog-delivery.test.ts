import assert from 'node:assert/strict';
import test from 'node:test';

import { createSessionMessageDelivery } from '@/modules/memory-watchdog/memory-watchdog.delivery.js';
import type { LLMProvider } from '@/shared/types.js';

type Queued = { userId: number; sessionId: string; message: Record<string, unknown> };

function createFakes(options: {
  run?: { provider: LLMProvider; userId: string | number | null } | null;
  steerAccepts?: boolean;
  queueFull?: boolean;
  session?: { provider: string; model: string | null; effort: string | null; permission_mode: string | null } | null;
} = {}) {
  const steered: Array<{ provider: string; sessionId: string; text: string; options: Record<string, unknown> }> = [];
  const queued: Queued[] = [];
  const dispatched: string[] = [];
  const deliver = createSessionMessageDelivery({
    getSession: () => (options.session === undefined
      ? { provider: 'claude', model: 'opus', effort: 'high', permission_mode: 'acceptEdits' }
      : options.session),
    getRunningRun: () => options.run ?? null,
    steer: async (provider, sessionId, text, steerOptions) => {
      steered.push({ provider, sessionId, text, options: steerOptions });
      return options.steerAccepts ?? true;
    },
    getOwnerUserId: () => 1,
    readUserPreferences: () => ({ claudePermissions: { allowedTools: ['Bash(ls:*)'], disallowedTools: [], skipPermissions: false } }),
    appendQueuedMessage: (userId, sessionId, message) => {
      if (options.queueFull) {
        return false;
      }
      queued.push({ userId, sessionId, message });
      return true;
    },
    requestQueuedMessageDispatch: (sessionId) => { dispatched.push(sessionId); },
  });
  return { deliver, steered, queued, dispatched };
}

test('a session with a running turn gets the message steered into it', async () => {
  const { deliver, steered, queued } = createFakes({ run: { provider: 'codex', userId: 1 } });
  assert.equal(await deliver('app-1', 'memory is low'), 'steered');
  assert.equal(steered.length, 1);
  assert.equal(steered[0].provider, 'codex');
  assert.equal(steered[0].sessionId, 'app-1');
  assert.equal(steered[0].text, 'memory is low');
  assert.match(String(steered[0].options.messageId), /^[0-9a-f-]{36}$/, 'a uuid, which becomes the transcript id');
  assert.deepEqual(queued, []);
});

test('an idle session gets the message queued with its own settings, and the queue is sent at once', async () => {
  const { deliver, steered, queued, dispatched } = createFakes({ run: null });
  assert.equal(await deliver('app-1', 'memory is low'), 'queued');
  assert.deepEqual(steered, []);
  assert.equal(queued.length, 1);
  const [{ userId, sessionId, message }] = queued;
  assert.equal(userId, 1);
  assert.equal(sessionId, 'app-1');
  assert.match(String(message.id), /^memory-watchdog-/);
  assert.equal(message.content, 'memory is low');
  assert.equal(message.separate, true, 'never merged into messages the user queued');
  assert.deepEqual(message.options, {
    model: 'opus',
    effort: 'high',
    permissionMode: 'acceptEdits',
    toolsSettings: { allowedTools: ['Bash(ls:*)'], disallowedTools: [], skipPermissions: false },
    skipPermissions: false,
  });
  assert.deepEqual(dispatched, ['app-1']);
});

test('a running turn that cannot take it (already ending) gets it queued behind it, for the run\'s user', async () => {
  const { deliver, queued, dispatched } = createFakes({ run: { provider: 'claude', userId: '7' }, steerAccepts: false });
  assert.equal(await deliver('app-1', 'memory is low'), 'queued');
  assert.equal(queued[0].userId, 7);
  assert.deepEqual(dispatched, ['app-1']);
});

test('nothing is delivered to a deleted session or a full queue', async () => {
  assert.equal(await createFakes({ session: null }).deliver('gone', 'x'), 'failed');
  const full = createFakes({ queueFull: true });
  assert.equal(await full.deliver('app-1', 'x'), 'failed');
  assert.deepEqual(full.dispatched, []);
});
