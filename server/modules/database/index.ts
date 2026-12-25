export { initializeDatabase } from '@/modules/database/init-db.js';
export { closeConnection, getConnection, getDatabasePath } from '@/modules/database/connection.js';
// antigravityHistoryTimesDb: used by the Antigravity sessions provider to keep each history row's first time.
export { antigravityHistoryTimesDb } from '@/modules/database/repositories/antigravity-history-times.db.js';
// antigravityLiveTimesDb: used by the Antigravity history stamping to keep what a turn showed live across a restart.
export { antigravityLiveTimesDb } from '@/modules/database/repositories/antigravity-live-times.db.js';
// antigravityUsageDb: used by the Antigravity usage store to keep each session's last context usage across a restart.
export { antigravityUsageDb } from '@/modules/database/repositories/antigravity-usage.db.js';
export { apiKeysDb } from '@/modules/database/repositories/api-keys.js';
export { appConfigDb } from '@/modules/database/repositories/app-config.js';
export { credentialsDb } from '@/modules/database/repositories/credentials.js';
export { githubTokensDb } from '@/modules/database/repositories/github-tokens.js';
export { notificationChannelEndpointsDb } from '@/modules/database/repositories/notification-channel-endpoints.js';
export { notificationPreferencesDb } from '@/modules/database/repositories/notification-preferences.js';
// providerModelsDb: used by Providers to persist user-managed custom model rows.
export { providerModelsDb } from '@/modules/database/repositories/provider-models.js';
// projectsDb: used by Projects, Worktrees, Git, WebSocket, and notification modules to persist and resolve project records.
export { projectsDb } from '@/modules/database/repositories/projects.db.js';
// promptPresetsDb: used by the Prompt Presets module to store each user's saved composer prompts.
export { promptPresetsDb } from '@/modules/database/repositories/prompt-presets.db.js';
export { pushSubscriptionsDb } from '@/modules/database/repositories/push-subscriptions.js';
export { scanStateDb } from '@/modules/database/repositories/scan-state.db.js';
// sessionDraftsDb: used by User for drafts and Scheduled Messages for server-owned queued turns.
export { sessionDraftsDb } from '@/modules/database/repositories/session-drafts.db.js';
export type {
  QueuedSessionMessageRecord,
  SessionDraftRecord,
} from '@/modules/database/repositories/session-drafts.db.js';
// inFlightRunsDb: used by Run Recovery to record working runs and find the ones a restart cut off,
// and by Providers to forget a session's row when the session is deleted or its context cleared.
export { inFlightRunsDb } from '@/modules/database/repositories/in-flight-runs.db.js';
export type { InFlightRunRow } from '@/modules/database/repositories/in-flight-runs.db.js';
// sessionNoticesDb: used by Run Recovery to post restart notices, and by Providers to post background-wait notices and read every notice into history.
export { sessionNoticesDb } from '@/modules/database/repositories/session-notices.db.js';
export { sessionsDb } from '@/modules/database/repositories/sessions.db.js';
export { sessionPinsDb } from '@/modules/database/repositories/session-pins.db.js';
export { userDb } from '@/modules/database/repositories/users.js';
// userPreferencesDb: used by the User module to persist the settings that used to live in browser localStorage.
export { userPreferencesDb } from '@/modules/database/repositories/user-preferences.db.js';
export { vapidKeysDb } from '@/modules/database/repositories/vapid-keys.js';
export { scheduledMessagesDb } from './repositories/scheduled-messages.db.js';
export type { ScheduledMessageRow, ScheduledMessageStatus } from './repositories/scheduled-messages.db.js';
// chatSchedulesDb: used by Scheduled Messages to store repeating chats and one-time chats still to be started.
export { chatSchedulesDb } from './repositories/chat-schedules.db.js';
export type { ChatScheduleRow, ChatScheduleValues } from './repositories/chat-schedules.db.js';
