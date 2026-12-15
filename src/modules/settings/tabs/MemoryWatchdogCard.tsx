import { Loader2, MemoryStick } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { MEMORY_WATCHDOG_THRESHOLD_LIMITS, useMemoryWatchdog } from '@/modules/settings/hooks/useMemoryWatchdog';
import { Button, Input, Switch } from '@/shared/ui';
import type { MemoryWatchdogSettings, MemoryWatchdogStatus } from '@/shared/types';

/** `11.2 GB`, `512 MB`: memory as the card shows it. */
function formatMemory(bytes: number): string {
  const gib = bytes / 1024 ** 3;
  return gib >= 1 ? `${gib.toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;
}

/** A command as one short line. */
function shortenCommand(command: string): string {
  return command.length > 60 ? `${command.slice(0, 59)}…` : command;
}

/**
 * Rendered by NotificationsSettingsTab: the server's memory watchdog. Shows
 * how much memory is free and what the watchdog last did, and edits when it
 * warns the session using the most memory, when it treats memory as critical,
 * and whether it then stops that session's largest process. The settings are
 * the server's, not this user's; a setting pinned by an environment variable
 * is shown read-only.
 */
export default function MemoryWatchdogCard() {
  const { t } = useTranslation('settings');
  const { state, draft, isDirty, saving, saved, errorMessageKey, updateDraft, save } = useMemoryWatchdog();

  const isPinned = (key: keyof MemoryWatchdogSettings) => Boolean(state?.overridden.includes(key));
  const pinnedNote = (key: keyof MemoryWatchdogSettings) => (isPinned(key)
    ? <p className="text-xs text-muted-foreground">{t('notifications.memoryWatchdog.overridden')}</p>
    : null);

  const describeStatus = (status: MemoryWatchdogStatus): string => {
    if (!status.supported) {
      return t('notifications.memoryWatchdog.unsupported');
    }
    if (typeof status.availablePercent !== 'number' || !status.availableBytes || !status.totalBytes) {
      return t('notifications.memoryWatchdog.waiting');
    }
    return t('notifications.memoryWatchdog.available', {
      percent: Math.floor(status.availablePercent),
      available: formatMemory(status.availableBytes),
      total: formatMemory(status.totalBytes),
    });
  };

  const describeLastAction = (status: MemoryWatchdogStatus): string | null => {
    const action = status.lastAction;
    if (!action) {
      return null;
    }
    return t(action.kind === 'stopped' ? 'notifications.memoryWatchdog.lastStopped' : 'notifications.memoryWatchdog.lastWarned', {
      command: shortenCommand(action.command),
      pid: action.pid,
      size: formatMemory(action.rssBytes),
    });
  };

  const limits = MEMORY_WATCHDOG_THRESHOLD_LIMITS;
  const disabled = saving || !draft;
  const lastAction = state ? describeLastAction(state.status) : null;

  return (
    <div className="space-y-4 rounded-lg border border-border bg-card p-4" data-testid="memory-watchdog-card">
      <div className="space-y-1">
        <div className="flex items-center gap-2">
          <MemoryStick className="h-4 w-4 text-orange-500" />
          <h4 className="font-medium text-foreground">{t('notifications.memoryWatchdog.title')}</h4>
        </div>
        <p className="text-sm text-muted-foreground">{t('notifications.memoryWatchdog.description')}</p>
      </div>

      {state === null || draft === null ? (
        errorMessageKey === 'loadFailed' ? (
          <p className="text-sm text-red-600 dark:text-red-400" role="alert">
            {t('notifications.memoryWatchdog.errors.loadFailed')}
          </p>
        ) : (
          <p className="text-sm text-muted-foreground" role="status">{t('notifications.memoryWatchdog.loading')}</p>
        )
      ) : (
        <>
          <div className="space-y-1 text-sm" data-testid="memory-watchdog-status">
            <p className="text-foreground">
              {describeStatus(state.status)}
              {state.status.level === 'warning' || state.status.level === 'critical' ? (
                <span className="ml-2 rounded-full bg-orange-500/15 px-2 py-0.5 text-xs font-medium text-orange-700 dark:text-orange-300">
                  {t(`notifications.memoryWatchdog.level.${state.status.level}`)}
                </span>
              ) : null}
            </p>
            {lastAction ? <p className="text-xs text-muted-foreground">{lastAction}</p> : null}
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between gap-4">
              <span className="text-sm font-medium text-foreground">
                {t('notifications.memoryWatchdog.enabled')}
              </span>
              <Switch
                checked={draft.enabled}
                disabled={disabled || isPinned('enabled')}
                onChange={(value) => updateDraft({ enabled: value })}
                ariaLabel={t('notifications.memoryWatchdog.enabled')}
              />
            </div>
            {pinnedNote('enabled')}
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="space-y-1 text-sm text-foreground">
              <span className="font-medium">{t('notifications.memoryWatchdog.warningPercent')}</span>
              <Input
                type="number"
                inputMode="numeric"
                min={limits.warningPercent.min}
                max={limits.warningPercent.max}
                value={draft.warningPercent}
                disabled={disabled || isPinned('warningPercent')}
                onChange={(event) => updateDraft({ warningPercent: event.target.value })}
              />
              <span className="block text-xs text-muted-foreground">{t('notifications.memoryWatchdog.warningHint', limits.warningPercent)}</span>
              {pinnedNote('warningPercent')}
            </label>
            <label className="space-y-1 text-sm text-foreground">
              <span className="font-medium">{t('notifications.memoryWatchdog.criticalPercent')}</span>
              <Input
                type="number"
                inputMode="numeric"
                min={limits.criticalPercent.min}
                max={limits.criticalPercent.max}
                value={draft.criticalPercent}
                disabled={disabled || isPinned('criticalPercent')}
                onChange={(event) => updateDraft({ criticalPercent: event.target.value })}
              />
              <span className="block text-xs text-muted-foreground">{t('notifications.memoryWatchdog.criticalHint', limits.criticalPercent)}</span>
              {pinnedNote('criticalPercent')}
            </label>
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between gap-4">
              <span className="text-sm font-medium text-foreground">{t('notifications.memoryWatchdog.stopOnCritical')}</span>
              <Switch
                checked={draft.stopOnCritical}
                disabled={disabled || isPinned('stopOnCritical')}
                onChange={(value) => updateDraft({ stopOnCritical: value })}
                ariaLabel={t('notifications.memoryWatchdog.stopOnCritical')}
                ariaDescribedBy="memory-watchdog-stop-hint"
              />
            </div>
            <p id="memory-watchdog-stop-hint" className="text-xs text-muted-foreground">
              {t('notifications.memoryWatchdog.stopOnCriticalHint')}
            </p>
            {pinnedNote('stopOnCritical')}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <Button type="button" size="sm" disabled={disabled || !isDirty} onClick={() => void save()}>
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              {saving ? t('notifications.memoryWatchdog.saving') : t('notifications.memoryWatchdog.save')}
            </Button>
            {saved ? <span className="text-sm text-green-600 dark:text-green-400">{t('notifications.memoryWatchdog.saved')}</span> : null}
            {errorMessageKey && errorMessageKey !== 'loadFailed' ? (
              <span className="text-sm text-red-600 dark:text-red-400" role="alert">
                {t(`notifications.memoryWatchdog.errors.${errorMessageKey}`, {
                  warningMin: limits.warningPercent.min,
                  warningMax: limits.warningPercent.max,
                  criticalMin: limits.criticalPercent.min,
                  criticalMax: limits.criticalPercent.max,
                })}
              </span>
            ) : null}
          </div>
        </>
      )}
    </div>
  );
}
