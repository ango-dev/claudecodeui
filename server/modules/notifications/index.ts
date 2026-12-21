export {
  // Used by notification tests and delivery workflows to create channel payloads.
  buildNotificationPayload,
  // Used by provider runtimes and Settings to create normalized notification events.
  createNotificationEvent,
  // Used by provider runtimes and Settings to deliver events through enabled channels.
  notifyUserIfEnabled,
  // Used by provider runtimes and the WebSocket chat gateway to report failed agent runs.
  notifyRunFailed,
  // Used by provider runtimes to report stopped or completed agent runs.
  notifyRunStopped,
  // Used by provider runtimes to report background work that finished after its turn ended.
  notifyBackgroundWorkCompleted,
  // Used by the run-recovery module to tell each user, once after startup,
  // which of their sessions a restart interrupted and which were resumed.
  notifyServerRestarted,
  // Used by the memory-watchdog module to tell the user it warned a session or stopped a process.
  notifyMemoryWatchdogEvent,
  // Used by the server composition root to tell run lifecycle notifications
  // which chat run they belong to, so they dedupe per run, not per session.
  setNotificationRunResolver,
  // Used by the server composition root to hand the Discord channel what a
  // finished run last said (its reply, or the error it ended with).
  setNotificationReplyResolver,
} from '@/modules/notifications/services/notification-orchestrator.service.js';
export {
  registerDesktopNotificationClient,
  sendDesktopNotification,
  unregisterDesktopNotificationClient,
} from '@/modules/notifications/services/desktop-notification-clients.service.js';
export { handleDesktopNotificationsConnection } from '@/modules/notifications/websocket/desktop-notifications-websocket.service.js';
// getPublicKey: used by Settings to expose the Web Push subscription key.
export { getPublicKey } from './vapid-keys.service.js';
// configureWebPush: used by the server entrypoint during notification startup.
export { configureWebPush } from './vapid-keys.service.js';
