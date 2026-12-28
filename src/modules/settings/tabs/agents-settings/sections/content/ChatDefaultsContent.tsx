import { useEffect, useId, useState } from 'react';
import { Cpu } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { api } from '@/shared/api';
import { useAgentChatDefaults } from '@/shared/hooks/useAgentChatDefaults';
import type { AgentProvider, ProviderModelOption, ProviderModelsDefinition } from '@/shared/types';
import { effortName } from '@/shared/utils';

const SELECT_CLASS = 'w-full touch-manipulation rounded-lg border border-input bg-card p-2.5 text-sm text-foreground focus:border-primary focus:ring-1 focus:ring-primary disabled:opacity-60 touch:text-base sm:w-64';

/** The levels to offer: the chosen model's, or with none chosen every level any of the models has, weakest first. */
function listEffortLevels(models: ProviderModelsDefinition, model: ProviderModelOption | null): string[] {
  if (model) return model.effort?.values.map(({ value }) => value) ?? [];
  const longestFirst = models.OPTIONS
    .map((option) => option.effort?.values.map(({ value }) => value) ?? [])
    .sort((left, right) => right.length - left.length);
  return [...new Set(longestFirst.flat())];
}

/**
 * Rendered by AgentCategoryContentSection as every agent's Model tab: the
 * model and effort its new chats start with, on every device. Left alone, a
 * new chat goes on from the project's latest one, as it did before there was
 * a choice. Chats that already exist keep what they run with.
 */
export default function ChatDefaultsContent({ agent }: { agent: AgentProvider }) {
  const { t } = useTranslation('settings');
  const id = useId();
  const { defaults, setDefaults } = useAgentChatDefaults(agent);
  const [models, setModels] = useState<ProviderModelsDefinition | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    let isCurrent = true;
    void (async () => {
      try {
        const body = await (await api.providers.models(agent)).json() as { success?: boolean; data?: { models?: ProviderModelsDefinition } };
        if (!body.success || !body.data?.models) throw new Error('No models were returned.');
        if (isCurrent) setModels(body.data.models);
      } catch (error) {
        console.error(`Error loading ${agent} models:`, error);
        if (isCurrent) setLoadFailed(true);
      }
    })();
    return () => { isCurrent = false; };
  }, [agent]);

  const selected = models?.OPTIONS.find((option) => option.value === defaults.model) ?? null;
  // A model that has left the list is still shown, and new chats do without it.
  const missingModel = models && defaults.model && !selected ? defaults.model : null;
  const levels = models ? listEffortLevels(models, selected) : [];
  const ownEffort = selected?.effort?.default;

  const chooseModel = (value: string) => {
    const option = models?.OPTIONS.find((candidate) => candidate.value === value) ?? null;
    const keepsEffort = models && defaults.effort && listEffortLevels(models, option).includes(defaults.effort);
    setDefaults({ model: value || null, effort: keepsEffort ? defaults.effort : null });
  };

  const renderOptions = (options: ProviderModelOption[]) => options.map((option) => (
    <option key={option.value} value={option.value}>{option.label}</option>
  ));
  const more = models?.OPTIONS.filter((option) => option.group === 'more') ?? [];

  return (
    <div className="space-y-4" data-testid="chat-defaults">
      <div className="space-y-1">
        <div className="flex items-center gap-3">
          <Cpu className="h-5 w-5 text-muted-foreground" />
          <h3 className="text-lg font-medium text-foreground">{t('agents.chatDefaults.title')}</h3>
        </div>
        <p className="text-sm text-muted-foreground">{t('agents.chatDefaults.description')}</p>
      </div>

      {loadFailed ? (
        <p role="alert" className="text-sm text-destructive">{t('agents.chatDefaults.loadFailed')}</p>
      ) : (
        <div className="divide-y divide-border rounded-lg border border-border/60">
          <div className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
            <label htmlFor={`${id}-model`} className="text-sm font-medium text-foreground">{t('agents.chatDefaults.model')}</label>
            <select
              id={`${id}-model`}
              value={models ? defaults.model ?? '' : ''}
              disabled={!models}
              onChange={(event) => chooseModel(event.target.value)}
              className={SELECT_CLASS}
            >
              <option value="">{models ? t('agents.chatDefaults.lastUsed') : t('agents.chatDefaults.loading')}</option>
              {missingModel && <option value={missingModel}>{t('agents.chatDefaults.missing', { model: missingModel })}</option>}
              {renderOptions(models?.OPTIONS.filter((option) => option.group !== 'more') ?? [])}
              {more.length > 0 && <optgroup label={t('agents.chatDefaults.more')}>{renderOptions(more)}</optgroup>}
            </select>
          </div>

          {models && (
            <div className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
              <label htmlFor={`${id}-effort`} className="text-sm font-medium text-foreground">{t('agents.chatDefaults.effort')}</label>
              {levels.length === 0 ? (
                <span className="text-sm text-muted-foreground">{t('agents.chatDefaults.noEffort')}</span>
              ) : (
                <select
                  id={`${id}-effort`}
                  value={defaults.effort && levels.includes(defaults.effort) ? defaults.effort : ''}
                  onChange={(event) => setDefaults({ ...defaults, effort: event.target.value || null })}
                  className={SELECT_CLASS}
                >
                  <option value="">
                    {!selected
                      ? t('agents.chatDefaults.lastUsed')
                      : ownEffort
                        ? t('agents.chatDefaults.ownEffortNamed', { effort: effortName(ownEffort) })
                        : t('agents.chatDefaults.ownEffort')}
                  </option>
                  {levels.map((level) => <option key={level} value={level}>{effortName(level)}</option>)}
                </select>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
