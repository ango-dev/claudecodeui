import { describe, expect, it, vi } from 'vitest';
import { createRef } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';

import '@/modules/i18n';
import type { LLMProvider, ProviderModelsDefinition } from '@/shared/types';

// A new chat on Antigravity before `agy` is signed in has no model: the
// provider card and the line under it must say so, not "Ready to use
// Antigravity with ." around an empty model name.

vi.mock('@/modules/task-master', () => ({ NextTaskBanner: () => null }));

const { default: ProviderSelectionEmptyState } = await import('@/modules/chat/transcript/ProviderSelectionEmptyState');

const renderEmptyState = (antigravity: ProviderModelsDefinition, model: string) => {
  const providerModels: Record<LLMProvider, string> = {
    claude: 'default', cursor: 'gpt-5.3-codex', codex: 'gpt-5.6-sol', opencode: 'x', antigravity: model,
  };
  render(
    <ProviderSelectionEmptyState
      selectedSession={null}
      currentSessionId={null}
      provider="antigravity"
      setProvider={() => {}}
      textareaRef={createRef<HTMLTextAreaElement>()}
      providerModels={providerModels}
      setProviderModel={() => {}}
      providerModelCatalog={{ antigravity }}
      providerModelActions={{} as never}
      providerModelsLoading={false}
      tasksEnabled={false}
      isTaskMasterInstalled={false}
      setInput={() => {}}
    />,
  );
};

describe('new-chat card for Antigravity', () => {
  it('says there is no model yet and where to sign in', () => {
    renderEmptyState({ OPTIONS: [], DEFAULT: '' }, '');

    expect(screen.getByText('Antigravity')).toBeTruthy();
    expect(screen.getByText('No model yet')).toBeTruthy();
    expect(screen.getByText('No models yet. Sign in under Settings → Agents.')).toBeTruthy();
    expect(screen.queryByText(/Ready to use Antigravity/)).toBeNull();
  });

  it('names the model once the server lists one', () => {
    renderEmptyState({ OPTIONS: [{ value: 'gemini-4-neon', label: 'Gemini 4 Neon' }], DEFAULT: 'gemini-4-neon' }, 'gemini-4-neon');

    expect(screen.getByText('Gemini 4 Neon')).toBeTruthy();
    expect(screen.getByText('Ready to use Antigravity with gemini-4-neon. Start typing your message below.')).toBeTruthy();
  });
});

describe('new-chat model picker', () => {
  it('lists Claude Code, Codex and Antigravity, and never Cursor or OpenCode', () => {
    // cmdk measures its list; jsdom has no ResizeObserver.
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    // cmdk also scrolls the active item into view, which jsdom does not implement.
    Element.prototype.scrollIntoView ??= () => {};
    localStorage.removeItem('model-groups-collapsed');
    const providerModels: Record<LLMProvider, string> = {
      claude: 'default', cursor: 'auto', codex: 'gpt-6.3-astra', opencode: 'x', antigravity: 'gemini-4-neon',
    };
    const catalog = (value: string, label: string): ProviderModelsDefinition => ({ OPTIONS: [{ value, label }], DEFAULT: value });
    render(
      <ProviderSelectionEmptyState
        selectedSession={null}
        currentSessionId={null}
        provider="claude"
        setProvider={() => {}}
        textareaRef={createRef<HTMLTextAreaElement>()}
        providerModels={providerModels}
        setProviderModel={() => {}}
        providerModelCatalog={{
          claude: catalog('default', 'Claude Default'),
          codex: catalog('gpt-6.3-astra', 'GPT-6.3 Astra'),
          antigravity: catalog('gemini-4-neon', 'Gemini 4 Neon'),
          // A catalog for a turned-off agent left over in state is not shown.
          cursor: catalog('auto', 'Cursor Auto'),
          opencode: catalog('x', 'OpenCode X'),
        }}
        providerModelActions={{} as never}
        providerModelsLoading={false}
        tasksEnabled={false}
        isTaskMasterInstalled={false}
        setInput={() => {}}
      />,
    );

    // The card names the agent as well as the model: with three agents, both matter.
    expect(screen.getByText('Claude')).toBeTruthy();
    fireEvent.click(screen.getByText('Click to change model'));

    // cmdk hides its group headings from the accessibility tree.
    const headings = screen.getAllByRole('button', { expanded: true, hidden: true }).map((heading) => heading.textContent);
    expect(headings).toEqual(['Anthropic1', 'OpenAI1', 'Antigravity1']);
    expect(screen.queryByText('Cursor Auto')).toBeNull();
    expect(screen.queryByText('OpenCode X')).toBeNull();
    vi.unstubAllGlobals();
  });
});
