import { createHash, randomUUID } from 'node:crypto';

import { antigravityHistoryTimesDb, antigravityLiveTimesDb } from '@/modules/database/index.js';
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
 * What the runtime sees live is written to the database as the turn streams
 * (tool times straight into the row times, prompts and turn ends into
 * `antigravity_live_times`), not kept in memory: a restart in the middle of a
 * turn would lose it, and that turn's rows would be dated after the restart,
 * below the restart notice about them. A turn that never ended (the restart
 * cut it off) ends where it last streamed.
 *
 * Times never decrease in transcript order. A row is named by its content
 * (kind, role, a hash of what it shows, and how many identical rows came
 * before it), not its position, so a conversation that was rewound and
 * continued gives its new rows new times.
 */

/**
 * Live records older than this are of no use to a history load any more.
 * Long enough to outlast a server that stayed down for days after a crash.
 */
const LIVE_RECORD_TTL_MS = 7 * 24 * 60 * 60_000;
/** A running turn's end so far is written at most this often while it streams. */
const TURN_PROGRESS_WRITE_INTERVAL_MS = 1_000;

/**
 * The turn the runtime is running in each session: its id in
 * `antigravity_live_times` and when its end was last written. Only the
 * throttling lives here; the times themselves are in the database, since the
 * point is that they outlive this process.
 */
const runningTurns = new Map<string, { turnId: string; writtenAt: number }>();

/** Write failures are logged once: they repeat on every streamed update. */
let liveWriteWarned = false;

function writeLive(write: () => void): void {
  try {
    write();
  } catch (error) {
    if (!liveWriteWarned) {
      liveWriteWarned = true;
      console.warn('[Antigravity] Could not store live history times:', error);
    }
  }
}

/** Moves the session's running turn's end to `at`, opening the turn if none is running. */
function markRunningTurn(providerSessionId: string, at: number): void {
  let turn = runningTurns.get(providerSessionId);
  if (!turn) {
    turn = { turnId: randomUUID(), writtenAt: at };
    runningTurns.set(providerSessionId, turn);
  }
  turn.writtenAt = at;
  const { turnId } = turn;
  writeLive(() => antigravityLiveTimesDb.markTurn(providerSessionId, turnId, at));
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
  const textHash = hashText(normalizePromptText(text));
  writeLive(() => {
    antigravityLiveTimesDb.pruneOlderThan(at - LIVE_RECORD_TTL_MS);
    antigravityLiveTimesDb.addPrompt(providerSessionId, textHash, at);
  });
  markRunningTurn(providerSessionId, at);
}

/**
 * Records when the runtime first saw a tool call live (tool rows share agy's
 * `toolCallId` live and in history, so the time is stored as that row's
 * time right away). Used by the Antigravity runtime.
 */
export function recordAntigravityLiveTool(providerSessionId: string, toolCallId: string, at = Date.now()): void {
  writeLive(() => antigravityHistoryTimesDb.recordMissing(providerSessionId, [[`tool:${toolCallId}`, new Date(at).toISOString()]]));
  markRunningTurn(providerSessionId, at);
}

/**
 * Records that the running turn streamed something: its end so far, so a
 * turn a restart cuts off still has an end its rows are dated by. Throttled;
 * used by the Antigravity runtime for each update of a turn.
 */
export function recordAntigravityLiveActivity(providerSessionId: string, at = Date.now()): void {
  const turn = runningTurns.get(providerSessionId);
  // Before the turn's first prompt (agy's own updates while it opens the session) there is no turn to extend.
  if (turn && at - turn.writtenAt >= TURN_PROGRESS_WRITE_INTERVAL_MS) {
    markRunningTurn(providerSessionId, at);
  }
}

/** Records when a turn ended. Used by the Antigravity runtime. */
export function recordAntigravityLiveTurnEnd(providerSessionId: string, at = Date.now()): void {
  markRunningTurn(providerSessionId, at);
  runningTurns.delete(providerSessionId);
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

  // Prompts of turns the runtime ran take the time it sent them (tool calls
  // were stored with the time they first arrived, above).
  let live: ReturnType<typeof antigravityLiveTimesDb.read> = { prompts: [], turnEnds: [] };
  try {
    live = antigravityLiveTimesDb.read(providerSessionId);
  } catch (error) {
    console.warn('[Antigravity] Could not read live history times:', error);
  }
  const { prompts, turnEnds } = live;
  const usedPromptIds: string[] = [];
  messages.forEach((message, index) => {
    const text = readUserText(message);
    if (times[index] !== null || text === null) {
      return;
    }
    const textHash = hashText(normalizePromptText(text));
    const match = prompts.findIndex((prompt) => prompt.textHash === textHash);
    if (match !== -1) {
      times[index] = prompts[match].at;
      usedPromptIds.push(prompts[match].id);
      prompts.splice(match, 1);
    }
  });

  const fill = (start: number, count: number, at: (position: number) => number) => {
    for (let position = 0; position < count; position += 1) {
      times[start + position] = Math.round(at(position));
    }
  };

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

    // The rows that close a turn CloudCLI saw end with it, up to the next
    // prompt CloudCLI did not send: spreading them towards the next known
    // row instead would date the tail of a turn a restart cut off after the
    // restart, below the restart notice about it.
    const turnEnd = before === null
      ? null
      : turnEnds.find((end) => end >= before && (after === null || end < after)) ?? null;
    let tail = 0;
    if (before !== null && turnEnd !== null) {
      while (tail < count && readUserText(messages[start + tail]) === null) {
        tail += 1;
      }
      const step = (turnEnd - before) / Math.max(1, tail);
      fill(start, tail, (position) => before + step * (position + 1));
    }
    const restStart = start + tail;
    const restCount = count - tail;
    const restBefore = tail > 0 ? turnEnd : before;
    if (restCount === 0) {
      continue;
    }

    if (restBefore !== null && after !== null) {
      // Between two known rows: evenly spread.
      const step = Math.max(0, after - restBefore) / (restCount + 1);
      fill(restStart, restCount, (position) => restBefore + step * (position + 1));
    } else if (restBefore !== null) {
      // After the last known row, a turn run elsewhere: up to agy's last
      // update (or now).
      const upper = Math.max(restBefore + restCount, updatedAt !== null && updatedAt > restBefore ? updatedAt : now);
      fill(restStart, restCount, (position) => upper - (restCount - 1 - position));
    } else if (after !== null) {
      // Before the first known row.
      fill(restStart, restCount, (position) => after - (restCount - position));
    } else {
      // Nothing known: just before agy's last update, or now.
      const upper = updatedAt ?? now;
      fill(restStart, restCount, (position) => upper - (restCount - 1 - position));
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

  try {
    antigravityHistoryTimesDb.recordMissing(providerSessionId, newlyChosen);
    // What this load has covered is spent (and now stored as row times).
    antigravityLiveTimesDb.forgetUsed(providerSessionId, usedPromptIds, previous);
  } catch (error) {
    console.warn('[Antigravity] Could not store history times:', error);
  }
}
