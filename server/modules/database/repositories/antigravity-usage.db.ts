import { getConnection } from '@/modules/database/connection.js';

/** One session's last usage, as the Antigravity usage store keeps it (see the `antigravity_usage` schema). */
type AntigravityUsageRow = {
  /** Tokens in context, null while no `usage_update` has been seen. */
  used: number | null;
  size: number;
  inputTokens: number;
  outputTokens: number;
  /** When `used` was reported (epoch ms), 0 when it never was. */
  recordedAt: number;
};

/**
 * Each Antigravity session's last reported context usage. Used by the
 * Antigravity usage store (providers module), which writes every report
 * through and reads a session back the first time it is asked for it after
 * a restart.
 */
export const antigravityUsageDb = {
  read(providerSessionId: string): AntigravityUsageRow | null {
    const row = getConnection()
      .prepare(
        `SELECT used, size, input_tokens, output_tokens, recorded_at
         FROM antigravity_usage WHERE provider_session_id = ?`
      )
      .get(providerSessionId) as
      | { used: number | null; size: number; input_tokens: number; output_tokens: number; recorded_at: number }
      | undefined;
    if (!row) {
      return null;
    }
    return {
      used: row.used,
      size: row.size,
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      recordedAt: row.recorded_at,
    };
  },

  /** Replaces the session's stored usage. */
  write(providerSessionId: string, usage: AntigravityUsageRow): void {
    getConnection()
      .prepare(
        `INSERT INTO antigravity_usage (provider_session_id, used, size, input_tokens, output_tokens, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(provider_session_id) DO UPDATE SET
           used = excluded.used,
           size = excluded.size,
           input_tokens = excluded.input_tokens,
           output_tokens = excluded.output_tokens,
           recorded_at = excluded.recorded_at`
      )
      .run(providerSessionId, usage.used, usage.size, usage.inputTokens, usage.outputTokens, usage.recordedAt);
  },
};
