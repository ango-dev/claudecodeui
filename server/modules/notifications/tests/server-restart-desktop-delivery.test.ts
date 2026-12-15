import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  closeConnection,
  initializeDatabase,
  notificationPreferencesDb,
  userDb,
} from '@/modules/database/index.js';
import {
  createNotificationEvent,
  notifyServerRestarted,
  notifyUserIfEnabled,
  registerDesktopNotificationClient,
  unregisterDesktopNotificationClient,
} from '@/modules/notifications/index.js';
import { clearHeldDesktopNotifications } from '@/modules/notifications/services/desktop-notification-clients.service.js';

/**
 * The restart notification goes out about a second after boot when nothing
 * was resumed, before desktop apps have come back from their reconnect
 * backoff (up to 30 s between attempts). The desktop channel keeps it for two
 * minutes and hands it to each app as it registers, once per device. The
 * clock is mocked; nothing waits in real time.
 */

const BOOT = Date.UTC(2026, 11, 15, 3, 0);

type DesktopApp = { socket: { readyState: number; OPEN: number; send(raw: string): void; close(): void }; bodies: string[] };

/** A desktop app connection that records the notifications it is shown. */
function createDesktopApp(): DesktopApp {
  const bodies: string[] = [];
  return {
    bodies,
    socket: {
      readyState: 1,
      OPEN: 1,
      send(raw: string) {
        bodies.push((JSON.parse(raw) as { payload: { body: string } }).payload.body);
      },
      close() {},
    },
  };
}

test('a desktop app that reconnects after the restart notification went out still gets it, once', { concurrency: false }, async (t) => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'restart-desktop-delivery-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(temporaryDirectory, 'auth.db');
  await initializeDatabase();
  const apps: DesktopApp[] = [];
  const connect = (deviceId: string, app = createDesktopApp()) => {
    apps.push(app);
    registerDesktopNotificationClient({ userId, deviceId, ws: app.socket as never });
    return app;
  };

  const userId = Number(userDb.createUser('restarted', 'hash').id);
  try {
    notificationPreferencesDb.updatePreferences(userId, {
      ...notificationPreferencesDb.getPreferences(userId),
      channels: { inApp: false, webPush: false, desktop: true, sound: false },
    });
    t.mock.timers.enable({ apis: ['Date'], now: BOOT });

    // One app happened to be connected already: it is told at once.
    const online = connect('desk-online');
    notifyServerRestarted({
      userId,
      resumedCount: 0,
      notResumed: [{ sessionId: 's1', sessionName: 'Nightly build', reason: 'disabled' }],
    });
    assert.equal(online.bodies.length, 1, 'sent at once, not after a delay');
    assert.match(online.bodies[0], /CloudCLI restarted/);

    // An ordinary notification sent meanwhile is not kept for late apps.
    notifyUserIfEnabled({
      userId,
      event: createNotificationEvent({ provider: 'claude', sessionId: null, kind: 'stop', code: 'run.stopped', meta: { stopReason: 'completed' } }),
    });
    assert.equal(online.bodies.length, 2);

    // The app that was still in its reconnect backoff comes back 25 s later.
    t.mock.timers.tick(25_000);
    const late = connect('desk-late');
    assert.deepEqual(late.bodies, [online.bodies[0]]);

    // Reconnecting again, or the app that had it live reconnecting, repeats nothing.
    t.mock.timers.tick(5_000);
    const lateAgain = connect('desk-late');
    const onlineAgain = connect('desk-online');
    assert.deepEqual(lateAgain.bodies, []);
    assert.deepEqual(onlineAgain.bodies, []);

    // A slow app inside the two minutes still gets it; one past them does not.
    t.mock.timers.tick(119_000 - 30_000);
    assert.equal(connect('desk-slow').bodies.length, 1);
    t.mock.timers.tick(2_000);
    assert.deepEqual(connect('desk-gone-long').bodies, []);
  } finally {
    for (const app of apps) {
      unregisterDesktopNotificationClient(app.socket as never);
    }
    clearHeldDesktopNotifications();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});
