import { randomUUID } from 'node:crypto';

import { getConnection } from '@/modules/database/connection.js';

/** A prompt the Antigravity runtime sent that no history load has dated a row with yet. */
type LivePromptRow = { id: string; textHash: string; at: number };

/**
 * What the Antigravity runtime saw live, kept until a history load uses it
 * (see the `antigravity_live_times` schema). Used by the Antigravity history
 * stamping (providers module), which records prompts and turn ends as a turn
 * streams and reads them back when it dates that turn's history rows, also
 * after a restart cut the turn off.
 */
export const antigravityLiveTimesDb = {
  /** Records a prompt sent at `at` (epoch ms); `textHash` names its text. */
  addPrompt(providerSessionId: string, textHash: string, at: number): void {
    getConnection()
      .prepare(`INSERT INTO antigravity_live_times (id, provider_session_id, kind, ref, at) VALUES (?, ?, 'prompt', ?, ?)`)
      .run(randomUUID(), providerSessionId, textHash, at);
  },

  /**
   * Moves turn `turnId`'s end to `at`, never back: called as the turn streams
   * (its end so far) and once more when it ends.
   */
  markTurn(providerSessionId: string, turnId: string, at: number): void {
    getConnection()
      .prepare(
        `INSERT INTO antigravity_live_times (id, provider_session_id, kind, ref, at) VALUES (?, ?, 'turn', '', ?)
         ON CONFLICT(id) DO UPDATE SET at = MAX(at, excluded.at)`
      )
      .run(turnId, providerSessionId, at);
  },

  /** The session's unused prompts (oldest first) and turn ends (ascending). */
  read(providerSessionId: string): { prompts: LivePromptRow[]; turnEnds: number[] } {
    const rows = getConnection()
      .prepare(
        `SELECT id, kind, ref, at FROM antigravity_live_times
         WHERE provider_session_id = ?
         ORDER BY at ASC, rowid ASC`
      )
      .all(providerSessionId) as Array<{ id: string; kind: string; ref: string; at: number }>;
    return {
      prompts: rows.filter((row) => row.kind === 'prompt').map((row) => ({ id: row.id, textHash: row.ref, at: row.at })),
      turnEnds: rows.filter((row) => row.kind === 'turn').map((row) => row.at),
    };
  },

  /**
   * Forgets what a history load has used: the prompts it matched to rows, and
   * the turns that ended no later than `turnsEndedBy` (its last row's time).
   */
  forgetUsed(providerSessionId: string, promptIds: string[], turnsEndedBy: number): void {
    const db = getConnection();
    const deletePrompt = db.prepare(`DELETE FROM antigravity_live_times WHERE id = ? AND kind = 'prompt'`);
    const deleteTurns = db.prepare(
      `DELETE FROM antigravity_live_times WHERE provider_session_id = ? AND kind = 'turn' AND at <= ?`
    );
    db.transaction(() => {
      for (const id of promptIds) {
        deletePrompt.run(id);
      }
      deleteTurns.run(providerSessionId, turnsEndedBy);
    })();
  },

  /** Deletes every record older than `before` (epoch ms), whichever session it belongs to. */
  pruneOlderThan(before: number): void {
    getConnection().prepare('DELETE FROM antigravity_live_times WHERE at < ?').run(before);
  },
};
