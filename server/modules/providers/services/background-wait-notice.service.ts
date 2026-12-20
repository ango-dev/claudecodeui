import { sessionNoticesDb } from '@/modules/database/index.js';
import type { LLMProvider, NormalizedMessage, SessionBackgroundWaitNotice } from '@/shared/index.js';
import { createNormalizedMessage } from '@/shared/index.js';

/** The `session_notices.kind` of a background-wait notice; its `detail` is a SessionBackgroundWaitNotice. */
const BACKGROUND_WAIT_NOTICE_KIND = 'background_wait_released';

/** One stored notice, as the notices repository lists it. */
type StoredSessionNotice = ReturnType<typeof sessionNoticesDb.listForSession>[number];

/**
 * A length of time in plain words ("45 minutes", "6 hours", "1.5 hours").
 * Used by the Claude runtime for its hold log lines, and here for the notice's
 * English text, so both name the ceiling the same way.
 */
export function describeWaitDuration(ms: number): string {
  const minutes = Math.round(ms / 60000);
  if (minutes < 60) {
    return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  }
  const hours = Math.round((minutes / 60) * 10) / 10;
  return `${hours} hour${hours === 1 ? '' : 's'}`;
}

/**
 * The English text of a background-wait notice. Used by the Claude and Codex
 * runtimes for the live-only notice they send when the notice could not be
 * stored, and here for the stored row's content; the chat draws its own,
 * localized, from `backgroundWaitNotice`.
 */
export function describeBackgroundWaitNotice(notice: SessionBackgroundWaitNotice): string {
  if (notice.waitedFor === 'subagents') {
    return `This session stopped waiting for its subagents after ${describeWaitDuration(notice.silentForMs)} with no activity, `
      + 'so any it was still waiting on will not report back. '
      + 'To wait longer, set CODEX_BG_WAIT_CEILING_MS (in milliseconds, 0 for no limit) in CloudCLI\'s environment and restart CloudCLI.';
  }
  return `This session stopped waiting for its background work after ${describeWaitDuration(notice.silentForMs)} with no activity, `
    + 'so monitors or wake-ups it scheduled will not report back. '
    + 'To wait longer, set CLAUDE_BG_WAIT_CEILING_MS (in milliseconds, 0 for no limit) in CloudCLI\'s environment and restart CloudCLI.';
}

/**
 * The row a stored notice stands for. Built the same way live and from
 * history: the id is the stored row's, so a client holding the live row
 * recognises the history's copy as the same message and keeps one.
 */
function buildNoticeRow(
  noticeId: string,
  sessionId: string,
  provider: LLMProvider,
  timestamp: string,
  notice: SessionBackgroundWaitNotice,
): NormalizedMessage {
  return createNormalizedMessage({
    // Same prefix as restart notices: the sessions service places every
    // `session_notice_` row at its time.
    id: `session_notice_${noticeId}`,
    sessionId,
    timestamp,
    provider,
    kind: 'text',
    role: 'assistant',
    content: describeBackgroundWaitNotice(notice),
    backgroundWaitNotice: notice,
  });
}

/**
 * Stores the notice that the session stopped waiting for its background work
 * at `at`, and returns the row to send live, or null when it could not be
 * stored (the caller then sends it live only). Wired by the provider runtime
 * service into every run's context, where the Claude and Codex runtimes call
 * it when their idle ceiling ends a hold (Codex with `waitedFor: 'subagents'`).
 */
export function postBackgroundWaitNotice(input: {
  sessionId: string;
  provider: LLMProvider;
  silentForMs: number;
  waitedFor?: SessionBackgroundWaitNotice['waitedFor'];
  at: Date;
}): NormalizedMessage | null {
  const notice: SessionBackgroundWaitNotice = {
    silentForMs: input.silentForMs,
    ...(input.waitedFor ? { waitedFor: input.waitedFor } : {}),
  };
  try {
    const row = sessionNoticesDb.add({
      sessionId: input.sessionId,
      kind: BACKGROUND_WAIT_NOTICE_KIND,
      detail: notice,
      createdAt: input.at,
    });
    return buildNoticeRow(row.id, input.sessionId, input.provider, row.created_at, notice);
  } catch (error) {
    console.error('[Sessions] Could not store the background-wait notice', {
      sessionId: input.sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * The history row for a stored background-wait notice, or null when the
 * stored row is another kind of notice or one this version cannot read (left
 * out rather than shown wrong). Used by the sessions service while it reads a
 * session's notices into its history.
 */
export function readBackgroundWaitNoticeRow(
  stored: StoredSessionNotice,
  sessionId: string,
  provider: LLMProvider,
): NormalizedMessage | null {
  if (stored.kind !== BACKGROUND_WAIT_NOTICE_KIND) {
    return null;
  }
  try {
    const parsed = JSON.parse(stored.detail) as { silentForMs?: unknown; waitedFor?: unknown } | null;
    const silentForMs = parsed?.silentForMs;
    if (typeof silentForMs === 'number' && Number.isFinite(silentForMs) && silentForMs >= 0) {
      return buildNoticeRow(stored.id, sessionId, provider, stored.created_at, {
        silentForMs,
        ...(parsed?.waitedFor === 'subagents' ? { waitedFor: 'subagents' } : {}),
      });
    }
  } catch {
    // Unreadable: left out.
  }
  return null;
}
