import { useCallback, useMemo, useSyncExternalStore } from 'react';

import { readUserPreference, subscribeToUserPreferences, writeUserPreference } from '@/shared/userSettings';
import type { AgentChatDefaults, LLMProvider } from '@/shared/types';

const NOTHING_SET: AgentChatDefaults = { model: null, effort: null };

const readText = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

function readStored(stored: unknown, provider: LLMProvider): AgentChatDefaults {
  const entry = stored && typeof stored === 'object' ? (stored as Record<string, unknown>)[provider] : null;
  if (!entry || typeof entry !== 'object') return NOTHING_SET;
  const { model, effort } = entry as Record<string, unknown>;
  return { model: readText(model), effort: readText(effort) };
}

/**
 * The model and effort the user wants new chats with an agent to start with,
 * and how to change them. Stored with the user's other preferences, so they
 * hold on every device. Used by the settings module's Model tab, which sets
 * them, and by the chat module's provider state, which starts new chats there.
 */
export function useAgentChatDefaults(provider: LLMProvider): {
  defaults: AgentChatDefaults;
  setDefaults: (defaults: AgentChatDefaults) => void;
} {
  const stored = useSyncExternalStore(subscribeToUserPreferences, () => readUserPreference<unknown>('agentChatDefaults', null));
  const defaults = useMemo(() => readStored(stored, provider), [provider, stored]);
  const setDefaults = useCallback((next: AgentChatDefaults) => {
    // Read again, so that another agent's choice made meanwhile is kept.
    const current = readUserPreference<Record<string, unknown>>('agentChatDefaults', {});
    writeUserPreference('agentChatDefaults', { ...current, [provider]: next });
  }, [provider]);
  return { defaults, setDefaults };
}
