import { getConnection } from '@/modules/database/connection.js';

/** At most this many rows are written per statement batch. */
const INSERT_BATCH_SIZE = 200;

/**
 * Stored times of Antigravity history rows. Used by the Antigravity history
 * stamping (providers module) so a row keeps the time it was first given.
 */
export const antigravityHistoryTimesDb = {
  /** Every stored row time of one agy session, keyed by row key (ISO strings). */
  read(providerSessionId: string): Map<string, string> {
    const db = getConnection();
    const rows = db
      .prepare('SELECT row_key, stamped_at FROM antigravity_history_times WHERE provider_session_id = ?')
      .all(providerSessionId) as Array<{ row_key: string; stamped_at: string }>;
    return new Map(rows.map((row) => [row.row_key, row.stamped_at]));
  },

  /**
   * Stores row times that are not stored yet. A row already stored keeps its
   * first time: the first answer is the one every client has seen.
   */
  recordMissing(providerSessionId: string, entries: Array<[rowKey: string, stampedAt: string]>): void {
    if (entries.length === 0) {
      return;
    }
    const db = getConnection();
    const insert = db.prepare(
      `INSERT OR IGNORE INTO antigravity_history_times (provider_session_id, row_key, stamped_at)
       VALUES (?, ?, ?)`,
    );
    const writeAll = db.transaction((batch: Array<[string, string]>) => {
      for (const [rowKey, stampedAt] of batch) {
        insert.run(providerSessionId, rowKey, stampedAt);
      }
    });
    for (let start = 0; start < entries.length; start += INSERT_BATCH_SIZE) {
      writeAll(entries.slice(start, start + INSERT_BATCH_SIZE));
    }
  },
};
