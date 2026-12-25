const USER_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    last_login DATETIME,
    is_active BOOLEAN DEFAULT 1,
    git_name TEXT,
    git_email TEXT,
    has_completed_onboarding BOOLEAN DEFAULT 0
);
`;

export const API_KEYS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS api_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    key_name TEXT NOT NULL,
    api_key TEXT UNIQUE NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    last_used DATETIME,
    is_active BOOLEAN DEFAULT 1,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const USER_CREDENTIALS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS user_credentials (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    credential_name TEXT NOT NULL,
    credential_type TEXT NOT NULL, -- 'github_token', 'gitlab_token', 'bitbucket_token', etc.
    credential_value TEXT NOT NULL,
    description TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    is_active BOOLEAN DEFAULT 1,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const USER_NOTIFICATION_PREFERENCES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS user_notification_preferences (
    user_id INTEGER PRIMARY KEY,
    preferences_json TEXT NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const VAPID_KEYS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS vapid_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    public_key TEXT NOT NULL,
    private_key TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;

export const PUSH_SUBSCRIPTIONS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    endpoint TEXT NOT NULL UNIQUE,
    keys_p256dh TEXT NOT NULL,
    keys_auth TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const NOTIFICATION_CHANNEL_ENDPOINTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS notification_channel_endpoints (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    channel TEXT NOT NULL,
    endpoint_id TEXT NOT NULL,
    label TEXT,
    metadata_json TEXT,
    enabled BOOLEAN DEFAULT 1,
    last_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, channel, endpoint_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const PROJECTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS projects (
    project_id TEXT PRIMARY KEY NOT NULL,
    project_path TEXT NOT NULL UNIQUE,
    custom_project_name TEXT DEFAULT NULL,
    isStarred BOOLEAN DEFAULT 0,
    isArchived BOOLEAN DEFAULT 0
);
`;

export const SCHEDULED_MESSAGES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS scheduled_messages (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    content TEXT NOT NULL,
    -- Composer preferences (model, effort, permission mode, attachments) as
    -- they were when the message was scheduled, so it runs the way the user
    -- set it up rather than however the session is configured hours later.
    options TEXT NOT NULL DEFAULT '{}',
    -- UTC. The client sends an absolute instant so the schedule does not move
    -- when the user changes time zone between scheduling and firing.
    scheduled_for DATETIME NOT NULL,
    -- pending | sent | failed | cancelled
    status TEXT NOT NULL DEFAULT 'pending',
    -- Why a failed one failed, shown next to it in the composer.
    failure_reason TEXT,
    -- The custom command (/review, say) content invokes, or NULL for a plain
    -- message. Such a message is stored as typed and expanded from the
    -- command's file when it is sent, never sent as its raw text.
    custom_command TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
);
`;

export const CHAT_SCHEDULES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chat_schedules (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    -- What the user called it; '' shows the prompt instead.
    name TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL,
    -- As on scheduled_messages: expanded from its file at each run.
    custom_command TEXT,
    provider TEXT NOT NULL,
    project_path TEXT NOT NULL,
    -- The chat each run continues, or NULL to start a new chat each time.
    -- A deleted chat takes its schedules along.
    session_id TEXT,
    -- Composer preferences (model, effort, permission mode) when it was saved.
    options TEXT NOT NULL DEFAULT '{}',
    -- JSON (see ChatScheduleRecurrence), or NULL to run once.
    recurrence TEXT,
    -- IANA zone the times of day in recurrence are in, so 09:00 stays 09:00
    -- through daylight-saving changes, wherever the server is.
    time_zone TEXT NOT NULL,
    -- UTC instant of the next run; NULL once a one-time schedule has run.
    next_run_at DATETIME,
    paused INTEGER NOT NULL DEFAULT 0,
    last_run_at DATETIME,
    -- The chat the last run went to, to open it from the list.
    last_session_id TEXT,
    -- Why the last run did not go, or NULL when it did.
    last_error TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
);
`;

export const SESSIONS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'claude',
    -- The session id used by the provider CLI/SDK on disk (JSONL file name,
    -- store.db folder, sqlite row id, ...). \`session_id\` is the stable
    -- app-facing id that the frontend uses for the whole session lifetime;
    -- \`provider_session_id\` is filled in once the provider announces its own
    -- id mid-run, or equals \`session_id\` for sessions discovered on disk.
    provider_session_id TEXT,
    custom_name TEXT,
    -- Whether \`custom_name\` is automatic: 1 while it is CloudCLI's placeholder
    -- or the provider's own title, which session sync may update; 0 once the
    -- user typed a name sync must keep; NULL for rows from before this column,
    -- which sync decides from the transcript the first time it sees them.
    custom_name_auto INTEGER,
    -- The last name the user typed for this session, or NULL. Outbound
    -- channels (Discord) show a session name only while \`custom_name\` still
    -- equals it, because every automatic name is derived from what was said.
    user_custom_name TEXT,
    project_path TEXT,
    jsonl_path TEXT,
    -- Model and reasoning effort this session runs with. Written when the user
    -- changes either selection and on every send, so reopening a session
    -- restores its exact runtime configuration instead of provider defaults.
    model TEXT,
    effort TEXT,
    -- Permission mode this session runs with, recorded the same way so it
    -- follows the session to every browser instead of living in one.
    permission_mode TEXT,
    -- The app session this one was branched from, NULL for sessions created
    -- normally. Informational only: a fork is a fully independent provider
    -- session, and deleting the source does not affect it.
    forked_from_session_id TEXT,
    isArchived BOOLEAN DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (session_id),
    FOREIGN KEY (project_path) REFERENCES projects(project_path)
    ON DELETE SET NULL
    ON UPDATE CASCADE
);
`;

export const LAST_SCANNED_AT_SQL = `
CREATE TABLE IF NOT EXISTS scan_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_scanned_at TIMESTAMP NULL
);
`;

export const APP_CONFIG_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS app_config (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;

/**
 * The time each Antigravity history row was first given, per agy session.
 *
 * agy's `session/load` replay carries no timestamps, so the Antigravity
 * sessions provider stamps each row once (from what the runtime saw live, or
 * a plausible time) and serves the same time on every later load. `row_key`
 * names a row by its content, not its position (see antigravity-history-times).
 */
export const ANTIGRAVITY_HISTORY_TIMES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS antigravity_history_times (
    provider_session_id TEXT NOT NULL,
    row_key TEXT NOT NULL,
    stamped_at TEXT NOT NULL,
    PRIMARY KEY (provider_session_id, row_key)
);
`;

/**
 * What the Antigravity runtime saw live that a history load has not used yet:
 * when each prompt was sent, and when each turn ended (or, for the turn still
 * running, when it last streamed anything).
 *
 * The history stamping (see antigravity-history-times) dates a turn's rows
 * from these. They are written as the turn streams rather than kept in memory
 * so that a turn a restart cuts off keeps its real times: otherwise its rows
 * were dated after the restart, below the restart notice about them.
 *
 * `kind` is `prompt` (`ref` the hash of the prompt's text) or `turn` (`ref`
 * empty, `id` the turn's own id). `at` is epoch milliseconds.
 */
export const ANTIGRAVITY_LIVE_TIMES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS antigravity_live_times (
    id TEXT PRIMARY KEY NOT NULL,
    provider_session_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    ref TEXT NOT NULL DEFAULT '',
    at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_antigravity_live_times_session ON antigravity_live_times(provider_session_id, at);
CREATE INDEX IF NOT EXISTS idx_antigravity_live_times_at ON antigravity_live_times(at);
`;

/**
 * The last context usage agy reported per Antigravity session, so the
 * composer's context ring has it after a restart. agy reports usage only on
 * the ACP stream of a running agy process (`usage_update`, and a `usage` on
 * each prompt's result); nothing on disk that CloudCLI reads holds it.
 *
 * `used` is null until a `usage_update` has been seen (only prompt-result
 * tokens are known). `recorded_at` is when `used` was last reported (epoch
 * ms), which orders a history load's reading against a live turn's.
 */
export const ANTIGRAVITY_USAGE_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS antigravity_usage (
    provider_session_id TEXT PRIMARY KEY NOT NULL,
    used INTEGER,
    size INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    recorded_at INTEGER NOT NULL DEFAULT 0
);
`;

/**
 * Persistent custom-model library used by the Providers module.
 *
 * Only user-created models are stored here. Predefined models remain source-
 * controlled in each provider's `-models.provider.ts` adapter so they can be
 * updated without migrating application data. `model_id` is unique only within
 * a provider because different CLIs can accept the same identifier.
 *
 * `effort_values` (JSON array of level ids) and `effort_default` hold the
 * reasoning-effort levels the user declared for the model; both stay NULL when
 * none were declared. They sit after the timestamps so fresh installs match the
 * column order that `runMigrations` produces on upgraded databases.
 */
export const PROVIDER_MODELS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS provider_models (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL CHECK (provider IN ('claude', 'cursor', 'codex', 'opencode', 'antigravity')),
    model_id TEXT NOT NULL,
    model_name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    effort_values TEXT DEFAULT NULL,
    effort_default TEXT DEFAULT NULL,
    UNIQUE(provider, model_id)
);
`;

/**
 * Per-user application preferences that used to live in browser localStorage.
 *
 * One row per (user, key); `preference_value` is always a JSON document so a
 * key can hold a scalar (`"dark"`), a flag (`false`) or a whole settings blob
 * without the schema having to know which. Keeping them server-side is what
 * makes a preference follow the user from one device to another.
 */
export const USER_PREFERENCES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS user_preferences (
    user_id INTEGER NOT NULL,
    preference_key TEXT NOT NULL,
    preference_value TEXT NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, preference_key),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

/**
 * Unsent composer text and queued messages, per user and per chat scope.
 *
 * `draft_scope` is a session id, or `project:<projectId>` for a chat that has
 * not been sent yet and therefore has no session. Storing this server-side is
 * what lets a message typed on a laptop be finished on a phone.
 */
export const SESSION_DRAFTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_drafts (
    user_id INTEGER NOT NULL,
    draft_scope TEXT NOT NULL,
    draft_text TEXT NOT NULL DEFAULT '',
    queued_message TEXT,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, draft_scope),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

/**
 * Provider sessions an app session has moved off, and must never move back to.
 *
 * Editing a message on a provider that cannot resume a transcript partway
 * (Codex) is done by branching: the conversation is copied up to the edited
 * turn and the app session follows the copy. The original transcript is left
 * on disk untouched — nothing is deleted — but it is no longer the session's,
 * and the indexer would otherwise rediscover it on its next full scan and hand
 * the session back to the version the user edited away from.
 *
 * Clearing a session's context leaves a provider session behind the same way,
 * with one difference recorded in \`reason\`: that transcript is still part of
 * the conversation the user sees, only no longer part of what the model reads.
 */
export const SUPERSEDED_PROVIDER_SESSIONS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS superseded_provider_sessions (
    provider_session_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    session_id TEXT NOT NULL,
    -- The transcript the session left behind. Recorded because the session row
    -- stops pointing at it, and "delete this conversation from disk" has to
    -- reach every file the conversation ever lived in.
    jsonl_path TEXT,
    -- Why the session left it. 'edit' transcripts are a discarded version of
    -- the conversation and are never shown again; 'context_cleared' ones are
    -- earlier parts of the same conversation, still read back as its history.
    reason TEXT NOT NULL DEFAULT 'edit',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (provider_session_id, provider)
);
`;

/**
 * Saved prompts a user can reuse from the chat composer.
 *
 * `project_id` names the project the preset belongs to, or is NULL for a
 * "global" preset offered in every project. It references `projects` with
 * ON DELETE CASCADE, so permanently deleting a project (by any code path)
 * removes its presets while the user's global ones stay. Archiving a project
 * only flags its row, so its presets survive an archive/restore round trip.
 *
 * Timestamps are ISO-8601 UTC strings written by the repository (not
 * CURRENT_TIMESTAMP), so they sort as text and reach the client unchanged.
 * Created in `runMigrations` only, after the projects table has been repaired,
 * because the foreign key needs `projects.project_id` to be its primary key.
 */
export const PROMPT_PRESETS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS prompt_presets (
    id TEXT PRIMARY KEY NOT NULL,
    user_id INTEGER NOT NULL,
    project_id TEXT DEFAULT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_used_at TEXT DEFAULT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (project_id) REFERENCES projects(project_id) ON DELETE CASCADE
);
`;

/** Database initialization and migrations create the per-user session bookmarks. */
export const SESSION_PINS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_pins (
    pin_id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE ON UPDATE CASCADE,
    UNIQUE(user_id, session_id)
);
CREATE INDEX IF NOT EXISTS idx_session_pins_user_order ON session_pins(user_id, pin_id DESC);
`;

/**
 * Chat runs that are working right now, one row per app session.
 *
 * Every agent process is a child of the CloudCLI server, so a server restart
 * (an out-of-memory kill, an unattended upgrade, a manual restart) ends every
 * run for good. A row is written when a run starts and deleted when it
 * settles; the shutdown itself never deletes one. So any row still here when
 * the server boots is a run the restart cut off, and it holds what is needed
 * to start the session's turn again: its provider, working directory, user
 * and composer options. A Claude process held open past its turn for
 * background work keeps its row until that work is over.
 *
 * `resume_attempts` and `last_resumed_at` survive the upsert of the resumed
 * run itself: they are the crash-loop guard, which leaves a session stopped
 * when the server went down again soon after resuming it.
 *
 * Created in `runMigrations` only, after the sessions table repairs, because
 * the foreign key needs `sessions.session_id` as its primary key.
 */
export const IN_FLIGHT_RUNS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS in_flight_runs (
    session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE ON UPDATE CASCADE,
    -- The chat run registry's id of the run that wrote the row; a settle only
    -- deletes its own run's row, never a newer run's.
    run_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    project_path TEXT,
    -- NULL when the run had no signed-in user.
    user_id INTEGER,
    model TEXT,
    permission_mode TEXT,
    effort TEXT,
    -- The composer options the turn was sent with (JSON, attachments left out),
    -- so a resume runs the way the interrupted turn did.
    options TEXT NOT NULL DEFAULT '{}',
    -- ISO-8601 UTC, written by the repository.
    started_at TEXT NOT NULL,
    resume_attempts INTEGER NOT NULL DEFAULT 0,
    last_resumed_at TEXT DEFAULT NULL
);
`;

/**
 * Notices CloudCLI puts into a session's conversation itself, rather than
 * the agent: today, that the server restarted while the session was working,
 * and whether it was resumed. They are read back into the session's history
 * at their time (see the providers module's sessions service), since no
 * provider transcript can hold them.
 *
 * `detail` is JSON whose shape depends on `kind`. Timestamps are ISO-8601 UTC
 * strings written by the repository, so they compare with transcript times.
 */
export const SESSION_NOTICES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_notices (
    id TEXT PRIMARY KEY NOT NULL,
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE ON UPDATE CASCADE,
    kind TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_notices_session ON session_notices(session_id, created_at);
`;

export const INIT_SCHEMA_SQL = `
-- Initialize authentication database
PRAGMA foreign_keys = ON;

${USER_TABLE_SCHEMA_SQL}
-- Indexes for performance for user lookups
CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
CREATE INDEX IF NOT EXISTS idx_users_active ON users(is_active);

${API_KEYS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_api_keys_key ON api_keys(api_key);
CREATE INDEX IF NOT EXISTS idx_api_keys_user_id ON api_keys(user_id);
CREATE INDEX IF NOT EXISTS idx_api_keys_active ON api_keys(is_active);

${USER_CREDENTIALS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_user_credentials_user_id ON user_credentials(user_id);
CREATE INDEX IF NOT EXISTS idx_user_credentials_type ON user_credentials(credential_type);
CREATE INDEX IF NOT EXISTS idx_user_credentials_active ON user_credentials(is_active);

${USER_NOTIFICATION_PREFERENCES_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_user_notification_preferences_user_id ON user_notification_preferences(user_id);

${VAPID_KEYS_TABLE_SCHEMA_SQL}

${PUSH_SUBSCRIPTIONS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user_id ON push_subscriptions(user_id);

${NOTIFICATION_CHANNEL_ENDPOINTS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_notification_channel_endpoints_user_channel ON notification_channel_endpoints(user_id, channel);
CREATE INDEX IF NOT EXISTS idx_notification_channel_endpoints_enabled ON notification_channel_endpoints(enabled);

${PROJECTS_TABLE_SCHEMA_SQL}
-- NOTE: These indexes are created in migrations after legacy table-shape repairs.
-- Creating them here can fail on upgraded installs where projects lacks those columns.

${SESSIONS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_session_ids_lookup ON sessions(session_id);
-- NOTE: This index is created in migrations after sessions is rebuilt to include project_path.
-- Creating it here can fail on upgraded installs where the legacy sessions table has no project_path.

${LAST_SCANNED_AT_SQL}

${APP_CONFIG_TABLE_SCHEMA_SQL}

${PROVIDER_MODELS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_provider_models_provider_order
ON provider_models(provider, sort_order, id);

${USER_PREFERENCES_TABLE_SCHEMA_SQL}

${SESSION_DRAFTS_TABLE_SCHEMA_SQL}

${SUPERSEDED_PROVIDER_SESSIONS_TABLE_SCHEMA_SQL}

${ANTIGRAVITY_HISTORY_TIMES_TABLE_SCHEMA_SQL}

${ANTIGRAVITY_LIVE_TIMES_TABLE_SCHEMA_SQL}

${ANTIGRAVITY_USAGE_TABLE_SCHEMA_SQL}
`;
