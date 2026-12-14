import assert from 'node:assert/strict';

import { beforeEach, test, vi } from 'vitest';

const stopSession = vi.fn();
const stopSessionTask = vi.fn();
const runningSessions = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    stopSession: (...args: unknown[]) => stopSession(...args),
    stopSessionTask: (...args: unknown[]) => stopSessionTask(...args),
    runningSessions: (...args: unknown[]) => runningSessions(...args),
  },
  readApiErrorMessage: (body: { error?: { message?: string } } | null) => body?.error?.message ?? null,
}));

const { listPluginRunningSessions, stopPluginBackgroundTask, stopPluginSession } = await import('@/modules/plugins/utils/pluginSessionStops');

const respond = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
const refusal = (status: number, code: string, stopStatus: string, sessionId: string | null, message: string) =>
  respond(status, { success: false, error: { code, message, details: { status: stopStatus, sessionId } } });

beforeEach(() => {
  stopSession.mockReset();
  stopSessionTask.mockReset();
  runningSessions.mockReset();
});

test('stopSession asks the server to stop the turn and reports the app session it stopped', async () => {
  stopSession.mockResolvedValue(respond(200, { success: true, data: { status: 'stopped', sessionId: 'app-1' } }));

  assert.deepEqual(await stopPluginSession('claude-native-1', { provider: 'claude' }), {
    ok: true, status: 'stopped', sessionId: 'app-1',
  });
  assert.deepEqual(stopSession.mock.calls, [['claude-native-1', 'claude']]);
});

test('not running, unknown and another user\'s sessions come back as their own statuses', async () => {
  stopSession.mockResolvedValueOnce(refusal(409, 'NO_ACTIVE_RUN', 'not_running', 'app-1', 'Session has no running turn.'));
  stopSession.mockResolvedValueOnce(refusal(404, 'SESSION_NOT_FOUND', 'not_found', null, 'Session was not found.'));
  stopSession.mockResolvedValueOnce(refusal(403, 'SESSION_FORBIDDEN', 'forbidden', 'app-2', 'Session belongs to another user.'));

  assert.deepEqual(await stopPluginSession('app-1'), {
    ok: false, status: 'not_running', sessionId: 'app-1', error: 'Session has no running turn.',
  });
  assert.deepEqual(await stopPluginSession('nope'), {
    ok: false, status: 'not_found', sessionId: null, error: 'Session was not found.',
  });
  assert.deepEqual(await stopPluginSession('app-2'), {
    ok: false, status: 'forbidden', sessionId: 'app-2', error: 'Session belongs to another user.',
  });
  // No provider given: none is sent.
  assert.deepEqual(stopSession.mock.calls.map((call) => call[1]), [undefined, undefined, undefined]);
});

test('a failed request or an unexpected body is an error result, never a rejection', async () => {
  stopSession.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  stopSession.mockResolvedValueOnce({ ok: false, status: 502, json: async () => { throw new SyntaxError('not json'); } });

  assert.deepEqual(await stopPluginSession('app-1'), { ok: false, status: 'error', sessionId: null, error: 'Failed to fetch' });
  assert.deepEqual(await stopPluginSession('app-1'), { ok: false, status: 'error', sessionId: null, error: 'Request failed (502)' });
});

test('missing ids are refused without a request', async () => {
  assert.equal((await stopPluginSession('  ')).status, 'error');
  assert.equal((await stopPluginBackgroundTask('app-1', '')).status, 'error');
  assert.equal((await stopPluginBackgroundTask(undefined as never, 't1')).status, 'error');
  assert.equal(stopSession.mock.calls.length + stopSessionTask.mock.calls.length, 0);
});

test('stopBackgroundTask stops one task through the per-task route and reports why it could not', async () => {
  stopSessionTask.mockResolvedValueOnce(respond(200, { success: true, data: { status: 'stopped', sessionId: 'app-1' } }));
  stopSessionTask.mockResolvedValueOnce(refusal(409, 'NO_SUCH_TASK', 'not_running', 'app-1', 'No such task.'));
  stopSessionTask.mockResolvedValueOnce(refusal(502, 'TASK_STOP_FAILED', 'failed', 'app-1', 'task "b1" is still running.'));

  assert.deepEqual(await stopPluginBackgroundTask('app-1', 'b1'), { ok: true, status: 'stopped', sessionId: 'app-1' });
  assert.equal((await stopPluginBackgroundTask('app-1', 'gone')).status, 'not_running');
  assert.deepEqual(await stopPluginBackgroundTask('app-1', 'b1', { provider: 'claude' }), {
    ok: false, status: 'failed', sessionId: 'app-1', error: 'task "b1" is still running.',
  });
  assert.deepEqual(stopSessionTask.mock.calls, [['app-1', 'b1', undefined], ['app-1', 'gone', undefined], ['app-1', 'b1', 'claude']]);
});

test('listRunningSessions gives each running session its agent session id and the processes CloudCLI started for it', async () => {
  runningSessions.mockResolvedValue(respond(200, {
    success: true,
    data: {
      sessions: [
        { sessionId: 'app-1', provider: 'antigravity', startedAt: 10, lastSeq: 4, providerSessionId: 'agy-1', processIds: [4242] },
        { sessionId: 'app-2', provider: 'claude', startedAt: 20, lastSeq: 0, background: true, canInterrupt: false, tasks: [] },
        { sessionId: 7, provider: 'codex' },
      ],
    },
  }));

  assert.deepEqual(await listPluginRunningSessions(), [
    { sessionId: 'app-1', provider: 'antigravity', providerSessionId: 'agy-1', processIds: [4242], startedAt: 10, background: false, canStop: true },
    { sessionId: 'app-2', provider: 'claude', providerSessionId: null, processIds: [], startedAt: 20, background: true, canStop: false },
  ]);
});

test('listRunningSessions resolves to an empty list when the host cannot answer', async () => {
  runningSessions.mockResolvedValueOnce(respond(500, { success: false, error: { message: 'boom' } }));
  runningSessions.mockRejectedValueOnce(new Error('offline'));
  assert.deepEqual(await listPluginRunningSessions(), []);
  assert.deepEqual(await listPluginRunningSessions(), []);
});
