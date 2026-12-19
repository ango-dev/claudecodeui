import assert from 'node:assert/strict';
import * as nodeCrypto from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import express from 'express';

import { createAgentRouter } from '../agent.routes.js';

type AgentDependencies = Parameters<typeof createAgentRouter>[0];
type LoggedEntry = { level: 'log' | 'warn' | 'error'; values: unknown[] };

/**
 * A logger that records what the route reports instead of printing it. This
 * process's stdout carries the test runner's v8-framed report, and Node 22
 * fails the whole file when an emoji-led console line lands right after a frame.
 */
function createCapturingLogger(): AgentDependencies['logger'] & { entries: LoggedEntry[] } {
  const entries: LoggedEntry[] = [];
  return {
    entries,
    log: (...values) => { entries.push({ level: 'log', values }); },
    warn: (...values) => { entries.push({ level: 'warn', values }); },
    error: (...values) => { entries.push({ level: 'error', values }); },
  };
}

function createDependencies(
  overrides: Partial<AgentDependencies> = {},
): AgentDependencies {
  const unexpectedProviderCall = async (): Promise<never> => {
    throw new Error('Provider runtime should not be called');
  };

  return {
    logger: createCapturingLogger(),
    fileSystem: {} as AgentDependencies['fileSystem'],
    crypto: nodeCrypto,
    homeDirectory: () => '/home/test',
    spawnProcess: (() => { throw new Error('spawn should not run'); }) as unknown as
      AgentDependencies['spawnProcess'],
    platformMode: true,
    users: { getFirstUser: () => ({ id: 1, username: 'test-user' }) },
    apiKeys: { validateApiKey: () => undefined },
    githubTokens: { getActiveGithubToken: () => null },
    projects: { createProjectPath: () => ({ outcome: 'created' }) },
    models: {} as AgentDependencies['models'],
    sessions: {
      getSessionById: () => null,
      getSessionByProviderSessionId: () => null,
      createAppSession: () => ({ sessionId: 'app-session-1' }),
    },
    // A registry stand-in: the runtime writes straight to the audience, which
    // is all the tests above this file's registration tests need.
    runs: {
      startRun: ((input: { connection: { send(data: string): void } | null }) => ({
        // The gateway writer's shape: a runtime that feature-detects it (codex)
        // hands it objects to serialize, as the real one expects.
        writer: { isWebSocketWriter: true, send: (data: unknown) => input.connection?.send(JSON.stringify(data)), getSessionId: () => null },
        events: [],
      })) as unknown as AgentDependencies['runs']['startRun'],
      completeRunIfCurrent: () => undefined,
      isProcessing: () => false,
    },
    queryClaude: unexpectedProviderCall as AgentDependencies['queryClaude'],
    queryCursor: unexpectedProviderCall as AgentDependencies['queryCursor'],
    queryCodex: unexpectedProviderCall as AgentDependencies['queryCodex'],
    queryOpenCode: unexpectedProviderCall as AgentDependencies['queryOpenCode'],
    queryAntigravity: unexpectedProviderCall as AgentDependencies['queryAntigravity'],
    GithubClient: class {} as unknown as AgentDependencies['GithubClient'],
    ...overrides,
  };
}

async function withAgentServer(
  dependencies: AgentDependencies,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use('/api/agent', createAgentRouter(dependencies));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('Agent route rejects missing project input before invoking provider dependencies', async () => {
  await withAgentServer(createDependencies(), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'Inspect this project', stream: false }),
    });
    const body = await response.json() as { error: string };

    assert.equal(response.status, 400);
    assert.equal(body.error, 'Either githubUrl or projectPath is required');
  });
});

test('Agent route validates API keys through the injected repository', async () => {
  const receivedKeys: string[] = [];
  await withAgentServer(createDependencies({
    platformMode: false,
    apiKeys: {
      validateApiKey: (apiKey) => {
        receivedKeys.push(apiKey);
        return undefined;
      },
    },
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'invalid-key' },
      body: JSON.stringify({ projectPath: '/workspace/project', message: 'Run' }),
    });
    assert.equal(response.status, 401);
  });

  assert.deepEqual(receivedKeys, ['invalid-key']);
});

test('Agent route rejects GitHub lookalike hosts before cloning', async () => {
  const logger = createCapturingLogger();
  await withAgentServer(createDependencies({ logger }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        githubUrl: 'https://github.com.evil.example/owner/repo',
        message: 'Run',
        stream: false,
      }),
    });
    const body = await response.json() as { error: string };

    assert.equal(response.status, 500);
    assert.equal(body.error, 'Invalid GitHub URL');
  });

  // The failure is reported through the injected logger, not the console.
  assert.deepEqual(
    logger.entries.map(({ level, values }) => [level, values[0], (values[1] as Error).message]),
    [['error', '❌ External session error:', 'Invalid GitHub URL']],
  );
});

test('GitHub cloning keeps credentials out of arguments and remote URL', async () => {
  const token = 'secret-token';
  let cloneArgs: readonly string[] = [];
  let cloneEnvironment: NodeJS.ProcessEnv | undefined;
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
  };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const logger = createCapturingLogger();

  await withAgentServer(createDependencies({
    logger,
    fileSystem: {
      access: async () => { throw new Error('missing'); },
      mkdir: async () => undefined,
    } as unknown as AgentDependencies['fileSystem'],
    githubTokens: { getActiveGithubToken: () => token },
    spawnProcess: ((_command: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
      cloneArgs = args;
      cloneEnvironment = options.env;
      process.nextTick(() => child.emit('error', new Error('expected test failure')));
      return child;
    }) as unknown as AgentDependencies['spawnProcess'],
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        githubUrl: 'https://github.com/owner/repo.git',
        message: 'Run',
        stream: false,
      }),
    });
    assert.equal(response.status, 500);
  });

  assert.deepEqual(cloneArgs.slice(0, 5), [
    'clone', '--depth', '1', '--', 'https://github.com/owner/repo.git',
  ]);
  assert.equal(cloneArgs.length, 6);
  assert.equal(cloneArgs.join(' ').includes(token), false);
  assert.equal(cloneEnvironment?.CLOUDCLI_GITHUB_TOKEN, token);
  assert.equal(cloneEnvironment?.GIT_CONFIG_KEY_0, 'credential.helper');
  assert.equal(cloneEnvironment?.GIT_CONFIG_VALUE_0, '');
  assert.equal(cloneEnvironment?.GIT_CONFIG_KEY_1, 'credential.https://github.com.helper');
  // Clone progress goes through the injected logger, and never carries the token.
  assert.deepEqual(
    logger.entries.filter(({ level }) => level === 'log').map(({ values }) => values[0]),
    ['🔄 Cloning repository:', '📁 Destination:'],
  );
  assert.equal(JSON.stringify(logger.entries.map(({ values }) => values.map(String))).includes(token), false);
});

test('Agent route reuses a matching checkout without cloning or deleting it', async () => {
  const spawnedArguments: string[][] = [];
  const removedPaths: string[] = [];
  const spawnProcess = ((_command: string, args: readonly string[]) => {
    spawnedArguments.push([...args]);
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough;
      stderr: PassThrough;
    };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    process.nextTick(() => {
      child.stdout.end('https://github.com/owner/repo.git\n');
      child.emit('close', 0);
    });
    return child;
  }) as unknown as AgentDependencies['spawnProcess'];

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => undefined,
      rm: async (targetPath: string) => { removedPaths.push(targetPath); },
    } as unknown as AgentDependencies['fileSystem'],
    spawnProcess,
    models: {
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'default-model' }),
    } as unknown as AgentDependencies['models'],
    queryClaude: (async () => undefined) as AgentDependencies['queryClaude'],
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        githubUrl: 'https://github.com/owner/repo.git',
        projectPath: '/home/test/.claude/external-projects/existing',
        message: 'Run',
        stream: false,
        cleanup: true,
      }),
    });
    assert.equal(response.status, 200);
  });

  assert.deepEqual(spawnedArguments, [['config', '--get', 'remote.origin.url']]);
  assert.deepEqual(removedPaths, []);
});

test('Agent route refuses Cursor and OpenCode as turned off, before any runtime or catalog', async () => {
  const runnerCalls: string[] = [];
  const catalogReads: string[] = [];
  const record = (provider: string) => (async () => {
    runnerCalls.push(provider);
  }) as unknown as AgentDependencies['queryClaude'];

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => undefined,
    } as unknown as AgentDependencies['fileSystem'],
    models: {
      getProviderModels: async (provider: string) => {
        catalogReads.push(provider);
        return { OPTIONS: [], DEFAULT: `${provider}-catalog-default` };
      },
    } as unknown as AgentDependencies['models'],
    queryCursor: record('cursor'),
    queryOpenCode: record('opencode'),
  }), async (baseUrl) => {
    for (const provider of ['cursor', 'opencode']) {
      const response = await fetch(`${baseUrl}/api/agent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          projectPath: '/home/test/project',
          message: 'Run',
          provider,
          stream: false,
        }),
      });
      assert.equal(response.status, 400, provider);
      assert.equal(
        ((await response.json()) as { error: string }).error,
        'provider must be "claude", "codex", or "antigravity"',
      );
    }
  });

  assert.deepEqual(runnerCalls, []);
  assert.deepEqual(catalogReads, []);
});

test('Agent route starts codex on the catalog default when the request names no model', async () => {
  const codexCalls: { model?: string }[] = [];

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => undefined,
    } as unknown as AgentDependencies['fileSystem'],
    models: {
      // `getProviderModels` resolves to a `ProviderModelsDefinition` - `OPTIONS`
      // and `DEFAULT`, with nothing wrapped around it.
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'catalog-default' }),
    } as unknown as AgentDependencies['models'],
    queryCodex: (async (_prompt: string, options: { model?: string }) => {
      codexCalls.push(options);
    }) as unknown as AgentDependencies['queryCodex'],
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectPath: '/home/test/project',
        message: 'Run',
        provider: 'codex',
        stream: false,
      }),
    });
    assert.equal(response.status, 200);
  });

  assert.deepEqual(codexCalls.map((call) => call.model), ['catalog-default']);
});

/**
 * Runs one Agent request with no `model` against stub catalogs and returns the
 * model each provider runtime was started with, plus the catalogs read.
 */
async function runWithoutModel(
  provider: 'claude' | 'codex',
  catalogs: Record<string, { OPTIONS: { value: string; isCustom?: boolean }[]; DEFAULT: string; CUSTOM_MODELS_ONLY?: boolean }>,
  requestedModel?: string,
): Promise<{ models: (string | undefined)[]; catalogReads: string[] }> {
  const models: (string | undefined)[] = [];
  const catalogReads: string[] = [];
  const recordModel = (async (_prompt: string, options: { model?: string }) => {
    models.push(options.model);
  }) as unknown as AgentDependencies['queryClaude'];

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => undefined,
    } as unknown as AgentDependencies['fileSystem'],
    models: {
      getProviderModels: async (catalogProvider: string) => {
        catalogReads.push(catalogProvider);
        return catalogs[catalogProvider];
      },
    } as unknown as AgentDependencies['models'],
    queryClaude: recordModel,
    queryCodex: recordModel,
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectPath: '/home/test/project',
        message: 'Run',
        provider,
        stream: false,
        ...(requestedModel ? { model: requestedModel } : {}),
      }),
    });
    assert.equal(response.status, 200);
  });

  return { models, catalogReads };
}

async function startClaudeRunWith(extraBody: Record<string, unknown>): Promise<{ unattended?: boolean; permissionMode?: string; enforcePermissionMode?: boolean }> {
  const runOptions: { unattended?: boolean; permissionMode?: string; enforcePermissionMode?: boolean }[] = [];
  await withAgentServer(createDependencies({
    fileSystem: { access: async () => undefined } as unknown as AgentDependencies['fileSystem'],
    models: {
      getProviderModels: async () => ({ OPTIONS: [{ value: 'sonnet' }], DEFAULT: 'sonnet' }),
    } as unknown as AgentDependencies['models'],
    queryClaude: (async (_prompt: string, options: { unattended?: boolean }) => {
      runOptions.push(options);
    }) as unknown as AgentDependencies['queryClaude'],
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectPath: '/home/test/project', message: 'Run', provider: 'claude', stream: false, ...extraBody }),
    });
    assert.equal(response.status, 200);
  });

  assert.equal(runOptions.length, 1);
  return runOptions[0];
}

test('Agent route marks a Claude run unattended by default, as no person can answer an MCP server there', async () => {
  assert.equal((await startClaudeRunWith({})).unattended, true);
});

test('Agent route runs Claude attended when the caller says a person is watching', async () => {
  const attended = await startClaudeRunWith({ unattended: false });
  assert.equal(attended.unattended, false);
  // The runtime test pins that onElicitation survives this mode.
  assert.equal(attended.permissionMode, 'bypassPermissions');
  // curl -d sends every field as a string, as it does for stream and cleanup.
  assert.equal((await startClaudeRunWith({ unattended: 'false' })).unattended, false);
});

test('Agent route keeps a Claude run unattended for any value other than false', async () => {
  // Waiting on a form nobody sees holds the run, so a malformed value keeps the declining default.
  for (const value of [true, 'true', 'no', 0, null]) {
    assert.equal((await startClaudeRunWith({ unattended: value })).unattended, true, `unattended: ${JSON.stringify(value)}`);
  }
});

test('Agent route passes unattended on to Codex and Antigravity, whose questions it decides', async () => {
  for (const provider of ['codex', 'antigravity'] as const) {
    for (const [extraBody, expected] of [[{}, true], [{ unattended: false }, false], [{ unattended: 'false' }, false]] as const) {
      const runOptions: Array<{ unattended?: boolean }> = [];
      const record = (async (_prompt: string, options: { unattended?: boolean }) => {
        runOptions.push(options);
      });
      await withAgentServer(createDependencies({
        fileSystem: { access: async () => undefined } as unknown as AgentDependencies['fileSystem'],
        models: {
          getProviderModels: async () => ({ OPTIONS: [{ value: 'm' }], DEFAULT: 'm' }),
        } as unknown as AgentDependencies['models'],
        ...(provider === 'codex'
          ? { queryCodex: record as unknown as AgentDependencies['queryCodex'] }
          : { queryAntigravity: record as unknown as AgentDependencies['queryAntigravity'] }),
      }), async (baseUrl) => {
        const response = await fetch(`${baseUrl}/api/agent`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ projectPath: '/home/test/project', message: 'Run', provider, stream: false, ...extraBody }),
        });
        assert.equal(response.status, 200);
      });
      assert.equal(runOptions.length, 1);
      assert.equal(runOptions[0].unattended, expected, `${provider} ${JSON.stringify(extraBody)}`);
    }
  }
});

test('Agent route starts Claude and Codex on the first custom model while only custom models are listed', async () => {
  // What the Providers service returns with "Use only my models" on.
  const customOnly = (value: string) => ({
    OPTIONS: [{ value, isCustom: true }, { value: `${value}-mini`, isCustom: true }],
    DEFAULT: value,
    CUSTOM_MODELS_ONLY: true,
  });
  const catalogs = { claude: customOnly('gateway/claude'), codex: customOnly('gateway/codex') };

  assert.deepEqual(await runWithoutModel('claude', catalogs), {
    models: ['gateway/claude'],
    catalogReads: ['claude'],
  });
  assert.deepEqual(await runWithoutModel('codex', catalogs), {
    models: ['gateway/codex'],
    catalogReads: ['codex'],
  });
  // A model named in the request still wins.
  assert.deepEqual((await runWithoutModel('claude', catalogs, 'opus')).models, ['opus']);
  assert.deepEqual((await runWithoutModel('codex', catalogs, 'gpt-5')).models, ['gpt-5']);
});

test('Agent route starts Claude and Codex on their built-in defaults while built-in models are listed', async () => {
  const catalogs = {
    claude: {
      OPTIONS: [{ value: 'default', isCustom: false }, { value: 'gateway/claude', isCustom: true }],
      DEFAULT: 'default',
      CUSTOM_MODELS_ONLY: false,
    },
    codex: {
      OPTIONS: [{ value: 'gpt-6.3-astra', isCustom: false }, { value: 'gateway/codex', isCustom: true }],
      DEFAULT: 'gpt-6.3-astra',
      CUSTOM_MODELS_ONLY: false,
    },
  };

  // Claude's built-in DEFAULT is what its runtime falls back to anyway.
  assert.deepEqual((await runWithoutModel('claude', catalogs)).models, ['default']);
  assert.deepEqual((await runWithoutModel('codex', catalogs)).models, ['gpt-6.3-astra']);
});

test('Agent route refuses to continue a session of a turned-off or unregistered provider, reading no catalog', async () => {
  // A legacy row (e.g. 'gemini', removed in #964) has no catalog, and Cursor
  // and OpenCode are turned off: continuing such a session is refused up
  // front, before a catalog read or a runtime.
  const catalogReads: string[] = [];
  let sessionProvider = 'gemini';

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => undefined,
    } as unknown as AgentDependencies['fileSystem'],
    models: {
      getProviderModels: async (catalogProvider: string) => {
        catalogReads.push(catalogProvider);
        throw new Error(`Unsupported provider "${catalogProvider}"`);
      },
    } as unknown as AgentDependencies['models'],
    sessions: {
      getSessionById: () => ({
        session_id: 'legacy-session',
        provider: sessionProvider,
        provider_session_id: null,
        project_path: '/home/test/project',
      }),
      getSessionByProviderSessionId: () => null,
      createAppSession: () => { throw new Error('a continued session must not create a row'); },
    },
  }), async (baseUrl) => {
    for (const provider of ['gemini', 'cursor', 'opencode']) {
      sessionProvider = provider;
      const response = await fetch(`${baseUrl}/api/agent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          projectPath: '/home/test/project',
          message: 'Run',
          sessionId: 'legacy-session',
          stream: false,
        }),
      });
      assert.equal(response.status, 400, provider);
      assert.match(((await response.json()) as { error: string }).error, /which this app no longer runs/);
    }
  });

  assert.deepEqual(catalogReads, []);
});

test('Agent route keeps bypassing permissions when the request names no permissionMode', async () => {
  assert.equal((await startClaudeRunWith({})).permissionMode, 'bypassPermissions');
});

test('Agent route passes an allowed permissionMode to the Claude runtime', async () => {
  for (const mode of ['default', 'acceptEdits', 'plan']) {
    assert.equal((await startClaudeRunWith({ permissionMode: mode })).permissionMode, mode);
  }
});

test('Agent route maps permissionMode per provider and rejects modes a provider cannot honour', async () => {
  const codexModes: (string | undefined)[] = [];
  const dependencies = createDependencies({
    fileSystem: { access: async () => undefined } as unknown as AgentDependencies['fileSystem'],
    models: { getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'm' }) } as unknown as AgentDependencies['models'],
    queryCodex: (async (_prompt: string, options: { permissionMode?: string }) => {
      codexModes.push(options.permissionMode);
    }) as unknown as AgentDependencies['queryCodex'],
  });
  await withAgentServer(dependencies, async (baseUrl) => {
    const post = (body: Record<string, unknown>) => fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectPath: '/home/test/project', message: 'Run', stream: false, ...body }),
    });
    // Codex runs on the app-server, whose approval requests reach the session's tab, so every mode is honoured.
    for (const permissionMode of ['acceptEdits', 'default', 'plan', 'auto']) {
      assert.equal((await post({ provider: 'codex', permissionMode })).status, 200, `codex/${permissionMode}`);
    }
    for (const [provider, permissionMode] of [['codex', 'yolo'], ['antigravity', 'auto'], ['claude', 'yolo'], ['claude', 42]]) {
      const response = await post({ provider, permissionMode });
      assert.equal(response.status, 400, `${provider}/${String(permissionMode)}`);
      assert.match(((await response.json()) as { error: string }).error, /permissionMode must be one of/);
    }
  });
  assert.deepEqual(codexModes, ['acceptEdits', 'default', 'plan', 'auto']);
});

test('Agent capabilities list the permission modes per provider behind the same API key check', async () => {
  await withAgentServer(createDependencies(), async (baseUrl) => {
    const body = await (await fetch(`${baseUrl}/api/agent/capabilities`)).json() as { permissionModes: Record<string, string[]> };
    // The enabled agents only: Cursor and OpenCode are turned off.
    assert.deepEqual(Object.keys(body.permissionModes), ['claude', 'codex', 'antigravity']);
    assert.deepEqual(body.permissionModes.codex, ['bypassPermissions', 'default', 'acceptEdits', 'plan', 'auto']);
    assert.ok(body.permissionModes.claude.includes('acceptEdits'));
  });
  await withAgentServer(createDependencies({ platformMode: false }), async (baseUrl) => {
    assert.equal((await fetch(`${baseUrl}/api/agent/capabilities`)).status, 401);
  });
});

test('Agent session status reports whether a run is in progress without starting one', async () => {
  const row = { session_id: 'app-1', provider_session_id: 'prov-1', provider: 'codex', project_path: '/p' };
  let processing = true;
  const dependencies = createDependencies({
    sessions: {
      getSessionById: (id: string) => (id === 'app-1' ? row : null),
      getSessionByProviderSessionId: (id: string) => (id === 'prov-1' ? row : null),
      createAppSession: () => { throw new Error('must not create'); },
    } as unknown as AgentDependencies['sessions'],
    runs: {
      ...createDependencies().runs,
      startRun: (() => { throw new Error('must not start'); }) as unknown as AgentDependencies['runs']['startRun'],
      isProcessing: () => processing,
    },
  });
  await withAgentServer(dependencies, async (baseUrl) => {
    const byProvider = await (await fetch(`${baseUrl}/api/agent/sessions/prov-1`)).json() as Record<string, unknown>;
    assert.deepEqual(byProvider, { sessionId: 'app-1', providerSessionId: 'prov-1', provider: 'codex', processing: true });
    processing = false;
    assert.equal(((await (await fetch(`${baseUrl}/api/agent/sessions/app-1`)).json()) as { processing: boolean }).processing, false);
    assert.equal((await fetch(`${baseUrl}/api/agent/sessions/nope`)).status, 404);
  });
});

test('Agent route enforces an explicitly requested Claude mode and leaves the implicit default as before', async () => {
  const explicit = await startClaudeRunWith({ permissionMode: 'default' });
  assert.equal(explicit.permissionMode, 'default');
  assert.equal(explicit.enforcePermissionMode, true);
  const implicit = await startClaudeRunWith({});
  assert.equal(implicit.permissionMode, 'bypassPermissions');
  assert.equal(implicit.enforcePermissionMode, false);
});
