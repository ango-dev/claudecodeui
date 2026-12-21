import { randomUUID } from 'node:crypto';

// @ts-expect-error -- web-push ships no type declarations in this project (see vapid-keys.service).
import webPush from 'web-push';

import { notificationPreferencesDb, pushSubscriptionsDb, sessionsDb } from '@/modules/database/index.js';
import { sendDesktopNotification as sendDesktopNotificationToClients } from '@/modules/notifications/services/desktop-notification-clients.service.js';
import { discordNotificationsService } from '@/modules/notifications/services/discord-notifications.service.js';
import { webhookNotificationsService } from '@/modules/notifications/services/webhook-notifications.service.js';
import type { AnyRecord, ChatRunReplySnapshot, InterruptedRunSkipReason } from '@/shared/types.js';

const KIND_TO_PREF_KEY: Record<string, string> = {
  action_required: 'actionRequired',
  stop: 'stop',
  error: 'error'
};

const PROVIDER_LABELS: Record<string, string> = {
  claude: 'Claude',
  cursor: 'Cursor',
  codex: 'Codex',
  antigravity: 'Antigravity',
  opencode: 'OpenCode',
  system: 'System'
};

/**
 * One notification as the orchestrator and its channels see it. Runtimes build
 * it with `createNotificationEvent`; callers that build one by hand (tests,
 * older call sites) may leave any field out, so every field is optional here
 * and read defensively.
 */
type NotificationEvent = {
  provider?: string;
  sessionId?: string | null;
  kind?: string;
  code?: string;
  meta?: AnyRecord;
  severity?: string;
  requiresUserAction?: boolean;
  dedupeKey?: string | null;
  runDedupeKey?: string | null;
  previewText?: string | null;
  holdForLateDesktopClientsMs?: number;
  createdAt?: string;
};

type NotificationPreferences = ReturnType<typeof notificationPreferencesDb.getPreferences>;

type NotificationPayload = ReturnType<typeof buildNotificationPayload>;

/** What a channel is told about whether an event repeats one it already delivered. */
type DedupeVerdict = { duplicate: boolean; runDuplicate: boolean | null };

type NotificationChannel = {
  id: string;
  isEnabled: (preferences: NotificationPreferences) => boolean;
  ownsEventSelection?: boolean;
  isDuplicate?: (dedupe: DedupeVerdict) => boolean;
  send: (input: { userId: number; event: NotificationEvent; payload: NotificationPayload }) => unknown;
};

const recentEventKeys = new Map<string, number>();
const DEDUPE_WINDOW_MS = 20000;

const cleanupOldEventKeys = () => {
  const now = Date.now();
  for (const [key, timestamp] of recentEventKeys.entries()) {
    if (now - timestamp > DEDUPE_WINDOW_MS) {
      recentEventKeys.delete(key);
    }
  }
};

function isNotificationEventEnabled(preferences: NotificationPreferences | undefined, event: NotificationEvent): boolean {
  const prefEventKey = KIND_TO_PREF_KEY[event.kind as string];
  const events = preferences?.events as Record<string, unknown> | undefined;
  const eventEnabled = prefEventKey ? Boolean(events?.[prefEventKey]) : true;

  return eventEnabled;
}

/** Records `key` and answers whether it was already seen inside the dedupe window. */
function isRecentKey(key: string): boolean {
  if (recentEventKeys.has(key)) {
    return true;
  }
  recentEventKeys.set(key, Date.now());
  return false;
}

function isDuplicate(event: NotificationEvent): boolean {
  cleanupOldEventKeys();
  return isRecentKey(event.dedupeKey || `${event.provider}:${event.kind || 'info'}:${event.code || 'generic'}:${event.sessionId || 'none'}`);
}

/**
 * Whether a run lifecycle event of a known run was already delivered inside
 * the window: `null` when the run is unknown. Keyed by the run, so the next
 * turn of the same session is never collapsed into the previous one.
 */
function isDuplicateOfRun(event: NotificationEvent): boolean | null {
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
let resolveRunId: ((appSessionId: string) => unknown) | null = null;

/**
 * Installs (or, with `null`, removes) the lookup from app session id to the
 * id of its current or just-finished chat run. Used by the server
 * composition root (wired to the chat run registry) and by tests.
 */
export function setNotificationRunResolver(resolver: unknown): void {
  resolveRunId = typeof resolver === 'function' ? resolver as (appSessionId: string) => unknown : null;
}

/** The run a lifecycle event belongs to: an explicit id, else the registry's. */
function readRunId({ provider, sessionId, runId }: { provider: string; sessionId: string | null; runId?: string | null }): string | null {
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
 */
let resolveRunReply: ((appSessionId: string) => ChatRunReplySnapshot | null) | null = null;

/**
 * Installs (or, with `null`, removes) the lookup from app session id to what
 * its current or just-finished chat run last said. Used by the server
 * composition root (wired to the chat run registry) and by tests.
 */
export function setNotificationReplyResolver(resolver: unknown): void {
  resolveRunReply = typeof resolver === 'function'
    ? resolver as (appSessionId: string) => ChatRunReplySnapshot | null
    : null;
}

/** The reply snapshot of the run a lifecycle event belongs to, or null when unknown. */
function readRunReply({ provider, sessionId }: { provider: string; sessionId: string | null }): ChatRunReplySnapshot | null {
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
function readPreviewText(
  snapshot: ChatRunReplySnapshot | null,
  { code, stopReason = null, errorMessage = null }: { code: string; stopReason?: string | null; errorMessage?: string | null },
): string | null {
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

/**
 * Builds a normalized notification event. Used by the provider runtimes and the
 * settings module (the "push enabled" confirmation) to describe what happened,
 * before handing it to `notifyUserIfEnabled`.
 */
export function createNotificationEvent({
  provider,
  sessionId = null,
  kind = 'info',
  code = 'generic.info',
  meta = {},
  severity = 'info',
  dedupeKey = null,
  runDedupeKey = null,
  previewText = null,
  requiresUserAction = false,
  holdForLateDesktopClientsMs = 0
}: {
  provider: string;
  sessionId?: string | null;
  kind?: string;
  code?: string;
  meta?: AnyRecord;
  severity?: string;
  dedupeKey?: string | null;
  runDedupeKey?: string | null;
  previewText?: string | null;
  requiresUserAction?: boolean;
  holdForLateDesktopClientsMs?: number;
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
    // How long the desktop channel keeps the event for desktop apps that
    // connect after it is sent (0: only the ones connected now get it).
    holdForLateDesktopClientsMs,
    createdAt: new Date().toISOString()
  };
}

function normalizeErrorMessage(error: unknown): string {
  if (typeof error === 'string') {
    return error;
  }

  if (error && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message;
  }

  if (error == null) {
    return 'Unknown error';
  }

  return String(error);
}

function normalizeSessionName(sessionName: unknown): string | null {
  if (typeof sessionName !== 'string') {
    return null;
  }

  const normalized = sessionName.replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return null;
  }

  return normalized.length > 80 ? `${normalized.slice(0, 77)}...` : normalized;
}

type SessionRow = NonNullable<ReturnType<typeof sessionsDb.getSessionById>>;

function rowMatchesProvider(row: SessionRow | null | undefined, provider: string | undefined): row is SessionRow {
  return Boolean(row) && (!provider || row?.provider === provider);
}

function resolveSessionRow(sessionId: string | null | undefined, provider: string | undefined): SessionRow | null {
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

function normalizeNotificationSession(event: NotificationEvent): NotificationEvent {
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

function resolveSessionName(event: NotificationEvent): string | null {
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
function resolveUserSetSessionName(event: NotificationEvent): string | null {
  if (!event.sessionId || !event.provider || event.provider === 'system') {
    return null;
  }

  return normalizeSessionName(sessionsDb.getUserSetSessionName(event.sessionId));
}

/** Why a session was not resumed, as the restart notification says it. */
const RESTART_SKIP_REASON_TEXT: Record<InterruptedRunSkipReason, string> = {
  disabled: 'resuming after a restart is turned off',
  crash_loop: 'it had been resumed shortly before this restart',
  unavailable: 'its agent is not available',
  continued: 'a new turn had already started',
  failed: 'the resume could not be started',
};

/**
 * The text of a `server.restarted` notification, from the counts and (for the
 * user's own devices only) the names of the sessions in its `meta`.
 */
function describeServerRestart(meta: AnyRecord | undefined): string {
  const resumedCount = typeof meta?.resumedCount === 'number' ? meta.resumedCount : 0;
  const notResumed: Array<{ sessionName?: unknown; reason?: unknown }> = Array.isArray(meta?.notResumed) ? meta.notResumed : [];
  const plural = (count: number) => (count === 1 ? 'session' : 'sessions');
  let text = `CloudCLI restarted — resumed ${resumedCount} ${plural(resumedCount)}`;
  if (notResumed.length > 0) {
    const named = notResumed.map((entry) => {
      const name = normalizeSessionName(entry.sessionName) ?? 'Untitled session';
      const reason = RESTART_SKIP_REASON_TEXT[entry.reason as InterruptedRunSkipReason];
      return reason ? `"${name}" (${reason})` : `"${name}"`;
    });
    text += `. Not resumed: ${named.join('; ')}`;
  }
  return text;
}

/**
 * The title, body and data a Web Push or desktop notification shows for an
 * event. Used by `notifyUserIfEnabled` and by the notifications tests.
 */
export function buildNotificationPayload(event: NotificationEvent) {
  const normalizedEvent = normalizeNotificationSession(event);
  const CODE_MAP: Record<string, string> = {
    'permission.required': normalizedEvent.meta?.toolName
      ? `Action Required: Tool "${normalizedEvent.meta.toolName}" needs approval`
      : 'Action Required: A tool needs your approval',
    'run.stopped': normalizedEvent.meta?.stopReason || 'Run Stopped: The run has stopped',
    'run.background_completed': 'Background work finished',
    'run.failed': normalizedEvent.meta?.error ? `Run Failed: ${normalizedEvent.meta.error}` : 'Run Failed: The run encountered an error',
    'agent.notification': normalizedEvent.meta?.message ? String(normalizedEvent.meta.message) : 'You have a new notification',
    'memory.warning': normalizedEvent.meta?.message ? String(normalizedEvent.meta.message) : 'Memory is running low',
    'memory.critical': normalizedEvent.meta?.message ? String(normalizedEvent.meta.message) : 'Memory is critically low',
    'memory.stopped': normalizedEvent.meta?.message ? String(normalizedEvent.meta.message) : 'A process was stopped to free memory',
    'push.enabled': 'Push notifications are now enabled!',
    'server.restarted': describeServerRestart(normalizedEvent.meta)
  };
  const providerLabel = PROVIDER_LABELS[normalizedEvent.provider as string] || 'Assistant';
  const sessionName = resolveSessionName(normalizedEvent);
  const message = CODE_MAP[normalizedEvent.code as string] || 'You have a new notification';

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

function sendWebPushPayload(userId: number, payload: NotificationPayload): Promise<void> {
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
        const statusCode = (result.reason as { statusCode?: unknown } | null)?.statusCode;
        if (statusCode === 410 || statusCode === 404) {
          pushSubscriptionsDb.removeSubscription(subscriptions[index].endpoint);
        }
      }
    });
  });
}

const notificationChannels: NotificationChannel[] = [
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
    send: ({ userId, event, payload }) => sendDesktopNotificationToClients(userId, payload, {
      holdForLateClientsMs: event.holdForLateDesktopClientsMs ?? 0
    })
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
      agentName: PROVIDER_LABELS[event.provider as string] || null,
      // Not `payload.data.sessionName`: Web Push and desktop stay on the
      // user's own devices, Discord does not.
      sessionName: resolveUserSetSessionName(event),
      // Posted only when the owner left "Include a preview of the reply" on.
      previewText: event.previewText ?? null
    })
  }
];

/**
 * Delivers one event to the user through every channel that is on for it.
 * `userId` arrives as the chat writer carries it (a number, or a numeric
 * string on some auth paths); `event` is what `createNotificationEvent` built.
 * Used by the provider runtimes (approvals, agent notifications), the settings
 * module, and every `notify*` helper below.
 */
export function notifyUserIfEnabled({ userId, event }: { userId: unknown; event: unknown }): void {
  if (!userId || !event) {
    return;
  }

  // Passed on unchanged: the repositories and channels accept both forms.
  const ownerId = userId as number;
  const normalizedEvent = normalizeNotificationSession(event as NotificationEvent);
  const preferences = notificationPreferencesDb.getPreferences(ownerId);
  // The Event Types preferences gate every channel except those with their own
  // event choices (Discord), which filter the event themselves.
  const eventEnabled = isNotificationEventEnabled(preferences, normalizedEvent);
  const channels = notificationChannels.filter(
    (channel) => (eventEnabled || channel.ownsEventSelection) && channel.isEnabled(preferences)
  );
  if (channels.length === 0) {
    return;
  }
  const dedupe: DedupeVerdict = { duplicate: isDuplicate(normalizedEvent), runDuplicate: isDuplicateOfRun(normalizedEvent) };

  const payload = buildNotificationPayload(normalizedEvent);
  for (const channel of channels) {
    // Web Push and desktop keep the per-session 20 s window.
    if (channel.isDuplicate ? channel.isDuplicate(dedupe) : dedupe.duplicate) {
      continue;
    }
    Promise.resolve(channel.send({ userId: ownerId, event: normalizedEvent, payload })).catch((err) => {
      console.error(`Notification channel "${channel.id}" send error:`, err);
    });
  }
}

/**
 * `durationMs` is optional: a runtime that knows how long the run took passes
 * it, and channels that show a duration (Discord) use it when present.
 */
function readDurationMeta(durationMs: unknown): { durationMs?: number } {
  return typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0 ? { durationMs } : {};
}

/**
 * The per-run dedupe key of a run lifecycle event, or null when its run is
 * unknown. `runId` is optional: runtimes that do not know it leave it to the
 * chat run registry lookup.
 */
function buildRunDedupeKey({ provider, sessionId, runId, suffix }: {
  provider: string;
  sessionId: string | null;
  runId?: string | null;
  suffix: string;
}): string | null {
  const resolvedRunId = readRunId({ provider, sessionId, runId });
  return resolvedRunId ? `${provider}:run:${resolvedRunId}:${suffix}` : null;
}

/** What a runtime reports about a run's end; ids arrive as the runtime holds them. */
type RunLifecycleReport = {
  userId: unknown;
  provider: string;
  sessionId?: string | null;
  sessionName?: string | null;
  runId?: string | null;
};

/** Used by the provider runtimes to report a run that completed or was stopped. */
export function notifyRunStopped({
  userId,
  provider,
  sessionId = null,
  stopReason = 'completed',
  sessionName = null,
  durationMs = undefined,
  runId = null,
}: RunLifecycleReport & { stopReason?: string; durationMs?: number }): void {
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
 * Push and desktop; Discord and the webhook collapse per run. Used by the
 * Claude runtime (background tasks reported back after the turn) and the
 * Codex runtime (the last agent of a held app-server finished), the runtimes
 * that hold background work past a turn.
 */
export function notifyBackgroundWorkCompleted({ userId, provider, sessionId = null, sessionName = null, runId = null }: RunLifecycleReport): void {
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

/**
 * Reports a failed agent run through every channel the user enabled.
 *
 * Nothing is sent without a `userId`. `error` is an error or its message text;
 * repeats of the same text for one session are deduplicated. `sessionName` is
 * looked up from the session when absent, and never leaves the user's own
 * devices: Discord sends only a name the user typed.
 *
 * Used by the provider runtimes for a run that ended with an error, and by the
 * WebSocket chat gateway for a turn it stops because its folder is missing.
 */
export function notifyRunFailed({
  userId,
  provider,
  sessionId = null,
  error,
  sessionName = null,
  durationMs = undefined,
  runId = null,
}: RunLifecycleReport & { error: unknown; durationMs?: number }): void {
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

/**
 * How long the restart notification waits for desktop apps that are not
 * connected yet. It goes out about a second after boot when nothing is
 * resumed (right after the last resume starts otherwise), while desktop apps
 * are still in the reconnect backoff the restart put them in: it doubles from
 * 2 s up to 30 s between attempts, so an app whose server was down for a
 * while comes back up to 30 s after the server does, plus its registration
 * round trip. Holding the notification for the desktop channel, and handing
 * it to each app as it registers, reaches them whenever they come back within
 * this window, where a fixed delay before sending would be a guess that
 * either misses slow apps or holds back Web Push and Discord, which need no
 * connection and still go out at once. Two minutes covers the backoff with a
 * wide margin; an app that comes back later was not merely reconnecting.
 */
const SERVER_RESTART_DESKTOP_HOLD_MS = 2 * 60 * 1000;

/**
 * Tells a user, once after the server has started, that it restarted while
 * some of their sessions were working: how many were resumed, and which were
 * not and why.
 *
 * Uses the `stop` kind, like background work finishing, so it rides the "run
 * stopped" preference (the restart did stop those runs) rather than a new
 * opt-in. The names in `notResumed` reach only the user's own devices (Web
 * Push, desktop); Discord posts the counts. Desktop apps that reconnect
 * within SERVER_RESTART_DESKTOP_HOLD_MS still get it. Used by the run-recovery
 * module once it has dealt with every run the restart interrupted.
 */
export function notifyServerRestarted({ userId, resumedCount, notResumed }: {
  userId: number;
  resumedCount: number;
  notResumed: Array<{ sessionId: string; sessionName: string | null; reason: InterruptedRunSkipReason }>;
}): void {
  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider: 'system',
      kind: 'stop',
      code: 'server.restarted',
      meta: { resumedCount, notResumedCount: notResumed.length, notResumed },
      severity: notResumed.length > 0 ? 'warning' : 'info',
      // Sent once per startup and never a repeat of another: a server that
      // crash-loops restarts within the dedupe window, and each restart counts.
      dedupeKey: `system:server.restarted:${userId}:${randomUUID()}`,
      holdForLateDesktopClientsMs: SERVER_RESTART_DESKTOP_HOLD_MS
    })
  });
}

/**
 * The memory watchdog's codes, per what it did: told a session that memory is
 * low, told it memory is critically low (automatic stopping off, or nothing
 * worth stopping), or stopped one of its processes.
 */
const MEMORY_WATCHDOG_CODES: Record<string, string> = {
  warning: 'memory.warning',
  critical: 'memory.critical',
  // Critically low, and the largest process is not a session's: reported, never stopped.
  untagged: 'memory.critical',
  stopped: 'memory.stopped'
};

/**
 * Reports what the memory watchdog did. Used by the memory-watchdog module.
 *
 * Uses the `error` kind, so it rides the existing "Errors" event preference
 * (on by default) for Web Push and desktop, the way background work rides
 * "stop", rather than needing a new opt-in. Discord follows its own "Memory
 * running low" choice and posts fixed text with the figures only; the
 * webhook channel sends run lifecycle events only and skips it.
 *
 * `message` is the line Web Push and desktop show (it may name the command,
 * which stays on the user's own devices). `provider` is the session's agent,
 * or 'system' when no session is involved. The watchdog debounces itself;
 * the dedupe key carries the pid so two different stops are never collapsed.
 */
export function notifyMemoryWatchdogEvent({
  userId,
  kind,
  provider = 'system',
  sessionId = null,
  message,
  availablePercent,
  processBytes = null,
  pid = null
}: {
  userId: number;
  kind: 'warning' | 'critical' | 'untagged' | 'stopped';
  provider?: string;
  sessionId?: string | null;
  message: string;
  availablePercent: number;
  processBytes?: number | null;
  pid?: number | null;
}): void {
  const code = MEMORY_WATCHDOG_CODES[kind] ?? 'memory.warning';
  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'error',
      code,
      meta: {
        message,
        availablePercent: Number.isFinite(availablePercent) ? availablePercent : null,
        processBytes: typeof processBytes === 'number' && Number.isFinite(processBytes) ? processBytes : null
      },
      severity: code === 'memory.warning' ? 'warning' : 'error',
      dedupeKey: `memory:${code}:${sessionId || 'none'}:${pid ?? 'none'}`
    })
  });
}
