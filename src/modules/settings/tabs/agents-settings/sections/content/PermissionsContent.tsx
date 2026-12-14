import { useState } from 'react';
import { AlertTriangle, CircleHelp, Plus, Settings2, Shield, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useAgentPermissionSettings } from '@/modules/settings/hooks/useAgentPermissionSettings';
import ExternalRuleSources from '@/modules/settings/tabs/agents-settings/sections/content/ExternalRuleSources';
import { MCP_PROVIDER_NAMES } from '@/shared/constants';
import { Button, Input, UnsupportedSettingNote } from '@/shared/ui';
import { cn } from '@/shared/utils';
import type {
  AgentPermissionDefaultField,
  AgentPermissionPreferences,
  AgentPermissionRuleList,
  AgentProvider,
  AgentSettingSupport,
  AgentSettingsCapabilities,
} from '@/shared/types';

type PermissionCapabilities = AgentSettingsCapabilities['permissions'];
type RuleSyntax = PermissionCapabilities['ruleSyntax'];

/**
 * The translation base of each rule list, per rule grammar. Claude's keys are
 * the ones its lists always used, so their translations carry over.
 */
const RULE_LIST_TEXT: Record<RuleSyntax, Record<AgentPermissionRuleList, string>> = {
  'claude-tool': { allow: 'permissions.allowedTools', ask: 'permissions.askTools', deny: 'permissions.blockedTools' },
  'codex-prefix': { allow: 'permissions.codexRules.allow', ask: 'permissions.codexRules.ask', deny: 'permissions.codexRules.deny' },
  'antigravity-grant': {
    allow: 'permissions.antigravityRules.allow',
    ask: 'permissions.antigravityRules.ask',
    deny: 'permissions.antigravityRules.deny',
  },
};

/** Rule examples per grammar: the rule as written, and the key of what it does. */
const RULE_EXAMPLES: Record<RuleSyntax, { title: string; rows: Array<[string, string]> }> = {
  'claude-tool': {
    title: 'permissions.toolExamples.title',
    rows: [
      ['"Bash(git log:*)"', 'permissions.toolExamples.bashGitLog'],
      ['"Bash(git diff:*)"', 'permissions.toolExamples.bashGitDiff'],
      ['"Write"', 'permissions.toolExamples.write'],
      ['"Bash(rm:*)"', 'permissions.toolExamples.bashRm'],
    ],
  },
  'codex-prefix': {
    title: 'permissions.examples.codexTitle',
    rows: [
      ['git status', 'permissions.examples.codexGitStatus'],
      ['npm test', 'permissions.examples.codexNpmTest'],
      ['npm publish', 'permissions.examples.codexPublish'],
      ['rm -rf', 'permissions.examples.codexRm'],
    ],
  },
  'antigravity-grant': {
    title: 'permissions.examples.antigravityTitle',
    rows: [
      ['command(git status)', 'permissions.examples.antigravityCommand'],
      ['read_file(/home/me/notes)', 'permissions.examples.antigravityRead'],
      ['read_url(github.com)', 'permissions.examples.antigravityUrl'],
      ['mcp(github/list_issues)', 'permissions.examples.antigravityMcp'],
    ],
  },
};

const LIST_STYLE: Record<AgentPermissionRuleList, { icon: typeof Shield; iconClass: string; rowClass: string; textClass: string; removeClass: string }> = {
  allow: {
    icon: Shield,
    iconClass: 'text-green-500',
    rowClass: 'border-green-200 bg-green-50 dark:border-green-800 dark:bg-green-900/20',
    textClass: 'text-green-800 dark:text-green-200',
    removeClass: 'text-green-600 hover:text-green-700',
  },
  ask: {
    icon: CircleHelp,
    iconClass: 'text-amber-500',
    rowClass: 'border-amber-200 bg-amber-50 dark:border-amber-800 dark:bg-amber-900/20',
    textClass: 'text-amber-800 dark:text-amber-200',
    removeClass: 'text-amber-600 hover:text-amber-700',
  },
  deny: {
    icon: AlertTriangle,
    iconClass: 'text-red-500',
    rowClass: 'border-red-200 bg-red-50 dark:border-red-800 dark:bg-red-900/20',
    textClass: 'text-red-800 dark:text-red-200',
    removeClass: 'text-red-600 hover:text-red-700',
  },
};

type RuleListEditorProps = {
  list: AgentPermissionRuleList;
  textBase: string;
  support: AgentSettingSupport;
  rules: string[];
  quickAddRules: string[];
  /** Resolves false when the change was refused, so the typed rule stays in the input. */
  onChange: (rules: string[]) => Promise<boolean> | boolean;
  disabled: boolean;
};

/** One allow / ask / deny list: an input, quick additions and the removable rules. */
function RuleListEditor({ list, textBase, support, rules, quickAddRules, onChange, disabled }: RuleListEditorProps) {
  const { t } = useTranslation('settings');
  // The rule being typed, kept until it is added.
  const [draft, setDraft] = useState('');
  const style = LIST_STYLE[list];
  const Icon = style.icon;
  const isDisabled = disabled || !support.supported;

  const add = async (rule: string) => {
    const value = rule.trim();
    if (!value || rules.includes(value)) {
      return;
    }
    if (await onChange([...rules, value])) {
      setDraft('');
    }
  };

  return (
    <div className="space-y-4" data-testid={`permission-rules-${list}`}>
      <div className="flex items-center gap-3">
        <Icon className={cn('h-5 w-5', style.iconClass)} />
        <h3 className="text-lg font-medium text-foreground">{t(`${textBase}.title`)}</h3>
      </div>
      <p className="text-sm text-muted-foreground">{t(`${textBase}.description`)}</p>
      {!support.supported && <UnsupportedSettingNote reason={support.reason} />}

      <div className="flex flex-col gap-2 sm:flex-row">
        <Input
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder={t(`${textBase}.placeholder`)}
          aria-label={t(`${textBase}.title`)}
          disabled={isDisabled}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              void add(draft);
            }
          }}
          className="h-10 flex-1"
        />
        <Button
          onClick={() => void add(draft)}
          disabled={isDisabled || !draft.trim()}
          size="sm"
          className="h-10 px-4"
          aria-label={t('permissions.actions.add')}
        >
          <Plus className="mr-2 h-4 w-4 sm:mr-0" />
          <span className="sm:hidden">{t('permissions.actions.add')}</span>
        </Button>
      </div>

      {quickAddRules.length > 0 && support.supported && (
        <div className="space-y-2">
          <p className="text-sm font-medium text-muted-foreground">{t(`${textBase}.quickAdd`)}</p>
          <div className="flex flex-wrap gap-2">
            {quickAddRules.map((rule) => (
              <Button
                key={rule}
                variant="outline"
                size="sm"
                onClick={() => void add(rule)}
                disabled={disabled || rules.includes(rule)}
                className="h-8 font-mono text-xs"
              >
                {rule}
              </Button>
            ))}
          </div>
        </div>
      )}

      {support.supported && (
        <div className="space-y-2">
          {rules.map((rule) => (
            <div key={rule} className={cn('flex items-center justify-between gap-2 rounded-lg border p-3', style.rowClass)}>
              <span className={cn('min-w-0 break-all font-mono text-sm', style.textClass)}>{rule}</span>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => void onChange(rules.filter((entry) => entry !== rule))}
                disabled={disabled}
                className={style.removeClass}
                aria-label={t('mcpServers.actions.delete')}
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
          ))}
          {rules.length === 0 && (
            <div className="py-4 text-center text-sm text-muted-foreground">{t(`${textBase}.empty`)}</div>
          )}
        </div>
      )}
    </div>
  );
}

type DefaultsSectionProps = {
  agentName: string;
  fields: AgentPermissionDefaultField[];
  values: Record<string, string | null> | null;
  onChange: (key: string, value: string | null) => void;
  disabled: boolean;
};

/** The defaults an agent keeps in its own config file, one select each. */
function DefaultsSection({ agentName, fields, values, onChange, disabled }: DefaultsSectionProps) {
  const { t } = useTranslation('settings');
  if (fields.length === 0) {
    return null;
  }

  return (
    <div className="space-y-4" data-testid="permission-defaults">
      <div className="flex items-center gap-3">
        <Settings2 className="h-5 w-5 text-muted-foreground" />
        <h3 className="text-lg font-medium text-foreground">{t('permissions.defaults.title', { agent: agentName })}</h3>
      </div>
      {fields.map((field) => {
        const value = values?.[field.key] ?? null;
        const selectId = `permission-default-${field.key}`;
        return (
          <div key={field.key} className="space-y-1.5 rounded-lg border border-border/60 p-3">
            <label htmlFor={selectId} className="block text-sm font-medium text-foreground">
              {t(`permissions.defaults.${field.key}.label`)}
            </label>
            <select
              id={selectId}
              value={value ?? ''}
              disabled={disabled || values === null}
              onChange={(event) => onChange(field.key, event.target.value || null)}
              className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground focus:border-primary focus:ring-1 focus:ring-primary disabled:opacity-60"
            >
              <option value="">{t('permissions.defaults.notSet', { agent: agentName })}</option>
              {value === 'custom' && <option value="custom" disabled>{t('permissions.defaults.custom')}</option>}
              {field.options.map((option) => (
                <option key={option} value={option}>
                  {t(`permissions.defaults.${field.key}.options.${option}`, { defaultValue: option })}
                </option>
              ))}
            </select>
            <p className="text-xs text-muted-foreground">
              {t(`permissions.defaults.${field.key}.description`, { file: field.file })}
            </p>
          </div>
        );
      })}
    </div>
  );
}

type PermissionsContentProps = {
  agent: AgentProvider;
  capabilities: PermissionCapabilities;
  /** The agent's CloudCLI preferences: skip prompts and, when the rule lists are preferences, those lists. */
  preferences: AgentPermissionPreferences;
  onPreferencesChange: (value: AgentPermissionPreferences) => void;
};

/**
 * Rendered by AgentCategoryContentSection for the "permissions" category, the
 * same layout for every agent: skip prompts, the allow / ask / deny rule
 * lists, rule examples, the defaults in the agent's own config, and the
 * read-only rules of its other files. The capability matrix says where each
 * part is stored and which parts are disabled, and why.
 */
export default function PermissionsContent({ agent, capabilities, preferences, onPreferencesChange }: PermissionsContentProps) {
  const { t } = useTranslation('settings');
  const agentName = MCP_PROVIDER_NAMES[agent];
  const { settings, loadError, saveError, save } = useAgentPermissionSettings(agent);
  const rulesInPreferences = capabilities.ruleStorage.kind === 'preferences';
  const textBases = RULE_LIST_TEXT[capabilities.ruleSyntax];
  const examples = RULE_EXAMPLES[capabilities.ruleSyntax];

  const rulesFor = (list: AgentPermissionRuleList): string[] => {
    if (rulesInPreferences) {
      return list === 'ask' ? [] : preferences[list];
    }
    return settings?.rules?.[list] ?? [];
  };

  const changeRules = (list: AgentPermissionRuleList, rules: string[]): Promise<boolean> | boolean => {
    if (rulesInPreferences) {
      if (list === 'ask') {
        return false;
      }
      onPreferencesChange({ ...preferences, [list]: rules });
      return true;
    }
    return save({ rules: { [list]: rules } });
  };

  const fileControlsDisabled = !rulesInPreferences && (settings === null || loadError !== null);

  return (
    <div className="space-y-6">
      <div className="space-y-4">
        <div className="flex items-center gap-3">
          <AlertTriangle className="h-5 w-5 text-orange-500" />
          <h3 className="text-lg font-medium text-foreground">{t('permissions.title')}</h3>
        </div>
        <div className="rounded-lg border border-orange-200 bg-orange-50 p-4 dark:border-orange-800 dark:bg-orange-900/20">
          <label className="flex items-center gap-3">
            <input
              type="checkbox"
              checked={capabilities.skipPrompts.supported && preferences.skipPermissions}
              disabled={!capabilities.skipPrompts.supported}
              onChange={(event) => onPreferencesChange({ ...preferences, skipPermissions: event.target.checked })}
              className="h-4 w-4 rounded border-input bg-card text-primary focus:ring-2 focus:ring-primary"
            />
            <div>
              <div className="font-medium text-orange-900 dark:text-orange-100">
                {t('permissions.skipPermissions.label')}
              </div>
              <div className="text-sm text-orange-700 dark:text-orange-300">
                {t(`permissions.skipPermissions.${agent}Description`)}
              </div>
            </div>
          </label>
          {!capabilities.skipPrompts.supported && (
            <UnsupportedSettingNote reason={capabilities.skipPrompts.reason} className="mt-2" />
          )}
        </div>
      </div>

      <p className="text-xs text-muted-foreground" data-testid="permission-rule-storage">
        {capabilities.ruleStorage.kind === 'file'
          ? t('permissions.storage.file', { agent: agentName, path: capabilities.ruleStorage.path })
          : t('permissions.storage.preferences', { agent: agentName })}
      </p>

      {loadError && (
        <p className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-700 dark:bg-amber-900/30 dark:text-amber-200">
          {t('permissions.loadFailed', { agent: agentName, error: loadError })}
        </p>
      )}
      {saveError && (
        <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800/60 dark:bg-red-900/20 dark:text-red-200">
          {t('permissions.saveFailed', { error: saveError })}
        </p>
      )}

      {(['allow', 'ask', 'deny'] as const).map((list) => (
        <RuleListEditor
          key={`${agent}-${list}`}
          list={list}
          textBase={textBases[list]}
          support={capabilities.ruleLists[list]}
          rules={rulesFor(list)}
          quickAddRules={list === 'allow' ? capabilities.quickAddRules : []}
          onChange={(rules) => changeRules(list, rules)}
          disabled={fileControlsDisabled}
        />
      ))}

      <div className="rounded-lg border border-blue-200 bg-blue-50 p-4 dark:border-blue-800 dark:bg-blue-900/20">
        <h4 className="mb-2 font-medium text-blue-900 dark:text-blue-100">{t(examples.title)}</h4>
        <ul className="space-y-1 text-sm text-blue-800 dark:text-blue-200">
          {examples.rows.map(([rule, descriptionKey]) => (
            <li key={rule}>
              <code className="rounded bg-blue-100 px-1 dark:bg-blue-800">{rule}</code> {t(descriptionKey)}
            </li>
          ))}
        </ul>
      </div>

      <DefaultsSection
        agentName={agentName}
        fields={capabilities.defaults}
        values={settings?.defaults ?? null}
        onChange={(key, value) => void save({ defaults: { [key]: value } })}
        disabled={loadError !== null}
      />

      {/* Below the editable parts, so the read-only rules never look like they belong to the lists above. */}
      <ExternalRuleSources
        ruleSyntax={capabilities.ruleSyntax}
        support={capabilities.externalRules}
        sources={settings?.externalSources ?? null}
        loadFailed={loadError !== null}
      />
    </div>
  );
}
