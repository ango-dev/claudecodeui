import type { WebSocket } from 'ws';

import { notificationChannelEndpointsDb } from '@/modules/database/index.js';

const DESKTOP_CHANNEL = 'desktop';

const clientsByUserId = new Map<number, Map<string, WebSocket>>();
const clientBySocket = new WeakMap<WebSocket, { userId: number; endpointId: string }>();

/**
 * A notification kept for desktop apps that connect after it was sent: the
 * message as sent, when it stops being worth showing, and the devices that
 * already have it (so a device that had it live, or reconnects twice, gets it
 * once).
 */
type HeldDesktopNotification = {
  message: string;
  expiresAt: number;
  deliveredEndpointIds: Set<string>;
};

// Notifications sent with `holdForLateClientsMs`, per user, so a desktop app
// that reconnects shortly after still shows them. It exists for events that
// fire while desktop apps are typically disconnected (the restart notice goes
// out seconds after the server starts, before their reconnect backoff brings
// them back). Entries are dropped lazily once expired.
const heldNotificationsByUserId = new Map<number, HeldDesktopNotification[]>();

function normalizeUserId(userId: unknown): number | null {
  const numeric = Number(userId);
  return Number.isInteger(numeric) && numeric > 0 ? numeric : null;
}

function normalizeEndpointId(endpointId: unknown): string {
  if (typeof endpointId !== 'string') return '';
  return endpointId.trim();
}

function getUserClients(userId: unknown, create = false): Map<string, WebSocket> | null {
  const normalizedUserId = normalizeUserId(userId);
  if (!normalizedUserId) return null;
  let clients = clientsByUserId.get(normalizedUserId);
  if (!clients && create) {
    clients = new Map();
    clientsByUserId.set(normalizedUserId, clients);
  }
  return clients || null;
}

export function registerDesktopNotificationClient({
  userId,
  deviceId,
  label = null,
  platform = null,
  appVersion = null,
  ws,
}: {
  userId: number;
  deviceId: string;
  label?: string | null;
  platform?: string | null;
  appVersion?: string | null;
  ws: WebSocket;
}) {
  const normalizedUserId = normalizeUserId(userId);
  const endpointId = normalizeEndpointId(deviceId);
  if (!normalizedUserId || !endpointId) {
    return false;
  }

  const endpoint = notificationChannelEndpointsDb.upsertEndpoint({
    userId: normalizedUserId,
    channel: DESKTOP_CHANNEL,
    endpointId,
    label,
    metadata: { platform, appVersion },
    enabled: true,
  });

  const clients = getUserClients(normalizedUserId, true)!;
  const previous = clients.get(endpointId);
  if (previous && previous !== ws && previous.readyState === previous.OPEN) {
    previous.close(4000, 'Device reconnected');
  }

  clients.set(endpointId, ws);
  clientBySocket.set(ws, { userId: normalizedUserId, endpointId });
  deliverHeldNotifications(normalizedUserId, endpointId, ws);
  return endpoint;
}

/** The user's held notifications that have not expired; forgets the rest. */
function readLiveHeldNotifications(userId: number, now: number): HeldDesktopNotification[] {
  const held = (heldNotificationsByUserId.get(userId) ?? []).filter((entry) => entry.expiresAt > now);
  if (held.length > 0) {
    heldNotificationsByUserId.set(userId, held);
  } else {
    heldNotificationsByUserId.delete(userId);
  }
  return held;
}

/**
 * Sends a device that just registered the held notifications it has not had,
 * if it is enabled for notifications (the same check a live send makes).
 */
function deliverHeldNotifications(userId: number, endpointId: string, ws: WebSocket): void {
  const held = readLiveHeldNotifications(userId, Date.now())
    .filter((entry) => !entry.deliveredEndpointIds.has(endpointId));
  if (held.length === 0) return;

  const enabled = notificationChannelEndpointsDb
    .getEnabledEndpoints(userId, DESKTOP_CHANNEL)
    .some((endpoint) => endpoint.endpoint_id === endpointId);
  if (!enabled || ws.readyState !== ws.OPEN) return;

  for (const entry of held) {
    try {
      ws.send(entry.message);
      entry.deliveredEndpointIds.add(endpointId);
      notificationChannelEndpointsDb.touchEndpoint(userId, DESKTOP_CHANNEL, endpointId);
    } catch {
      // Left undelivered; the device's next registration tries again.
      return;
    }
  }
}

/**
 * Drops every held notification. Used by the notification tests, whose users
 * share ids across isolated databases.
 */
export function clearHeldDesktopNotifications(): void {
  heldNotificationsByUserId.clear();
}

export function unregisterDesktopNotificationClient(ws: WebSocket): void {
  const registration = clientBySocket.get(ws);
  if (!registration) return;

  const clients = getUserClients(registration.userId);
  if (clients?.get(registration.endpointId) === ws) {
    clients.delete(registration.endpointId);
    if (clients.size === 0) {
      clientsByUserId.delete(registration.userId);
    }
  }
  clientBySocket.delete(ws);
}

/**
 * Sends a notification to the user's connected desktop apps. With
 * `holdForLateClientsMs`, it is also kept that long for desktop apps that
 * register afterwards (each device gets it once). Used by the notification
 * orchestrator's desktop channel.
 */
export function sendDesktopNotification(
  userId: unknown,
  payload: unknown,
  { holdForLateClientsMs = 0 }: { holdForLateClientsMs?: number } = {},
): { attempted: number; sent: number } {
  const normalizedUserId = normalizeUserId(userId);
  if (!normalizedUserId) return { attempted: 0, sent: 0 };

  const message = JSON.stringify({
    type: 'notification',
    id: typeof (payload as any)?.data?.tag === 'string' ? (payload as any).data.tag : `${Date.now()}`,
    payload,
  });

  // Held before the send, so the devices it reaches now are recorded on it.
  let held: HeldDesktopNotification | null = null;
  if (holdForLateClientsMs > 0) {
    const now = Date.now();
    held = { message, expiresAt: now + holdForLateClientsMs, deliveredEndpointIds: new Set() };
    heldNotificationsByUserId.set(normalizedUserId, [...readLiveHeldNotifications(normalizedUserId, now), held]);
  }

  const clients = getUserClients(normalizedUserId);
  if (!clients?.size) return { attempted: 0, sent: 0 };

  const enabledEndpointIds = new Set(
    notificationChannelEndpointsDb
      .getEnabledEndpoints(normalizedUserId, DESKTOP_CHANNEL)
      .map((endpoint) => endpoint.endpoint_id)
  );

  let attempted = 0;
  let sent = 0;
  for (const [endpointId, ws] of clients.entries()) {
    if (!enabledEndpointIds.has(endpointId)) continue;
    attempted += 1;
    if (ws.readyState !== ws.OPEN) {
      unregisterDesktopNotificationClient(ws);
      continue;
    }
    try {
      ws.send(message);
      held?.deliveredEndpointIds.add(endpointId);
      notificationChannelEndpointsDb.touchEndpoint(normalizedUserId, DESKTOP_CHANNEL, endpointId);
      sent += 1;
    } catch {
      unregisterDesktopNotificationClient(ws);
    }
  }

  return { attempted, sent };
}
