import { randomUUID } from 'node:crypto';

import { getConnection } from '@/modules/database/connection.js';

export type ChatScheduleRow = {
  id: string;
  user_id: number;
  name: string;
  content: string;
  custom_command: string | null;
  provider: string;
  project_path: string;
  session_id: string | null;
  options: string;
  recurrence: string | null;
  time_zone: string;
  next_run_at: string | null;
  paused: number;
  last_run_at: string | null;
  last_session_id: string | null;
  last_error: string | null;
  created_at: string;
};

/** What saving a schedule sets; the rest is bookkeeping of its runs. */
export type ChatScheduleValues = Pick<
  ChatScheduleRow,
  'name' | 'content' | 'custom_command' | 'provider' | 'project_path' | 'session_id' | 'options' | 'recurrence' | 'time_zone' | 'next_run_at'
>;

const COLUMNS = 'id, user_id, name, content, custom_command, provider, project_path, session_id, options, recurrence, '
  + 'time_zone, next_run_at, paused, last_run_at, last_session_id, last_error, created_at';

export const chatSchedulesDb = {
  create(userId: number, values: ChatScheduleValues): ChatScheduleRow {
    const id = randomUUID();
    getConnection().prepare(
      `INSERT INTO chat_schedules
         (id, user_id, name, content, custom_command, provider, project_path, session_id, options, recurrence, time_zone, next_run_at)
       VALUES
         (@id, @userId, @name, @content, @custom_command, @provider, @project_path, @session_id, @options, @recurrence, @time_zone, @next_run_at)`,
    ).run({ id, userId, ...values });
    return this.get(userId, id)!;
  },

  /** Saves an edited schedule. A one-time one that had already run is due again. */
  update(userId: number, id: string, values: ChatScheduleValues): ChatScheduleRow | null {
    getConnection().prepare(
      `UPDATE chat_schedules SET
         name = @name, content = @content, custom_command = @custom_command, provider = @provider, project_path = @project_path,
         session_id = @session_id, options = @options, recurrence = @recurrence, time_zone = @time_zone, next_run_at = @next_run_at,
         last_error = NULL, updated_at = CURRENT_TIMESTAMP
       WHERE id = @id AND user_id = @userId`,
    ).run({ id, userId, ...values });
    return this.get(userId, id);
  },

  get(userId: number, id: string): ChatScheduleRow | null {
    return (getConnection()
      .prepare(`SELECT ${COLUMNS} FROM chat_schedules WHERE id = ? AND user_id = ?`)
      .get(id, userId) as ChatScheduleRow | undefined) ?? null;
  },

  /** Every schedule of a user, the next to run first; paused ones and those that have run at the end. */
  list(userId: number): ChatScheduleRow[] {
    return getConnection()
      .prepare(
        `SELECT ${COLUMNS} FROM chat_schedules WHERE user_id = ?
         ORDER BY paused, next_run_at IS NULL, next_run_at, created_at, rowid`,
      )
      .all(userId) as ChatScheduleRow[];
  },

  setPaused(userId: number, id: string, paused: boolean, nextRunAt: string | null): ChatScheduleRow | null {
    getConnection()
      .prepare('UPDATE chat_schedules SET paused = ?, next_run_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?')
      .run(paused ? 1 : 0, nextRunAt, id, userId);
    return this.get(userId, id);
  },

  delete(userId: number, id: string): boolean {
    return getConnection().prepare('DELETE FROM chat_schedules WHERE id = ? AND user_id = ?').run(id, userId).changes > 0;
  },

  /**
   * Takes every schedule that is due, moving each on to its next run
   * (`nextRunAt`, null for one that runs once) in the same transaction, so
   * overlapping passes and a restart never start the same run twice.
   */
  claimDue(now: Date, nextRunAt: (row: ChatScheduleRow) => string | null): ChatScheduleRow[] {
    const db = getConnection();
    return db.transaction(() => {
      const due = db
        .prepare(`SELECT ${COLUMNS} FROM chat_schedules WHERE paused = 0 AND next_run_at <= ? ORDER BY next_run_at, rowid`)
        .all(now.toISOString()) as ChatScheduleRow[];
      const move = db.prepare('UPDATE chat_schedules SET next_run_at = ? WHERE id = ?');
      for (const row of due) {
        move.run(nextRunAt(row), row.id);
      }
      return due;
    })();
  },

  /** Notes how a run went: where it went, or why it did not (`error`, keeping the last chat). */
  recordRun(id: string, run: { at: Date; sessionId: string | null; error: string | null }): void {
    getConnection()
      .prepare(
        `UPDATE chat_schedules
         SET last_run_at = ?, last_session_id = COALESCE(?, last_session_id), last_error = ?
         WHERE id = ?`,
      )
      .run(run.at.toISOString(), run.sessionId, run.error?.slice(0, 500) ?? null, id);
  },
};
