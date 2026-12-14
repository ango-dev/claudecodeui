import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { projectsDb } from '@/modules/database/repositories/projects.db.js';
import { sessionPinsDb } from '@/modules/database/repositories/session-pins.db.js';
import { userDb } from '@/modules/database/index.js';
import { sessionsDb } from '@/modules/database/repositories/sessions.db.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'sessions-db-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('session archive queries hide archived rows from active project views', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('session-active', 'claude', '/workspace/demo-project', 'Active Session');
    sessionsDb.createSession('session-archived', 'claude', '/workspace/demo-project', 'Archived Session');
    sessionsDb.updateSessionIsArchived('session-archived', true);

    const activeSessions = sessionsDb.getAllSessions();
    const archivedSessions = sessionsDb.getArchivedSessions();
    const activeProjectSessions = sessionsDb.getSessionsByProjectPath('/workspace/demo-project');
    const allProjectSessions = sessionsDb.getSessionsByProjectPathIncludingArchived('/workspace/demo-project');

    assert.deepEqual(activeSessions.map((session) => session.session_id), ['session-active']);
    assert.deepEqual(archivedSessions.map((session) => session.session_id), ['session-archived']);
    assert.deepEqual(activeProjectSessions.map((session) => session.session_id), ['session-active']);
    assert.deepEqual(
      allProjectSessions.map((session) => session.session_id).sort(),
      ['session-active', 'session-archived'],
    );
    assert.equal(sessionsDb.countSessionsByProjectPath('/workspace/demo-project'), 1);
  });
});

test('rows of turned-off agents (Cursor, OpenCode) stay in the table but out of every list and count', async () => {
  await withIsolatedDatabase(() => {
    const project = '/workspace/three-agents';
    for (const provider of ['claude', 'codex', 'antigravity', 'cursor', 'opencode']) {
      sessionsDb.createSession(`${provider}-live`, provider, project, `${provider} live`, undefined, undefined, `/tmp/${provider}-live.jsonl`);
      sessionsDb.createSession(`${provider}-archived`, provider, project, `${provider} archived`);
      sessionsDb.updateSessionIsArchived(`${provider}-archived`, true);
    }
    const enabledLive = ['antigravity-live', 'claude-live', 'codex-live'];
    const ids = (rows: Array<{ session_id: string }>) => rows.map((row) => row.session_id).sort();

    assert.deepEqual(ids(sessionsDb.getAllSessions()), enabledLive);
    assert.deepEqual(ids(sessionsDb.getSessionsByProjectPath(project)), enabledLive);
    assert.deepEqual(ids(sessionsDb.getSessionsByProjectPathPage(project, 10, 0)), enabledLive);
    assert.equal(sessionsDb.countSessionsByProjectPath(project), 3);
    assert.deepEqual(ids(sessionsDb.getArchivedSessions()), ['antigravity-archived', 'claude-archived', 'codex-archived']);
    assert.equal(sessionsDb.getSessionsByProjectPathIncludingArchived(project).length, 6);
    assert.deepEqual(ids(sessionsDb.getSessionsWithTranscriptPath()), enabledLive);

    const recent = sessionsDb.getRecentSessionsPage(10, 0);
    assert.deepEqual(ids(recent.sessions), enabledLive);
    assert.equal(recent.total, 3);

    // A pin made before the agent was turned off no longer lists its session.
    const userId = Number(userDb.createUser('pin-owner', 'unused-test-hash').id);
    sessionPinsDb.setPinned(userId, 'claude-live', true);
    sessionPinsDb.setPinned(userId, 'cursor-live', true);
    assert.deepEqual(sessionPinsDb.list(userId).map((pin) => pin.session_id), ['claude-live']);

    // Hidden, not deleted: the rows are still there for a direct lookup.
    assert.equal(sessionsDb.getSessionById('cursor-live')?.provider, 'cursor');
    assert.equal(sessionsDb.getSessionById('opencode-archived')?.provider, 'opencode');
  });
});

test('createSession reactivates archived rows when the session becomes active again', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('session-reused', 'claude', '/workspace/demo-project', 'First Name');
    sessionsDb.updateSessionIsArchived('session-reused', true);

    sessionsDb.createSession('session-reused', 'claude', '/workspace/demo-project', 'Updated Name');

    const activeSessions = sessionsDb.getAllSessions();
    const archivedSessions = sessionsDb.getArchivedSessions();
    const restoredSession = sessionsDb.getSessionById('session-reused');

    assert.equal(activeSessions.length, 1);
    assert.equal(activeSessions[0]?.session_id, 'session-reused');
    assert.equal(activeSessions[0]?.custom_name, 'Updated Name');
    assert.equal(archivedSessions.length, 0);
    assert.equal(restoredSession?.isArchived, 0);
  });
});

test("createSession leaves an archived row archived when the transcript has not changed", async () => {
  await withIsolatedDatabase(() => {
    const createdAt = "2026-07-18T09:00:00.000Z";
    const updatedAt = "2026-07-18T10:00:00.000Z";
    const jsonlPath = "/transcripts/session-untouched.jsonl";

    sessionsDb.createSession("session-untouched", "claude", "/workspace/demo-project", "A Name", createdAt, updatedAt, jsonlPath);
    sessionsDb.updateSessionIsArchived("session-untouched", true);

    // A full rescan re-indexes every transcript created since the last scan,
    // changed or not, and hands over the timestamps the file still carries.
    sessionsDb.createSession("session-untouched", "claude", "/workspace/demo-project", "A Name", createdAt, updatedAt, jsonlPath);

    assert.equal(sessionsDb.getSessionById("session-untouched")?.isArchived, 1);
    assert.equal(sessionsDb.getArchivedSessions().length, 1);
    assert.equal(sessionsDb.getAllSessions().length, 0);

    // Actually writing to the session again still brings it back.
    sessionsDb.createSession("session-untouched", "claude", "/workspace/demo-project", "A Name", createdAt, "2026-07-18T11:00:00.000Z", jsonlPath);

    assert.equal(sessionsDb.getSessionById("session-untouched")?.isArchived, 0);
  });
});

test("the upsert path counts an omitted timestamp as activity", async () => {
  await withIsolatedDatabase(() => {
    // An app-created row carries no provider id, so indexing it takes the
    // INSERT ... ON CONFLICT branch rather than the UPDATE above. Its
    // updated_at is CURRENT_TIMESTAMP, which resolves to whole seconds, so a
    // call in the same second is not *newer* -- the omitted timestamp itself
    // has to be what reactivates the row.
    sessionsDb.createAppSession("session-legacy", "claude", "/workspace/demo-project");
    sessionsDb.updateSessionIsArchived("session-legacy", true);

    sessionsDb.createSession("session-legacy", "claude", "/workspace/demo-project", "Indexed Name");

    assert.equal(sessionsDb.getSessionById("session-legacy")?.isArchived, 0);
  });
});

test("the upsert path leaves an archived row alone for a transcript older than it", async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession("session-stale", "claude", "/workspace/demo-project");
    sessionsDb.updateSessionIsArchived("session-stale", true);

    sessionsDb.createSession("session-stale", "claude", "/workspace/demo-project", "Indexed Name", "2026-07-18T09:00:00.000Z", "2026-07-18T10:00:00.000Z", "/transcripts/session-stale.jsonl");

    assert.equal(sessionsDb.getSessionById("session-stale")?.isArchived, 1);
  });
});


test('repository reads normalize SQLite UTC timestamps to ISO strings', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('session-timezone', 'claude', '/workspace/demo-project');

    const row = sessionsDb.getSessionById('session-timezone');
    assert.ok(row?.created_at.endsWith('Z'));
    assert.ok(row?.updated_at.endsWith('Z'));
    assert.match(row?.created_at ?? '', /^\d{4}-\d{2}-\d{2}T/);
    assert.match(row?.updated_at ?? '', /^\d{4}-\d{2}-\d{2}T/);
  });
});

test('recent sessions are globally ordered, paginated, and limited to visible conversations', async () => {
  await withIsolatedDatabase(() => {
    const fixtures: Array<Parameters<typeof sessionsDb.createSession>> = [
      ['session-oldest', 'claude', '/workspace/project-a', 'Oldest', '2026-07-18T09:00:00.000Z', '2026-07-18T10:00:00.000Z'],
      ['session-newest', 'codex', '/workspace/project-b', 'Newest', '2026-07-18T11:00:00.000Z', '2026-07-18T12:00:00.900Z'],
      ['session-same-second', 'claude', '/workspace/project-a', 'Same second, slightly older', '2026-07-18T12:00:00.000Z', '2026-07-18T12:00:00.100Z'],
      ['session-middle', 'claude', '/workspace/project-a', 'Middle', '2026-07-18T10:00:00.000Z', '2026-07-18T11:00:00.000Z'],
      ['session-archived', 'claude', '/workspace/project-a', 'Archived session', '2026-07-18T13:00:00.000Z', '2026-07-18T13:00:00.000Z'],
      ['session-hidden-project', 'claude', '/workspace/project-hidden', 'Archived project session', '2026-07-18T14:00:00.000Z', '2026-07-18T14:00:00.000Z'],
    ];
    fixtures.forEach((fixture) => sessionsDb.createSession(...fixture));

    sessionsDb.updateSessionIsArchived('session-archived', true);
    projectsDb.updateProjectIsArchived('/workspace/project-hidden', true);

    const firstPage = sessionsDb.getRecentSessionsPage(2, 0);
    const secondPage = sessionsDb.getRecentSessionsPage(2, 2);

    assert.equal(firstPage.total, 4);
    assert.deepEqual(
      firstPage.sessions.map((session) => session.session_id),
      ['session-newest', 'session-same-second'],
    );
    assert.equal(secondPage.total, 4);
    assert.deepEqual(
      secondPage.sessions.map((session) => session.session_id),
      ['session-middle', 'session-oldest'],
    );
  });
});

test('getLatestProjectSelection reads the newest session of that provider in the project', async () => {
  await withIsolatedDatabase(() => {
    const project = '/workspace/demo-project';
    sessionsDb.createSession('session-old', 'claude', project, 'Old', '2026-07-18T09:00:00.000Z', '2026-07-18T09:00:00.000Z');
    sessionsDb.createSession('session-new', 'claude', project, 'New', '2026-07-18T10:00:00.000Z', '2026-07-18T10:00:00.000Z');
    sessionsDb.createSession('session-codex', 'codex', project, 'Codex', '2026-07-18T11:00:00.000Z', '2026-07-18T11:00:00.000Z');
    sessionsDb.createSession('session-other', 'claude', '/workspace/other', 'Other', '2026-07-18T12:00:00.000Z', '2026-07-18T12:00:00.000Z');
    sessionsDb.setSessionModel('session-old', 'sonnet');
    sessionsDb.setSessionModel('session-new', 'opus');
    sessionsDb.setSessionEffort('session-new', 'high');
    sessionsDb.setSessionPermissionMode('session-new', 'acceptEdits');
    sessionsDb.setSessionModel('session-codex', 'gpt-5.4');
    sessionsDb.setSessionModel('session-other', 'haiku');

    assert.deepEqual({ ...sessionsDb.getLatestProjectSelection(project, 'claude') }, {
      model: 'opus',
      effort: 'high',
      permission_mode: 'acceptEdits',
    });
    assert.equal(sessionsDb.getLatestProjectSelection(project, 'cursor'), null);

    sessionsDb.updateSessionIsArchived('session-new', true);
    assert.equal(sessionsDb.getLatestProjectSelection(project, 'claude')?.model, 'sonnet');
  });
});

test('a fork keeps the permission mode of the session it was branched from', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createForkedSession({
      sessionId: 'fork', provider: 'claude', projectPath: '/workspace/demo-project', customName: 'Fork',
      providerSessionId: 'native-fork', jsonlPath: '/transcripts/fork.jsonl', forkedFromSessionId: 'source',
      model: 'opus', effort: 'high', permissionMode: 'plan',
    });
    assert.equal(sessionsDb.getSessionById('fork')?.permission_mode, 'plan');
  });
});

test('a session name counts as user-set only while it is the name the user typed', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('named', 'claude', '/workspace/names', 'First words of the prompt');
    assert.equal(sessionsDb.getUserSetSessionName('named'), null);

    sessionsDb.updateSessionNameState('named', 'My refactor', false);
    assert.equal(sessionsDb.getUserSetSessionName('named'), 'My refactor');
    // The rename recorded in the transcript comes back from sync unchanged but automatic.
    sessionsDb.updateSessionNameState('named', 'My refactor', true);
    assert.equal(sessionsDb.getUserSetSessionName('named'), 'My refactor');
    // Any other automatic name replaces it.
    sessionsDb.updateSessionNameState('named', 'Provider summary', true);
    assert.equal(sessionsDb.getUserSetSessionName('named'), null);
    sessionsDb.updateSessionCustomName('named', 'Synced title');
    assert.equal(sessionsDb.getUserSetSessionName('named'), null);
    assert.equal(sessionsDb.getUserSetSessionName('missing'), null);

    // Upgraded installs: names already known to be typed by the user are backfilled.
    const { getConnection } = await import('@/modules/database/connection.js');
    const { runMigrations } = await import('@/modules/database/migrations.js');
    const db = getConnection();
    sessionsDb.createAppSession('legacy-typed', 'codex', '/workspace/names', 'placeholder');
    sessionsDb.updateSessionNameState('legacy-typed', 'Typed long ago', false);
    sessionsDb.createAppSession('legacy-auto', 'codex', '/workspace/names', 'Prompt words');
    db.exec('ALTER TABLE sessions DROP COLUMN user_custom_name');
    runMigrations(db);
    assert.equal(sessionsDb.getUserSetSessionName('legacy-typed'), 'Typed long ago');
    assert.equal(sessionsDb.getUserSetSessionName('legacy-auto'), null);
  });
});
