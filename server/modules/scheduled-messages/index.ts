// The HTTP surface for scheduling a message to a session, mounted by the app.
export { default as scheduledMessagesRoutes } from './scheduled-messages.routes.js';

// The HTTP surface for repeating chats, and chats to be started later, mounted by the app.
export { default as chatSchedulesRoutes } from './chat-schedules.routes.js';

// The timer that sends them, started and stopped with the server.
export {
  initializeScheduledMessageDispatcher,
  closeScheduledMessageDispatcher,
} from './services/scheduled-message-dispatcher.service.js';

// Sends a session's queue at once; the user module calls it when a message is queued.
export { requestQueuedMessageDispatch } from './services/scheduled-message-dispatcher.service.js';
