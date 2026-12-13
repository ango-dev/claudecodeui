import assert from 'node:assert/strict';

import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { resetUserPreferences, writeUserPreference } from '@/shared/userSettings';
import type { ProviderModelsDefinition } from '@/shared/types';

// These tests choose Codex, so the agents other than Claude Code are shown
// (this fork hides them by default; see agentVisibility).
vi.mock('@/shared/agentVisibility', () => ({
  isAgentVisible: () => true,
  useShowOtherAgents: () => true,
  getShowOtherAgents: () => true,
  loadAgentVisibility: async () => undefined,
}));

/**
 * The Codex CLI that CloudCLI bundles has no metadata for gpt-5.4, so the
 * server catalog no longer lists GPT-5.4, and any model the CLI does not know
 * runs on its fallback metadata. These tests pin the client half: a Codex
 * user's composer lands on the catalog default, both in a new browser and in
 * one that remembered GPT-5.4.
 */

const CODEX_CATALOG: ProviderModelsDefinition = {
  OPTIONS: [
    { value: 'gpt-6.3-astra', label: 'GPT-6.3 Astra' },
    { value: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' },
    { value: 'gpt-5.5', label: 'GPT-5.5', group: 'more' },
  ],
  DEFAULT: 'gpt-6.3-astra',
};

// What GET /api/providers/codex/models answers with; null keeps the catalog
// unloaded, which is the window the composer's pre-catalog fallback covers.
let codexCatalog: ProviderModelsDefinition | null = null;

const okJson = (data: unknown) => Promise.resolve({
  ok: true,
  json: async () => data,
});

vi.mock('@/shared/api', () => ({
  api: {
    user: {
      preferences: () => okJson({ success: true, preferences: {} }),
      savePreferences: () => okJson({ success: true, preferences: {} }),
    },
    providers: {
      models: (provider: string) => okJson({
        success: true,
        data: provider === 'codex' && codexCatalog ? { models: codexCatalog } : null,
      }),
      capabilities: () => okJson({ success: true, data: null }),
      sessionActiveModel: () => okJson({ success: true, data: null }),
      setSessionActiveModel: () => okJson({ success: true, data: null }),
      setSessionActiveEffort: () => okJson({ success: true, data: null }),
    },
  },
}));

const renderCodexProviderState = async () => {
  // The provider follows the user through the preference store, while the
  // per-provider model is per-browser localStorage.
  writeUserPreference('selectedProvider', 'codex');
  const { useChatProviderState } = await import(
    '@/modules/chat/hooks/useChatProviderState'
  );
  return renderHook(() =>
    useChatProviderState({ selectedSession: null, selectedProject: null }),
  );
};

beforeEach(() => {
  localStorage.clear();
  resetUserPreferences();
  codexCatalog = null;
});

afterEach(() => {
  vi.resetModules();
});

test('a new browser starts Codex chats on the catalog default before the catalog loads', async () => {
  const { result } = await renderCodexProviderState();

  await waitFor(() => {
    assert.equal(result.current.provider, 'codex');
  });
  assert.equal(result.current.currentProviderModel, 'gpt-6.3-astra');
});

test('a browser that remembered GPT-5.4 moves to the catalog default once the catalog loads', async () => {
  localStorage.setItem('codex-model', 'gpt-5.4');
  codexCatalog = CODEX_CATALOG;

  const { result } = await renderCodexProviderState();

  await waitFor(() => {
    assert.equal(result.current.providerModelCatalog.codex?.DEFAULT, 'gpt-6.3-astra');
    assert.equal(result.current.currentProviderModel, 'gpt-6.3-astra');
  });
  assert.equal(localStorage.getItem('codex-model'), 'gpt-6.3-astra');
});
