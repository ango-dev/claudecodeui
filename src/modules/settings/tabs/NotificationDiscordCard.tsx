import { useState } from 'react';
import { AtSign, KeyRound, Loader2, MessagesSquare, Send, Trash2 } from 'lucide-react';
import { Trans, useTranslation } from 'react-i18next';

import { useNotificationDiscord } from '@/modules/settings/hooks/useNotificationDiscord';
import { Button, Input } from '@/shared/ui';
import type {
  NotificationDiscordDelivery,
  NotificationDiscordEvents,
  NotificationDiscordMentionEvents,
} from '@/shared/types';

// The order the event choices are listed in, each with its `notifications.discord.events.*` label.
const EVENT_KEYS: ReadonlyArray<keyof NotificationDiscordEvents> = ['decision', 'completed', 'failed', 'background', 'cancelled', 'restart', 'memory'];
const MENTION_KEYS: ReadonlyArray<keyof NotificationDiscordMentionEvents> = ['decision', 'failed'];

// Delivery `type` values from the server → `notifications.discord.eventTypes.*` labels.
const DELIVERY_TYPE_KEYS: Record<string, string> = {
  'run.completed': 'completed',
  'run.failed': 'failed',
  'run.cancelled': 'cancelled',
  'run.background_completed': 'background',
  'decision.approval': 'approval',
  'decision.question': 'question',
  'decision.plan': 'plan',
  'decision.input': 'input',
  'server.restarted': 'restart',
  'memory.warning': 'memoryWarning',
  'memory.critical': 'memoryCritical',
  'memory.stopped': 'memoryStopped',
  'discord.test': 'test',
};

const shortId = (id: string) => (id.length > 8 ? `${id.slice(0, 4)}…${id.slice(-4)}` : id);

/** Rendered by NotificationsSettingsTab: the Discord channel webhook, which events it posts, names, reply previews, mention and a test message. */
export default function NotificationDiscordCard() {
  const { t, i18n } = useTranslation('settings');
  const {
    discord,
    draft,
    isDirty,
    pendingAction,
    errorMessageKey,
    saved,
    updateDraft,
    clearDraftUrl,
    save,
    remove,
    sendTest,
  } = useNotificationDiscord();
  // Whether the URL field is open to replace a saved webhook; a new one always shows it.
  const [replacingUrl, setReplacingUrl] = useState(false);

  const busy = pendingAction !== null;
  const configured = Boolean(discord?.configured);
  const showUrlInput = !configured || replacingUrl;
  const canSave = configured ? isDirty : draft.url.trim() !== '';
  const hasMention = draft.mentionUserId.trim() !== '';

  const formatTime = (iso: string) => {
    const date = new Date(iso);
    return Number.isNaN(date.getTime())
      ? iso
      : date.toLocaleString(i18n.language, { dateStyle: 'short', timeStyle: 'short' });
  };

  const describeDelivery = (delivery: NotificationDiscordDelivery) => {
    const time = formatTime(delivery.at);
    const typeKey = DELIVERY_TYPE_KEYS[delivery.type];
    const event = typeKey ? t(`notifications.discord.eventTypes.${typeKey}`) : delivery.type;
    if (delivery.ok) {
      return t('notifications.discord.status.ok', { event, time });
    }
    // Discord answers 401/404 for a deleted webhook or a wrong token, and 429 when rate limited.
    let reasonKey: string = delivery.error ?? 'network';
    if (delivery.error === 'httpStatus' && (delivery.status === 401 || delivery.status === 404)) {
      reasonKey = 'webhookGone';
    } else if (delivery.error === 'httpStatus' && delivery.status === 429) {
      reasonKey = 'rateLimited';
    }
    // A reason this client does not know yet (newer server) falls back to the generic network one.
    const reason = t(`notifications.discord.reasons.${reasonKey}`, {
      status: delivery.status,
      defaultValue: t('notifications.discord.reasons.network'),
    });
    return t('notifications.discord.status.failed', { event, time, attempts: delivery.attempts, reason });
  };

  const confirmRemove = () => {
    if (window.confirm(t('notifications.discord.confirmRemove'))) {
      setReplacingUrl(false);
      void remove();
    }
  };

  // A failed save keeps the field open with the URL that was refused.
  const saveAndClose = async () => {
    if (await save()) {
      setReplacingUrl(false);
    }
  };

  return (
    <div className="space-y-4 rounded-lg border border-border bg-card p-4" data-testid="notification-discord-card">
      <div className="space-y-1">
        <div className="flex items-center gap-2">
          <MessagesSquare className="h-4 w-4 text-blue-600" />
          <h4 className="font-medium text-foreground">{t('notifications.discord.title')}</h4>
        </div>
        <p className="text-sm text-muted-foreground">{t('notifications.discord.description')}</p>
      </div>

      {discord === null ? (
        // Without the stored settings there is nothing to edit: a Save here
        // would overwrite them.
        errorMessageKey ? (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">
            {t(`notifications.discord.errors.${errorMessageKey}`)}
          </p>
        ) : (
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
        )
      ) : (
        <>
          <div className="space-y-3">
            {configured && (
              <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                {/* Each part stays whole, so a narrow screen wraps between parts, not inside one. */}
                <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-sm" data-testid="notification-discord-saved">
                  <span className="flex items-center gap-2 whitespace-nowrap">
                    <KeyRound className="h-4 w-4 shrink-0 text-muted-foreground" />
                    <span className="font-medium text-foreground">{t('notifications.discord.savedWebhook')}</span>
                    <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">
                      {shortId(discord.webhookId)}
                    </code>
                  </span>
                  <span className="whitespace-nowrap text-muted-foreground">
                    {t('notifications.discord.token', { hint: discord.tokenHint })}
                  </span>
                  {discord.threadId && (
                    <span className="whitespace-nowrap text-muted-foreground">
                      {t('notifications.discord.thread', { id: shortId(discord.threadId) })}
                    </span>
                  )}
                </div>
                <div className="flex shrink-0 flex-wrap gap-2">
                  {!replacingUrl && (
                    <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setReplacingUrl(true)}>
                      {t('notifications.discord.replace')}
                    </Button>
                  )}
                  <Button type="button" size="sm" variant="outline" disabled={busy} onClick={confirmRemove}>
                    <Trash2 className="h-4 w-4" />
                    {t('notifications.discord.remove')}
                  </Button>
                </div>
              </div>
            )}

            {showUrlInput && (
              <div className="space-y-1.5">
                <label htmlFor="notification-discord-url" className="text-sm font-medium text-foreground">
                  {configured ? t('notifications.discord.newUrlLabel') : t('notifications.discord.urlLabel')}
                </label>
                <div className="flex gap-2">
                  {/* A password field: the URL is a credential and should not sit on screen. */}
                  <Input
                    id="notification-discord-url"
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={t('notifications.discord.urlPlaceholder')}
                    value={draft.url}
                    onChange={(event) => updateDraft({ url: event.target.value })}
                  />
                  {configured && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-10 shrink-0"
                      disabled={busy}
                      onClick={() => {
                        clearDraftUrl();
                        setReplacingUrl(false);
                      }}
                    >
                      {t('notifications.discord.cancelReplace')}
                    </Button>
                  )}
                </div>
                <p className="text-xs text-muted-foreground">{t('notifications.discord.urlHint')}</p>
                <p className="text-xs text-muted-foreground">
                  <Trans
                    ns="settings"
                    i18nKey="notifications.discord.threadHint"
                    components={{ code: <code className="whitespace-nowrap rounded bg-muted px-1 font-mono" /> }}
                  />
                </p>
              </div>
            )}

            <label className="flex items-center gap-2 text-sm text-foreground">
              <input
                type="checkbox"
                checked={draft.enabled}
                onChange={(event) => updateDraft({ enabled: event.target.checked })}
                className="h-4 w-4"
              />
              {t('notifications.discord.enabled')}
            </label>
          </div>

          <div className="space-y-2 border-t border-border pt-4" role="group" aria-labelledby="notification-discord-events-title">
            <p id="notification-discord-events-title" className="text-sm font-medium text-foreground">
              {t('notifications.discord.eventsTitle')}
            </p>
            <div className="grid gap-2 sm:grid-cols-2">
              {EVENT_KEYS.map((key) => (
                <label key={key} className="flex items-start gap-2 text-sm text-foreground">
                  <input
                    type="checkbox"
                    checked={draft.events[key]}
                    onChange={(event) => updateDraft({ events: { ...draft.events, [key]: event.target.checked } })}
                    className="mt-0.5 h-4 w-4 shrink-0"
                  />
                  {t(`notifications.discord.events.${key}`)}
                </label>
              ))}
            </div>
          </div>

          <div className="space-y-1 border-t border-border pt-4">
            <label className="flex items-start gap-2 text-sm text-foreground">
              <input
                type="checkbox"
                checked={draft.includeNames}
                onChange={(event) => updateDraft({ includeNames: event.target.checked })}
                className="mt-0.5 h-4 w-4 shrink-0"
              />
              {t('notifications.discord.includeNames')}
            </label>
            <p className="pl-6 text-xs text-muted-foreground">
              {draft.includeNames ? t('notifications.discord.includeNamesNote') : t('notifications.discord.excludeNamesNote')}
            </p>
          </div>

          <div className="space-y-1 border-t border-border pt-4">
            <label className="flex items-start gap-2 text-sm text-foreground">
              <input
                type="checkbox"
                checked={draft.includeReplyPreview}
                onChange={(event) => updateDraft({ includeReplyPreview: event.target.checked })}
                className="mt-0.5 h-4 w-4 shrink-0"
              />
              {t('notifications.discord.includeReplyPreview')}
            </label>
            <p className="pl-6 text-xs text-muted-foreground" data-testid="notification-discord-preview-note">
              {draft.includeReplyPreview
                ? t('notifications.discord.includeReplyPreviewNote')
                : t('notifications.discord.excludeReplyPreviewNote')}
            </p>
          </div>

          <div className="space-y-2 border-t border-border pt-4">
            <label htmlFor="notification-discord-mention" className="flex items-center gap-2 text-sm font-medium text-foreground">
              <AtSign className="h-4 w-4 text-muted-foreground" />
              {t('notifications.discord.mentionLabel')}
            </label>
            <Input
              id="notification-discord-mention"
              inputMode="numeric"
              autoComplete="off"
              spellCheck={false}
              className="sm:max-w-xs"
              placeholder={t('notifications.discord.mentionPlaceholder')}
              value={draft.mentionUserId}
              onChange={(event) => updateDraft({ mentionUserId: event.target.value })}
            />
            <p className="text-xs text-muted-foreground">{t('notifications.discord.mentionHint')}</p>
            <div className="flex flex-wrap gap-x-4 gap-y-2">
              {MENTION_KEYS.map((key) => (
                <label
                  key={key}
                  className={`flex items-center gap-2 text-sm ${hasMention ? 'text-foreground' : 'text-muted-foreground'}`}
                >
                  <input
                    type="checkbox"
                    checked={draft.mentionOn[key]}
                    disabled={!hasMention}
                    onChange={(event) => updateDraft({ mentionOn: { ...draft.mentionOn, [key]: event.target.checked } })}
                    className="h-4 w-4"
                  />
                  {t(`notifications.discord.mentionOn.${key}`)}
                </label>
              ))}
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" size="sm" disabled={busy || !canSave} onClick={() => void saveAndClose()}>
                {pendingAction === 'save' && <Loader2 className="h-4 w-4 animate-spin" />}
                {pendingAction === 'save' ? t('notifications.discord.saving') : t('notifications.discord.save')}
              </Button>
              {saved && (
                <span className="text-sm text-green-600 dark:text-green-400">{t('notifications.discord.saved')}</span>
              )}
            </div>
            {errorMessageKey && (
              <p role="alert" className="text-sm text-red-600 dark:text-red-400">
                {t(`notifications.discord.errors.${errorMessageKey}`)}
              </p>
            )}
          </div>

          {configured && (
            <div className="space-y-2 border-t border-border pt-4">
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy || isDirty}
                  onClick={() => void sendTest()}
                >
                  {pendingAction === 'test' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
                  {pendingAction === 'test' ? t('notifications.discord.test.sending') : t('notifications.discord.test.send')}
                </Button>
                <span
                  data-testid="notification-discord-status"
                  className={`min-w-0 text-sm ${
                    discord.lastDelivery && !discord.lastDelivery.ok
                      ? 'text-red-600 dark:text-red-400'
                      : 'text-muted-foreground'
                  }`}
                >
                  {discord.lastDelivery ? describeDelivery(discord.lastDelivery) : t('notifications.discord.status.never')}
                </span>
              </div>
            </div>
          )}

          <p className="text-xs text-muted-foreground">{t('notifications.discord.eventsNote')}</p>
        </>
      )}
    </div>
  );
}
