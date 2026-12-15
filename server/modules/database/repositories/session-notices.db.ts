import { randomUUID } from 'node:crypto';

import { getConnection } from '@/modules/database/connection.js';

/** One `session_notices` row; `detail` is the notice's JSON (see the table's schema). */
export type SessionNoticeRow = {
  id: string;
  session_id: string;
  kind: string;
  detail: string;
  created_at: string;
};

/**
 * Used by the run-recovery module to put a restart notice into a session, by
 * the providers module to put in a background-wait notice (the Claude
 * runtime's idle ceiling ended a hold), and by the providers module's sessions
 * service to read a session's notices back into its history.
 */
export const sessionNoticesDb = {
  add(input: { sessionId: string; kind: string; detail: unknown; createdAt: Date }): SessionNoticeRow {
    const row: SessionNoticeRow = {
      id: randomUUID(),
      session_id: input.sessionId,
      kind: input.kind,
      detail: JSON.stringify(input.detail ?? {}),
      created_at: input.createdAt.toISOString(),
    };
    getConnection()
      .prepare('INSERT INTO session_notices (id, session_id, kind, detail, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(row.id, row.session_id, row.kind, row.detail, row.created_at);
    return row;
  },

  /** The session's notices, oldest first. */
  listForSession(sessionId: string): SessionNoticeRow[] {
    return getConnection()
      .prepare(
        `SELECT id, session_id, kind, detail, created_at FROM session_notices
         WHERE session_id = ?
         ORDER BY created_at ASC, rowid ASC`
      )
      .all(sessionId) as SessionNoticeRow[];
  },
};
