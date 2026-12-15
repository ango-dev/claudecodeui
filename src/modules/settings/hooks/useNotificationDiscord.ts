import { useCallback, useEffect, useState } from 'react';

import { api, ApiRequestError, readApiJson } from '@/shared/api';
import type {
  NotificationDiscordDelivery,
  NotificationDiscordEvents,
  NotificationDiscordMentionEvents,
  NotificationDiscordState,
} from '@/shared/types';

type DiscordDraft = {
  // A new webhook URL to add or to replace the saved one; empty keeps the saved one.
  url: string;
  enabled: boolean;
  events: NotificationDiscordEvents;
  includeNames: boolean;
  includeReplyPreview: boolean;
  mentionUserId: string;
  mentionOn: NotificationDiscordMentionEvents;
};

type DiscordAction = 'save' | 'remove' | 'test';

type DiscordResponse = { data: { discord: NotificationDiscordState } };
type DiscordTestResponse = { data: { delivery: NotificationDiscordDelivery; discord: NotificationDiscordState } };

const EMPTY_STATE: NotificationDiscordState = {
  configured: false,
  enabled: false,
  host: '',
  webhookId: '',
  tokenHint: '',
  threadId: null,
  events: { completed: true, failed: true, cancelled: false, background: true, decision: true, restart: true, memory: true },
  includeNames: true,
  includeReplyPreview: true,
  mentionUserId: null,
  mentionOn: { decision: true, failed: true },
  lastDelivery: null,
};

// A new webhook starts enabled: saving a URL means "post to it".
const draftFrom = (discord: NotificationDiscordState): DiscordDraft => ({
  url: '',
  enabled: discord.configured ? discord.enabled : true,
  events: { ...discord.events },
  includeNames: discord.includeNames,
  // A server that predates the option sends none: it previews replies.
  includeReplyPreview: discord.includeReplyPreview ?? true,
  mentionUserId: discord.mentionUserId ?? '',
  mentionOn: { ...discord.mentionOn },
});

// Server error codes the card has a message for → `notifications.discord.errors.*`
// keys. Any other failure shows the generic `requestFailed` message.
const ERROR_MESSAGE_KEYS = new Map([
  ['DISCORD_URL_INVALID', 'invalidUrl'],
  ['DISCORD_URL_REQUIRED', 'urlRequired'],
  ['DISCORD_MENTION_INVALID', 'invalidMention'],
  ['DISCORD_NOT_CONFIGURED', 'notConfigured'],
]);

const readErrorMessageKey = (error: unknown): string => (
  (error instanceof ApiRequestError && error.code && ERROR_MESSAGE_KEYS.get(error.code)) || 'requestFailed'
);

const sameSelection = <T extends Record<string, boolean>>(left: T, right: T) => (
  Object.keys(left).every((key) => left[key] === right[key])
);

/** Used by NotificationDiscordCard to load and edit the Discord webhook, its options and its test message. */
export function useNotificationDiscord() {
  // Server copy of the settings; null until the first load finishes.
  const [discord, setDiscord] = useState<NotificationDiscordState | null>(null);
  // Unsaved form values, so typing never sends a request and Save is explicit.
  const [draft, setDraft] = useState<DiscordDraft>(() => draftFrom(EMPTY_STATE));
  // Which request is running, to disable the buttons and label the busy one.
  const [pendingAction, setPendingAction] = useState<DiscordAction | null>(null);
  // Message key (`notifications.discord.errors.*`) of the last failed request, shown under
  // the form until the next edit or action. A failed first load shows it instead of the form.
  const [errorMessageKey, setErrorMessageKey] = useState<string | null>(null);
  // Set after a successful save and cleared by the next edit, to confirm the save.
  const [saved, setSaved] = useState(false);

  const applyDiscord = useCallback((next: NotificationDiscordState) => {
    setDiscord(next);
    setDraft(draftFrom(next));
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await readApiJson<DiscordResponse>(await api.settings.notificationDiscord.get());
        if (!cancelled) {
          applyDiscord(response.data.discord);
        }
      } catch (error) {
        if (!cancelled) {
          setErrorMessageKey(readErrorMessageKey(error));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [applyDiscord]);

  // Resolves true when the request succeeded, so the card can close the replace field.
  const run = useCallback(async (action: DiscordAction, request: () => Promise<void>): Promise<boolean> => {
    setPendingAction(action);
    setErrorMessageKey(null);
    setSaved(false);
    try {
      await request();
      return true;
    } catch (error) {
      setErrorMessageKey(readErrorMessageKey(error));
      return false;
    } finally {
      setPendingAction(null);
    }
  }, []);

  const updateDraft = useCallback((patch: Partial<DiscordDraft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setSaved(false);
    setErrorMessageKey(null);
  }, []);

  const save = useCallback(() => run('save', async () => {
    const url = draft.url.trim();
    const response = await readApiJson<DiscordResponse>(await api.settings.notificationDiscord.save({
      ...(url ? { url } : {}),
      enabled: draft.enabled,
      events: draft.events,
      includeNames: draft.includeNames,
      includeReplyPreview: draft.includeReplyPreview,
      mentionUserId: draft.mentionUserId.trim() || null,
      mentionOn: draft.mentionOn,
    }));
    applyDiscord(response.data.discord);
    setSaved(true);
  }), [applyDiscord, draft, run]);

  const remove = useCallback(() => run('remove', async () => {
    await readApiJson(await api.settings.notificationDiscord.remove());
    applyDiscord(EMPTY_STATE);
  }), [applyDiscord, run]);

  const sendTest = useCallback(() => run('test', async () => {
    const response = await readApiJson<DiscordTestResponse>(await api.settings.notificationDiscord.sendTest());
    setDiscord(response.data.discord);
  }), [run]);

  const isDirty = discord !== null && (
    draft.url.trim() !== ''
    || (discord.configured && draft.enabled !== discord.enabled)
    || !sameSelection(draft.events, discord.events)
    || draft.includeNames !== discord.includeNames
    || draft.includeReplyPreview !== (discord.includeReplyPreview ?? true)
    || draft.mentionUserId.trim() !== (discord.mentionUserId ?? '')
    || !sameSelection(draft.mentionOn, discord.mentionOn)
  );

  return {
    discord,
    draft,
    isDirty,
    pendingAction,
    errorMessageKey,
    saved,
    updateDraft,
    // Drops a typed replacement URL, e.g. when the owner cancels replacing it.
    clearDraftUrl: () => updateDraft({ url: '' }),
    save,
    remove,
    sendTest,
  };
}
