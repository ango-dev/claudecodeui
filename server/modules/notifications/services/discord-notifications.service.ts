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
 * Messages say what happened. The one thing said in the chat they may carry
 * is a preview of a finished run's final reply (or of the error a failed run
 * showed), like a phone notification from the Claude app, and only while the
 * owner leaves "Include a preview of the reply" on (the default). The preview
 * is flattened to plain text, cut at a sentence or word boundary, and has its
 * mentions and markdown neutralised. No prompt, question, plan, tool
 * input/output or file content is ever sent. The owner picks the events
 * (including every kind of pending decision: tool approvals, questions, plan
 * reviews and other prompts the chat waits on), whether project and session
 * names are included, whether replies are previewed, and an optional mention.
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
// How much of a reply or an error a message previews, before escaping. A few
// sentences, like a phone notification: long enough to tell what the agent
// said, short enough that the channel stays a list of events.
const REPLY_PREVIEW_LENGTH = 450;
const ERROR_PREVIEW_LENGTH = 200;
// A preview of a list or a table keeps at most this many lines.
const MAX_PREVIEW_LINES = 8;
// Discord's own limits: an embed description, and all of an embed's text.
const MAX_EMBED_DESCRIPTION_LENGTH = 4096;
const MAX_EMBED_TOTAL_LENGTH = 6000;

const EMBED_COLORS = {
  completed: 0x22c55e,
  failed: 0xef4444,
  cancelled: 0x6b7280,
  background: 0x3b82f6,
  decision: 0xf59e0b,
  restart: 0xf97316,
  memory: 0xf97316,
  test: 0x5865f2,
} as const;

type DiscordEventKey = 'completed' | 'failed' | 'cancelled' | 'background' | 'decision' | 'restart' | 'memory';
type DiscordMentionEventKey = 'decision' | 'failed';
type DiscordDecisionKind = 'approval' | 'question' | 'plan' | 'input';

type DiscordEventSelection = Record<DiscordEventKey, boolean>;
type DiscordMentionSelection = Record<DiscordMentionEventKey, boolean>;

const DISCORD_EVENT_KEYS: readonly DiscordEventKey[] = ['completed', 'failed', 'cancelled', 'background', 'decision', 'restart', 'memory'];
const DISCORD_MENTION_EVENT_KEYS: readonly DiscordMentionEventKey[] = ['decision', 'failed'];

// A run the owner stopped is usually one they are looking at, so it is off
// until chosen; every pending decision is on, since a waiting run makes no
// progress until someone answers. A restart that cut sessions off is on: it
// happens while the owner is away, which is when they need to hear of it.
// The memory watchdog's reports are on: the server running out of memory
// takes every session down with it.
const DEFAULT_EVENTS: DiscordEventSelection = {
  completed: true,
  failed: true,
  cancelled: false,
  background: true,
  decision: true,
  restart: true,
  memory: true,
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
  | 'server.restarted'
  | 'memory.warning'
  | 'memory.critical'
  | 'memory.stopped'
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
  includeReplyPreview: boolean;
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
  includeReplyPreview: boolean;
  mentionUserId: string | null;
  mentionOn: DiscordMentionSelection;
  lastDelivery: DiscordDelivery | null;
};

type DiscordConfigInput = {
  url?: string;
  enabled?: boolean;
  events?: Partial<DiscordEventSelection>;
  includeNames?: boolean;
  includeReplyPreview?: boolean;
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
    // On unless the owner turned it off, so a webhook saved before the option
    // existed previews replies too.
    includeReplyPreview: metadata.includeReplyPreview !== false,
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
      includeReplyPreview: discord.includeReplyPreview,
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
      includeReplyPreview: true,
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
    includeReplyPreview: discord.includeReplyPreview,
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

function readMetaNumber(meta: OrchestratorEvent['meta'], key: string): number | null {
  const value = meta?.[key];
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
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
    case 'server.restarted':
      return { key: 'restart', type: 'server.restarted', decision: null, toolName: null };
    case 'memory.warning':
    case 'memory.critical':
    case 'memory.stopped':
      return { key: 'memory', type: event.code, decision: null, toolName: null };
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

// ----- Reply and error previews -----

/** One block of a reply once its markdown is read: a paragraph, a heading, a list item or table row, or a code block. */
type PreviewBlock = { kind: 'paragraph' | 'heading' | 'line' | 'code'; text: string };

// A closing section a reply announces with a heading ("## Summary") or opens
// its last paragraph with ("In short, ..."): what the reply comes down to.
const SUMMARY_HEADING = /^(?:summary|in summary|tl;?\s?dr|conclusion|recap|result|results|outcome|bottom line|wrap[- ]?up|what (?:i|was) (?:changed|did|done|fixed)|changes(?: made)?)\b/i;
const SUMMARY_LEAD = /^(?:in summary|to summari[sz]e|summary|tl;?\s?dr|in short|in conclusion|overall|bottom line|to recap|all done|net result)\b/i;
const FENCE_OPEN = /^\s{0,3}(`{3,}|~{3,})\s*([\w#+.-]*)/;
const HEADING = /^\s{0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/;
const THEMATIC_BREAK = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const LIST_ITEM = /^\s*(?:([-*+])|(\d{1,3})[.)])\s+(?:\[([ xX])\]\s+)?(.*)$/;
// Bare web addresses: kept whole and unescaped so Discord still links them.
const WEB_URL = /https?:\/\/[^\s<>]+[^\s<>.,;:!?'")\]}*_~]/g;
const HTML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", nbsp: ' ' };

/** Drops control characters and lone surrogate halves (a cut can leave one), so the JSON Discord gets is clean. */
function toCleanText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    // Control characters (tab and newline aside) and the private-use marks
    // flattenInlineMarkdown uses as placeholders.
    .replace(/[^\P{Cc}\t\n]|[\uE000\uE001]/gu, '')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
}

/**
 * Turns one line or paragraph of markdown into the text it reads as: links
 * become their text (and the address, when it is a web one), emphasis,
 * inline code and HTML tags lose their marks, entities are decoded and
 * whitespace collapses. Web addresses are left whole.
 */
function flattenInlineMarkdown(text: string): string {
  // Inline code first: its content is shown as is, never read as markdown.
  const codeSpans: string[] = [];
  let flattened = text.replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (_match, _ticks: string, code: string) => {
    codeSpans.push(code.trim());
    return `\uE000${codeSpans.length - 1}\uE000`;
  });
  flattened = flattened
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_match, alt: string) => (alt.trim() ? `[image: ${alt.trim()}]` : '[image]'))
    .replace(/\[([^\]]+)\]\(\s*<?([^)\s>]*)>?(?:\s+"[^"]*")?\s*\)/g, (_match, label: string, address: string) => {
      // A file path or an anchor says nothing outside CloudCLI: its text does.
      if (!/^https?:\/\//i.test(address) || label.trim() === address) {
        return label;
      }
      return `${label} (${address})`;
    })
    .replace(/<(https?:\/\/[^>\s]+)>/gi, '$1')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/?(?:p|div|span|details|summary|sub|sup|b|i|u|em|strong|code|pre|kbd|mark|small|s|del|ins|ul|ol|li|h[1-6])\b[^>]*>/gi, '')
    .replace(/&(amp|lt|gt|quot|apos|#39|nbsp);/g, (_match, name: string) => HTML_ENTITIES[name] ?? _match);

  // Emphasis marks, outside web addresses (a_b_c in a URL is not italics).
  const urls: string[] = [];
  flattened = flattened.replace(WEB_URL, (url) => {
    urls.push(url);
    return `\uE001${urls.length - 1}\uE001`;
  });
  flattened = flattened
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '$2')
    .replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g, '$1$2')
    .replace(/(^|[^\w])_(?=\S)([^_\n]*?\S)_(?!\w)/g, '$1$2')
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '$1')
    .replace(/\|\|(?=\S)([\s\S]*?\S)\|\|/g, '$1');
  return flattened
    .replace(/\uE001(\d+)\uE001/g, (_match, index: string) => urls[Number(index)] ?? '')
    .replace(/\uE000(\d+)\uE000/g, (_match, index: string) => codeSpans[Number(index)] ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Reads a reply's markdown as blocks. A fenced code block becomes one short
 * marker (`[code]`, or `[ts code]` when it names its language), since code
 * cut to a few hundred characters reads as noise; a list item or table row
 * is a line of its own; quotes, rules and blank lines only separate text.
 */
function readPreviewBlocks(markdown: string): PreviewBlock[] {
  const blocks: PreviewBlock[] = [];
  let paragraph: string[] = [];
  let fence: { marker: string; language: string } | null = null;

  const endParagraph = () => {
    const text = flattenInlineMarkdown(paragraph.join(' '));
    if (text) {
      blocks.push({ kind: 'paragraph', text });
    }
    paragraph = [];
  };
  const pushLine = (kind: PreviewBlock['kind'], raw: string) => {
    const text = flattenInlineMarkdown(raw);
    if (text) {
      blocks.push({ kind, text });
    }
  };

  for (const line of toCleanText(markdown).split('\n')) {
    if (fence) {
      const closing = line.trim();
      if (closing.startsWith(fence.marker[0]) && /^(`{3,}|~{3,})$/.test(closing) && closing.length >= fence.marker.length) {
        blocks.push({ kind: 'code', text: fence.language ? `[${fence.language} code]` : '[code]' });
        fence = null;
      }
      continue;
    }
    const opening = FENCE_OPEN.exec(line);
    if (opening) {
      endParagraph();
      fence = { marker: opening[1], language: opening[2].toLowerCase().slice(0, 20) };
      continue;
    }
    if (!line.trim() || THEMATIC_BREAK.test(line)) {
      endParagraph();
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      endParagraph();
      pushLine('heading', heading[1]);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      endParagraph();
      if (!TABLE_SEPARATOR.test(line)) {
        const cells = line.trim().slice(1, -1).split('|').map((cell) => cell.trim()).filter(Boolean);
        pushLine('line', cells.join(' · '));
      }
      continue;
    }
    const listItem = LIST_ITEM.exec(line);
    if (listItem) {
      endParagraph();
      const [, bullet, number, task, content] = listItem;
      const marker = task ? (task === ' ' ? '☐' : '☑') : bullet ? '•' : `${number}.`;
      pushLine('line', `${marker} ${content}`);
      continue;
    }
    const lastBlock = blocks.at(-1);
    if (!paragraph.length && lastBlock?.kind === 'line' && /^\s{2,}\S/.test(line)) {
      // The wrapped continuation of a list item.
      lastBlock.text = flattenInlineMarkdown(`${lastBlock.text} ${line}`);
      continue;
    }
    paragraph.push(line.replace(/^\s{0,3}>\s?/, ''));
  }
  endParagraph();
  if (fence) {
    // A reply cut off inside a code block still shows that code was there.
    blocks.push({ kind: 'code', text: fence.language ? `[${fence.language} code]` : '[code]' });
  }
  return blocks;
}

/**
 * Picks what a reply comes down to. A reply usually leads with its answer
 * ("Fixed: the login form now..."), so its opening is the default, as a phone
 * notification shows it. A reply that closes on a summary instead (a
 * "Summary" or "TL;DR" heading, or a last paragraph opening with "In short",
 * "Overall", ...) is previewed from there: in a long reply that walks through
 * steps first, the summary is what tells the owner how it ended. Code markers
 * opening a reply are skipped when text follows.
 */
function selectPreviewBlocks(blocks: PreviewBlock[]): PreviewBlock[] {
  let summaryHeading = -1;
  for (let index = blocks.length - 2; index >= 0; index -= 1) {
    if (blocks[index].kind === 'heading' && SUMMARY_HEADING.test(blocks[index].text)) {
      summaryHeading = index;
      break;
    }
  }
  if (summaryHeading !== -1) {
    const section = blocks.slice(summaryHeading + 1);
    const nextHeading = section.findIndex((block) => block.kind === 'heading');
    return nextHeading === -1 ? section : section.slice(0, nextHeading);
  }
  const last = blocks.at(-1);
  if (blocks.length > 1 && last?.kind === 'paragraph' && SUMMARY_LEAD.test(last.text)) {
    return [last];
  }
  const firstText = blocks.findIndex((block) => block.kind !== 'code');
  return firstText > 0 ? blocks.slice(firstText) : blocks;
}

/**
 * Cuts text to `maxLength` characters (ellipsis included) at the last
 * sentence end, line end or, failing those, word end in its second half; a
 * single unbroken run is cut where it must be. Text that fits is unchanged.
 */
function truncateAtBoundary(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }
  const window = text.slice(0, maxLength - 2);
  const earliest = Math.floor(maxLength / 2);
  let sentenceEnd = -1;
  for (const match of window.matchAll(/[.!?。！？](?=\s)|\n/g)) {
    const end = match[0] === '\n' ? match.index : match.index + 1;
    if (end >= earliest) {
      sentenceEnd = end;
    }
  }
  if (sentenceEnd !== -1) {
    return toCleanText(`${window.slice(0, sentenceEnd).trimEnd()} …`);
  }
  const wordEnd = window.search(/\s\S*$/);
  const cut = wordEnd >= earliest ? window.slice(0, wordEnd) : text.slice(0, maxLength - 1);
  // Punctuation left dangling at the cut reads as part of the next word.
  return toCleanText(`${cut.trimEnd().replace(/[\s,;:(\-–—]+$/, '')}…`);
}

/** The plain-text preview of a reply: its opening (or closing summary), at most a few lines and REPLY_PREVIEW_LENGTH characters. */
function buildReplyPreview(reply: string): string | null {
  const selected = selectPreviewBlocks(readPreviewBlocks(reply)).slice(0, MAX_PREVIEW_LINES);
  const text = selected.map((block) => block.text).join('\n').trim();
  return text ? truncateAtBoundary(text, REPLY_PREVIEW_LENGTH) : null;
}

/** The preview of an error as the chat showed it: its first line of text, at most ERROR_PREVIEW_LENGTH characters. */
function buildErrorPreview(error: string): string | null {
  const firstLine = toCleanText(error).split('\n').map((line) => flattenInlineMarkdown(line)).find(Boolean);
  return firstLine ? truncateAtBoundary(firstLine, ERROR_PREVIEW_LENGTH) : null;
}

/**
 * Makes preview text show in Discord exactly as written: markdown marks,
 * quotes, a masked link's `](` and mention brackets (`<@id>`, `<#id>`,
 * `<@&id>`) are escaped (a bare `[code]` marker needs none), `@everyone` and `@here` are broken with a zero-width
 * space (allowed_mentions already stops every ping; this keeps them from even
 * looking like one), and a line that would start a heading, list or subtext
 * is escaped. Web addresses stay whole so Discord still links them; links in
 * an embed are never unfurled into previews of their own.
 */
function escapeDiscordPreview(text: string): string {
  const escapeLine = (line: string) => {
    let escaped = '';
    let last = 0;
    for (const match of line.matchAll(WEB_URL)) {
      escaped += escapePlain(line.slice(last, match.index)) + match[0];
      last = match.index + match[0].length;
    }
    escaped += escapePlain(line.slice(last));
    return escaped.replace(/^(\s*)([#-]|\d+\.)/, '$1\\$2');
  };
  const escapePlain = (part: string) => part
    .replace(/([\\*_~`|><])/g, '\\$1')
    .replace(/\](?=\()/g, '\\]')
    .replace(/@(everyone|here)\b/gi, '@\u200b$1');
  return text.split('\n').map(escapeLine).join('\n');
}

/**
 * Keeps an embed inside Discord's limits (4096 characters of description,
 * 6000 of text in all) by shortening its description, never mid-escape.
 * Previews are far shorter; this is the backstop that keeps a post from
 * being refused with a 400 whatever a preview turns into.
 */
function fitEmbedLimits(embed: DiscordMessage['embeds'][number]): DiscordMessage['embeds'][number] {
  if (!embed.description) {
    return embed;
  }
  const otherText = embed.title.length
    + (embed.fields ?? []).reduce((total, field) => total + field.name.length + field.value.length, 0);
  const room = Math.min(MAX_EMBED_DESCRIPTION_LENGTH, MAX_EMBED_TOTAL_LENGTH - otherText);
  if (embed.description.length <= room) {
    return embed;
  }
  let cut = embed.description.slice(0, Math.max(0, room - 1));
  // An odd run of backslashes at the end would escape the ellipsis.
  if ((/\\+$/.exec(cut)?.[0].length ?? 0) % 2 === 1) {
    cut = cut.slice(0, -1);
  }
  return { ...embed, description: `${toCleanText(cut)}…` };
}

// ---------------------------

/** A byte count for a memory field: `512 MB`, `11.2 GB`. */
function formatMemorySize(bytes: number): string {
  const gib = bytes / (1024 ** 3);
  return gib >= 1 ? `${gib.toFixed(1)} GB` : `${Math.max(0, Math.round(bytes / (1024 ** 2)))} MB`;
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

/**
 * A restart's tally for its Discord message: counts only. The sessions' names
 * stay on the owner's own devices, since most are derived from what was said.
 */
function describeRestartCounts(meta: OrchestratorEvent['meta']): string {
  const resumed = typeof meta?.resumedCount === 'number' ? meta.resumedCount : 0;
  const notResumed = typeof meta?.notResumedCount === 'number' ? meta.notResumedCount : 0;
  const sessions = (count: number) => `${count} interrupted session${count === 1 ? '' : 's'}`;
  let text = `CloudCLI restarted while sessions were working. Resumed ${sessions(resumed)}.`;
  if (notResumed > 0) {
    text += ` ${notResumed} ${notResumed === 1 ? 'was' : 'were'} not resumed; open CloudCLI to see which and why.`;
  }
  return text;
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
  'server.restarted': {
    title: 'CloudCLI restarted',
    description: 'CloudCLI restarted while sessions were working.',
    color: EMBED_COLORS.restart,
  },
  'memory.warning': {
    title: 'Memory running low',
    description: 'The server is running low on memory. CloudCLI told the session using the most.',
    color: EMBED_COLORS.memory,
  },
  'memory.critical': {
    title: 'Memory critically low',
    description: 'The server is almost out of memory and nothing was stopped. Open CloudCLI for details.',
    color: EMBED_COLORS.memory,
  },
  'memory.stopped': {
    title: 'Process stopped to free memory',
    description: 'The server was almost out of memory, so CloudCLI stopped the largest process of the session using the most and told the session.',
    color: EMBED_COLORS.failed,
  },
  'discord.test': {
    title: 'CloudCLI test message',
    description: 'Discord notifications are set up. Run events will appear here.',
    color: EMBED_COLORS.test,
  },
};

/**
 * Builds the message. Fixed text, the agent's name, the tool's name and (when
 * allowed) project and session names go in, and, when allowed, the plain-text
 * `preview` of the run's reply or error as the description; nothing else the
 * agent or the owner wrote does.
 */
function buildDiscordMessage(input: {
  described: Pick<DescribedEvent, 'type' | 'key' | 'toolName'>;
  createdAt: string;
  agentName: string | null;
  projectName: string | null;
  sessionName: string | null;
  durationMs: number | null;
  mentionUserId: string | null;
  preview?: string | null;
  /** Fixed text with counts only (a restart's tally), shown in place of the event's description. */
  summary?: string | null;
  memory?: { availablePercent: number | null; processBytes: number | null } | null;
}): DiscordMessage {
  const text = EVENT_TEXT[input.described.type];
  const fields: DiscordEmbedField[] = [];
  // Figures only: the command line is the agent's tool input, which never leaves CloudCLI.
  if (input.memory?.availablePercent !== null && input.memory?.availablePercent !== undefined) {
    fields.push({ name: 'Memory left', value: `${Math.max(0, Math.floor(input.memory.availablePercent))}%`, inline: true });
  }
  if (input.memory?.processBytes !== null && input.memory?.processBytes !== undefined) {
    fields.push({ name: 'Process memory', value: formatMemorySize(input.memory.processBytes), inline: true });
  }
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

  let description = text.description;
  if (input.summary) {
    description = input.summary;
  } else if (input.preview) {
    description = escapeDiscordPreview(input.preview);
  } else if (input.described.type === 'decision.approval' && input.described.toolName) {
    description = `Approval for **${escapeDiscordText(input.described.toolName)}** is waiting.`;
  }

  return {
    username: DISCORD_USERNAME,
    ...(input.mentionUserId ? { content: `<@${input.mentionUserId}>` } : {}),
    // Never `@everyone`, roles or anyone a name happens to mention; at most
    // the one owner who opted in.
    allowed_mentions: input.mentionUserId ? { parse: [], users: [input.mentionUserId] } : { parse: [] },
    embeds: [fitEmbedLimits({
      title: text.title,
      description,
      color: text.color,
      ...(fields.length ? { fields } : {}),
      timestamp: input.createdAt,
    })],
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
        includeReplyPreview: input.includeReplyPreview ?? existing?.includeReplyPreview ?? true,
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
     * which passes a session name only when the user typed it. `previewText`
     * is the run's final reply (finished, background work) or the error it
     * showed (failed); it is previewed only while the owner allows it, and
     * never for other events.
     */
    sendForEvent({ userId, event, agentName = null, sessionName = null, previewText = null }: {
      userId: number;
      event: OrchestratorEvent;
      agentName?: string | null;
      sessionName?: string | null;
      previewText?: string | null;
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
        let preview: string | null = null;
        if (discord.includeReplyPreview && typeof previewText === 'string') {
          if (described.key === 'failed') {
            preview = buildErrorPreview(previewText);
          } else if (described.key === 'completed' || described.key === 'background') {
            preview = buildReplyPreview(previewText);
          }
        }

        const summary = described.key === 'restart' ? describeRestartCounts(event.meta) : null;

        return startDelivery(
          userId,
          discord.target,
          async () => buildDiscordMessage({
            described,
            createdAt,
            // A restart is the server's, not an agent's.
            agentName: described.key === 'restart' ? null : agentName,
            projectName: discord.includeNames ? await resolveProjectName(sessionId) : null,
            sessionName: discord.includeNames ? sessionName : null,
            durationMs,
            mentionUserId: mention,
            preview,
            summary,
            memory: described.key === 'memory'
              ? { availablePercent: readMetaNumber(event.meta, 'availablePercent'), processBytes: readMetaNumber(event.meta, 'processBytes') }
              : null,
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
