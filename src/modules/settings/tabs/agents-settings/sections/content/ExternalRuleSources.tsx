import { FileText } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { UnsupportedSettingNote } from '@/shared/ui';
import type { AgentExternalRuleSource, AgentSettingSupport, AgentSettingsCapabilities } from '@/shared/types';

const RULE_GROUPS = [
  { key: 'allow', chipClassName: 'border-green-200 bg-green-50 text-green-800 dark:border-green-800 dark:bg-green-900/20 dark:text-green-200' },
  { key: 'ask', chipClassName: 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-200' },
  { key: 'deny', chipClassName: 'border-red-200 bg-red-50 text-red-800 dark:border-red-800 dark:bg-red-900/20 dark:text-red-200' },
] as const;

type RuleSyntax = AgentSettingsCapabilities['permissions']['ruleSyntax'];

/**
 * The wording for each agent's other rule files, picked by its rule grammar:
 * Claude's user and managed settings files, Codex's other `.rules` files. An
 * agent with no such files (agy) shows the section disabled instead.
 */
const SOURCE_TEXT: Record<RuleSyntax, { base: string; labelSource: boolean; hideMissing: boolean; note: boolean }> = {
  // A missing managed file is the normal case outside managed installs; only
  // the user's own file is worth a "not found" line.
  'claude-tool': { base: 'permissions.settingsFiles', labelSource: true, hideMissing: true, note: true },
  'codex-prefix': { base: 'permissions.codexRuleFiles', labelSource: false, hideMissing: false, note: false },
  'antigravity-grant': { base: 'permissions.antigravityRuleFiles', labelSource: false, hideMissing: false, note: false },
};

function SourceCard({ source, label }: { source: AgentExternalRuleSource; label: string }) {
  const { t } = useTranslation('settings');
  const hasRules = RULE_GROUPS.some(({ key }) => source[key].length > 0);

  return (
    <div className="space-y-2 rounded-lg border border-border bg-card/50 p-3" data-testid={`external-rule-source-${source.id}`}>
      <div className="min-w-0">
        <div className="text-sm font-medium text-foreground">{label}</div>
        <div className="break-all font-mono text-xs text-muted-foreground">{source.path}</div>
      </div>

      {source.status === 'invalid' && (
        <p className="text-sm text-amber-700 dark:text-amber-300">{t('permissions.settingsFiles.invalid')}</p>
      )}
      {source.status === 'missing' && (
        <p className="text-sm text-muted-foreground">{t('permissions.settingsFiles.missing')}</p>
      )}
      {source.status === 'ok' && !hasRules && (
        <p className="text-sm text-muted-foreground">{t('permissions.settingsFiles.empty')}</p>
      )}

      {RULE_GROUPS.filter(({ key }) => source[key].length > 0).map(({ key, chipClassName }) => (
        <div key={key} className="space-y-1" data-testid={`external-rule-source-${source.id}-${key}`}>
          <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t(`permissions.settingsFiles.groups.${key}`)}
          </div>
          <ul className="flex flex-wrap gap-1.5">
            {source[key].map((rule) => (
              <li key={rule} className={`max-w-full break-all rounded border px-2 py-0.5 font-mono text-xs ${chipClassName}`}>
                {rule}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

type ExternalRuleSourcesProps = {
  ruleSyntax: RuleSyntax;
  support: AgentSettingSupport;
  /** Null while the agent's permission settings load. */
  sources: AgentExternalRuleSource[] | null;
  loadFailed: boolean;
};

/**
 * Used by PermissionsContent to show, read-only, the rules an agent also
 * applies from files CloudCLI does not edit (Claude's settings files, Codex's
 * other rule files), so users can see why a tool runs or is refused without a
 * matching entry in the lists above.
 */
export default function ExternalRuleSources({ ruleSyntax, support, sources, loadFailed }: ExternalRuleSourcesProps) {
  const { t } = useTranslation('settings');
  const text = SOURCE_TEXT[ruleSyntax];
  const visibleSources = (sources ?? []).filter((source) => !text.hideMissing || source.id === 'user' || source.status !== 'missing');

  return (
    <div className="space-y-4" data-testid="external-rule-sources">
      <div className="flex items-center gap-3">
        <FileText className="h-5 w-5 text-blue-500" />
        <h3 className="text-lg font-medium text-foreground">{t(`${text.base}.title`)}</h3>
      </div>

      {!support.supported && <UnsupportedSettingNote reason={support.reason} />}

      {support.supported && (
        <>
          <p className="text-sm text-muted-foreground">{t(`${text.base}.description`)}</p>
          {loadFailed && <p className="text-sm text-amber-700 dark:text-amber-300">{t(`${text.base}.loadFailed`)}</p>}
          {!loadFailed && sources === null && <p className="text-sm text-muted-foreground">{t(`${text.base}.loading`)}</p>}
          {sources !== null && visibleSources.length === 0 && !text.hideMissing && (
            <p className="text-sm text-muted-foreground">{t(`${text.base}.empty`)}</p>
          )}
          {visibleSources.length > 0 && (
            <div className="space-y-2">
              {visibleSources.map((source) => (
                <SourceCard
                  key={source.id}
                  source={source}
                  label={text.labelSource ? t(`permissions.settingsFiles.sources.${source.id}`) : source.id}
                />
              ))}
            </div>
          )}
          {text.note && <p className="text-xs text-muted-foreground">{t(`${text.base}.projectNote`)}</p>}
        </>
      )}
    </div>
  );
}
