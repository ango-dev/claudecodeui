import webPush from 'web-push';

import { notificationPreferencesDb, pushSubscriptionsDb, sessionsDb } from '@/modules/database/index.js';
import { sendDesktopNotification as sendDesktopNotificationToClients } from '@/modules/notifications/services/desktop-notification-clients.service.js';
import { discordNotificationsService } from '@/modules/notifications/services/discord-notifications.service.js';
import { webhookNotificationsService } from '@/modules/notifications/services/webhook-notifications.service.js';

const KIND_TO_PREF_KEY = {
  action_required: 'actionRequired',
  stop: 'stop',
  error: 'error'
};

const PROVIDER_LABELS = {
  claude: 'Claude',
  cursor: 'Cursor',
  codex: 'Codex',
  antigravity: 'Antigravity',
  opencode: 'OpenCode',
  system: 'System'
};

const recentEventKeys = new Map();
const DEDUPE_WINDOW_MS = 20000;

const cleanupOldEventKeys = () => {
  const now = Date.now();
  for (const [key, timestamp] of recentEventKeys.entries()) {
    if (now - timestamp > DEDUPE_WINDOW_MS) {
      recentEventKeys.delete(key);
    }
  }
};

function isNotificationEventEnabled(preferences, event) {
  const prefEventKey = KIND_TO_PREF_KEY[event.kind];
  const eventEnabled = prefEventKey ? Boolean(preferences?.events?.[prefEventKey]) : true;

  return eventEnabled;
}

/** Records `key` and answers whether it was already seen inside the dedupe window. */
function isRecentKey(key) {
  if (recentEventKeys.has(key)) {
    return true;
  }
  recentEventKeys.set(key, Date.now());
  return false;
}

function isDuplicate(event) {
  cleanupOldEventKeys();
  return isRecentKey(event.dedupeKey || `${event.provider}:${event.kind || 'info'}:${event.code || 'generic'}:${event.sessionId || 'none'}`);
}

/**
 * Whether a run lifecycle event of a known run was already delivered inside
 * the window: `null` when the run is unknown. Keyed by the run, so the next
 * turn of the same session is never collapsed into the previous one.
 */
function isDuplicateOfRun(event) {
  if (!event.runDedupeKey) {
    return null;
  }
  cleanupOldEventKeys();
  return isRecentKey(event.runDedupeKey);
}

/**
 * Finds the chat run an app session is on (or has just finished). Installed
 * by the composition root from the chat run registry; the runtimes that
 * report run ends do not know the registry's run ids.
 */
let resolveRunId = null;

/**
 * Installs (or, with `null`, removes) the lookup from app session id to the
 * id of its current or just-finished chat run. Used by the server
 * composition root (wired to the chat run registry) and by tests.
 */
function setNotificationRunResolver(resolver) {
  resolveRunId = typeof resolver === 'function' ? resolver : null;
}

/** The run a lifecycle event belongs to: an explicit id, else the registry's. */
function readRunId({ provider, sessionId, runId }) {
  if (typeof runId === 'string' && runId) {
    return runId;
  }
  if (!resolveRunId || !sessionId) {
    return null;
  }
  const appSessionId = resolveSessionRow(sessionId, provider)?.session_id ?? sessionId;
  try {
    const resolved = resolveRunId(appSessionId);
    return typeof resolved === 'string' && resolved ? resolved : null;
  } catch {
    return null;
  }
}

/**
 * Reads what an app session's current or just-finished chat run last said
 * (its last reply and last error). Installed by the composition root from the
 * chat run registry, like `resolveRunId`.
 * @type {((appSessionId: string) => import('@/shared/types.js').ChatRunReplySnapshot | null) | null}
 */
let resolveRunReply = null;

/**
 * Installs (or, with `null`, removes) the lookup from app session id to what
 * its current or just-finished chat run last said. Used by the server
 * composition root (wired to the chat run registry) and by tests.
 */
function setNotificationReplyResolver(resolver) {
  resolveRunReply = typeof resolver === 'function' ? resolver : null;
}

/** The reply snapshot of the run a lifecycle event belongs to, or null when unknown. */
function readRunReply({ provider, sessionId }) {
  if (!resolveRunReply || !sessionId) {
    return null;
  }
  const appSessionId = resolveSessionRow(sessionId, provider)?.session_id ?? sessionId;
  try {
    const snapshot = resolveRunReply(appSessionId);
    return snapshot && typeof snapshot === 'object' ? snapshot : null;
  } catch {
    return null;
  }
}

/**
 * The text a channel may preview for a run lifecycle event, read at the
 * moment the runtime reports the event (the run is still the session's
 * current one then; a queued turn takes the slot only afterwards):
 * - a finished run: its final reply;
 * - background work finished: the reply that work wrote after the turn, if
 *   any (a run that is going again has moved on to a new turn);
 * - a failed run: the error the chat showed, else the runtime's error.
 * Only the Discord channel reads it, and only when its owner allows previews.
 */
function readPreviewText(snapshot, { code, stopReason = null, errorMessage = null }) {
  if (code === 'run.stopped') {
    return stopReason === 'completed' ? snapshot?.finalReply ?? null : null;
  }
  if (code === 'run.background_completed') {
    return snapshot && snapshot.finalReplyAfterComplete && !snapshot.running ? snapshot.finalReply : null;
  }
  if (code === 'run.failed') {
    return snapshot?.lastError ?? errorMessage;
  }
  return null;
}

function createNotificationEvent({
  provider,
  sessionId = null,
  kind = 'info',
  code = 'generic.info',
  meta = {},
  severity = 'info',
  dedupeKey = null,
  runDedupeKey = /** @type {string | null} */ (null),
  previewText = /** @type {string | null} */ (null),
  requiresUserAction = false
}) {
  return {
    provider,
    sessionId,
    kind,
    code,
    meta,
    severity,
    requiresUserAction,
    dedupeKey,
    // Set on run lifecycle events whose run is known; see `isDuplicateOfRun`.
    runDedupeKey,
    // The run's reply (or error) for channels that preview it; see
    // `readPreviewText`. Kept out of `meta`, which other channels read.
    previewText: typeof previewText === 'string' && previewText.trim() ? previewText : null,
    createdAt: new Date().toISOString()
  };
}

function normalizeErrorMessage(error) {
  if (typeof error === 'string') {
    return error;
  }

  if (error && typeof error.message === 'string') {
    return error.message;
  }

  if (error == null) {
    return 'Unknown error';
  }

  return String(error);
}

function normalizeSessionName(sessionName) {
  if (typeof sessionName !== 'string') {
    return null;
  }

  const normalized = sessionName.replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return null;
  }

  return normalized.length > 80 ? `${normalized.slice(0, 77)}...` : normalized;
}

function rowMatchesProvider(row, provider) {
  return row && (!provider || row.provider === provider);
}

function resolveSessionRow(sessionId, provider) {
  if (!sessionId) {
    return null;
  }

  const appSessionRow = sessionsDb.getSessionById(sessionId);
  if (rowMatchesProvider(appSessionRow, provider)) {
    return appSessionRow;
  }

  const providerSessionRow = sessionsDb.getSessionByProviderSessionId(sessionId);
  if (rowMatchesProvider(providerSessionRow, provider)) {
    return providerSessionRow;
  }

  return null;
}

function normalizeNotificationSession(event) {
  if (!event?.sessionId || !event.provider || event.provider === 'system') {
    return event;
  }

  const row = resolveSessionRow(event.sessionId, event.provider);
  if (!row || row.session_id === event.sessionId) {
    return event;
  }

  return {
    ...event,
    sessionId: row.session_id
  };
}

function resolveSessionName(event) {
  const explicitSessionName = normalizeSessionName(event.meta?.sessionName);
  if (explicitSessionName) {
    return explicitSessionName;
  }

  if (!event.sessionId || !event.provider) {
    return null;
  }

  return normalizeSessionName(sessionsDb.getSessionName(event.sessionId, event.provider));
}

/**
 * The session name a channel that posts outside CloudCLI may carry: only a
 * name the user typed. Every automatic name (CloudCLI's placeholder from the
 * first message, a provider's title, the runtime's `meta.sessionName`
 * summary) is derived from what was said, so it is never sent off-device.
 */
function resolveUserSetSessionName(event) {
  if (!event.sessionId || !event.provider || event.provider === 'system') {
    return null;
  }

  return normalizeSessionName(sessionsDb.getUserSetSessionName(event.sessionId));
}

function buildNotificationPayload(event) {
  const normalizedEvent = normalizeNotificationSession(event);
  const CODE_MAP = {
    'permission.required': normalizedEvent.meta?.toolName
      ? `Action Required: Tool "${normalizedEvent.meta.toolName}" needs approval`
      : 'Action Required: A tool needs your approval',
    'run.stopped': normalizedEvent.meta?.stopReason || 'Run Stopped: The run has stopped',
    'run.background_completed': 'Background work finished',
    'run.failed': normalizedEvent.meta?.error ? `Run Failed: ${normalizedEvent.meta.error}` : 'Run Failed: The run encountered an error',
    'agent.notification': normalizedEvent.meta?.message ? String(normalizedEvent.meta.message) : 'You have a new notification',
    'push.enabled': 'Push notifications are now enabled!'
  };
  const providerLabel = PROVIDER_LABELS[normalizedEvent.provider] || 'Assistant';
  const sessionName = resolveSessionName(normalizedEvent);
  const message = CODE_MAP[normalizedEvent.code] || 'You have a new notification';

  return {
    title: sessionName || 'CloudCLI',
    body: `${providerLabel}: ${message}`,
    data: {
      sessionId: normalizedEvent.sessionId || null,
      code: normalizedEvent.code,
      provider: normalizedEvent.provider || null,
      sessionName,
      tag: `${normalizedEvent.provider || 'assistant'}:${normalizedEvent.sessionId || 'none'}:${normalizedEvent.code}`
    }
  };
}

function sendWebPushPayload(userId, payload) {
  const subscriptions = pushSubscriptionsDb.getSubscriptions(userId);
  if (!subscriptions.length) return Promise.resolve();

  const serializedPayload = JSON.stringify(payload);
  return Promise.allSettled(
    subscriptions.map((sub) =>
      webPush.sendNotification(
        {
          endpoint: sub.endpoint,
          keys: {
            p256dh: sub.keys_p256dh,
            auth: sub.keys_auth
          }
        },
        serializedPayload
      )
    )
  ).then((results) => {
    results.forEach((result, index) => {
      if (result.status === 'rejected') {
        const statusCode = result.reason?.statusCode;
        if (statusCode === 410 || statusCode === 404) {
          pushSubscriptionsDb.removeSubscription(subscriptions[index].endpoint);
        }
      }
    });
  });
}

const notificationChannels = [
  {
    id: 'webPush',
    // TODO: Web push still uses push_subscriptions. Do not remove that table until
    // browser push subscriptions are migrated into notification_channel_endpoints.
    isEnabled: (preferences) => Boolean(preferences?.channels?.webPush),
    send: ({ userId, payload }) => sendWebPushPayload(userId, payload)
  },
  {
    id: 'desktop',
    isEnabled: (preferences) => Boolean(preferences?.channels?.desktop),
    send: ({ userId, payload }) => sendDesktopNotificationToClients(userId, payload)
  },
  {
    id: 'webhook',
    // Gated by the webhook endpoint row's own `enabled` flag instead of
    // preferences.channels, which the Settings client rewrites with only its
    // known keys. The channel sends run lifecycle events only.
    isEnabled: () => true,
    // The per-session window would swallow a second run of the same session
    // that ends the same way within 20 s, so the webhook only collapses one
    // run reported twice; a run it cannot identify is always sent (receivers
    // dedupe on the event id).
    isDuplicate: ({ runDuplicate }) => runDuplicate === true,
    send: ({ userId, event }) => webhookNotificationsService.sendForEvent({ userId, event })
  },
  {
    id: 'discord',
    // Gated by the Discord endpoint row's own `enabled` flag, like the webhook.
    isEnabled: () => true,
    // The Discord card has its own event choices (including every pending
    // decision), so the Event Types checkboxes above it do not filter it.
    ownsEventSelection: true,
    // A person reads Discord, so one event never pings twice: a run's end is
    // collapsed per run (back-to-back turns of one session each post), other
    // events keep the 20 s window, as Web Push and desktop do. Pending
    // decisions carry their request id in the dedupe key, so two different
    // prompts are never collapsed.
    isDuplicate: ({ duplicate, runDuplicate }) => runDuplicate ?? duplicate,
    send: ({ userId, event }) => discordNotificationsService.sendForEvent({
      userId,
      event,
      agentName: PROVIDER_LABELS[event.provider] || null,
      // Not `payload.data.sessionName`: Web Push and desktop stay on the
      // user's own devices, Discord does not.
      sessionName: resolveUserSetSessionName(event),
      // Posted only when the owner left "Include a preview of the reply" on.
      previewText: event.previewText ?? null
    })
  }
];

function notifyUserIfEnabled({ userId, event }) {
  if (!userId || !event) {
    return;
  }

  const normalizedEvent = normalizeNotificationSession(event);
  const preferences = notificationPreferencesDb.getPreferences(userId);
  // The Event Types preferences gate every channel except those with their own
  // event choices (Discord), which filter the event themselves.
  const eventEnabled = isNotificationEventEnabled(preferences, normalizedEvent);
  const channels = notificationChannels.filter(
    (channel) => (eventEnabled || channel.ownsEventSelection) && channel.isEnabled(preferences)
  );
  if (channels.length === 0) {
    return;
  }
  const dedupe = { duplicate: isDuplicate(normalizedEvent), runDuplicate: isDuplicateOfRun(normalizedEvent) };

  const payload = buildNotificationPayload(normalizedEvent);
  for (const channel of channels) {
    // Web Push and desktop keep the per-session 20 s window.
    if (channel.isDuplicate ? channel.isDuplicate(dedupe) : dedupe.duplicate) {
      continue;
    }
    Promise.resolve(channel.send({ userId, event: normalizedEvent, payload })).catch((err) => {
      console.error(`Notification channel "${channel.id}" send error:`, err);
    });
  }
}

/**
 * `durationMs` is optional: a runtime that knows how long the run took passes
 * it, and channels that show a duration (Discord) use it when present.
 */
function readDurationMeta(durationMs) {
  return typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0 ? { durationMs } : {};
}

/**
 * The per-run dedupe key of a run lifecycle event, or null when its run is
 * unknown. `runId` is optional: runtimes that do not know it leave it to the
 * chat run registry lookup.
 */
function buildRunDedupeKey({ provider, sessionId, runId, suffix }) {
  const resolvedRunId = readRunId({ provider, sessionId, runId });
  return resolvedRunId ? `${provider}:run:${resolvedRunId}:${suffix}` : null;
}

function notifyRunStopped({ userId, provider, sessionId = null, stopReason = 'completed', sessionName = null, durationMs = /** @type {number | undefined} */ (undefined), runId = /** @type {string | null} */ (null) }) {
  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'stop',
      code: 'run.stopped',
      meta: { stopReason, sessionName, ...readDurationMeta(durationMs) },
      severity: 'info',
      dedupeKey: `${provider}:run:stop:${sessionId || 'none'}:${stopReason}`,
      runDedupeKey: buildRunDedupeKey({ provider, sessionId, runId, suffix: `stop:${stopReason}` }),
      previewText: readPreviewText(readRunReply({ provider, sessionId }), { code: 'run.stopped', stopReason })
    })
  });
}

/**
 * Reports background work that finished after its turn had already completed.
 *
 * Uses the `stop` kind so it rides the existing "run stopped" preference rather
 * than needing a new opt-in that would default to off. No explicit dedupeKey, so
 * the default composite key collapses repeats inside the dedupe window on Web
 * Push and desktop; Discord and the webhook collapse per run.
 */
function notifyBackgroundWorkCompleted({ userId, provider, sessionId = null, sessionName = null, runId = /** @type {string | null} */ (null) }) {
  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'stop',
      code: 'run.background_completed',
      meta: { sessionName },
      severity: 'info',
      runDedupeKey: buildRunDedupeKey({ provider, sessionId, runId, suffix: 'background' }),
      previewText: readPreviewText(readRunReply({ provider, sessionId }), { code: 'run.background_completed' })
    })
  });
}

function notifyRunFailed({ userId, provider, sessionId = null, error, sessionName = null, durationMs = /** @type {number | undefined} */ (undefined), runId = /** @type {string | null} */ (null) }) {
  const errorMessage = normalizeErrorMessage(error);

  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'error',
      code: 'run.failed',
      meta: { error: errorMessage, sessionName, ...readDurationMeta(durationMs) },
      severity: 'error',
      dedupeKey: `${provider}:run:error:${sessionId || 'none'}:${errorMessage}`,
      runDedupeKey: buildRunDedupeKey({ provider, sessionId, runId, suffix: 'error' }),
      previewText: readPreviewText(readRunReply({ provider, sessionId }), { code: 'run.failed', errorMessage })
    })
  });
}

export {
  buildNotificationPayload,
  createNotificationEvent,
  notifyUserIfEnabled,
  notifyRunStopped,
  notifyRunFailed,
  notifyBackgroundWorkCompleted,
  setNotificationRunResolver,
  setNotificationReplyResolver
};
