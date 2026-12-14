import { createHash } from 'node:crypto';

import { antigravityHistoryTimesDb } from '@/modules/database/index.js';
import type { NormalizedMessage } from '@/shared/types.js';

/**
 * Times for Antigravity history rows.
 *
 * agy's `session/load` replay carries no timestamps. Each row is given a time
 * once and keeps it on every later load (stored in the database, so across
 * restarts too):
 *
 * - a turn CloudCLI ran: the prompt row gets the time the runtime sent that
 *   prompt, a tool row the time the runtime first saw the tool call live, and
 *   the rows in between are spread between those anchors and the turn's end;
 * - anything else (a turn run in agy's terminal UI, a conversation from before
 *   this store): a time just after the last known row, no later than agy's
 *   `updatedAt` for the session (or now), or just before the next known row.
 *
 * Times never decrease in transcript order. A row is named by its content
 * (kind, role, a hash of what it shows, and how many identical rows came
 * before it), not its position, so a conversation that was rewound and
 * continued gives its new rows new times.
 */

/** What the runtime saw live, kept until the next history load uses it. */
type LiveRecord = {
  /** Prompts sent, in order: the hash of their text and when. */
  prompts: Array<{ textHash: string; at: number }>;
  /** When each tool call was first seen, by agy's toolCallId. */
  tools: Map<string, number>;
  /** When turns ended, in order. */
  turnEnds: number[];
  touchedAt: number;
};

const MAX_LIVE_SESSIONS = 200;
/** Live records older than this are of no use to a history load any more. */
const LIVE_RECORD_TTL_MS = 24 * 60 * 60_000;

const liveRecords = new Map<string, LiveRecord>();

function liveRecordFor(providerSessionId: string): LiveRecord {
  let record = liveRecords.get(providerSessionId);
  if (!record || Date.now() - record.touchedAt > LIVE_RECORD_TTL_MS) {
    record = { prompts: [], tools: new Map(), turnEnds: [], touchedAt: Date.now() };
  }
  record.touchedAt = Date.now();
  liveRecords.delete(providerSessionId);
  liveRecords.set(providerSessionId, record);
  while (liveRecords.size > MAX_LIVE_SESSIONS) {
    const oldest = liveRecords.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    liveRecords.delete(oldest);
  }
  return record;
}

function hashText(value: string): string {
  return createHash('sha1').update(value).digest('hex').slice(0, 16);
}

/** Prompt text as agy echoes it back: the text blocks, whitespace-insensitive. */
function normalizePromptText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Records a prompt the runtime sent (`blocks` are the ACP prompt blocks).
 * Used by the Antigravity runtime for each prompt of a turn, steered ones too.
 */
export function recordAntigravityLivePrompt(providerSessionId: string, blocks: unknown[], at = Date.now()): void {
  const text = blocks
    .map((block) => (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text'
      ? String((block as { text?: unknown }).text ?? '')
      : ''))
    .join('');
  liveRecordFor(providerSessionId).prompts.push({ textHash: hashText(normalizePromptText(text)), at });
}

/**
 * Records when the runtime first saw a tool call live (tool rows share agy's
 * `toolCallId` live and in history). Used by the Antigravity runtime.
 */
export function recordAntigravityLiveTool(providerSessionId: string, toolCallId: string, at = Date.now()): void {
  const { tools } = liveRecordFor(providerSessionId);
  if (!tools.has(toolCallId)) {
    tools.set(toolCallId, at);
  }
}

/** Records when a turn ended. Used by the Antigravity runtime. */
export function recordAntigravityLiveTurnEnd(providerSessionId: string, at = Date.now()): void {
  liveRecordFor(providerSessionId).turnEnds.push(at);
}

/** Text of what a row shows, for its key. */
function describeRow(message: NormalizedMessage): string {
  const parts: unknown[] = [message.kind, message.role ?? ''];
  if (message.kind === 'tool_use') {
    parts.push(message.toolName, message.toolInput);
  } else {
    parts.push(message.content ?? '');
  }
  const images = (message as { images?: Array<{ path?: string }> }).images;
  const files = (message as { files?: Array<{ path?: string }> }).files;
  parts.push((images ?? []).map((image) => image.path), (files ?? []).map((file) => file.path));
  return JSON.stringify(parts);
}

function readUserText(message: NormalizedMessage): string | null {
  return message.kind === 'text' && message.role === 'user' && typeof message.content === 'string'
    ? message.content
    : null;
}

/** Keys naming each row by its content; tool rows by agy's toolCallId. */
function buildRowKeys(messages: NormalizedMessage[]): string[] {
  const occurrences = new Map<string, number>();
  return messages.map((message) => {
    if (message.kind === 'tool_use' && typeof message.id === 'string' && message.id.startsWith('agy_tool_') && message.toolId) {
      return `tool:${message.toolId}`;
    }
    const base = `${message.kind}:${hashText(describeRow(message))}`;
    const seen = occurrences.get(base) ?? 0;
    occurrences.set(base, seen + 1);
    return `${base}#${seen}`;
  });
}

function parseTime(value: string | null | undefined): number | null {
  if (!value) {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Gives `messages` (one session's whole history, in order) their times, in
 * place, and stores the times it had to choose. `updatedAt` is agy's last
 * update of the session, when known. Used by the Antigravity sessions provider.
 */
export function stampAntigravityHistory(
  providerSessionId: string,
  messages: NormalizedMessage[],
  options: { updatedAt?: string | null; now?: number } = {},
): void {
  if (messages.length === 0) {
    return;
  }
  const now = options.now ?? Date.now();
  const updatedAt = parseTime(options.updatedAt);
  let stored = new Map<string, string>();
  try {
    stored = antigravityHistoryTimesDb.read(providerSessionId);
  } catch (error) {
    console.warn('[Antigravity] Could not read stored history times:', error);
  }

  const keys = buildRowKeys(messages);
  const times: Array<number | null> = keys.map((key) => parseTime(stored.get(key)));

  // Rows of turns the runtime ran take the time it saw them: the prompt when
  // it was sent, a tool call when it first arrived.
  const live = liveRecords.get(providerSessionId);
  const prompts = live?.prompts ?? [];
  messages.forEach((message, index) => {
    const liveToolAt = keys[index].startsWith('tool:') ? live?.tools.get(keys[index].slice('tool:'.length)) : undefined;
    if (times[index] === null && liveToolAt !== undefined) {
      times[index] = liveToolAt;
      return;
    }
    const text = readUserText(message);
    if (times[index] !== null || text === null) {
      return;
    }
    const textHash = hashText(normalizePromptText(text));
    const match = prompts.findIndex((prompt) => prompt.textHash === textHash);
    if (match !== -1) {
      times[index] = prompts[match].at;
      prompts.splice(match, 1);
    }
  });
  const turnEnds = live?.turnEnds ?? [];

  // Fill each run of rows without a time between the known times around it.
  let index = 0;
  while (index < times.length) {
    if (times[index] !== null) {
      index += 1;
      continue;
    }
    const start = index;
    while (index < times.length && times[index] === null) {
      index += 1;
    }
    const count = index - start;
    const before = start > 0 ? times[start - 1] : null;
    const after = index < times.length ? times[index] : null;
    const fill = (at: (position: number) => number) => {
      for (let position = 0; position < count; position += 1) {
        times[start + position] = Math.round(at(position));
      }
    };

    if (before !== null && after !== null) {
      // Between two known rows: evenly spread.
      const step = Math.max(0, after - before) / (count + 1);
      fill((position) => before + step * (position + 1));
    } else if (before !== null) {
      // After the last known row: up to the end of a turn CloudCLI saw, else
      // up to agy's last update (or now) for a turn run elsewhere.
      const turnEnd = turnEnds.find((end) => end > before) ?? null;
      if (turnEnd !== null) {
        const step = (turnEnd - before) / count;
        fill((position) => before + step * (position + 1));
      } else {
        const upper = Math.max(before + count, updatedAt !== null && updatedAt > before ? updatedAt : now);
        fill((position) => upper - (count - 1 - position));
      }
    } else if (after !== null) {
      // Before the first known row.
      fill((position) => after - (count - position));
    } else {
      // Nothing known: just before agy's last update, or now.
      const upper = updatedAt ?? now;
      fill((position) => upper - (count - 1 - position));
    }
  }

  const newlyChosen: Array<[string, string]> = [];
  let previous = Number.NEGATIVE_INFINITY;
  messages.forEach((message, index) => {
    const chosen = times[index] as number;
    if (!stored.has(keys[index])) {
      newlyChosen.push([keys[index], new Date(chosen).toISOString()]);
    }
    // Stored times of rows that moved (a rewind) may be out of order.
    previous = Math.max(previous, chosen);
    message.timestamp = new Date(previous).toISOString();
  });

  if (live) {
    // What this load has covered is spent (and now stored).
    live.turnEnds = turnEnds.filter((end) => end > previous);
    live.tools.clear();
  }
  try {
    antigravityHistoryTimesDb.recordMissing(providerSessionId, newlyChosen);
  } catch (error) {
    console.warn('[Antigravity] Could not store history times:', error);
  }
}
