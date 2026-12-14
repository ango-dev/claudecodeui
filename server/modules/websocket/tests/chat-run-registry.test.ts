import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';

/**
 * Minimal stand-in for a websocket connection: collects every JSON frame the
 * gateway writer forwards so assertions can inspect the outbound protocol.
 */
class FakeConnection {
  readyState = 1; // WS_OPEN_STATE
  frames: Array<Record<string, unknown>> = [];

  send(data: string): void {
    this.frames.push(JSON.parse(data) as Record<string, unknown>);
  }
}

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'chat-run-registry-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    connectedClients.clear();
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('live events are remapped to the app session id and sequenced', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-1', 'claude', '/workspace/demo');
    const connection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-1',
      provider: 'claude',
      providerSessionId: null,
      connection,
      userId: 'user-1',
    });
    assert.ok(run);

    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'provider-id-9', content: 'hello' });
    run.writer.send({ kind: 'text', provider: 'claude', sessionId: 'provider-id-9', content: 'hello world' });

    assert.equal(connection.frames.length, 2);
    assert.equal(connection.frames[0]?.sessionId, 'app-run-1');
    assert.equal(connection.frames[0]?.seq, 1);
    assert.equal(connection.frames[1]?.sessionId, 'app-run-1');
    assert.equal(connection.frames[1]?.seq, 2);
  });
});

test('session_created is swallowed and persisted as the provider-id mapping', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('app-run-2', 'cursor', '/workspace/demo');
    const connection = new FakeConnection();
    connectedClients.add(connection as never);
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-2',
      provider: 'cursor',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(run);

    run.writer.send({
      kind: 'session_created',
      provider: 'cursor',
      sessionId: 'cursor-native-7',
      newSessionId: 'cursor-native-7',
    });

    // The upsert is broadcast without blocking the run: resolving the owning
    // project's display name is async, so let that settle before asserting.
    await new Promise((resolve) => { setTimeout(resolve, 0); });

    // The provider-native event itself is never forwarded...
    const sessionUpserts = connection.frames.filter((frame) => frame.kind === 'session_upserted');
    assert.equal(sessionUpserts.length, 1);
    assert.equal(sessionUpserts[0]?.sessionId, 'app-run-2');
    assert.equal(sessionUpserts[0]?.providerSessionId, 'cursor-native-7');
    // ...but the canonical mapping is recorded and persisted in the database.
    assert.equal(run.providerSessionId, 'cursor-native-7');
    assert.equal(sessionsDb.getSessionById('app-run-2')?.provider_session_id, 'cursor-native-7');
  });
});

test('complete marks the run finished and duplicate completes are dropped', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-3', 'codex', '/workspace/demo');
    const connection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-3',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(run);

    run.writer.send({ kind: 'complete', provider: 'codex', sessionId: 'native-3', exitCode: 0 });
    // Late duplicate from a killed runtime's exit handler.
    run.writer.send({ kind: 'complete', provider: 'codex', sessionId: 'native-3', exitCode: 1 });

    const completes = connection.frames.filter((frame) => frame.kind === 'complete');
    assert.equal(completes.length, 1);
    assert.equal(completes[0]?.actualSessionId, 'app-run-3');
    assert.equal(chatRunRegistry.isProcessing('app-run-3'), false);

    // completeRun is also a no-op once the run already completed.
    chatRunRegistry.completeRun('app-run-3', { exitCode: 1 });
    assert.equal(connection.frames.filter((frame) => frame.kind === 'complete').length, 1);
  });
});

test('a finished run\'s safety net cannot complete the session\'s next run', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-9', 'codex', '/workspace/demo');
    const connection = new FakeConnection();

    const firstRun = chatRunRegistry.startRun({
      appSessionId: 'app-run-9',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(firstRun);
    firstRun.writer.send({ kind: 'complete', provider: 'codex', sessionId: 'native-9', exitCode: 0 });

    // A queued message starts the next run before the first run's runtime
    // promise settles (the chat handler's `finally` hasn't executed yet).
    const secondRun = chatRunRegistry.startRun({
      appSessionId: 'app-run-9',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(secondRun);

    // First run's safety net fires late: it must not touch the new run.
    chatRunRegistry.completeRunIfCurrent(firstRun, { exitCode: 1 });
    assert.equal(chatRunRegistry.isProcessing('app-run-9'), true);
    assert.equal(connection.frames.filter((frame) => frame.kind === 'complete').length, 1);

    // The second run's own safety net still works while it is current.
    chatRunRegistry.completeRunIfCurrent(secondRun, { exitCode: 1 });
    assert.equal(chatRunRegistry.isProcessing('app-run-9'), false);
    assert.equal(connection.frames.filter((frame) => frame.kind === 'complete').length, 2);
  });
});

test('listRunningRuns returns only currently running app sessions', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-7', 'claude', '/workspace/demo');
    sessionsDb.createAppSession('app-run-8', 'codex', '/workspace/demo');
    const connection = new FakeConnection();

    const completedRun = chatRunRegistry.startRun({
      appSessionId: 'app-run-7',
      provider: 'claude',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(completedRun);

    const runningRun = chatRunRegistry.startRun({
      appSessionId: 'app-run-8',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(runningRun);

    chatRunRegistry.completeRun('app-run-7', { exitCode: 0 });

    const runningSessions = chatRunRegistry.listRunningRuns();
    assert.deepEqual(runningSessions.map((session) => session.sessionId), ['app-run-8']);
    assert.equal(runningSessions[0]?.provider, 'codex');
  });
});

test('replayEvents returns only events after the requested seq', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-4', 'claude', '/workspace/demo');
    const connection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-4',
      provider: 'claude',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(run);

    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'x', content: 'a' });
    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'x', content: 'b' });
    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'x', content: 'c' });

    const replayed = chatRunRegistry.replayEvents('app-run-4', 1);
    assert.deepEqual(replayed.map((event) => event.content), ['b', 'c']);
    assert.deepEqual(replayed.map((event) => event.seq), [2, 3]);
  });
});

test('attachConnection adds a socket without cutting off the ones already watching', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-5', 'opencode', '/workspace/demo');
    const firstConnection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-5',
      provider: 'opencode',
      providerSessionId: null,
      connection: firstConnection,
      userId: null,
    });
    assert.ok(run);

    run.writer.send({ kind: 'stream_delta', provider: 'opencode', sessionId: 'o', content: 'before' });

    // A second tab on the same session subscribes mid-run.
    const secondConnection = new FakeConnection();
    assert.equal(chatRunRegistry.attachConnection('app-run-5', secondConnection), true);
    run.writer.send({ kind: 'stream_delta', provider: 'opencode', sessionId: 'o', content: 'after' });

    assert.deepEqual(firstConnection.frames.map((frame) => frame.content), ['before', 'after']);
    assert.deepEqual(secondConnection.frames.map((frame) => frame.content), ['after']);
  });
});

test('a refreshed tab stops receiving once its old socket is closed', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-5b', 'opencode', '/workspace/demo');
    const staleConnection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-5b',
      provider: 'opencode',
      providerSessionId: null,
      connection: staleConnection,
      userId: null,
    });
    assert.ok(run);

    // The page reloads: the original socket closes and the fresh one subscribes.
    staleConnection.readyState = 3;
    const reloadedConnection = new FakeConnection();
    assert.equal(chatRunRegistry.attachConnection('app-run-5b', reloadedConnection), true);

    run.writer.send({ kind: 'stream_delta', provider: 'opencode', sessionId: 'o', content: 'after' });
    run.writer.send({ kind: 'stream_delta', provider: 'opencode', sessionId: 'o', content: 'later' });

    assert.deepEqual(staleConnection.frames, []);
    assert.deepEqual(reloadedConnection.frames.map((frame) => frame.content), ['after', 'later']);
  });
});

test('startRun rejects a second concurrent run for the same session', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-6', 'opencode', '/workspace/demo');
    const connection = new FakeConnection();
    const first = chatRunRegistry.startRun({
      appSessionId: 'app-run-6',
      provider: 'opencode',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(first);

    const second = chatRunRegistry.startRun({
      appSessionId: 'app-run-6',
      provider: 'opencode',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.equal(second, null);

    // After the run finishes a new one is allowed again.
    chatRunRegistry.completeRun('app-run-6', { exitCode: 0 });
    const third = chatRunRegistry.startRun({
      appSessionId: 'app-run-6',
      provider: 'opencode',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(third);
  });
});

test('streamed text is buffered for replay as its whole row once that arrives, and as its deltas until then', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-streamed', 'claude', '/workspace/demo');
    const connection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-streamed',
      provider: 'claude',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(run);

    const frame = (fields: Record<string, unknown>) => ({ provider: 'claude', sessionId: 'native', ...fields }) as never;
    const delta = (content: string) => frame({ kind: 'stream_delta', content });
    const replayedRows = () => chatRunRegistry.replayEvents('app-run-streamed', 0)
      .map((event) => `${event.kind}${event.streamed ? '*' : ''}:${event.content ?? ''}`);

    run.writer.send(frame({ kind: 'text', role: 'user', content: 'check it' }));
    run.writer.send(delta('Let me '));
    run.writer.send(delta('check.'));
    run.writer.send(frame({ kind: 'text', role: 'assistant', id: 'reply-1', content: 'Let me check.', streamed: true }));
    run.writer.send(frame({ kind: 'stream_end' }));
    run.writer.send(frame({ kind: 'tool_use', id: 'tool-1', toolId: 'tool-1', toolName: 'Bash', toolInput: { command: 'ls' } }));
    run.writer.send(delta('All '));
    // A status frame in the middle of a stream stays where it was.
    run.writer.send(frame({ kind: 'status', text: 'token_budget', tokenBudget: { used: 1 } }));
    run.writer.send(delta('good'));

    assert.equal(connection.frames.length, 9, 'every frame still went out live');
    assert.deepEqual(replayedRows(), [
      'text:check it',
      'text*:Let me check.',
      'stream_end:',
      'tool_use:',
      'stream_delta:All ',
      'status:',
      'stream_delta:good',
    ], 'the finished reply is one row; the one still being written keeps its deltas');

    run.writer.send(frame({ kind: 'text', role: 'assistant', id: 'reply-2', content: 'All good.', streamed: true }));
    run.writer.send(frame({ kind: 'stream_end' }));
    assert.deepEqual(replayedRows().slice(3), ['tool_use:', 'status:', 'text*:All good.', 'stream_end:']);
    // A client that had seen the first delta catches up from the row.
    assert.deepEqual(
      chatRunRegistry.replayEvents('app-run-streamed', 7).map((event) => event.kind),
      ['status', 'text', 'stream_end'],
    );
  });
});

test('a tool row re-sent while it runs is buffered once for replay: its latest output, and its first in-progress row', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-partial', 'codex', '/workspace/demo');
    const connection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-partial',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(run);

    const toolUse = (status: string) => ({
      kind: 'tool_use', id: 'cmd-1', toolId: 'cmd-1', toolName: 'Bash', toolInput: { command: 'npm test' }, status,
      provider: 'codex', sessionId: 'thread',
    });
    const toolResult = (content: string) => ({
      kind: 'tool_result', id: 'cmd-1_result', toolId: 'cmd-1', content, isError: false, provider: 'codex', sessionId: 'thread',
    });

    run.writer.send({ kind: 'text', role: 'user', content: 'run the tests', provider: 'codex', sessionId: 'thread' } as never);
    // What the Codex runtime sends every 250 ms while the command prints.
    for (const output of ['ok 1\n', 'ok 1\nok 2\n', 'ok 1\nok 2\nok 3\n']) {
      run.writer.send(toolUse('in_progress') as never);
      run.writer.send(toolResult(output) as never);
    }
    run.writer.send({ kind: 'text', role: 'assistant', content: 'meanwhile', provider: 'codex', sessionId: 'thread' } as never);
    run.writer.send(toolUse('completed') as never);
    run.writer.send(toolResult('ok 1\nok 2\nok 3\nok 4\n') as never);

    // Every frame still went out live, each with its own seq.
    assert.equal(connection.frames.length, 10);
    assert.deepEqual(connection.frames.map((frame) => frame.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    const replayed = chatRunRegistry.replayEvents('app-run-partial', 0);
    assert.deepEqual(
      replayed.map((event) => [event.kind, event.status ?? null, event.content ?? null]),
      [
        ['text', null, 'run the tests'],
        ['tool_use', 'in_progress', null],
        ['text', null, 'meanwhile'],
        ['tool_use', 'completed', null],
        ['tool_result', null, 'ok 1\nok 2\nok 3\nok 4\n'],
      ],
    );
    // A client that saw the first partial output catches up on the rest.
    assert.deepEqual(
      chatRunRegistry.replayEvents('app-run-partial', 3).map((event) => event.seq),
      [8, 9, 10],
    );
  });
});

// ---------------------------------------------------------------------------
// What a run last said, for notification previews (Discord). Each provider's
// frames are replayed in the shape its runtime sends them.
// ---------------------------------------------------------------------------

function startReplyRun(appSessionId: string, provider: 'claude' | 'codex' | 'antigravity' | 'cursor') {
  sessionsDb.createAppSession(appSessionId, provider, '/workspace/demo');
  const run = chatRunRegistry.startRun({ appSessionId, provider, providerSessionId: null, connection: new FakeConnection(), userId: 'user-1' });
  assert.ok(run);
  return run;
}

test('reply: Claude, a whole reply after tools and thinking, subagent text ignored', async () => {
  await withIsolatedDatabase(() => {
    const run = startReplyRun('app-reply-claude', 'claude');
    const send = (frame: Record<string, unknown>) => run.writer.send({ provider: 'claude', sessionId: 'claude-native', ...frame });
    send({ kind: 'text', role: 'user', content: 'PROMPT TEXT', isTurnPrompt: true });
    send({ kind: 'thinking', content: 'private reasoning' });
    send({ kind: 'text', role: 'assistant', content: 'Let me look.' });
    send({ kind: 'tool_use', id: 't1', toolName: 'Bash', toolInput: { command: 'ls' } });
    send({ kind: 'tool_result', id: 't1', toolId: 't1', toolResult: { content: 'TOOL OUTPUT' } });
    // Streamed: deltas, then the final row flagged `streamed`, then stream_end.
    send({ kind: 'stream_delta', content: 'All tests ' });
    send({ kind: 'stream_delta', content: 'pass.' });
    send({ kind: 'text', role: 'assistant', content: 'All tests pass. **Done.**', streamed: true });
    send({ kind: 'stream_end' });
    // A subagent's own words and a compaction notice are not the reply.
    send({ kind: 'text', role: 'assistant', content: 'SUBAGENT TEXT', parentToolUseId: 'agent-1' });
    send({ kind: 'text', role: 'assistant', content: 'Conversation compacted', compact: { trigger: 'auto' } });

    assert.deepEqual(chatRunRegistry.getRunReply('app-reply-claude'), {
      finalReply: 'All tests pass. **Done.**', finalReplyAfterComplete: false, lastError: null, running: true,
    });
    run.writer.sendComplete({ exitCode: 0 });
    assert.equal(chatRunRegistry.getRunReply('app-reply-claude')?.running, false);
    assert.equal(chatRunRegistry.getRunReply('app-reply-claude')?.finalReply, 'All tests pass. **Done.**');
    assert.equal(chatRunRegistry.getRunReply('no-such-session'), null);
  });
});

test('reply: Codex, several agent messages streamed as deltas plus a final row; the last one counts', async () => {
  await withIsolatedDatabase(() => {
    const run = startReplyRun('app-reply-codex', 'codex');
    const send = (frame: Record<string, unknown>) => run.writer.send({ provider: 'codex', sessionId: 'thread-1', ...frame });
    send({ kind: 'stream_delta', content: 'Checking the ' });
    send({ kind: 'stream_delta', content: 'tests first.' });
    send({ kind: 'text', role: 'assistant', content: 'Checking the tests first.', streamed: true });
    send({ kind: 'stream_end' });
    send({ kind: 'tool_use', id: 'cmd-1', toolName: 'Bash', toolInput: { command: 'npm test' }, status: 'in_progress' });
    send({ kind: 'stream_delta', content: 'Fixed the flaky ' });
    send({ kind: 'stream_delta', content: 'test in queue.test.ts.' });
    send({ kind: 'text', role: 'assistant', content: 'Fixed the flaky test in queue.test.ts.', streamed: true });
    send({ kind: 'stream_end' });
    send({ kind: 'complete', exitCode: 0 });
    assert.equal(chatRunRegistry.getRunReply('app-reply-codex')?.finalReply, 'Fixed the flaky test in queue.test.ts.');
  });
});

test('reply: Antigravity, deltas closed by stream_end with no final row, split by a tool call', async () => {
  await withIsolatedDatabase(() => {
    const run = startReplyRun('app-reply-agy', 'antigravity');
    const send = (frame: Record<string, unknown>) => run.writer.send({ provider: 'antigravity', sessionId: 'agy-1', ...frame });
    send({ kind: 'stream_delta', content: 'I will read the file.' });
    send({ kind: 'stream_end' });
    send({ kind: 'tool_use', id: 'read-1', toolName: 'Read', toolInput: { path: 'a.ts' } });
    send({ kind: 'thinking', content: 'hmm' });
    send({ kind: 'stream_delta', content: 'The config ' });
    send({ kind: 'stream_delta', content: 'is now valid.' });
    send({ kind: 'stream_end' });
    send({ kind: 'complete', exitCode: 0 });
    assert.equal(chatRunRegistry.getRunReply('app-reply-agy')?.finalReply, 'The config is now valid.');
  });
});

test('reply: a stream the run ends without closing (Cursor) is the reply; a still-open one reads as ended', async () => {
  await withIsolatedDatabase(() => {
    const run = startReplyRun('app-reply-cursor', 'cursor');
    const send = (frame: Record<string, unknown>) => run.writer.send({ provider: 'cursor', sessionId: 'cur-1', ...frame });
    send({ kind: 'stream_delta', content: 'Half way' });
    assert.equal(chatRunRegistry.getRunReply('app-reply-cursor')?.finalReply, 'Half way');
    send({ kind: 'stream_delta', content: ' there and done.' });
    run.writer.sendComplete({ exitCode: 0 });
    assert.deepEqual(chatRunRegistry.getRunReply('app-reply-cursor'), {
      finalReply: 'Half way there and done.', finalReplyAfterComplete: false, lastError: null, running: false,
    });
  });
});

test('reply: text background work writes after the turn is marked, and errors are kept', async () => {
  await withIsolatedDatabase(() => {
    const run = startReplyRun('app-reply-bg', 'claude');
    const send = (frame: Record<string, unknown>) => run.writer.send({ provider: 'claude', sessionId: 'claude-bg', ...frame });
    send({ kind: 'text', role: 'assistant', content: 'Started the build in the background.' });
    send({ kind: 'complete', exitCode: 0 });
    assert.equal(chatRunRegistry.getRunReply('app-reply-bg')?.finalReplyAfterComplete, false);
    // The held process reports back through the same (completed) run.
    send({ kind: 'stream_delta', content: 'Build ' });
    send({ kind: 'text', role: 'assistant', content: 'Build finished: 312 tests pass.', streamed: true });
    send({ kind: 'stream_end' });
    assert.deepEqual(chatRunRegistry.getRunReply('app-reply-bg'), {
      finalReply: 'Build finished: 312 tests pass.', finalReplyAfterComplete: true, lastError: null, running: false,
    });

    const failing = startReplyRun('app-reply-error', 'codex');
    failing.writer.send({ provider: 'codex', sessionId: 't', kind: 'error', content: 'Codex reported the turn as failed: quota exceeded' });
    assert.equal(chatRunRegistry.getRunReply('app-reply-error')?.lastError, 'Codex reported the turn as failed: quota exceeded');
  });
});

test('reply: memory stays bounded however long a reply streams, keeping its head and tail', async () => {
  await withIsolatedDatabase(() => {
    const run = startReplyRun('app-reply-long', 'antigravity');
    run.writer.send({ provider: 'antigravity', sessionId: 'agy', kind: 'stream_delta', content: 'OPENING ' });
    for (let index = 0; index < 5000; index += 1) {
      run.writer.send({ provider: 'antigravity', sessionId: 'agy', kind: 'stream_delta', content: 'middle words '.repeat(5) });
    }
    run.writer.send({ provider: 'antigravity', sessionId: 'agy', kind: 'stream_delta', content: ' CLOSING' });
    run.writer.send({ provider: 'antigravity', sessionId: 'agy', kind: 'stream_end' });
    const reply = chatRunRegistry.getRunReply('app-reply-long')?.finalReply ?? '';
    assert.ok(reply.length <= 8010, `${reply.length} characters kept`);
    assert.ok(reply.startsWith('OPENING '));
    assert.ok(reply.endsWith(' CLOSING'));
    assert.ok(reply.includes('\n\n…\n\n'));

    run.writer.send({ provider: 'antigravity', sessionId: 'agy', kind: 'text', role: 'assistant', content: 'x'.repeat(50_000) });
    assert.ok((chatRunRegistry.getRunReply('app-reply-long')?.finalReply ?? '').length <= 8010);
  });
});
