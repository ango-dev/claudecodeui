import { getConnection } from '@/modules/database/connection.js';

/** One `in_flight_runs` row: a run that was working when it was written (see the table's schema). */
export type InFlightRunRow = {
  session_id: string;
  run_id: string;
  provider: string;
  project_path: string | null;
  user_id: number | null;
  model: string | null;
  permission_mode: string | null;
  effort: string | null;
  options: string;
  started_at: string;
  resume_attempts: number;
  last_resumed_at: string | null;
};

const COLUMNS =
  'session_id, run_id, provider, project_path, user_id, model, permission_mode, effort, options, started_at, resume_attempts, last_resumed_at';

/**
 * Used by the run-recovery module, which writes a row as each chat run starts,
 * deletes it as the run settles, and reads what is left at boot as the runs a
 * restart cut off; and by the providers module's sessions service, which
 * forgets a session's row when the session is deleted or its context cleared.
 */
export const inFlightRunsDb = {
  /**
   * Records a run that has started. A session has one row: a newer run
   * replaces the run, its options and its start, but keeps the crash-loop
   * guard (`resume_attempts`, `last_resumed_at`) — the resume turn itself is
   * such a newer run, and it must not wipe the record of its own resume.
   */
  recordStart(input: {
    sessionId: string;
    runId: string;
    provider: string;
    projectPath: string | null;
    userId: number | null;
    model: string | null;
    permissionMode: string | null;
    effort: string | null;
    options: unknown;
    startedAt: Date;
  }): void {
    getConnection().prepare(
      `INSERT INTO in_flight_runs (session_id, run_id, provider, project_path, user_id, model, permission_mode, effort, options, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         run_id = excluded.run_id,
         provider = excluded.provider,
         project_path = excluded.project_path,
         user_id = excluded.user_id,
         model = excluded.model,
         permission_mode = excluded.permission_mode,
         effort = excluded.effort,
         options = excluded.options,
         started_at = excluded.started_at`
    ).run(
      input.sessionId,
      input.runId,
      input.provider,
      input.projectPath,
      input.userId,
      input.model,
      input.permissionMode,
      input.effort,
      JSON.stringify(input.options ?? {}),
      input.startedAt.toISOString(),
    );
  },

  get(sessionId: string): InFlightRunRow | null {
    return (getConnection()
      .prepare(`SELECT ${COLUMNS} FROM in_flight_runs WHERE session_id = ?`)
      .get(sessionId) as InFlightRunRow | undefined) ?? null;
  },

  /** Every row, oldest run first: at boot, the runs the restart interrupted. */
  listAll(): InFlightRunRow[] {
    return getConnection()
      .prepare(`SELECT ${COLUMNS} FROM in_flight_runs ORDER BY started_at ASC, rowid ASC`)
      .all() as InFlightRunRow[];
  },

  /** Deletes the session's row only while it is still `runId`'s, so a settling run never drops a newer run's row. */
  deleteRun(sessionId: string, runId: string): boolean {
    return getConnection()
      .prepare('DELETE FROM in_flight_runs WHERE session_id = ? AND run_id = ?')
      .run(sessionId, runId).changes > 0;
  },

  /** Deletes the session's row whichever run wrote it. */
  deleteForSession(sessionId: string): boolean {
    return getConnection()
      .prepare('DELETE FROM in_flight_runs WHERE session_id = ?')
      .run(sessionId).changes > 0;
  },

  /** Records that the session's interrupted run is being resumed now (the crash-loop guard reads it at the next boot). */
  markResumed(sessionId: string, resumedAt: Date): void {
    getConnection()
      .prepare(
        `UPDATE in_flight_runs
         SET resume_attempts = resume_attempts + 1, last_resumed_at = ?
         WHERE session_id = ?`
      )
      .run(resumedAt.toISOString(), sessionId);
  },
};
