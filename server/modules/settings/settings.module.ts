import {
  apiKeysDb,
  credentialsDb,
  notificationPreferencesDb,
  pushSubscriptionsDb,
  userPreferencesDb,
} from '@/modules/database/index.js';
import {
  createNotificationEvent,
  getPublicKey,
  notifyUserIfEnabled,
} from '@/modules/notifications/index.js';

import { createSettingsRouter } from './settings.routes.js';
import { createSettingsService } from './settings.service.js';

const settingsService = createSettingsService({
  apiKeys: {
    list: (userId) => apiKeysDb.getApiKeys(userId),
    create: (userId, keyName) => apiKeysDb.createApiKey(userId, keyName),
    remove: (userId, keyId) => apiKeysDb.deleteApiKey(userId, keyId),
    toggle: (userId, keyId, isActive) => apiKeysDb.toggleApiKey(userId, keyId, isActive),
  },
  credentials: {
    list: (userId, type) => credentialsDb.getCredentials(userId, type),
    create: (userId, name, type, value, description) =>
      credentialsDb.createCredential(userId, name, type, value, description),
    remove: (userId, credentialId) => credentialsDb.deleteCredential(userId, credentialId),
    toggle: (userId, credentialId, isActive) =>
      credentialsDb.toggleCredential(userId, credentialId, isActive),
  },
  notifications: {
    getPreferences: (userId) => notificationPreferencesDb.getPreferences(userId),
    updatePreferences: (userId, preferences) =>
      notificationPreferencesDb.updatePreferences(userId, preferences),
    createEnabledEvent: () => createNotificationEvent({
      provider: 'system', kind: 'info', code: 'push.enabled',
      meta: { message: 'Push notifications are now enabled!' }, severity: 'info',
    }),
    notifyUser: (userId, event) => notifyUserIfEnabled({ userId, event }),
  },
  pushSubscriptions: {
    save: (userId, endpoint, p256dh, auth) =>
      pushSubscriptionsDb.saveSubscription(userId, endpoint, p256dh, auth),
    remove: (endpoint) => pushSubscriptionsDb.removeSubscription(endpoint),
  },
  getVapidPublicKey: getPublicKey,
  preferences: {
    getPreferences: (userId) => userPreferencesDb.getPreferences(userId),
  },
});

/** Settings router assembled for the authenticated server mount. */
export const settingsRoutes = createSettingsRouter(settingsService);

/**
 * Whether the user has "Show these sessions in VS Code" on. Used by the
 * providers module's Claude runtime, which reads it as each run starts.
 */
export function isVsCodeSessionListingEnabled(userId: string | number | null | undefined): boolean {
  return settingsService.isVsCodeSessionListingEnabled(userId);
}

/**
 * Whether the user has "Combine queued messages" on (the default). Used by the
 * scheduled-messages module's dispatcher to decide whether a session's queued
 * follow-ups go as one turn or one turn each.
 */
export function isQueuedMessageCombiningEnabled(userId: number): boolean {
  return settingsService.isQueuedMessageCombiningEnabled(userId);
}

/**
 * Whether the user has "Resume interrupted sessions after a restart" on (the
 * default). Used by the run-recovery module at boot to decide whether a
 * session the restart cut off is started again or only told what happened.
 */
export function isInterruptedSessionResumeEnabled(userId: number | null): boolean {
  return settingsService.isInterruptedSessionResumeEnabled(userId);
}
