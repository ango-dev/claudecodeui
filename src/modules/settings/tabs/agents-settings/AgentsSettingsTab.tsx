import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type {
  AgentCategory,
  AgentContextByProvider,
  AgentPermissionPreferences,
  AgentProvider,
  AgentSettingsProject,
  ProviderAuthStatus,
} from '@/shared/types';
import AgentCategoryContentSection from '@/modules/settings/tabs/agents-settings/sections/AgentCategoryContentSection';
import AgentCategoryTabsSection from '@/modules/settings/tabs/agents-settings/sections/AgentCategoryTabsSection';
import AgentSelectorSection from '@/modules/settings/tabs/agents-settings/sections/AgentSelectorSection';
import { LLM_PROVIDERS } from '@/shared/constants';
import { useAgentSettingsCapabilities } from '@/shared/hooks/useProviderCapabilities';

type ProviderAuthStatusByProvider = Record<AgentProvider, ProviderAuthStatus>;

type AgentsSettingsTabProps = {
  providerAuthStatus: ProviderAuthStatusByProvider;
  onProviderLogin: (provider: AgentProvider) => void;
  permissionPreferencesByAgent: Partial<Record<AgentProvider, AgentPermissionPreferences>>;
  onPermissionPreferencesChange: (agent: AgentProvider, value: AgentPermissionPreferences) => void;
  projects: AgentSettingsProject[];
};

const NO_PERMISSION_PREFERENCES: AgentPermissionPreferences = { skipPermissions: false, allow: [], deny: [] };

/**
 * Rendered by Settings for the "agents" tab, hosting per-agent account,
 * permission, MCP, skill and session settings. Every agent gets the same tabs
 * from the server's capability matrix; each tab's content adapts to what the
 * agent supports.
 */
export default function AgentsSettingsTab({
  providerAuthStatus,
  onProviderLogin,
  permissionPreferencesByAgent,
  onPermissionPreferencesChange,
  projects,
}: AgentsSettingsTabProps) {
  const { t } = useTranslation('settings');
  const [selectedAgent, setSelectedAgent] = useState<AgentProvider>('claude');
  const [selectedCategory, setSelectedCategory] = useState<AgentCategory>('account');
  const { capabilities, loadFailed } = useAgentSettingsCapabilities();
  const agentCapabilities = capabilities?.[selectedAgent] ?? null;
  const categories = agentCapabilities?.tabs ?? [];

  // The enabled agents only (LLM_PROVIDERS): Cursor and OpenCode are turned off.
  const visibleAgents = useMemo<AgentProvider[]>(() => [...LLM_PROVIDERS], []);

  const agentContextById = useMemo<AgentContextByProvider>(() => ({
    claude: {
      authStatus: providerAuthStatus.claude,
      onLogin: () => onProviderLogin('claude'),
    },
    cursor: {
      authStatus: providerAuthStatus.cursor,
      onLogin: () => onProviderLogin('cursor'),
    },
    codex: {
      authStatus: providerAuthStatus.codex,
      onLogin: () => onProviderLogin('codex'),
    },
    opencode: {
      authStatus: providerAuthStatus.opencode,
      onLogin: () => onProviderLogin('opencode'),
    },
    antigravity: {
      authStatus: providerAuthStatus.antigravity,
      onLogin: () => onProviderLogin('antigravity'),
    },
  }), [
    onProviderLogin,
    providerAuthStatus.antigravity,
    providerAuthStatus.claude,
    providerAuthStatus.codex,
    providerAuthStatus.cursor,
    providerAuthStatus.opencode,
  ]);

  // Every agent has the same tabs, so the selected one survives an agent switch;
  // falling back to the first only guards against a matrix that lists fewer.
  const activeCategory = categories.includes(selectedCategory) ? selectedCategory : categories[0] ?? 'account';

  return (
    <div className="-mx-4 -mb-4 -mt-2 flex min-h-[300px] min-w-0 flex-col overflow-hidden md:-mx-6 md:-mb-6 md:-mt-2 md:min-h-[500px]">
      <AgentSelectorSection
        agents={visibleAgents}
        selectedAgent={selectedAgent}
        onSelectAgent={setSelectedAgent}
        agentContextById={agentContextById}
      />

      {agentCapabilities ? (
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          <AgentCategoryTabsSection
            categories={categories}
            selectedCategory={activeCategory}
            onSelectCategory={setSelectedCategory}
          />

          <AgentCategoryContentSection
            selectedAgent={selectedAgent}
            selectedCategory={activeCategory}
            capabilities={agentCapabilities}
            agentContextById={agentContextById}
            permissionPreferences={permissionPreferencesByAgent[selectedAgent] ?? NO_PERMISSION_PREFERENCES}
            onPermissionPreferencesChange={(value) => onPermissionPreferencesChange(selectedAgent, value)}
            projects={projects}
          />
        </div>
      ) : (
        <div className="p-4 text-sm text-muted-foreground" role={loadFailed ? 'alert' : 'status'}>
          {loadFailed ? t('agents.capabilitiesLoadFailed') : t('agents.loadingCapabilities')}
        </div>
      )}
    </div>
  );
}
