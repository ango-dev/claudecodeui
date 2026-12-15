export { WS_OPEN_STATE, connectedClients, broadcastToConnectedClients } from './services/websocket-state.service.js';
export { createWebSocketServer } from './services/websocket-server.service.js';
export { chatRunRegistry, onRunSettled } from './services/chat-run-registry.service.js';
// Consumed by the providers module's sessions watcher, which announces the
// sessions it (re)indexed from disk through the same builder the chat gateway
// uses, so both paths put the identical delta on the wire.
export { broadcastSessionUpserted, broadcastSessionUpsertedBatch } from './services/session-upsert-broadcast.service.js';
// runDetachedChatTurn: used by the scheduled-messages module to run a turn
// from a timer, with no socket to stream to or report errors on.
export { runDetachedChatTurn } from './services/chat-websocket.service.js';
// checkSendStopsBackgroundWork: used by the scheduled-messages dispatcher (a
// queued turn waits rather than stop background work) and by the providers
// module's send-check route (the composer asks before sending). Both get the
// same answer the real chat.send would act on.
export { checkSendStopsBackgroundWork } from './services/chat-websocket.service.js';
// stopSessionTurn + stopSessionBackgroundTask: used by the providers module's
// session stop routes, which plugin UIs reach as `stopSession` and
// `stopBackgroundTask`; they stop a turn or task exactly as the chat's Stop
// button (`chat.abort`) and the background-tasks strip's ✕ (`chat.stop-task`) do.
export { stopSessionBackgroundTask, stopSessionTurn } from './services/chat-websocket.service.js';
// onChatTurnLifecycle: used by the run-recovery module to record every chat
// turn in flight (all providers, every way a turn starts) and forget it when
// the turn settles, so a server restart can tell which sessions it cut off.
export { onChatTurnLifecycle } from './services/chat-websocket.service.js';
export type { ProviderRuntimeGateway } from './services/chat-websocket.service.js';
