import { useSyncExternalStore } from 'react';
import { MonitorSmartphone } from 'lucide-react';
import { Trans, useTranslation } from 'react-i18next';

import { readUserPreference, subscribeToUserPreferences, writeUserPreference } from '@/shared/userSettings';
import type { UserPreferenceKey } from '@/shared/userSettings';
import { Switch, UnsupportedSettingNote } from '@/shared/ui';
import type { AgentProvider, AgentSettingsCapabilities } from '@/shared/types';

/**
 * The stored preference behind each agent whose IDE listing the user can turn
 * on and off. The server reads it as each run starts (Claude Code's is
 * `showSessionsInVsCode`, read by the settings module's
 * isVsCodeSessionListingEnabled); agents without one are never configurable.
 */
const IDE_LISTING_PREFERENCE_KEYS: Partial<Record<AgentProvider, UserPreferenceKey>> = {
  claude: 'showSessionsInVsCode',
};

type IdeSessionsSettingProps = {
  agent: AgentProvider;
  ideListing: AgentSettingsCapabilities['sessions']['ideListing'];
};

/**
 * Rendered by AgentCategoryContentSection as every agent's Sessions tab: one
 * "Show these sessions in <IDE>" switch. It is live where the agent lets the
 * user choose (off unless turned on: for Claude it edits each transcript after
 * every turn), and drawn disabled with the reason where the agent always lists
 * its sessions (checked) or cannot list them at all (unchecked).
 */
export default function IdeSessionsSetting({ agent, ideListing }: IdeSessionsSettingProps) {
  const { t } = useTranslation('settings');
  const preferenceKey = ideListing.mode === 'configurable' ? IDE_LISTING_PREFERENCE_KEYS[agent] : undefined;
  // Matches the server, which only counts a stored `true`.
  const storedValue = useSyncExternalStore(
    subscribeToUserPreferences,
    () => (preferenceKey ? readUserPreference<unknown>(preferenceKey, false) === true : false),
  );
  const checked = ideListing.mode === 'always' || (Boolean(preferenceKey) && storedValue);
  const label = t('agents.ideSessions.label', { ide: ideListing.ide });
  const descriptionId = `ide-sessions-${agent}-description`;

  return (
    <div className="space-y-4" data-testid="ide-sessions-setting">
      <div className="flex items-center gap-3">
        <MonitorSmartphone className="h-5 w-5 text-muted-foreground" />
        <h3 className="text-lg font-medium text-foreground">{t('agents.ideSessions.title')}</h3>
      </div>
      <div className="flex items-center justify-between gap-4 rounded-lg border border-border/60 p-3">
        <div className="min-w-0 space-y-1">
          <div className="text-sm font-medium text-foreground">{label}</div>
          <div id={descriptionId} className="text-xs text-muted-foreground">
            {/* A command stays on one line instead of breaking at its dashes. */}
            <Trans
              t={t}
              i18nKey={`agents.ideSessions.description.${agent}`}
              components={{ cmd: <code className="whitespace-nowrap font-mono" /> }}
            />
          </div>
          {ideListing.mode !== 'configurable' && ideListing.reason && (
            <UnsupportedSettingNote reason={ideListing.reason} />
          )}
        </div>
        <Switch
          checked={checked}
          disabled={!preferenceKey}
          onChange={(value) => {
            if (preferenceKey) {
              writeUserPreference(preferenceKey, value);
            }
          }}
          ariaLabel={label}
          ariaDescribedBy={descriptionId}
        />
      </div>
    </div>
  );
}
