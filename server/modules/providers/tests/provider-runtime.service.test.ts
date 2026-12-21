import assert from 'node:assert/strict';
import test from 'node:test';

import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { createProviderRuntimeService } from '@/modules/providers/services/provider-runtime.service.js';
import type { IProvider, IProviderRuntime } from '@/shared/interfaces.js';
import type { LLMProvider } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

function createRuntime(overrides: Partial<IProviderRuntime> = {}): IProviderRuntime {
  return {
    async run() {
      return undefined;
    },
    abort() {
      return false;
    },
    ...overrides,
  };
}

function createProvider(id: LLMProvider, runtime: IProviderRuntime): IProvider {
  return {
    id,
    runtime,
    auth: {
      async getStatus() {
        return {
          provider: id,
          installed: true,
          authenticated: true,
          method: 'test',
          details: {},
        };
      },
    },
    sessions: {
      normalizeMessage(raw: unknown, sessionId: string | null) {
        return [{ kind: 'assistant', content: String(raw), sessionId, provider: id }];
      },
      async fetchHistory() {
        return { messages: [], total: 0, hasMore: false, offset: 0, limit: null };
      },
    },
  } as unknown as IProvider;
}

function createService(
  providers: IProvider[],
  overrides: NonNullable<Parameters<typeof createProviderRuntimeService>[0]> = {},
) {
  const providerMap = new Map(providers.map((provider) => [provider.id, provider]));
  return createProviderRuntimeService({
    listProviders: () => providers,
    resolveProvider(providerName) {
      const provider = providerMap.get(providerName as LLMProvider);
      if (!provider) {
        throw new Error(`Missing provider: ${providerName}`);
      }
      return provider;
    },
    resolveProviderSessionId: (sessionId) => sessionId ? `native-${sessionId}` : null,
    async resolveResumeModel(_provider, _sessionId, requestedModel) {
      return requestedModel?.trim() || undefined;
    },
    async getProviderModels() {
      return {
        OPTIONS: [],
        DEFAULT: 'default-model',
      };
    },
    ...overrides,
  });
}

test('providerRegistry owns one runtime for every enabled provider', () => {
  const providers = providerRegistry.listProviders();

  // Cursor and OpenCode are turned off (ENABLED_PROVIDERS): never listed.
  assert.deepEqual(providers.map((provider) => provider.id), [
    'claude',
    'codex',
    'antigravity',
  ]);
  assert.equal(providers.every((provider) => typeof provider.runtime.run === 'function'), true);
  assert.equal(providers.every((provider) => typeof provider.runtime.abort === 'function'), true);
});

test('providerRegistry refuses a turned-off provider by name and an unknown one as unsupported', () => {
  for (const provider of ['cursor', 'opencode']) {
    assert.throws(
      () => providerRegistry.resolveProvider(provider),
      (error: unknown) => error instanceof AppError
        && error.code === 'PROVIDER_DISABLED'
        && error.statusCode === 400
        && /turned off/.test(error.message),
    );
  }
  assert.throws(
    () => providerRegistry.resolveProvider('gemini'),
    (error: unknown) => error instanceof AppError && error.code === 'UNSUPPORTED_PROVIDER',
  );
  assert.equal(providerRegistry.resolveProvider('antigravity').id, 'antigravity');
});

test('a run for a turned-off provider is refused before any runtime starts', async () => {
  // The real registry, as the chat gateway and the Agent API reach it.
  const service = createProviderRuntimeService();
  const writer = { send() {}, end() {} } as unknown as Parameters<typeof service.run>[3];
  await assert.rejects(
    async () => service.run('cursor', 'hello', {}, writer),
    (error: unknown) => error instanceof AppError && error.code === 'PROVIDER_DISABLED',
  );
  assert.equal(service.hasRuntime('opencode'), false);
  assert.equal(service.hasRuntime('claude'), true);
});

test('dispatches runs and aborts through the runtime owned by providerRegistry', async () => {
  const calls: unknown[][] = [];
  const runtime = createRuntime({
    async run(command, options, writer, context) {
      calls.push(['run', command, options, writer]);
      assert.equal(context.resolveProviderSessionId('session-1'), 'native-session-1');
      assert.equal(await context.resolveResumeModel('session-1', 'sonnet'), 'sonnet');
      assert.deepEqual(await context.getProviderModels(), { OPTIONS: [], DEFAULT: 'default-model' });
      assert.equal(context.normalizeMessage('hello', 'session-1')[0]?.provider, 'claude');
      assert.equal(await context.isProviderInstalled(), true);
      return 'complete';
    },
    async abort(sessionId) {
      calls.push(['abort', sessionId]);
      return true;
    },
  });
  const service = createService([createProvider('claude', runtime)]);
  const writer = { send() {} };

  assert.equal(service.hasRuntime('claude'), true);
  assert.equal(service.hasRuntime('unknown'), false);
  assert.equal(await service.getRunner('claude')('hello', { model: 'sonnet' }, writer), 'complete');
  assert.equal(await service.abort('claude', 'session-1'), true);
  assert.deepEqual(calls, [
    ['run', 'hello', { model: 'sonnet' }, writer],
    ['abort', 'session-1'],
  ]);
});

test('routes permission decisions through provider-owned runtime capabilities', () => {
  const decisions: unknown[][] = [];
  const claudeRuntime = createRuntime({
    permissions: {
      resolve(requestId, decision) {
        decisions.push([requestId, decision]);
      },
      listPending(sessionId) {
        return [{ requestId: 'request-1', sessionId }];
      },
    },
  });
  const service = createService([
    createProvider('claude', claudeRuntime),
    createProvider('cursor', createRuntime()),
  ]);
  const decision = { allow: true, message: 'approved' };

  service.resolveToolApproval('request-1', decision);

  assert.deepEqual(decisions, [['request-1', decision]]);
  assert.deepEqual(service.getPendingApprovalsForSession('session-1'), [
    { requestId: 'request-1', sessionId: 'session-1' },
  ]);
});

test('previews a send against the runtime\'s background work, resolving the model the send will record', async () => {
  const asked: unknown[][] = [];
  const claudeRuntime = createRuntime({
    async wouldStopBackgroundWork(sessionId, options, context) {
      asked.push([
        sessionId,
        options,
        await context.resolveResumeModel(sessionId, options.model as string | undefined),
      ]);
      return { stops: true, reason: 'effort' };
    },
  });
  const providers = [createProvider('claude', claudeRuntime), createProvider('cursor', createRuntime())];
  const service = createProviderRuntimeService({
    listProviders: () => providers,
    resolveProvider: (providerName) => providers.find((provider) => provider.id === providerName)!,
    resolveProviderSessionId: () => null,
    // What the session row recorded for the turn before.
    resolveResumeModel: async () => 'recorded-model',
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'default-model' }),
  });

  assert.deepEqual(await service.wouldStopBackgroundWork('claude', 's1', { model: ' sonnet ' }), { stops: true, reason: 'effort' });
  assert.deepEqual(await service.wouldStopBackgroundWork('claude', 's1', {}), { stops: true, reason: 'effort' });
  // chat.send records a requested model before the run resolves it; without
  // one, the recorded model stands.
  assert.deepEqual(asked, [
    ['s1', { model: ' sonnet ' }, 'sonnet'],
    ['s1', {}, 'recorded-model'],
  ]);
  // A runtime that never holds background work has none to stop.
  assert.deepEqual(await service.wouldStopBackgroundWork('cursor', 's1', {}), { stops: false });
});

test('subscribes to the end of held background work across every runtime that reports it', () => {
  const listeners = new Set<(sessionId: string) => void>();
  const claudeRuntime = createRuntime({
    onBackgroundWorkEnded(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  });
  const service = createService([createProvider('claude', claudeRuntime), createProvider('cursor', createRuntime())]);
  const ended: string[] = [];

  const unsubscribe = service.onBackgroundWorkEnded((sessionId) => { ended.push(sessionId); });
  for (const listener of listeners) {
    listener('s1');
  }
  unsubscribe();

  assert.deepEqual(ended, ['s1']);
  assert.equal(listeners.size, 0);
});

test('a process held for background work with no tracked task counts as background work', () => {
  const claudeRuntime = createRuntime({
    listBackgroundWork: () => [],
    listHeldProcesses: () => [{ sessionId: 'waking', heldSince: 1_000 }],
  });
  const service = createService([createProvider('claude', claudeRuntime), createProvider('cursor', createRuntime())]);

  assert.equal(service.hasBackgroundWork('waking'), true);
  assert.equal(service.hasBackgroundWork('other'), false);
});

test('holds the computer awake for exactly as long as each run is in progress', async () => {
  const events: string[] = [];
  let holdCount = 0;
  const holdKeepAwake = () => {
    const hold = ++holdCount;
    events.push(`hold ${hold}`);
    return () => {
      events.push(`release ${hold}`);
    };
  };
  let finishRun: (value: unknown) => void = () => undefined;
  const runtime = createRuntime({
    run(command) {
      events.push(`run ${command}`);
      if (command === 'fails') {
        return Promise.reject(new Error('CLI exited with code 1'));
      }
      if (command === 'throws') {
        throw new Error('spawn failed');
      }
      return new Promise((resolve) => {
        finishRun = resolve;
      });
    },
  });
  const service = createService([createProvider('claude', runtime)], { holdKeepAwake });
  const writer = { send() {} };

  const pending = service.run('claude', 'long', {}, writer);
  await Promise.resolve();
  assert.deepEqual(events, ['hold 1', 'run long']);

  finishRun('complete');
  assert.equal(await pending, 'complete');
  assert.deepEqual(events, ['hold 1', 'run long', 'release 1']);

  // Failed runs (the promise rejects, or the runtime throws before returning
  // one) release their hold as well.
  await assert.rejects(service.getRunner('claude')('fails', {}, writer), /code 1/);
  await assert.rejects(service.run('claude', 'throws', {}, writer), /spawn failed/);
  assert.deepEqual(events.slice(3), ['hold 2', 'run fails', 'release 2', 'hold 3', 'run throws', 'release 3']);
});
