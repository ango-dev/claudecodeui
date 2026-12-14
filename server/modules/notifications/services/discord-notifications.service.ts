import { randomUUID } from 'node:crypto';
import dns from 'node:dns';
import path from 'node:path';

import { notificationChannelEndpointsDb, projectsDb, sessionsDb } from '@/modules/database/index.js';
import {
  createInFlightTracker,
  createOutboundPoster,
  isBlockedDestinationHost,
  waitForDelay,
} from '@/modules/notifications/services/outbound-delivery.service.js';
import type { OutboundDeliveryAttempt, OutboundDeliveryAttemptError } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

/**
 * Discord channel: posts compact embeds to one Discord webhook per user.
 *
 * Discord only accepts its own message shape (`content`/`embeds`), so this is
 * a channel of its own rather than a mode of the generic webhook. The webhook
 * URL is a credential (anyone holding it can post to the channel): it is
 * stored server-side as its parts, the token under the `secret` metadata key
 * that every generic endpoint view strips, and is never returned or logged
 * after it is saved; Settings sees the webhook id and the token's last four
 * characters only.
 *
 * Messages say what happened, never what was said: no prompt, reply, error,
 * question, plan, tool input/output or file content is ever sent. The owner
 * picks the events (including every kind of pending decision: tool
 * approvals, questions, plan reviews and other prompts the chat waits on),
 * whether project and session names are included, and an optional mention.
 * A session name is only ever one the user typed: automatic names come from
 * the first message or the provider's summary of the chat, so sessions
 * without a typed name go out without a Session field.
 *
 * Delivery shares the webhook channel's machinery (outbound-delivery.service):
 * guarded connect, no redirects, a time budget per attempt, an in-flight cap.
 * On top of it, Discord's rate limits are honoured: a 429 waits `retry_after`
 * (or the X-RateLimit-Reset-After / Retry-After header) before its bounded
 * retry, and a bucket reported empty pauses the next delivery to that webhook.
 */

/** Used by notifications.routes to keep the generic endpoint routes away from this channel. */
export const DISCORD_CHANNEL = 'discord';
const DISCORD_ENDPOINT_ID = 'default';
const DISCORD_USERNAME = 'CloudCLI';
const DISCORD_USER_AGENT = 'CloudCLI-Discord (https://cloudcli.ai, 1)';
const MAX_DISCORD_URL_LENGTH = 2048;
// The hosts Discord serves webhooks from. Matched exactly, so lookalikes such
// as discord.com.evil.example or evil-discord.com never qualify.
const DISCORD_WEBHOOK_HOSTS = new Set([
  'discord.com',
  'ptb.discord.com',
  'canary.discord.com',
  'discordapp.com',
  'ptb.discordapp.com',
  'canary.discordapp.com',
]);
// /api/webhooks/{id}/{token}, optionally with an API version (/api/v10/...).
const DISCORD_WEBHOOK_PATH = /^\/api(?:\/v\d{1,2})?\/webhooks\/(\d{17,20})\/([A-Za-z0-9_-]{20,100})\/?$/;
const DISCORD_SNOWFLAKE = /^\d{17,20}$/;
// Names are cut so an embed field never nears Discord's 1024-character limit.
const MAX_NAME_LENGTH = 100;

const EMBED_COLORS = {
  completed: 0x22c55e,
  failed: 0xef4444,
  cancelled: 0x6b7280,
  background: 0x3b82f6,
  decision: 0xf59e0b,
  test: 0x5865f2,
} as const;

type DiscordEventKey = 'completed' | 'failed' | 'cancelled' | 'background' | 'decision';
type DiscordMentionEventKey = 'decision' | 'failed';
type DiscordDecisionKind = 'approval' | 'question' | 'plan' | 'input';

type DiscordEventSelection = Record<DiscordEventKey, boolean>;
type DiscordMentionSelection = Record<DiscordMentionEventKey, boolean>;

const DISCORD_EVENT_KEYS: readonly DiscordEventKey[] = ['completed', 'failed', 'cancelled', 'background', 'decision'];
const DISCORD_MENTION_EVENT_KEYS: readonly DiscordMentionEventKey[] = ['decision', 'failed'];

// A run the owner stopped is usually one they are looking at, so it is off
// until chosen; every pending decision is on, since a waiting run makes no
// progress until someone answers.
const DEFAULT_EVENTS: DiscordEventSelection = {
  completed: true,
  failed: true,
  cancelled: false,
  background: true,
  decision: true,
};
const DEFAULT_MENTION_ON: DiscordMentionSelection = { decision: true, failed: true };

type DiscordUrlErrorCode = 'DISCORD_URL_INVALID';

type DiscordDeliveryError = OutboundDeliveryAttemptError | 'invalidUrl' | 'dropped';

type DiscordDeliveryType =
  | 'run.completed'
  | 'run.failed'
  | 'run.cancelled'
  | 'run.background_completed'
  | 'decision.approval'
  | 'decision.question'
  | 'decision.plan'
  | 'decision.input'
  | 'discord.test';

type DiscordDelivery = {
  eventId: string;
  type: DiscordDeliveryType;
  ok: boolean;
  status: number | null;
  error: DiscordDeliveryError | null;
  attempts: number;
  at: string;
};

type DiscordWebhookTarget = {
  host: string;
  webhookId: string;
  token: string;
  threadId: string | null;
};

type StoredDiscord = {
  target: DiscordWebhookTarget;
  enabled: boolean;
  events: DiscordEventSelection;
  includeNames: boolean;
  mentionUserId: string | null;
  mentionOn: DiscordMentionSelection;
  lastDelivery: DiscordDelivery | null;
};

type DiscordConfigView = {
  configured: boolean;
  enabled: boolean;
  host: string;
  webhookId: string;
  // The token's last four characters behind an ellipsis; never the token.
  tokenHint: string;
  threadId: string | null;
  events: DiscordEventSelection;
  includeNames: boolean;
  mentionUserId: string | null;
  mentionOn: DiscordMentionSelection;
  lastDelivery: DiscordDelivery | null;
};

type DiscordConfigInput = {
  url?: string;
  enabled?: boolean;
  events?: Partial<DiscordEventSelection>;
  includeNames?: boolean;
  mentionUserId?: string | null;
  mentionOn?: Partial<DiscordMentionSelection>;
};

type AttemptResult = {
  status: number | null;
  error: DiscordDeliveryError | null;
  retryable: boolean;
};

// The orchestrator is JavaScript; only the fields read here are typed.
type OrchestratorEvent = {
  provider?: unknown;
  sessionId?: unknown;
  kind?: unknown;
  code?: unknown;
  meta?: Record<string, unknown> | null;
  dedupeKey?: unknown;
  requiresUserAction?: unknown;
  createdAt?: unknown;
};

type DescribedEvent = {
  key: DiscordEventKey;
  type: DiscordDeliveryType;
  decision: DiscordDecisionKind | null;
  toolName: string | null;
};

type DiscordEmbedField = { name: string; value: string; inline?: boolean };

type DiscordMessage = {
  username: string;
  content?: string;
  allowed_mentions: { parse: string[]; users?: string[] };
  embeds: Array<{
    title: string;
    description?: string;
    color: number;
    fields?: DiscordEmbedField[];
    timestamp: string;
  }>;
};

type DiscordNotifierOptions = {
  attemptTimeoutMs: number;
  // Waits before the 2nd, 3rd, ... attempt when Discord gives no retry hint;
  // its length + 1 is the attempt cap.
  retryDelaysMs: readonly number[];
  // A rate-limit wait longer than this is not waited out: the delivery ends
  // as a 429 instead of holding a slot for minutes.
  maxRateLimitWaitMs: number;
  maxInFlight: number;
  resolveHost: typeof dns.lookup;
  // Tests point deliveries at a local fake Discord; production sends to the
  // stored Discord URL unchanged.
  rewriteDeliveryUrl: (url: URL) => URL;
};

const DEFAULT_NOTIFIER_OPTIONS: DiscordNotifierOptions = {
  attemptTimeoutMs: 5000,
  retryDelaysMs: [2000, 10_000],
  maxRateLimitWaitMs: 30_000,
  maxInFlight: 20,
  resolveHost: dns.lookup,
  rewriteDeliveryUrl: (url) => url,
};

// Decisions are announced once per pending prompt; this remembers recent
// ones so a re-raised prompt (same dedupe key) is not posted again.
const DECISION_MEMORY_MS = 60 * 60 * 1000;
const MAX_REMEMBERED_DECISIONS = 1000;

const PLAN_TOOL_NAMES = new Set(['ExitPlanMode', 'exit_plan_mode', 'plan_exit']);
const QUESTION_TOOL_NAMES = new Set(['AskUserQuestion', 'question']);
// Claude's Notification hook types that are not a decision of their own:
// permission and elicitation prompts are announced by their own events, an
// idle prompt follows a finished run, and auth success needs nothing.
const CLAUDE_HOOK_TYPES_NOT_SENT = new Set(['permission_prompt', 'elicitation_dialog', 'idle_prompt', 'auth_success']);
const DECISION_KINDS = new Set<DiscordDecisionKind>(['approval', 'question', 'plan', 'input']);

/** Replaces the token of anything shaped like a Discord webhook path, for log lines. */
function maskDiscordSecrets(text: string): string {
  return text.replace(/(webhooks\/\d+\/)[A-Za-z0-9_-]+/g, '$1***');
}

function maskToken(token: string): string {
  return `…${token.slice(-4)}`;
}

/**
 * Accepts only https://(ptb.|canary.)discord(app).com/api/webhooks/{id}/{token},
 * optionally with `thread_id` (and a harmless `wait`). Anything else, including
 * http://, credentials, ports, other query parameters and lookalike hosts, is
 * refused.
 */
function parseDiscordWebhookUrl(rawUrl: string): DiscordWebhookTarget | null {
  if (!rawUrl || rawUrl.length > MAX_DISCORD_URL_LENGTH) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (!DISCORD_WEBHOOK_HOSTS.has(host)) {
    return null;
  }
  const match = DISCORD_WEBHOOK_PATH.exec(url.pathname);
  if (!match) {
    return null;
  }

  let threadId: string | null = null;
  for (const [key, value] of url.searchParams) {
    if (key === 'thread_id' && DISCORD_SNOWFLAKE.test(value) && threadId === null) {
      threadId = value;
    } else if (key !== 'wait') {
      return null;
    }
  }
  return { host, webhookId: match[1], token: match[2], threadId };
}

function buildDeliveryUrl(target: DiscordWebhookTarget): URL {
  const url = new URL(`https://${target.host}/api/webhooks/${target.webhookId}/${target.token}`);
  // wait=true makes Discord confirm the post (200) or say why not.
  url.searchParams.set('wait', 'true');
  if (target.threadId) {
    url.searchParams.set('thread_id', target.threadId);
  }
  return url;
}

/** The delivery URL of a stored webhook, or null when its parts no longer pass the URL rules. */
function checkStoredTarget(target: DiscordWebhookTarget): URL | null {
  try {
    const url = buildDeliveryUrl(target);
    return parseDiscordWebhookUrl(url.toString()) ? url : null;
  } catch {
    return null;
  }
}

function isSameTarget(left: DiscordWebhookTarget, right: DiscordWebhookTarget): boolean {
  return left.host === right.host
    && left.webhookId === right.webhookId
    && left.token === right.token
    && left.threadId === right.threadId;
}

function readSelection<K extends string>(value: unknown, keys: readonly K[], defaults: Record<K, boolean>): Record<K, boolean> {
  const source = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  return Object.fromEntries(
    keys.map((key) => [key, typeof source[key] === 'boolean' ? source[key] : defaults[key]]),
  ) as Record<K, boolean>;
}

function readStoredDiscord(userId: number): StoredDiscord | null {
  const row = notificationChannelEndpointsDb.getEndpoint(userId, DISCORD_CHANNEL, DISCORD_ENDPOINT_ID);
  if (!row) {
    return null;
  }
  const metadata = notificationChannelEndpointsDb.parseMetadata(row.metadata_json);
  const readText = (value: unknown) => (typeof value === 'string' ? value : '');
  const threadId = readText(metadata.threadId);
  const mentionUserId = readText(metadata.mentionUserId);
  const lastDelivery = metadata.lastDelivery && typeof metadata.lastDelivery === 'object'
    ? metadata.lastDelivery as DiscordDelivery
    : null;

  return {
    target: {
      host: readText(metadata.host),
      webhookId: readText(metadata.webhookId),
      token: readText(metadata.secret),
      threadId: DISCORD_SNOWFLAKE.test(threadId) ? threadId : null,
    },
    enabled: Boolean(row.enabled),
    events: readSelection(metadata.events, DISCORD_EVENT_KEYS, DEFAULT_EVENTS),
    includeNames: metadata.includeNames !== false,
    mentionUserId: DISCORD_SNOWFLAKE.test(mentionUserId) ? mentionUserId : null,
    mentionOn: readSelection(metadata.mentionOn, DISCORD_MENTION_EVENT_KEYS, DEFAULT_MENTION_ON),
    lastDelivery,
  };
}

function writeStoredDiscord(userId: number, discord: StoredDiscord): void {
  notificationChannelEndpointsDb.upsertEndpoint({
    userId,
    channel: DISCORD_CHANNEL,
    endpointId: DISCORD_ENDPOINT_ID,
    label: null,
    metadata: {
      host: discord.target.host,
      webhookId: discord.target.webhookId,
      // Under `secret` so the generic endpoint views strip it as well.
      secret: discord.target.token,
      ...(discord.target.threadId ? { threadId: discord.target.threadId } : {}),
      events: discord.events,
      includeNames: discord.includeNames,
      ...(discord.mentionUserId ? { mentionUserId: discord.mentionUserId } : {}),
      mentionOn: discord.mentionOn,
      ...(discord.lastDelivery ? { lastDelivery: discord.lastDelivery } : {}),
    },
    enabled: discord.enabled,
  });
}

function toConfigView(discord: StoredDiscord | null): DiscordConfigView {
  if (!discord) {
    return {
      configured: false,
      enabled: false,
      host: '',
      webhookId: '',
      tokenHint: '',
      threadId: null,
      events: { ...DEFAULT_EVENTS },
      includeNames: true,
      mentionUserId: null,
      mentionOn: { ...DEFAULT_MENTION_ON },
      lastDelivery: null,
    };
  }
  return {
    configured: true,
    enabled: discord.enabled,
    host: discord.target.host,
    webhookId: discord.target.webhookId,
    tokenHint: maskToken(discord.target.token),
    threadId: discord.target.threadId,
    events: discord.events,
    includeNames: discord.includeNames,
    mentionUserId: discord.mentionUserId,
    mentionOn: discord.mentionOn,
    lastDelivery: discord.lastDelivery,
  };
}

function requireStoredDiscord(userId: number): StoredDiscord {
  const discord = readStoredDiscord(userId);
  if (!discord) {
    throw new AppError('No Discord webhook is configured.', { code: 'DISCORD_NOT_CONFIGURED', statusCode: 404 });
  }
  return discord;
}

function readMetaText(meta: OrchestratorEvent['meta'], key: string): string | null {
  const value = meta?.[key];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * Says which kind of decision a pending prompt is. Runtimes may name it in
 * `meta.decision`; otherwise the tool tells (AskUserQuestion is a question,
 * ExitPlanMode a plan), and any other approval is a tool approval.
 */
function describeDecision(event: OrchestratorEvent): { decision: DiscordDecisionKind; toolName: string | null } | null {
  const named = readMetaText(event.meta, 'decision');
  const toolName = readMetaText(event.meta, 'toolName');

  if (event.code === 'permission.required') {
    if (named && DECISION_KINDS.has(named as DiscordDecisionKind)) {
      return { decision: named as DiscordDecisionKind, toolName: named === 'approval' ? toolName : null };
    }
    if (toolName && PLAN_TOOL_NAMES.has(toolName)) {
      return { decision: 'plan', toolName: null };
    }
    if (toolName && QUESTION_TOOL_NAMES.has(toolName)) {
      return { decision: 'question', toolName: null };
    }
    return { decision: 'approval', toolName };
  }

  if (named && DECISION_KINDS.has(named as DiscordDecisionKind)) {
    return { decision: named as DiscordDecisionKind, toolName: named === 'approval' ? toolName : null };
  }
  const hookType = readMetaText(event.meta, 'notificationType');
  if (hookType && CLAUDE_HOOK_TYPES_NOT_SENT.has(hookType)) {
    return null;
  }
  // Anything else a runtime raises as needing the owner: the chat waits on it.
  return { decision: 'input', toolName: null };
}

/** Maps an orchestrator event to what Discord would post, or null for events this channel never sends. */
function describeEvent(event: OrchestratorEvent): DescribedEvent | null {
  switch (event.code) {
    case 'run.stopped':
      return event.meta?.stopReason === 'aborted'
        ? { key: 'cancelled', type: 'run.cancelled', decision: null, toolName: null }
        : { key: 'completed', type: 'run.completed', decision: null, toolName: null };
    case 'run.background_completed':
      return { key: 'background', type: 'run.background_completed', decision: null, toolName: null };
    case 'run.failed':
      return { key: 'failed', type: 'run.failed', decision: null, toolName: null };
    default:
      break;
  }
  if (event.kind !== 'action_required' && event.requiresUserAction !== true) {
    // e.g. push.enabled, or informational agent notifications.
    return null;
  }
  const described = describeDecision(event);
  return described
    ? { key: 'decision', type: `decision.${described.decision}`, decision: described.decision, toolName: described.toolName }
    : null;
}

/** Keeps names from turning into Discord markdown, links or mentions. */
function escapeDiscordText(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  const cut = collapsed.length > MAX_NAME_LENGTH ? `${collapsed.slice(0, MAX_NAME_LENGTH - 1)}…` : collapsed;
  // Markdown emphasis, code, spoilers, quotes and masked links anywhere; a
  // leading # or - would start a heading or a list.
  return cut.replace(/([\\*_~`|>[\]<])/g, '\\$1').replace(/^([#-])/, '\\$1');
}

function formatDuration(durationMs: number): string {
  const totalSeconds = Math.max(1, Math.round(durationMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

const EVENT_TEXT: Record<DiscordDeliveryType, { title: string; description: string; color: number }> = {
  'run.completed': { title: 'Run finished', description: 'The agent finished its turn.', color: EMBED_COLORS.completed },
  'run.failed': { title: 'Run failed', description: 'The run ended with an error. Open CloudCLI for details.', color: EMBED_COLORS.failed },
  'run.cancelled': { title: 'Run stopped', description: 'The run was stopped before it finished.', color: EMBED_COLORS.cancelled },
  'run.background_completed': {
    title: 'Background work finished',
    description: 'Work that kept running after the turn has finished.',
    color: EMBED_COLORS.background,
  },
  'decision.approval': { title: 'Approval needed', description: 'A tool is waiting for your approval.', color: EMBED_COLORS.decision },
  'decision.question': { title: 'Question waiting', description: 'The agent asked you a question.', color: EMBED_COLORS.decision },
  'decision.plan': { title: 'Plan ready for review', description: 'The agent has a plan for you to approve.', color: EMBED_COLORS.decision },
  'decision.input': { title: 'Input needed', description: 'The agent is waiting for you.', color: EMBED_COLORS.decision },
  'discord.test': {
    title: 'CloudCLI test message',
    description: 'Discord notifications are set up. Run events will appear here.',
    color: EMBED_COLORS.test,
  },
};

/**
 * Builds the message. Only fixed text, the agent's name, the tool's name and
 * (when allowed) project and session names go in; nothing the agent or the
 * owner wrote does.
 */
function buildDiscordMessage(input: {
  described: Pick<DescribedEvent, 'type' | 'key' | 'toolName'>;
  createdAt: string;
  agentName: string | null;
  projectName: string | null;
  sessionName: string | null;
  durationMs: number | null;
  mentionUserId: string | null;
}): DiscordMessage {
  const text = EVENT_TEXT[input.described.type];
  const fields: DiscordEmbedField[] = [];
  if (input.agentName) {
    fields.push({ name: 'Agent', value: escapeDiscordText(input.agentName), inline: true });
  }
  if (input.projectName) {
    fields.push({ name: 'Project', value: escapeDiscordText(input.projectName), inline: true });
  }
  if (input.described.toolName) {
    fields.push({ name: 'Tool', value: escapeDiscordText(input.described.toolName), inline: true });
  }
  if (input.durationMs !== null) {
    fields.push({ name: 'Duration', value: formatDuration(input.durationMs), inline: true });
  }
  if (input.sessionName) {
    fields.push({ name: 'Session', value: escapeDiscordText(input.sessionName), inline: false });
  }

  const description = input.described.type === 'decision.approval' && input.described.toolName
    ? `Approval for **${escapeDiscordText(input.described.toolName)}** is waiting.`
    : text.description;

  return {
    username: DISCORD_USERNAME,
    ...(input.mentionUserId ? { content: `<@${input.mentionUserId}>` } : {}),
    // Never `@everyone`, roles or anyone a name happens to mention; at most
    // the one owner who opted in.
    allowed_mentions: input.mentionUserId ? { parse: [], users: [input.mentionUserId] } : { parse: [] },
    embeds: [{
      title: text.title,
      description,
      color: text.color,
      ...(fields.length ? { fields } : {}),
      timestamp: input.createdAt,
    }],
  };
}

function readHeader(headers: OutboundDeliveryAttempt['headers'], name: string): string | null {
  const value = headers?.[name];
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === 'string' && first.trim() ? first.trim() : null;
}

function readSeconds(value: unknown): number | null {
  const seconds = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : null;
}

/** How long a 429 asks to wait: the body's `retry_after`, else the headers. */
function readRetryAfterMs(attempt: OutboundDeliveryAttempt): number | null {
  if (attempt.body) {
    try {
      const parsed = JSON.parse(attempt.body) as { retry_after?: unknown };
      const fromBody = readSeconds(parsed?.retry_after);
      if (fromBody !== null) {
        return fromBody;
      }
    } catch {
      // Not JSON: fall back to the headers.
    }
  }
  return readSeconds(readHeader(attempt.headers, 'x-ratelimit-reset-after'))
    ?? readSeconds(readHeader(attempt.headers, 'retry-after'));
}

async function resolveProjectName(sessionId: string | null): Promise<string | null> {
  if (!sessionId) {
    return null;
  }
  const row = sessionsDb.getSessionById(sessionId) ?? sessionsDb.getSessionByProviderSessionId(sessionId);
  const projectPath = row?.project_path;
  if (!projectPath) {
    return null;
  }
  // The same name the sidebar shows for the project.
  const customName = projectsDb.getProjectPath(projectPath)?.custom_project_name?.trim();
  if (customName) {
    return customName;
  }
  // Loaded on first use: the projects module imports the providers, whose
  // runtimes import this module, so a static import would close that cycle
  // while the runtimes are still initializing.
  const { generateDisplayName } = await import('@/modules/projects/index.js');
  return generateDisplayName(path.basename(projectPath) || projectPath, projectPath);
}

/**
 * Builds the Discord channel. Production uses the defaults through
 * `discordNotificationsService`; exported so tests can shorten timeouts and
 * backoff and point deliveries at a local fake Discord.
 */
export function createDiscordNotificationsService(overrides: Partial<DiscordNotifierOptions> = {}) {
  const options: DiscordNotifierOptions = { ...DEFAULT_NOTIFIER_OPTIONS, ...overrides };
  const postOnce = createOutboundPoster(options.resolveHost);
  const inFlight = createInFlightTracker(options.maxInFlight);
  // Per webhook id: until when Discord said its bucket is empty.
  const rateLimitedUntil = new Map<string, number>();
  // `${userId}:${dedupeKey}` of decisions already posted, with when.
  const postedDecisions = new Map<string, number>();

  function rememberRateLimit(webhookId: string, attempt: OutboundDeliveryAttempt, retryAfterMs: number | null): void {
    if (attempt.status === 429 && retryAfterMs !== null) {
      rateLimitedUntil.set(webhookId, Date.now() + retryAfterMs);
      return;
    }
    if (readHeader(attempt.headers, 'x-ratelimit-remaining') === '0') {
      const resetAfterMs = readSeconds(readHeader(attempt.headers, 'x-ratelimit-reset-after'));
      if (resetAfterMs !== null) {
        rateLimitedUntil.set(webhookId, Date.now() + resetAfterMs);
      }
    }
  }

  /** True the first time a decision is seen inside the memory window. */
  function isFirstPostOfDecision(userId: number, event: OrchestratorEvent): boolean {
    if (typeof event.dedupeKey !== 'string' || !event.dedupeKey) {
      return true;
    }
    const now = Date.now();
    for (const [key, seenAt] of postedDecisions) {
      if (now - seenAt > DECISION_MEMORY_MS || postedDecisions.size > MAX_REMEMBERED_DECISIONS) {
        postedDecisions.delete(key);
      }
    }
    const key = `${userId}:${event.dedupeKey}`;
    if (postedDecisions.has(key)) {
      return false;
    }
    postedDecisions.set(key, now);
    return true;
  }

  async function deliver(
    userId: number,
    firstTarget: DiscordWebhookTarget,
    message: DiscordMessage,
    delivery: Pick<DiscordDelivery, 'eventId' | 'type'>,
    maxAttempts: number,
  ): Promise<DiscordDelivery> {
    const body = JSON.stringify(message);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(body)),
      'user-agent': DISCORD_USER_AGENT,
      connection: 'close',
    };
    let attempts = 0;
    let result: AttemptResult = { status: null, error: 'invalidUrl', retryable: false };
    let nextWaitMs = 0;

    while (attempts < maxAttempts) {
      if (attempts > 0) {
        await waitForDelay(nextWaitMs);
        // Retry only to the same, still enabled webhook; a destination that
        // was removed, disabled, replaced or cannot be read gets no retry.
        let current: StoredDiscord | null = null;
        try {
          current = readStoredDiscord(userId);
        } catch (error) {
          console.warn('[notifications] could not read the Discord webhook before a retry:', maskDiscordSecrets(String((error as Error)?.message)));
        }
        if (!current || !current.enabled || !isSameTarget(current.target, firstTarget)) {
          break;
        }
      }

      // A bucket Discord reported empty is waited out (within the cap) first.
      const pausedForMs = (rateLimitedUntil.get(firstTarget.webhookId) ?? 0) - Date.now();
      if (pausedForMs > 0) {
        await waitForDelay(Math.min(pausedForMs, options.maxRateLimitWaitMs));
      }
      attempts += 1;

      // A stored row may predate the current rules or have been edited.
      const checkedUrl = checkStoredTarget(firstTarget);
      if (!checkedUrl) {
        result = { status: null, error: 'invalidUrl', retryable: false };
        break;
      }
      const url = options.rewriteDeliveryUrl(checkedUrl);
      if (isBlockedDestinationHost(url)) {
        result = { status: null, error: 'blockedAddress', retryable: false };
        break;
      }

      const attempt = await postOnce(url, body, {
        headers,
        timeoutMs: options.attemptTimeoutMs,
        readBodyFor: (status) => status === 429,
      });
      const retryAfterMs = attempt.status === 429 ? readRetryAfterMs(attempt) : null;
      rememberRateLimit(firstTarget.webhookId, attempt, retryAfterMs);
      result = attempt;
      if (!attempt.error || !attempt.retryable) {
        break;
      }
      if (retryAfterMs !== null) {
        if (retryAfterMs > options.maxRateLimitWaitMs) {
          // Longer than a notification is worth holding: give up now.
          break;
        }
        nextWaitMs = retryAfterMs;
      } else {
        nextWaitMs = options.retryDelaysMs[attempts - 1] ?? 0;
      }
    }

    return {
      ...delivery,
      ok: !result.error,
      status: result.status,
      error: result.error,
      attempts,
      at: new Date().toISOString(),
    };
  }

  /** Stores the outcome for Settings, unless the webhook changed or was removed meanwhile. */
  function recordDelivery(userId: number, target: DiscordWebhookTarget, delivery: DiscordDelivery): void {
    if (!delivery.ok) {
      // The webhook id and host only: never the token, a body or a message.
      console.warn('[notifications] Discord delivery failed', {
        eventId: delivery.eventId,
        type: delivery.type,
        attempts: delivery.attempts,
        status: delivery.status,
        error: delivery.error,
        host: target.host,
        webhookId: target.webhookId,
      });
    }
    try {
      const current = readStoredDiscord(userId);
      if (current && isSameTarget(current.target, target)) {
        writeStoredDiscord(userId, { ...current, lastDelivery: delivery });
      }
    } catch (error) {
      console.warn('[notifications] could not record Discord delivery status:', maskDiscordSecrets(String((error as Error)?.message)));
    }
  }

  function startDelivery(
    userId: number,
    target: DiscordWebhookTarget,
    buildMessage: () => Promise<DiscordMessage>,
    delivery: Pick<DiscordDelivery, 'eventId' | 'type'>,
    maxAttempts: number,
  ): Promise<DiscordDelivery> {
    const failed = (error: DiscordDeliveryError, attempts: number): DiscordDelivery => ({
      ...delivery,
      ok: false,
      status: null,
      error,
      attempts,
      at: new Date().toISOString(),
    });
    if (inFlight.isFull()) {
      const dropped = failed('dropped', 0);
      recordDelivery(userId, target, dropped);
      return Promise.resolve(dropped);
    }
    return inFlight.track(
      buildMessage()
        .then((message) => deliver(userId, target, message, delivery, maxAttempts))
        .catch((error: unknown) => {
          console.warn('[notifications] Discord channel error:', maskDiscordSecrets(String((error as Error)?.message)));
          return failed('network', 1);
        })
        .then((result) => {
          recordDelivery(userId, target, result);
          return result;
        }),
    );
  }

  return {
    getConfig(userId: number): DiscordConfigView {
      return toConfigView(readStoredDiscord(userId));
    },

    /**
     * Validates and stores the settings. `url` replaces the webhook when given;
     * without it the stored webhook is kept (so options can change without the
     * secret URL being pasted again). A replaced webhook loses its delivery status.
     */
    saveConfig(userId: number, input: DiscordConfigInput): DiscordConfigView {
      const existing = readStoredDiscord(userId);
      const rawUrl = typeof input.url === 'string' ? input.url.trim() : '';
      let target = existing?.target ?? null;
      if (rawUrl) {
        target = parseDiscordWebhookUrl(rawUrl);
        if (!target) {
          throw new AppError(
            'Paste a Discord webhook URL (https://discord.com/api/webhooks/…).',
            { code: 'DISCORD_URL_INVALID' satisfies DiscordUrlErrorCode, statusCode: 400 },
          );
        }
      }
      if (!target) {
        throw new AppError('A Discord webhook URL is required.', { code: 'DISCORD_URL_REQUIRED', statusCode: 400 });
      }

      let mentionUserId = existing?.mentionUserId ?? null;
      if (input.mentionUserId !== undefined) {
        const candidate = (input.mentionUserId ?? '').trim();
        if (candidate && !DISCORD_SNOWFLAKE.test(candidate)) {
          throw new AppError('A Discord user ID is a number of 17 to 20 digits.', { code: 'DISCORD_MENTION_INVALID', statusCode: 400 });
        }
        mentionUserId = candidate || null;
      }

      const discord: StoredDiscord = {
        target,
        enabled: input.enabled ?? existing?.enabled ?? true,
        events: readSelection({ ...existing?.events, ...input.events }, DISCORD_EVENT_KEYS, DEFAULT_EVENTS),
        includeNames: input.includeNames ?? existing?.includeNames ?? true,
        mentionUserId,
        mentionOn: readSelection({ ...existing?.mentionOn, ...input.mentionOn }, DISCORD_MENTION_EVENT_KEYS, DEFAULT_MENTION_ON),
        lastDelivery: existing && isSameTarget(existing.target, target) ? existing.lastDelivery : null,
      };
      writeStoredDiscord(userId, discord);
      return toConfigView(discord);
    },

    /** Removes the webhook, its settings and its delivery status. */
    removeConfig(userId: number): boolean {
      return notificationChannelEndpointsDb.removeEndpoint(userId, DISCORD_CHANNEL, DISCORD_ENDPOINT_ID);
    },

    /** Posts one test message (one attempt) and waits for it, enabled or not. */
    async sendTestMessage(userId: number): Promise<{ delivery: DiscordDelivery; discord: DiscordConfigView }> {
      const discord = requireStoredDiscord(userId);
      const createdAt = new Date().toISOString();
      const delivery = await startDelivery(
        userId,
        discord.target,
        async () => buildDiscordMessage({
          described: { type: 'discord.test', key: 'completed', toolName: null },
          createdAt,
          agentName: null,
          projectName: null,
          sessionName: null,
          durationMs: null,
          mentionUserId: null,
        }),
        { eventId: `evt_${randomUUID()}`, type: 'discord.test' },
        1,
      );
      return { delivery, discord: toConfigView(readStoredDiscord(userId)) };
    },

    /**
     * Orchestrator entry point. Returns without I/O for events the owner did
     * not choose and when no enabled webhook exists; otherwise starts the
     * delivery in the background. Never throws and the returned promise never
     * rejects. `agentName` and `sessionName` come resolved from the orchestrator,
     * which passes a session name only when the user typed it.
     */
    sendForEvent({ userId, event, agentName = null, sessionName = null }: {
      userId: number;
      event: OrchestratorEvent;
      agentName?: string | null;
      sessionName?: string | null;
    }): Promise<DiscordDelivery | null> {
      try {
        const described = event ? describeEvent(event) : null;
        if (!described) {
          return Promise.resolve(null);
        }
        const discord = readStoredDiscord(userId);
        if (!discord || !discord.enabled || !discord.target.token || !discord.events[described.key]) {
          return Promise.resolve(null);
        }
        if (described.key === 'decision' && !isFirstPostOfDecision(userId, event)) {
          return Promise.resolve(null);
        }

        const sessionId = typeof event.sessionId === 'string' ? event.sessionId : null;
        const durationMs = typeof event.meta?.durationMs === 'number' && Number.isFinite(event.meta.durationMs) && event.meta.durationMs >= 0
          ? event.meta.durationMs
          : null;
        const mention = discord.mentionUserId
          && (described.key === 'decision' || described.key === 'failed')
          && discord.mentionOn[described.key]
          ? discord.mentionUserId
          : null;
        const createdAt = typeof event.createdAt === 'string' ? event.createdAt : new Date().toISOString();

        return startDelivery(
          userId,
          discord.target,
          async () => buildDiscordMessage({
            described,
            createdAt,
            agentName,
            projectName: discord.includeNames ? await resolveProjectName(sessionId) : null,
            sessionName: discord.includeNames ? sessionName : null,
            durationMs,
            mentionUserId: mention,
          }),
          { eventId: `evt_${randomUUID()}`, type: described.type },
          options.retryDelaysMs.length + 1,
        );
      } catch (error) {
        console.warn('[notifications] Discord channel error:', maskDiscordSecrets(String((error as Error)?.message)));
        return Promise.resolve(null);
      }
    },

    /** Resolves once every delivery started so far has finished. Used by tests. */
    waitForIdle(): Promise<void> {
      return inFlight.waitForIdle();
    },
  };
}

/**
 * Used by the notification orchestrator (the `discord` channel) and by
 * notifications.routes (Settings: configure, remove, test message).
 */
export const discordNotificationsService = createDiscordNotificationsService();
