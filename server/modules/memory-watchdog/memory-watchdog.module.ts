import { setTimeout as sleep } from 'node:timers/promises';

import {
  sessionDraftsDb,
  sessionsDb,
  userDb,
  userPreferencesDb,
} from '@/modules/database/index.js';
import { createSessionMessageDelivery } from '@/modules/memory-watchdog/memory-watchdog.delivery.js';
import { createMemoryWatchdogRouter } from '@/modules/memory-watchdog/memory-watchdog.routes.js';
import { createMemoryWatchdog } from '@/modules/memory-watchdog/memory-watchdog.service.js';
import {
  resolveMemoryWatchdogSettings,
  saveMemoryWatchdogSettings,
} from '@/modules/memory-watchdog/memory-watchdog.settings.js';
import { notifyMemoryWatchdogEvent } from '@/modules/notifications/index.js';
import { requestQueuedMessageDispatch } from '@/modules/scheduled-messages/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';

/** The single CloudCLI user of a self-hosted install, who owns every session. */
function readOwnerUserId(): number | null {
  const id = Number(userDb.getFirstUser()?.id);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/** The server's watchdog, between initialize and close. */
let watchdog: ReturnType<typeof createMemoryWatchdog> | null = null;
/** Read on each tick; refreshed when Settings saves, so a change applies on the next tick. */
let cachedSettings: ReturnType<typeof resolveMemoryWatchdogSettings> | null = null;

function readSettingsView(): ReturnType<typeof resolveMemoryWatchdogSettings> {
  cachedSettings ??= resolveMemoryWatchdogSettings();
  return cachedSettings;
}

/**
 * Starts the server's memory watchdog (a no-op without Linux `/proc`). The
 * runtime is the one chat turns run on: a warning is steered into a running
 * turn through it.
 *
 * Used by the server entrypoint once it is listening.
 */
export function initializeMemoryWatchdog(runtime: Pick<ProviderRuntimeGateway, 'steer'>): void {
  if (watchdog) {
    return;
  }
  const deliverToSession = createSessionMessageDelivery({
    getSession: (sessionId) => sessionsDb.getSessionById(sessionId),
    getRunningRun: (sessionId) => {
      const run = chatRunRegistry.getRun(sessionId);
      return run && run.status === 'running' ? { provider: run.provider, userId: run.writer.userId } : null;
    },
    steer: (provider, sessionId, text, options) => runtime.steer(provider, sessionId, text, options),
    getOwnerUserId: readOwnerUserId,
    readUserPreferences: (userId) => userPreferencesDb.getPreferences(userId),
    appendQueuedMessage: (userId, sessionId, message, maxLength) => (
      sessionDraftsDb.appendQueuedMessage(userId, sessionId, message, maxLength)
    ),
    requestQueuedMessageDispatch,
  });

  watchdog = createMemoryWatchdog({
    procRoot: '/proc',
    uid: typeof process.getuid === 'function' ? process.getuid() : -1,
    serverPid: process.pid,
    readSettings: () => readSettingsView().settings,
    isKnownSession: (sessionId) => sessionsDb.getSessionById(sessionId) !== null,
    deliverToSession,
    notifyUser: (notification) => {
      const userId = readOwnerUserId();
      if (userId === null) {
        return;
      }
      // The session's agent names the notification ("Claude: ..."); without a session it is the system's.
      const provider = notification.sessionId
        ? sessionsDb.getSessionById(notification.sessionId)?.provider ?? 'system'
        : 'system';
      notifyMemoryWatchdogEvent({
        userId,
        kind: notification.kind,
        provider,
        sessionId: notification.sessionId,
        message: notification.text,
        availablePercent: notification.availablePercent,
        processBytes: notification.processBytes,
        pid: notification.pid,
      });
    },
    sendSignal: (pid, signal) => {
      process.kill(pid, signal);
    },
    sleep: (ms) => sleep(ms).then(() => undefined),
    now: () => Date.now(),
  });
  watchdog.start();
}

/** Stops the watchdog's timer. Used by the server entrypoint on shutdown. */
export function closeMemoryWatchdog(): void {
  watchdog?.stop();
  watchdog = null;
}

/** Settings endpoints, mounted by the server entrypoint under `/api/memory-watchdog`. */
export const memoryWatchdogRoutes = createMemoryWatchdogRouter({
  getState: () => {
    const { settings, overridden } = readSettingsView();
    return {
      settings,
      overridden,
      status: watchdog?.getStatus() ?? { supported: false, running: false },
    };
  },
  saveSettings: (input) => {
    saveMemoryWatchdogSettings(input);
    cachedSettings = resolveMemoryWatchdogSettings();
  },
});
