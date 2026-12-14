import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { providerCapabilitiesService } from '@/modules/providers/services/provider-capabilities.service.js';
import type {
  AgentPermissionRuleList,
  AgentPermissionSettings,
  AgentPermissionSettingsUpdate,
  LLMProvider,
} from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

const notSupported = (provider: string, what: string): AppError => new AppError(
  `${provider} has no ${what} CloudCLI can edit.`,
  { code: 'PERMISSION_SETTING_NOT_SUPPORTED', statusCode: 400 },
);

/**
 * Application service for Settings -> Agents -> Permissions: reads and writes
 * the permission settings each agent keeps in its own config files, through
 * the provider's `permissions` facet. Used by provider.routes.ts.
 *
 * Writes are checked against the capability matrix first, so a request for a
 * control the page shows disabled (Claude's "ask" list, a default the agent
 * does not have) is refused before any file is touched.
 */
export const providerPermissionsService = {
  async readPermissionSettings(providerName: LLMProvider): Promise<AgentPermissionSettings> {
    const provider = providerRegistry.resolveProvider(providerName);
    if (!provider.permissions) {
      throw notSupported(providerName, 'permission settings');
    }
    return provider.permissions.read();
  },

  async writePermissionSettings(
    providerName: LLMProvider,
    update: AgentPermissionSettingsUpdate,
  ): Promise<AgentPermissionSettings> {
    const provider = providerRegistry.resolveProvider(providerName);
    const capabilities = providerCapabilitiesService.getProviderCapabilities(providerName).settings?.permissions;
    if (!provider.permissions || !capabilities) {
      throw notSupported(providerName, 'permission settings');
    }

    if (update.rules) {
      if (capabilities.ruleStorage.kind !== 'file') {
        throw notSupported(providerName, 'file-backed rule lists');
      }
      for (const list of Object.keys(update.rules) as AgentPermissionRuleList[]) {
        if (!capabilities.ruleLists[list]?.supported) {
          throw notSupported(providerName, `"${list}" rule list`);
        }
      }
    }
    const knownDefaults = new Set(capabilities.defaults.map((field) => field.key));
    for (const key of Object.keys(update.defaults ?? {})) {
      if (!knownDefaults.has(key)) {
        throw notSupported(providerName, `"${key}" default`);
      }
    }

    return provider.permissions.write(update);
  },
};
