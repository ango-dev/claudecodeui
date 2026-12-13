import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { codexAppServer } from '@/modules/providers/list/codex/codex-app-server.client.js';
import {
  buildCodexModelsDefinition,
  CODEX_PREDEFINED_MODELS,
  CodexProviderModels,
} from '@/modules/providers/list/codex/codex-models.provider.js';

const require = createRequire(import.meta.url);

const findCodexModel = (value: string) =>
  CODEX_PREDEFINED_MODELS.OPTIONS.find((option) => option.value === value);

/**
 * Runs the Codex CLI that chats spawn, with a throwaway CODEX_HOME so no user
 * config or login is read. The SDK spawns the native binary of the
 * `@openai/codex-<platform>` package installed next to the `@openai/codex` it
 * resolves; that package's own launcher, resolved the same way, runs it too.
 */
const runChatCodexCli = async (args: string[]): Promise<string> => {
  const sdkRequire = createRequire(import.meta.resolve('@openai/codex-sdk'));
  const packageJsonPath = sdkRequire.resolve('@openai/codex/package.json');
  const { bin } = sdkRequire('@openai/codex/package.json') as { bin: { codex: string } };
  const codexHome = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-codex-models-'));
  try {
    return execFileSync(process.execPath, [path.join(path.dirname(packageJsonPath), bin.codex), ...args], {
      encoding: 'utf8',
      env: { ...process.env, CODEX_HOME: codexHome },
      // Piped, not inherited: the CLI warns on stderr that it skips its helper
      // binaries under a temp CODEX_HOME, which these commands do not need.
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    });
  } finally {
    await rm(codexHome, { recursive: true, force: true });
  }
};

test('lists GPT-6 Sol and GPT-6 Luna with the effort levels the Codex CLI accepts', () => {
  const sol = findCodexModel('gpt-6-sol');
  assert.equal(sol?.label, 'GPT-6 Sol');
  assert.equal(sol?.effort?.default, 'medium');
  assert.deepEqual(
    sol?.effort?.values.map((effort) => effort.value),
    ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  );

  const luna = findCodexModel('gpt-6-luna');
  assert.equal(luna?.label, 'GPT-6 Luna');
  assert.equal(luna?.effort?.default, 'medium');
  assert.deepEqual(
    luna?.effort?.values.map((effort) => effort.value),
    ['low', 'medium', 'high', 'xhigh', 'max'],
  );
});

test('lists GPT-6.1 Sol and GPT-6.1 Terra with the effort levels the Codex CLI accepts', () => {
  const sol = findCodexModel('gpt-6.1-sol');
  assert.equal(sol?.label, 'GPT-6.1 Sol');
  assert.equal(sol?.effort?.default, 'low');
  assert.deepEqual(
    sol?.effort?.values.map((effort) => effort.value),
    ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  );

  const terra = findCodexModel('gpt-6.1-terra');
  assert.equal(terra?.label, 'GPT-6.1 Terra');
  assert.equal(terra?.effort?.default, 'low');
  assert.deepEqual(
    terra?.effort?.values.map((effort) => effort.value),
    ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  );
});

test('lists only models the bundled Codex CLI has metadata for', async () => {
  // Any other model still runs, but on fallback metadata: the CLI warns "Model
  // metadata ... not found" (the chat never shows it), sends no default effort
  // and leaves tools such as apply_patch out. Codex 0.158.0 dropped gpt-5.4
  // from its bundled catalog. The CLI also matches a model by slug prefix,
  // which hands it another model's metadata, so each entry must be a slug.
  const { models } = JSON.parse(await runChatCodexCli(['debug', 'models', '--bundled'])) as {
    models: Array<{ slug: string }>;
  };
  const bundledSlugs = new Set(models.map((model) => model.slug));
  assert.deepEqual(
    CODEX_PREDEFINED_MODELS.OPTIONS
      .map((option) => option.value)
      .filter((value) => !bundledSlugs.has(value)),
    [],
  );
});

test('defaults Codex chats to a model the picker lists', () => {
  assert.ok(
    CODEX_PREDEFINED_MODELS.OPTIONS.some((option) => option.value === CODEX_PREDEFINED_MODELS.DEFAULT),
    `DEFAULT ${CODEX_PREDEFINED_MODELS.DEFAULT} is not a listed Codex model`,
  );
});

test('bundles a Codex CLI new enough to know the GPT-6.1 Sol and Terra models', () => {
  // The GPT-6.1 models entered the CLI's bundled catalog in 0.160.0. An older
  // CLI still sends the request, but on fallback metadata: it warns
  // "Model metadata ... not found" and quietly drops `ultra` to a lower tier.
  const { version } = require('@openai/codex/package.json') as { version: string };
  const [major, minor] = version.split('.').map(Number);
  assert.ok(major > 0 || minor >= 160, `bundled @openai/codex ${version} predates 0.160.0`);
});

test('bundles a Codex CLI new enough to know the GPT-6 Sol and Luna models', () => {
  // Codex only ships metadata for gpt-6-sol / gpt-6-luna from 0.155.0 on. An
  // older CLI still sends the request, but on fallback metadata: it warns
  // "Model metadata ... not found" and quietly drops `ultra` to `medium`.
  const { version } = require('@openai/codex/package.json') as { version: string };
  const [major, minor] = version.split('.').map(Number);
  assert.ok(major > 0 || minor >= 155, `bundled @openai/codex ${version} predates 0.155.0`);
});

// ---------------------------------------------------------------------------
// The CLI's own model list (`model/list`)
// ---------------------------------------------------------------------------

const effortRow = (reasoningEffort: string) => ({ reasoningEffort, description: `${reasoningEffort} description` });

/** A `v2/Model` row as Codex 0.177.4's `model/list` sends it, trimmed to the fields CloudCLI reads. */
const cliModel = (
  model: string,
  displayName: string,
  overrides: Record<string, unknown> = {},
) => ({
  id: model,
  model,
  upgrade: null,
  upgradeInfo: null,
  displayName,
  description: `${displayName} description`,
  hidden: false,
  supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map(effortRow),
  defaultReasoningEffort: 'low',
  inputModalities: ['text', 'image'],
  isDefault: false,
  ...overrides,
});

/** The order and flags the real 0.177.4 `model/list` answered with, signed out. */
const CLI_MODEL_LIST = [
  cliModel('gpt-6.3-astra', 'GPT-6.3-Astra', {
    isDefault: true,
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].map(effortRow),
  }),
  cliModel('gpt-6.2-sol', 'GPT-6.2-Sol'),
  cliModel('gpt-6.2-astra', 'GPT-6.2-Astra'),
  cliModel('gpt-6.1-terra', 'GPT-6.1 Terra'),
  cliModel('gpt-6.1-sol', 'GPT-6.1-Sol'),
  cliModel('gpt-6-astra', 'GPT-6-Astra'),
  cliModel('gpt-6-sol', 'GPT-6-Sol', { defaultReasoningEffort: 'medium' }),
  cliModel('gpt-6-luna', 'GPT-6-Luna', { defaultReasoningEffort: 'medium' }),
  cliModel('gpt-5.6-sol', 'GPT-5.6-Sol', { upgrade: 'gpt-6-sol' }),
  cliModel('gpt-daybreak-blue-latest', 'Daybreak Blue', { hidden: true }),
  cliModel('gpt-5.5', 'GPT-5.5', { upgrade: 'gpt-6-sol', defaultReasoningEffort: 'medium' }),
];

test('builds the picker from the CLI model list: newest of each family first, the rest under More models', () => {
  const catalog = buildCodexModelsDefinition(CLI_MODEL_LIST);
  assert.ok(catalog);
  assert.deepEqual(
    catalog.OPTIONS.map((option) => [option.value, option.label, option.group ?? 'quick']),
    [
      ['gpt-6.3-astra', 'GPT-6.3 Astra', 'quick'],
      ['gpt-6.2-sol', 'GPT-6.2 Sol', 'quick'],
      ['gpt-6.1-terra', 'GPT-6.1 Terra', 'quick'],
      ['gpt-6-luna', 'GPT-6 Luna', 'quick'],
      ['gpt-6.2-astra', 'GPT-6.2 Astra', 'more'],
      ['gpt-6.1-sol', 'GPT-6.1 Sol', 'more'],
      ['gpt-6-astra', 'GPT-6 Astra', 'more'],
      ['gpt-6-sol', 'GPT-6 Sol', 'more'],
      ['gpt-5.6-sol', 'GPT-5.6 Sol', 'more'],
      ['gpt-5.5', 'GPT-5.5', 'more'],
    ],
  );
  assert.equal(catalog.DEFAULT, 'gpt-6.3-astra');

  const astra = catalog.OPTIONS[0];
  assert.equal(astra.description, 'GPT-6.3-Astra description');
  assert.equal(astra.effort?.default, 'low');
  assert.deepEqual(astra.effort?.values.at(-1), { value: 'persistent', description: 'persistent description' });
  assert.equal(catalog.OPTIONS.find((option) => option.value === 'gpt-6-luna')?.effort?.default, 'medium');
});

test('defaults to config.toml\'s model when the CLI lists it, else to the CLI default', () => {
  assert.equal(buildCodexModelsDefinition(CLI_MODEL_LIST, 'gpt-6.2-sol')?.DEFAULT, 'gpt-6.2-sol');
  assert.equal(buildCodexModelsDefinition(CLI_MODEL_LIST, 'not-listed')?.DEFAULT, 'gpt-6.3-astra');
  assert.equal(buildCodexModelsDefinition([cliModel('gpt-6-luna', 'GPT-6-Luna')])?.DEFAULT, 'gpt-6-luna');
});

test('keeps every model of a custom provider in the quick list, and ignores unusable rows', () => {
  const catalog = buildCodexModelsDefinition([
    { model: 'llama-4', displayName: 'Llama 4', hidden: false, supportedReasoningEfforts: [] },
    { model: 'qwen-3', displayName: 'Qwen 3', hidden: false },
    { displayName: 'no id' },
    'not a row',
  ]);
  assert.deepEqual(catalog?.OPTIONS.map((option) => [option.value, option.group]), [['llama-4', undefined], ['qwen-3', undefined]]);
  assert.equal(catalog?.OPTIONS[0].effort, undefined);
  assert.equal(buildCodexModelsDefinition([]), null);
  assert.equal(buildCodexModelsDefinition([{ model: 'x', hidden: true }]), null);
});

test('uses the CLI list when the CLI answers, the built-in catalog when it cannot, and refreshes on demand', async () => {
  const calls: boolean[] = [];
  let answer: unknown[] | null = CLI_MODEL_LIST;
  const models = new CodexProviderModels({
    readBedrockTarget: async () => null,
    readConfiguredModel: async () => 'gpt-6.2-sol',
    listCliModels: async (refresh) => {
      calls.push(refresh);
      return answer;
    },
  });

  const fromCli = await models.getSupportedModels();
  assert.equal(fromCli.DEFAULT, 'gpt-6.2-sol');
  assert.equal(fromCli.OPTIONS.length, 10);

  answer = null;
  assert.equal(await models.refreshSupportedModels(), CODEX_PREDEFINED_MODELS);
  assert.deepEqual(calls, [false, true]);
});

test('the built-in catalog keeps the newest model of each family in the quick list', () => {
  assert.equal(CODEX_PREDEFINED_MODELS.DEFAULT, 'gpt-6.3-astra');
  assert.deepEqual(
    CODEX_PREDEFINED_MODELS.OPTIONS.filter((option) => option.group !== 'more').map((option) => option.value),
    ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna'],
  );
  const astra = findCodexModel('gpt-6.3-astra');
  assert.equal(astra?.label, 'GPT-6.3 Astra');
  assert.deepEqual(
    astra?.effort?.values.map((effort) => effort.value),
    ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
  );
});

test('the built-in catalog matches what the bundled CLI\'s model/list reports (signed out)', async () => {
  // A throwaway CODEX_HOME: no login, no config, so the CLI answers from the
  // catalog it bundles — the same one CODEX_PREDEFINED_MODELS is taken from.
  // The bundled CLI, not a newer user install on PATH, which would answer
  // with its own (newer) catalog.
  const codexHome = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-codex-model-list-'));
  const packageJsonPath = require.resolve('@openai/codex/package.json');
  const { bin } = require('@openai/codex/package.json') as { bin: { codex: string } };
  const originalResolveCommand = codexAppServer.resolveCommand;
  codexAppServer.resolveCommand = () => ({
    command: process.execPath,
    args: [path.join(path.dirname(packageJsonPath), bin.codex)],
    env: { ...process.env, CODEX_HOME: codexHome },
  });
  try {
    const catalog = buildCodexModelsDefinition(await codexAppServer.listModels());
    assert.ok(catalog, 'the CLI listed models');
    assert.equal(catalog.DEFAULT, CODEX_PREDEFINED_MODELS.DEFAULT);
    assert.deepEqual(
      catalog.OPTIONS.map((option) => [option.value, option.group, option.effort?.default, option.effort?.values.map((effort) => effort.value)]),
      CODEX_PREDEFINED_MODELS.OPTIONS.map((option) => [option.value, option.group, option.effort?.default, option.effort?.values.map((effort) => effort.value)]),
    );
  } finally {
    codexAppServer.resolveCommand = originalResolveCommand;
    await rm(codexHome, { recursive: true, force: true });
  }
});

test('follows model/list pages until the server has no more', async () => {
  const fixture = fileURLToPath(new URL('./fixtures/fake-codex-app-server.ts', import.meta.url));
  const originalResolveCommand = codexAppServer.resolveCommand;
  codexAppServer.resolveCommand = () => ({
    command: process.execPath,
    args: ['--import', import.meta.resolve('tsx/esm'), fixture],
    env: { ...process.env, FAKE_CODEX_SCENARIO: JSON.stringify({ modelPages: [CLI_MODEL_LIST.slice(0, 3), CLI_MODEL_LIST.slice(3)] }) },
  });
  try {
    const models = await codexAppServer.listModels();
    assert.deepEqual(models.map((model) => (model as { model: string }).model), CLI_MODEL_LIST.map((model) => model.model));
  } finally {
    codexAppServer.resolveCommand = originalResolveCommand;
  }
});

test('bundles a Codex CLI new enough to know GPT-6.3 Astra', () => {
  // GPT-6.3 Astra became the bundled catalog's default in 0.177.3.
  const { version } = require('@openai/codex/package.json') as { version: string };
  const [major, minor, patch] = version.split('.').map(Number);
  assert.ok(major > 0 || minor > 177 || (minor === 177 && patch >= 3), `bundled @openai/codex ${version} predates 0.177.3`);
});
