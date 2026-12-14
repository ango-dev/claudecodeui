import { useCallback, useEffect, useRef, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { AgentPermissionRuleList, AgentPermissionSettings, AgentProvider } from '@/shared/types';

type PermissionSettingsResponse = { data?: AgentPermissionSettings };

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Used by PermissionsContent (Settings -> Agents -> Permissions) to load and
 * save the permission settings an agent keeps in its own config files: rule
 * lists (Codex's rules file, agy's settings.json), defaults such as Claude's
 * `permissions.defaultMode`, and the read-only rule files it also applies.
 *
 * Each save sends only what changed and adopts the server's answer, which is
 * the file as written, so the panel never shows a value the agent will not see.
 */
export function useAgentPermissionSettings(agent: AgentProvider) {
  // The agent's files live on the server: null until it answers, so the panel
  // shows a loading line instead of empty lists.
  const [settings, setSettings] = useState<AgentPermissionSettings | null>(null);
  // Why the load failed (unreadable file, server too old), shown instead of the file-backed controls.
  const [loadError, setLoadError] = useState<string | null>(null);
  // Why the last save was refused (an invalid rule, a file the agent cannot parse); cleared by the next save.
  const [saveError, setSaveError] = useState<string | null>(null);
  // Ignores answers for an agent the user has already switched away from.
  const activeAgentRef = useRef(agent);

  // PermissionsContent is keyed by agent, so each agent starts from fresh state;
  // the ref only drops answers that arrive after a switch.
  useEffect(() => {
    activeAgentRef.current = agent;

    void (async () => {
      try {
        const payload = await readApiJson<PermissionSettingsResponse>(await api.providers.permissions(agent));
        if (activeAgentRef.current === agent) {
          setSettings(payload.data ?? null);
        }
      } catch (error) {
        console.error(`Error loading ${agent} permission settings:`, error);
        if (activeAgentRef.current === agent) {
          setLoadError(errorText(error));
        }
      }
    })();
  }, [agent]);

  const save = useCallback(async (update: {
    rules?: Partial<Record<AgentPermissionRuleList, string[]>>;
    defaults?: Record<string, string | null>;
  }): Promise<boolean> => {
    setSaveError(null);
    try {
      const payload = await readApiJson<PermissionSettingsResponse>(await api.providers.savePermissions(agent, update));
      if (activeAgentRef.current === agent && payload.data) {
        setSettings(payload.data);
      }
      return true;
    } catch (error) {
      if (activeAgentRef.current === agent) {
        setSaveError(errorText(error));
      }
      return false;
    }
  }, [agent]);

  return { settings, loadError, saveError, save };
}
