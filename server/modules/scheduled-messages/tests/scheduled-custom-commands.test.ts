import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';
import type { NextFunction, Request, Response } from 'express';

import {
  closeConnection,
  initializeDatabase,
  scheduledMessagesDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
import { scheduledMessagesRoutes } from '@/modules/scheduled-messages/index.js';
import { dispatchDueScheduledMessages } from '@/modules/scheduled-messages/services/scheduled-message-dispatcher.service.js';
import { scheduledMessagesService } from '@/modules/scheduled-messages/services/scheduled-messages.service.js';
import { chatRunRegistry, connectedClients } from '@/modules/websocket/index.js';

/**
 * A custom command can be scheduled. It is stored as typed (`/review src`) and
 * expanded when it is sent, from its command file as it is then, exactly as
 * the composer expands one it sends: arguments split and filled in the same
 * way, the session's project folder searched before the user's. A command
 * that is gone by then fails the message with a reason instead of sending
 * its raw text. Built-ins cannot be scheduled; provider commands go as typed.
 */

const SESSION_ID = 'scheduled-command-session';

type Fixture = {
  userId: number;
  projectPath: string;
  homePath: string;
};

/** A fresh database, a session whose project is a temp folder, and a temp home for the user's own commands. */
async function withCommandFixture(runTest: (fixture: Fixture) => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const previousHome = process.env.HOME;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'scheduled-commands-'));
  const projectPath = path.join(tempDirectory, 'project');
  const homePath = path.join(tempDirectory, 'home');
  await mkdir(projectPath, { recursive: true });
  await mkdir(homePath, { recursive: true });

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  // os.homedir() reads HOME, so the user's command folder is this fixture's.
  process.env.HOME = homePath;
  await initializeDatabase();

  try {
    const user = userDb.createUser('scheduler', 'hash');
    sessionsDb.createAppSession(SESSION_ID, 'claude', projectPath, 'Scheduled command session');
    await runTest({ userId: Number(user.id), projectPath, homePath });
  } finally {
    chatRunRegistry.clearAll();
    connectedClients.clear();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

async function writeCommand(root: string, relativePath: string, body: string): Promise<void> {
  const filePath = path.join(root, '.claude', 'commands', relativePath);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, body, 'utf8');
}

type RunCall = { command: string; options: Record<string, unknown> };

function createRuntime(runs: RunCall[]) {
  return {
    hasRuntime: () => true,
    hasBackgroundWork: () => false,
    wouldStopBackgroundWork: async () => ({ stops: false }),
    onBackgroundWorkEnded: () => () => {},
    run: async (_provider: string, command: string, options: Record<string, unknown>) => {
      runs.push({ command, options });
    },
    abort: async () => true,
  } as never;
}

/** A chat socket that records the scheduled-message announcements it is sent. */
class FakeConnection {
  readyState = 1; // WS_OPEN_STATE
  frames: Array<Record<string, unknown>> = [];

  send(data: string): void {
    this.frames.push(JSON.parse(data) as Record<string, unknown>);
  }
}

const dueNow = () => new Date(Date.now() - 1_000).toISOString();

test('a due custom command is expanded when it is sent, from its file as it is then', async () => {
  await withCommandFixture(async ({ userId, projectPath }) => {
    await writeCommand(projectPath, 'review.md', 'Old body that must not be sent: $ARGUMENTS\n');

    const typed = '/review src  lib\nand the tests';
    const scheduled = scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: typed,
      customCommand: '/review',
      options: { model: 'claude-opus-5' },
      scheduledFor: dueNow(),
    });
    // Stored as typed, marked as the command.
    assert.equal(scheduled.content, typed);
    assert.equal(scheduled.customCommand, '/review');

    // The file changes after scheduling: the send uses what it says now.
    await writeCommand(
      projectPath,
      'review.md',
      '---\ndescription: Review code\n---\nReview [$ARGUMENTS] first=$1 second=$2 missing=$9\n!`git status`\n',
    );

    const runs: RunCall[] = [];
    assert.equal(await dispatchDueScheduledMessages(createRuntime(runs)), 1);

    assert.equal(runs.length, 1);
    // `$ARGUMENTS` is the text after the name, trimmed, its line breaks and
    // spacing kept; `$1`… are its tokens; frontmatter is not part of the
    // prompt; a `!` line is text for the agent, as from the composer.
    assert.equal(
      runs[0].command,
      'Review [src  lib\nand the tests] first=src second=lib missing=$9\n!`git status`\n',
    );
    assert.equal(runs[0].options.model, 'claude-opus-5', 'sent with the settings it was scheduled with');
    assert.equal(runs[0].options.cwd, projectPath, 'the agent works in the session\'s project');

    const [row] = scheduledMessagesDb.listForSession(userId, SESSION_ID);
    assert.equal(row.status, 'sent');
    assert.equal(row.content, typed, 'the list keeps showing the command as typed');
  });
});

test('a scheduled custom command is looked up in the session\'s project first, then in the user\'s folder', async () => {
  await withCommandFixture(async ({ userId, projectPath, homePath }) => {
    await writeCommand(projectPath, 'review.md', 'project review $1');
    await writeCommand(homePath, 'review.md', 'user review $1');
    await writeCommand(homePath, path.join('team', 'ship.md'), 'ship $ARGUMENTS from the user folder');

    scheduledMessagesService.schedule({
      userId, sessionId: SESSION_ID, content: '/review api', customCommand: '/review', scheduledFor: dueNow(),
    });
    const runs: RunCall[] = [];
    await dispatchDueScheduledMessages(createRuntime(runs));

    scheduledMessagesService.schedule({
      userId, sessionId: SESSION_ID, content: '/team/ship v2', customCommand: '/team/ship', scheduledFor: dueNow(),
    });
    await dispatchDueScheduledMessages(createRuntime(runs));

    assert.deepEqual(runs.map((run) => run.command), ['project review api', 'ship v2 from the user folder']);
  });
});

test('a scheduled custom command that no longer exists fails with a reason, and nothing is sent', async () => {
  await withCommandFixture(async ({ userId, projectPath }) => {
    await writeCommand(projectPath, 'review.md', 'Review $ARGUMENTS');
    scheduledMessagesService.schedule({
      userId, sessionId: SESSION_ID, content: '/review src', customCommand: '/review', scheduledFor: dueNow(),
    });
    await rm(path.join(projectPath, '.claude'), { recursive: true, force: true });

    const tab = new FakeConnection();
    connectedClients.add(tab as never);
    const runs: RunCall[] = [];
    await dispatchDueScheduledMessages(createRuntime(runs));

    assert.deepEqual(runs, [], 'neither the raw command nor anything else reaches the agent');
    const [row] = scheduledMessagesDb.listForSession(userId, SESSION_ID);
    assert.equal(row.status, 'failed');
    assert.match(row.failure_reason ?? '', /\/review/);
    assert.match(row.failure_reason ?? '', /no longer exists/);
    // Claimed, then failed: the banner is told twice, the second time with the reason recorded.
    const announcements = tab.frames.filter((frame) => frame.kind === 'scheduled_messages_changed');
    assert.equal(announcements.length, 2);
  });
});

test('a command the provider runs is scheduled and sent as typed, even when a custom command shares its name', async () => {
  await withCommandFixture(async ({ userId, projectPath }) => {
    // The marker, set by the composer from its own command list, decides: an
    // unmarked message is never expanded.
    await writeCommand(projectPath, 'compact.md', 'should not be used');
    const scheduled = scheduledMessagesService.schedule({
      userId, sessionId: SESSION_ID, content: '/compact keep the plan', scheduledFor: dueNow(),
    });
    assert.equal(scheduled.customCommand, null);

    const runs: RunCall[] = [];
    await dispatchDueScheduledMessages(createRuntime(runs));

    assert.deepEqual(runs.map((run) => run.command), ['/compact keep the plan']);
  });
});

test('a built-in command cannot be scheduled, marked or not', async () => {
  await withCommandFixture(async ({ userId, projectPath }) => {
    await writeCommand(projectPath, 'help.md', 'a custom file cannot make /help schedulable');
    for (const [content, customCommand] of [
      ['/clear', undefined],
      ['/help me', undefined],
      ['/cost\nnow', undefined],
      ['/help', '/help'],
    ] as const) {
      assert.throws(
        () => scheduledMessagesService.schedule({
          userId, sessionId: SESSION_ID, content, customCommand, scheduledFor: dueNow(),
        }),
        (error: unknown) => (error as { code?: string }).code === 'COMMAND_NOT_SCHEDULABLE'
          && /runs in this app/.test((error as Error).message),
        content,
      );
    }
    assert.deepEqual(scheduledMessagesDb.listForSession(userId, SESSION_ID), []);

    // A message that only mentions one is plain text.
    scheduledMessagesService.schedule({
      userId, sessionId: SESSION_ID, content: 'then run /clear', scheduledFor: dueNow(),
    });
    assert.equal(scheduledMessagesDb.listForSession(userId, SESSION_ID).length, 1);
  });
});

test('the custom command marker must name the command the message opens with', async () => {
  await withCommandFixture(async ({ userId }) => {
    for (const [content, customCommand] of [
      ['please /review src', '/review'],
      ['/reviewer src', '/review'],
      ['/review src', 'review'],
      ['/review src', '/review src'],
      ['/review src', ''],
    ] as const) {
      assert.throws(
        () => scheduledMessagesService.schedule({
          userId, sessionId: SESSION_ID, content, customCommand, scheduledFor: dueNow(),
        }),
        (error: unknown) => (error as { code?: string }).code === 'INVALID_CUSTOM_COMMAND',
        `${content} / ${customCommand}`,
      );
    }
    assert.deepEqual(scheduledMessagesDb.listForSession(userId, SESSION_ID), []);

    // Surrounding whitespace is trimmed from the content, so a command after a
    // leading blank line still opens it.
    const scheduled = scheduledMessagesService.schedule({
      userId, sessionId: SESSION_ID, content: '\n  /review\tsrc', customCommand: '/review', scheduledFor: dueNow(),
    });
    assert.equal(scheduled.content, '/review\tsrc');
    assert.equal(scheduledMessagesService.listForSession(userId, SESSION_ID)[0].customCommand, '/review');
  });
});

test('the schedule route passes a custom command marker through, and refuses one that is not a string', async () => {
  await withCommandFixture(async ({ userId }) => {
    const app = express()
      .use(express.json())
      .use((req, _res, next) => {
        (req as Request & { user?: { id: number } }).user = { id: userId };
        next();
      })
      .use('/api/scheduled-messages', scheduledMessagesRoutes)
      .use((error: { statusCode?: number; code?: string }, _req: Request, res: Response, _next: NextFunction) => {
        res.status(error.statusCode ?? 500).json({ code: error.code });
      });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const post = async (body: Record<string, unknown>) => {
      const { port } = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${port}/api/scheduled-messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: SESSION_ID, scheduledFor: dueNow(), ...body }),
      });
      return { status: response.status, body: await response.json() as Record<string, any> };
    };

    try {
      const accepted = await post({ content: '/review src', customCommand: '/review' });
      assert.equal(accepted.status, 201);
      assert.equal(accepted.body.data.customCommand, '/review');
      assert.equal(accepted.body.data.content, '/review src');

      const plain = await post({ content: '/compact', customCommand: null });
      assert.equal(plain.status, 201);
      assert.equal(plain.body.data.customCommand, null);

      assert.deepEqual(await post({ content: '/review src', customCommand: 5 }), { status: 400, body: { code: 'INVALID_REQUEST_BODY' } });
      assert.deepEqual(await post({ content: '/clear' }), { status: 400, body: { code: 'COMMAND_NOT_SCHEDULABLE' } });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
