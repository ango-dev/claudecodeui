import assert from 'node:assert/strict';
import test from 'node:test';

import { ANTIGRAVITY_PREDEFINED_MODELS } from '@/modules/providers/list/antigravity/antigravity-models.provider.js';
import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import { CODEX_PREDEFINED_MODELS } from '@/modules/providers/list/codex/codex-models.provider.js';
import { CURSOR_PREDEFINED_MODELS } from '@/modules/providers/list/cursor/cursor-models.provider.js';
import { OPENCODE_PREDEFINED_MODELS } from '@/modules/providers/list/opencode/opencode-models.provider.js';
import { providerCapabilitiesService } from '@/modules/providers/services/provider-capabilities.service.js';
import type { LLMProvider, ProviderModelsDefinition } from '@/shared/types.js';

/**
 * The full curated catalogs, before OpenCode narrows its list to the upstream
 * providers a machine has connected.
 */
const CURATED_CATALOGS: Record<LLMProvider, ProviderModelsDefinition> = {
  claude: CLAUDE_PREDEFINED_MODELS,
  codex: CODEX_PREDEFINED_MODELS,
  cursor: CURSOR_PREDEFINED_MODELS,
  opencode: OPENCODE_PREDEFINED_MODELS,
  antigravity: ANTIGRAVITY_PREDEFINED_MODELS,
};

test('capability effort levels cover every level a curated model declares', () => {
  // Custom models may declare only these levels, so a level added to a curated
  // model has to be added here too, or users could not give it to their own.
  for (const [provider, catalog] of Object.entries(CURATED_CATALOGS) as Array<[LLMProvider, ProviderModelsDefinition]>) {
    const { effortLevels, supportsEffort } = providerCapabilitiesService.getProviderCapabilities(provider);

    assert.equal(supportsEffort, effortLevels.length > 0, `${provider}: supportsEffort disagrees with effortLevels`);
    assert.equal(new Set(effortLevels).size, effortLevels.length, `${provider}: effortLevels lists a level twice`);

    const declaredLevels = new Set(
      catalog.OPTIONS.flatMap((option) => option.effort?.values.map((level) => level.value) ?? []),
    );
    const missingLevels = [...declaredLevels].filter((level) => !effortLevels.includes(level));
    assert.deepEqual(missingLevels, [], `${provider}: effortLevels misses curated levels`);
  }
});


test('side questions are supported by claude, codex and opencode, not by cursor or antigravity', () => {
  // Cursor has no headless way to ask on the side, and ACP cannot fork an
  // Antigravity session; their menu then offers only Queue · Stop / Send anyway.
  const expected: Record<LLMProvider, boolean> = {
    claude: true,
    codex: true,
    cursor: false,
    opencode: true,
    antigravity: false,
  };
  for (const [provider, supported] of Object.entries(expected) as Array<[LLMProvider, boolean]>) {
    const capabilities = providerCapabilitiesService.getProviderCapabilities(provider) as unknown as Record<string, unknown>;
    assert.equal(capabilities.supportsSideQuestions, supported, `${provider}: supportsSideQuestions`);
  }
});

test('the capability matrix lists only the enabled agents', () => {
  // Cursor and OpenCode keep their rows for merging with CloudCLI, but are
  // turned off: the composer and the capabilities endpoint never see them.
  assert.deepEqual(
    providerCapabilitiesService.listAllProviderCapabilities().map((capabilities) => capabilities.provider),
    ['claude', 'codex', 'antigravity'],
  );
});

test('every enabled agent offers the same Settings tabs, and each disabled control says why', () => {
  const rows = providerCapabilitiesService.listAllProviderCapabilities();
  assert.deepEqual(rows.map((row) => row.provider), ['claude', 'codex', 'antigravity']);
  for (const row of rows) {
    const settings = row.settings;
    assert.ok(settings, `${row.provider}: has settings capabilities`);
    assert.deepEqual(settings.tabs, ['account', 'model', 'permissions', 'mcp', 'skills', 'sessions'], row.provider);

    const supports = [
      settings.permissions.skipPrompts,
      settings.permissions.externalRules,
      settings.skills.support,
      ...Object.values(settings.permissions.ruleLists),
      ...Object.values(settings.mcp.scopes),
      ...Object.values(settings.mcp.transports),
      ...Object.values(settings.mcp.fields),
    ];
    for (const support of supports) {
      if (!support.supported) {
        assert.match(support.reason, /^[a-zA-Z]+$/, `${row.provider}: a disabled control carries a translation key`);
      }
    }
    // Every supported MCP scope says which file it is stored in.
    for (const [scope, support] of Object.entries(settings.mcp.scopes)) {
      assert.equal(Boolean(settings.mcp.configPaths[scope as keyof typeof settings.mcp.configPaths]), support.supported, `${row.provider}: ${scope} path`);
    }
    if (settings.sessions.ideListing.mode !== 'configurable') {
      assert.ok(settings.sessions.ideListing.reason, `${row.provider}: a fixed IDE listing says why`);
    }
  }
});

test('IDE listing: Claude is configurable, Codex always lists, Antigravity cannot', () => {
  const modes = Object.fromEntries(providerCapabilitiesService.listAllProviderCapabilities()
    .map((row) => [row.provider, row.settings?.sessions.ideListing.mode]));
  assert.deepEqual(modes, { claude: 'configurable', codex: 'always', antigravity: 'unsupported' });
});
