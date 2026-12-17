/**
 * Last context usage agy reported per Antigravity session.
 *
 * agy reports usage on the ACP stream of a running agy process only: a
 * `usage_update` with `used` (tokens in context now) and `size` (the context
 * window), and a `usage` on each `session/prompt` result. CloudCLI does not
 * read agy's conversation files, so this is the only place the context ring
 * can be answered from once agy has exited. Every report is written through
 * to the database (`antigravity_usage`), so a session opened after a restart
 * still shows its last context instead of nothing until its next turn.
 *
 * Only `usage_update.used` measures the context. The prompt result's token
 * counts are kept for the token breakdown, never for the ring: ACP leaves
 * open whether they cover the turn (every request's re-sent prompt summed),
 * the session or the last call, and agy's turn of several requests reports
 * many times its context there.
 */

import { antigravityUsageDb } from '@/modules/database/index.js';

type AntigravityUsage = {
  /** Tokens in the context window (`usage_update.used`); null until agy has reported it. */
  used: number | null;
  /** The context window size (`usage_update.size`), 0 when unknown. */
  size: number;
  /** Input and output tokens of the last prompt (`session/prompt` result `usage`). */
  inputTokens: number;
  outputTokens: number;
  /** When `used` was reported (epoch ms), 0 when it never was. */
  recordedAt: number;
};

/** The budget the composer ring and the token-usage endpoint take, as every other provider sends it. */
type AntigravityTokenBudget = {
  used: number;
  total?: number;
  inputTokens: number;
  outputTokens: number;
  breakdown: { input: number; output: number };
};

const MAX_TRACKED_SESSIONS = 500;
/**
 * The sessions read or written in this process, newest last, in front of
 * the database: a running turn reports several times a second.
 */
const usageBySession = new Map<string, AntigravityUsage>();

/** Database failures are logged once: they would repeat on every report. */
let storageWarned = false;

function warnStorage(error: unknown): void {
  if (!storageWarned) {
    storageWarned = true;
    console.warn('[Antigravity] Could not store context usage:', error);
  }
}

function cache(providerSessionId: string, usage: AntigravityUsage): void {
  usageBySession.delete(providerSessionId);
  usageBySession.set(providerSessionId, usage);
  while (usageBySession.size > MAX_TRACKED_SESSIONS) {
    const oldest = usageBySession.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    usageBySession.delete(oldest);
  }
}

function remember(providerSessionId: string, usage: AntigravityUsage): void {
  cache(providerSessionId, usage);
  try {
    antigravityUsageDb.write(providerSessionId, usage);
  } catch (error) {
    warnStorage(error);
  }
}

function lookup(providerSessionId: string): AntigravityUsage | null {
  const cached = usageBySession.get(providerSessionId);
  if (cached) {
    return cached;
  }
  try {
    const stored = antigravityUsageDb.read(providerSessionId);
    if (stored) {
      cache(providerSessionId, stored);
    }
    return stored;
  } catch (error) {
    warnStorage(error);
    return null;
  }
}

/**
 * Used by the Antigravity runtime (live turns), the Antigravity sessions
 * provider (history loads) and the providers module's token-usage service.
 */
export const antigravityUsageStore = {
  /**
   * Records a `usage_update`. A history load passes `readingStartedAt`, when
   * it asked agy for the session: its reading describes the conversation as
   * it was then, and is dropped when a turn has reported since (a load that
   * a turn overtook would otherwise put back the older context). Returns
   * whether the reading was kept.
   */
  recordContext(providerSessionId: string, used: number, size: number, options: { readingStartedAt?: number } = {}): boolean {
    const previous = lookup(providerSessionId);
    if (
      options.readingStartedAt !== undefined
      && previous
      && previous.used !== null
      && previous.recordedAt >= options.readingStartedAt
    ) {
      return false;
    }
    remember(providerSessionId, {
      used,
      size: size || previous?.size || 0,
      inputTokens: previous?.inputTokens ?? 0,
      outputTokens: previous?.outputTokens ?? 0,
      // Never earlier than the reading it replaces, whatever the clock did.
      recordedAt: Math.max(Date.now(), (previous?.recordedAt ?? 0) + 1),
    });
    return true;
  },

  /** Records a prompt result's `usage`; the context reading is left as it is. */
  recordPrompt(providerSessionId: string, inputTokens: number, outputTokens: number): void {
    const previous = lookup(providerSessionId);
    remember(providerSessionId, {
      used: previous?.used ?? null,
      size: previous?.size ?? 0,
      inputTokens,
      outputTokens,
      recordedAt: previous?.recordedAt ?? 0,
    });
  },

  /** What is known about a session, from memory or the database; null when nothing is. */
  read(providerSessionId: string): AntigravityUsage | null {
    return lookup(providerSessionId);
  },

  /**
   * The session's context as the ring shows it: `used` against the window
   * (left out when agy has not said), with the last prompt's tokens as the
   * breakdown. Null until agy has reported the context, so prompt tokens
   * alone never stand in for it. Sent live by the runtime and returned by
   * history loads and the token-usage endpoint, so all three agree.
   */
  readBudget(providerSessionId: string): AntigravityTokenBudget | null {
    const usage = lookup(providerSessionId);
    if (!usage || usage.used === null) {
      return null;
    }
    // An empty context (a new session) has no breakdown: the ring counts
    // input + output whenever `used` is 0, which would show a prompt's tokens.
    const inputTokens = usage.used > 0 ? usage.inputTokens : 0;
    const outputTokens = usage.used > 0 ? usage.outputTokens : 0;
    return {
      used: usage.used,
      ...(usage.size > 0 ? { total: usage.size } : {}),
      inputTokens,
      outputTokens,
      breakdown: { input: inputTokens, output: outputTokens },
    };
  },
};
