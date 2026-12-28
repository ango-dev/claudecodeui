import type {
  AgentCategory,
  AgentContextByProvider,
  AgentPermissionPreferences,
  AgentProvider,
  AgentSettingsCapabilities,
  AgentSettingsProject,
  McpProject,
  SkillsProject,
} from '@/shared/types';
import { McpServers } from '@/modules/mcp';
import { ProviderSkills } from '@/modules/skills';
import AccountContent from '@/modules/settings/tabs/agents-settings/sections/content/AccountContent';
import ChatDefaultsContent from '@/modules/settings/tabs/agents-settings/sections/content/ChatDefaultsContent';
import IdeSessionsSetting from '@/modules/settings/tabs/agents-settings/sections/content/IdeSessionsSetting';
import PermissionsContent from '@/modules/settings/tabs/agents-settings/sections/content/PermissionsContent';
import { UnsupportedSettingNote } from '@/shared/ui';

type AgentCategoryContentSectionProps = {
  selectedAgent: AgentProvider;
  selectedCategory: AgentCategory;
  capabilities: AgentSettingsCapabilities;
  agentContextById: AgentContextByProvider;
  permissionPreferences: AgentPermissionPreferences;
  onPermissionPreferencesChange: (value: AgentPermissionPreferences) => void;
  projects: AgentSettingsProject[];
};

/**
 * Rendered by AgentsSettingsTab to show the panel for the selected agent and
 * category. The same panel renders for every agent; the agent's capabilities
 * decide what it enables.
 */
export default function AgentCategoryContentSection({
  selectedAgent,
  selectedCategory,
  capabilities,
  agentContextById,
  permissionPreferences,
  onPermissionPreferencesChange,
  projects,
}: AgentCategoryContentSectionProps) {
  // AgentSettingsProject.name is populated from the DB projectId by
  // normalizeProjectForSettings, so it maps straight through.
  const scopedProjects = projects.map<McpProject & SkillsProject>((project) => ({
    projectId: project.name,
    displayName: project.displayName,
    fullPath: project.fullPath,
    path: project.path,
  }));

  return (
    <div className="min-w-0 flex-1 overflow-y-auto overflow-x-hidden p-3 md:p-4">
      {selectedCategory === 'account' && (
        <AccountContent
          agent={selectedAgent}
          authStatus={agentContextById[selectedAgent].authStatus}
          onLogin={agentContextById[selectedAgent].onLogin}
        />
      )}

      {selectedCategory === 'model' && <ChatDefaultsContent key={selectedAgent} agent={selectedAgent} />}

      {selectedCategory === 'permissions' && (
        <PermissionsContent
          key={selectedAgent}
          agent={selectedAgent}
          capabilities={capabilities.permissions}
          preferences={permissionPreferences}
          onPreferencesChange={onPermissionPreferencesChange}
        />
      )}

      {selectedCategory === 'mcp' && (
        <McpServers
          selectedProvider={selectedAgent}
          capabilities={capabilities.mcp}
          currentProjects={scopedProjects}
        />
      )}

      {selectedCategory === 'skills' && (capabilities.skills.support.supported
        ? <ProviderSkills selectedProvider={selectedAgent} currentProjects={scopedProjects} />
        : <UnsupportedSettingNote reason={capabilities.skills.support.reason} />)}

      {selectedCategory === 'sessions' && (
        <IdeSessionsSetting key={selectedAgent} agent={selectedAgent} ideListing={capabilities.sessions.ideListing} />
      )}
    </div>
  );
}
