import { useEffect, useState } from 'react';

import { api } from '@/shared/api';
import type { AgentSettingsCapabilities, LLMProvider } from '@/shared/types';

/**
 * The backend-owned answer to "what can this provider actually do".
 *
 * Only the fields consumers outside chat need are declared; the matrix itself
 * is larger and lives in `provider-capabilities.service.ts`.
 */
type ProviderCapabilityRow = {
  provider: LLMProvider;
  supportsSessionForking?: boolean;
  settings?: AgentSettingsCapabilities;
};

/**
 * Cached at module scope because the matrix is static for the life of the
 * server process and more than one part of the UI asks for it. Without this,
 * opening the sidebar would refetch it on every mount.
 */
let cachedCapabilities: Partial<Record<LLMProvider, ProviderCapabilityRow>> | null = null;
let inFlightRequest: Promise<Partial<Record<LLMProvider, ProviderCapabilityRow>>> | null = null;

async function loadCapabilities(): Promise<Partial<Record<LLMProvider, ProviderCapabilityRow>>> {
  if (cachedCapabilities) {
    return cachedCapabilities;
  }
  if (inFlightRequest) {
    return inFlightRequest;
  }

  inFlightRequest = (async () => {
    try {
      const response = await api.providers.capabilities();
      const body = (await response.json()) as { success?: boolean; data?: { providers?: ProviderCapabilityRow[] } };
      const rows = body.success && Array.isArray(body.data?.providers) ? body.data.providers : [];
      const byProvider: Partial<Record<LLMProvider, ProviderCapabilityRow>> = {};
      for (const row of rows) {
        byProvider[row.provider] = row;
      }
      cachedCapabilities = byProvider;
      return byProvider;
    } catch (error) {
      console.error('Error loading provider capabilities:', error);
      // Not cached: a transient failure should not disable affordances for the
      // rest of the session.
      return {};
    } finally {
      inFlightRequest = null;
    }
  })();

  return inFlightRequest;
}

/**
 * Reports which providers can branch a session's transcript.
 *
 * Empty until the matrix loads, so an affordance is never offered and then
 * withdrawn.
 */
export function useSessionForkingProviders(): Set<LLMProvider> {
  const [providers, setProviders] = useState<Set<LLMProvider>>(() => new Set());

  useEffect(() => {
    let cancelled = false;

    void loadCapabilities().then((capabilities) => {
      if (cancelled) return;
      const forkable = new Set<LLMProvider>();
      for (const row of Object.values(capabilities)) {
        if (row?.supportsSessionForking) {
          forkable.add(row.provider);
        }
      }
      setProviders(forkable);
    });

    return () => {
      cancelled = true;
    };
  }, []);

  return providers;
}

/**
 * Used by the settings module's Agents tab: what each agent's settings page
 * can offer (`settings` on each capability row), so every agent is drawn with
 * the same tabs and controls and the server decides which are enabled.
 *
 * `capabilities` is null until the matrix loads; `loadFailed` is set when the
 * request failed, so the tab can say so instead of loading forever.
 */
export function useAgentSettingsCapabilities(): {
  capabilities: Partial<Record<LLMProvider, AgentSettingsCapabilities>> | null;
  loadFailed: boolean;
} {
  // Null until the matrix arrives, so no control is drawn enabled and then withdrawn.
  const [capabilities, setCapabilities] = useState<Partial<Record<LLMProvider, AgentSettingsCapabilities>> | null>(
    () => (cachedCapabilities ? collectSettings(cachedCapabilities) : null),
  );
  // A failed request reads as an empty matrix; this tells it apart from one still loading.
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void loadCapabilities().then((rows) => {
      if (cancelled) return;
      const settings = collectSettings(rows);
      if (Object.keys(settings).length === 0) {
        setLoadFailed(true);
        return;
      }
      setCapabilities(settings);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return { capabilities, loadFailed };
}

function collectSettings(
  rows: Partial<Record<LLMProvider, ProviderCapabilityRow>>,
): Partial<Record<LLMProvider, AgentSettingsCapabilities>> {
  const settings: Partial<Record<LLMProvider, AgentSettingsCapabilities>> = {};
  for (const row of Object.values(rows)) {
    if (row?.settings) {
      settings[row.provider] = row.settings;
    }
  }
  return settings;
}
