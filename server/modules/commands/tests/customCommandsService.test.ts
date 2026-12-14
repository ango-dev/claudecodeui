import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { isBuiltInCommandName } from '../services/built-in-commands.service.js';
import { createCustomCommandsService } from '../services/custom-commands.service.js';

/**
 * The custom-command service behind both `/api/commands` and the scheduled
 * message dispatcher: lookup by name (project before user), and expansion of
 * a typed command message split the way the composer splits it.
 */

type Fixture = {
  projectPath: string;
  homePath: string;
  service: ReturnType<typeof createCustomCommandsService>;
};

async function withFolders(runTest: (fixture: Fixture) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'custom-commands-'));
  const projectPath = path.join(root, 'project');
  const homePath = path.join(root, 'home');
  try {
    await runTest({
      projectPath,
      homePath,
      service: createCustomCommandsService({ fileSystem: fs, homeDirectory: () => homePath }),
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function writeCommand(root: string, relativePath: string, body: string): Promise<string> {
  const filePath = path.join(root, '.claude', 'commands', relativePath);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, body, 'utf8');
  return filePath;
}

const codeOf = (error: unknown) => (error as { code?: string }).code;

test('listCustomCommands lists the project folder, then the user folder, with nested names', async () => {
  await withFolders(async ({ projectPath, homePath, service }) => {
    await writeCommand(projectPath, 'review.md', '---\ndescription: Project review\n---\nbody');
    await writeCommand(homePath, 'review.md', '# User review\nbody');
    await writeCommand(homePath, path.join('team', 'ship.md'), 'Ship it');
    await writeCommand(homePath, 'notes.txt', 'not a command');

    const commands = await service.listCustomCommands(projectPath);

    assert.deepEqual(
      commands.map((command) => [command.name, command.namespace, command.description]),
      [
        ['/review', 'project', 'Project review'],
        ['/review', 'user', 'User review'],
        ['/team/ship', 'user', 'Ship it'],
      ],
    );
    // Without a project only the user's commands are listed; missing folders are empty.
    assert.equal((await service.listCustomCommands(null)).length, 2);
    assert.deepEqual(await service.listCustomCommands(path.join(projectPath, 'missing')), commands.slice(1));
  });
});

test('expandCustomCommandMessage splits arguments as the composer does and fills them in', async () => {
  await withFolders(async ({ projectPath, service }) => {
    await writeCommand(projectPath, 'echo.md', '---\nmodel: x\n---\nAll=[$ARGUMENTS] 1=$1 2=$2 3=$3');

    assert.equal(
      await service.expandCustomCommandMessage({
        projectPath,
        commandName: '/echo',
        message: '  /echo  first line\nsecond   $1 $&  \n',
      }),
      'All=[first line\nsecond   $1 $&] 1=first 2=line 3=second',
    );
    // A command with no arguments leaves the positional placeholders as written.
    assert.equal(
      await service.expandCustomCommandMessage({ projectPath, commandName: '/echo', message: '/echo' }),
      'All=[] 1=$1 2=$2 3=$3',
    );
  });
});

test('expandCustomCommandMessage prefers the project command over the user command of the same name', async () => {
  await withFolders(async ({ projectPath, homePath, service }) => {
    await writeCommand(projectPath, 'review.md', 'project $1');
    await writeCommand(homePath, 'review.md', 'user $1');

    assert.equal(
      await service.expandCustomCommandMessage({ projectPath, commandName: '/review', message: '/review x' }),
      'project x',
    );
    assert.equal(
      await service.expandCustomCommandMessage({ projectPath: null, commandName: '/review', message: '/review x' }),
      'user x',
    );
  });
});

test('expandCustomCommandMessage refuses a missing command, a mismatched message and a path-like name', async () => {
  await withFolders(async ({ projectPath, homePath, service }) => {
    await writeCommand(projectPath, 'review.md', 'Review');
    await writeCommand(homePath, 'kept.md', 'a user command');
    await fs.writeFile(path.join(homePath, 'secret.md'), 'outside the commands folder');

    await assert.rejects(
      service.expandCustomCommandMessage({ projectPath, commandName: '/gone', message: '/gone now' }),
      (error) => codeOf(error) === 'CUSTOM_COMMAND_NOT_FOUND' && /\/gone no longer exists/.test((error as Error).message),
    );
    await assert.rejects(
      service.expandCustomCommandMessage({ projectPath, commandName: '/review', message: '/reviewer x' }),
      (error) => codeOf(error) === 'CUSTOM_COMMAND_MISMATCH',
    );
    // Names are matched against the scanned commands, never joined into a path.
    await assert.rejects(
      service.expandCustomCommandMessage({ projectPath: null, commandName: '/../../secret', message: '/../../secret' }),
      (error) => codeOf(error) === 'CUSTOM_COMMAND_NOT_FOUND',
    );
  });
});

test('expandCustomCommandFile reads only inside a .claude/commands folder', async () => {
  await withFolders(async ({ projectPath, homePath, service }) => {
    const inside = await writeCommand(projectPath, 'ok.md', 'Hi $1!');
    const outside = path.join(homePath, 'secret.md');
    await fs.mkdir(homePath, { recursive: true });
    await fs.writeFile(outside, 'secret');

    const expanded = await service.expandCustomCommandFile({
      commandPath: inside, projectPath, argumentsText: 'you', args: ['you'],
    });
    assert.deepEqual(expanded, { content: 'Hi you!', metadata: {}, hasFileIncludes: false, hasBashCommands: true });

    await assert.rejects(
      service.expandCustomCommandFile({ commandPath: outside, projectPath, argumentsText: '', args: [] }),
      (error) => codeOf(error) === 'COMMAND_PATH_FORBIDDEN',
    );
    // A project command is only readable for that project.
    await assert.rejects(
      service.expandCustomCommandFile({ commandPath: inside, projectPath: null, argumentsText: '', args: [] }),
      (error) => codeOf(error) === 'COMMAND_PATH_FORBIDDEN',
    );
  });
});

test('isBuiltInCommandName knows the app\'s own commands only', () => {
  for (const name of ['/help', '/clear', '/cost', '/models', '/memory', '/config', '/status']) {
    assert.equal(isBuiltInCommandName(name), true, name);
  }
  for (const name of ['/compact', '/review', 'help', '/help me', '/toString']) {
    assert.equal(isBuiltInCommandName(name), false, name);
  }
});
