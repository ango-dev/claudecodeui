import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import {
  buildClaudeModelsDefinition,
  CLAUDE_PREDEFINED_MODELS,
  CLAUDE_ULTRACODE_EFFORT,
  ClaudeProviderModels,
  extractClaudeEventModel,
  findClaudeModelOption,
} from '@/modules/providers/list/claude/claude-models.provider.js';

const SESSION_ID = 'session-1';

// Pinned versions as Claude Code's own model picker declares them: id, effort default,
// whether xhigh is offered. `null` marks a model with no effort control.
const PINNED_MODELS: ReadonlyArray<[id: string, defaultEffort: string | null, xhigh: boolean]> = [
  ['claude-fable-5-2', 'medium', true],
  ['claude-fable-5-1', 'high', true],
  ['claude-fable-5', 'high', true],
  ['claude-opus-5-6', 'medium', true],
  ['claude-opus-5-5', 'medium', true],
  ['claude-opus-5', 'high', true],
  ['claude-opus-4-8', 'high', true],
  ['claude-opus-4-7', 'xhigh', true],
  ['claude-opus-4-6', 'high', false],
  ['claude-sonnet-5-6', 'medium', true],
  ['claude-sonnet-5-5', 'medium', true],
  ['claude-sonnet-5', 'high', true],
  ['claude-sonnet-4-6', 'high', false],
  ['claude-haiku-5-5', 'medium', true],
  ['claude-haiku-4-5-20251001', null, false],
];

test('offers each pinned version with the effort levels and default Claude Code uses for it', () => {
  for (const [id, defaultEffort, xhigh] of PINNED_MODELS) {
    const option = findClaudeModelOption(id);
    assert.ok(option, `${id} is missing from the catalog`);

    if (defaultEffort === null) {
      assert.equal(option.effort, undefined, `${id} should have no effort control`);
      continue;
    }

    const levels = option.effort?.values.map((level) => level.value) ?? [];
    assert.equal(option.effort?.default, defaultEffort, `${id} default effort`);
    assert.ok(levels.includes(defaultEffort), `${id} default must be one of its levels`);
    assert.equal(levels.includes('xhigh'), xhigh, `${id} xhigh`);
  }
});

test('offers ultracode only on xhigh-capable pinned versions outside the Haiku family', () => {
  for (const [id, , xhigh] of PINNED_MODELS) {
    const levels = findClaudeModelOption(id)?.effort?.values.map((level) => level.value) ?? [];
    const expected = xhigh && !id.startsWith('claude-haiku-');
    assert.equal(levels.includes(CLAUDE_ULTRACODE_EFFORT), expected, `${id} ultracode`);
  }
});

test('keeps the aliases first, the default unchanged, and every model id unique', () => {
  const values = CLAUDE_PREDEFINED_MODELS.OPTIONS.map((option) => option.value);

  assert.equal(CLAUDE_PREDEFINED_MODELS.DEFAULT, 'default');
  assert.deepEqual(values.slice(0, 9), [
    'default', 'best', 'fable', 'sonnet', 'sonnet[1m]', 'opus', 'opus[1m]', 'haiku', 'opusplan',
  ]);
  assert.equal(new Set(values).size, values.length);
});

test('offers Haiku the effort levels Claude Code accepts for it, starting at its own default', () => {
  const haikuEffort = findClaudeModelOption('haiku')?.effort;
  const levels = haikuEffort?.values.map((level) => level.value);

  assert.deepEqual(levels, ['low', 'medium', 'high', 'xhigh', 'max']);
  // The level Claude Code runs Haiku at when none is sent, so adding the control changes nothing by itself.
  assert.equal(haikuEffort?.default, 'medium');
  assert.equal(levels?.includes(CLAUDE_ULTRACODE_EFFORT), false);
});

test('ignores the <synthetic> placeholder Claude Code stamps on synthesized rows', () => {
  assert.equal(
    extractClaudeEventModel(
      { sessionId: SESSION_ID, message: { model: '<synthetic>' } },
    ),
    null,
  );
  assert.equal(
    extractClaudeEventModel({ sessionId: SESSION_ID, model: '<synthetic>' }),
    null,
  );
});

test('still surfaces real model ids from message and event fields', () => {
  assert.equal(
    extractClaudeEventModel(
      { sessionId: SESSION_ID, message: { model: 'claude-sonnet-5' } },
    ),
    'claude-sonnet-5',
  );
  assert.equal(
    extractClaudeEventModel({ sessionId: SESSION_ID, model: 'opus' }),
    'opus',
  );
});

test('skips a placeholder content part so a later real model tag still wins', () => {
  assert.equal(
    extractClaudeEventModel(
      {
        sessionId: SESSION_ID,
        message: {
          content: [
            { text: '<model><synthetic></model>' },
            { text: '<model>claude-sonnet-5</model>' },
          ],
        },
      },
    ),
    'claude-sonnet-5',
  );
});

test('a placeholder stdout hit does not shadow a real <model> tag in the same text', () => {
  const text = '<local-command-stdout>Set model to <synthetic></local-command-stdout>'
    + '<model>claude-sonnet-5</model>';
  assert.equal(
    extractClaudeEventModel(
      { sessionId: SESSION_ID, message: { content: text } },
    ),
    'claude-sonnet-5',
  );
  assert.equal(
    extractClaudeEventModel(
      { sessionId: SESSION_ID, message: { content: [{ text }] } },
    ),
    'claude-sonnet-5',
  );
});

test('falls back to the message model when every content hit is a placeholder', () => {
  assert.equal(
    extractClaudeEventModel(
      {
        sessionId: SESSION_ID,
        message: {
          content: '<model><synthetic></model>',
          model: 'claude-sonnet-5',
        },
      },
    ),
    'claude-sonnet-5',
  );
});

const CLAUDE_CODE_MODELS = [
  {
    value: 'default',
    resolvedModel: 'claude-sonnet-5-6',
    displayName: 'Default (recommended)',
    description: 'Sonnet 5.6 · Efficient for routine tasks',
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] as const,
  },
  {
    value: 'sonnet',
    resolvedModel: 'claude-sonnet-5-6',
    displayName: 'Sonnet',
    description: 'Sonnet 5.6 · Efficient for routine tasks',
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] as const,
  },
  {
    value: 'opus',
    resolvedModel: 'claude-opus-5-6',
    displayName: 'Opus',
    description: 'Opus 5.6 · Best for everyday, complex tasks',
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] as const,
  },
  {
    value: 'haiku',
    resolvedModel: 'claude-haiku-4-5',
    displayName: 'Haiku',
    description: 'Haiku 4.5 · Fastest for quick answers',
  },
];

test('Claude Code\'s model list becomes the catalog, named after what each alias resolves to', () => {
  const catalog = buildClaudeModelsDefinition(CLAUDE_CODE_MODELS.map((model) => ({
    ...model,
    supportedEffortLevels: model.supportedEffortLevels ? [...model.supportedEffortLevels] : undefined,
  })));
  const primary = catalog.OPTIONS.filter((option) => !option.group);

  assert.equal(catalog.DEFAULT, 'default');
  // This Claude Code's haiku alias still runs Haiku 4.5: the newest Haiku takes its place.
  assert.deepEqual(primary.map((option) => option.label), ['Default (Sonnet 5.6)', 'Opus 5.6', 'Sonnet 5.6', 'Haiku 5.5']);
  assert.equal(primary[3].value, 'claude-haiku-5-5');
  assert.equal(primary[1].description, 'Best for everyday, complex tasks');
  assert.equal(primary[1].effort?.default, 'medium', 'what Claude Code runs Opus 5.6 at');
  assert.ok(primary[1].effort?.values.some((value) => value.value === 'ultracode'), 'xhigh models offer ultracode');
  assert.equal(primary[3].effort?.default, 'medium', 'the newest Haiku brings its own effort levels');
  assert.ok(!primary[3].effort?.values.some((value) => value.value === 'ultracode'), 'no ultracode for Haiku');

  const more = catalog.OPTIONS.filter((option) => option.group === 'more').map((option) => option.value);
  assert.ok(more.includes('claude-opus-4-8'));
  assert.ok(!more.includes('claude-haiku-4-5'), 'an earlier model an alias already resolves to is not listed twice');
  assert.ok(more.includes('haiku'), 'the alias running the older model moves to More models');
});

test('the quick list always offers each family\'s newest model, whatever its alias runs', () => {
  // A Claude Code whose fable alias runs an earlier Fable (an older release,
  // or a provider it maps to one), and which lists the newest by full id.
  const catalog = buildClaudeModelsDefinition([
    { value: 'default', resolvedModel: 'claude-opus-5-6', displayName: 'Default (recommended)', description: 'Opus 5.6 · Best for everyday, complex tasks' },
    { value: 'opus', resolvedModel: 'claude-opus-5-6', displayName: 'Opus 5.6', description: 'Best for everyday, complex tasks', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { value: 'fable', resolvedModel: 'claude-fable-5', displayName: 'Fable 5', description: 'Most capable for your hardest and longest-running tasks', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { value: 'claude-fable-5-2', displayName: 'Fable 5.2', description: 'Most capable for your hardest and longest-running tasks' },
    { value: 'claude-fable-5-1', displayName: 'Fable 5.1', description: 'Most capable for your hardest and longest-running tasks' },
  ] as never);
  const primary = catalog.OPTIONS.filter((option) => !option.group);
  const more = catalog.OPTIONS.filter((option) => option.group === 'more');

  assert.deepEqual(primary.map((option) => option.label), ['Default (Opus 5.6)', 'Opus 5.6', 'Fable 5.2']);
  assert.equal(primary[2].value, 'claude-fable-5-2');
  assert.equal(primary[2].effort?.default, 'medium', 'Fable 5.2\'s own effort default, from the pinned list');
  assert.ok(!more.some((option) => option.value === 'claude-fable-5-2'), 'not listed twice');
  assert.equal(more.find((option) => option.value === 'fable')?.label, 'Fable 5', 'the alias moves to More models under what it runs');

  // An older Claude Code that does not know the newest Fable at all still offers it.
  const older = buildClaudeModelsDefinition([
    { value: 'default', resolvedModel: 'claude-opus-5-6', displayName: 'Default (recommended)' },
    { value: 'fable', resolvedModel: 'claude-fable-5-1', displayName: 'Fable 5.1' },
  ] as never);
  assert.deepEqual(older.OPTIONS.filter((option) => !option.group).map((option) => option.label), ['Default (Opus 5.6)', 'Fable 5.2']);

  // When the alias already runs the newest, nothing changes.
  const current = buildClaudeModelsDefinition([
    { value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Fable 5.2' },
  ] as never);
  assert.deepEqual(current.OPTIONS.filter((option) => !option.group).map((option) => option.value), ['fable']);
});

test('the Claude catalog falls back to the static list when Claude Code cannot be read', async () => {
  const unavailable = new ClaudeProviderModels({ loadInitialization: async () => null, readBedrockTarget: async () => null });
  assert.equal(await unavailable.getSupportedModels(), CLAUDE_PREDEFINED_MODELS);

  const available = new ClaudeProviderModels({
    loadInitialization: async () => ({ models: [CLAUDE_CODE_MODELS[2]] as never, commands: [] }),
    readBedrockTarget: async () => null,
  });
  assert.equal((await available.getSupportedModels()).OPTIONS[0].label, 'Opus 5.6');
});

test('a Claude Code that names models in displayName and lists full ids still gives one clean entry per model', () => {
  const catalog = buildClaudeModelsDefinition([
    { value: 'default', resolvedModel: 'claude-opus-5-6', displayName: 'Default (recommended)', description: 'For complex work and everyday tasks' },
    { value: 'opus', resolvedModel: 'claude-opus-5-6', displayName: 'Opus', description: 'Best for everyday, complex tasks' },
    { value: 'opus[1m]', resolvedModel: 'claude-opus-5-6[1m]', displayName: 'Opus (1M context)', description: 'Best for everyday, complex tasks' },
    { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku', description: 'Fastest for quick answers' },
    { value: 'claude-opus-5-6', displayName: 'Opus 5.6', description: 'Best for everyday, complex tasks' },
    { value: 'claude-opus-4-8', displayName: 'Opus 4.8', description: 'For complex work and everyday tasks' },
    { value: 'claude-haiku-4-5', displayName: 'Haiku 4.5', description: 'Fastest for quick answers' },
  ] as never);

  const primary = catalog.OPTIONS.filter((option) => !option.group).map((option) => option.label);
  const more = catalog.OPTIONS.filter((option) => option.group === 'more').map((option) => option.label);
  assert.deepEqual(primary, ['Default (Opus 5.6)', 'Opus 5.6', 'Haiku 5.5'], 'names, not summaries, and one entry per model');
  assert.deepEqual(more.slice(0, 4), ['Fable 5.2', 'Fable 5.1', 'Fable 5', 'Opus 5.5'], 'other versions by family, newest first, as Claude Code\'s picker lists them');
  assert.ok(more.includes('Opus 4.8'));
  assert.equal(new Set(more).size, more.length, 'no model twice');
  assert.ok(!more.includes('Opus 5.6'), 'what the main list offers is not repeated');
});

test('a Claude Code from before Opus and Sonnet 5.6 still offers both in the quick list', () => {
  // Claude Code learned 5.6 in 2.1.354; an older install's aliases run 5.5.
  const levels = ['low', 'medium', 'high', 'xhigh', 'max'];
  const catalog = buildClaudeModelsDefinition([
    { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)' },
    { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus', supportsEffort: true, supportedEffortLevels: levels },
    { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet', supportsEffort: true, supportedEffortLevels: levels },
  ] as never);
  const primary = catalog.OPTIONS.filter((option) => !option.group);

  assert.deepEqual(primary.map((option) => option.value), ['default', 'claude-opus-5-6', 'claude-sonnet-5-6']);
  assert.deepEqual(primary.map((option) => option.label), ['Default (Opus 5.5)', 'Opus 5.6', 'Sonnet 5.6']);
  assert.equal(primary[1].effort?.default, 'medium');
  assert.equal(catalog.OPTIONS.find((option) => option.value === 'opus')?.group, 'more', 'the alias stays available as Opus 5.5');
});

// A session's transcript is its own file, written under the provider's id,
// which differs from the app session id for a forked session or a chat that
// started fresh after its context was cleared. The model in use is read from
// that file whatever id its events carry.
test('the current model is read from a session whose app id differs from its provider id', { concurrency: false }, async () => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'claude-current-model-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  try {
    const transcriptPath = path.join(tempDirectory, 'native-fork-1.jsonl');
    await writeFile(transcriptPath, `${[
      { type: 'user', sessionId: 'native-fork-1', message: { role: 'user', content: 'hi' } },
      { type: 'assistant', sessionId: 'native-fork-1', message: { role: 'assistant', model: 'claude-sonnet-5', content: [{ type: 'text', text: 'hello' }] } },
    ].map((line) => JSON.stringify(line)).join('\n')}\n`, 'utf8');
    sessionsDb.createAppSession('app-fork-1', 'claude', tempDirectory);
    sessionsDb.assignProviderSessionId('app-fork-1', 'native-fork-1');
    // The indexer records the transcript on the row its provider id maps to.
    sessionsDb.createSession('native-fork-1', 'claude', tempDirectory, undefined, undefined, undefined, transcriptPath);

    const current = await new ClaudeProviderModels().getCurrentActiveModel('app-fork-1');
    assert.equal(current.model, 'claude-sonnet-5');
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('a model newer than this app knows appears from Claude Code\'s own list, without an app update', async () => {
  const refreshes: Array<boolean | undefined> = [];
  const models = new ClaudeProviderModels({
    loadInitialization: async (options) => {
      refreshes.push(options?.refresh);
      return {
        models: [
          { value: 'default', resolvedModel: 'claude-opus-9-1', displayName: 'Default (recommended)' },
          { value: 'opus', resolvedModel: 'claude-opus-9-1', displayName: 'Opus', supportsEffort: true, supportedEffortLevels: ['low', 'high'] },
        ] as never,
        commands: [],
      };
    },
    readBedrockTarget: async () => null,
  });
  const labels = (await models.refreshSupportedModels()).OPTIONS.filter((option) => !option.group).map((option) => option.label);
  assert.deepEqual(labels, ['Default (Opus 9.1)', 'Opus 9.1']);
  assert.deepEqual(refreshes, [true], 'a refresh asks Claude Code again');
});
